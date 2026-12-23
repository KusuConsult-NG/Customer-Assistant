/**
 * THE CHECK ON EVERY FINISHED CALL (owner-approved, 2 Dec 2026).
 *
 * Until now a new kind of failure was found when the owner happened to make a
 * test call and hear it. This applies, to every call the line answers, the
 * same rules the replay release gate applies (replay.ts ruleBreaks), plus what
 * a caller says when the line has failed them ("you didn't hear me", "can you
 * hear me?") and a question the assistant asked twice.
 *
 * What is STORED is the rule's code and the turn it broke on — never the
 * caller's words. An officer opens the call itself, with its normal
 * permissions, to read what was said. A flagged call is a candidate for
 * data/voice-replay-cases.json, so it is tested on every release after.
 */
import type { Turn } from './conversation-check';
import { CHECK_IN_LINES } from './fillers';
import { ruleBreaks, type CallLanguage } from './replay';
import type { TranscriptTurn } from './voice-session';

export interface CallFlag {
  turn: number;
  code: string;
}

/** The caller telling the line it has failed them. */
const CALLER_NOT_HEARD =
  /\b(you (did ?n[o']?t|do ?n[o']?t|are ?n[o']?t|aren'?t) (hear|understand|listen|get)\w*|can you hear me|are you (still )?(there|hearing me|with me|on the line)|i (already )?(said|told you)|you'?re not (hearing|listening)|listen to me)\b/i;

/**
 * The transcript as turns: each caller turn with what the assistant said and
 * called until the caller spoke again. Consecutive caller entries (a caller who
 * carried on, or spoke during the greeting) are one turn, as the line answers
 * them. The opening, before the caller first speaks, is not a turn.
 */
export function turnsFromTranscript(
  transcript: TranscriptTurn[],
  switches: Array<{ atTranscript: number; language: CallLanguage }> = [],
): Turn[] {
  const turns: Array<Turn & { lastIndex: number }> = [];
  transcript.forEach((e, i) => {
    const cur = turns[turns.length - 1];
    if (e.role === 'user') {
      // Added to while it was being looked up: one turn, answered together (call 028db762, 23 Dec 2026).
      if (cur && !cur.replies.length && (!cur.calls.length || !(LINE_CHECK_CALLER.test(e.message) || CALLER_NOT_HEARD.test(e.message)))) {
        cur.caller = `${cur.caller} ${e.message}`.trim();
        cur.lastIndex = i;
      } else turns.push({ caller: e.message, replies: [], calls: [], lastIndex: i });
      return;
    }
    if (!cur) return; // the opening
    if (e.message?.trim()) cur.replies.push(e.message.trim());
    for (const c of e.toolCalls ?? []) {
      let args: Record<string, any> = {};
      try {
        args = JSON.parse(c.arguments || '{}');
      } catch {
        /* the name is what the rules use */
      }
      cur.calls.push({ name: c.name, args });
    }
  });
  // A switch belongs to the caller turn that was last before it.
  for (const s of switches) {
    const t = [...turns].reverse().find((x) => x.lastIndex < s.atTranscript);
    if (t) t.switchedTo = s.language;
  }
  return turns.map(({ lastIndex: _drop, ...t }) => t);
}

const normalised = (q: string) => q.toLowerCase().replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Built-in silence check-in questions are repeated by design (12s + 12s before hangup). */
const CHECK_IN_QUESTIONS = new Set(
  Object.values(CHECK_IN_LINES).flatMap((line) => (line.match(/[^.?!]*\?/g) ?? []).map(normalised)),
);

/** Caller asking whether the line is live or to repeat: re-asking the question is expected, not a defect. */
const LINE_CHECK_CALLER = /^\s*(hello|hallo|hi|hey|pardon|excuse me|come again|say that again|what did you say|can you hear me)\s*[.?!]*\s*$/i;

/** Said after every answer, on purpose: whether they need anything else is a new question each time. */
const ANYTHING_ELSE = /\b(anything else|any other question|what else would you like|how else (may|can) i|wetin else|wani abu(?: kuma)?|get any other)\b/i;

/** Asked again because the answer was not heard, and said so. */
const NOT_CAUGHT = /\b(did ?n[o']?t (?:quite )?(?:catch|hear|get)|say (?:it|that) again|ban ji|no hear)\b/i;

/** Hung up within this of their last words, a caller did not wait for a reply. */
const LEFT_AT_ONCE_SECS = 3;

/** Codes and turns only. `startLanguage` is the call's language before any switch: English unless their saved one is set. */
export function callFlags(
  transcript: TranscriptTurn[],
  switches: Array<{ atTranscript: number; language: CallLanguage }>,
  startLanguage: CallLanguage = 'en',
  failure?: string | null,
  /** `callerHungUpAt`: the second of the call at which the CALLER ended it. */
  opts: { callerHungUpAt?: number } = {},
): CallFlag[] {
  const turns = turnsFromTranscript(transcript, switches);
  if (failure && turns.length) turns[turns.length - 1].failed = failure;
  // "Alright. Thank you." and the phone put down (call a9ddf2b7, 22 Dec 2026) is not a caller left without a reply.
  const last = transcript[transcript.length - 1];
  const leftAtOnce = opts.callerHungUpAt !== undefined && last?.role === 'user' && opts.callerHungUpAt - last.atSecs <= LEFT_AT_ONCE_SECS;
  const flags: CallFlag[] = ruleBreaks(turns, { language: startLanguage })
    .filter((b) => !(b.code === 'no_reply' && b.turn === turns.length && leftAtOnce))
    .map((b) => ({ turn: b.turn, code: b.code }));
  const asked = new Set<string>();
  turns.forEach((t, i) => {
    if (CALLER_NOT_HEARD.test(t.caller)) flags.push({ turn: i + 1, code: 'caller_not_heard' });
    const callerAskedRepeat = LINE_CHECK_CALLER.test(t.caller);
    for (const r of t.replies) {
      for (const q of r.match(/[^.?!]*\?/g) ?? []) {
        const k = normalised(q);
        if (k.split(' ').length < 4) continue; // "Is that correct?" is asked more than once by design
        if (ANYTHING_ELSE.test(q)) continue;
        if (CHECK_IN_QUESTIONS.has(k)) continue; // Silence check-ins repeat twice by design
        if (asked.has(k) && !callerAskedRepeat && !NOT_CAUGHT.test(r)) flags.push({ turn: i + 1, code: 'repeated_question' });
        asked.add(k);
      }
    }
  });
  const seen = new Set<string>();
  return flags
    .filter((f) => (seen.has(`${f.turn}:${f.code}`) ? false : (seen.add(`${f.turn}:${f.code}`), true)))
    .sort((a, b) => a.turn - b.turn);
}
