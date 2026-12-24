/**
 * What the line says while a reply is being prepared, so the caller is not
 * left in silence (approved by the owner on 28 Nov 2026, replacing the
 * earlier "no fillers" rule; see AGENTS.md).
 *
 * The rules, all tested in voice-local-fillers.spec.ts:
 * - never the same line twice in a call; on a very long call, once every line
 *   has been used, the one used longest ago, never one of the last five;
 * - the warm line only on a calm call: once the caller has mentioned
 *   distress, only plain acknowledgements;
 * - every line at least two words (Spitch renders a bare "Okay." as 0.09 s of
 *   silence), and nothing personal: each is recorded once and played from disk.
 */

/** After the caller has spoken and the reply is not ready yet. */
export const ACK_LINES = [
  'Alright, thank you.',
  'Thank you for that.',
  'I understand, thank you.',
  'Okay, I have that.',
  'I hear you, thank you.',
  'Noted, thank you.',
  'That is clear, thank you.',
  'Thank you, that helps.',
  'Okay, I am following.',
  'Thank you for explaining.',
  'Alright, I have noted that.',
  'I am with you, thank you.',
];

/** The one warm line: only on a calm call. */
export const WARM_LINES = ['Okay. You are in good hands, I promise.'];

/** While a lookup or a booking is running. */
export const LOOKUP_LINES = [
  'Let me check that for you.',
  'One moment while I look that up.',
  'I am checking that now.',
  'Bear with me, I am looking into it.',
  'Just a moment, I am pulling that up.',
];

/**
 * When the answer has still not started a few seconds after the caller finished
 * (owner-approved 30 Nov 2026): measured that day, answers took about 5 s,
 * some 10–16 s, and callers repeated themselves into the silence.
 */
export const HOLD_LINES = [
  'I heard you. Just a moment.',
  "I'm still with you, one moment please.",
  "Thank you for waiting, I'm nearly there.",
  'Still here with you, just a few seconds.',
];

/**
 * Said when the caller has been silent for 12 s, twice; the third time the call
 * says goodbye (owner-approved 1 Dec 2026). Fixed lines, never the model: on
 * 1 Dec 2026 a caller who had said nothing was told what they were calling for.
 */
export const CHECK_IN_LINES = { en: 'Hello, are you still there? Please go ahead, I am listening.', ha: 'Sannu, kana nan? Ina sauraro, ka ci gaba.', pcm: 'Hello, you still dey there? Abeg talk, I dey hear you.' } as const;

/**
 * Added by the line when an answer from the records ends with no question
 * (owner-approved 1 Dec 2026; the conversation check showed answers that left
 * the caller in silence, and new callers never asked their name). `name` for a
 * caller with no name on file; `more` for everyone else.
 */
export const FOLLOW_UP_LINES = {
  name: { en: 'To get started, may I kindly know your full name?', ha: 'Don Allah, mene ne cikakken sunanka?', pcm: 'Abeg, wetin be your full name?' },
  more: { en: 'Is there anything else I can assist you with today?', ha: 'Akwai wani abu kuma da zan iya taimaka maka da shi?', pcm: 'Anything else wey I fit help you with today?' },
} as const;

/**
 * The "anything else" question the line adds, in turns (owner, 19 Dec 2026: the same sentence after every
 * answer sounded repeated). The first is FOLLOW_UP_LINES.more; a call never hears the same one twice in a row
 * (nextMoreLine). Hausa keeps its one approved line until the owner approves others by ear.
 */
export const MORE_LINES = {
  en: [FOLLOW_UP_LINES.more.en, 'Do you have any other question for me?', 'What else would you like to know?', 'How else may I help you today?'],
  pcm: [FOLLOW_UP_LINES.more.pcm, 'You get any other question?', 'Wetin else you wan know?'],
  ha: [FOLLOW_UP_LINES.more.ha],
} as const;

/** The next "anything else" line for a call that has said `said` (oldest first): one not yet said, else the least recent. */
export function nextMoreLine(lang: 'en' | 'ha' | 'pcm', said: readonly string[]): string {
  const pool: readonly string[] = MORE_LINES[lang];
  const unsaid = pool.find((l) => !said.includes(l));
  if (unsaid) return unsaid;
  const last = said[said.length - 1];
  return [...pool].sort((a, b) => said.lastIndexOf(a) - said.lastIndexOf(b)).find((l) => l !== last) ?? pool[0];
}

/**
 * Said by the line, once a call, when a caller is leaving and the report being taken is not registered (22 Dec
 * 2026). Fixed, because the model told to do this still said goodbye in 4 of 20 test calls. The
 * Hausa line was chosen by the owner by ear (22 Dec 2026): short sentences, and "Shin" so that it is heard as a
 * question; it suits a man or a woman.
 */
export const BEFORE_YOU_GO_LINES = {
  en: 'Before you go, your report is not registered yet. Shall I register it now?',
  pcm: 'Before you go, I never register your report. Make I register am now?',
  ha: 'Dan jira kadan. Ba mu gama da rahoton ba tukuna. Shin mu gama shi yanzu?',
} as const;

/**
 * Added by the line when the caller's words could not be understood (a garbled fragment such as "What's she?")
 * and the reply asked nothing (owner-approved 1 Dec 2026; C9: "Thank you for your question." and then silence).
 */
export const REPEAT_LINES = {
  en: "Sorry, I didn't catch that. Could you please say it again?",
  ha: 'Yi hakuri, ban ji sosai ba. Don Allah ka sake faɗa?',
  pcm: 'Sorry, I no hear am well. Abeg talk am again?',
} as const;

/** Every English filler: recorded ahead of time, and never mistaken for a reply. */
export const ALL_FILLERS = [...ACK_LINES, ...WARM_LINES, ...LOOKUP_LINES, ...HOLD_LINES];

/** Owner-approved Hausa fillers (29 Nov 2026, singular, pre-rendered in Amina's voice). */
export const HAUSA_ACK_LINES = [
  'To, na gode.',
  'Na ji, na gode.',
  'Na fahimta, na gode.',
  'Madalla, na rubuta.',
  'Haka ne, ina tare da kai.',
  'Na gode da wannan bayanin.',
  'To, ya bayyana.',
  'Na ji sosai, na gode.',
];
export const HAUSA_WARM_LINES = ['To, kada ka damu, muna tare da kai.'];
export const HAUSA_LOOKUP_LINES = [
  'Bari in duba maka yanzu.',
  'Dan jira kadan, ina dubawa.',
  'Ina bincika maka wannan yanzu.',
  'Dan dakata kadan, ina duba bayanin.',
];
/** Worded for a man or a woman alike: recorded once for every caller. */
export const HAUSA_HOLD_LINES = ['Na ji. Dan jira kadan.', 'Ina nan, dan jira kadan.', 'Na gode da hakuri, kusan na gama.'];
export const ALL_HAUSA_FILLERS = [...HAUSA_ACK_LINES, ...HAUSA_WARM_LINES, ...HAUSA_LOOKUP_LINES, ...HAUSA_HOLD_LINES];

/** Owner-approved Nigerian Pidgin fillers (29 Nov 2026, pre-rendered in Lucy's voice). */
export const PIDGIN_ACK_LINES = [
  'Okay, I don hear you.',
  'Thank you well well.',
  'I understand you, thank you.',
  'No wahala, I don note am.',
  'I dey follow you, thank you.',
  'That one clear well well.',
  'Okay, I don get am.',
  'Thank you as you explain am.',
];
export const PIDGIN_WARM_LINES = ['No worry at all, we go sort you out.'];
export const PIDGIN_LOOKUP_LINES = [
  'Make I check am for you now.',
  'Hold on small, I dey check am.',
  'Abeg wait small, I dey look into am.',
  'Just small time, I dey pull am up.',
];
export const PIDGIN_HOLD_LINES = ['I don hear you. Small time.', 'I still dey here with you, abeg wait small.', 'Thank you as you dey wait, I don almost finish.'];
export const ALL_PIDGIN_FILLERS = [...PIDGIN_ACK_LINES, ...PIDGIN_WARM_LINES, ...PIDGIN_LOOKUP_LINES, ...PIDGIN_HOLD_LINES];

/**
 * THE ONLY FILLERS THE LINE PLAYS (owner, 2 Dec 2026): "only use 1 filler per
 * response and it should be relevant… Use the thank you fillers only after the
 * caller respond to the agent." So: a thank-you, at most one per reply, and
 * only when the caller has just answered a question the agent asked. No
 * lookup, hold or warm lines, and none on a distressed caller's words. Chosen
 * from the lines approved above; nothing new is said.
 */
export const THANKS_LINES = {
  en: ['Alright, thank you.', 'Thank you for that.', 'Noted, thank you.', 'Thank you, that helps.', 'I hear you, thank you.'],
  ha: ['To, na gode.', 'Na ji, na gode.', 'Na fahimta, na gode.', 'Na ji sosai, na gode.'],
  pcm: ['Thank you well well.', 'I understand you, thank you.', 'I dey follow you, thank you.'],
} as const;

/**
 * LOOKUP LINES ARE BACK, ONE PER REPLY (owner, 15 Dec 2026, replacing the 2 Dec
 * "thank-you only" and the 10 Dec "no filler on an enquiry"). Spitch takes
 * about 2 s to make each new sentence (production turn log, 13 Dec 2026), so a
 * caller who asked a question heard 3–9 s of silence. Now, from the lines
 * approved above (LOOKUP_LINES and the Hausa and Pidgin ones), played from disk:
 * - after a caller's question (isCallerEnquiry), when the answer has not started
 *   LOCAL_VOICE_ACK_AFTER_MS after they stopped; or
 * - as a lookup tool (LOOKUP_TOOLS) starts, when the reply has not started.
 * Still: at most one filler per reply (a thank-you or a lookup line, never
 * both), none on words of distress, never the same lookup line twice in a call,
 * no hold or warm lines, and never a lookup phrase in the model's instructions:
 * the line plays them, the model does not say them. LOCAL_VOICE_LOOKUP_LINES=off
 * returns to thank-you fillers only.
 */
export const LOOKUP_TOOLS: ReadonlySet<string> = new Set(['search-knowledge', 'check-booking', 'check-availability', 'payment-details']);

/** The thank-you pool for this call's language. */
export function thanksPool(lang: 'en' | 'ha' | 'pcm' = 'en'): readonly string[] {
  return THANKS_LINES[lang] ?? THANKS_LINES.en;
}

/** Whether the agent's last words to the caller asked them something: only then is their reply thanked. */
export function agentAskedSomething(agentWords: string): boolean {
  return /\?\s*["”’']?\s*$/.test(agentWords.trim());
}

/**
 * Whether the caller's words are an enquiry / information question rather than
 * an answer to the agent's question (owner, 10 Dec 2026: say thank you only
 * when the caller answers the agent; for an enquiry, give the response directly
 * with no filler).
 */
const CALLER_ENQUIRY =
  /\b(who\s+(?:is|are|was|were)|what\s+(?:is|are|was|were|about|projects?|ministries?)|where\s+(?:is|are|can)|when\s+(?:is|was|will|did)|how\s+(?:about|do|does|did|can|much|many|long)|can\s+you\s+(?:tell|give|list|explain|check|help\s+me\s+find)|could\s+you\s+(?:tell|give|list|explain)|i\s+(?:also\s+)?(?:want|would\s+like|need)\s+to\s+(?:know|find\s+out)|finding\s+out|looking\s+for|ask(?:ing)?\s+about|(?:details|info(?:rmation)?|updates?)\s+(?:on|about)|tell\s+me\b|give\s+me\b|list\s+(?:of|the)\b|do\s+you\s+(?:know|have)\b|which\s+(?:ministry|commissioner|agency|office|hospital|school|lga)\b|wetin\s+be\b|abeg\s+tell\s+me\b|wane\s+ne\b|wace\s+ce\b|me\s+ne\s+ne\b|ina\s+ne\b)/i;

/**
 * A sentence about this call, not a question for the State's records: they did not hear, they check the line, they ask what
 * to say or for the number just given. 22 Dec 2026: "What?", "What did you say?" and "What should I explain, my name?" were
 * each answered with "One moment while I look that up", and searched for.
 */
const ABOUT_THIS_CALL =
  /^(?:(?:what|pardon|sorry|excuse me|come again|hello|say what)\W*)+$|\bwhat (?:did|do|have) you (?:just )?(?:say|said|mean)\b|\b(?:when|if|did|do) you say\b|\byou (?:just )?said\b|\bwhat are you (?:saying|asking|talking)\b|\bwhat (?:should|must|do|can) i (?:say|do|explain|tell|call|answer)\b|\bon my mind\b|\b(?:can|could|may) i (?:call|see|speak|talk|hear)\b|\bhow may (?:the )?(?:plateau|government|state)\b.*\bassist\b|\b(?:can|could) you (?:please )?(?:repeat|say (?:it|that)|hear|come again)\b|\breference number\b|\b(?:hear|hearing) (?:me|you)\b/i;

/** The sentences of what the caller said that could ask the records something. In a long turn, only the last two. */
export function sentencesThatMayAsk(words: string): string[] {
  const all = words.split(/(?<=[.?!])\s+/).map((s) => s.trim()).filter(Boolean);
  const recent = words.split(/\s+/).length > 25 ? all.slice(-2) : all;
  return recent.filter((s) => !ABOUT_THIS_CALL.test(s));
}

export function isCallerEnquiry(words: string): boolean {
  return sentencesThatMayAsk(words).some((s) => CALLER_ENQUIRY.test(s));
}

/** A line is not reused while it is among the last this many said. */
export const RECENT_BLOCK = 5;

/**
 * Words that mean the caller is distressed or reporting harm (English, Hausa,
 * and Nigerian Pidgin). Once heard, the warm line is not used for the rest of
 * the call. Errs on the side of calm: "fired from my job" also counts, while
 * everyday calm phrases like "no wahala" do not.
 */
const DISTRESS =
  /\b(emergenc\w*|fire|burn\w*|attack\w*|kill\w*|murder\w*|died|dead|death|die|dying|accident\w*|robb\w*|thie\w*|tief|ole|stolen|kidnap\w*|abduct\w*|bandit\w*|sick|ill|hospital\w*|bleed\w*|blood|flood\w*|violen\w*|fight\w*|beat(en|ing)?|rape\w*|assault\w*|shoot\w*|shot|gun\w*|injur\w*|hurt\w*|wound\w*|stab\w*|missing|threat\w*|danger\w*|scared|afraid|crying|help me|please help|urgent\w*|katakata|kasala|kaccident|gobara|wuta|ambaliya|masifa|gaggawa|hari|farmaki|rikici|barayi|barawo|fashi|sata|garkuwa|sace|harbi|harbe|bindiga|kisa|kashe|fyade|mutuwa|mutu|rasu|hatsari|rauni|jini|ciwo|rashin lafiya|asibiti|tsoro|kuka|ku taimaka|a taimaka|taimakon gaggawa)\b/i;

/**
 * Medical emergencies as callers say them. Distress never waits for the language question, and "my mother cannot
 * breathe" used none of the words above (24 Dec 2026). "labour" only as childbirth, never the ministry or a union.
 */
const MEDICAL_EMERGENCY =
  /\b(unconscious|faint(?:s|ed|ing)?|collaps\w*|convuls\w*|seizures?|chok(?:e|es|ed|ing)|poison\w*|ambulance|stroke|chest pains?|(?:snake|dog|scorpion)\s*(?:bit|bite|bites|bitten)|bitten|hit by|(?:can ?not|can'?t|not|no|don'?t|struggl\w*|difficult\w*|hard|trouble)(?: \w+){0,2} breath\w*|in labou?r|giving birth|wan born|(?:ya|ta) suma|nakuda|maciji|(?:ba|bai|bata|baya)(?: \w+)? numfashi)\b/i;

/** Fold Hausa hooked consonants (ɗ/ɓ/ƙ/ƴ) to ASCII so orthography and plain ASR both match. */
function foldHausa(text: string): string {
  return text.toLowerCase().replace(/[ɗḍ]/g, 'd').replace(/[ɓḅ]/g, 'b').replace(/[ƙḳ]/g, 'k').replace(/ƴ/g, 'y');
}

export function isDistress(words: string): boolean {
  return DISTRESS.test(foldHausa(words)) || isMedicalEmergency(words);
}

/** Somebody needs medical help now, in the caller's words. */
export function isMedicalEmergency(words: string): boolean {
  return MEDICAL_EMERGENCY.test(foldHausa(words).replace(/[’]/g, "'"));
}

/**
 * The next filler from `pool`: one not yet said in this call (chosen at
 * random), else the one said longest ago that is not among the last
 * RECENT_BLOCK, else none. `said` is every filler said in this call, in order.
 */
export function pickFiller(pool: readonly string[], said: readonly string[], random: () => number = Math.random): string | null {
  const fresh = pool.filter((l) => !said.includes(l));
  if (fresh.length) return fresh[Math.min(fresh.length - 1, Math.floor(random() * fresh.length))];
  const recent = new Set(said.slice(-RECENT_BLOCK));
  const lastUse = (l: string) => said.lastIndexOf(l);
  const allowed = pool.filter((l) => !recent.has(l)).sort((a, b) => lastUse(a) - lastUse(b));
  return allowed[0] ?? null;
}

/** The acknowledgement pool for this call: the warm line only while the call is calm. */
export function ackPool(calm: boolean, lang: 'en' | 'ha' | 'pcm' = 'en'): string[] {
  if (lang === 'ha') return calm ? [...HAUSA_ACK_LINES, ...HAUSA_WARM_LINES] : [...HAUSA_ACK_LINES];
  if (lang === 'pcm') return calm ? [...PIDGIN_ACK_LINES, ...PIDGIN_WARM_LINES] : [...PIDGIN_ACK_LINES];
  return calm ? [...ACK_LINES, ...WARM_LINES] : [...ACK_LINES];
}

/** The still-with-you pool for this call's language. */
export function holdPool(lang: 'en' | 'ha' | 'pcm' = 'en'): readonly string[] {
  if (lang === 'ha') return HAUSA_HOLD_LINES;
  if (lang === 'pcm') return PIDGIN_HOLD_LINES;
  return HOLD_LINES;
}

/** The lookup/checking pool for this call's language. */
export function lookupPool(lang: 'en' | 'ha' | 'pcm' = 'en'): readonly string[] {
  if (lang === 'ha') return HAUSA_LOOKUP_LINES;
  if (lang === 'pcm') return PIDGIN_LOOKUP_LINES;
  return LOOKUP_LINES;
}

/**
 * After a filler, the reply's own opening "Thank you." / "Okay," would be
 * heard twice in a row ("Thank you for that. Thank you. Which ward…"). That
 * opening is dropped, but only where what follows is a full clause: "Thank
 * you, Amina." keeps the caller's name.
 */
export function withoutEchoedAck(sentence: string, opts?: { stripNameThanks?: boolean }): string {
  const m = sentence.match(
    /^\s*(?:(?:okay|ok|alright|all right)\s*,\s*thank you|thank you(?:\s+for\s+(?:that(?:\s+information)?|confirming(?:\s+that)?|sharing(?:\s+that)?|letting\s+me\s+know))?|thanks|okay|ok|alright|all right|noted|i understand)\s*[,.!]\s+(\S+)(\s[\s\S]*)?$/i,
  );
  if (!m) return sentence;
  const first = m[1];
  const rest = `${first}${m[2] ?? ''}`.trim();
  if (/[,.!?;:]$/.test(first)) {
    if (opts?.stripNameThanks) {
      const afterName = (m[2] ?? '').replace(/^\s+/, '').trim();
      if (afterName.split(/\s+/).length >= 3) return afterName.charAt(0).toUpperCase() + afterName.slice(1);
    }
    return sentence; // "Thank you, Amina." — a name, keep it
  }
  if (rest.split(/\s+/).length < 3) return sentence;
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

/**
 * WHETHER A WAITING CALLER NEEDS TO HEAR ANYTHING (owner, 22 Dec 2026: the
 * filler must not play when it is not necessary; the call stays warm and
 * calm). Silence alone is never the reason: a typical reply already takes
 * several seconds, so a clock would speak on almost every one. `needed` only
 * when the caller has finished, nothing was said to them for this reply, and
 * nothing is on its way. `caller_speaking` and `reply_coming` can pass, and
 * are looked at again; the others settle it for this reply.
 */
export type HoldVerdict = 'needed' | 'caller_speaking' | 'caller_not_finished' | 'reply_coming' | 'reply_started' | 'already_said' | 'distress' | 'greeting';
export interface HoldState {
  replyStarted: boolean;
  greeting: boolean;
  distress: boolean;
  /** A filler was already played for this reply, or the call has had all it may. */
  fillerSaid: boolean;
  /** Since the caller last made any sound. */
  callerQuietMs: number;
  /** Smart Turn's last word on whether they had finished (0–1); null when it gave none (Hausa). */
  finishedScore: number | null;
  /** Since the reply last showed it was coming (its first words written, or sent to the voice); null when it has not. */
  replyComingMs: number | null;
}
/** Quiet for this long before anything is said to them: longer than a breath. */
const HOLD_QUIET_MS = 1_000;
/** Below this, Smart Turn heard someone in the middle of a sentence. */
const HOLD_FINISHED_MIN = 0.5;
/** The voice takes about a second to start; a reply still not heard after this is late. */
const REPLY_LATE_MS = 1_500;
/** Whether the reply is moments away: a filler now would only delay it. */
export const replyIsComing = (sinceSignMs: number | null) => sinceSignMs !== null && sinceSignMs < REPLY_LATE_MS;

export function holdNeeded(s: HoldState): HoldVerdict {
  if (s.replyStarted) return 'reply_started';
  if (s.greeting) return 'greeting';
  if (s.distress) return 'distress';
  if (s.fillerSaid) return 'already_said';
  if (s.finishedScore !== null && s.finishedScore < HOLD_FINISHED_MIN) return 'caller_not_finished';
  if (s.callerQuietMs < HOLD_QUIET_MS) return 'caller_speaking';
  if (replyIsComing(s.replyComingMs)) return 'reply_coming';
  return 'needed';
}

/** The still-with-you lines, the one the owner asked for first ("I'm still with you…" in each language). */
export function holdLinesInOrder(lang: 'en' | 'ha' | 'pcm' = 'en'): string[] {
  const pool = holdPool(lang);
  return [pool[1], ...pool.filter((_, i) => i !== 1)];
}
