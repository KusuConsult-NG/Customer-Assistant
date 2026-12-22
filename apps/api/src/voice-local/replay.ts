/**
 * THE CALL-REPLAY RELEASE GATE (owner-approved, 2 Dec 2026).
 *
 * Every defect found on a live call between 26 Nov and 1 Dec 2026 had passed
 * CI, because CI feeds a fake model clean text. What fails in production is
 * the combination of a real voice on a phone line, the live recognition
 * settings and the real model, usually after two separately tested changes
 * meet (1 Dec: a recognition boost and a language rule turned "PICTDA" into a
 * switch to Pidgin). So before a release, real calls are replayed through the
 * NEW build:
 *
 *   1. the caller's side of a recorded call (left channel) is streamed to
 *      recognition exactly as a live call streams it: the line's own
 *      `deepgramStt`, 20 ms frames, real time;
 *   2. the caller turns it hears drive the real VoiceSession and the real
 *      model (runScenario), with stand-in tools that write nothing;
 *   3. what the caller would hear is checked against rules no call may break
 *      (replayProblems).
 *
 * The recordings never leave the server, and only call ids are kept in the
 * case list (data/voice-replay-cases.json). Each production defect adds its
 * call to that list, so it is tested on every release after.
 *
 * Limits, stated rather than hidden:
 *   - The caller's turns are what they said to the ORIGINAL replies; a new
 *     build that asks differently is still answered with the old words. The
 *     rules checked are the ones that hold whatever the caller says.
 *   - The caller's profile is the one on file NOW, not at the time of the call.
 *   - Hausa turns are transcribed by Spitch on a live call; the replay uses the
 *     English recognition only, so Hausa calls are not replayed yet.
 *   - The model is not deterministic: a failing case is run twice more, and
 *     fails the gate only if the problem comes back (2 of 3).
 *
 *   node apps/api/dist/voice-local/replay.js <agency-slug> [--gate]
 *
 * To see only what recognition hears on one recorded call (no model, nothing
 * judged), for example with and without LOCAL_VOICE_STT_LGA_TERMS=off:
 *
 *   node apps/api/dist/voice-local/replay.js <agency-slug> --hear local-<uuid>
 */
import * as fs from 'fs';
import * as path from 'path';
import { callerVariablesFor, profileOf } from '../agent-tools/caller-profile';
import { TEAM_PERSONAS, type TeamPersona } from '../agent-tools/agent-tool-catalog';
import { CALL_RECORDING_BUCKET, downloadObject } from '../common/object-storage';
import { localRecordingFrom } from '../common/call-recording';
import { commonProblems, HAUSA, runScenario, type Scenario, type Turn } from './conversation-check';
import { createSpitchHausaTranscriber, deepgramStt, type HausaTurnTranscriber, type SttFactory } from './stt';
import { rms } from './pcm';
import { lgaRecognitionTermsOn } from '../agent-tools/plateau-vocabulary';

import type { CallLanguage } from './voice-session';
export type { CallLanguage };

export interface ReplayCase {
  /** `local-<uuid>`, as stored in call_logs. */
  callSid: string;
  /** The language the caller chose. The call must stay in it unless they clearly ask to change. */
  language: CallLanguage;
  /** Why the call is in the set: the defect it found. */
  why: string;
}

export const CASES_FILE = path.join(__dirname, '../../../../data/voice-replay-cases.json');

/** Load and validate the case list. A malformed list is an error, never an empty gate. */
export function loadCases(file = CASES_FILE): ReplayCase[] {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const list = Array.isArray(raw) ? raw : raw?.cases;
  if (!Array.isArray(list) || !list.length) throw new Error(`${file}: no replay cases`);
  return list.map((c: any, i: number) => {
    if (typeof c?.callSid !== 'string' || !/^local-[0-9a-f-]{36}$/.test(c.callSid)) throw new Error(`${file}: case ${i + 1} has no valid callSid`);
    if (!['en', 'ha', 'pcm'].includes(c.language)) throw new Error(`${file}: case ${i + 1} (${c.callSid}) has no language`);
    if (typeof c.why !== 'string' || !c.why.trim()) throw new Error(`${file}: case ${i + 1} (${c.callSid}) does not say why it is in the set`);
    return { callSid: c.callSid, language: c.language, why: c.why.trim() };
  });
}

/** The caller's side (left channel) of a stereo 16-bit recording, as 8 kHz mono slin. */
export function callerChannel(wav: Buffer): Buffer {
  return recordingChannel(wav, 0);
}

/** One side of a recording: 0 the caller, 1 the agent. A recording without that side is an error. */
export function recordingChannel(wav: Buffer, side: 0 | 1): Buffer {
  let p = 12;
  let fmt: { ch: number; rate: number; bits: number } | null = null;
  while (p + 8 <= wav.length) {
    const id = wav.toString('ascii', p, p + 4);
    const len = wav.readUInt32LE(p + 4);
    if (id === 'fmt ') fmt = { ch: wav.readUInt16LE(p + 10), rate: wav.readUInt32LE(p + 12), bits: wav.readUInt16LE(p + 22) };
    if (id === 'data') {
      if (!fmt || fmt.bits !== 16 || fmt.rate !== 8000) throw new Error(`recording is not 8 kHz 16-bit: ${JSON.stringify(fmt)}`);
      if (side >= fmt.ch) throw new Error(`recording has ${fmt.ch} channel(s)`);
      const data = wav.subarray(p + 8, Math.min(wav.length, p + 8 + len));
      const n = Math.floor(data.length / (2 * fmt.ch));
      const out = Buffer.alloc(n * 2);
      for (let i = 0; i < n; i++) out.writeInt16LE(data.readInt16LE((i * fmt.ch + side) * 2), i * 2);
      return out;
    }
    p += 8 + len + (len & 1);
  }
  throw new Error('recording has no data chunk');
}

/**
 * What the live line would hear from this audio, as caller turns: the line's
 * own recognition (`stt`), fed 20 ms frames on the real clock, a turn ending
 * where the line ends one (Deepgram's end of turn, or its utterance end).
 */
export async function recognise(
  slin: Buffer,
  stt: SttFactory = deepgramStt,
  opts: { frameMs?: number; tailMs?: number } = {},
): Promise<string[]> {
  const frameMs = opts.frameMs ?? 20;
  const turns: string[] = [];
  let current: string[] = [];
  const end = () => {
    const t = current.join(' ').replace(/\s+/g, ' ').trim();
    current = [];
    if (t) turns.push(t);
  };
  let failed: Error | null = null;
  const stream = await stt({
    onInterim: () => undefined,
    onFinal: (text, endOfTurn) => {
      if (text.trim()) current.push(text.trim());
      if (endOfTurn) end();
    },
    onUtteranceEnd: end,
    onError: (e) => {
      failed = e;
    },
  });
  for (let off = 0; off < slin.length; off += 320) {
    if (failed) break;
    stream.send(slin.subarray(off, off + 320));
    if (frameMs > 0) await new Promise((r) => setTimeout(r, frameMs));
  }
  // Recognition finalises the last words after the audio stops.
  await new Promise((r) => setTimeout(r, opts.tailMs ?? 2_500));
  stream.close();
  end();
  if (failed) throw new Error(`recognition failed during the replay: ${(failed as Error).message}`);
  return turns;
}

/**
 * What the live Hausa line would hear from caller audio: segments speech turns
 * via RMS energy VAD and transcribes each turn through Spitch Hausa STT.
 */
export async function recogniseHausa(
  slin: Buffer,
  transcriber: HausaTurnTranscriber = createSpitchHausaTranscriber({ timeoutMs: 10_000 }),
  opts: { rmsThreshold?: number; silenceEndMs?: number; minSpeechMs?: number; padMs?: number } = {},
): Promise<string[]> {
  const rmsThreshold = opts.rmsThreshold ?? 300;
  const silenceEndFrames = Math.max(1, Math.round((opts.silenceEndMs ?? 1_000) / 20));
  const minSpeechFrames = Math.max(1, Math.round((opts.minSpeechMs ?? 240) / 20));
  const padFrames = Math.max(0, Math.round((opts.padMs ?? 140) / 20));
  const totalFrames = Math.floor(slin.length / 320);

  const segments: Array<{ start: number; end: number }> = [];
  let inSpeech = false;
  let segStart = 0;
  let lastLoud = 0;
  let loudCount = 0;
  let quietCount = 0;

  for (let i = 0; i < totalFrames; i++) {
    const loud = rms(slin.subarray(i * 320, (i + 1) * 320)) >= rmsThreshold;
    if (loud) {
      if (!inSpeech) {
        inSpeech = true;
        segStart = i;
        loudCount = 0;
      }
      loudCount++;
      lastLoud = i;
      quietCount = 0;
    } else if (inSpeech) {
      quietCount++;
      if (quietCount >= silenceEndFrames) {
        if (loudCount >= minSpeechFrames) {
          segments.push({
            start: Math.max(0, segStart - padFrames),
            end: Math.min(totalFrames - 1, lastLoud + padFrames),
          });
        }
        inSpeech = false;
        loudCount = 0;
        quietCount = 0;
      }
    }
  }
  if (inSpeech && loudCount >= minSpeechFrames) {
    segments.push({
      start: Math.max(0, segStart - padFrames),
      end: Math.min(totalFrames - 1, lastLoud + padFrames),
    });
  }

  const turns: string[] = [];
  for (const seg of segments) {
    const pcm = slin.subarray(seg.start * 320, Math.min(slin.length, (seg.end + 1) * 320));
    const text = (await transcriber(pcm))?.trim();
    if (text) turns.push(text);
  }
  return turns;
}

/** Pidgin as it appears in a reply (1 Dec 2026: "Oga, I no get information … wey I see now"). */
export const PIDGIN = /\b(wey|dey|abeg|una|wetin|oga|no be|na so|e don|fit help|I no get|make I|beta answer)\b/i;
/** A caller who clearly asks to change language (a verb, or the language alone as the whole turn). */
const ASKS_TO_SWITCH =
  /\b(switch|change|speak|talk|reply|answer|yarn|use)\b[^.?!]{0,30}\b(english|hausa|pidgin|turanci)\b|^\s*(?:(?:okay|ok|yes|please|in)\s+)*(english|hausa|pidgin|turanci)(?:\s+(?:please|abeg|only))*\s*[.!?]?\s*$/i;
/** "I don't have information about 'who eats that tongue'": declining words the caller never said as if they were a topic. */
const DECLINES_QUOTED = /\b(don'?t|do not|no|I no)\s+(have|get)\b[^.?!]*\b(information|details|records?)\b[^.?!]*["“'‘][^"”'’]{2,}["”'’]/i;

/**
 * What no replayed call may do, whatever the caller said. Each rule is a
 * defect that reached a caller, and the shared checks (commonProblems) are
 * the conversation check's own.
 */
export function replayProblems(turns: Turn[], c: Pick<ReplayCase, 'language'>): string[] {
  return ruleBreaks(turns, c).map((b) => b.message);
}

/**
 * One broken rule: its CODE and turn (what the per-call check stores — no
 * caller's words) and a readable message (which quotes them, for the replay
 * output and the officer reading the call).
 */
export interface RuleBreak {
  turn: number;
  code: string;
  message: string;
}

/** The shared checks' messages, by code. */
const COMMON_CODES: Array<[RegExp, string]> = [
  [/something was saved, but nothing was/, 'unbacked_save'],
  [/stage direction or placeholder/, 'stage_direction'],
  [/reference number before any report/, 'invented_reference'],
  [/described a place from memory/, 'place_from_memory'],
];

/** The rules a call must never break, shared by the replay gate and the check on every finished call. */
export function ruleBreaks(turns: Turn[], c: Pick<ReplayCase, 'language'>): RuleBreak[] {
  const out: RuleBreak[] = commonProblems(turns).map((m) => ({
    turn: Number(/^turn (\d+)/.exec(m)?.[1] ?? 0),
    code: COMMON_CODES.find(([re]) => re.test(m))?.[1] ?? 'other',
    message: m,
  }));
  const add = (turn: number, code: string, message: string) => out.push({ turn, code, message: `turn ${turn}: ${message}` });
  let lang: CallLanguage = c.language;
  let answered = false;
  turns.forEach((t, i) => {
    const n = i + 1;
    const text = t.replies.join(' ');
    if (t.failed) add(n, 'call_failed', `the call failed (${t.failed}): a caller would have been sent to the backup line`);
    if (t.switchedTo && t.switchedTo !== lang) {
      const prevUnanswered = i > 0 && !turns[i - 1].replies.length ? turns[i - 1].caller : '';
      if (ASKS_TO_SWITCH.test(t.caller) || (prevUnanswered && ASKS_TO_SWITCH.test(prevUnanswered))) {
        lang = t.switchedTo as CallLanguage;
      } else {
        add(n, 'unrequested_language_switch', `the call switched to ${t.switchedTo} though the caller did not ask: "${t.caller}"`);
      }
    }
    if (lang === 'en' && text) {
      if (PIDGIN.test(text)) add(n, 'wrong_language', `replied in Pidgin in an English call: "${text}"`);
      else if (HAUSA.test(text) && !/\b(Hausa|Jihar Filato)\b/.test(text)) add(n, 'wrong_language', `replied in Hausa in an English call: "${text}"`);
    }
    // An apostrophe inside a word ("Mutfwang's", "State's") is not a quote mark (replay baseline, 2 Dec 2026).
    if (DECLINES_QUOTED.test(text.replace(/(\p{L})['’](\p{L})/gu, '$1$2'))) add(n, 'declined_misheard_words', `declined words the caller never said as if they were a topic: "${text}"`);
    if (text) answered = true;
    // Silence after the call is under way: the caller said something real and heard nothing back.
    else if (answered && !t.failed && t.caller.split(/\s+/).length >= 3) add(n, 'no_reply', `no reply to "${t.caller}"`);
  });
  return out.sort((a, b) => a.turn - b.turn);
}

/** A case fails the gate only when its problems come back: 2 of 3 runs. */
export function gateVerdict(runs: string[][]): 'pass' | 'fail' {
  const bad = runs.filter((r) => r.length > 0).length;
  if (runs.length === 1) return bad ? 'fail' : 'pass';
  return bad >= 2 ? 'fail' : 'pass';
}

export interface ReplayResult {
  callSid: string;
  why: string;
  status: 'pass' | 'fail' | 'skipped';
  reason?: string;
  turns?: string[];
  runs?: string[][];
}

/** One case: recorded call → caller turns (already recognised) → the real session and model, up to 3 runs. */
export async function replayCase(
  org: any,
  persona: TeamPersona,
  c: ReplayCase,
  callerTurns: string[],
  vars: Record<string, string>,
  lookup: Record<string, unknown>,
  run: typeof runScenario = runScenario,
): Promise<ReplayResult> {
  const lines =
    c.language === 'ha' && callerTurns.length > 0 && !/^(?:hausa)\b/i.test(callerTurns[0].trim())
      ? ['Hausa.', ...callerTurns]
      : callerTurns;
  const sc: Scenario = { name: `replay ${c.callSid}`, vars, lookup, lines, check: () => [] };
  const runs: string[][] = [];
  for (let i = 0; i < 3; i++) {
    runs.push(replayProblems(await run(org, persona, sc), c));
    if (i === 0 && !runs[0].length) break; // clean first time: no reruns
    if (runs.filter((r) => r.length).length >= 2 || runs.filter((r) => !r.length).length >= 2) break;
  }
  return { callSid: c.callSid, why: c.why, status: gateVerdict(runs), turns: callerTurns, runs };
}

async function main() {
  const args = process.argv.slice(2);
  const gate = args.includes('--gate');
  const [slug] = args.filter((a) => !a.startsWith('--'));
  if (!slug) {
    console.error('Usage: node apps/api/dist/voice-local/replay.js <agency-slug> [--gate | --hear local-<uuid>]');
    process.exit(2);
  }
  if (!process.env.DEEPGRAM_API_KEY?.trim()) throw new Error('DEEPGRAM_API_KEY is not set: the replay needs the line\'s own recognition.');
  const { prisma } = await import('@ace/database');
  const org = await prisma.organization.findUnique({ where: { slug }, select: { id: true, name: true, slug: true, timezone: true, welcomeMessage: true, aiPersonaPrompt: true } });
  if (!org) throw new Error(`No agency with slug "${slug}".`);
  const hearAt = args.indexOf('--hear');
  if (hearAt >= 0) {
    const callSid = args[hearAt + 1] ?? '';
    if (!/^local-[0-9a-f-]{36}$/.test(callSid)) throw new Error('--hear needs a call id: local-<uuid>');
    const call = await prisma.callLog.findUnique({ where: { callSid }, select: { organizationId: true, recordingUrl: true } });
    const stored = localRecordingFrom(call?.recordingUrl);
    if (!call || call.organizationId !== org.id || !stored) throw new Error(`${callSid}: no recording kept for this agency`);
    console.log(`Recognition on ${callSid}, caller side, in real time. LGA names expected: ${lgaRecognitionTermsOn() ? 'yes' : 'no (LOCAL_VOICE_STT_LGA_TERMS=off)'}.`);
    const heard = await recognise(callerChannel(await downloadObject(CALL_RECORDING_BUCKET, stored)));
    heard.forEach((t, i) => console.log(`${String(i + 1).padStart(3)}  ${t}`));
    await prisma.$disconnect();
    process.exit(0);
  }
  const persona: TeamPersona = { ...TEAM_PERSONAS.nanpan, id: 'gwaman', name: 'Gwaman', greetingPhrase: 'my name is Gwaman' };
  const cases = loadCases();
  console.log(`Replaying ${cases.length} recorded call(s) through this build's recognition and model.`);

  // 1. Recognition for every case at once, in real time: the longest call sets the time.
  const prepared = await Promise.all(
    cases.map(async (c) => {
      const call = await prisma.callLog.findUnique({
        where: { callSid: c.callSid },
        select: { organizationId: true, recordingUrl: true, contact: { select: { fullName: true, city: true, metadata: true } } },
      });
      const stored = localRecordingFrom(call?.recordingUrl);
      if (!call || call.organizationId !== org.id) return { c, skip: 'no such call for this agency' };
      if (!stored) return { c, skip: 'no recording kept for this call' };
      if (c.language === 'ha' && !process.env.SPITCH_API_KEY?.trim()) {
        return { c, skip: 'SPITCH_API_KEY is not set for Hausa replay' };
      }
      try {
        const audio = callerChannel(await downloadObject(CALL_RECORDING_BUCKET, stored));
        const turns = c.language === 'ha' ? await recogniseHausa(audio) : await recognise(audio);
        const vars = callerVariablesFor(profileOf(call.contact as any)) as unknown as Record<string, string>;
        const m = ((call.contact?.metadata as any) ?? {}) as Record<string, any>;
        const lookup = call.contact
          ? { ok: true, data: { known: true, name: call.contact.fullName, lga: call.contact.city, ward: m.ward, community: m.community, phoneConfirmedForFollowUp: m.phoneConfirmedForFollowUp ?? null } }
          : { ok: true, data: { known: false } };
        return { c, turns, vars, lookup };
      } catch (e: any) {
        return { c, error: String(e?.message ?? e) };
      }
    }),
  );

  // 2. The real session and model, one case at a time (calls cost model credit).
  const results: ReplayResult[] = [];
  for (const x of prepared as any[]) {
    if (x.skip) results.push({ callSid: x.c.callSid, why: x.c.why, status: 'skipped', reason: x.skip });
    else if (x.error) results.push({ callSid: x.c.callSid, why: x.c.why, status: 'fail', reason: x.error });
    else results.push(await replayCase(org, persona, x.c, x.turns, x.vars, x.lookup));
  }

  for (const r of results) {
    console.log(`\n── ${r.callSid}: ${r.status.toUpperCase()}${r.reason ? ` (${r.reason})` : ''}\n   why it is in the set: ${r.why}`);
    if (r.turns) console.log(`   caller turns heard: ${r.turns.length}`);
    (r.runs ?? []).forEach((probs, i) => {
      console.log(`   run ${i + 1}: ${probs.length ? 'problems' : 'clean'}`);
      for (const q of probs) console.log(`     ✗ ${q}`);
    });
  }
  const replayed = results.filter((r) => r.status !== 'skipped').length;
  const failed = results.filter((r) => r.status === 'fail').length;
  console.log(`\nReplayed ${replayed} of ${results.length} case(s): ${failed} failed, ${results.length - replayed} skipped.`);
  await prisma.$disconnect();
  if (gate && replayed === 0) {
    console.log('GATE: nothing could be replayed, so nothing was tested. Refusing to pass an empty gate.');
    process.exit(1);
  }
  process.exit(gate && failed ? 1 : 0);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e?.message ?? e);
    process.exit(1);
  });
}
