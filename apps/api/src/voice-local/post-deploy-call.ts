/**
 * THE TEST CALL AFTER EVERY DEPLOY (owner-approved, 2 Dec 2026).
 *
 * "Deployed" used to mean the api answered /api/health: a release whose
 * opening never played, whose recognition never heard, or whose model refused
 * every call reported success all the same. This places a real call through
 * the line, as the Asterisk bridge does, and judges it by what a caller would
 * hear:
 *
 *   1. registration answers `ok` (not a fall-back to the backup line);
 *   2. the opening plays (seconds of sound, then the pause after its question);
 *   3. "English." — spoken in the line's own synthetic voice, so it goes
 *      through real recognition — is answered with sound;
 *   4. a real question is answered with more sound than any filler;
 *   5. after hanging up, the line reports the call `completed`, never
 *      `fallback`.
 *
 * Nothing about the call is kept (Registration.testCall): no call log, no
 * contact, no fail-over or quality record. It costs a few seconds of speech
 * and one model answer. deploy.sh rolls back when it fails.
 *
 *   node apps/api/dist/voice-local/post-deploy-call.js
 */
import * as net from 'net';
import * as path from 'path';
import { encodeFrame, FRAME_BYTES, FrameReader, KIND, uuidToPayload } from './audiosocket';
import { assistantTtsFromEnv, CachedSpeech } from './tts';
import { TtsCache } from './tts-cache';

export interface Thresholds {
  /** A frame louder than this (RMS of 16-bit samples) is sound. */
  soundRms: number;
  /** The opening has played when this much sound was heard, then `pauseMs` of quiet. */
  openingSoundMs: number;
  pauseMs: number;
  /** Seconds allowed for each stage. */
  openingTimeoutMs: number;
  replyTimeoutMs: number;
  /** A reply to "English." is at least this much sound. */
  replySoundMs: number;
  /** An answer to the question is at least this much sound (a filler is about a second). */
  answerSoundMs: number;
}

export const DEFAULTS: Thresholds = {
  soundRms: 400,
  openingSoundMs: 2_000,
  // Longer than the opening's own 1 s break, so the test caller speaks after its question, not into the pause.
  pauseMs: 2_000,
  openingTimeoutMs: 60_000,
  replyTimeoutMs: 25_000,
  replySoundMs: 600,
  answerSoundMs: 2_500,
};

export function rms(frame: Buffer): number {
  const n = Math.floor(frame.length / 2);
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = frame.readInt16LE(i * 2);
    sum += v * v;
  }
  return Math.sqrt(sum / n);
}

export interface StageResult {
  stage: string;
  ok: boolean;
  detail: string;
  ms: number;
}

export interface CallDeps {
  /** POSTs the registration and returns the bridge's answer text ("ok <uuid>" or "fallback …"). */
  register(): Promise<string>;
  /** Asks the line how the call ended ("completed", "fallback", …). */
  outcome(uuid: string): Promise<string>;
  /** The AudioSocket address. */
  host: string;
  port: number;
  /** The caller's words as 8 kHz slin. */
  speak(text: string): Promise<Buffer>;
  now?: () => number;
}

/** One test call. Never throws: every failure is a stage with its reason. */
export async function testCall(deps: CallDeps, t: Thresholds = DEFAULTS): Promise<StageResult[]> {
  const now = deps.now ?? Date.now;
  const out: StageResult[] = [];
  const stage = (name: string, ok: boolean, detail: string, since: number) => (out.push({ stage: name, ok, detail, ms: now() - since }), ok);

  let started = now();
  let reg: string;
  try {
    reg = (await deps.register()).trim();
  } catch (e: any) {
    stage('register', false, `the registration request failed: ${e?.message ?? e}`, started);
    return out;
  }
  const m = /^ok ([0-9a-f-]{36})$/.exec(reg);
  if (!stage('register', !!m, m ? 'the line took the call itself' : `the line sent the call elsewhere: "${reg}"`, started) || !m) return out;
  const uuid = m[1];

  // The call: Asterisk's side, written as the bridge writes it.
  const heard: Array<{ at: number; loud: boolean }> = [];
  const sock = net.connect(deps.port, deps.host);
  const reader = new FrameReader();
  let closed = false;
  sock.on('data', (c) => {
    for (const f of reader.push(c)) if (f.kind === KIND.AUDIO) heard.push({ at: now(), loud: rms(f.payload) >= t.soundRms });
  });
  sock.on('close', () => void (closed = true));
  sock.on('error', () => void (closed = true));
  await new Promise<void>((resolve) => {
    sock.once('connect', () => resolve());
    sock.once('error', () => resolve());
  });
  if (closed) {
    stage('connect', false, `could not reach the line at ${deps.host}:${deps.port}`, started);
    return out;
  }
  sock.write(encodeFrame(KIND.UUID, uuidToPayload(uuid)));
  // The caller's line: silence, or their words, one 20 ms frame at a time.
  let speech: Buffer[] = [];
  const ticker = setInterval(() => {
    if (closed || !sock.writable) return;
    sock.write(encodeFrame(KIND.AUDIO, speech.shift() ?? Buffer.alloc(FRAME_BYTES)));
  }, 20);
  const say = async (text: string) => {
    const pcm = await deps.speak(text);
    const frames: Buffer[] = [];
    for (let o = 0; o < pcm.length; o += FRAME_BYTES) {
      const f = Buffer.alloc(FRAME_BYTES);
      pcm.copy(f, 0, o, Math.min(pcm.length, o + FRAME_BYTES));
      frames.push(f);
    }
    speech = frames;
    while (speech.length && !closed) await new Promise((r) => setTimeout(r, 20));
  };
  /** Sound heard since `from`, in ms, and whether `pauseMs` of quiet followed it. */
  const soundSince = (from: number) => heard.filter((h) => h.at >= from && h.loud).length * 20;
  const quietFor = () => {
    let ms = 0;
    for (let i = heard.length - 1; i >= 0 && !heard[i].loud; i--) ms += 20;
    return ms;
  };
  const waitFor = async (cond: () => boolean, ms: number) => {
    const end = now() + ms;
    while (now() < end && !closed) {
      if (cond()) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return cond();
  };

  try {
    // 2. The opening: sound, then the pause after its question.
    started = now();
    const opened = await waitFor(() => soundSince(started) >= t.openingSoundMs && quietFor() >= t.pauseMs, t.openingTimeoutMs);
    if (!stage('opening', opened, opened ? `${(soundSince(started) / 1000).toFixed(1)} s of opening heard` : closed ? 'the line hung up during the opening' : `only ${(soundSince(started) / 1000).toFixed(1)} s of sound in ${t.openingTimeoutMs / 1000} s`, started)) return out;

    // 3. The language answer, through real recognition.
    started = now();
    try {
      await say('English.');
    } catch (e: any) {
      stage('language', false, `could not synthesise test caller speech: ${e?.message ?? e}`, started);
      return out;
    }
    started = now();
    const answered = await waitFor(() => soundSince(started) >= t.replySoundMs && quietFor() >= t.pauseMs, t.replyTimeoutMs);
    if (!stage('language', answered, answered ? `answered with ${(soundSince(started) / 1000).toFixed(1)} s of sound` : 'no reply to "English."', started)) return out;

    // 4. A question the model must answer (search, model, voice).
    started = now();
    try {
      await say('Who is the Commissioner for Information?');
    } catch (e: any) {
      stage('answer', false, `could not synthesise test caller speech: ${e?.message ?? e}`, started);
      return out;
    }
    started = now();
    const replied = await waitFor(() => soundSince(started) >= t.answerSoundMs && quietFor() >= t.pauseMs, t.replyTimeoutMs + 15_000);
    if (!stage('answer', replied, replied ? `answered with ${(soundSince(started) / 1000).toFixed(1)} s of sound` : `only ${(soundSince(started) / 1000).toFixed(1)} s of sound: no real answer`, started)) return out;
  } finally {
    clearInterval(ticker);
    if (!closed) sock.end(encodeFrame(KIND.HANGUP));
    await new Promise((r) => setTimeout(r, 300));
    sock.destroy();
  }

  // 5. How the line says the call ended.
  started = now();
  let ended = '';
  for (let i = 0; i < 20 && (!ended || ended === 'pending' || ended === 'unknown'); i++) {
    ended = (await deps.outcome(uuid).catch(() => '')).trim();
    if (!ended || ended === 'pending' || ended === 'unknown') await new Promise((r) => setTimeout(r, 250));
  }
  stage('outcome', endedProperly(ended), ended === 'fallback' ? 'the line handed the call to the backup line' : `the line reports "${ended || 'nothing'}"`, started);
  return out;
}

/** The line itself says the call ran to its end; "pending" or "unknown" after the wait is a call it never finished. */
export const endedProperly = (ended: string): boolean => ended === 'completed' || ended === 'caller_hung_up';

async function main() {
  const api = `http://127.0.0.1:${process.env.PORT || 4000}`;
  const secret = process.env.LOCAL_VOICE_SECRET?.trim();
  if (!secret) throw new Error('LOCAL_VOICE_SECRET is not set: the test call cannot register.');
  const engine = assistantTtsFromEnv('male');
  if (!engine) throw new Error('No speech engine is configured: the test call cannot speak.');
  // Cache the two static test-caller phrases on disk (not PII) so a slow Spitch
  // response synthesising the caller's side does not fail a healthy deploy.
  const cacheDir = process.env.VOICE_CACHE_DIR?.trim() || path.join(process.env.STORAGE_DIR?.trim() || process.cwd(), 'tts-cache');
  const cache = new TtsCache(cacheDir);
  const cachedSpeaker = new CachedSpeech(engine, cache);
  const stages = await testCall({
    register: async () => {
      const r = await fetch(`${api}/api/voice-local/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ secret, from: '', to: process.env.TOLLFREE_E164?.trim() || '', testCall: '1' }),
        signal: AbortSignal.timeout(10_000),
      });
      return r.text();
    },
    outcome: async (uuid) => (await fetch(`${api}/api/voice-local/outcome/${uuid}?secret=${encodeURIComponent(secret)}`, { signal: AbortSignal.timeout(5_000) })).text(),
    // The listener binds 0.0.0.0 in the container; this call comes from inside it.
    host: '127.0.0.1',
    port: Number(process.env.AUDIOSOCKET_PORT || 9092),
    speak: async (text) => (await cachedSpeaker.speak(text)).audio,
  });
  await cache.flush();
  for (const s of stages) console.log(`${s.ok ? 'PASS' : 'FAIL'} ${s.stage.padEnd(9)} ${(s.ms / 1000).toFixed(1).padStart(5)} s  ${s.detail}`);
  const ok = stages.length === 5 && stages.every((s) => s.ok);
  console.log(ok ? 'TEST CALL PASSED: a caller is answered, heard and replied to.' : 'TEST CALL FAILED.');
  process.exit(ok ? 0 : 1);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`TEST CALL FAILED: ${e?.message ?? e}`);
    process.exit(1);
  });
}
