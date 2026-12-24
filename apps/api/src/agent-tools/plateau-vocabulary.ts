/**
 * The Plateau words the phone lines' speech recognition is told to expect,
 * kept in ONE place for BOTH lines: the server's own line (Deepgram,
 * voice-local/stt.ts) and the ElevenLabs agent (elevenlabs-contracts.ts).
 *
 * The ElevenLabs agent is told every place below. The server's own line is
 * told less, on the evidence of real calls: see localLineRecognitionTerms.
 *
 * A PLACE belongs here only when a call has shown it is needed, or it is a
 * well-known community. This is not the State's ward register: the line must
 * not suggest a ward that does not exist, so no name is added from memory.
 * The full INEC ward list (325 wards) is the source to load once obtained.
 * Kept short on purpose: every boost dilutes the others.
 */
import { PLATEAU_LGAS } from '@ace/database';

/** Communities and wards, as callers say them. */
export const PLATEAU_PLACES: readonly string[] = [
  'Rantya',
  'Rayfield',
  'Rukuba',
  'Angwan Rukuba',
  'Bukuru',
  'Lamingo',
  'Kabong',
  'Rock Haven',
  'Tudun Wada',
  'Angwan Rogo',
  'Gada Biyu',
  'Farin Gada',
  'Terminus',
  'Dadin Kowa',
  'Zarmaganda',
  'Hwolshe',
  'Anglo Jos',
  'Bauchi Road',
  'Mararaba Jama',
  'State Lowcost',
  'Gyel',
  'Vom',
  'Du',
  'Kuru',
  'Foron',
  'Heipang',
  'Gindiri',
];

/** Peoples of the State, and given names often misheard on 8 kHz lines ("Joy Sunday" as "Jos Andy"). */
export const PLATEAU_PEOPLES: readonly string[] = ['Berom', 'Ngas', 'Mwaghavul', 'Tarok', 'Goemai', 'Afizere', 'Irigwe'];
export const PLATEAU_GIVEN_NAMES: readonly string[] = ['Joy', 'Sunday', 'Gyang', 'Dachung', 'Davou', 'Pam', 'Dung', 'Chundung', 'Nanret', 'Ladi'];

/** Names of the State's own bodies and people a caller asks about. */
export const PLATEAU_ORG_WORDS: readonly string[] = ['Plateau', 'Jos', 'PLASCHEMA', 'SUBEB', 'SEMA', 'Operation Rainbow', 'Mutfwang', 'Naanlong'];

/**
 * What the SERVER'S OWN LINE (Deepgram) is told to expect — measured, not the
 * place list above. 26 Nov 2026: the caller's side of four real calls was
 * streamed through five settings. Boosting the community and ward names put
 * them into ordinary speech ("I'm calling" heard as "I'm Kabong", "What
 * project" as "What Rock", "accomplished East", "Kowa", "Foron", and "Gyel" in
 * a call where nobody said it), the assistant answered nonsense and told the
 * caller the line was noisy — and no setting heard "Gyel B" or "Kabong" right
 * anyway. Only nova-3 with these words alone got every question right ("Caleb
 * Mutfwang" three times out of three) and inserted nothing in any call. A
 * misheard community is corrected by staff in the call review (owner, 20 Dec 2026).
 * The ElevenLabs agent keeps the full list: its speech engine was not measured.
 */
export function localLineRecognitionTerms(): string[] {
  const lgas = lgaRecognitionTermsOn() ? PLATEAU_LGAS : [];
  return [...new Set([...lgas, 'Caleb Mutfwang', 'Plateau', 'PLASCHEMA', 'SUBEB', 'SEMA', 'Hausa', 'Pidgin'])];
}

/**
 * Whether the line's recognition is told to expect the 17 LGA names. On by
 * default (26 Nov 2026 measurement). 19 Dec 2026, call fbea27ba: they were
 * written into speech where nobody said them ("Yusuf Domshak" as "My name is
 * Jos South", "I was" as "I'm calling from Bokkos"). LOCAL_VOICE_STT_LGA_TERMS=off
 * stops it; compare both on a recording first: replay.js <slug> --hear <callSid>.
 */
export function lgaRecognitionTermsOn(): boolean {
  return !/^(0|off|false|no)$/i.test(process.env.LOCAL_VOICE_STT_LGA_TERMS?.trim() ?? '');
}

/** Every place a caller may name: the 17 LGAs and the communities and wards above, once each. */
export function plateauPlaceWords(): string[] {
  return [...new Set([...PLATEAU_LGAS, ...PLATEAU_PLACES])];
}

/**
 * The place a "name" really is, or null. Phone recognition is told to expect
 * the LGA names (localLineRecognitionTerms), and fits a caller's name to the
 * nearest one: 19 Dec 2026, call fbea27ba, "Yusuf Domshak" was heard as "My
 * name is Jos South" twice, read back, and saved as the caller's name. A name
 * that IS an LGA, or holds a two-word LGA ("Jos South") or the words "Local
 * Government" or "Plateau State", is a place. A surname that is also a place
 * ("Joel Du", "Pam") is a name.
 */
export function placeNotName(name: string): string | null {
  const said = name.toLowerCase().replace(/[^\p{L}\s']/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!said) return null;
  for (const lga of PLATEAU_LGAS) {
    const l = lga.toLowerCase();
    if (said === l) return lga;
    if (l.includes(' ') && ` ${said} `.includes(` ${l} `)) return lga;
  }
  const phrase = /\b(local government|plateau state)\b/.exec(said);
  return phrase ? phrase[1] : null;
}

/** A word that only keeps the talk going ("Yeah", "Okay", "6"), heard where a name or a place was asked for. */
export const FILLER_INPUT =
  /^(?:yeah|yes|yep|yup|no|nope|ok|okay|alright|hello|hi|hey|what|huh|go ahead|go on|english|nothing|none|\d+)(?:[\s?!.,]+(?:yeah|yes|yep|no|ok|okay|what|go ahead|go on|\d+))*[?!.,\s]*$/i;

/**
 * "Jos" as phone recognition writes it: "Jaws", "Joe's", "Joss" (22 Dec 2026: saved so, a caller was asked "Are you
 * still calling from Jaws?"). None of them is a place in Plateau State. Only the whole answer, alone or with
 * North, South or East, or "Jaws"/"Joss" as a word in a longer place; any other place is kept as heard, for staff to check (owner, 20 Dec 2026).
 */
export function heardPlace(place: string): string {
  const m = /^(?:jaws|joe's|joes|joss)(?:\s+(north|south|east))?$/i.exec(place.trim().replace(/[.,!?]+$/, '').replace(/’/g, "'"));
  if (m) return `Jos${m[1] ? ` ${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()}` : ''}`;
  // "Rayfield Joss" (22 Dec 2026). Not "Joe's" there: "Joe's compound" is a place.
  return place.replace(/\b(?:jaws|joss)\b/gi, 'Jos');
}

/**
 * A saved name that a person should check before the line says it (owner, 20 Dec 2026: names are saved as
 * heard, never read back, and corrected by staff in the call review): a place (placeNotName), one word, a word with no capital, or the Governor's surname.
 */
export function nameLooksWrong(name: string): boolean {
  const words = name.replace(/[^\p{L}\s'-]/gu, ' ').trim().split(/\s+/).filter((w) => w.length >= 2);
  // Written without a capital, recognition heard words and not a name ("status double"); and the Governor's name is one it
  // is told to expect, so it writes it for others (both saved as callers' names, 22 Dec 2026).
  return words.length < 2 || placeNotName(name) !== null || words.some((w) => /^\p{Ll}/u.test(w)) || /\b(?:mutfwang|jos)\b/i.test(name);
}
