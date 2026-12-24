import { FRAME_BYTES, FRAME_MS } from './audiosocket';
import { FULL_ANSWER_NOTE } from '../agent-tools/full-answers';
import { BARGE_IN_RMS, CALLER_VOICE_RMS, NoiseFloor, noiseLimitsMode } from './noise';
import { CallRecorder, forPlayback, rms, silence, StreamingPlaybackEdges, toFrames } from './pcm';
import { MORE_LINES, holdLinesInOrder, holdNeeded, replyIsComing, ALL_FILLERS, ALL_HAUSA_FILLERS, ALL_PIDGIN_FILLERS, agentAskedSomething, BEFORE_YOU_GO_LINES, CHECK_IN_LINES, FOLLOW_UP_LINES, nextMoreLine, LOOKUP_TOOLS, REPEAT_LINES, isCallerEnquiry, sentencesThatMayAsk, isDistress, isMedicalEmergency, lookupPool, pickFiller, thanksPool, withoutEchoedAck } from './fillers';
import { SentenceSplitter, TITLE_ABBREVIATIONS, type ChatMessage, type LlmEvent, type LlmUsage, type OnUsage, type ToolCall } from './llm';
import type { CachedSpeech, SpitchTiming } from './tts';
import type { HausaTurnTranscriber, SttEvents, SttFactory, SttLanguage, SttStream } from './stt';
import type { OpenAiTool } from './voice-tools';

export type CallLanguage = 'en' | 'ha' | 'pcm';
import { pronounced } from './pronounce';
import { callerGenderNote, VoiceGender, type CallerGender } from './voice-gender';
import { LANGUAGE_QUESTION, withoutWelcomeBack } from './call-setup';
import { smartTurnMode, smartTurnQuietMs, smartTurnThreshold, type SmartTurnJudge } from './smart-turn';
import { nameLooksWrong } from '../agent-tools/plateau-vocabulary';
import { normalizePlace, resolvePlateauLocation } from '../agent-tools/plateau-locations';
import { PLATEAU_LGAS } from '@ace/database';

/**
 * One phone call answered by the server's own voice pipeline:
 *
 *   caller audio (AudioSocket) → Deepgram → the model, with the SAME prompt
 *   and tools as the ElevenLabs agent → Azure en-NG speech → caller
 *
 * The session owns timing — when the caller has finished, when to talk, when
 * to stop talking because the caller started — and nothing else. Who the
 * caller is, what the script says and every write to a record belong to the
 * same services the ElevenLabs agent calls, injected here.
 *
 * ── Failure means FALLBACK, never silence ──────────────────────────────────
 * Any provider failing (recognition, speech, the model) ends this session with
 * outcome `fallback`. The dialplan asks for the outcome when the AudioSocket
 * leg ends and sends the call on to the ElevenLabs agent, which looks the
 * caller up again from their number. A restarted conversation is worse than an
 * unbroken one and far better than dead air.
 */

export type Outcome = 'completed' | 'fallback' | 'caller_hung_up';

export interface TranscriptTurn {
  role: 'user' | 'agent';
  message: string;
  atSecs: number;
  toolCalls?: Array<{ name: string; arguments: string }>;
}

export interface SessionDeps {
  /** Writes one 20 ms slin frame to the caller. */
  sendAudio(frame: Buffer): void;
  /** Ends the AudioSocket leg (the dialplan then reads the outcome). */
  close(): void;
  stt: SttFactory;
  /** Optional turn-level Hausa transcriber (Spitch `ha`) used to replace Deepgram's Hausa text when a turn ends. */
  hausaStt?: HausaTurnTranscriber | null;
  assistantVoice: CachedSpeech;
  /** Optional native Hausa voice (Spitch `amina`, language `ha`) used when the caller chooses Hausa. */
  hausaVoice?: CachedSpeech | null;
  /** The owner's recording of the Hausa welcome (8 kHz slin); null or absent synthesises it in the Hausa voice. */
  hausaWelcome?: Buffer | null;
  /** The Governor's voice for `<governor>` in the opening; null speaks it in the assistant's voice. */
  governorVoice: CachedSpeech | null;
  llm(messages: ChatMessage[], tools: OpenAiTool[], signal: AbortSignal, onUsage?: OnUsage): AsyncIterable<LlmEvent>;
  tools: OpenAiTool[];
  /** Optional: prime the model provider's prompt cache while the opening plays. */
  warm?(messages: ChatMessage[], tools: OpenAiTool[], onUsage?: OnUsage): Promise<void>;
  runTool(name: string, args: Record<string, any>): Promise<unknown>;
  log(event: string, detail?: Record<string, unknown>): void;
  now?: () => number;
  /** Smart Turn (smart-turn.ts): judges from the caller's sound whether they have finished. Null or absent: turns end as before. */
  smartTurn?: SmartTurnJudge | null;
}

/** How a caller's turn was judged over: Deepgram's silence detector, its word-gap fallback, or Smart Turn (LOCAL_VOICE_SMART_TURN=on). */
type TurnEndSignal = { by: 'speech_final' | 'utterance_end' | 'smart_turn'; silenceMs?: number };

/** Smart Turn reads the caller's last 8 s: 400 frames of 20 ms. */
const SMART_TURN_FRAMES = 400;
/** Voice after a "finished" judgement that shows the caller went on: 10 frames, 200 ms. */
const WENT_ON_FRAMES = 10;

export interface SessionSetup {
  systemPrompt: string;
  /** The opening as stored, with `<governor>` and `<break>` markup intact. */
  opening: string;
  /** Words that identify this caller (their name): never written to the speech cache. */
  personal: string[];
  /** The opening asks the caller's language (call-setup LANGUAGE_QUESTION); their answer is heard here, in code. */
  askLanguage?: boolean;
  /** What the caller or staff said they are (voice-gender.ts checkedGender); the voice is then not used. */
  callerGender?: CallerGender;
  /** Saved preferred language for a returning caller: skip the language question and start in this language. */
  initialLanguage?: CallLanguage;
  /** Said once the caller chooses English: what the opening would have ended with ("How may I help you today?"). */
  welcome?: string;
  /** The opening already welcomed the caller back by name (call-setup returningOpening): the welcome after their language choice leaves out "Welcome back, <name>." */
  greetedByName?: boolean;
  /** The caller's name is on file (a returning or partly known caller): the follow-up after an answer is never the name question. */
  nameOnFile?: boolean;
  /** We placed this call (outgoingSetup): what we rang to say. About one citizen, so never written to the speech cache. */
  outgoingMessage?: string;
}

/** For the model, once a citizen we rang chooses Hausa or Pidgin: say why we rang, straight away. */
export function outgoingMessageNote(language: string, message: string): string {
  return (
    `[The citizen chose ${language} for this call and the line has ALREADY switched to it: do not call set-call-language or any other tool. ` +
    `Reply only in ${language} from now on. Tell them now, in ${language}, why we rang, all of it and nothing more: ${JSON.stringify(message)}]`
  );
}

/**
 * The language a caller names in answer to "Which language would you
 * prefer: English, Hausa, or Pidgin?", heard by ENGLISH recognition (the call
 * starts in English), with Deepgram's usual mishearings ("Pidgin" as
 * "pigeon"). A short reply naming one is the choice ("Hausa", "Pidgin
 * please"). In a longer one it counts only when asked for ("in Hausa",
 * "speak Pidgin", "Hausa please"), so "a broken pipe" or "Hausa quarters" in
 * a report is not a choice. Pidgin first: "Pidgin English" is Pidgin. Null
 * when no language was chosen.
 */
const LANG_WORDS: Array<[CallLanguage, string]> = [
  ['pcm', 'pidgin|pigin|pidgen|pidgeon|pigeon|pijin|broken english|naija'],
  ['ha', 'hausa|housa|hausar|haussa'],
  ['en', 'english|inglish|turanci'],
];
/** The small words around a language in a clause that only chooses it: "I just said English now", "English is fine". */
const CHOICE_LEAD = "i|i'll|just|already|said|say|told you|okay|ok|yes|please|abeg|na|make it|let's|let us|go with|use|only|the|in|for|eh|ah|well|then|so|small small";
const CHOICE_TAIL = 'is|fine|ok|okay|good|better|best|will|do|please|abeg|now|only|oh|o|na|language|for me|thank you|thanks|sir|ma|is what i want|would be';
export function languageChoice(said: string): CallLanguage | null {
  // "I do not speak English" names a language without choosing it.
  said = said.replace(/\b(?:do not|don['’]?t|can ?not|can['’]?t|no)\s+(?:speak|understand|hear|sabi|know)\s+\w+(?=\s*(?:[.!?;,]|$))/gi, ' ');
  const t = said.toLowerCase().replace(/[^a-z' ]+/g, ' ');
  const short = onlyAChoice(said);
  for (const [lang, words] of LANG_WORDS) {
    if (!new RegExp(`\\b(${words})\\b`).test(t)) continue;
    if (short) return lang;
    const asked = new RegExp(`\\b(speak|speaking|talk|reply|answer|use|prefer|choose|want|yarn)( to)?( in| for| with)?( the)? (${words})\\b|\\b(${words})( language)? (please|abeg)\\b|\\b(${words}) language\\b`);
    if (asked.test(t)) return lang;
    // Said with their request: "English. But abeg I want to talk to a person", "I said English now!" (practice callers, 24 Dec 2026).
    const alone = new RegExp(`^(?:(?:${CHOICE_LEAD})\\s+)*(?:${words})(?:\\s+(?:${words}|${CHOICE_TAIL}))*$`);
    if (said.toLowerCase().split(/[.!?;,\n]+/).some((c) => alone.test(c.replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim()))) return lang;
  }
  // Real call on 29 Nov 2026: Deepgram English ASR heard a bare "Hausa" as
  // "Also,". Match these phonetic mishearings ONLY as a standalone reply to
  // the language question, never inside a sentence ("I also want to report…").
  if (short && /^\s*(also|house|how sir|haws|haus)\s*(please|abeg)?\s*$/i.test(t.trim())) return 'ha';
  // Real call on 15 Dec 2026 (local-f6fdd3b4): Deepgram English ASR heard a
  // bare "Pidgin" as "agent" (causing the model to try booking a callback).
  // Match ONLY as a standalone reply to the opening language question — never
  // inside a sentence ("I want to speak to an agent").
  if (short && /^\s*(agent|pageant|beijing)\s*(please|abeg)?\s*$/i.test(t.trim())) return 'pcm';
  return null;
}

/**
 * Detect an explicit mid-call request to switch to a DIFFERENT language
 * (e.g. "I said Hausa, and you're speaking in English", "switch to Pidgin",
 * "speak English please", "yi magana da Turanci"), so the voice and STT switch
 * BEFORE the model streams its reply (avoiding English TTS reading Hausa words).
 *
 * Only a REQUEST counts, never a mention (review of #183, 30 Nov 2026: "Someone
 * stole my pigeon", "Naija police no help me", "My son goes to Hausa school"
 * and "Is the form in English?" each switched the call). In one clause of what
 * was said, the language must END the clause (only "please", "language",
 * "abeg", "now"… may follow), and be either all the clause says ("Hausa
 * please", "In English") or come straight after a request verb with only small
 * words between ("switch to", "talk to me in", "change the language to",
 * "yi magana da"). The caller describing the agent ("you're speaking in
 * English") is not a request.
 */
const SWITCH_TAIL = String.raw`(?:\s+(?:language|please|abeg|biko|now|only|instead|again|for me|for this call|don allah))*$`;
const SWITCH_LEAD = String.raw`^(?:(?:okay|ok|yes|no|so|oh|please|abeg|biko|then|now|in|i said|i say|i want|i prefer)\s+)*`;
const SWITCH_VERB = String.raw`\b(?:said|say|chose|choose|prefer|switch|change|speak|talk|yarn|reply|answer)\b(?:\s+(?:to|in|into|for|with|me|us|it|the|language|back|over|only|again|am|una|make|you|abeg|please))*\s+`;
const SWITCH_HAUSA = String.raw`\b(?:yi\s+(?:min\s+|mini\s+|mana\s+)?)?magana\s+(?:da|cikin|a)\s+`;
const DESCRIBING_AGENT = /\byou(?:'re| are|re)?\s+(?:still\s+)?(?:speaking|talking|using|replying)\b/;
const SWITCH_POLITE = /\b(?:please|abeg|biko|don allah|for me|for this call|instead)\b/;
export function midCallLanguageSwitchDetail(said: string, current: CallLanguage): { language: CallLanguage; explicit: boolean } | null {
  const clauses = said
    .toLowerCase()
    .split(/[.!?;,]+/)
    .map((c) => c.replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  for (const [lang, words] of LANG_WORDS) {
    if (lang === current) continue;
    const w = `(?:${words})`;
    const bare = new RegExp(`${SWITCH_LEAD}${w}${SWITCH_TAIL}`);
    const asked = new RegExp(`(?:${SWITCH_VERB}|${SWITCH_HAUSA})${w}${SWITCH_TAIL}`);
    // A clause that is ONLY the language's name ("Pidgin.", "Hausa please") is
    // a request only when the WHOLE utterance is one: every other clause small
    // words. 1 Dec 2026: "PICTDA" was heard as "Pidgin. Pidgin. Pigga. Plateau
    // said ICT Development Agency." and the call switched to Pidgin in the
    // middle of a question about the agency. A request with a verb ("switch
    // to Pidgin") or polite request word ("Hausa please", "Pidgin abeg") is
    // explicit (`explicit: true`). A bare language word alone ("Pidgin.",
    // "Pidgin. Pidgin.") asks the caller to confirm first so an unclear word
    // is never misread as a language switch (`explicit: false`).
    let bareHit = false;
    let politeHit = false;
    let otherContent = false;
    for (const c of clauses) {
      const names = new RegExp(`\\b${w}\\b`).test(c) && !DESCRIBING_AGENT.test(c);
      if (names && asked.test(c)) return { language: lang, explicit: true };
      if (names && bare.test(c)) {
        bareHit = true;
        if (SWITCH_POLITE.test(c)) politeHit = true;
      } else if (!SMALL_WORDS_ONLY.test(c)) otherContent = true;
    }
    if (bareHit && !otherContent) return { language: lang, explicit: politeHit };
  }
  return null;
}

export function midCallLanguageSwitch(said: string, current: CallLanguage): CallLanguage | null {
  return midCallLanguageSwitchDetail(said, current)?.language ?? null;
}

/** Confirmation asked in the current language when a bare language word may have been misheard. */
export function confirmLanguageSwitchPrompt(target: CallLanguage, current: CallLanguage): string {
  if (current === 'ha') {
    const name = target === 'en' ? 'Turanci' : 'Pidgin';
    return `Yi haƙuri, ban ji kalmar sosai ba. Kana son mu ci gaba da ${name}, ko wani abu daban ka faɗa?`;
  }
  if (current === 'pcm') {
    const name = target === 'en' ? 'English' : 'Hausa';
    return `Sorry, I no hear dat word well. You want make we continue for ${name}, or na another thing you talk?`;
  }
  const name = target === 'ha' ? 'Hausa' : 'Pidgin';
  return `Sorry, I didn't catch that clearly. Did you want to continue in ${name}, or did you say something else?`;
}

const CONFIRM_LANG_NO = /\b(?:no|nope|nah|not|never|a'?a|ba haka|no be|na lie|something else|another thing|wani abu)\b/;
const CONFIRM_LANG_YES = /\b(?:yes|yeah|yep|yup|correct|right|please|continue|go ahead|sure|okay|ok|eh|haka ne|na so)\b/;
/** Whether the caller's reply confirms a pending mid-call language switch. */
export function confirmsLanguageSwitch(said: string, pending: CallLanguage): boolean {
  const s = said.toLowerCase().replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s || CONFIRM_LANG_NO.test(s)) return false;
  if (CONFIRM_LANG_YES.test(s)) return true;
  const other: CallLanguage = pending === 'en' ? 'ha' : 'en';
  return midCallLanguageSwitch(said, other) === pending;
}
const SMALL_WORDS_ONLY = /^(?:(?:okay|ok|yes|yeah|no|please|abeg|biko|sorry|hello|hi|so|oh|now|then|thanks|thank you)\s*)+$/;

/** A reply that is only the choice ("Hausa", "English please", "I prefer Pidgin"), not the choice plus a reason for calling. */
export function onlyAChoice(said: string): boolean {
  return said.trim().split(/\s+/).filter(Boolean).length <= 6;
}

/**
 * Instant welcome spoken from disk right after the caller chooses their
 * language (zero LLM round trip, cutting the 3–5 s wait down to < 0.5 s).
 */
export function welcomeFor(lang: CallLanguage, defaultWelcome?: string): string {
  // Plain written Hausa: this is what the transcript and the model see. The
  // spoken spellings (Jihar-Filato, tai-ma-ka ma-ka) are added only for the
  // voice, by pronounced(…, 'ha'); in the history the model copied them.
  // Owner rule (2 Dec 2026): after choosing language, new/unprofiled callers
  // go straight into PHASE 2 profiling (asking for their full name first).
  if (lang === 'ha') return "Sannu da zuwa Cibiyar Tuntuɓar Jama'a. Ta Gwamnatin Jihar Filato. Don farawa, mene ne cikakken sunanka?";
  if (lang === 'pcm') return 'Thank you well well. To start, abeg wetin be your full name?';
  return defaultWelcome?.trim() || 'To get started, may I kindly know your full name?';
}

/**
 * The opening's last part for a returning caller whose saved language is Hausa
 * or Pidgin, in that language (review of #183, 30 Nov 2026: they were given a
 * general welcome, so their name and the location check were lost). Built
 * from the English line (caller-profile welcomeLineFor) for the forms it
 * takes; anything else gets the general welcome. `general` says whether it is
 * the general welcome (which, in Hausa, the owner's recording says).
 */
export function welcomeBackFor(english: string | undefined, lang: CallLanguage): { text: string; general: boolean } {
  const general = { text: welcomeFor(lang), general: true };
  if (lang === 'en') return { text: welcomeFor('en', english), general: false };
  // The forms of welcomeLineFor (owner's rule, 20 Dec 2026): "Welcome back[, Name]." then
  // "Are you still calling from X?" or "Where are you calling from?".
  const m = /^Welcome back(?:, (.+))?\. (?:Are you still calling from (.+)\?|(Where are you calling from\?))$/.exec((english ?? '').trim());
  if (!m) return general;
  const [, name, place] = m;
  if (lang === 'ha') {
    const hello = name ? `Barka da sake dawowa, ${name}.` : 'Barka da sake dawowa.';
    if (place) return { text: `${hello} Har yanzu daga ${place} kake kira?`, general: false };
    return { text: `${hello} Daga ina kake kira?`, general: false };
  }
  const hello = name ? `Welcome back, ${name}.` : 'Welcome back.';
  if (place) return { text: `${hello} You still dey call from ${place}?`, general: false };
  return { text: `${hello} Abeg, where you dey call from?`, general: false };
}

/**
 * The exact clip parts for `welcomeFor(lang)`, as written (pronounced(…, lang)
 * gives the voice its spellings). In Hausa (Option 2, owner-approved
 * 29 Nov 2026), clip 1 keeps "Sannu da zuwa Cibiyar Tuntuɓar Jama'a. Ta Gwamnatin Jihar Filato."
 * together so Amina says Jihar Filato cleanly with no pause before Filato, then a
 * natural sentence pause before clip 2 ("Ta yaya zan iya taimaka maka yau?").
 * Used only when the owner's recording (hausa-welcome.ts) is missing.
 */
export function welcomeClipsFor(lang: CallLanguage, defaultWelcome?: string): string[] {
  if (lang === 'ha') {
    return [
      "Sannu da zuwa Cibiyar Tuntuɓar Jama'a. Ta Gwamnatin Jihar Filato.",
      'Don farawa, mene ne cikakken sunanka?',
    ];
  }
  return clipSentences(welcomeFor(lang, defaultWelcome));
}

/**
 * Official PHASE 10 farewell in each supported call language, spoken by the
 * line itself if the model calls `end_call` without speaking a goodbye first
 * (observed in Hausa on 29 Nov 2026).
 */
export function farewellFor(lang: CallLanguage): string {
  if (lang === 'ha') {
    return "Mun gode da kiranka zuwa Cibiyar Tuntuɓar Jama'a ta Gwamnatin Jihar Filato. Muna yi maka fatan alheri, sai an jima.";
  }
  if (lang === 'pcm') {
    return 'Thank you well well as you call Plateau State Government Citizen Contact Centre. We wish you a fine day. Bye-bye.';
  }
  return 'Thank you for calling the Plateau State Government Citizen Contact Centre. We wish you a pleasant day. Goodbye.';
}

/** Split a short multi-sentence clip (welcome / farewell) so each sentence renders cleanly with a natural pause between sentences. */
export function clipSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** How many more times the language is asked when what was heard names none. */
const MAX_LANGUAGE_REASKS = 2;
/** Long enough for a caller to think; the prompt asks twice before end_call. */
export const SILENCE_NUDGE_MS = 12_000;
/** Matches the ElevenLabs agent's own ceiling (elevenlabs-contracts.ts). */
export const SILENCE_HANGUP_MS = 180_000;
/** A lookup or booking slower than this gets a spoken line from LOOKUP_LINES (one per turn). */
export const TOOL_FILLER_MS = 1_500;
/**
 * No reply audio this long after the caller finished: one short line from
 * ACK_LINES, played from disk (fillers.ts). The owner approved fillers on
 * 28 Nov 2026 after the silence after a caller measured 3–4 s; the rule
 * against them (RC-02) was about the same two phrases on every turn plus the
 * model saying its own, which the varied, never-repeated lines replace.
 * LOCAL_VOICE_ACK_AFTER_MS=0 switches them off.
 */
export const ACK_AFTER_MS = 1_500;
/** The acknowledgement is not played while the caller made sound this recently (they are still talking). */
export const ACK_QUIET_MS = 600;
/** Words timed this much before an end-of-turn result belong to an earlier turn (endpoint_ms only). */
const STALE_WORDS_MS = 2_000;
function ackAfterMs(): number {
  const raw = process.env.LOCAL_VOICE_ACK_AFTER_MS?.trim();
  if (raw === '0' || raw === 'off' || raw === 'false') return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 150 ? n : ACK_AFTER_MS;
}
/**
 * Lookup lines (owner, 15 Dec 2026; fillers.ts LOOKUP_LINES): on by default,
 * LOCAL_VOICE_LOOKUP_LINES=off returns to thank-you fillers only.
 */
export function lookupLinesEnabled(): boolean {
  const raw = process.env.LOCAL_VOICE_LOOKUP_LINES?.trim().toLowerCase();
  return !(raw === 'off' || raw === '0' || raw === 'false');
}
/**
 * The thank-you filler after a caller answers the agent's question: OFF since 19 Dec 2026 (owner). It played
 * while callers paused mid-sentence and talked over them (call fbea27ba: "Alright, thank you." half a second
 * before the caller went on). Lookup lines stay. LOCAL_VOICE_THANKS_FILLER=on brings it back.
 */
export function thanksFillerOn(): boolean {
  return /^(1|on|true|yes)$/i.test(process.env.LOCAL_VOICE_THANKS_FILLER?.trim() ?? '');
}
/**
 * At most 4 fillers across an entire call (owner, 23 Dec 2026; 2 since 16 Dec): a caller who had heard both waited in
 * silence through every later search and asked "Are you still with me?" (call 25e65ffb). Each language has at least
 * four different lookup lines, so none repeats.
 */
export const MAX_FILLERS_PER_CALL = 4;
export function maxFillersPerCall(): number {
  const raw = process.env.LOCAL_VOICE_MAX_FILLERS?.trim();
  if (raw === '0' || raw === 'off' || raw === 'false') return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 20 ? Math.round(n) : MAX_FILLERS_PER_CALL;
}
// The lines themselves, and how each is chosen: fillers.ts.
export { ALL_FILLERS, ALL_HAUSA_FILLERS, ALL_PIDGIN_FILLERS } from './fillers';
/** After the caller carries on speaking: how long to wait for the rest of their words before answering what was said. */
export const CONTINUATION_WAIT_MS = 2_500;
/**
 * Hold the start of a multi-sentence reply until either every sentence of the
 * round is synthesised, at least this much audio is ready, or the wait runs
 * out. Prevents a pause after a very short first sentence when the next one
 * is not back from the voice yet.
 *
 * Was 4.5 s: a ready first sentence (a 40-character one is about 2.5 s of
 * speech) was held until the 2 s reply deadline on most turns. Measured on
 * the server on 28 Nov 2026, Spitch returns a 46-character sentence in
 * 0.6–1.1 s and the next sentence is made while the first plays (two at a
 * time), so a second of speech in hand covers it. A pause that still happens
 * is logged as voice_local_playback_underrun.
 */
export const MIN_PREBUFFER_MS = 1_000;
/**
 * Silence put between two sentences of a reply. Every clip is trimmed to 30 ms
 * before and 130 ms after its speech (pcm.ts forPlayback), and the voice is
 * sent no full stop, so without this sentences ran into each other 0.16 s
 * apart — breathless. With it the gap is about 0.36 s, a speaker's pause.
 */
export const SENTENCE_GAP_MS = 200;
/**
 * The same silence on a Hausa call. Amina's own pause between two sentences,
 * measured in the owner's recording of the Hausa welcome (29 Nov 2026), is
 * about 0.28 s; with the clip trims that is 30 + 120 + 130 ms. At 200 ms
 * (about 0.36 s) the owner heard Hausa replies pause between sentences
 * instead of reading straight on. LOCAL_VOICE_HAUSA_SENTENCE_GAP_MS tunes it
 * (0 to 1000 ms) without a code change.
 */
export const HAUSA_SENTENCE_GAP_MS = 120;
export function hausaSentenceGapMs(): number {
  const raw = process.env.LOCAL_VOICE_HAUSA_SENTENCE_GAP_MS?.trim();
  if (!raw) return HAUSA_SENTENCE_GAP_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1000 ? Math.round(n) : HAUSA_SENTENCE_GAP_MS;
}
/** Between the two halves of a long sentence split at its comma: a comma's pause. */
export const CLAUSE_GAP_MS = 60;
/**
 * A sentence longer than this is sent to the voice in parts, split at a comma.
 * Measured on the server on 26 Nov 2026: the one long (155-character) sentence
 * was the one the voices read punctuation aloud in.
 */
export const LONG_SENTENCE_CHARS = 120;
export const MAX_PREBUFFER_WAIT_MS = 2_500;
/**
 * The longest a reply's first words wait for the rest to be ready, from the
 * server setting LOCAL_VOICE_PREBUFFER_WAIT_MS (milliseconds, 0–5000), else
 * MAX_PREBUFFER_WAIT_MS. 0 starts every reply as soon as its first sentence is
 * synthesised: the shortest silence after the caller, at the risk of a pause
 * between sentences when the voice is slow. Read on every turn, so a change
 * needs only an api restart.
 */
export function prebufferWaitMs(): number {
  const raw = process.env.LOCAL_VOICE_PREBUFFER_WAIT_MS?.trim();
  if (!raw) return MAX_PREBUFFER_WAIT_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 5_000 ? Math.round(n) : MAX_PREBUFFER_WAIT_MS;
}
/**
 * The longest the caller is left in silence, from the moment their turn was
 * committed, before a reply that is ready starts playing — however long the
 * pre-buffer would still wait for the rest of the reply. The owner's rule
 * (27 Nov 2026): the agent carries on within about 2.5 s of the caller going
 * quiet; recognition's endpointing (~0.8 s, stt.ts) comes before this clock starts.
 * It cannot make the model or the voice faster: a first sentence not yet made
 * plays the moment it is. LOCAL_VOICE_REPLY_DEADLINE_MS (0–8000) on the server.
 */
export const REPLY_DEADLINE_MS = 2_000;
export function replyDeadlineMs(): number {
  const raw = process.env.LOCAL_VOICE_REPLY_DEADLINE_MS?.trim();
  if (!raw) return REPLY_DEADLINE_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 8_000 ? Math.round(n) : REPLY_DEADLINE_MS;
}
const MAX_TOOL_ROUNDS = 6;
/** The fixed limits, and the ones raised above a call's background noise: noise.ts. */
export { BARGE_IN_RMS, CALLER_VOICE_RMS };
/** Caller loudness counts for a barge-in this long after it was heard: recognition's words arrive after the sound. */
export const BARGE_IN_LOUD_WINDOW_MS = 1_000;
/**
 * One word that stops the agent on its own, when it is ALL the caller has
 * said so far. Other single words ("okay", "yes", "mm") are a listener
 * following along and do not.
 */
export const STOP_WORD = /^(stop|wait|no|sorry|hello|excuse me|hold on|one second|one minute)[.!?,]*$/i;

/** LOCAL_VOICE_READY_REPLIES=off gives every turn to the model again. */
function readyRepliesOn(): boolean {
  return !/^(0|off|false|no)$/i.test(process.env.LOCAL_VOICE_READY_REPLIES?.trim() ?? '');
}

/**
 * The reply to a turn that has only one right answer, given without the model (owner, 22 Dec 2026: spend less on
 * OpenAI). It plays from disk at once and saves a request of about 13,000 tokens. The whole turn must be one of
 * these; with anything more in it, null, and the model answers.
 */
export function readyReply(said: string, agentWords: string): { kind: 'place_confirmed' | 'can_hear'; text: string } | null {
  const plain = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, ' ').trim();
  const words = plain(said);
  const lastSentence = clipSentences(agentWords).pop() ?? '';
  const place = /^are you still calling from (.+)\?$/i.exec(lastSentence)?.[1];
  if (place) {
    const rest = words.replace(/^(?:(?:yes|yeah|yep|yup|correct|that's right|that is right)(?: |$))+/, '');
    const tail = rest.replace(/ ?\b(?:please|sir|ma|thank you)$/, '').trim();
    const still = /^(?:still|(?:i am|i'm)(?: still)?(?: (?:there|here))?)?$/.test(tail);
    const named = /^(?:(?:i am|i'm) )?(?:still )?(?:calling )?(?:in|from|at) (.+)$/.exec(tail)?.[1];
    if (rest !== words && (still || named === plain(place))) {
      return { kind: 'place_confirmed', text: 'Thank you for confirming that. Now, how may the Plateau State Government assist you today?' };
    }
  }
  // "Hello?" alone only when they were asked something: after an answer, the model may have to say it again.
  const onlyHello = /^hello(?: hello)*$/.test(words) && lastSentence.endsWith('?');
  if (onlyHello || /^(?:hello )*(?:(?:can you|do you|are you) hear(?:ing)? me(?: now| clearly| well)?|are you (?:still )?there)$/.test(words)) {
    return { kind: 'can_hear', text: `Yes, I can hear you clearly. ${lastSentence.endsWith('?') ? lastSentence : 'Please go ahead.'}` };
  }
  return null;
}

/**
 * All they said is that they are there ("Okay.", "Hello?"). While a reply is being made and none of it has been
 * heard, it changes nothing: the reply answers it. Thrown away and made again, the caller waited about 11 s
 * (22 Dec 2026, call 4bd9ebbc). "Yes" and "No" are answers, and "wait" a request, so they are not here.
 */
export function onlyListening(text: string): boolean {
  return /^(?:(?:okay|ok|alright|all right|hello|mm+|hmm+|mm-?hmm|uh-?huh)[\s.,!?]*){1,3}$/i.test(text.trim());
}

/**
 * "What's on your mind, ma?" was not understood: the caller asked three times what it meant (22 Dec 2026, about 40 s).
 * The plain question instead.
 */
export function plainOffer(sentence: string): string {
  return markedNotSent(sentence).replace(/\bwhat(?:['’]s|\s+is)\s+on\s+your\s+mind\b/i, (m) => (m[0] === 'W' ? 'What' : 'what') + ' would you like help with');
}

/** No sound from the caller's side for this long is a gap in the line, not a late frame. */
const CALLER_GAP_MS = 200;

/** Speech still to play for at least this long: the agent is in the middle of something, not at its last word. */
const MID_SPEECH_FRAMES = 50;

/** Whether what recognition has heard so far, while the agent speaks, is the caller taking the turn. */
export function isBargeIn(text: string, loudForMs: number | null): boolean {
  if (loudForMs === null || loudForMs > BARGE_IN_LOUD_WINDOW_MS) return false;
  const t = text.trim();
  return t.split(/\s+/).filter(Boolean).length >= 2 || STOP_WORD.test(t);
}

/**
 * What reached the call from the caller's side, for the call-ended log line.
 * A call where the caller "was not heard" is told apart at once: no audio
 * frames at all (nothing came from Asterisk), frames but no voice in them
 * (the line delivered silence), or voice but no words (recognition failed).
 */
export interface CallerHearing {
  /** Seconds of caller audio that arrived from Asterisk. */
  audioSecs: number;
  /** Seconds of it loud enough to be speech. */
  voiceSecs: number;
  /** The loudest 20 ms frame (RMS). */
  peak: number;
  /** Recognition results with words in them: in progress, and final. */
  interims: number;
  finals: number;
  /** Times the caller talked over the agent (voice_local_barge_in); also counted when the agent had cut in on them. */
  bargeIns: number;
  /** Times the caller carried on before the agent's reply began (voice_local_continuation). */
  continuations: number;
}

export class VoiceSession {
  readonly transcript: TranscriptTurn[] = [];
  /**
   * Each change of the call's language, and where in the transcript it
   * happened (the per-call quality check, call-quality.ts, tells a switch the
   * caller asked for from one they did not).
   */
  readonly languageSwitches: Array<{ atTranscript: number; language: CallLanguage }> = [];
  /** Set when a bare language word is heard mid-call; awaits caller confirmation before switching. */
  private pendingLanguageSwitch: CallLanguage | null = null;
  /** The call's language before any switch: the caller's saved one, else English. */
  get startLanguage(): CallLanguage {
    return this.setup.initialLanguage ?? 'en';
  }
  private callerFrames = 0;
  private callerVoiceFrames = 0;
  /** Frames loud enough to be speech since the last caller turn was taken (words without voice are not a turn). */
  private voiceFramesSinceTurn = 0;
  /** The background on this call, and the limits raised above it (noise.ts). In `shadow` they are only logged. */
  private readonly noise = new NoiseFloor();
  private readonly noiseMode = noiseLimitsMode();
  /**
   * The levels behind voiceFramesSinceTurn. Judged against the background when the turn ends: in a call's
   * first second it is not known yet, and noise counted then would stand for the caller's voice.
   */
  private levelsSinceTurn: number[] = [];
  /** As lastLoudAt, with the raised limit. */
  private lastOverNoiseAt = 0;
  /** How sure recognition was of this turn's least certain words (0–1). */
  private turnConfidence: number | null = null;
  /** When the last turn was committed, and how much voice it had: late words follow a voiced turn (isLateWords). */
  private lastCommitAt = 0;
  private lastCommitVoiced = 0;
  /** A name was saved on this call (update-caller-profile with fullName succeeded). */
  private nameSaved = false;
  private callerPeak = 0;
  private interims = 0;
  private finals = 0;
  readonly recorder = new CallRecorder();
  outcome: Outcome | null = null;
  failure: string | null = null;
  readonly startedAt: number;

  private readonly now: () => number;
  private messages: ChatMessage[] = [];
  private stt: SttStream | null = null;
  private activeLanguage: CallLanguage = 'en';
  /** The opening asked the caller's language and their answer has not been heard yet. */
  private awaitingLanguage = false;
  /** The caller said something before choosing a language: the model has it, so they are not asked "how may I help?" from disk. */
  private saidBeforeLanguage = false;
  private activeSttLanguage: SttLanguage = 'en';
  private playQueue: Buffer[] = [];
  private playedFrames = 0;
  private pump: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private heard: string[] = [];
  private turnAbort: AbortController | null = null;
  private responding = false;
  /** The model ended the call on an unregistered report and was stopped; only once a call. */
  private endCallHeld = false;
  private pendingTurn = false;
  private queuedUser: string[] = [];
  /** The call-record line of the newest queued words: it becomes the turn's line when they are answered. */
  private queuedUserTranscript = -1;
  private lastCallerSpeech: number;
  /** When recognition last returned the caller's words during this turn (0: none since the last turn began). */
  private lastWordsAt = 0;
  /** The LGA this call saved on the agent's behalf (saveNamedLga), so it is saved once. */
  private lgaSaved = '';
  /** From those words to the turn starting: how long recognition took to decide the caller had finished. */
  private turnEndpointMs: number | null = null;
  private lastActivity: number;
  private nudges = 0;
  private hangupRequested = false;
  private recentLevel = 0;
  private callerIndex = -1;
  private speechChain: Promise<void> = Promise.resolve();
  private spokenThisTurn = '';
  /** This reply, round by round: what was queued to play and when, and where it was recorded (keepOnlyWhatWasHeard). */
  private replyRounds: Array<{ clips: Array<{ text: string; start: number; end: number }>; message?: ChatMessage; record?: VoiceSession['transcript'][number] }> = [];
  private turnPlaybackStarted = false;
  private turnStreamDone = false;
  private turnPendingSynths = 0;
  private turnPrebuffer: Array<{ audio: Buffer; text: string; cached: boolean; clause: boolean }> = [];
  private turnPrebufferMs = 0;
  private prebufferTimer: NodeJS.Timeout | null = null;
  private turnStartedAt = 0;
  private turnFirstText = 0;
  /** When the reply's first sentence was handed to the voice, and when its audio came back. */
  private turnFirstSentence = 0;
  private turnFirstClip = 0;
  /** How recognition ended the turn now being answered, and the silence it had heard. */
  private committedBy: TurnEndSignal | null = null;
  private turnEndedBy: TurnEndSignal | null = null;
  private endSignal: TurnEndSignal | null = null;
  /** Smart Turn: the caller's last 8 s, when they last made a sound, and this turn's judgements. */
  private readonly smartMode = smartTurnMode();
  private recentCaller: Buffer[] = [];
  private lastVoiceAt = 0;
  private judgeTimer: ReturnType<typeof setTimeout> | null = null;
  private judging = false;
  private judgedPause = -1;
  private turnJudgements: Array<{ p: number; at: number; pauseAt: number; voiced: number }> = [];
  /** When the line asked recognition to finalise because Smart Turn heard a finished turn (mode on); 0 when not waiting. */
  private finalizeAsked = 0;
  /** Words recognition has heard of the current segment, not yet finalised: the end of what the caller is saying. */
  private lastInterim = '';
  /** A knowledge search started at the caller's pause, before recognition ended the turn (earlySearchEnabled). */
  private earlySearch: { query: string; promise: Promise<any>; startedAt: number } | null = null;
  private earlySearchesThisTurn = 0;
  /** The caller's loudness: when last above the barge-in level, and since when without a break. */
  private lastLoudAt = 0;
  private loudSince = 0;
  private turnFirstAudio = 0;
  private ackTimer: NodeJS.Timeout | null = null;
  /** When this turn's filler started playing, and which kind it was (for the turn log). */
  private turnFillerAt = 0;
  private turnFillerKind: 'thanks' | 'lookup' | 'hold' | null = null;
  /** The first reply clip's Spitch timing this turn, when it was not from disk. */
  private turnSpitchTiming: SpitchTiming | null = null;
  private ackPlayedThisTurn = false;
  private thanksPlayedInCall = false;
  private holdTimer: NodeJS.Timeout | null = null;
  /** When a waiting caller was judged to need a word for this reply (heard only with LOCAL_VOICE_HOLD_LINES=on). */
  private turnHoldAt = 0;
  /** Smart Turn's last score for the turn being answered; null when it gave none. */
  private turnFinishedScore: number | null = null;
  private lookupLinePlayedThisTurn = false;
  /** The caller turns whose place has been saved, or was asked for again (saveGivenPlace). */
  private readonly placesSettled = new WeakSet<ChatMessage>();
  /**
   * A filler has played and no answer has been heard since. A reply that is restarted because the caller carried
   * on, or talked over the filler, is the same wait for the caller: 30 Nov 2026, one caller turn restarted three
   * times and four fillers played in 24 s. Cleared when the caller hears the answer's first words.
   */
  private fillerAwaitingAnswer = false;
  /** Every filler said in this call, in order: none is repeated (fillers.ts). */
  private fillersSaid: string[] = [];
  /** False once the caller has mentioned distress: from then on, plain acknowledgements only. */
  private calm = true;
  /** Where the caller's words for the turn being answered sit (message and transcript), or -1 for a silence check. */
  private turnUserMessage = -1;
  /** The caller carried on with more of their question after the line had searched for the first part: search again. */
  private questionGrew = false;
  private turnUserTranscript = -1;
  /** The caller carried on speaking before the reply was heard: the next words join the same turn. */
  private continuing = false;
  private continuationTimer: NodeJS.Timeout | null = null;
  /** Holding a turn while the caller reads out digits or spells (turnEnded). */
  private patienceTimer: NodeJS.Timeout | null = null;
  private bargeIns = 0;
  private continuations = 0;
  private patienceSince = 0;
  /**
   * The opening's QUESTION (its last sentence) starts playing at this frame.
   * Until then the caller has not been asked anything: what they say is a
   * reply to the greeting ("good evening"), not an answer. Infinity until the
   * opening has been queued.
   */
  private openingQuestionFrame = Number.POSITIVE_INFINITY;
  /** What the caller said before the opening's question began, held until it does. */
  private saidDuringGreeting: string[] = [];
  /** Re-ask the language question at most once when the caller only says "Okay." / "Hello." */
  private languageReasks = 0;
  /** Whether the caller is a man or a woman, from their voice (voice-gender.ts); decided once per call. */
  private readonly voiceGender = new VoiceGender();
  private genderDecided = false;
  private callerGender: CallerGender | null = null;
  /** Told to the model before its next reply. */
  private pendingGenderNote: string | null = null;
  /** Last language persisted via update-caller-profile in this session (avoids duplicate writes). */
  private savedLanguage: CallLanguage | null = null;
  /** Every reference a tool issued on this call, for the call's summary. */
  readonly issuedReferences: string[] = [];
  /** A report's reference the caller has not been told yet: the line says it if the reply does not (24 Dec 2026). */
  private referenceOwed: string | null = null;
  /** In-flight prefetch search that outlasted PREFETCH_MAX_MS, reused if the model calls search-knowledge next. */
  private pendingPrefetch: { query: string; promise: Promise<any> } | null = null;
  /** Buffered 20 ms caller PCM frames for the current Hausa turn (sent to Spitch on end-of-turn). */
  private turnAudio: Buffer[] = [];
  private transcribing = false;
  private sttAbort: AbortController | null = null;
  /**
   * Aborted when the call ends. The opening's clips are all requested at
   * once; a caller who hangs up during the opening left the rest of them,
   * and their retries, holding Spitch slots that the next callers waited for.
   */
  private readonly callAbort = new AbortController();
  private finishing: Promise<void> | null = null;
  private resolveDone!: () => void;
  readonly done = new Promise<void>((r) => (this.resolveDone = r));

  constructor(
    private readonly deps: SessionDeps,
    private readonly setup: SessionSetup,
  ) {
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
    this.lastCallerSpeech = this.startedAt;
    this.lastActivity = this.startedAt;
    if (setup.callerGender) {
      this.callerGender = setup.callerGender;
      this.genderDecided = true;
      this.pendingGenderNote = callerGenderNote(setup.callerGender);
    }
    if (setup.initialLanguage) {
      this.activeLanguage = setup.initialLanguage;
      this.activeSttLanguage = setup.initialLanguage === 'ha' ? 'ha' : 'en';
      this.savedLanguage = setup.initialLanguage;
    }
  }

  private secs(): number {
    return Math.round((this.now() - this.startedAt) / 100) / 10;
  }

  private clockIndex(): number {
    return Math.floor((this.now() - this.startedAt) / FRAME_MS);
  }

  private sttEvents(): SttEvents {
    return {
      onInterim: (text) => this.onInterim(text),
      onFinal: (text, end, silenceMs, fromFinalize, confidence) => this.onFinal(text, end, silenceMs, fromFinalize, confidence),
      onUtteranceEnd: (silenceMs) => this.turnEnded({ by: 'utterance_end', silenceMs }),
      onError: (err) => this.fail(`speech recognition: ${err.message}`),
    };
  }

  private activeVoice(): CachedSpeech {
    return this.activeLanguage === 'ha' && this.deps.hausaVoice ? this.deps.hausaVoice : this.deps.assistantVoice;
  }

  /**
   * `persist`: save the language as the caller's preference, so their next call
   * starts in it without the question. Only for the caller's own clear choice:
   * their answer to the language question, or an explicit request heard in code
   * (midCallLanguageSwitch). Not when the model switches with set-call-language
   * (review of #183, 30 Nov 2026: a preference saved by mistake skipped the
   * question on every later call).
   */
  private async switchCallLanguage(raw: unknown, persist = true): Promise<Record<string, unknown>> {
    const val = String(raw ?? '').trim().toLowerCase();
    const lang: CallLanguage | null =
      val === 'ha' || val === 'hausa'
        ? 'ha'
        : val === 'pcm' || val === 'pidgin' || val === 'pigin'
          ? 'pcm'
          : val === 'en' || val === 'english'
            ? 'en'
            : null;
    if (!lang) {
      return { ok: false, message: 'Supported languages are "en" (English), "ha" (Hausa), and "pcm" (Nigerian Pidgin).' };
    }
    this.activeLanguage = lang;
    this.turnAudio = [];
    const targetStt: SttLanguage = lang === 'ha' ? 'ha' : 'en';
    if (targetStt !== this.activeSttLanguage && !this.outcome) {
      try {
        const next = await this.deps.stt(this.sttEvents(), { language: targetStt });
        // The caller hung up while it connected: finish() has run and will not close this one.
        const prev = this.outcome ? next : this.stt;
        if (!this.outcome) {
          this.stt = next;
          this.activeSttLanguage = targetStt;
        }
        try {
          prev?.close();
        } catch {
          /* already closed */
        }
      } catch (err: any) {
        this.deps.log('voice_local_stt_switch_failed', { to: targetStt, error: String(err?.message ?? err) });
      }
    }
    if (persist && this.savedLanguage !== lang) {
      this.savedLanguage = lang;
      const label = lang === 'ha' ? 'Hausa' : lang === 'pcm' ? 'Pidgin' : 'English';
      void this.deps.runTool('update-caller-profile', { preferredLanguage: label }).catch(() => undefined);
    }
    this.languageSwitches.push({ atTranscript: this.transcript.length, language: lang });
    this.deps.log('voice_local_language_switched', { language: lang, stt: this.activeSttLanguage, voice: lang === 'ha' && this.deps.hausaVoice ? 'hausa' : 'assistant' });
    return {
      ok: true,
      language: lang,
      message:
        lang === 'ha'
          ? 'Switched to Hausa (Amina voice, Hausa recognition). Continue the call warmly in natural Northern Nigerian Hausa without putting a full stop mid-thought after Jihar Filato.'
          : lang === 'pcm'
            ? 'Switched to Nigerian Pidgin (Lucy voice). Continue the call warmly in natural, respectful Nigerian Pidgin.'
            : 'Continuing in English (Lucy voice).',
    };
  }

  /** Connect recognition, speak the opening. Resolves once the call is live. */
  async start(): Promise<void> {
    this.messages = [{ role: 'system', content: this.setup.systemPrompt }];
    this.awaitingLanguage = this.setup.askLanguage === true && !this.setup.initialLanguage;
    try {
      this.stt = await this.deps.stt(this.sttEvents(), { language: this.activeSttLanguage });
    } catch (err: any) {
      return this.fail(`speech recognition: ${err?.message ?? err}`);
    }
    if (this.outcome) {
      // The caller hung up while it connected: left open, the stream was kept alive until the API restarted.
      try {
        this.stt?.close();
      } catch {
        /* already closed */
      }
      this.stt = null;
      return;
    }
    this.startPump();
    void this.deps.warm?.(this.messages, this.deps.tools, (u) => this.addUsage(u, true)).catch(() => undefined);
    this.watchdog = setInterval(() => this.checkSilence(), 1_000);
    this.watchdog.unref?.();

    const savedNonEnglish = this.setup.initialLanguage === 'ha' || this.setup.initialLanguage === 'pcm';
    const back = savedNonEnglish ? welcomeBackFor(this.setup.welcome, this.activeLanguage) : null;
    const savedWelcome = back?.text ?? null;
    const fullOpening = savedWelcome ? `${plain(this.setup.opening)} ${savedWelcome}`.trim() : plain(this.setup.opening);

    // The opening goes into the history BEFORE it is spoken. A caller who
    // answers while it plays has their words placed after it; recorded after
    // the opening finished, it sat after their question and the reply to it,
    // and the model read the conversation out of order.
    this.messages.push({ role: 'assistant', content: fullOpening });
    this.transcript.push({ role: 'agent', message: fullOpening, atSecs: 0 });
    try {
      await this.speakOpening(this.setup.opening);
      if (back && !this.outcome) {
        this.openingQuestionFrame = this.playedFrames + this.playQueue.length;
        // The general Hausa welcome is the owner's recording when it is on disk.
        const recorded = back.general && this.activeLanguage === 'ha' ? this.deps.hausaWelcome ?? null : null;
        if (recorded) {
          this.enqueue(forPlayback(recorded));
        } else {
          const parts = back.general ? welcomeClipsFor(this.activeLanguage) : clipSentences(back.text);
          for (let i = 0; i < parts.length; i++) {
            if (this.outcome) break;
            const r = await this.activeVoice().speak(pronounced(parts[i], undefined, this.activeLanguage), { personal: this.setup.personal, signal: this.callAbort.signal });
            if (this.outcome) break;
            if (i > 0) this.enqueue(silence(this.sentenceGapMs()));
            this.enqueue(forPlayback(r.audio));
          }
        }
      }
    } catch (err: any) {
      // A call that ended during the opening is not a failed opening.
      if (this.outcome) return;
      return this.fail(`opening: ${err?.message ?? err}`);
    }
    if (this.outcome) return;
    // Fillers are only useful if they are instant, so they are only ever
    // PLAYED from disk. The prerender puts them all there; one still missing
    // is made here, ONE per call, so a fresh server does not queue a dozen
    // syntheses in front of this call's replies (Spitch allows 2 at once).
    const missing = ALL_FILLERS.find((t) => !this.deps.assistantVoice.peek(t));
    if (missing) void this.deps.assistantVoice.speak(missing, { alwaysCache: true }).catch(() => undefined);
  }

  /** Still answering, transcribing, waiting on patience, or still playing: the conversation check waits for this before the next caller line. */
  get busy(): boolean {
    return this.responding || this.transcribing || this.pendingTurn || this.continuing || this.patienceTimer !== null || this.playQueue.length > 0;
  }

  /** What reached the call from the caller (see CallerHearing). */
  /** The model's token use on this call (every request, the warm-up included). */
  readonly llmUsage = { requests: 0, warmups: 0, prompt: 0, cached: 0, output: 0, cacheWrite: 0, reasoning: 0 };
  private addUsage(u: LlmUsage, warmup = false): void {
    if (warmup) this.llmUsage.warmups++;
    else this.llmUsage.requests++;
    this.llmUsage.prompt += u.prompt;
    this.llmUsage.cached += u.cached;
    this.llmUsage.output += u.output;
    this.llmUsage.cacheWrite += u.cacheWrite ?? 0;
    this.llmUsage.reasoning += u.reasoning ?? 0;
  }

  get hearing(): CallerHearing {
    const secs = (frames: number) => Math.round((frames * FRAME_MS) / 100) / 10;
    return {
      audioSecs: secs(this.callerFrames),
      voiceSecs: secs(this.callerVoiceFrames),
      peak: Math.round(this.callerPeak),
      interims: this.interims,
      finals: this.finals,
      bargeIns: this.bargeIns,
      continuations: this.continuations,
    };
  }

  private lastCallerFrameAt = 0;

  /** One AudioSocket audio frame from the caller. */
  onCallerAudio(frame: Buffer): void {
    if (this.outcome) return;
    this.callerIndex = Math.max(this.callerIndex + 1, this.clockIndex());
    this.recorder.add('caller', this.callerIndex, frame);
    const level = rms(frame);
    this.callerFrames++;
    this.lastCallerFrameAt = this.now();
    if (this.noiseMode !== 'off') this.noise.add(level);
    const raised = this.noise.limits();
    const limits = this.noiseMode === 'on' ? raised : { voice: CALLER_VOICE_RMS, loud: BARGE_IN_RMS };
    if (this.noiseMode !== 'off' && level > CALLER_VOICE_RMS) this.levelsSinceTurn.push(level);
    if (level > raised.loud) this.lastOverNoiseAt = this.now();
    if (level > limits.voice) {
      this.callerVoiceFrames++;
      this.voiceFramesSinceTurn++;
    }
    if (level > this.callerPeak) this.callerPeak = level;
    this.recentLevel = this.recentLevel * 0.7 + level * 0.3;
    if (level > limits.loud) {
      const t = this.now();
      if (!this.lastLoudAt || t - this.lastLoudAt > 300) this.loudSince = t;
      this.lastLoudAt = t;
    }
    this.listenForGender(frame, level, limits.voice);
    if (this.deps.smartTurn) {
      if (this.recentCaller.length >= SMART_TURN_FRAMES) this.recentCaller.shift();
      this.recentCaller.push(Buffer.from(frame));
    }
    if (level > limits.voice) {
      this.lastVoiceAt = this.now();
      // They went on: whatever was asked of recognition, the turn is not over.
      this.finalizeAsked = 0;
      if (this.deps.smartTurn || earlySearchEnabled()) this.armPauseCheck();
    }
    if (this.activeLanguage === 'ha' && this.deps.hausaStt && !this.inGreeting() && this.playQueue.length === 0) {
      if (this.turnAudio.length >= 1_250) this.turnAudio.shift();
      this.turnAudio.push(Buffer.from(frame));
    }
    this.stt?.send(frame);
  }

  /**
   * The caller's voice, while the line is quiet (never the agent's own voice
   * coming back), until it says man or woman. Then the model is told before its
   * next reply, and the caller's record keeps it for the next call. Once per
   * call; the caller's own words ("I am a woman") still win, through the model.
   */
  private listenForGender(frame: Buffer, level: number, voiceLimit: number): void {
    if (this.genderDecided) return;
    if (level <= voiceLimit || this.playQueue.length > 0) {
      this.voiceGender.gap();
      return;
    }
    this.voiceGender.add(frame);
    if (this.callerVoiceFrames % 25 !== 0) return;
    const v = this.voiceGender.verdict();
    if (!v.gender) return;
    this.genderDecided = true;
    this.deps.log('voice_local_caller_gender', { gender: v.gender, hz: v.hz, voiced: v.voiced });
    this.callerGender = v.gender;
    this.pendingGenderNote = callerGenderNote(v.gender);
    void this.deps.runTool('update-caller-profile', { gender: v.gender, genderSource: 'voice' }).catch(() => undefined);
  }

  /** The gender note goes in just before the caller's latest words, so the model reads it with them. */
  private applyGenderNote(): void {
    if (!this.pendingGenderNote) return;
    let at = this.messages.length;
    for (let i = this.messages.length - 1; i >= 1; i--) {
      if (this.messages[i].role === 'user') {
        at = i;
        break;
      }
      if (this.messages[i].role === 'assistant') break;
    }
    this.messages.splice(at, 0, { role: 'user', content: this.pendingGenderNote });
    // The caller's message moved down one: words they add to it must not join the note.
    if (at <= this.turnUserMessage) this.turnUserMessage++;
    this.pendingGenderNote = null;
  }

  /** Asterisk said the caller hung up, or the socket closed. */
  callerHungUp(): void {
    if (this.outcome) return;
    this.keepOnlyWhatWasHeard();
    // Words recognition had not finished with are what they said last: kept for the record and the summary.
    const last = [...this.heard, this.lastInterim].join(' ').replace(/\s+/g, ' ').trim();
    if (last) this.transcript.push({ role: 'user', message: last, atSecs: this.secs() });
    void this.finish('caller_hung_up');
  }

  // ── Listening ─────────────────────────────────────────────────────────────

  /** A reply to the caller's last turn is being made, and none of it has been heard yet. */
  private replyUnheard(): boolean {
    return this.responding && !this.turnFirstAudio && this.turnUserMessage >= 0 && !this.hangupRequested && !this.continuing;
  }

  /** The agent is being heard, with more to come. */
  private midSpeech(): boolean {
    return this.playQueue.length >= MID_SPEECH_FRAMES || (this.responding && !!this.turnFirstAudio);
  }

  /**
   * The reply was dropped before any of it was heard, so it was never said: it leaves the history and the record. Kept,
   * the model took its question as asked and its answer as given (22 Dec 2026). What its tools did stays.
   */
  private forgetUnheardReply(): void {
    for (let i = this.messages.length - 1; i > this.turnUserMessage; i--) {
      const m = this.messages[i] as { role: string; content: unknown; tool_calls?: unknown[] };
      if (m.role !== 'assistant') continue;
      if (m.tool_calls?.length) m.content = null;
      else this.messages.splice(i, 1);
    }
    for (let i = this.transcript.length - 1; this.turnUserTranscript >= 0 && i > this.turnUserTranscript; i--) {
      const t = this.transcript[i];
      if (t.role !== 'agent') continue;
      if (t.toolCalls?.length) t.message = '';
      else this.transcript.splice(i, 1);
    }
  }

  /**
   * What the line found for half a question goes when the caller says the rest. 22 Dec 2026, call 64165a39: "Do you have
   * any project at all?" (pause) "ongoing in Mangu?" was answered from the first half's result, a page that only counts
   * projects, so the caller was told there are 55 and not one name. What the model searched for itself stays.
   */
  private forgetHalfSearch(): void {
    this.questionGrew = true;
    for (let i = this.messages.length - 1; i > this.turnUserMessage; i--) {
      const m = this.messages[i];
      if (m.role === 'user' && String(m.content ?? '').startsWith(PREFETCHED_SEARCH_NOTE)) this.messages.splice(i, 1);
    }
  }

  private onInterim(text: string): void {
    if (text) {
      this.lastInterim = text;
      this.interims++;
      this.lastWordsAt = this.now();
      // Open the voice TCP/TLS connection while the caller is still speaking so the reply doesn't pay for it.
      if (!this.inGreeting()) this.warmVoice('speech');
    }
    this.lastCallerSpeech = this.now();
    this.lastActivity = this.now();
    // It may be the start of more ("Okay, I am calling about…"): the next words decide.
    if (this.replyUnheard() && onlyListening(text)) return;
    // The caller carries on after a pause, before any of the reply has been
    // heard: they had not finished ("I'm calling you from … Rantya"). The
    // reply to the first half is dropped and the whole answer is taken as one
    // turn. Answered in halves, the first half got the question asked again,
    // and the second ("Okay, go ahead") was taken as a yes to it.
    if (this.replyUnheard()) {
      // Reverted 30 Nov 2026 (#193): judging "a repeat" first let the filler and the answer play over a caller
      // still talking, and dropped answers that restated earlier words. The caller speaking stops the agent at once.
      this.continuing = true;
      this.abortReplyQuietly();
      this.forgetUnheardReply();
      this.continuations++;
      this.deps.log('voice_local_continuation');
      // Recognition may yet finalise nothing (a cough heard as a word): the
      // turn is then answered as it stood, rather than left in silence.
      if (this.continuationTimer) clearTimeout(this.continuationTimer);
      this.continuationTimer = setTimeout(() => {
        this.continuationTimer = null;
        if (!this.continuing || this.outcome) return;
        this.continuing = false;
        if (!this.responding) {
          this.beginTurnClock();
          void this.respond();
        }
      }, CONTINUATION_WAIT_MS);
      this.continuationTimer.unref?.();
      return;
    }
    // Barge-in: the caller is talking over us. Words recognised AND real
    // level, so a cough or a generator does not cut the assistant off.
    // Never while the opening is still before its question: the greeting and
    // the recording notice are played whole, and a caller saying "good evening"
    // back to the Governor is not talking over anyone.
    if (this.inGreeting()) return;
    // "Hello?" and "Okay" while the agent speaks: they are there, and the rest of the sentence answers them. Stopped for
    // it, the agent began again each time, and a reference number was started eight times (22 Dec 2026, call a882ce35).
    if (this.midSpeech() && onlyListening(text)) return;
    // "Okay, bye bye" said back to the farewell: it is finished, not started again.
    if (this.hangupRequested && onlyClosing(text)) return;
    const loudFor = this.lastLoudAt ? this.now() - this.lastLoudAt : null;
    if ((this.playQueue.length > 0 || this.responding) && isBargeIn(text, loudFor)) {
      this.interrupt(text);
    }
  }

  private onFinal(text: string, endOfTurn: boolean, silenceMs?: number, fromFinalize?: boolean, confidence?: number): void {
    if (text && this.calm && isDistress(text)) this.calm = false;
    if (text) {
      this.lastInterim = '';
      this.finals++;
      this.heard.push(text);
      if (confidence != null) this.turnConfidence = Math.min(this.turnConfidence ?? 1, confidence);
      // The end-of-turn result comes AFTER recognition's own silence wait, so
      // it is not when the caller stopped; segments within the turn are. A
      // finalised one (Smart Turn) comes after the line's own wait: the caller
      // stopped when their sound did.
      if (fromFinalize && this.lastVoiceAt) this.lastWordsAt = Math.max(this.lastWordsAt, this.lastVoiceAt);
      else if (!endOfTurn) this.lastWordsAt = this.now();
      // Hausa recognition often sends no words before the end of the turn, so the last words timed were from an
      // earlier turn (30 Nov 2026: endpoint_ms 11381 for a 1.5 s wait). The caller stopped silenceMs ago.
      else if (silenceMs != null && this.now() - this.lastWordsAt > silenceMs + STALE_WORDS_MS) this.lastWordsAt = this.now() - silenceMs;
      this.lastCallerSpeech = this.now();
      this.lastActivity = this.now();
    }
    if (endOfTurn) {
      this.finalizeAsked = 0;
      this.turnEnded({ by: 'speech_final', silenceMs });
    } else if (fromFinalize && this.finalizeAsked) {
      this.finalizeAsked = 0;
      this.turnEnded({ by: 'smart_turn' });
    }
  }

  /**
   * Once the caller has been quiet for smartTurnQuietMs(): judge the turn
   * (Smart Turn) and start the knowledge search early. A timer, because some
   * carriers send no audio while the caller is silent.
   */
  private armPauseCheck(): void {
    if (this.judgeTimer) return;
    const wait = smartTurnQuietMs();
    const tick = () => {
      this.judgeTimer = null;
      if (this.outcome) return;
      const quiet = this.now() - this.lastVoiceAt;
      if (quiet < wait - 5) {
        this.judgeTimer = setTimeout(tick, wait - quiet);
        this.judgeTimer.unref?.();
        return;
      }
      this.startEarlySearch();
      void this.judgeTurn();
    };
    this.judgeTimer = setTimeout(tick, wait);
    this.judgeTimer.unref?.();
  }

  /**
   * The caller has paused after what sounds like a question for the records:
   * search with the words heard so far, while recognition is still waiting to
   * be sure the turn is over (0.8–1.5 s). On 17 Dec 2026 the search the line
   * makes before asking the model (respond, PREFETCH) started only after that
   * wait, and replies that needed one took 6.6 s of silence against 3.7 s.
   * The result is used only if the caller's final words are the same question
   * (sameQuestion); otherwise the line searches again, as before.
   */
  private startEarlySearch(): void {
    if (!earlySearchEnabled() || !prefetchSearchEnabled() || this.outcome) return;
    if (this.activeLanguage === 'ha' || this.inGreeting() || this.awaitingLanguage || this.responding) return;
    if (this.earlySearchesThisTurn >= 3) return;
    const words = [...this.heard, this.lastInterim].join(' ').replace(/\s+/g, ' ').trim();
    if (!words || !asksForInformation(words) || isMedicalEmergency(words) || words === this.earlySearch?.query) return;
    this.earlySearchesThisTurn++;
    this.earlySearch = { query: words, promise: this.deps.runTool('search-knowledge', { query: words }).catch(() => null), startedAt: this.now() };
  }

  /** The early search, if it was for the question the caller ended up asking; cleared either way. */
  private takeEarlySearch(finalWords: string): { promise: Promise<any>; startedAt: number } | null {
    const early = this.earlySearch;
    this.earlySearch = null;
    if (!early) return null;
    if (!sameQuestion(early.query, finalWords)) {
      this.deps.log('voice_local_early_search_unused');
      return null;
    }
    return early;
  }

  /**
   * Has the caller finished? Smart Turn's answer is kept for the turn's log
   * line (voice_local_smart_turn). With LOCAL_VOICE_SMART_TURN=on, a sure
   * "finished" asks recognition to finalise the words now; the turn then ends
   * when they come back, through the same checks as any other end (a number
   * being read out, a sentence that sounds unfinished). Never in Hausa, which
   * the model does not know, nor while the line itself is talking.
   */
  private async judgeTurn(): Promise<void> {
    const judge = this.deps.smartTurn;
    if (!judge || this.judging || this.outcome) return;
    if (this.activeLanguage === 'ha' || this.inGreeting() || this.responding || this.playQueue.length > 0) return;
    if (this.voiceFramesSinceTurn < MIN_VOICE_FRAMES) return;
    const pauseAt = this.lastVoiceAt;
    if (pauseAt === this.judgedPause) return;
    this.judgedPause = pauseAt;
    const voiced = this.voiceFramesSinceTurn;
    this.judging = true;
    let p: number;
    try {
      p = await judge.judge(Buffer.concat(this.recentCaller));
    } catch {
      return;
    } finally {
      this.judging = false;
    }
    if (this.outcome) return;
    this.turnJudgements.push({ p, at: this.now(), pauseAt, voiced });
    if (this.smartMode !== 'on' || p < smartTurnThreshold()) return;
    // They went on while it was judged, or the line is already answering.
    if (this.lastVoiceAt !== pauseAt || this.responding || !this.stt?.finalize) return;
    this.finalizeAsked = this.now();
    this.stt.finalize();
  }

  /**
   * One line per caller turn Smart Turn judged: how sure it was at the last
   * pause, how often it called a pause finished when the caller went on (each
   * one a caller it would have cut off), and how much sooner it could have
   * answered than the line did. No words of the caller's.
   */
  private logSmartTurn(signal: TurnEndSignal | null, voiced: number): void {
    const js = this.turnJudgements;
    this.turnJudgements = [];
    this.turnFinishedScore = js.length ? js[js.length - 1].p : null;
    this.finalizeAsked = 0;
    if (!js.length) return;
    const thr = smartTurnThreshold();
    const last = js[js.length - 1];
    const lastHeld = voiced - last.voiced < WENT_ON_FRAMES;
    this.deps.log('voice_local_smart_turn', {
      mode: this.smartMode,
      ended_by: signal?.by ?? null,
      checks: js.length,
      false_finish: js.filter((j) => j.p >= thr && voiced - j.voiced >= WENT_ON_FRAMES).length,
      last_p: Math.round(last.p * 100) / 100,
      judged_ms: last.at - last.pauseAt,
      saved_ms: last.p >= thr && lastHeld ? Math.max(0, this.now() - last.at) : null,
      language: this.activeLanguage,
    });
  }

  /**
   * Recognition says the caller has finished. While they are reading out a
   * number or spelling a name, a short pause between groups ("0803 … 123 …")
   * is not the end (the ElevenLabs line had spellingPatience for this): the
   * turn is held until they have been quiet for spellingPatienceMs().
   */
  private turnEnded(signal: TurnEndSignal): void {
    this.endSignal = signal;
    const heard = this.heard.join(' ');
    const wait = spellingPatienceMs();
    if (wait > 0 && !this.inGreeting() && stillSpelling(heard, lastAgentWords(this.messages))) {
      const quietFor = this.now() - this.lastCallerSpeech;
      if (this.patienceTimer) clearTimeout(this.patienceTimer);
      if (!this.patienceSince) this.patienceSince = this.now();
      this.patienceTimer = setTimeout(() => {
        this.patienceTimer = null;
        if (this.outcome || !this.heard.length) return;
        // More words came while waiting: wait for the quiet after them.
        if (this.now() - this.lastCallerSpeech < wait - 20) return this.turnEnded(signal);
        this.deps.log('voice_local_spelling_patience', { waited_ms: this.now() - this.patienceSince, digits: digitsSpoken(this.heard.join(' ')).length });
        this.patienceSince = 0;
        this.endSignal = signal;
        this.commitTurn();
      }, Math.max(0, wait - quietFor));
      this.patienceTimer.unref?.();
      return;
    }
    // The caller stopped mid-sentence ("My road is bad because…", "…da", "…wey"): wait for the rest,
    // as for a number being read out. 30 Nov 2026: in 6 hours, 18 turns were ended while the caller had
    // more to say and 15 times they were still talking when the agent began (the complaint: it "interjects").
    const unfinishedWait = unfinishedPatienceMs();
    const hausaYes = this.activeLanguage === 'ha' && hausaShortYes(heard);
    if (unfinishedWait > 0 && !this.inGreeting() && !this.awaitingLanguage && !hausaYes && soundsUnfinished(heard)) {
      const quietFor = this.now() - this.lastCallerSpeech;
      if (quietFor < unfinishedWait - 20) {
        if (this.patienceTimer) clearTimeout(this.patienceTimer);
        if (!this.patienceSince) this.patienceSince = this.now();
        this.patienceTimer = setTimeout(() => {
          this.patienceTimer = null;
          if (this.outcome || !this.heard.length) return;
          // More words came while waiting: judge the sentence again.
          if (this.now() - this.lastCallerSpeech < unfinishedWait - 20) return this.turnEnded(signal);
          this.deps.log('voice_local_unfinished_wait', { waited_ms: this.now() - this.patienceSince });
          this.patienceSince = 0;
          this.endSignal = signal;
          this.commitTurn();
        }, Math.max(0, unfinishedWait - quietFor));
        this.patienceTimer.unref?.();
        return;
      }
    }
    if (this.patienceTimer) {
      clearTimeout(this.patienceTimer);
      this.patienceTimer = null;
      this.patienceSince = 0;
    }
    this.commitTurn();
  }

  private commitTurn(): void {
    const said = this.heard.join(' ').trim();
    const signal = this.endSignal;
    this.endSignal = null;
    if (!said || this.outcome) return;
    // Words, but no voice behind them: the line's audio arrived and none of it since the last turn was
    // loud enough to be speech. Recognition wrote them from noise or silence; they are not the caller's.
    const voiceLimit = this.noise.limits().voice;
    const overNoise = this.levelsSinceTurn.filter((l) => l > voiceLimit).length;
    this.levelsSinceTurn = [];
    const voiced = this.noiseMode === 'on' ? overNoise : this.voiceFramesSinceTurn;
    this.voiceFramesSinceTurn = 0;
    const confidence = this.turnConfidence;
    this.turnConfidence = null;
    // Recognition can finalise the last words of a turn after the turn has ended: their voice was
    // counted in that turn, not this one. 19 Dec 2026, call 73e4d654: "Okay, my name is Samuel" ended
    // the turn and "Wilson" came 4.6 s later with 60 ms of voice; dropped, the agent asked for the
    // surname the caller had already given. Words that close behind a voiced turn are the caller's.
    const lateWords = voiced < MIN_VOICE_FRAMES && isLateWords(this.now() - this.lastCommitAt, this.lastCommitVoiced);
    if (lateWords) this.deps.log('voice_local_late_words', { words: said.split(/\s+/).length, after_ms: this.now() - this.lastCommitAt });
    // Counts and levels only, never the caller's words (turn-latency.py reads these).
    if (this.noiseMode !== 'off') {
      this.deps.log('voice_local_noise_check', {
        mode: this.noiseMode,
        background: Math.round(this.noise.level),
        voice_limit: Math.round(voiceLimit),
        words: said.split(/\s+/).length,
        voiced_ms: voiced * FRAME_MS,
        over_noise_ms: overNoise * FRAME_MS,
        // Dropped by the raised limits as words with no voice behind them.
        would_drop: requireVoiceForWords() && !lateWords && this.callerFrames >= MIN_AUDIO_FRAMES_TO_JUDGE && overNoise < MIN_VOICE_FRAMES,
        confidence: confidence === null ? null : Math.round(confidence * 100) / 100,
      });
    }
    if (requireVoiceForWords() && !lateWords && this.callerFrames >= MIN_AUDIO_FRAMES_TO_JUDGE && voiced < MIN_VOICE_FRAMES) {
      this.heard = [];
      this.turnAudio = [];
      this.turnJudgements = [];
      this.lastInterim = '';
      this.earlySearch = null;
      this.earlySearchesThisTurn = 0;
      this.deps.log('voice_local_words_without_voice', { words: said.split(/\s+/).length, voiced_ms: voiced * FRAME_MS });
      return;
    }
    this.committedBy = signal;
    this.lastCommitAt = this.now();
    this.lastCommitVoiced = lateWords ? 0 : voiced;
    this.logSmartTurn(signal, voiced);
    this.heard = [];
    this.lastInterim = '';
    this.earlySearchesThisTurn = 0;
    this.nudges = 0;
    if (this.inGreeting()) {
      // Before the opening has asked its question. Answered now, "Good." (from
      // "good evening" to the Governor) was taken as the answer to "Are you
      // still calling from Rockhaven?", and the reply "Thank you for
      // confirming" played the moment that question ended.
      this.turnAudio = [];
      this.saidDuringGreeting.push(said);
      this.transcript.push({ role: 'user', message: said, atSecs: this.secs() });
      return;
    }
    if (this.continuing && this.turnUserMessage >= 0) {
      // The rest of the answer whose first half was already committed.
      this.turnAudio = [];
      this.continuing = false;
      if (this.continuationTimer) clearTimeout(this.continuationTimer);
      const m = this.messages[this.turnUserMessage] as { role: 'user'; content: string };
      const half = m.content;
      m.content = `${half} ${said}`;
      if (!sameQuestion(half, m.content)) this.forgetHalfSearch();
      if (this.turnUserTranscript >= 0) this.transcript[this.turnUserTranscript].message += ` ${said}`;
      if (this.responding) {
        // The dropped reply is still unwinding; it answers the whole turn when it has.
        this.pendingTurn = true;
        this.abortReplyQuietly();
        return;
      }
      this.beginTurnClock();
      void this.respond();
      return;
    }
    if (this.awaitingLanguage && !this.responding) {
      this.turnAudio = [];
      this.transcript.push({ role: 'user', message: said, atSecs: this.secs() });
      void this.answerLanguageQuestion(said);
      return;
    }
    // Spoke over a reply instead (a "still there?" check): the question is not answered now, and is not asked again.
    this.awaitingLanguage = false;
    if (this.transcribing) {
      // Spitch is still finishing the previous Hausa turn; queue this follow-up so it runs right after.
      this.turnAudio = [];
      this.transcript.push({ role: 'user', message: said, atSecs: this.secs() });
      this.queuedUser.push(said);
      this.queuedUserTranscript = this.transcript.length - 1;
      this.pendingTurn = true;
      return;
    }
    if (this.replyUnheard() && !this.pendingTurn && onlyListening(said)) {
      this.turnAudio = [];
      const m = this.messages[this.turnUserMessage] as { role: 'user'; content: string };
      m.content = `${m.content} ${said}`;
      if (this.turnUserTranscript >= 0) this.transcript[this.turnUserTranscript].message += ` ${said}`;
      this.deps.log('voice_local_reply_kept', { words: said.split(/\s+/).length });
      return;
    }
    if (this.midSpeech() && !this.pendingTurn && onlyListening(said)) {
      this.turnAudio = [];
      this.transcript.push({ role: 'user', message: said, atSecs: this.secs() });
      this.deps.log('voice_local_kept_talking', { words: said.split(/\s+/).length });
      return;
    }
    if (this.hangupRequested) {
      if (onlyClosing(said)) {
        this.turnAudio = [];
        this.transcript.push({ role: 'user', message: said, atSecs: this.secs() });
        return;
      }
      // They have something to say after all: the farewell stops and they are answered.
      if (!this.responding) this.interrupt(said);
    }
    if (this.responding) {
      // They spoke while we were still answering. Their words go into the
      // history AFTER whatever we had already said, once the interrupted turn
      // has recorded it — pushed now, they would land before it, and the model
      // would read its own cut-off sentence as the latest thing in the call.
      this.turnAudio = [];
      this.transcript.push({ role: 'user', message: said, atSecs: this.secs() });
      this.queuedUser.push(said);
      this.queuedUserTranscript = this.transcript.length - 1;
      this.interrupt(said);
      this.pendingTurn = true;
      return;
    }
    if (this.activeLanguage === 'ha' && this.deps.hausaStt && this.turnAudio.length > 0) {
      const pcm = Buffer.concat(this.turnAudio.splice(0));
      void this.commitHausaTurnWithSpitch(said, pcm);
      return;
    }
    this.turnAudio = [];
    this.transcript.push({ role: 'user', message: said, atSecs: this.secs() });
    if (this.maybeHandleMidCallLanguageSwitch(said)) return;
    const ready = this.activeLanguage === 'en' && readyRepliesOn() ? readyReply(said, this.lastAgentWords()) : null;
    if (ready && !(ready.kind === 'place_confirmed' && this.saidBeforeLanguage)) {
      this.messages.push({ role: 'user', content: said });
      this.deps.log('voice_local_ready_reply', { kind: ready.kind });
      void this.speakFixed(ready.text);
      return;
    }
    this.messages.push({ role: 'user', content: said });
    this.turnUserMessage = this.messages.length - 1;
    this.turnUserTranscript = this.transcript.length - 1;
    this.beginTurnClock();
    void this.respond();
  }

  /**
   * Re-transcribe a completed Hausa turn with Spitch (`language=ha`), falling
   * back seamlessly to Deepgram's transcript on error, timeout, or empty result.
   */
  private async commitHausaTurnWithSpitch(fallbackSaid: string, pcm: Buffer): Promise<void> {
    this.transcribing = true;
    const abort = new AbortController();
    this.sttAbort = abort;
    const started = this.now();
    let spitchText: string | null = null;
    try {
      spitchText = (await this.deps.hausaStt?.(pcm, abort.signal)) ?? null;
    } catch {
      spitchText = null;
    } finally {
      if (this.sttAbort === abort) this.sttAbort = null;
      this.transcribing = false;
    }
    if (this.outcome) return;
    const said = spitchText?.trim() || fallbackSaid;
    if (said && this.calm && isDistress(said)) this.calm = false;
    this.deps.log('voice_local_hausa_stt', {
      provider: spitchText?.trim() ? 'spitch' : 'deepgram_fallback',
      ms: this.now() - started,
      chars: said.length,
    });
    this.transcript.push({ role: 'user', message: said, atSecs: this.secs() });
    if (this.maybeHandleMidCallLanguageSwitch(said)) return;
    this.messages.push({ role: 'user', content: said });
    this.turnUserMessage = this.messages.length - 1;
    this.turnUserTranscript = this.transcript.length - 1;
    this.beginTurnClock();
    void this.respond();
  }

  /**
   * Handle a potential mid-call language switch:
   * - Explicit switch request ("switch to Pidgin", "I said Hausa") switches immediately.
   * - Bare language word ("Pidgin.", "Hausa.") asks the caller to confirm first so an
   *   unclear/misheard word (like "PICTDA" -> "Pidgin") never flips the call unasked.
   */
  private maybeHandleMidCallLanguageSwitch(said: string): boolean {
    if (this.pendingLanguageSwitch) {
      const pending = this.pendingLanguageSwitch;
      this.pendingLanguageSwitch = null;
      if (confirmsLanguageSwitch(said, pending)) {
        void this.handleMidCallLanguageSwitch(pending, said);
        return true;
      }
      return false;
    }
    const detail = midCallLanguageSwitchDetail(said, this.activeLanguage);
    if (!detail) return false;
    if (detail.explicit) {
      void this.handleMidCallLanguageSwitch(detail.language, said);
      return true;
    }
    this.pendingLanguageSwitch = detail.language;
    void this.askToConfirmLanguageSwitch(detail.language, said);
    return true;
  }

  private async askToConfirmLanguageSwitch(lang: CallLanguage, said: string): Promise<void> {
    const prompt = confirmLanguageSwitchPrompt(lang, this.activeLanguage);
    this.messages.push({ role: 'user', content: said });
    this.messages.push({ role: 'assistant', content: prompt });
    this.transcript.push({ role: 'agent', message: prompt, atSecs: this.secs() });
    this.deps.log('voice_local_language_confirm', { from: this.activeLanguage, candidate: lang });
    try {
      const r = await this.activeVoice().speak(pronounced(prompt, undefined, this.activeLanguage), { personal: [] });
      if (!this.outcome) this.enqueue(forPlayback(r.audio));
    } catch (err: any) {
      this.fail(`speech: ${err?.message ?? err}`);
    }
  }

  /**
   * Switch voice & STT BEFORE calling the LLM when the caller explicitly asks
   * to change language mid-call (e.g. "I said Hausa, and you're speaking in English"),
   * so Amina speaks the apology/reply from the very first word instead of Lucy.
   */
  private async handleMidCallLanguageSwitch(lang: CallLanguage, said: string): Promise<void> {
    const name = lang === 'ha' ? 'Hausa' : lang === 'pcm' ? 'Nigerian Pidgin' : 'English';
    await this.switchCallLanguage(lang);
    if (this.outcome) return;
    this.messages.push({
      role: 'user',
      content: `[The caller asked to switch to ${name} for this call. Reply ONLY in ${name} from now on.]\n${said}`,
    });
    this.turnUserMessage = this.messages.length - 1;
    this.turnUserTranscript = this.transcript.length - 1;
    this.beginTurnClock();
    void this.respond();
  }

  /**
   * The caller's answer to the opening's language question, heard in code so
   * it works on every call (left to the model, it was skipped). Hausa or
   * Pidgin: recognition, voice and the model switch, and the model asks how
   * it can help in that language. English alone: the welcome the opening
   * would have said, straight from the voice. No language named, or a choice
   * with their reason for calling: an ordinary turn, answered in the language
   * chosen (English if none).
   */
  private async answerLanguageQuestion(said: string): Promise<void> {
    this.awaitingLanguage = false;
    const lang = languageChoice(said);
    const asTurn = (note?: string) => {
      if (note) this.messages.push({ role: 'user', content: note });
      this.messages.push({ role: 'user', content: said });
      this.turnUserMessage = this.messages.length - 1;
      this.turnUserTranscript = this.transcript.length - 1;
      this.beginTurnClock();
      void this.respond();
    };
    this.deps.log('voice_local_language_answer', { chose: lang ?? 'none', words: said.split(/\s+/).length });
    if (!lang) {
      // Nothing moves on until they choose (owner, 22 Dec 2026): not for noise, nor for people talking near the phone.
      // Asked twice more at most, so a caller who never names a language is still helped. Distress never waits.
      if (this.languageReasks < MAX_LANGUAGE_REASKS && !isDistress(said)) {
        this.awaitingLanguage = true;
        this.languageReasks++;
        if (said.trim().split(/\s+/).length > 3 && !isGreetingReply(said)) this.saidBeforeLanguage = true;
        this.messages.push({ role: 'user', content: said });
        this.messages.push({ role: 'assistant', content: LANGUAGE_QUESTION });
        this.transcript.push({ role: 'agent', message: LANGUAGE_QUESTION, atSecs: this.secs() });
        try {
          const r = await this.deps.assistantVoice.speak(LANGUAGE_QUESTION, { personal: this.setup.personal });
          if (!this.outcome) this.enqueue(forPlayback(r.audio));
        } catch (err: any) {
          this.fail(`speech: ${err?.message ?? err}`);
        }
        return;
      }
      return asTurn();
    }
    const name = lang === 'ha' ? 'Hausa' : lang === 'pcm' ? 'Nigerian Pidgin' : 'English';
    // A call we placed: the inbound welcomes on disk do not fit, so in Hausa and Pidgin the model says why we rang.
    if (this.setup.outgoingMessage && lang !== 'en') {
      await this.switchCallLanguage(lang);
      if (this.outcome) return;
      return asTurn(outgoingMessageNote(name, this.setup.outgoingMessage));
    }
    if (!onlyAChoice(said)) {
      if (lang !== 'en') await this.switchCallLanguage(lang);
      if (this.outcome) return;
      return asTurn(`[The caller chose ${name} for this call. Reply only in ${name} from now on.]`);
    }
    // Instant welcome from disk for English, Hausa, and Pidgin (zero LLM round trip).
    // Kick off STT hot-swap in parallel: switchCallLanguage sets activeLanguage
    // synchronously before its first await, so activeVoice() already selects Amina for Hausa.
    const switching = lang !== 'en' ? this.switchCallLanguage(lang) : null;
    // A returning caller is welcomed back by name, with the location check, in the language they
    // chose (welcomeBackFor); anyone else gets the general welcome in it.
    const backFull = lang === 'en' ? null : welcomeBackFor(this.setup.welcome, lang);
    const greeted = (t: string) => (this.setup.greetedByName ? withoutWelcomeBack(t) : t);
    const back = backFull ? { ...backFull, text: backFull.general ? backFull.text : greeted(backFull.text) } : null;
    const welcome = back ? back.text : greeted(welcomeFor(lang, this.setup.welcome));
    if (lang !== 'en') {
      this.messages.push({ role: 'user', content: `[The caller chose ${name} for this call. Reply only in ${name} from now on.]` });
    }
    this.messages.push({ role: 'user', content: said });
    this.messages.push({ role: 'assistant', content: welcome });
    this.transcript.push({ role: 'agent', message: welcome, atSecs: this.secs() });
    // Hausa: the owner's recording of the general welcome (hausa-welcome.ts), when it is on disk.
    const recorded = lang === 'ha' && (!back || back.general) ? this.deps.hausaWelcome ?? null : null;
    if (recorded) {
      if (!this.outcome) this.enqueue(forPlayback(recorded));
      if (switching) await switching;
      return;
    }
    this.warmVoice('turn');
    try {
      const parts = back && !back.general ? clipSentences(back.text) : lang === 'en' && this.setup.greetedByName ? clipSentences(welcome) : welcomeClipsFor(lang, this.setup.welcome);
      const pending = parts.map((p, i) =>
        this.activeVoice().speak(pronounced(p, undefined, lang), {
          personal: this.setup.outgoingMessage ? [pronounced(p, undefined, lang)] : this.setup.personal,
          urgent: i === 0,
        }),
      );
      for (const p of pending) p.catch(() => undefined);
      for (let i = 0; i < pending.length; i++) {
        const r = await pending[i];
        if (this.outcome) break;
        if (i > 0) this.enqueue(silence(this.sentenceGapMs()));
        this.enqueue(forPlayback(r.audio));
      }
    } catch (err: any) {
      this.fail(`speech: ${err?.message ?? err}`);
    }
    if (switching) await switching;
  }

  /** The opening is still playing and has not yet reached its question. */
  private inGreeting(): boolean {
    return this.playedFrames < this.openingQuestionFrame && this.openingQuestionFrame !== -1;
  }

  /**
   * The opening's question has started: deal with what was said before it.
   * Only short greetings and acknowledgements ("good evening", "hello",
   * "okay"): dropped, and the caller's answer to the question is awaited. Anything
   * more ("I want to report a fire"): answered, the model told it came
   * before the question, so it is never read as the answer to it.
   */
  private releaseGreetingSpeech(): void {
    this.openingQuestionFrame = -1; // the opening is over for this purpose
    this.turnAudio = [];
    const held = this.saidDuringGreeting.splice(0);
    if (!held.length || this.outcome) return;
    const text = held.join(' ').trim();
    if (isGreetingReply(text)) {
      this.deps.log('voice_local_greeting_reply_ignored', { text: text.slice(0, 80) });
      return;
    }
    if (this.awaitingLanguage && languageChoice(text)) {
      void this.answerLanguageQuestion(text);
      return;
    }
    this.messages.push({ role: 'user', content: `(Said while the greeting was still playing, before you asked your question:) ${text}` });
    // The language question has only just started. Answered now, voices near the phone during the greeting had the
    // agent ask for a name while the caller was still choosing (22 Dec 2026). Only distress does not wait.
    if (this.awaitingLanguage && !isDistress(text)) {
      this.saidBeforeLanguage = true;
      this.deps.log('voice_local_greeting_speech_kept', { words: text.split(/\s+/).length });
      return;
    }
    this.turnUserMessage = this.messages.length - 1;
    this.turnUserTranscript = -1;
    this.beginTurnClock();
    void this.respond();
  }

  /** Drop the reply being prepared, without treating it as the caller talking over it. */
  private abortReplyQuietly(): void {
    this.clearPrebuffer();
    this.playQueue = [];
    this.turnAbort?.abort();
    this.speechChain = Promise.resolve();
  }

  /** The caller has finished: time the reply, and acknowledge only if genuinely slow. */
  private beginTurnClock(): void {
    this.turnStartedAt = this.now();
    this.turnEndedBy = this.committedBy;
    this.committedBy = null;
    this.turnFirstSentence = 0;
    this.turnFirstClip = 0;
    this.turnEndpointMs = this.lastWordsAt ? this.turnStartedAt - this.lastWordsAt : null;
    this.lastWordsAt = 0;
    this.turnFirstText = 0;
    this.turnFirstAudio = 0;
    this.ackPlayedThisTurn = false;
    this.lookupLinePlayedThisTurn = false;
    this.turnFillerAt = 0;
    this.turnFillerKind = null;
    this.turnSpitchTiming = null;
    // Connect to the voice while the model thinks, so the first sentence does not pay for it (tts.ts SpitchTts.warm).
    this.warmVoice('turn');
    this.turnHoldAt = 0;
    this.armHoldCheck();
    // Max MAX_FILLERS_PER_CALL per call, and at most 1 thank-you (owner, 16 and 23 Dec 2026).
    if (this.ackTimer) clearTimeout(this.ackTimer);
    const delay = ackAfterMs();
    if (delay <= 0 || this.fillersSaid.length >= maxFillersPerCall()) return;
    const callerWords = lastCallerWords(this.messages);
    // Never on words of distress (owner, 2 Dec 2026).
    if (isDistress(callerWords)) return;
    // A caller asking for information hears a lookup line if the answer is not ready (owner, 15 Dec 2026, replacing
    // the 10 Dec "no filler on an enquiry"); a caller answering the agent's question hears a thank-you (2 Dec 2026).
    if (isCallerEnquiry(callerWords) || asksForInformation(callerWords)) {
      if (!lookupLinesEnabled()) return;
      this.ackTimer = setTimeout(() => {
        this.ackTimer = null;
        this.playLookupLine('enquiry');
      }, delay);
      this.ackTimer.unref?.();
      return;
    }
    if (!thanksFillerOn() || this.thanksPlayedInCall || !agentAskedSomething(agentWordsBeforeCaller(this.messages))) return;
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      if (this.turnFirstAudio || this.outcome || this.playQueue.length || this.ackPlayedThisTurn || this.fillerAwaitingAnswer) return;
      if (this.thanksPlayedInCall || this.fillersSaid.length >= maxFillersPerCall()) return;
      if (this.inGreeting()) return;
      // Still making sound: they have not finished, and a filler now talks over them.
      if (this.lastLoudAt && this.now() - this.lastLoudAt < ACK_QUIET_MS) return;
      const text = this.playFiller(thanksPool(this.activeLanguage));
      if (!text) return;
      this.ackPlayedThisTurn = true;
      this.thanksPlayedInCall = true;
      this.turnFillerAt = this.now();
      this.turnFillerKind = 'thanks';
      this.deps.log('voice_local_ack', { text, ms: this.now() - this.turnStartedAt });
    }, delay);
    this.ackTimer.unref?.();
  }

  /**
   * One lookup line (fillers.ts LOOKUP_LINES), when the reply has not started:
   * `enquiry` at LOCAL_VOICE_ACK_AFTER_MS after a caller's question, `tool` as
   * a lookup tool starts. Owner, 15 Dec 2026. At most one filler per reply,
   * at most MAX_FILLERS_PER_CALL per call, none on distress,
   * never the same line twice in a call, and only lines already on disk.
   */
  private playLookupLine(trigger: 'enquiry' | 'tool'): void {
    if (!lookupLinesEnabled() || ackAfterMs() <= 0 || this.fillersSaid.length >= maxFillersPerCall()) return;
    if (!this.turnStartedAt || this.turnFirstAudio || this.outcome || this.playQueue.length) return;
    if (this.ackPlayedThisTurn || this.lookupLinePlayedThisTurn || this.fillerAwaitingAnswer) return;
    if (this.inGreeting()) return;
    if (isDistress(lastCallerWords(this.messages))) return;
    // Still making sound: they have not finished, and a filler now talks over them.
    if (this.lastLoudAt && this.now() - this.lastLoudAt < ACK_QUIET_MS) return;
    // The answer is moments away: nothing to cover (owner, 22 Dec 2026). In trial, played as before.
    if (holdLinesMode() === 'on' && replyIsComing(this.sinceReplySign())) return;
    const unsaid = lookupPool(this.activeLanguage).filter((t) => !this.fillersSaid.includes(t));
    const text = this.playFiller(unsaid);
    if (!text) return;
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = null;
    this.lookupLinePlayedThisTurn = true;
    this.turnFillerAt = this.now();
    this.turnFillerKind = 'lookup';
    this.deps.log('voice_local_lookup_line', { text, trigger, ms: this.now() - this.turnStartedAt });
  }

  /** Since the reply last showed it was coming: its first words written, or its first sentence sent to the voice. */
  private sinceReplySign(): number | null {
    const at = Math.max(this.turnFirstText, this.turnFirstSentence);
    return at ? this.now() - at : null;
  }

  /**
   * "I'm still with you" (owner, 22 Dec 2026): once the caller has been in
   * silence for holdAfterMs(), holdNeeded (fillers.ts) decides whether they
   * need a word, from what is happening on the call. In trial (`shadow`) the
   * verdict is only logged: voice_local_hold_check, and hold_ms on voice_local_turn.
   */
  private armHoldCheck(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    const mode = holdLinesMode();
    const after = holdAfterMs() + (this.activeLanguage === 'ha' ? HOLD_HAUSA_EXTRA_MS : 0);
    if (mode === 'off' || maxFillersPerCall() <= 0) return;
    const turn = this.turnStartedAt;
    const endpoint = this.turnEndpointMs ?? 0;
    const check = () => {
      this.holdTimer = null;
      if (this.outcome || this.turnStartedAt !== turn || !(this.responding || this.transcribing)) return;
      const verdict = holdNeeded({
        replyStarted: !!this.turnFirstAudio || this.playQueue.length > 0,
        greeting: this.inGreeting(),
        distress: isDistress(lastCallerWords(this.messages)),
        fillerSaid: this.ackPlayedThisTurn || this.lookupLinePlayedThisTurn || this.fillerAwaitingAnswer || this.fillersSaid.length >= maxFillersPerCall(),
        callerQuietMs: this.lastLoudAt ? this.now() - this.lastLoudAt : Number.POSITIVE_INFINITY,
        finishedScore: this.turnFinishedScore,
        replyComingMs: this.sinceReplySign(),
      });
      if (verdict === 'caller_speaking' || verdict === 'reply_coming') {
        this.holdTimer = setTimeout(check, HOLD_RECHECK_MS);
        this.holdTimer.unref?.();
        return;
      }
      if (verdict === 'reply_started') return;
      const ms = this.now() - turn;
      this.deps.log('voice_local_hold_check', { mode, verdict, ms, silence_ms: ms + endpoint });
      if (verdict !== 'needed') return;
      this.turnHoldAt = this.now();
      if (mode !== 'on') return;
      const next = holdLinesInOrder(this.activeLanguage).find((t) => !this.fillersSaid.includes(t));
      const text = next ? this.playFiller([next]) : null;
      if (!text) return;
      if (this.ackTimer) clearTimeout(this.ackTimer);
      this.ackTimer = null;
      // One filler per reply: no lookup line after it.
      this.lookupLinePlayedThisTurn = true;
      this.turnFillerAt = this.now();
      this.turnFillerKind = 'hold';
      this.deps.log('voice_local_hold_line', { text, ms });
    };
    this.holdTimer = setTimeout(check, Math.max(0, after - endpoint));
    this.holdTimer.unref?.();
  }

  /** Warm the active voice's connection; the result is logged, never awaited. */
  private warmVoice(when: 'turn' | 'tools' | 'speech'): void {
    const voice = this.activeVoice() as Partial<CachedSpeech>;
    if (typeof voice.warm !== 'function') return;
    void voice
      .warm()
      .then((r) => {
        if (r) this.deps.log('voice_local_spitch_warm', { when, ...r });
      })
      .catch(() => undefined);
  }

  /** One filler from `pool` in the active language's voice, from disk, never repeated. Null when none is on disk. */
  private playFiller(pool: readonly string[]): string | null {
    if (this.fillersSaid.length >= maxFillersPerCall()) return null;
    const voice = this.activeVoice();
    const unavailable = pool.filter((t) => !voice.peek(t));
    const text = pickFiller(
      pool.filter((t) => !unavailable.includes(t)),
      this.fillersSaid,
    );
    const clip = text ? voice.peek(text) : null;
    if (!text || !clip) return null;
    this.fillersSaid.push(text);
    this.fillerAwaitingAnswer = true;
    this.enqueue(forPlayback(clip));
    // A breath between the filler and the reply that follows it.
    this.enqueue(silence(this.sentenceGapMs()));
    return text;
  }

  private interrupt(heard = ''): void {
    this.bargeIns++;
    const playing = this.playQueue.length > 0;
    if (this.ackTimer) {
      clearTimeout(this.ackTimer);
      this.ackTimer = null;
    }
    this.fillerAwaitingAnswer = false;
    // A caller who talks over the goodbye is not leaving: they are answered.
    if (this.hangupRequested) this.deps.log('voice_local_goodbye_interrupted');
    this.hangupRequested = false;
    this.keepOnlyWhatWasHeard();
    this.clearPrebuffer();
    this.playQueue = [];
    this.turnAbort?.abort();
    this.speechChain = Promise.resolve();
    // after_voice_ms: from the caller starting to talk to the agent going quiet.
    this.deps.log('voice_local_barge_in', {
      after_voice_ms: this.loudSince ? this.now() - this.loudSince : null,
      words: heard.split(/\s+/).filter(Boolean).length,
      was_playing: playing,
      ...(this.noiseMode === 'off'
        ? {}
        : {
            background: Math.round(this.noise.level),
            // The raised limits would not have stopped the agent here.
            would_hold: !this.lastOverNoiseAt || this.now() - this.lastOverNoiseAt > BARGE_IN_LOUD_WINDOW_MS,
          }),
    });
  }

  /**
   * The reply was stopped part of the way: the history and the call record keep the words that were played, not the
   * whole reply. Recorded whole, the record said a caller was told a reference number they never heard, and the model
   * did not say it again (audit, 23 Dec 2026). Cut to the word from how much of the sentence had played.
   */
  private keepOnlyWhatWasHeard(): void {
    const at = this.playedFrames;
    for (const [n, r] of this.replyRounds.entries()) {
      // The last round may have more to come: sentences not voiced yet, or not written yet.
      const more = n === this.replyRounds.length - 1 && (!r.message || this.turnPendingSynths > 0 || this.turnPrebuffer.length > 0);
      if (!more && r.clips.every((c) => c.end <= at)) continue;
      const heard = r.clips
        .filter((c) => c.start < at)
        .map((c) => {
          const words = c.text.split(/\s+/);
          return c.end <= at ? c.text : words.slice(0, Math.max(1, Math.floor((words.length * (at - c.start)) / (c.end - c.start)))).join(' ');
        })
        .join(' ');
      const said = heard ? `${heard} …` : '';
      if (r.message) {
        const m = r.message as { content: string | null; tool_calls?: unknown[] };
        m.content = said || null;
        // A message with neither words nor a tool call is refused by the model's provider.
        const i = this.messages.indexOf(r.message);
        if (!said && !m.tool_calls?.length && i >= 0) this.messages.splice(i, 1);
      } else if (said) {
        r.message = { role: 'assistant', content: said } as ChatMessage;
        this.messages.push(r.message);
      }
      if (r.record) {
        r.record.message = said;
        const i = this.transcript.indexOf(r.record);
        if (!said && !r.record.toolCalls?.length && i >= 0) this.transcript.splice(i, 1);
      } else if (said) {
        r.record = { role: 'agent', message: said, atSecs: this.secs() };
        this.transcript.push(r.record);
      }
    }
    this.replyRounds = [];
  }

  private checkSilence(): void {
    if (this.outcome) return;
    // Since anything was last heard on the line, the assistant included: a caller listening to a
    // three-minute list was hung up on in the middle of it.
    const quietFor = this.now() - this.lastActivity;
    if (quietFor >= SILENCE_HANGUP_MS) {
      void this.finish('completed');
      return;
    }
    if (this.responding || this.transcribing || this.playQueue.length || this.heard.length) return;
    if (this.hangupRequested) return;
    if (this.now() - this.lastActivity >= SILENCE_NUDGE_MS && this.nudges < 3) {
      this.nudges++;
      this.lastActivity = this.now();
      // Fixed, approved lines, never the model (1 Dec 2026: asked to reply to a
      // silent caller, the model told one what they were calling for). Twice
      // "are you still there?", then goodbye.
      const lang = this.activeLanguage;
      // No language chosen yet: the question itself is asked again first, never the next one.
      const line = this.nudges === 1 && this.awaitingLanguage ? LANGUAGE_QUESTION : this.nudges < 3 ? CHECK_IN_LINES[lang] : farewellFor(lang);
      this.deps.log('voice_local_silence_check', { check: this.nudges, language: lang });
      void this.speakFixed(line, this.nudges >= 3);
    }
  }

  /**
   * The approved line to add after an answer that asked nothing: the caller's name when none is on file or given
   * on this call (and they did not decline), otherwise "anything else". Null when the answer already asked something.
   */
  followUpAfterAnswer(told: string): string | null {
    if (!told.trim() || /\?/.test(told) || SAYS_112.test(told) || this.inEmergency()) return null;
    const lang = this.activeLanguage;
    if (this.nameStillNeeded()) return FOLLOW_UP_LINES.name[lang];
    const line = nextMoreLine(lang, this.moreLinesSaid);
    this.moreLinesSaid.push(line);
    return line;
  }
  /** The "anything else" lines this call has heard, oldest first (MORE_LINES). */
  private moreLinesSaid: string[] = [];

  /**
   * An emergency on this call: nothing but the danger is spoken of by the line itself. Known from the report, or before
   * there is one from what was said: the caller's words, or the agent giving 112.
   */
  private inEmergency(): boolean {
    if (/"incidentKind":"/.test(issuedText(this.messages))) return true;
    if (this.messages.some((m) => m.role === 'assistant' && SAYS_112.test(String(m.content ?? '')))) return true;
    const now = lastCallerWords(this.messages);
    return isMedicalEmergency(now) && !/\b(?:yesterday|ago|last (?:night|week|month|year))\b/i.test(now);
  }

  /** No name on file, none saved on this call, and the caller has not declined to give one. */
  private nameStillNeeded(): boolean {
    // Nor in an emergency: a caller running from a fire was asked their full name (practice caller, 24 Dec 2026).
    return !this.setup.nameOnFile && !this.nameSaved && !this.inEmergency() && !nameAskedEnough(this.messages) && !declinedName(callerWordsInCall(this.messages));
  }

  /** What the agent last said to the caller. */
  private lastAgentWords(): string {
    const last = [...this.messages].reverse().find((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.trim());
    return last ? String(last.content) : this.setup.opening;
  }

  /** A fixed line in the call's language, recorded in the history and the call record; `thenEnd` ends the call after it. */
  private async speakFixed(text: string, thenEnd = false): Promise<void> {
    this.messages.push({ role: 'assistant', content: text });
    this.transcript.push({ role: 'agent', message: text, atSecs: this.secs() });
    const round: VoiceSession['replyRounds'][number] = { clips: [], message: this.messages[this.messages.length - 1], record: this.transcript[this.transcript.length - 1] };
    this.replyRounds = [round];
    if (thenEnd) this.hangupRequested = true;
    const cuts = this.bargeIns;
    try {
      const parts = clipSentences(text);
      for (let i = 0; i < parts.length; i++) {
        const r = await this.activeVoice().speak(pronounced(parts[i], undefined, this.activeLanguage), { personal: this.setup.personal });
        if (this.outcome || this.bargeIns !== cuts) return;
        if (i > 0) this.enqueue(silence(this.sentenceGapMs()));
        const start = this.playedFrames + this.playQueue.length;
        this.enqueue(forPlayback(r.audio));
        round.clips.push({ text: parts[i], start, end: this.playedFrames + this.playQueue.length });
      }
    } catch (err: any) {
      if (!thenEnd) return this.fail(`speech: ${err?.message ?? err}`);
    }
    this.lastActivity = this.now();
    if (thenEnd && !this.outcome) {
      await this.drain();
      // The caller came back during the goodbye: the call goes on.
      if (this.bargeIns === cuts) void this.finish('completed');
    }
  }

  // ── Answering ─────────────────────────────────────────────────────────────

  private async respond(): Promise<void> {
    if (this.outcome) return;
    this.applyGenderNote();
    this.replyRounds = [];
    this.responding = true;
    const abort = new AbortController();
    this.turnAbort = abort;
    // Whether a write tool has succeeded in this reply: the only thing that
    // makes "I've updated your details" true. Claims made before it are held.
    let wrote = false;
    let corrected = false;
    // Whether the knowledge base was searched in this reply: the only thing
    // that lets it say who holds an office (owner's rule, 29 Nov 2026: the
    // index only, never the model's memory). Such sentences before it are held.
    let searched = false;
    let officeCorrected = false;
    // What this reply's searches returned: the only facts its answer may state.
    let searchText = '';
    let factCorrected = false;
    let purposeCorrected = false;
    let refCorrected = false;
    // Everything said in this reply, across its rounds: "Thank you for your question." before a search and nothing after
    // it is a reply that asked nothing (conversation check, 1 Dec 2026).
    const saidThisReply: string[] = [];
    let modelSearched = false;
    // A new caller whose name is still needed: a generic "anything else?" after an answer is held, and the approved
    // name question asked instead (C8, 1 Dec 2026: "Is there anything else I can help you with today?" and the
    // name was never asked). Always one question, never two.
    const nameNeeded = this.nameStillNeeded();
    let swappedForName = false;
    // A reply restarted because the caller carried on keeps what this turn's searches returned (30 Nov 2026: after a
    // restart, the right Commissioner was held as "not searched" though two searches had run, and the caller waited 24 s).
    const earlier = searchesSince(this.messages, this.turnUserMessage);
    if (earlier) {
      searched = true;
      searchText += ` ${earlier}`;
    }
    try {
      // The caller is saying goodbye: the approved farewell plays from disk at once and the call ends, with no model
      // call in between (live call 1abfbbaa, 10 Dec 2026: the caller said thanks and goodbye, a thank-you filler came
      // 3 s later, the model's farewell 9 s later, and the caller hung up mid-sentence). The `finally` below speaks
      // farewellFor() and ends the call, as it does when the model calls end_call without a goodbye.
      if (this.messages[this.messages.length - 1]?.role === 'user') {
        const words = lastCallerWords(this.messages);
        // Never on a report that is not registered yet: the model has to finish it.
        const leaving = callerIsLeaving(words, agentWordsBeforeCaller(this.messages));
        // A long goodbye is one too when it would lose the report: "No I am too scared. I just wanted to say it happened.
        // Thank you. Goodbye." (practice caller, 24 Dec 2026: the agent said goodbye and nothing was registered).
        const unregistered = (leaving || (/\b(?:good\s?bye|bye|sai an jima)\W*$/i.test(words) && !READ_BACK_ASKED.test(agentWordsBeforeCaller(this.messages)))) && reportUnregistered(this.messages);
        if (unregistered && !this.endCallHeld && !refusesTheReport(words)) {
          this.deps.log('voice_local_goodbye_report_open', { language: this.activeLanguage });
          // Asked once: a caller who says no to it is let go.
          this.endCallHeld = true;
          if (this.ackTimer) {
            clearTimeout(this.ackTimer);
            this.ackTimer = null;
          }
          await this.speakFixed(BEFORE_YOU_GO_LINES[this.activeLanguage]);
          return;
        }
        if (leaving && !unregistered) {
          if (this.ackTimer) {
            clearTimeout(this.ackTimer);
            this.ackTimer = null;
          }
          this.spokenThisTurn = '';
          this.hangupRequested = true;
          this.deps.log('voice_local_caller_goodbye', { words: words.split(/\s+/).filter(Boolean).length, ms: this.now() - this.turnStartedAt });
          return;
        }
      }
      // A question the State's records may answer: the line searches with the caller's own words and gives the
      // model the result with the question, so it answers in ONE call. 30 Nov 2026: such turns took two model
      // calls in a row (about 2.5 s each: decide to search, then answer), 6-10 s in all, and callers repeated
      // themselves. Only a result that found something is given; otherwise the model searches as before.
      // Hausa "Eh" / "I" (yes), written by recognition as "Er?": the model took it for confusion and asked again.
      const lastMsg = this.messages[this.messages.length - 1];
      if (this.activeLanguage === 'ha' && lastMsg?.role === 'user' && typeof lastMsg.content === 'string' && !lastMsg.content.startsWith('[')) {
        if (hausaShortYes(lastMsg.content) && /\?/.test(lastAgentWords(this.messages))) {
          this.messages.push({ role: 'user', content: hausaYesNote(lastMsg.content) });
          this.deps.log('voice_local_hausa_yes', { heard: lastMsg.content.slice(0, 20) });
        }
      }
      this.pendingPrefetch = null;
      const grew = this.questionGrew;
      this.questionGrew = false;
      const answering = grew || (!searched && this.messages[this.messages.length - 1]?.role === 'user');
      if (answering && prefetchSearchEnabled()) {
        const words = lastCallerWords(this.messages);
        const early = this.takeEarlySearch(words);
        // Nobody waits for a search in a medical emergency ("she cannot breathe, what should I do?").
        if (asksForInformation(words) && !isMedicalEmergency(words)) {
          const started = this.now();
          // Started at the caller's pause (startEarlySearch) when it was for these words: often done already.
          const prefetchPromise = early ? early.promise : this.deps.runTool('search-knowledge', { query: words }).catch(() => null);
          const earlyMs = early ? started - early.startedAt : undefined;
          const TIMED_OUT = Symbol('prefetch_timeout');
          const raced: any = await Promise.race([
            prefetchPromise,
            new Promise((r) => setTimeout(() => r(TIMED_OUT), PREFETCH_MAX_MS)),
          ]);
          if (abort.signal.aborted || this.outcome) return;
          if (raced === TIMED_OUT) {
            this.pendingPrefetch = { query: words, promise: prefetchPromise };
            this.deps.log('voice_local_prefetched_search', { ms: this.now() - started, found: false, timedOut: true, ...(early ? { early: true, early_ms: earlyMs } : {}) });
          } else {
            const result = raced;
            const found = !!result && result.ok !== false && result?.data?.found !== false && String(result?.speak ?? '').trim() !== '';
            this.deps.log('voice_local_prefetched_search', { ms: this.now() - started, found, ...(early ? { early: true, early_ms: earlyMs } : {}) });
            if (found) {
              const content = JSON.stringify({ ...result, howToSpeakIt: knowledgeGuidance(result, { prefetched: true }) }).slice(0, 12_000);
              this.messages.push({ role: 'user', content: `${PREFETCHED_SEARCH_NOTE}\n${content}` });
              searched = true;
              searchText += ` ${content}`;
            }
          }
        }
      }
      for (let round = 0; round < MAX_TOOL_ROUNDS && !abort.signal.aborted; round++) {
        // Split a long first sentence at its first natural clause comma (≥24 chars,
        // ≥4 words before, ≥3 words after; never before a caller's name or title) so
        // non-streaming Spitch TTS returns audio ~2–3 s sooner while the rest renders
        // in parallel. LOCAL_VOICE_FIRST_AT_COMMA=0 reverts to whole first sentences.
        const firstAtComma = !/^(0|off|false|no)$/i.test(process.env.LOCAL_VOICE_FIRST_AT_COMMA?.trim() ?? '');
        const splitter = new SentenceSplitter({ firstAtComma });
        let text = '';
        let calls: ToolCall[] = [];
        const held: string[] = [];
        const heldOffice: string[] = [];
        const heldFacts: string[] = [];
        const heldPurpose: string[] = [];
        const heldRef: string[] = [];
        const callerWords = callerWordsInCall(this.messages);
        const nameNeededNow = nameNeeded && !this.nameSaved;
        // Once an answer naming an office-holder is held (said before searching), the rest of the response is not spoken either: on 30 Nov
        // 2026 the answer was held (named before the search) while what came after it ("She also
        // oversees Tourism…", "Is there anything else…?") was spoken, BEFORE the answer.
        let holdRest = false;
        let factTail = false;
        const heldAfter: string[] = [];
        const spokenParts: string[] = [];
        // Earlier in the call: what the caller and the agent said (the caller's LGA, their name…) and this
        // call's own values (the caller's number, the date), never the agency's instructions.
        const sys = String(this.messages[0]?.role === 'system' ? this.messages[0].content ?? '' : '');
        const earlier = [
          sys.includes('## This call') ? sys.slice(sys.indexOf('## This call')) : '',
          ...this.messages.filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => String(m.content ?? '')),
        ].join(' ');
        const emit = (written: string) => {
          const raw = plainOffer(written);
          // After a filler, the reply does not open with the same "Thank you." again (even before the caller's name).
          const sentence =
            this.fillersSaid.length && !this.spokenThisTurn && !spokenParts.length && (this.ackPlayedThisTurn || this.lookupLinePlayedThisTurn)
              ? withoutEchoedAck(raw, { stripNameThanks: this.ackPlayedThisTurn })
              : raw;
          if (holdRest) {
            heldAfter.push(sentence);
            return;
          }
          if (SELF_TALK.test(sentence)) {
            holdRest = true;
            this.deps.log('voice_local_self_talk_dropped');
            return;
          }
          // The rest of a sentence whose first part (cut at its comma, SentenceSplitter firstAtComma) was held.
          // Spoken alone it was a fragment: 19 Dec 2026, call 73e4d654, the caller heard only "including in
          // Barkin Ladi." after the Operation Rainbow clause before it was held.
          if (factTail) {
            factTail = false;
            heldFacts[heldFacts.length - 1] += ` ${sentence}`;
            return;
          }
          const extra = searched ? unbackedHolder(sentence, searchText) ?? unbackedFacts(sentence, searchText, earlier) : null;
          const invented = presumedPurpose(sentence, callerWords);
          // "Please, go ahead with your question. Is there anything else I can assist you with today?" (19 Dec
          // 2026, the 11:53 UTC call): inviting a question and offering to end in one breath. Nor after a question already
          // asked in this reply: the caller is left two questions to answer.
          if (isGenericMoreQuestion(sentence) && spokenParts.some((p) => invitesOrAsks(p))) {
            this.deps.log('voice_local_extra_closing_dropped');
            return;
          }
          // The report's reference before "anything else?", when the reply has not given it.
          if (isGenericMoreQuestion(sentence)) this.giveOwedReference(spokenParts, abort.signal);
          // The same closing question as the last reply (owner, 19 Dec 2026: "Is there anything else I can assist
          // you with today?" after every answer): another approved wording, already on disk, instead.
          if (isGenericMoreQuestion(sentence) && sameClosingAsBefore(sentence, this.messages, this.moreLinesSaid)) {
            const varied = nextMoreLine(this.activeLanguage, [...this.moreLinesSaid, sentence.trim()]);
            this.moreLinesSaid.push(varied);
            this.deps.log('voice_local_closing_varied');
            spokenParts.push(varied);
            this.say(varied, abort.signal);
            return;
          }
          if (nameNeededNow && searched && isGenericMoreQuestion(sentence)) {
            swappedForName = true;
            this.deps.log('voice_local_name_question_swapped');
            return;
          }
          const fakeRef = unissuedReference(sentence, issuedText(this.messages), `${callerWords} ${sys.includes('## This call') ? sys.slice(sys.indexOf('## This call')) : ''}`);
          if (fakeRef) {
            heldRef.push(sentence);
            holdRest = true;
            this.deps.log('voice_local_unissued_reference', { digits: fakeRef.length });
          } else if (invented) {
            heldPurpose.push(sentence);
            holdRest = true;
            this.deps.log('voice_local_presumed_purpose', { words: invented.slice(0, 6) });
          } else if (!searched && isOfficeClaim(sentence)) {
            heldOffice.push(sentence);
            holdRest = true;
          } else if (extra) {
            // Only the added sentence: the answer before it was already spoken, and the question after it still is.
            heldFacts.push(sentence);
            factTail = isClauseCut(sentence);
            this.deps.log('voice_local_unbacked_fact', { facts: extra.slice(0, 8) });
          } else if (!wrote && isSaveClaim(sentence)) held.push(sentence);
          else {
            spokenParts.push(sentence);
            this.say(sentence, abort.signal);
          }
        };
        this.spokenThisTurn = '';
        const thisRound: VoiceSession['replyRounds'][number] = { clips: [] };
        this.replyRounds.push(thisRound);
        this.turnPlaybackStarted = false;
        this.turnStreamDone = false;
        this.turnPendingSynths = 0;
        this.clearPrebuffer();
        // Each request to the model, timed: how long it took to answer at all,
        // to say its first words, and to ask for a tool. Shows which replies wait
        // on a second request, and whether the model saves before it speaks.
        const roundStarted = this.now();
        let roundFirstEvent = 0;
        let roundFirstText = 0;
        let roundToolsAt = 0;
        for await (const ev of this.deps.llm(this.messages, this.deps.tools, abort.signal, (u) => this.addUsage(u))) {
          if (abort.signal.aborted) break;
          if (!roundFirstEvent) roundFirstEvent = this.now();
          if (ev.type === 'text') {
            if (!this.turnFirstText && this.turnStartedAt) this.turnFirstText = this.now();
            if (!roundFirstText) roundFirstText = this.now();
            text += ev.delta;
            for (const s of splitter.push(ev.delta)) emit(s);
          } else {
            if (!roundToolsAt) roundToolsAt = this.now();
            calls = ev.calls;
          }
        }
        if (!abort.signal.aborted) {
          const since = (t: number) => (t ? t - roundStarted : null);
          this.deps.log('voice_local_model_round', {
            round,
            first_event_ms: since(roundFirstEvent),
            first_text_ms: since(roundFirstText),
            tools_ms: since(roundToolsAt),
            end_ms: this.now() - roundStarted,
            text_chars: text.length,
            tools: calls.map((c) => c.function.name),
          });
        }
        const rest = splitter.flush();
        if (rest && !abort.signal.aborted) emit(rest);
        this.turnStreamDone = true;
        if (!abort.signal.aborted && !this.outcome && this.turnPendingSynths === 0 && this.turnPrebuffer.length > 0) {
          this.flushPrebuffer();
        }

        // What was actually said is already kept, for the model and the call record: keepOnlyWhatWasHeard().
        if (abort.signal.aborted) return;
        // A save written as text is made, not thrown away: speakable() never speaks it, so nothing was saved and,
        // when it was the whole reply, the caller heard nothing (real-model check C8, 22 Dec 2026).
        const written = calls.length ? null : writtenProfileSave(text);
        if (written) {
          calls = [{ id: `written_${this.messages.length}`, type: 'function', function: { name: 'update-caller-profile', arguments: JSON.stringify(written) } }];
          spokenParts.splice(0, spokenParts.length, ...spokenParts.map(speakable).filter(Boolean));
          this.deps.log('voice_local_written_save');
        }
        // The history and the record hold what the caller was actually told:
        // a held claim is not in either unless it is spoken below.
        const told = () => [...spokenParts].join(' ').trim();
        // Nothing told and no tool called (every sentence held, or an empty reply): no message at all. An assistant
        // message with neither is refused by OpenAI (HTTP 400, "expected a string, got null"), and the caller went to
        // the backup line (replay baseline, 2 Dec 2026, call 5046b837). The note that follows explains the hold.
        if (told() || calls.length) {
          this.messages.push({ role: 'assistant', content: told() || null, ...(calls.length ? { tool_calls: calls } : {}) });
          thisRound.message = this.messages[this.messages.length - 1];
        }
        saidThisReply.push(told());
        const record = this.transcript.length;
        if (told() || calls.length) {
          this.transcript.push({
            role: 'agent',
            message: told(),
            atSecs: this.secs(),
            ...(calls.length ? { toolCalls: calls.map((c) => ({ name: c.function.name, arguments: c.function.arguments })) } : {}),
          });
          thisRound.record = this.transcript[record];
        }

        let allOk = true;
        let ran = { wrote: false, allOk: true, searched: false };
        if (calls.length) {
          ran = await this.runTools(calls, abort.signal);
          // The model is asked again now: reconnect to the voice if the lookup outlasted the open connection.
          this.warmVoice('tools');
          if (ran.wrote) wrote = true;
          allOk = ran.allOk;
        }
        // A save with nothing said: the words the model wrote into the save (its `say`), spoken now that it
        // succeeded, through the same checks as any reply. Not when it failed: the model is asked again, as before.
        const sayNow = !told() && allOk && !abort.signal.aborted && !this.hangupRequested ? wordsWithSave(calls) : '';
        if (sayNow) {
          this.turnStreamDone = false;
          const parts = new SentenceSplitter({ firstAtComma });
          for (const sentence of [...parts.push(sayNow), parts.flush()].filter((x): x is string => !!x && !!x.trim())) emit(sentence);
          this.turnStreamDone = true;
          if (!this.outcome && this.turnPendingSynths === 0 && this.turnPrebuffer.length > 0) this.flushPrebuffer();
          const lastAssistant = [...this.messages].reverse().find((m) => m.role === 'assistant') as { content: string | null } | undefined;
          if (lastAssistant && told()) lastAssistant.content = told();
          if (this.transcript[record]) this.transcript[record].message = told();
          saidThisReply[saidThisReply.length - 1] = told();
          this.deps.log('voice_local_said_with_save', { chars: told().length });
        }
        await this.saveNamedLga(calls, told());
        await this.saveGivenName(told());
        await this.saveGivenPlace(told());
        if (ran.searched) {
          searched = true;
          modelSearched = true;
          const ids = new Set(calls.filter((c) => c.function.name === 'search-knowledge').map((c) => c.id));
          for (const m of this.messages) if (m.role === 'tool' && ids.has((m as any).tool_call_id)) searchText += ` ${String(m.content ?? '')}`;
        }
        if (heldRef.length && !refCorrected && !calls.length && !abort.signal.aborted) {
          // Never heard: a reference number nothing issued. Once per reply, the model is told to do it properly.
          refCorrected = true;
          this.messages.push({ role: 'user', content: UNISSUED_REFERENCE_NOTE });
          continue;
        }
        if (heldPurpose.length && saidNothingOfSubstance(told()) && !purposeCorrected && !calls.length && !abort.signal.aborted) {
          // Never heard: what the caller wants, which they never said. Once per reply, the model asks instead. Also when
          // only a thank-you was left: the caller would be thanked and then hear silence (22 Dec 2026).
          purposeCorrected = true;
          this.messages.push({ role: 'user', content: PRESUMED_PURPOSE_NOTE });
          continue;
        }
        if (heldFacts.length && !told() && !factCorrected && !calls.length && !abort.signal.aborted) {
          // Nothing of the answer was said: once per reply, the model answers again from the result.
          factCorrected = true;
          this.messages.push({ role: 'user', content: UNBACKED_FACT_NOTE });
          continue;
        }
        if (heldOffice.length) {
          // Never heard: who holds an office, said without searching. If the
          // search came in this same round, the answer follows from its result.
          this.deps.log('voice_local_unsearched_office', { chars: heldOffice.join(' ').length, searched, heldAfter: heldAfter.length });
          if (!searched && !officeCorrected && !calls.length && !abort.signal.aborted) {
            officeCorrected = true;
            this.messages.push({ role: 'user', content: UNSEARCHED_OFFICE_NOTE });
            continue;
          }
        }
        if (held.length) {
          if (wrote && !abort.signal.aborted) {
            // Now true: say it, after the write that makes it so.
            this.turnStreamDone = false;
            for (const h of held) {
              spokenParts.push(h);
              this.say(h, abort.signal);
            }
            this.turnStreamDone = true;
            if (!this.outcome && this.turnPendingSynths === 0 && this.turnPrebuffer.length > 0) {
              this.flushPrebuffer();
            }
            const lastAssistant = [...this.messages].reverse().find((m) => m.role === 'assistant') as { content: string | null } | undefined;
            if (lastAssistant) lastAssistant.content = told();
            if (this.transcript[record]) this.transcript[record].message = told();
          } else {
            // Never the sentence: it can hold the caller's name, place or complaint.
            this.deps.log('voice_local_unbacked_claim', { sentences: held.length, chars: held.join(' ').length });
            if (!corrected && !calls.length && !abort.signal.aborted) {
              // Once per reply: tell the model, and let it do what it claimed or ask.
              corrected = true;
              this.messages.push({ role: 'user', content: UNBACKED_CLAIM_NOTE });
              continue;
            }
          }
        }
        if (!calls.length) {
          // An answer from the records that ends with no question leaves the caller in silence (conversation
          // check, 1 Dec 2026), and a new caller was never asked their name: the line adds one approved line.
          if (!abort.signal.aborted && this.referenceOwed) {
            this.turnStreamDone = false;
            this.giveOwedReference(spokenParts, abort.signal);
            this.turnStreamDone = true;
            if (!this.outcome && this.turnPendingSynths === 0 && this.turnPrebuffer.length > 0) this.flushPrebuffer();
            const last = [...this.messages].reverse().find((m) => m.role === 'assistant') as { content: string | null } | undefined;
            if (last && told()) last.content = told();
            if (this.transcript[record]) this.transcript[record].message = told();
          }
          const garbled = isGarbledFragment(lastCallerWords(this.messages));
          const follow =
            !abort.signal.aborted && !this.hangupRequested && garbled && saidNothingOfSubstance(saidThisReply.join(' '))
              ? REPEAT_LINES[this.activeLanguage]
              : !abort.signal.aborted && !this.hangupRequested && searched && (modelSearched || asksForInformation(lastCallerWords(this.messages)))
              ? swappedForName && !this.nameSaved
                ? FOLLOW_UP_LINES.name[this.activeLanguage]
                : this.followUpAfterAnswer(saidThisReply.join(' '))
              : null;
          if (follow) {
            this.turnStreamDone = false;
            spokenParts.push(follow);
            this.say(follow, abort.signal);
            this.turnStreamDone = true;
            if (!this.outcome && this.turnPendingSynths === 0 && this.turnPrebuffer.length > 0) this.flushPrebuffer();
            const lastAssistant = [...this.messages].reverse().find((m) => m.role === 'assistant') as { content: string | null } | undefined;
            if (lastAssistant) lastAssistant.content = told();
            if (this.transcript[record]) this.transcript[record].message = told();
            const kind = follow === REPEAT_LINES[this.activeLanguage] ? 'repeat' : follow === FOLLOW_UP_LINES.name[this.activeLanguage] ? 'name' : 'more';
            this.deps.log('voice_local_follow_up', { kind, language: this.activeLanguage });
          }
          break;
        }
        if (this.hangupRequested) break;
        // Spoken and saved in one response: the reply already asked its next
        // question and every save succeeded, so there is nothing for a second
        // trip to the model to add. It would cost a whole request and, when
        // the model saves first and speaks after, about two seconds of silence.
        if (allOk && !held.length && ENDS_ASKING.test(told()) && calls.every((c) => c.function.name === 'update-caller-profile')) {
          this.deps.log('voice_local_second_trip_skipped');
          break;
        }
      }
      await this.speechChain;
      if (!abort.signal.aborted && !this.outcome && this.turnPrebuffer.length > 0) {
        this.flushPrebuffer();
      }
    } catch (err: any) {
      if (!abort.signal.aborted) this.fail(`model: ${err?.message ?? err}`);
    } finally {
      this.responding = false;
      if (!this.continuing) {
        if (this.ackTimer) {
          clearTimeout(this.ackTimer);
          this.ackTimer = null;
        }
        this.fillerAwaitingAnswer = false;
      }
      if (this.turnAbort === abort) this.turnAbort = null;
      this.lastActivity = this.now();
      if (this.hangupRequested && !this.outcome) {
        if (!this.spokenThisTurn.trim()) {
          const bye = farewellFor(this.activeLanguage);
          this.messages.push({ role: 'assistant', content: bye });
          this.transcript.push({ role: 'agent', message: bye, atSecs: this.secs() });
          try {
            const parts = clipSentences(bye);
            for (let i = 0; i < parts.length; i++) {
              const r = await this.activeVoice().speak(pronounced(parts[i], undefined, this.activeLanguage), { personal: this.setup.personal });
              if (this.outcome || !this.hangupRequested) break;
              if (i > 0) this.enqueue(silence(this.sentenceGapMs()));
              this.enqueue(forPlayback(r.audio));
            }
          } catch {
            /* best effort: still end the call cleanly */
          }
        }
        await this.drain();
        // Cleared when the caller talked over the goodbye: interrupt() has stopped it, and their words are answered.
        if (this.hangupRequested) void this.finish('completed');
      } else if (this.pendingTurn && !this.outcome) {
        this.pendingTurn = false;
        const queued = this.queuedUser.splice(0);
        const joined = queued.join(' ').trim();
        if (joined && this.maybeHandleMidCallLanguageSwitch(joined)) {
          // Handled as explicit switch, confirmation prompt, or confirmed switch.
        } else {
          for (const said of queued) this.messages.push({ role: 'user', content: said });
          if (queued.length) {
            // These words are the turn now. Left pointing at the previous turn, a caller who carried on
            // ("Hello?" … "Do you know the water projects in Jos South?") had the question added to their
            // EARLIER message: the line's search read only "Hello?" and never ran, and the model saw the
            // question placed before its own last reply (live call 1abfbbaa, 10 Dec 2026: 6.8 s of silence).
            this.turnUserMessage = this.messages.length - 1;
            this.turnUserTranscript = this.queuedUserTranscript;
          }
          this.queuedUserTranscript = -1;
          this.beginTurnClock();
          void this.respond();
        }
      }
    }
  }

  /**
   * The caller named their LGA in answer to the LGA question, and the agent
   * moved on to ward and community without saving it (conversation check,
   * 28 Nov 2026: 2 of 3 new callers). Saved here, once. A change to a location
   * already on file is still refused by the tool until it is read back.
   */
  private async saveNamedLga(calls: ToolCall[], told: string): Promise<void> {
    if (!/\b(ward|gunduma)\b/i.test(told)) return;
    if (calls.some((c) => c.function.name === 'update-caller-profile' && /"lga"\s*:/.test(c.function.arguments || ''))) return;
    if (!/local government area|\bLGA\b|[kƙ]aramar hukuma/i.test(agentWordsBeforeCaller(this.messages))) return;
    const lga = lgaNamed(lastCallerWords(this.messages), PLATEAU_LGAS);
    if (!lga || this.lgaSaved === lga) return;
    this.lgaSaved = lga;
    try {
      const r: any = await this.deps.runTool('update-caller-profile', { lga });
      this.deps.log('voice_local_lga_saved', { ok: r?.ok !== false });
    } catch {
      this.deps.log('voice_local_lga_saved', { ok: false });
    }
  }

  /**
   * The caller gave their name and the agent moved on without saving it (real-model check C8, 22 Dec 2026: 7 calls
   * of 28, when the caller's first question came before their name). Saved here, as said. Not when the reply asks for
   * the name again: the model did not take it for one. A name on file is changed only by the model or by staff.
   */
  private async saveGivenName(told: string): Promise<void> {
    if (this.setup.nameOnFile || this.nameSaved || !told || ASKS_NAME.test(told)) return;
    const earlier = callerWordsInCall(this.messages);
    const fullName = nameGiven(lastCallerWords(this.messages), agentWordsBeforeCaller(this.messages));
    if (!fullName) return;
    const { args } = readBackGuard('update-caller-profile', { fullName }, '', '', earlier);
    let ok = false;
    try {
      ok = ((await this.deps.runTool('update-caller-profile', args)) as any)?.ok !== false;
    } catch {
      /* the record of the finished call is searched for a missing name too (missingDetails) */
    }
    if (ok) this.nameSaved = true;
    this.deps.log('voice_local_name_saved', { ok });
  }

  /**
   * The caller said where they are calling from and the agent moved on without saving it (real-model check, 23 Dec
   * 2026: 4 calls of 16, a returning caller who had moved). Saved here, once, as said. The earlier turns are looked at
   * too: a reply the caller talked over never got this far. Not when the reply asks again: it was not caught.
   */
  private async saveGivenPlace(told: string): Promise<void> {
    if (!told) return;
    const at = lastPlaceGiven(this.messages);
    if (!at || this.placesSettled.has(at.message)) return;
    this.placesSettled.add(at.message);
    if (at.saved || asksForPlace(told) || NOT_CAUGHT.test(told)) return;
    let ok = false;
    try {
      ok = ((await this.deps.runTool('update-caller-profile', { community: at.place })) as any)?.ok !== false;
    } catch {
      /* logged below; staff see the words in the call review */
    }
    this.deps.log('voice_local_place_saved', { ok });
  }

  /**
   * Run the model's tool calls. Returns whether a WRITE tool succeeded, whether
   * every call did, and whether the knowledge base was actually searched (a
   * search-knowledge call with unreadable arguments never runs, so it does not
   * count: the office-holder guard stays on).
   */
  private async runTools(calls: ToolCall[], signal: AbortSignal): Promise<{ wrote: boolean; allOk: boolean; searched: boolean }> {
    let wrote = false;
    let searched = false;
    let allOk = true;
    // Every call the model made gets an answer, even after a barge-in: a
    // history with an unanswered tool call is refused by the model API, and a
    // write it already decided on (a confirmed report) should still happen.
    for (const call of calls) {
      if (call.function.name === 'end_call') {
        if (!this.endCallHeld && !refusesTheReport(lastCallerWords(this.messages)) && reportUnregistered(this.messages)) {
          this.endCallHeld = true;
          allOk = false;
          this.deps.log('voice_local_end_call_report_open');
          this.messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(REPORT_NOT_REGISTERED_RESULT) });
          continue;
        }
        this.hangupRequested = true;
        this.messages.push({ role: 'tool', tool_call_id: call.id, content: '{"ok":true,"message":"The call will end now."}' });
        continue;
      }
      if (call.function.name === 'set-call-language') {
        let langArg: unknown;
        try {
          langArg = JSON.parse(call.function.arguments || '{}')?.language;
        } catch {
          langArg = undefined;
        }
        const res = await this.switchCallLanguage(langArg, false);
        if (res.ok === false) allOk = false;
        this.messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(res) });
        continue;
      }
      if (call.function.name === 'search-knowledge') {
        let q = '';
        try {
          q = String(JSON.parse(call.function.arguments || '{}')?.query ?? '');
        } catch {
          q = '';
        }
        if (q && notForTheRecords(q)) {
          this.deps.log('voice_local_search_skipped', { query: q.slice(0, 60) });
          // A garbled fragment is not a greeting: told it was, the model thanked the caller "for your question" and
          // said nothing more (C9, 1 Dec 2026).
          const result = isGarbledFragment(q) ? GARBLED_RESULT : NOT_FOR_RECORDS_RESULT;
          this.messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
          continue;
        }
      }
      let args: Record<string, any> = {};
      try {
        const parsed = JSON.parse(call.function.arguments || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Tool arguments must be a JSON object');
        args = parsed;
      } catch {
        allOk = false;
        this.messages.push({ role: 'tool', tool_call_id: call.id, content: '{"ok":false,"message":"The arguments were not valid JSON. Try again."}' });
        continue;
      }
      // The words to speak (wordsWithSave) are not a detail of the caller's profile.
      if (call.function.name === 'update-caller-profile') delete args.say;
      const refusal = unconfirmedReport(call.function.name, args, lastCallerWords(this.messages));
      if (refusal) {
        // The model read a "No, nothing else." as the yes to its summary and
        // registered the report (conversation check, 27 Nov 2026). Nothing is
        // written; the model is told why and asks again.
        // The caller's own words are not logged: only that it happened.
        this.deps.log('voice_local_report_not_confirmed');
        this.messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(refusal) });
        allOk = false;
        continue;
      }
      const guard = readBackGuard(call.function.name, args, agentWordsBeforeCaller(this.messages), lastCallerWords(this.messages), callerWordsInCall(this.messages));
      if (guard.note) {
        this.deps.log('voice_local_readback_required', { tool: call.function.name });
        allOk = false;
      }
      args = guard.args;
      // A lookup line while a lookup runs, if the reply has not started and no filler was played (owner, 15 Dec 2026).
      if (LOOKUP_TOOLS.has(call.function.name)) this.playLookupLine('tool');
      const filler: NodeJS.Timeout | null = null;
      const started = this.now();
      let result: unknown;
      try {
        const pending = call.function.name === 'search-knowledge' ? this.pendingPrefetch : null;
        if (pending && prefetchMatchesToolQuery(pending.query, String(args.query ?? ''))) {
          this.pendingPrefetch = null;
          result = (await pending.promise) ?? (await this.deps.runTool(call.function.name, args));
        } else {
          result = await this.deps.runTool(call.function.name, args);
        }
        if (call.function.name === 'search-knowledge') searched = true;
      } finally {
        if (filler) clearTimeout(filler);
      }
      const ok = (result as any)?.ok !== false;
      if (!ok) allOk = false;
      if (ok && WRITE_TOOLS.has(call.function.name)) wrote = true;
      const issued = ok ? (result as any)?.data?.ticketNumber ?? (result as any)?.data?.reference : null;
      if (typeof issued === 'string' && /\d{5}/.test(issued)) {
        if (!this.issuedReferences.includes(issued)) this.issuedReferences.push(issued);
        if (call.function.name === 'create-ticket') this.referenceOwed = issued;
      }
      if (ok && call.function.name === 'update-caller-profile' && typeof args.fullName === 'string' && args.fullName.trim()) this.nameSaved = true;
      this.deps.log('voice_local_tool', { tool: call.function.name, ms: this.now() - started, ok });
      let content: Record<string, unknown> = result && typeof result === 'object' ? { ...(result as any) } : { result };
      if (guard.note) content = { ...content, note: guard.note };
      if (call.function.name === 'search-knowledge') content = { ...content, howToSpeakIt: knowledgeGuidance(result) };
      this.messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(content).slice(0, 12_000) });
    }
    return { wrote, allOk, searched };
  }

  private clearPrebuffer(): void {
    if (this.prebufferTimer) {
      clearTimeout(this.prebufferTimer);
      this.prebufferTimer = null;
    }
    this.turnPrebuffer = [];
    this.turnPrebufferMs = 0;
  }

  private flushPrebuffer(): void {
    if (this.prebufferTimer) {
      clearTimeout(this.prebufferTimer);
      this.prebufferTimer = null;
    }
    this.turnPlaybackStarted = true;
    const clips = this.turnPrebuffer.splice(0);
    this.turnPrebufferMs = 0;
    for (const c of clips) this.enqueueSpoken(c.audio, c.text, c.cached, c.clause);
  }

  /** `clause`: the second half of a sentence split at its comma (a shorter pause before it). */
  private enqueueSpoken(clip: Buffer, text: string, cached: boolean, clause = false): void {
    // A pause before every sentence but the reply's first, so the voice breathes.
    if (this.spokenThisTurn) this.enqueue(silence(clause ? CLAUSE_GAP_MS : this.sentenceGapMs()));
    this.spokenThisTurn += (this.spokenThisTurn ? ' ' : '') + text;
    const start = this.playedFrames + this.playQueue.length;
    this.replyRounds[this.replyRounds.length - 1]?.clips.push({ text, start, end: start + Math.ceil(clip.length / FRAME_BYTES) });
    this.fillerAwaitingAnswer = false;
    if (this.turnStartedAt && !this.turnFirstAudio) {
      this.turnFirstAudio = this.now();
      // Where the wait went: recognition deciding the caller had finished
      // (endpoint_ms, before the clock starts), the model's first words, then
      // speech synthesis. The caller's silence is endpoint_ms + first_audio_ms.
      this.deps.log('voice_local_turn', {
        endpoint_ms: this.turnEndpointMs,
        ended_by: this.turnEndedBy?.by ?? null,
        silence_heard_ms: this.turnEndedBy?.silenceMs ?? null,
        first_sentence_ms: this.turnFirstSentence ? this.turnFirstSentence - this.turnStartedAt : null,
        first_clip_ms: this.turnFirstClip ? this.turnFirstClip - this.turnStartedAt : null,
        model_ms: this.turnFirstText ? this.turnFirstText - this.turnStartedAt : null,
        first_audio_ms: this.turnFirstAudio - this.turnStartedAt,
        chars: text.length,
        cached,
        // What the caller heard first: a filler from disk, when one played before the reply.
        filler: this.turnFillerKind,
        filler_ms: this.turnFillerAt ? this.turnFillerAt - this.turnStartedAt : null,
        // When a waiting caller was judged to need a word; first_audio_ms - hold_ms is how long they still waited.
        hold_ms: this.turnHoldAt ? this.turnHoldAt - this.turnStartedAt : null,
        // The first clip's Spitch request, when it was not from disk (tts.ts SpitchTiming).
        spitch_queued_ms: this.turnSpitchTiming?.queuedMs ?? null,
        spitch_headers_ms: this.turnSpitchTiming?.headersMs ?? null,
        spitch_first_chunk_ms: this.turnSpitchTiming?.firstChunkMs ?? null,
        spitch_total_ms: this.turnSpitchTiming?.totalMs ?? null,
        spitch_request_id: this.turnSpitchTiming?.requestId ?? null,
      });
    }
    this.enqueue(clip);
  }

  /** Say the report's reference, once, unless this reply already did. A caller was told to quote one never given (24 Dec 2026). */
  private giveOwedReference(spokenParts: string[], signal: AbortSignal): void {
    const ref = this.referenceOwed;
    if (!ref) return;
    this.referenceOwed = null;
    if (digitsSpoken(spokenParts.join(' ')).includes(ref.replace(/\D/g, ''))) return;
    const line = referenceLine(this.activeLanguage, ref);
    spokenParts.push(line);
    this.deps.log('voice_local_reference_given');
    this.say(line, signal);
  }

  /** Queue a sentence: synthesised in parallel, pre-buffered so multi-sentence replies play seamlessly without mid-speech gaps. */
  private say(sentence: string, signal: AbortSignal): void {
    const raw = speakable(sentence);
    if (!raw) return;
    const text = this.activeLanguage === 'ha' ? enforceHausaSingular(raw, this.callerGender) : raw;
    splitLongSentence(text).forEach((part, i) => this.sayPart(part, i > 0, signal));
  }

  /** One clip of a reply. `text` is what the caller is told (and recorded); the voice is given its spoken form. */
  /** The silence between two sentences in the call's language (Hausa: hausaSentenceGapMs). */
  private sentenceGapMs(): number {
    return this.activeLanguage === 'ha' ? hausaSentenceGapMs() : SENTENCE_GAP_MS;
  }

  /** Whether this sentence is one the script gives word for word, so it holds nothing of this caller's. */
  private inScript(text: string): boolean {
    this.scriptText ??= ` ${plainWords([this.setup.systemPrompt, ...FIXED_REPLY_LINES].join(' . '))} `;
    const words = plainWords(text);
    return words.length > 0 && this.scriptText.includes(` ${words} `);
  }
  private scriptText: string | null = null;

  private sayPart(text: string, clause: boolean, signal: AbortSignal): void {
    // The reply's first sentence: the caller is waiting for it, so it goes ahead of other calls' later sentences.
    const urgent = !!this.turnStartedAt && !this.turnFirstSentence;
    if (this.turnStartedAt && !this.turnFirstSentence) this.turnFirstSentence = this.now();
    this.turnPendingSynths++;

    const edges = new StreamingPlaybackEdges();
    const timing: SpitchTiming = {};
    const pendingChunks: Buffer[] = [];
    let synthDone = false;
    let notify: (() => void) | null = null;
    const wake = () => {
      const fn = notify;
      notify = null;
      fn?.();
    };
    const pushChunk = (raw: Buffer) => {
      const clean = edges.push(raw);
      if (clean.length) {
        pendingChunks.push(clean);
        wake();
      }
    };

    const synth = this.activeVoice()
      .speak(pronounced(text, undefined, this.activeLanguage), {
        personal: this.setup.personal,
        // Only the script's own sentences are kept on disk; what the model wrote for this caller never is.
        keep: this.inScript(text),
        signal,
        urgent,
        timing,
        onChunk: pushChunk,
      })
      .then((res) => {
        if (res.streamed) {
          const tail = edges.flush();
          if (tail.length) pendingChunks.push(tail);
        }
        return res;
      })
      .catch((err: any) => {
        if (!signal.aborted) this.fail(`speech: ${err?.message ?? err}`);
        return null;
      })
      .finally(() => {
        synthDone = true;
        wake();
      });

    this.speechChain = this.speechChain.then(async () => {
      let sentenceStarted = false;
      let decremented = false;
      const finishPendingCount = () => {
        if (decremented) return;
        decremented = true;
        this.turnPendingSynths = Math.max(0, this.turnPendingSynths - 1);
      };

      const emitChunk = (clip: Buffer, cached: boolean, finishedSentence: boolean) => {
        if (!clip.length) return;
        if (!sentenceStarted) {
          sentenceStarted = true;
          if (this.turnStartedAt && !this.turnFirstClip) {
            this.turnFirstClip = this.now();
            this.turnSpitchTiming = cached ? null : timing;
          }
        } else if (this.turnPlaybackStarted) {
          this.enqueue(clip);
          const playing = this.replyRounds[this.replyRounds.length - 1]?.clips.slice(-1)[0];
          if (playing) playing.end = this.playedFrames + this.playQueue.length;
          return;
        } else {
          // Still prebuffering before playback starts: append to this sentence's buffered audio.
          const last = this.turnPrebuffer[this.turnPrebuffer.length - 1];
          if (last && last.text === text) {
            last.audio = Buffer.concat([last.audio, clip]);
          } else {
            this.turnPrebuffer.push({ audio: clip, text, cached, clause });
          }
          this.turnPrebufferMs += Math.round(clip.length / 16);
          const sinceCaller = this.turnStartedAt ? this.now() - this.turnStartedAt : 0;
          const wait = Math.min(prebufferWaitMs(), Math.max(0, replyDeadlineMs() - sinceCaller));
          if (wait === 0 || (finishedSentence && this.turnStreamDone && this.turnPendingSynths === 0) || this.turnPrebufferMs >= MIN_PREBUFFER_MS) {
            this.flushPrebuffer();
          }
          return;
        }

        if (this.turnPlaybackStarted) {
          if (this.playQueue.length === 0) {
            this.deps.log('voice_local_playback_underrun', { chars: text.length, cached });
          }
          this.enqueueSpoken(clip, text, cached, clause);
          return;
        }
        this.turnPrebuffer.push({ audio: clip, text, cached, clause });
        this.turnPrebufferMs += Math.round(clip.length / 16);
        const sinceCaller = this.turnStartedAt ? this.now() - this.turnStartedAt : 0;
        const wait = Math.min(prebufferWaitMs(), Math.max(0, replyDeadlineMs() - sinceCaller));
        if (wait === 0 || (finishedSentence && this.turnStreamDone && this.turnPendingSynths === 0) || this.turnPrebufferMs >= MIN_PREBUFFER_MS) {
          this.flushPrebuffer();
        } else if (!this.prebufferTimer) {
          this.prebufferTimer = setTimeout(() => {
            this.prebufferTimer = null;
            if (!signal.aborted && !this.outcome) this.flushPrebuffer();
          }, wait);
          this.prebufferTimer.unref?.();
        }
      };

      while (!synthDone || pendingChunks.length > 0) {
        if (signal.aborted || this.outcome) {
          finishPendingCount();
          await synth;
          return;
        }
        if (pendingChunks.length > 0) {
          const next = Buffer.concat(pendingChunks.splice(0));
          emitChunk(next, false, false);
          continue;
        }
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }

      const r = await synth;
      finishPendingCount();
      if (!r || signal.aborted || this.outcome) return;
      if (this.turnStartedAt && !this.turnFirstClip) {
        this.turnFirstClip = this.now();
        this.turnSpitchTiming = r.cached ? null : (r.timing ?? timing);
      }
      if (!sentenceStarted) {
        emitChunk(forPlayback(r.audio), r.cached, true);
      } else if (!this.turnPlaybackStarted && this.turnStreamDone && this.turnPendingSynths === 0) {
        this.flushPrebuffer();
      }
    });
  }

  /** Speak the opening, whole: it is never cut short. Returns what was queued. */
  private async speakOpening(opening: string): Promise<string> {
    // Split long assistant opening text into individual sentences so static
    // lines (like the NDPA disclosure) cache independently on disk and short
    // chunks synthesise fast in parallel while the Governor's intro is playing.
    const expanded = openingSentences(opening);

    // Kick off synthesis for all spoken segments in parallel, then enqueue in order.
    const openingStarted = this.now();
    const signal = this.callAbort.signal;
    const tasks = expanded.map((seg) => {
      if (seg.kind === 'break') return { seg, promise: null as Promise<Buffer> | null };
      const voice = seg.kind === 'governor' && this.deps.governorVoice ? this.deps.governorVoice : this.deps.assistantVoice;
      const promise = (async () => {
        try {
          const r = await voice.speak(seg.text, { personal: this.setup.personal, alwaysCache: seg.kind === 'governor', signal });
          // How long each part of the opening took, and whether it came from
          // disk: the first thing to read when a caller reports silence.
          this.deps.log('voice_local_opening_part', { part: seg.kind, cached: r.cached, ms: this.now() - openingStarted, chars: seg.text.length });
          return r.audio;
        } catch (err) {
          // The caller has gone: no fallback voice and no retry.
          if (signal.aborted) throw err;
          if (voice === this.deps.governorVoice) {
            this.deps.log('voice_local_governor_unavailable', { error: (err as Error).message });
            return (await this.deps.assistantVoice.speak(seg.text, { personal: this.setup.personal, signal })).audio;
          }
          // Once more before handing the caller to the backup agent: a slow
          // first render (a new speed, a cold cache) is not a dead provider.
          this.deps.log('voice_local_opening_retry', { error: (err as Error).message, chars: seg.text.length });
          return (await voice.speak(seg.text, { personal: this.setup.personal, signal })).audio;
        }
      })();
      // Attach a no-op catch so an earlier segment throwing doesn't cause an unhandled rejection.
      promise.catch(() => undefined);
      return { seg, promise };
    });

    const spoken: string[] = [];
    const lastIndex = tasks.length - 1;
    for (const [i, { seg, promise }] of tasks.entries()) {
      if (this.outcome) break;
      if (seg.kind === 'break') {
        this.enqueue(silence(seg.ms));
        continue;
      }
      const audio = await promise!;
      if (this.outcome) break;
      // The last sentence is the question: it starts once everything queued
      // ahead of it has been played.
      if (i === lastIndex) this.openingQuestionFrame = this.playedFrames + this.playQueue.length;
      this.enqueue(forPlayback(audio));
      spoken.push(seg.text);
    }
    if (this.openingQuestionFrame === Number.POSITIVE_INFINITY) this.openingQuestionFrame = this.playedFrames + this.playQueue.length;
    return spoken.join(' ');
  }

  // ── Playback: one frame every 20 ms, on a drift-corrected clock ──────────

  private enqueue(slin: Buffer): void {
    this.playQueue.push(...toFrames(slin));
    this.lastActivity = this.now();
  }

  /**
   * One frame every 20 ms, EVERY 20 ms, for the whole call.
   *
   * Asterisk forwards AudioSocket frames to the caller's RTP leg as they
   * arrive; nothing re-times them on the local line. So the timing heard by
   * the carrier is decided here, and two habits of the old pump made callers
   * hear words skipped:
   *
   *   - it sent NOTHING between sentences. The RTP stream stopped and
   *     restarted, and the far end's jitter buffer resynchronised on the
   *     restart, dropping the first packets — the start of the next sentence.
   *     Silence is sent instead, so the stream never stops.
   *   - the clock it kept was not the wall clock. After an event-loop stall
   *     the stream must CATCH UP: a jitter buffer holds audio that arrives a
   *     little early, and drops audio that arrives late. Measured through a
   *     real Asterisk with a busy event loop, dropping the lost time instead
   *     left the stream at 43 frames a second against the 50 the far end
   *     plays. So overdue frames go out at once, at most five per tick (a
   *     100 ms burst), and only a stall longer than 200 ms is written off.
   */
  private startPump(): void {
    const silenceFrame = Buffer.alloc(FRAME_BYTES);
    let next = this.now();
    const tick = () => {
      if (this.outcome) return;
      const now = this.now();
      if (now - next > 10 * FRAME_MS) next = now - FRAME_MS; // a long stall: write it off
      let sent = 0;
      while (now >= next && sent < 5) {
        const frame = this.playQueue.shift();
        if (frame) {
          this.recorder.add('agent', this.clockIndex(), frame);
          this.playedFrames++;
          this.lastActivity = now;
        }
        this.deps.sendAudio(frame ?? silenceFrame);
        // A phone or carrier that sends nothing while the caller is quiet: recognition measures the caller's silence in the
        // sound it is given, so without this it never hears that they have stopped.
        if (now - this.lastCallerFrameAt > CALLER_GAP_MS) this.stt?.send(silenceFrame);
        next += FRAME_MS;
        sent++;
      }
      if (this.openingQuestionFrame >= 0 && this.openingQuestionFrame !== Number.POSITIVE_INFINITY && this.playedFrames >= this.openingQuestionFrame) {
        this.releaseGreetingSpeech();
      }
      this.pump = setTimeout(tick, Math.max(1, next - this.now()));
      this.pump.unref?.();
    };
    this.pump = setTimeout(tick, 0);
    this.pump.unref?.();
  }

  /** Until everything queued has been heard (bounded, so a stuck queue cannot hold the line). */
  private async drain(maxMs = 30_000): Promise<void> {
    await this.speechChain.catch(() => undefined);
    // A long answer has minutes of sound waiting: it is all played before the call ends.
    const until = this.now() + Math.max(maxMs, this.playQueue.length * FRAME_MS + 5_000);
    while (this.playQueue.length && this.now() < until && !this.outcome) {
      await new Promise((r) => setTimeout(r, FRAME_MS));
    }
  }

  // ── Ending ────────────────────────────────────────────────────────────────

  private fail(reason: string): void {
    if (this.outcome) return;
    this.failure = reason;
    this.deps.log('voice_local_failed_over', { reason });
    void this.finish('fallback');
  }

  finish(outcome: Outcome): Promise<void> {
    if (this.finishing) return this.finishing;
    this.outcome = outcome;
    this.finishing = (async () => {
      this.callAbort.abort();
      this.turnAbort?.abort();
      this.sttAbort?.abort();
      this.turnAudio = [];
      this.clearPrebuffer();
      if (this.ackTimer) clearTimeout(this.ackTimer);
      if (this.holdTimer) clearTimeout(this.holdTimer);
      if (this.continuationTimer) clearTimeout(this.continuationTimer);
      if (this.patienceTimer) clearTimeout(this.patienceTimer);
      if (this.pump) clearTimeout(this.pump);
      if (this.watchdog) clearInterval(this.watchdog);
      this.playQueue = [];
      try {
        this.stt?.close();
      } catch {
        /* closing anyway */
      }
      try {
        this.deps.close();
      } catch {
        /* already gone */
      }
      this.resolveDone();
    })();
    return this.finishing;
  }
}

/**
 * A reply to a greeting or a bare acknowledgement — "good evening", "hello",
 * "okay", "thank you" — as opposed to the caller saying what they want.
 * Recognition often keeps only part ("Good.").
 */
export function isGreetingReply(text: string): boolean {
  const words = text.toLowerCase().replace(/[^a-z' ]/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 4) return false;
  const ok = new Set(['good', 'morning', 'afternoon', 'evening', 'day', 'hello', 'hi', 'hey', 'yes', 'yeah', 'okay', 'ok', 'alright', 'thank', 'thanks', 'you', 'sir', 'madam', 'ma', 'please', 'go', 'ahead', 'hmm', 'mm', 'uh', 'um', 'ah', 'oh', 'and', 'to', 'too', 'same', 'welcome', 'nanpan', 'excellency']);
  return words.every((w) => ok.has(w));
}

/** Tools that change a record. A claim that something was saved is true only after one of these succeeded. */
export const WRITE_TOOLS = new Set([
  'update-caller-profile',
  'book-appointment',
  'reschedule-booking',
  'cancel-booking',
  'create-ticket',
  'request-callback',
  'register-enrollee',
]);

/**
 * A sentence telling the caller something has been (or is being) saved,
 * updated or registered. The real model was caught saying "Let me update that
 * information for you. Hold on a moment while I save that. I've updated your
 * location." with no tool called at all — on the live line and in the
 * conversation check. Such a sentence is spoken only after a write tool
 * succeeded in the same reply.
 */
const SAVE_CLAIM =
  /\b(?:i(?:'ve| have)?\s+(?:now\s+|just\s+|also\s+)?(?:updated|saved|noted|recorded|registered|logged|changed)|let me (?:update|save|note|record|register|log|change)|i(?:'ll| will) (?:update|save|record|register|log)|(?:updating|saving|recording|registering) (?:that|this|it|your|the)|while i (?:update|save|record|register)|(?:has|have) (?:now |just |also )?been (?:successfully )?(?:updated|saved|recorded|registered|logged|changed)|(?:is|are) now (?:registered|recorded|logged|saved)|(?:registered|recorded|logged) (?:in|on|into) (?:our|the) (?:system|records?|database))\b/i;

export function isSaveClaim(sentence: string): boolean {
  return SAVE_CLAIM.test(sentence);
}

/**
 * A sentence that says who holds an office ("The Commissioner for Health is
 * Dr. …"). On 29 Nov 2026 the model said three of these from memory without
 * searching (one a name the records do not have); the owner's rule is the
 * knowledge index only. Held until search-knowledge has run in the reply.
 */
const OFFICE = /\b(commissioner|governor|deputy governor|director(?:-general)?|chairman|chairperson|chair|permanent secretary|secretary to the (?:state )?government|chief of staff|speaker|special adviser|senior special assistant|executive secretary|general manager|managing director|head of service|attorney[- ]general|accountant[- ]general|auditor[- ]general|kwamishin\w*|gwamna|shugaba\w*)\b/i;
const HOLDER = new RegExp(
  [
    // "… is Dr. Nicholas …", "… na Rt. Hon. …", "… ita ce Rt. Hon. …"
    String.raw`\b(?:is|was|na|ita ce|shi ne|shine|ce|ne)\b[^.?!]*\b(?:Hon|Rt|Dr|Mr|Mrs|Ms|Prof|Engr|Barr|Arc|Alhaji|Hajiya|Pastor|Rev|Chief)\b\.?`,
    // "… is Peter Nyam Gai"
    String.raw`\b(?:is|was|na|ita ce|shi ne|ce|ne)\s+(?:[A-Z][a-z'’-]+\s+){1,3}[A-Z][a-z'’-]+`,
    // "Rt. Hon. Joyce Lohya Ramnap, M N I, is the Commissioner …" (the name first)
    String.raw`\b(?:Hon|Rt|Dr|Mr|Mrs|Ms|Prof|Engr|Barr|Alhaji|Hajiya|Chief)\b\.?[^?!]*?\b(?:is|was)\s+(?:the|our)\b`,
    // "Joyce Ramnap is the Commissioner …"
    String.raw`(?:^|[.!?]\s+)(?:[A-Z][a-z'’-]+\s+){1,3}[A-Z][a-z'’-]+,?\s+(?:is|was)\s+(?:the|our)\b`,
  ].join('|'),
);
export function isOfficeClaim(sentence: string): boolean {
  return OFFICE.test(sentence) && HOLDER.test(sentence);
}

/** Told to the model when it named an office-holder without searching (never heard by the caller). */
export const UNSEARCHED_OFFICE_NOTE =
  '[Note from the system, not the caller: your last reply said who holds an office without searching the knowledge base. ' +
  'The caller did not hear it. Call search-knowledge now and answer ONLY from what it returns; if it has nothing, say you do not ' +
  'have that information and offer to book a desk-officer callback (request-callback).]';

/**
 * A sentence, said after a search in the same reply, that adds facts the
 * search did not return (owner's rule, 29 Nov 2026: the index only). On
 * 30 Nov 2026 the model answered from the result ("The Commissioner for
 * Information and Communication is Rt. Hon. Joyce Lohya Ramnap") and then
 * added from memory "She also oversees Tourism, Culture and Hospitality",
 * which the result did not say, in English and in Pidgin.
 *
 * The facts in a sentence are its numbers and its capitalised words after the
 * first word (names, ministries, places), less the line's own words (Plateau,
 * State, Government…) and titles. A fact is backed when it is in what the
 * search returned or what was said earlier in the call. Held: a sentence with
 * an unbacked number, or with unbacked names and no name from the result
 * (a sentence that names what the result names, as a Hausa or Pidgin
 * rendering of it does, is the answer being given, so it is spoken).
 */
const LINE_WORDS = new Set(
  (
    'plateau platoe state government jos jihar filato gwamnatin nigeria naija citizen contact centre center i ok okay ' +
    'mr mrs ms dr hon rt prof engr barr alhaji hajiya chief rev pastor sir ma madam malam ' +
    'english hausa pidgin lga ward monday tuesday wednesday thursday friday saturday sunday'
  ).split(' '),
);
function factTokens(sentence: string): { names: string[]; numbers: string[] } {
  const words = sentence.replace(/^[^\p{L}\d]+/u, '').split(/\s+/).filter(Boolean);
  const names: string[] = [];
  const numbers: string[] = [];
  words.forEach((w, i) => {
    const bare = w.replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, '');
    if (!bare) return;
    if (/\d/.test(bare)) {
      const digits = bare.replace(/\D/g, '');
      if (digits) numbers.push(digits);
      return;
    }
    // The first word of a sentence is capitalised whatever it is: the first word of the piece, and a word after
    // another sentence's end, since short sentences are spoken together ("…right. Could you…" held "could" as a
    // name on the deploy test call, 14 Dec 2026). A full stop after a title ("Dr. Gyang") ends no sentence.
    const prev = i > 0 ? words[i - 1] : '';
    const opensSentence =
      i === 0 || (/[.!?]["'”’)]*$/.test(prev) && !TITLE_ABBREVIATIONS.has(prev.replace(/[^\p{L}]/gu, '').toLowerCase()));
    if (opensSentence || !/^\p{Lu}/u.test(bare) || bare.length < 3) return;
    for (const part of bare.split(/[-'’]/)) if (part.length >= 3 && !LINE_WORDS.has(part.toLowerCase())) names.push(part.toLowerCase());
  });
  return { names, numbers };
}
export function unbackedFacts(sentence: string, result: string, earlier: string): string[] | null {
  const { names, numbers } = factTokens(sentence);
  if (!names.length && !numbers.length) return null;
  const res = result.toLowerCase();
  const said = earlier.toLowerCase();
  const resDigits = result.replace(/\D/g, ' ');
  const saidDigits = earlier.replace(/\D/g, ' ');
  // "Jos University Teaching Hospital" for a caller who said "JUTH" adds nothing (22 Dec 2026: the sentence naming the
  // hospital was left out of a complaint's summary, and the caller heard one that began in the middle).
  const spelledOut = new Set(
    (sentence.match(/\p{Lu}[\p{L}'’]*(?:\s+(?:of|and|for|the)\s+\p{Lu}[\p{L}'’]*|\s+\p{Lu}[\p{L}'’]*){2,}/gu) ?? []).flatMap((phrase) => {
      const words = phrase.split(/\s+/).filter((w) => /^\p{Lu}/u.test(w));
      // From any word on: the phrase may open with a word that is not part of the name.
      const from = words.findIndex((_, i) => words.length - i >= 3 && new RegExp(`\\b${words.slice(i).map((w) => w[0]).join('')}\\b`).test(`${result} ${earlier}`));
      return from < 0 ? [] : words.slice(from).map((w) => w.toLowerCase());
    }),
  );
  const known = (w: string) => res.includes(w) || said.includes(w) || spelledOut.has(w);
  // 112 is the national emergency number, never a fact from the records: held, a caller whose mother could not breathe was
  // left without it whenever a search had run in the same turn (24 Dec 2026).
  const unbackedNumbers = numbers.filter((d) => d !== '112' && !resDigits.replace(/\s/g, '').includes(d) && !saidDigits.replace(/\s/g, '').includes(d));
  const unbackedNames = names.filter((w) => !known(w));
  const namesResult = names.some((w) => res.includes(w));
  if (unbackedNumbers.length) return [...unbackedNumbers, ...unbackedNames];
  if (unbackedNames.length && !namesResult) return unbackedNames;
  return null;
}

/**
 * The person a sentence says holds an office, when that name is not in what the
 * search returned: the words of the name ("Guess Work"), or null. Stricter than
 * unbackedFacts, which lets a sentence through when it shares any name with the
 * result ("The Commissioner for Information is Hon. Guess Work" shares
 * "Commissioner" and "Information"). Since the line searches before the model
 * answers (30 Nov 2026), a name from memory next to the right office would
 * otherwise be spoken. The name is what follows "is / was / na / ita ce / shi ne"
 * (or what comes before "is the …"), titles and honours left out.
 */
const HOLDER_TITLES = new Set(['hon', 'rt', 'right', 'honourable', 'honorable', 'dr', 'mr', 'mrs', 'ms', 'prof', 'engr', 'barr', 'arc', 'alhaji', 'hajiya', 'chief', 'pastor', 'rev', 'his', 'her', 'excellency', 'sir', 'malam', 'comr', 'san', 'mni', 'cfr', 'ofr', 'the', 'our']);
export function unbackedHolder(sentence: string, result: string): string[] | null {
  if (!isOfficeClaim(sentence)) return null;
  const after = /\b(?:is|was|na|ita ce|shi ne|shine)\s+((?:(?:the|our)\s+)?(?:[A-Z][\p{L}'’.-]*,?\s*)+)/u.exec(sentence);
  const before = /^((?:[A-Z][\p{L}'’.-]*,?\s+)+)(?:is|was)\s+(?:the|our)\b/u.exec(sentence.trim());
  const raw = `${after?.[1] ?? ''} ${before?.[1] ?? ''}`;
  const names = raw
    .split(/[\s,]+/)
    .map((w) => w.replace(/[^\p{L}'’-]/gu, '').toLowerCase())
    .filter((w) => w.length >= 3 && !HOLDER_TITLES.has(w) && !OFFICE.test(w));
  if (!names.length) return null;
  const res = result.toLowerCase();
  const missing = names.filter((w) => !res.includes(w));
  return missing.length ? missing : null;
}

/** Since the last caller turn, at least this much speech-level sound (5 frames, 100 ms) for words to count. */
/** A piece cut at a comma (SentenceSplitter firstAtComma), not at the end of its sentence. */
export function isClauseCut(piece: string): boolean {
  return /,\s*$/.test(piece);
}
export const MIN_VOICE_FRAMES = 5;
/** Words finalised this long after a voiced turn are that turn's late words, not noise (19 Dec 2026: 4.6 s). */
/**
 * What a response that only saved the caller's profile wrote for the caller to hear (update-caller-profile's
 * `say`, voice-tools.ts), or '' when it called anything else or wrote nothing there.
 */
export function wordsWithSave(calls: readonly ToolCall[]): string {
  if (!calls.length || !calls.every((c) => c.function.name === 'update-caller-profile')) return '';
  const said: string[] = [];
  for (const c of calls) {
    try {
      const v = JSON.parse(c.function.arguments || '{}')?.say;
      if (typeof v === 'string' && v.trim() && !said.includes(v.trim())) said.push(v.trim());
    } catch {
      return '';
    }
  }
  return said.join(' ');
}

export const LATE_WORDS_MS = 6_000;
export function isLateWords(sinceLastCommitMs: number, lastCommitVoicedFrames: number): boolean {
  return lastCommitVoicedFrames >= MIN_VOICE_FRAMES && sinceLastCommitMs >= 0 && sinceLastCommitMs <= LATE_WORDS_MS;
}
/** Judged only once the line's audio is arriving (1 s): no audio at all is a different fault, logged elsewhere. */
const MIN_AUDIO_FRAMES_TO_JUDGE = 50;
/** LOCAL_VOICE_REQUIRE_VOICE=0 turns the words-without-voice check off. */
export function requireVoiceForWords(): boolean {
  return !/^(0|off|false|no)$/i.test(process.env.LOCAL_VOICE_REQUIRE_VOICE?.trim() ?? '');
}

/**
 * A sentence that tells the caller, or asks them, what they want or are calling
 * about ("You are asking about…", "Are you asking about…?", "Kana tambaya game
 * da…", "You dey ask about…"), naming things the caller never said: the words
 * the caller never said, or null. 1 Dec 2026, call 6dacf9f3: recognition wrote
 * a caller's ward as "What's she?", and the agent asked "are you asking about
 * the current Commissioner for Information…?". Offers ("Do you want me to
 * arrange a callback?", "If you want to report…") are not claims.
 */
const PURPOSE = new RegExp(
  [
    // "If you're looking for a job, …" answers; it does not say what they want ("Jobs please" lost its answer, 24 Dec 2026).
    "(?<!\\bif )\\byou(?:'re| are)? (?:asking|calling (?:about|for|to ask|to report|regarding)|enquiring|inquiring|requesting|looking for|trying to find)\\b",
    "\\b(?:did|do) you mean (?:the|a|an)\\b",
    "(?<!\\b(?:if|when|whenever|whether|let me know if) )\\byou (?:want|wanted|would like) to (?:know|ask|find out|report|enquire|inquire)\\b",
    "\\byour (?:question|enquiry|inquiry|request|complaint|report|call) (?:is |was )?(?:about|regarding|concerning|on)\\b",
    "\\b(?:kana|kina|kuna|kake|kike|kuke) (?:tambaya|son sani|neman|kira game|bukatar)\\b",
    "\\btambayar(?:ka|ki|ku) (?:ta|game)\\b",
    "\\byou (?:dey|don) (?:ask|call|find|look for|report)\\b",
    "\\byou wan know\\b",
  ].join('|'),
  'i',
);
const PURPOSE_STOP = new Set(
  ('about regarding concerning asking calling enquiring inquiring requesting reporting looking trying want wanted would like know find ' +
    'question enquiry inquiry request complaint report call that this what which with from your their there here today please thank thanks ' +
    'plateau state government centre center contact citizen tambaya game kana kina kuna kake kike kuke neman just clarify mean something else sorry ' +
    'bukatar sani wannan jihar filato gwamnatin dey wetin abeg make know ' +
    // No topic at all: "a particular service, or an issue you're having" (22 Dec 2026).
    "particular specific service services issue issues problem problems matter matters something anything mind you're having have facing experiencing").split(' '),
);
const PURPOSE_TOPIC =
  /^(office|offices|official|officials|person|people|commissioner|commissioners|ministry|ministries|agency|department|governor|deputy|chairman|secretary|director|project|projects|programme|programmes|program|scheme|schemes|kwamishin\w*|ma'aikata\w*|ofishi\w*|gwamna\w*)$/;
/**
 * An open question about it claims nothing: "tell me what you're calling about", "wetin you dey call about", "abin
 * da kake kira game da shi" (22 Dec 2026: held as a claim, a returning caller heard "Thank you for confirming that."
 * and silence in 24 of 100 real-model calls). Taken out before the sentence is judged.
 */
const OPEN_PURPOSE =
  /\b(?:what|why|how)(?:\s+(?:is\s+it|it\s+is|exactly))*\s+(?:that\s+)?you(?:['’]re|\s+are)?\s+(?:asking|calling|enquiring|inquiring|requesting|looking|trying|want|wanted|would\s+like)\b(?:\s+(?:about|for|to(?:\s+(?:know|ask|find\s+out|report|enquire|inquire|find))?))?|\b(?:wetin|why)(?:\s+make)?\s+you\s+(?:dey|don|wan)\s+\w+|\b(?:abin\s+da|me|dalilin\s+da(?:\s+ya\s+sa)?)\s+(?:kana|kina|kuna|kake|kike|kuke)\s+(?:tambaya|son\s+sani|neman|kira(?:\s+game)?|bukatar)\b/gi;
export function presumedPurpose(sentence: string, callerWords: string): string[] | null {
  const t = sentence.trim().replace(OPEN_PURPOSE, ' ').trim();
  // "Abeg, where you dey call from?" is the script's own question: held as a guess, no Pidgin caller was ever asked it (24 Dec 2026).
  if (!t || !PURPOSE.test(t) || ASKS_WHERE.test(t)) return null;
  const heard = new Set(callerWords.toLowerCase().split(/[^\p{L}\p{N}']+/u).filter(Boolean));
  const content = t
    .toLowerCase()
    .split(/[^\p{L}\p{N}']+/u)
    .filter((w) => w.length >= 4 && !PURPOSE_STOP.has(w));
  // Nothing named ("I understand you want to report something"): nothing invented.
  if (!content.length) return null;
  const missing = content.filter((w) => !heard.has(w) && !heard.has(w.replace(/s$/, '')));
  // An office, a person or a topic the caller never named: invented, even if the sentence also repeats their words
  // (conversation check, 1 Dec 2026: "…in Jos South, or do you need information about a particular person or office?").
  const topics = missing.filter((w) => PURPOSE_TOPIC.test(w));
  if (topics.length) return topics;
  // Something the caller said is in it: it restates them. Invented only when none of it was theirs.
  return missing.length === content.length ? missing : null;
}

/** Everything the caller has said on this call (their own words, not the line's notes). */
export function callerWordsInCall(messages: ChatMessage[]): string {
  return messages
    .filter((m) => m.role === 'user' && typeof m.content === 'string' && !m.content.trim().startsWith('['))
    .map((m) => String(m.content).replace(/^\(Said while the greeting was still playing[^)]*\)\s*/, ''))
    .join(' ');
}

/**
 * A sentence that gives a reference number ("Your reference number is PS-20261201-001", "lambar shaidarka ita
 * ce…") whose digits no tool issued on this call: the digits, or null. 1 Dec 2026, conversation check: before
 * any report was created, the agent said "Your report has now been registered… your unique complaint reference
 * number is PS-20261201-001"; the real report, created later, had another number.
 */
const REFERENCE_WORDS = /\b(reference|ref\.?|ticket (?:number|no)|complaint number|tracking (?:number|code)|lambar (?:shaida|koke|rajista|bin diddigi)\w*)\b/i;
export function unissuedReference(sentence: string, issued: string, known = ''): string | null {
  if (!REFERENCE_WORDS.test(sentence)) return null;
  // Each number on its own ("4 8 2 1 3", "PS-20261201-001"): five digits or more, so a year or a day is not one.
  const numbers = [...sentence.matchAll(/\d[\d\s-]*\d/g)].map((m) => m[0].replace(/\D+/g, '')).filter((d) => d.length >= 5);
  const ok = `${issued} ${known}`.replace(/\D+/g, '');
  return numbers.find((d) => !ok.includes(d)) ?? null;
}

/** The caller has said they will not give their name, in any of the ways practice callers did (24 Dec 2026). */
export function declinedName(said: string): boolean {
  const t = said.replace(/[’‘]/g, "'");
  return (
    /\b(rather not|don'?t want to (?:give|say)(?! (?:a|any|the|him|her|them)\b)|no name|prefer not|i no (?:wan|go) (?:give|talk)|anonymous(?:ly)?)\b/i.test(t) ||
    /\b(?:won'?t|will not|not going to|can ?not|can'?t|do not want to|don'?t want to|do not wish to|refuse to|no fit)\s+(?:give|say|tell|share|mention|call)(?:\s+(?:you|una|out))?\s+(?:my|any|the)\s+name\b/i.test(t) ||
    /\b(?:do not|don'?t|no)\s+(?:want|wan)\s+my\s+name\b/i.test(t)
  );
}

/**
 * The line itself does not ask for the name again: it was asked twice, or the agent has said the call can go on without
 * it. "We can proceed without it", then "May I kindly know your full name?" (three practice callers, 24 Dec 2026).
 */
export function nameAskedEnough(messages: ChatMessage[]): boolean {
  const said = messages.filter((m) => m.role === 'assistant' && typeof m.content === 'string').map((m) => String(m.content));
  if (said.some((t) => /\b(?:without (?:it|(?:giving )?your name)|(?:don['’]t|do not) (?:have|need) to (?:give|share|say|tell)\b[^.?!]*\b(?:it|name)|(?:name|it)(?:['’]s| is) optional)\b/i.test(t))) return true;
  const refused = messages.some((m, i) => {
    const before = messages[i - 1];
    return m.role === 'user' && /^\s*(?:no|nah|nope)\b(?!\s+(?:wahala|problem|worries))/i.test(String(m.content ?? '')) && !/\bname\b/i.test(String(m.content ?? '')) && before?.role === 'assistant' && ASKS_NAME.test(String(before.content ?? '').split(/(?<=[.?!])\s+/).pop() ?? '');
  });
  if (refused) return true;
  return said.filter((t) => t.split(/(?<=[.?!])\s+/).some((x) => x.trim().endsWith('?') && ASKS_NAME.test(x))).length >= 2;
}

/** What the tools returned on this call (reference numbers come from here, never from the model). */
export function issuedText(messages: ChatMessage[]): string {
  return messages
    .filter((m) => m.role === 'tool')
    .map((m) => String(m.content ?? ''))
    .join(' ');
}

/** Told to the model when its reply gave a reference number no tool issued (never heard by the caller). */
export const UNISSUED_REFERENCE_NOTE =
  '[Note from the system, not the caller: your reply gave a reference number that the system did not issue, so it was not heard. ' +
  'A report is registered, and has a reference, only when create-ticket (or request-callback) has run and returned one. ' +
  'If the caller has confirmed the summary, call the tool now; otherwise read the summary back and ask them to confirm. Never make up a reference.]';

/**
 * A generic closing question after an answer ("Is there anything else I can help you with today?", "Za ka so wani
 * abu dabam?", "You need any other thing?"): swapped for the name question while a new caller's name is needed.
 */
const GENERIC_MORE = /\b(anything else|any other (?:thing|question|information|way)|something else|wani abu(?: kuma| dabam| daban)?|karin bayani|ƙarin bayani|other thing)\b[^?]*\?\s*$/i;
/** The closing question `sentence` was already the last one the caller heard: in the previous reply, or the line's last. */
export function sameClosingAsBefore(sentence: string, messages: readonly ChatMessage[], linesSaid: readonly string[]): boolean {
  const norm = (t: string) => t.toLowerCase().replace(/[^a-z' ]/g, ' ').replace(/\s+/g, ' ').trim();
  // Its first part: "Is there anything else I can assist you with today, or may I go ahead and end the call?" repeats
  // "Is there anything else I can assist you with today?".
  const want = norm(sentence.split(',')[0]);
  if (want.split(' ').length < 3) return false;
  const prev = [...messages].reverse().find((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.trim());
  const heard = `${prev ? norm(String(prev.content)) : ''} ${linesSaid.length ? norm(linesSaid[linesSaid.length - 1]) : ''}`;
  return heard.includes(want);
}

/**
 * A reply that has asked, even when a short request follows the question: "how may the Government assist you today?
 * Please state the reason for your call." Tested on its last mark alone, the model was asked to speak again: 5 of 18
 * practice callers heard the line twice, and one heard the model's notes to itself (24 Dec 2026).
 */
const ENDS_ASKING = /\?(?:\s*$|\s*(?:please|abeg|don allah)\b[^?.!]{0,80}[.!]?\s*$)/i;

/** The model talking to itself about its reply, never to the caller. */
const SELF_TALK = /\b(?:stage directions?|end of (?:turn|reply|response)|(?:additional |no )spoken reply|spoken by the tool|system prompt|i have asked one question)\b/i;

/** Told to a caller, "sent to the Fire Service" means it has it. A report is only marked for an office; staff refer it. */
const SENT_TO_OFFICE = /\b(?:(?:has|have) been |was |is |(?<=\band ))(?:sent|forwarded|passed|routed)(?: (?:urgently|directly|straight|on))? to\b/i;
function markedNotSent(sentence: string): string {
  if (!/\b(?:report|complaint|case)\b/i.test(sentence)) return sentence;
  return sentence.replace(SENT_TO_OFFICE, (m) => (/^(?:has|have|was|is)\b/i.test(m) ? 'is marked for' : 'marked for'));
}

/** A sentence that asks the caller something or invites their question: nothing else may be asked after it. */
export function invitesOrAsks(sentence: string): boolean {
  const t = sentence.trim();
  return /\?\s*$/.test(t) || /\bgo ahead with your (?:next )?question\b|\bwhat would you like to ask\b/i.test(t);
}
export function isGenericMoreQuestion(sentence: string): boolean {
  return GENERIC_MORE.test(sentence.trim());
}

/** Told to the model when its reply said what the caller wants although they never said it (never heard by the caller). */
export const PRESUMED_PURPOSE_NOTE =
  '[Note from the system, not the caller: your reply said what the caller wants or is calling about, but the caller has not said that, so it was not heard. ' +
  'Never guess why someone is calling. Ask them, in one short question, how you can help.]';

/** Told to the model when every sentence of its answer added facts the search did not return (never heard by the caller). */
export const UNBACKED_FACT_NOTE =
  '[Note from the system, not the caller: your last reply added facts that the search result does not contain, so the caller did not hear it. ' +
  'Answer ONLY from what search-knowledge returned, in the call\'s language; if it does not answer the question, say you do not have that ' +
  'information and offer to book a desk-officer callback (request-callback).]';

/** Put before a search the line made itself for the caller's question (never heard by the caller). */
export const PREFETCHED_SEARCH_NOTE =
  '[Note from the system, not the caller: the line has already searched the State\'s records (search-knowledge) for the caller\'s words; the result is below. ' +
  'If it answers what the caller asked, answer from it now, following its howToSpeakIt, and do not call search-knowledge again for this question. ' +
  'If the caller asked for something else, or for more than it holds, search with your own English query.]';

/** Told to the model when it claimed a save it did not make (never heard by the caller). */
export const UNBACKED_CLAIM_NOTE =
  '[Note from the system, not the caller: your last reply said something was saved or updated, but no tool saved it. ' +
  'Nothing was saved, and the caller did not hear that sentence. If the caller has confirmed the details, call the tool ' +
  'that saves them now (update-caller-profile for their profile) and then tell them; if they have not confirmed, ask them to.]';

/**
 * What may be SPOKEN of a model's sentence. The model sometimes writes stage
 * directions ("Goodbye. [Ending the call now.]") and text formatting; every
 * character sent to the voice is read aloud. Square-bracketed asides, markdown
 * marks and ellipses go; the words stay.
 *
 * Tool arguments written as text go too. 14 Dec 2026 (conversation check C8, gpt-6.2-sol, 1 run of 50):
 * the model wrote `{"fullName":"Joy Sunday"}Thank you, Joy Sunday.` in place of calling update-caller-profile.
 * A JSON object, or the part of one a sentence split cut off, is never meant for the caller.
 */
export function speakable(sentence: string): string {
  return sentence
    .replace(/\{[^{}]*\{[^{}]*\}[^{}]*\}|\{[^{}]*\}/g, ' ')
    .replace(/\{\s*"[^{}]*$/, ' ')
    .replace(/^[^{}]*"\s*\}/, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[*_#`~|<>]/g, ' ')
    .replace(/(\.\s*){2,}|…/g, ', ')
    .replace(/\s+([,.!?])/g, '$1')
    .replace(/^[\s,.;:]+|[\s,;:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The opening as the caller hears it in text: markup gone, one space between parts. */
export function plain(text: string): string {
  return text
    .replace(/<break\s+time="[\d.]+s"\s*\/>/g, ' ')
    .replace(/<\/?[a-z][^>]*>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export type OpeningSegment = { kind: 'governor' | 'assistant'; text: string } | { kind: 'break'; ms: number };

/**
 * The opening as the call speaks it: the Governor's part, pauses, and the
 * assistant's part one SENTENCE at a time (each cached and synthesised on its
 * own). The prerender script uses this same function, so what it puts on disk
 * is exactly what a call asks for.
 */
export function openingSentences(opening: string): OpeningSegment[] {
  const out: OpeningSegment[] = [];
  for (const seg of openingSegments(opening)) {
    if (seg.kind !== 'assistant') {
      out.push(seg);
      continue;
    }
    for (const p of seg.text.split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean)) out.push({ kind: 'assistant', text: p });
  }
  return out;
}

/** "<governor>…</governor> <break time="1.0s" /> I'm …" → governor, pause, assistant. */
export function openingSegments(opening: string): OpeningSegment[] {
  const out: OpeningSegment[] = [];
  const re = /<governor>([\s\S]*?)<\/governor>|<break\s+time="([\d.]+)s"\s*\/>/g;
  let last = 0;
  let m: RegExpExecArray | null;
  const pushText = (raw: string) => {
    const t = plain(raw);
    if (t) out.push({ kind: 'assistant', text: t });
  };
  while ((m = re.exec(opening))) {
    pushText(opening.slice(last, m.index));
    if (m[1] !== undefined) {
      const t = plain(m[1]);
      if (t) out.push({ kind: 'governor', text: t });
    } else {
      out.push({ kind: 'break', ms: Math.min(5_000, Math.round(Number(m[2]) * 1000)) });
    }
    last = re.lastIndex;
  }
  pushText(opening.slice(last));
  return out;
}

/**
 * Enforce singular 2nd-person Hausa address on outgoing Hausa replies so the
 * model never slips into plural pronouns ("sunanku", "muku", "kuke", "kuna",
 * "naku", "za ku") when speaking to a single caller. Uses feminine singular
 * when callerGender === 'female', and masculine singular by default.
 */
export function enforceHausaSingular(text: string, gender: CallerGender | null = null): string {
  const fem = gender === 'female';
  const matchCase = (src: string, rep: string) =>
    src[0] && src[0] === src[0].toUpperCase() ? rep[0].toUpperCase() + rep.slice(1) : rep;
  const rules: Array<[RegExp, string]> = [
    [/\bsunanku\b/gi, fem ? 'sunanki' : 'sunanka'],
    [/\blambarku\b/gi, fem ? 'lambarki' : 'lambarka'],
    [/\bunguwarku\b/gi, fem ? 'unguwarki' : 'unguwarka'],
    [/\bhukumarku\b/gi, fem ? 'hukumarki' : 'hukumarka'],
    [/\bmuku\b/gi, fem ? 'miki' : 'maka'],
    [/\bkuke\b/gi, fem ? 'kike' : 'kake'],
    [/\bkuna\b/gi, fem ? 'kina' : 'kana'],
    [/\bnaku\b/gi, fem ? 'naki' : 'naka'],
    [/\btaku\b/gi, fem ? 'taki' : 'taka'],
    [/\bgare\s+ku\b/gi, fem ? 'gare ki' : 'gare ka'],
    [/\bza\s+ku\b/gi, fem ? 'za ki' : 'za ka'],
    [/\bku\s+(yi|ba|faɗa|fada|gaya|turo|kira|sake|maimaita|sanar|taimaka|jira)\b/gi, fem ? 'ki $1' : 'ka $1'],
  ];
  let out = text;
  for (const [re, rep] of rules) {
    out = out.replace(re, (m, ...args) => {
      const replaced = rep.replace(/\$1/g, typeof args[0] === 'string' ? args[0] : '');
      return matchCase(m, replaced);
    });
  }
  return out;
}

/**
 * Exactly the texts the voice is given for one sentence of a reply: what
 * say() and sayPart() send (stage directions dropped, a long sentence split
 * at a comma, then respelled for pronunciation). The prerender uses this, so
 * a clip it renders is under the key a live reply asks for.
 */
export function spokenParts(sentence: string): string[] {
  const text = speakable(sentence);
  return text ? splitLongSentence(text).map((part) => pronounced(part)) : [];
}

/**
 * A sentence longer than LONG_SENTENCE_CHARS, split at the comma nearest its
 * middle that leaves at least four words on each side; each half split again
 * while still too long. Shorter sentences, and long ones with no such comma,
 * are returned whole.
 */
export function splitLongSentence(text: string): string[] {
  if (text.length <= LONG_SENTENCE_CHARS) return [text];
  const words = (t: string) => t.split(/\s+/).filter(Boolean).length;
  let best = -1;
  for (let i = text.indexOf(','); i >= 0; i = text.indexOf(',', i + 1)) {
    if (!/\s/.test(text[i + 1] ?? '')) continue; // "1,000" is not a clause break
    if (words(text.slice(0, i)) < 4 || words(text.slice(i + 1)) < 4) continue;
    if (best < 0 || Math.abs(i - text.length / 2) < Math.abs(best - text.length / 2)) best = i;
  }
  if (best < 0) return [text];
  return [...splitLongSentence(text.slice(0, best + 1).trim()), ...splitLongSentence(text.slice(best + 1).trim())];
}

/**
 * The caller's most recent words in the history: the last user message that
 * is not a note from the system ("[No reply from the caller…]", "[Note from
 * the system…]"). Empty when the caller has not spoken.
 */
export function lastCallerWords(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    const text = String(m.content ?? '').trim();
    if (text.startsWith('[')) continue;
    return text.replace(/^\(Said while the greeting was still playing[^)]*\)\s*/, '');
  }
  return '';
}

/**
 * A report is registered as CONFIRMED only after a yes. When the caller's last
 * words begin with "No" ("No, nothing else.", "No, that is wrong"), a
 * create-ticket with summaryConfirmed is refused and nothing is written. An
 * emergency still happening (isOngoing) is never held for a summary, so it is
 * never refused here.
 */
/**
 * How long the caller must be quiet before a number or a spelling counts as
 * finished, from LOCAL_VOICE_SPELLING_PATIENCE_MS (0 turns it off, at most
 * 5000), else 2000 ms. A normal turn ends after recognition's ~0.4 s.
 */
/**
 * Words a sentence does not end on, in English, Hausa and Pidgin: a caller who
 * stops on one of them is pausing, not finished ("…because", "…my", "…kuma",
 * "…saboda", "…wey", "…sey"). Also "um", "eh" and other hesitations.
 */
const UNFINISHED_ENDINGS = new Set(
  (
    'and but because so or nor my your our their his her its the a an to of in on at for with from by into about ' +
    'that which who whom whose if when where while then than also is are was were am be been not like ' +
    'um umm uh er erm eh ehm hmm ' +
    'da kuma saboda amma ko don domin cikin wanda wadda wadanda sai idan tun har zuwa daga ' +
    'wey sey dey make wetin abi'
  ).split(' '),
);
export function soundsUnfinished(heard: string): boolean {
  const trimmed = heard.trim();
  const words = trimmed.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return false;
  // A sentence ending with ? or ! is finished (unless a hesitation), whereas
  // Deepgram's auto-punctuated trailing period (".") can still be a mid-sentence
  // pause like "...the governor has done in." — so still check UNFINISHED_ENDINGS.
  if (/[?!]\s*$/.test(trimmed) && !/\b(um+|uh|er+m?|eh+m?|hmm)[.?!]?\s*$/i.test(trimmed)) return false;
  return UNFINISHED_ENDINGS.has(words[words.length - 1]);
}

/** How long to wait for the rest after a caller stops mid-sentence. LOCAL_VOICE_UNFINISHED_PATIENCE_MS sets it (0 turns it off, up to 5000). */
export function unfinishedPatienceMs(): number {
  const raw = process.env.LOCAL_VOICE_UNFINISHED_PATIENCE_MS?.trim();
  if (!raw) return 1_500;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 5_000 ? Math.round(n) : 1_500;
}

/**
 * What the caller said while an answer was being prepared, measured against
 * what they had already said for it: a check-in ("hello?", "are you there?",
 * "kana ji na?", "you dey hear me?") or mostly the same words again is a
 * 'repeat' (the answer being prepared still answers it); a few words that may
 * yet be either are 'undecided'; anything else is 'new'.
 */
const CHECK_IN = /^(hello+|hallo|helo|hi|hey|are you (still )?there|can you hear me|do you hear me|you (dey|still dey) (there|hear me)|kana ji( na)?|kina ji( na)?|kana jin|kina jin|sannu|yes|ok|okay)$/;
const REPEAT_STOP = new Set(['the', 'and', 'for', 'you', 'are', 'was', 'that', 'this', 'with', 'from', 'have', 'said', 'say', 'just', 'please', 'abeg', 'sir', 'madam']);
export function repeatOrCheckIn(said: string, before: string): 'repeat' | 'new' | 'undecided' {
  const clean = said.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return 'undecided';
  // "Hello hello?": a word said twice in a row counts once.
  const core = clean
    .replace(/\b(i said|please|abeg|sir|madam)\b/g, ' ')
    .split(/\s+/)
    .filter((w, i, all) => w && w !== all[i - 1])
    .join(' ');
  // "Wait", "hold on": they have more to say, so the answer being prepared is not the answer.
  if (/\b(wait|hold on|one minute|one moment|jira|dakata|hold am)\b/.test(clean)) return 'new';
  if (CHECK_IN.test(core)) return 'repeat';
  const content = (t: string) => t.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter((w) => w.length >= 3 && !REPEAT_STOP.has(w));
  const words = content(clean);
  if (words.length < 3) return 'undecided';
  const prior = new Set(content(before));
  const same = words.filter((w) => prior.has(w)).length;
  return same / words.length >= 0.6 ? 'repeat' : 'new';
}

/** Hausa has no Smart Turn to say whether the caller had finished: a second longer. */
const HOLD_HAUSA_EXTRA_MS = 1_000;
/** While the caller is making sound or the reply is on its way: how soon to look again. */
const HOLD_RECHECK_MS = 250;
/**
 * The "I'm still with you" line (owner, 22 Dec 2026): `shadow` (the default) only logs when it would play,
 * `on` plays it, `off` does not judge. Turn it on once the logs show it would rarely speak needlessly.
 */
export function holdLinesMode(): 'off' | 'shadow' | 'on' {
  const raw = process.env.LOCAL_VOICE_HOLD_LINES?.trim().toLowerCase();
  if (raw === 'on' || raw === '1' || raw === 'true') return 'on';
  if (raw === 'off' || raw === '0' || raw === 'false') return 'off';
  return 'shadow';
}
/** The caller's silence, from their last word, before it is even asked whether they need a word (LOCAL_VOICE_HOLD_AFTER_MS, 1000–15000). */
export const HOLD_AFTER_MS = 3_000;
export function holdAfterMs(): number {
  const n = Number(process.env.LOCAL_VOICE_HOLD_AFTER_MS?.trim() || NaN);
  return Number.isFinite(n) && n >= 1_000 && n <= 15_000 ? Math.round(n) : HOLD_AFTER_MS;
}

/**
 * What the searches since the caller's message returned: the line's own
 * search (PREFETCHED_SEARCH_NOTE) and the model's search-knowledge results.
 * Empty when none ran.
 */
export function searchesSince(messages: ChatMessage[], from: number): string {
  if (from < 0) return '';
  const searchIds = new Set<string>();
  let text = '';
  for (let i = from; i < messages.length; i++) {
    const m: any = messages[i];
    if (m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(PREFETCHED_SEARCH_NOTE)) text += ` ${m.content.slice(PREFETCHED_SEARCH_NOTE.length)}`;
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const c of m.tool_calls) if (c?.function?.name === 'search-knowledge') searchIds.add(c.id);
    }
    if (m.role === 'tool' && searchIds.has(m.tool_call_id)) text += ` ${m.content}`;
  }
  return text.trim();
}

/**
 * A short Hausa yes: "Eh", "Ee", "I", "Iya", "Na'am", "Haka ne", "To", "Yauwa",
 * as recognition writes them ("Er?", "Eh.", "E."). Never "A'a" (no).
 */
const HAUSA_YES = /^(e+h*|e+r+|ehe+|ehn+|i+|iya|na'?am|haka( ne)?|ai haka ne|to+h?|yau?wa|yawwa)$/;
export function hausaShortYes(said: string): boolean {
  const t = said.toLowerCase().replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t !== '' && HAUSA_YES.test(t);
}
export function hausaYesNote(heard: string): string {
  return (
    `[Note from the system, not the caller: recognition wrote "${heard.trim().slice(0, 20)}". In Hausa a short "Eh", "Ee" or "I" means yes. ` +
    'Take it as yes to your question and carry on. Do not ask whether they can hear you, and do not ask the same question again.]'
  );
}

/**
 * Whether the caller is asking for information (and the line should search
 * for it before the model answers): a question mark from recognition, or a
 * question word, in English, Hausa or Pidgin.
 */
const INFO_WORDS =
  /\b(who(?:\s+who)?\s+(?:is|are|was)\s+(?:the|our)|(?:tell|give)\s+me\b(?!\s+(?:a\s+(?:minute|moment|second)|time))|i\s+(?:also\s+)?(?:want|would\s+like|need)\s+to\s+(?:know|find\s+out|hear\s+about)|find\s+out|finding\s+out|looking\s+for|ask(?:ing)?\s+about|details\s+(?:on|about|of)|info(?:rmation)?\s+(?:on|about)|updates?\s+(?:on|about)|status\s+of|do\s+you\s+know|is\s+there|are\s+there|wane|wace|wanne|menene|mene\s+ne|yaushe|nawa|yaya|shin|wetin|who\s+be|where\s+e\s+dey|wey\s+side)\b/i;
/** A sentence that opens as a question, whatever small words come first ("Okay, and what is …"). "When I got there" does not. */
const OPENS_AS_QUESTION =
  /^(?:(?:hello|hi|okay|ok|alright|yes|yeah|no|so|and|but|please|abeg|sorry|sir|ma|madam|also|then|now|well|um|uh)\W+)*(?:who|what|which|how|why|(?:when|where)\s+(?:is|are|was|were|will|would|did|do|does|can|could))\b/i;
export function asksForInformation(said: string): boolean {
  const t = said.trim();
  if (!t) return false;
  // "Hello?", "Can you hear me?", "Are you a robot?": not a question for the records.
  if (repeatOrCheckIn(t, '') === 'repeat' || notForTheRecords(t)) return false;
  return sentencesThatMayAsk(t).some((s) => {
    const words = s.split(/\s+/).length;
    // A question mark alone ("Er?", "Huh?") is not enough: recognition adds one to a short sound.
    return (/\?$/.test(s) && words >= 3) || (words >= 2 && OPENS_AS_QUESTION.test(s)) || INFO_WORDS.test(s);
  });
}

/** The search the line makes before the model answers is given up after this long (the model then searches itself). */
export const PREFETCH_MAX_MS = 900;

/**
 * Whether an in-flight prefetch query is close enough to the model's own
 * search-knowledge query to reuse its already-running result instead of
 * firing a duplicate vector search.
 */
export function prefetchMatchesToolQuery(prefetchQuery: string, toolQuery: string): boolean {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]+/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3);
  const a = new Set(norm(prefetchQuery));
  const b = norm(toolQuery);
  if (!a.size || !b.length) return false;
  let shared = 0;
  for (const w of b) if (a.has(w)) shared++;
  return shared >= Math.max(1, Math.ceil(b.length * 0.5));
}
/** LOCAL_VOICE_EARLY_SEARCH=0 starts the line's own search only once the turn has ended, as before 17 Dec 2026. */
export function earlySearchEnabled(): boolean {
  return !/^(0|off|false|no)$/i.test(process.env.LOCAL_VOICE_EARLY_SEARCH?.trim() ?? '');
}

/**
 * Whether the words a search was started with at the caller's pause are the
 * question they finally asked: every word of three letters or more in the
 * final words was in the early ones, and the early ones had at most two more.
 * Strict on purpose: a miss only costs the search being made again.
 */
export function sameQuestion(early: string, final: string): boolean {
  const words = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ').split(/\s+/).filter((w) => w.length >= 3);
  const a = words(early);
  const b = words(final);
  if (!a.length || !b.length) return false;
  const have = new Set(a);
  return b.every((w) => have.has(w)) && a.length <= b.length + 2;
}

/** LOCAL_VOICE_PREFETCH_SEARCH=0 turns the line's own search off. */
export function prefetchSearchEnabled(): boolean {
  return !/^(0|off|false|no)$/i.test(process.env.LOCAL_VOICE_PREFETCH_SEARCH?.trim() ?? '');
}

export function spellingPatienceMs(): number {
  const raw = process.env.LOCAL_VOICE_SPELLING_PATIENCE_MS?.trim();
  if (!raw) return 2_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 5_000 ? Math.round(n) : 2_000;
}

/** The agent's most recent spoken words in the history. */
/** Words that only ever close a call. */
const FAREWELL_WORDS =
  /\b(good\s*-?\s*bye|bye(?:[\s-]*bye)?|take\s+care|have\s+a\s+(?:nice|good|great|pleasant|blessed)\s+(?:day|evening|night|weekend)|good\s*night|sai\s+an\s*jima|sai\s+wani\s+lokaci|sai\s+anjima)\b/i;
/** Answers that close a call only when the agent has just asked whether there is anything else. */
const DONE_ANSWER =
  /^(?:(?:no|nope|nah|okay|ok|alright|all\s+right)\b[\s,.!]*)*(?:thank(?:s| you)(?:\s+(?:so|very)\s+much)?[\s,.!]*)?(?:no|nope|nothing(?:\s+(?:else|more))?|that'?s\s+all|that\s+is\s+all|that'?s\s+it|i'?m\s+(?:fine|good|okay|ok|done)|i\s+am\s+(?:fine|good|okay|ok|done)|we(?:'re|\s+are)\s+(?:done|good)|(?:you\s+(?:can|may)\s+)?(?:end|drop)\s+(?:the\s+)?call|a'?a|babu|ba\s+komai|i\s+dey\s+okay|na\s+all)\b/i;
/** The agent's closing question (PHASE 10, or the line's own FOLLOW_UP_LINES.more). */
// Not "something else": the language check asks "…or did you say something else?" (confirmLanguageSwitchPrompt).
const CLOSING_QUESTION = /\b(anything\s+else|any\s+other\s+(?:thing|matter|issue|question)|end\s+the\s+call|akwai\s+wani\s+abu\s+kuma|what\s+else\s+would\s+you\s+like|how\s+else\s+may\s+i|wetin\s+else\s+you\s+wan)\b/i;
/**
 * "Anything else" about the report being taken, not about the call: "Is there anything else you'd like us to
 * include in the report?" (22 Dec 2026: the "No" to it was taken as a goodbye, and the report was never
 * registered). A miss the other way only costs a model call: the model says the farewell instead of the line.
 */
const ABOUT_THE_REPORT = /\b(include|add|mention|put|note|record|details?|information|evidence|report|complaint|(?:us|me)\s+to\s+know|saka|ƙara|kara|rahoto\w*|ƙorafi\w*|korafi\w*)\b/i;
/** Everything people say around a goodbye: thanks, "no", "that's all", politeness. */
const CLOSING_WORDS = new RegExp(
  `${FAREWELL_WORDS.source}|\\b(?:${[
    "(?:that|this)(?:'?s| is| will be) (?:all|it|fine|okay|ok|enough)", 'na all', 'no problems?', 'no worries', 'nothing(?: else| more)?', 'nothing for now',
    '(?:you (?:can|may) |please |go ahead and )*(?:end|drop) (?:the )?call', "(?:i'?m|i am|we'?re|we are|i dey) (?:fine|good|okay|ok|done|alright|satisfied|grateful)",
    'thank you|thanks|thank una', 'i (?:really )?appreciate(?: it| that| you)?', 'god bless(?: you| una)?', '(?:the )?same to you', 'you too', 'see you(?: later)?', 'talk to you later',
    'for (?:your|the|all your) (?:help|time|assistance|support|information|kindness|service)', 'for (?:helping|assisting|calling|answering)(?: me| us)?', 'for (?:now|today)',
    "a'?a|babu komai|ba komai|babu|shi ke nan|shikenan|na gode(?: sosai)?|mun gode|madalla|toh?",
    'so much|very much|a lot|once again|again|all', 'no|nope|nah|yes|yeah|okay|ok|alright|all right|fine|good|great|well|then|now|oh|o|so|and|please|sir|ma|madam|my (?:dear|brother|sister)|dear|the',
  ].join('|')})\\b`,
  'gi',
);
/** Whether these words only close the call: nothing is left once the goodbye, the thanks and the "no" are taken away. */
export function onlyClosing(text: string): boolean {
  const rest = text.replace(/[’]/g, "'").replace(CLOSING_WORDS, ' ');
  return /\p{L}/u.test(text) && !/[\p{L}\p{N}]/u.test(rest);
}
/** The lines the session itself adds to a reply (say()): approved, and never about one caller. */
const FIXED_REPLY_LINES: string[] = [FOLLOW_UP_LINES, MORE_LINES, REPEAT_LINES].flatMap((g) => Object.values(g).flat() as string[]);
/** A text as bare words, so the same sentence matches however it is punctuated. */
const plainWords = (text: string): string => text.toLowerCase().replace(/[’]/g, "'").replace(/[^\p{L}\p{N}']+/gu, ' ').trim();

/** Words that mean the caller is not finished, whatever else they say. */
const NOT_FINISHED = /\b(but|before|wait|another|also|question|what|who|where|when|why|how|which|wetin|tell|can\s+you|could\s+you|one\s+more|again|still|problem\s+with|complain\w*|report\w*|help\s+me|please\s+help)\b/i;

/**
 * Whether the caller is ending the call: a short reply with a farewell word ("Thank you, bye."), or, after the
 * agent asked whether there is anything else, a reply that says no ("No, that's all, thank you."). Never a
 * question, distress, or words that add something ("Okay bye, but one more thing"). A read-back the caller is
 * confirming ("Is that correct?") is left to the model, which still has to record the report.
 */
export function callerIsLeaving(callerWords: string, agentWordsBefore: string): boolean {
  const words = callerWords.trim();
  if (!words || words.split(/\s+/).length > 14) return false;
  if (isCallerEnquiry(words) || isDistress(words) || NOT_FINISHED.test(words)) return false;
  if (/\b(correct|right|confirm|did\s+i\s+get)\b/i.test(agentWordsBefore) && !CLOSING_QUESTION.test(agentWordsBefore)) return false;
  // "I want the government to take care of our roads." and "No, my street light is off." hold a goodbye's words and
  // are reports: hung up on until 23 Dec 2026. A goodbye says nothing else; anything more is the model's to answer.
  if (!onlyClosing(words)) return false;
  if (FAREWELL_WORDS.test(words)) return true;
  // Only the question itself: "Your report has been registered. Is there anything else I can assist you with?" closes.
  const question = agentWordsBefore.trim().split(/(?<=[.!?])\s+/).pop() ?? '';
  if (ABOUT_THE_REPORT.test(question)) return false;
  return agentAskedSomething(agentWordsBefore) && CLOSING_QUESTION.test(agentWordsBefore) && DONE_ANSWER.test(words);
}

/** The agent has just read the report back: "Yes, na so. Bye." confirms it, and the model registers it. */
const READ_BACK_ASKED = /\b(?:accurate|correct|right|confirm\w*|daidai|haka ne)\b[^?]*\?\s*$/i;

/** What the agent only says while taking a report (Phases 3 and 6 of the script). */
const TAKING_A_REPORT =
  /\b(?:previously\s+(?:been\s+)?reported|reported\s+(?:before|previously)|(?:in|to|for)\s+(?:your|the|this)\s+(?:report|complaint)|(?:include|add)\b[^.?!]{0,40}\b(?:in|to)\s+(?:your|the|this)\s+feedback|(?:accurate|correct)\s+summary|summary\s+(?:is\s+|i\s+(?:just\s+)?(?:read|gave)(?:\s+(?:back|you))?\s+)?(?:accurate|correct)|summary\s+of\s+your\s+(?:report|complaint|feedback))\b/i;
/** The same in Hausa and Pidgin, on text with the hooked letters made plain (real-model calls, 22 Dec 2026). */
const TAKING_A_REPORT_HA_PCM = [
  /\bkai\s+(?:wa\s+)?rahoto\w*[^.?!]{0,80}\b(?:ofishi\w*|hukuma\w*)/,
  /\b(?:ofishi\w*|hukuma\w*)[^.?!]{0,40}\bkai\s+(?:wa\s+)?rahoto/,
  /\btaba\s+kai\s+(?:wa\s+)?rahoto[^.!]*\?/,
  /\b(?:hada|saka|kara|sa)\s+(?:shi\s+)?(?:da|a|cikin|a\s+cikin)\s+rahoto/,
  /\btakaita\s+rahoto/,
  /\brahoto\w*[^?]{0,400}\b(?:bayani\w*|rahoto\w*)\s[^.?!]{0,20}\bdaidai\b[^.!]*\?/,
  /\brahoto\w*\s+daidai\b[^.!]*\?/,
  /\b(?:don|you|una)\s+(?:report|tell)\b[^.?!]{0,80}\b(?:before|government\s+office)\b/,
  /\bwetin\s+(?:you|una)\s+(?:don\s+)?report\b/,
];
export function takingAReport(said: string): boolean {
  const plain = plainHausa(said);
  return TAKING_A_REPORT.test(said) || TAKING_A_REPORT_HA_PCM.some((p) => p.test(plain));
}
function plainHausa(text: string): string {
  return text.toLowerCase().replace(/[’`]/g, "'").replace(/[ɓḅ]/g, 'b').replace(/[ƙḳ]/g, 'k').replace(/[ɗḍ]/g, 'd');
}
/** The tools that leave the caller's matter on record. */
const RECORDS_THE_MATTER = new Set(['create-ticket', 'request-callback']);

/**
 * Whether the agent is part-way through a report that is not on record: it has asked its report questions since
 * the last time a report was registered or a callback booked. The call is not ended on one of these unasked.
 */
export function reportUnregistered(messages: ChatMessage[]): boolean {
  const failed = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as any;
    if (m.role === 'tool' && /^\s*\{\s*"ok"\s*:\s*false/.test(String(m.content ?? ''))) failed.add(m.tool_call_id);
    if (m.role !== 'assistant') continue;
    if ((m.tool_calls ?? []).some((c: ToolCall) => RECORDS_THE_MATTER.has(c.function.name) && !failed.has(c.id))) return false;
    if (typeof m.content === 'string' && takingAReport(m.content)) return true;
  }
  return false;
}

/** The caller does not want the report made: nothing holds them ("No, forget it, please do not register anything."). */
export function refusesTheReport(callerWords: string): boolean {
  const words = plainHausa(callerWords);
  if (/\b(?:a\s+bar\s+shi|bar\s+shi|(?:kar|kada)\s+(?:a|ka|ki|ku)\s+(?:rubuta|yi|kai)|na\s+fasa|ba\s+na\s+so)\b/.test(words)) return true;
  return /\b(?:forget\s+(?:it|about|am)|leave\s+(?:it|am)|never\s*mind|cancel|no\s+need|changed\s+my\s+mind|(?:don'?t|do\s+not|no)\s+(?:want|wan|register|report|record|bother|worry))\b/i.test(words);
}

/** Told to the model, once a call, when it ends the call on a report that is not registered. */
const REPORT_NOT_REGISTERED_RESULT = {
  ok: false,
  message:
    'The call has NOT ended: the report you were taking is not registered, and it will be lost. In one short reply, read the summary back and ask "Is this summary accurate?"; on a clear yes call create-ticket and give the reference. ' +
    'Do not say goodbye again first. Only if the caller has clearly said they do not want it registered, say goodbye and call end_call again.',
};

export function lastAgentWords(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) return m.content;
  }
  return '';
}

/**
 * The caller is part-way through a number or a spelling: the agent asked for
 * one, and what they said so far is a group of digits or more but short of
 * a whole Nigerian number (11), or ends in single letters ("R A N T"). A complete number, or
 * words ("Use this number"), end the turn as usual.
 */
export function stillSpelling(heard: string, agentAsked: string): boolean {
  if (!/\b(spell|phone number|telephone number|number (we|i) can|number wey|reach you on|digit|number to call|lambar?|haruffa)\b/i.test(agentAsked)) return false;
  const digits = digitsSpoken(heard).length;
  if (digits >= 11) return false;
  // At least a group ("0803"): a stray "one" ("Use that one") is not a number being read out.
  if (digits >= 3) return true;
  const words = heard.trim().split(/[\s,.-]+/).filter(Boolean);
  return words.length >= 2 && words.slice(-2).every((w) => /^[a-z]$/i.test(w));
}

const DIGIT_WORDS: Record<string, string> = {
  // English / Pidgin
  zero: '0',
  oh: '0',
  o: '0',
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  // Hausa (hooked ɗ folded to d in digitsSpoken)
  sifili: '0',
  sifiri: '0',
  sifuli: '0',
  daya: '1',
  biyu: '2',
  uku: '3',
  hudu: '4',
  biyar: '5',
  shida: '6',
  bakwai: '7',
  takwas: '8',
  tara: '9',
};

const HAUSA_DIGITS = ['sifili', 'ɗaya', 'biyu', 'uku', 'huɗu', 'biyar', 'shida', 'bakwai', 'takwas', 'tara'];
/** The line's own words for a report's reference, one digit at a time. */
export function referenceLine(lang: CallLanguage, reference: string): string {
  const digits = reference.replace(/\D/g, '').split('');
  if (lang === 'ha') return `Lambar bibiyar rahoton ita ce ${digits.map((d) => HAUSA_DIGITS[Number(d)]).join(', ')}.`;
  return lang === 'pcm' ? `Your report reference number na ${digits.join(' ')}.` : `Your report reference number is ${digits.join(' ')}.`;
}

/** The digits a sentence says, written or as words in English/Hausa/Pidgin ("0803, daya biyu uku" → "0803123"). */
export function digitsSpoken(text: string): string {
  const folded = text.toLowerCase().replace(/[ɗḍ]/g, 'd');
  return (folded.match(/\d|[a-z]+/g) ?? []).map((t) => (/\d/.test(t) ? t : DIGIT_WORDS[t] ?? '')).join('');
}

/**
 * Caller started their reply with a refusal ("No", Hausa "A'a" / "Ba haka ba" /
 * "Babu", Pidgin "No be so" / "E no correct" / "Na lie"), so a summary, number,
 * or location read-back must NOT be treated as confirmed.
 */
export function isCallerRefusal(callerSaid: string): boolean {
  const folded = callerSaid.toLowerCase().replace(/[’`]/g, "'").replace(/[ɓḅ]/g, 'b').replace(/[ƙḳ]/g, 'k');
  return /^\W*(no\b|nope\b|nah\b|not (right|correct|accurate)\b|wrong\b|incorrect\b|that(?:'s| is) not\b|e no (correct|be so|be dat|be am)\b|na lie\b|a'ah?\b|a\s+a\b|aa\b|babu\b|ba (haka|daidai|shi|wannan)\b|kuskure\b)/i.test(
    folded,
  );
}

/** What the agent said in its last reply BEFORE the caller's latest words: the read-back the caller answered. */
export function agentWordsBeforeCaller(messages: ChatMessage[]): string {
  let i = messages.length - 1;
  while (i >= 0 && !(messages[i].role === 'user' && !/^\[/.test(String(messages[i].content ?? '').trim()))) i--;
  for (let j = i - 1; j >= 0; j--) {
    const m = messages[j];
    if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) return m.content;
    if (m.role === 'user' && !/^\[/.test(String(m.content ?? '').trim())) break;
  }
  return '';
}

/** The agent asking for the caller's name (English, Pidgin, Hausa). */
const ASKS_NAME = /\b(your (?:full )?name|sunanka|sunanki|sunanku|cikakken suna)\b/i;
const NAME_WORD = "\\p{Lu}[\\p{L}'’-]+";
/** One to four capitalised words, then the end or what follows a name. */
const NAME_THEN = `(${NAME_WORD}(?:\\s+${NAME_WORD}){0,3})(?=\\s*(?:$|[.,!?;]|\\s(?:and|from|calling|here|by name|daga)\\b))`;
/** Plain words in either case, inside a pattern whose capitals matter elsewhere. */
const insensitive = (words: string) => words.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
const NAME_LEAD = `^(?:${insensitive('(?:okay|ok|yes|yeah|alright|all right|sure|hello|hi|well)')}[,.!\\s]+)*`;
/** Words that make a capitalised answer something other than a name. */
const NOT_A_NAME =
  /\b(good|morning|afternoon|evening|hello|hi|thank|thanks|you|yes|no|not|okay|ok|english|hausa|pidgin|please|sorry|what|why|who|where|when|how|the|in|at|of|for|to|is|my|ministry|commissioner|governor|government|state|local|office|road|water|school|hospital|nothing|none|caller|sir|ma|madam)\b/i;

/**
 * The caller's own name, when what they said plainly gives it; null when it might be anything else. "My name is …"
 * is enough by itself. "I'm …", "This is …" and a bare name count only as the answer to the name question, and only
 * with two words or more that are not a place.
 */
export function nameGiven(said: string, agentBefore: string): string | null {
  const text = said.trim();
  const clean = (m: RegExpExecArray | null) => (m && !NOT_A_NAME.test(m[1]) ? m[1].trim() : null);
  const stated = insensitive("(?:my (?:full )?name is|my name na|my name's|sunana)(?: shi ne| ita ce)?");
  const own = clean(new RegExp(`(?:^|[\\s,.])${stated}\\s+${NAME_THEN}`, 'u').exec(text));
  if (own) return own;
  if (!ASKS_NAME.test(agentBefore)) return null;
  const intro = `(?:${insensitive("(?:i am|i'm|this is|it is|it's)")}\\s+)?`;
  const answer = clean(new RegExp(`${NAME_LEAD}${intro}${NAME_THEN}`, 'u').exec(text));
  return answer && !nameLooksWrong(answer) ? answer : null;
}

/** "Where are you calling from?" and "Are you still calling from X?", as the line asks them (English, Hausa, Pidgin). */
const ASKS_WHERE = /\b(?:where (?:are you|you dey) (?:now )?call(?:ing)?(?: me| us)? from|where you are calling from|daga (?:ina|wace)\b[^?]*\bkira)/i;
const ASKS_STILL = /(?:\bare you still calling from|\byou still dey call from|\bhar yanzu daga) ([^?]+?)(?: ka?i?ke kira)?\?/i;
const asksForPlace = (text: string) => ASKS_WHERE.test(text) || ASKS_STILL.test(text);
const NOT_CAUGHT = /\b(?:did ?n[o']?t (?:quite )?(?:catch|hear|get)|say (?:it|that) again|ban ji|no hear)\b/i;
const PLACE_LEAD = /^(?:(?:okay|ok|yes|yeah|no|nope|a'?a|well|sorry|please|alright|all right|hello|abeg|sir|ma)[,.!\s]+)+/i;
const PLACE_FROM =
  /^(?:(?:i am|i'm|we are|i|ina|na) )?(?:(?:now|currently|still|just|dey|have|don|am|kira|kiran?) )*(?:(?:call(?:ing)?|speaking|staying|living|based|moved|relocated|move) )?(?:from|in|at|to|daga)\s+/i;
const PLACE_TAIL = /[,\s]+(?:please|now|sir|ma|thank you|thanks|nake kira|for now|at the moment)$/i;
/** Words that make the answer something other than a place, or one that says nothing ("from home", "from Plateau"). */
const NOT_A_PLACE =
  /\b(?:what|why|who|how|when|which|not|don't|want|need|report|complain|know|ask|tell|can|could|would|name|again|here|there|same|good|morning|afternoon|evening|english|hausa|pidgin|hello|thank|thanks|nothing|sure|go|ahead)\b|^(?:no|nope|yes|yeah|okay|ok|well|sorry|please|alright|sir|ma|abeg|a'?a)$|^(?:(?:my|the) )?(?:home|house|office|phone|plateau(?: state)?|nigeria)$/i;
/** Small words a place's name may hold beside its capitals ("Behind the Terminus Market"). */
const PLACE_SMALL = /^(?:the|of|and|by|near|behind|opposite|village|town|area|market|ward|road|street|junction|local|government|state|lga|community)$/;

/** Where the caller says they are calling from, in their own words, when the agent had just asked; null when it might be anything else. */
export function placeGiven(said: string, agentBefore: string): string | null {
  const asked = (agentBefore.match(/[^.!?]*\?/g) ?? []).pop() ?? '';
  const before = ASKS_STILL.exec(asked)?.[1]?.trim();
  if (!before && !ASKS_WHERE.test(asked)) return null;
  const refused = /^\s*(?:no|nope|a'?a)\b/i.test(said);
  for (const [i, sentence] of (said.replace(/’/g, "'").match(/[^.!?]+[.!?]*/g) ?? []).entries()) {
    if (sentence.includes('?')) continue;
    const plain = sentence.trim().replace(/[.!]+$/, '').replace(PLACE_LEAD, '').trim();
    const stated = PLACE_FROM.test(plain);
    // A bare name counts as the answer itself, or straight after a "no".
    if (!stated && (before ? !refused || i > 1 : i > 1)) continue;
    let place = plain.replace(PLACE_FROM, '').trim();
    while (PLACE_TAIL.test(place)) place = place.replace(PLACE_TAIL, '');
    const words = place.split(/[\s,]+/).filter(Boolean);
    if (!words.length || words.length > 7 || NOT_A_PLACE.test(place)) continue;
    if (before && normalizePlace(before) === normalizePlace(place)) continue;
    const named = words.some((w) => /^\p{Lu}/u.test(w)) && words.every((w) => /^[\p{Lu}\d]/u.test(w) || PLACE_SMALL.test(w));
    // Hausa recognition writes no capitals: then only a place on the State's list.
    if (named || resolvePlateauLocation(place, null).kind === 'unique') return place;
  }
  return null;
}

/** The caller's latest turn that gave a place, and whether the model has saved one since. */
function lastPlaceGiven(messages: ChatMessage[]): { message: ChatMessage; place: string; saved: boolean } | null {
  let saved = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'assistant') {
      saved ||= !!(m as any).tool_calls?.some((c: ToolCall) => c.function.name === 'update-caller-profile' && /"(?:community|ward|lga|homeAddress)"\s*:\s*"[^"]/.test(c.function.arguments || ''));
      continue;
    }
    if (m.role !== 'user' || /^\[/.test(String(m.content ?? '').trim())) continue;
    const upTo = messages.slice(0, i + 1);
    const place = placeGiven(lastCallerWords(upTo), agentWordsBeforeCaller(upTo));
    if (place) return { message: m, place, saved };
  }
  return null;
}

/** The details a save may carry when the model writes it as text. */
const PROFILE_KEYS = new Set(['fullName', 'community', 'ward', 'lga', 'homeAddress', 'occupation', 'alternativePhone', 'preferredLanguage', 'gender', 'notes', 'say']);

/** update-caller-profile's arguments, when the model wrote them into its reply in place of calling it. */
export function writtenProfileSave(text: string): Record<string, string> | null {
  for (const m of text.matchAll(/\{[^{}]*\}/g)) {
    try {
      const v = JSON.parse(m[0]);
      const keys = Object.keys(v);
      if (keys.some((k) => k !== 'say') && keys.every((k) => PROFILE_KEYS.has(k) && typeof v[k] === 'string')) return v;
    } catch {
      /* not a save */
    }
  }
  return null;
}

/**
 * Owner's rule, 20 Dec 2026: names, places and numbers are saved as the caller
 * says them and never read back; a staff member reviews every call and
 * corrects what the line misheard (Call review page). The read-back checks
 * this guard used to make (the name, the location, the callback and hidden
 * caller's number) are gone. One thing is still done, silently: a name the
 * caller spelled letter by letter is saved as spelled (1 Dec 2026, call
 * 1c7b269a: "d a t o n g" saved as "Dattong"). It never holds a save back,
 * so it returns no note.
 */
export function readBackGuard(
  tool: string,
  args: Record<string, any>,
  agentSaid: string,
  callerSaid: string,
  callerEarlier = '',
): { args: Record<string, any>; note?: string } {
  void agentSaid;
  void callerSaid;
  if (tool !== 'update-caller-profile' || typeof args.fullName !== 'string') return { args };
  const spelled = lastSpelledWord(callerEarlier);
  if (!spelled) return { args };
  // Only a spelling of THIS name (within two letters of one of its words): a community spelled earlier is not it.
  const words = nameWords(args.fullName);
  const i = words.findIndex((w) => w !== spelled && editDistance(w, spelled) <= 2);
  if (words.includes(spelled) || i < 0) return { args };
  const fixed = String(args.fullName)
    .trim()
    .split(/\s+/)
    .map((w) => (w.toLowerCase().replace(/[^\p{L}']/gu, '') === words[i] ? spelled[0].toUpperCase() + spelled.slice(1) : w))
    .join(' ');
  return { args: { ...args, fullName: fixed } };
}

/** Letters to add, drop or change to turn `a` into `b`. */
export function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** The words of a name, lower case. */
export function nameWords(name: string): string[] {
  return name.toLowerCase().replace(/[^\p{L}\p{N}' -]+/gu, ' ').split(/[\s-]+/).filter((w) => w.length >= 2);
}

/**
 * The last word the caller spelled letter by letter in `said` ("That's d a t o n g", "D-A-T-O-N-G",
 * "d. a. t. o. n. g."), lower case: three letters or more. Null when they spelled none.
 */
export function lastSpelledWord(said: string): string | null {
  const runs = [...said.matchAll(/(?:^|[\s,:])((?:\p{L}[\s.,-]+){2,}\p{L})(?=$|[\s.,!?])/gu)]
    .map((m) => m[1])
    .filter((r) => r.split(/[\s.,-]+/).every((x) => x.length === 1));
  if (!runs.length) return null;
  return runs[runs.length - 1].replace(/[\s.,-]+/g, '').toLowerCase();
}

/** Every word of `name` is in what the agent said (any case, punctuation and titles aside). */
export function nameReadBack(name: string, agentSaid: string): boolean {
  const words = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}' -]+/gu, ' ').split(/[\s-]+/).filter((w) => w.length >= 2);
  const said = new Set(words(agentSaid));
  const want = words(name);
  return want.length > 0 && want.every((w) => said.has(w));
}

/**
 * A search-knowledge query that is not a question for the State's records: a
 * greeting or check on the line ("Hello, can you hear me?"), or a question
 * about the assistant ("Am I talking to a real person or a robot?"). The
 * conversation check of 1 Dec 2026 showed gpt-4.1 searching for both.
 */
const ABOUT_ASSISTANT =
  /\b(are you|am i (talking|speaking) (to|with)|is this|is that)\s+(a |an )?(real |live )?(human( being)?|person|robot|machine|computer|bot|ai|artificial intelligence)\b|\bor (a |an )?(robot|machine|bot|ai)\s*\??\s*$|\bwhy\s+(?:did|do|are|would)\s+you\s+(?:say|ask|thank|tell|mention|want\s+to\s+end|end|cut|hang)\b/i;
/** Words that carry no topic: a query made only of these ("What's she?", "Who is it?") is a garbled fragment. */
const FRAGMENT_WORDS = new Set(
  "what what's whats who who's whos where where's is it it's this that she he her him they them i i'm im am are you er uh um eh hmm the a".split(' '),
);
/**
 * Recognition's garbled fragment: one or two words, none of which carries a topic ("What's she?", "I'm."). Three
 * ("Where am I?") can be a real question, and is answered as one.
 */
export function isGarbledFragment(text: string): boolean {
  const words = text.toLowerCase().replace(/[^a-z' ]+/g, ' ').split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 2 && words.every((w) => FRAGMENT_WORDS.has(w));
}

/** A reply that said nothing of substance: empty, or only thanks or an acknowledgement ("Thank you for your question."). */
const ACK_ONLY = /^(?:(?:thank you|thanks)(?: very much)?(?: for (?:(?:your|the) (?:question|response|answer|call|patience)|confirming(?: that)?|that information|letting me know))?|okay(?:, thank you)?|ok|alright|all right|i see|i understand|noted|to|toh|na gode|i hear you)[.!,]?$/i;
export function saidNothingOfSubstance(reply: string): boolean {
  const sentences = reply.split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
  return sentences.every((x) => ACK_ONLY.test(x));
}
export const GARBLED_RESULT = {
  ok: true,
  notSearched: true,
  message:
    'Not searched: what the caller said could not be understood (recognition wrote only a fragment). It is not a question. ' +
    'Do not thank them for a question and do not guess what they meant: say you did not catch it and ask them, in one short question, to say it again.',
};
export function notForTheRecords(query: string): boolean {
  const q = query.trim();
  if (!q) return true;
  // Recognition's garbled fragment (C9, 1 Dec 2026: "What's she?" was looked up): nothing in it to search for.
  if (isGarbledFragment(q)) return true;
  return repeatOrCheckIn(q, '') === 'repeat' || /^(hello|hi|hey|good (morning|afternoon|evening))\b[^?]*\b(hear me|hear you|you (still )?there)\b/i.test(q) || ABOUT_ASSISTANT.test(q);
}
export const NOT_FOR_RECORDS_RESULT = {
  ok: true,
  notSearched: true,
  message:
    'Not searched: this is a greeting, a check on the line, or a question about you, not a question for the State\'s records. ' +
    'Answer it yourself in one or two sentences (if asked, say honestly that you are the AI assistant), then carry the call on. Do not offer a callback for it.',
};

/** What the model is told with every knowledge answer on the phone line: all of it at once, and no answer means a callback offer. */
export function knowledgeGuidance(result: any, opts?: { prefetched?: boolean }): string {
  const found = result?.data?.found !== false && String(result?.speak ?? '').trim() !== '';
  // The owner's rule of 29 Nov 2026 (call-setup KNOWLEDGE_RULE): the index only.
  if (!found) {
    return 'Nothing was found in the State\'s records. Do NOT answer from your own knowledge. Say plainly, in one sentence, that you do not have that information and, in the SAME reply, offer to book a desk-officer callback (request-callback). Do not suggest other places to ask.';
  }
  const mismatch = opts?.prefetched
    ? 'First verify that this result actually answers the exact office or question the caller asked; if it only mentions a different office or topic, do NOT read it aloud — call search-knowledge with your own clear English query instead.'
    : 'First verify that this result actually answers the exact office or question the caller asked; if it only mentions a different office or topic, do NOT read it aloud — say plainly that you do not have that information and, in the SAME reply, offer to book a desk-officer callback (request-callback).';
  return (
    `${mismatch} Answer ONLY from this result; add nothing from your own knowledge. ` +
    FULL_ANSWER_NOTE
  );
}

/** The one Plateau LGA the caller's words name, if exactly one. */
export function lgaNamed(text: string, lgas: readonly string[]): string | null {
  const hits = lgas.filter((l) => new RegExp(`(^|[^a-z])${l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z]|$)`, 'i').test(text));
  return hits.length === 1 ? hits[0] : null;
}

/** The agent gave the emergency number: "112", "1 1 2", "one one two"; never the start of a reference. */
const SAYS_112 = /(?<!\d ?)\b1 ?1 ?2\b(?! ?\d)|\bone[ -]one[ -]two\b/i;

export function unconfirmedReport(tool: string, args: Record<string, any>, callerSaid: string): Record<string, unknown> | null {
  if (tool !== 'create-ticket') return null;
  if (!/^(true|yes)$/i.test(String(args.summaryConfirmed ?? ''))) return null;
  if (/^(true|yes)$/i.test(String(args.isOngoing ?? ''))) return null;
  if (!isCallerRefusal(callerSaid)) return null;
  return {
    ok: false,
    message:
      `Nothing was registered. The caller's last words were "${callerSaid.slice(0, 120)}", which is not a yes to your summary. ` +
      'If they corrected something, correct the summary and read it back; otherwise ask "Is this summary accurate?" and wait for a clear yes before calling create-ticket again.',
  };
}
