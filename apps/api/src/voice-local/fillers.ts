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

/** Every filler: recorded ahead of time, and never mistaken for a reply. */
export const ALL_FILLERS = [...ACK_LINES, ...WARM_LINES, ...LOOKUP_LINES];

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

/** Fold Hausa hooked consonants (ɗ/ɓ/ƙ/ƴ) to ASCII so orthography and plain ASR both match. */
function foldHausa(text: string): string {
  return text.toLowerCase().replace(/[ɗḍ]/g, 'd').replace(/[ɓḅ]/g, 'b').replace(/[ƙḳ]/g, 'k').replace(/ƴ/g, 'y');
}

export function isDistress(words: string): boolean {
  return DISTRESS.test(foldHausa(words));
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
export function ackPool(calm: boolean): string[] {
  return calm ? [...ACK_LINES, ...WARM_LINES] : [...ACK_LINES];
}

/**
 * After a filler, the reply's own opening "Thank you." / "Okay," would be
 * heard twice in a row ("Thank you for that. Thank you. Which ward…"). That
 * opening is dropped, but only where what follows is a full clause: "Thank
 * you, Amina." keeps the caller's name.
 */
export function withoutEchoedAck(sentence: string): string {
  const m = sentence.match(/^\s*(thank you|thanks|okay|ok|alright|all right|noted|i understand)\s*[,.!]\s+(\S+)(\s[\s\S]*)?$/i);
  if (!m) return sentence;
  const first = m[2];
  const rest = `${first}${m[3] ?? ''}`.trim();
  if (/[,.!?;:]$/.test(first)) return sentence; // "Thank you, Amina." — a name, keep it
  if (rest.split(/\s+/).length < 3) return sentence;
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}
