/**
 * How the local line's voice should SAY words it gets wrong.
 *
 * The ElevenLabs line had a pronunciation dictionary in its workspace
 * (Nanpan, Mutfwang, Plateau, Gyel, Rantya, Datong, PLASCHEMA, …); Spitch
 * takes no dictionary, no SSML and no phonemes (its SDK's speech parameters
 * are text, voice, language, format and speed), so words the old line said
 * right came out wrong on the new one. The only lever is the text itself: a
 * word is replaced by a spelling the voice reads the right way.
 *
 * Applied ONLY to what is sent to the voice for a reply. The caller's record,
 * the transcript and the model's history keep the real spelling, and the
 * opening is never respelled (it is the agency's approved recording and its
 * cached clips).
 *
 * Every entry must be one a person has LISTENED to on the line — a respelling
 * that looks right can sound worse. Add one with the word as written, the
 * spelling the voice should read, and who confirmed it by ear and when.
 * `node apps/api/dist/voice-local/pronunciations-export.js <slug>` prints the
 * old ElevenLabs dictionary's rules, the starting point for this table.
 *
 * Words can also be set on the server without a rebuild, in server.env:
 *   LOCAL_VOICE_PRONOUNCE="Plateau=Plah-toe; Gyel=Jel"
 * (an api restart applies it). `pronunciation-takes.js` renders candidate
 * spellings in the line's own voices and prints links to listen to them first.
 */
export interface Pronunciation {
  /** The word as written (matched as a whole word, any capitalisation). */
  written: string;
  /** What the voice is given to read instead. */
  say: string;
  /** Who confirmed it by ear, and when. */
  confirmed: string;
}

export const PRONUNCIATIONS: Pronunciation[] = [
  {
    written: 'PLASCHEMA',
    say: 'Plas-cheh-ma',
    confirmed:
      'Sound "PLAS-CHE-MA" given by the owner (Steven) after test call local-0a9bafd4, 27 Nov 2026 (Spitch said "plaschem"); ' +
      'same sound as the old ElevenLabs rule "PLAS-CHEH-MA". Permanent entry.',
  },
  {
    written: 'Plateau',
    say: 'Platoe',
    confirmed:
      'Confirmed by ear by the owner (Steven) on 27 Nov 2026 in both spitch-jude-3.wav and spitch-lucy-3.wav (Option 3: "Platoe"). Permanent entry.',
  },
  {
    written: 'Gyel',
    say: 'Gyell',
    confirmed:
      'Confirmed by ear by the owner (Steven) on 28 Nov 2026 from the pronunciation takes of "You are in Gyel B ward." (spelling "Gyell"; the ward is said "Gyell-B"). Permanent entry.',
  },
  {
    written: 'Kachollom',
    say: 'Ka-cho-lom',
    confirmed:
      'Confirmed by ear by the owner on 10 Dec 2026 in spitch-lucy-2.wav (Option 2: "Ka-cho-lom") for "The Commissioner for Humanitarian Affairs is Doctor Kachollom Pyam Gang.". Permanent entry.',
  },
  {
    written: 'Wase',
    say: 'Wah-say',
    confirmed:
      'Confirmed by ear by the owner on 15 Dec 2026 in both spitch-jude-2.wav and spitch-lucy-2.wav (Option 2: "Wah-say") for "The water project covers Wase Local Government Area.". Permanent entry.',
  },
];

/** The code table with any word the server setting also lists replaced by the server's spelling. */
export function activePronunciations(): Pronunciation[] {
  const fromEnv = pronunciationsFromEnv();
  const overridden = new Set(fromEnv.map((p) => p.written.toLowerCase()));
  return [...PRONUNCIATIONS.filter((p) => !overridden.has(p.written.toLowerCase())), ...fromEnv];
}

let parsed: { raw: string; table: Pronunciation[] } | null = null;

/** `LOCAL_VOICE_PRONOUNCE` ("Word=Spelling; Other=Spelling"), parsed once per value. Malformed parts are skipped. */
export function pronunciationsFromEnv(raw = process.env.LOCAL_VOICE_PRONOUNCE ?? ''): Pronunciation[] {
  if (parsed && parsed.raw === raw) return parsed.table;
  const table: Pronunciation[] = [];
  for (const part of raw.split(/[;\n]/)) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const written = part.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    const say = part.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!written || !say || written.length > 60 || say.length > 60) continue;
    table.push({ written, say, confirmed: 'server setting LOCAL_VOICE_PRONOUNCE' });
  }
  parsed = { raw, table };
  return table;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Web and email addresses as the voice should say them. Owner's choice, 19 Dec
 * 2026: plateaustate.gov.ng is said "plateau state dot gov dot N G". Spitch was
 * given the address as written and read ".ng" as a letter ("gov D"); its
 * "Writing for speech" guide says to write the words the listener should hear
 * and to space letters meant to be read one by one ("G R E").
 * Only the voice's text changes; transcripts and records keep the address.
 */
const ADDRESS_TLDS = new Set(['ng', 'com', 'org', 'net', 'gov', 'edu', 'int', 'io', 'info', 'co', 'uk', 'africa']);
const ADDRESS_RE =
  /(?<![\p{L}\p{N}@./_-])(?:https?:\/\/)?(?:[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*@)?(?:[a-z0-9-]+\.)+([a-z]{2,6})(?![\p{L}\p{N}@_-]|\.[\p{L}\p{N}])/giu;

/** One address in words: "info.budget@plateaustate.gov.ng" → "info dot budget at Platoe state dot gov dot N G". */
export function spokenAddress(address: string, plateau = 'Plateau'): string {
  const bare = address.replace(/^https?:\/\//i, '');
  const at = bare.lastIndexOf('@');
  const parts = at >= 0 ? [bare.slice(0, at), bare.slice(at + 1)] : [bare];
  const label = (l: string, isTld: boolean) => {
    const w = l.toLowerCase();
    if (w === 'www') return 'W W W';
    if (w === 'plateaustate') return `${plateau} state`;
    // A two-letter country code is read letter by letter: "ng" → "N G".
    if (isTld && /^[a-z]{2}$/.test(w)) return w.toUpperCase().split('').join(' ');
    return l.replace(/[-_]/g, ' ');
  };
  const words = parts.map((part, i) => {
    const labels = part.split('.');
    const domain = i === parts.length - 1;
    return labels.map((l, j) => label(l, domain && j === labels.length - 1)).join(' dot ');
  });
  return words.join(' at ');
}

/** `text` with each web or email address replaced by `say(address)`; other text untouched. */
function replaceAddresses(text: string, say: (address: string) => string): string {
  return text.replace(ADDRESS_RE, (m: string, tld: string) => (ADDRESS_TLDS.has(tld.toLowerCase()) ? say(m) : m));
}

/**
 * `text` with every listed word replaced by its spoken spelling.
 * In Hausa (`lang === 'ha'`):
 * - "Plateau State" and "Jihar Filato" → "Jihar-Filato", and "Plateau" → "Filato" (never English "Platoe")
 * - "Kayi" / "Kiyi" → "Ka yi" / "Ki yi" (two separate Hausa words; single words like "taimaka" and "sake"
 *   stay unsplit — owner feedback 1 Dec 2026: splitting single words caused resting mid-word)
 * - full stops are not changed here: the Spitch voice drops them before speaking (SpitchTts.spitchText)
 * - confirmed diction fixes (PLASCHEMA → Plas-cheh-ma, Gyel → Gyell, etc.) still apply.
 */
export function pronounced(
  text: string,
  table: Pronunciation[] = activePronunciations(),
  lang: 'en' | 'ha' | 'pcm' = 'en',
): string {
  // Always expand abbreviated official titles before TTS so Spitch speaks them in full
  // ("Honourable", "Right Honourable", "Barrister", "Engineer", etc.) regardless of how
  // the knowledge base or model wrote them. Transcripts and stored records stay unchanged.
  // Addresses are set aside first, so no rule below (the Hausa "Plateau State"
  // one, the respellings) changes a part of one, and put back in words at the end.
  const addresses: string[] = [];
  let out = replaceAddresses(text, (a) => `\u0000${addresses.push(a) - 1}\u0000`)
    .replace(/(?<![\p{L}\p{N}'])Rt\.?\s+Hon\.?(?![\p{L}\p{N}'])/giu, 'Right Honourable')
    .replace(/(?<![\p{L}\p{N}'])Hon\.(?![\p{L}\p{N}'])/giu, 'Honourable')
    .replace(/(?<![\p{L}\p{N}'])Hon(?=\s+[A-Z])/gu, 'Honourable')
    .replace(/(?<![\p{L}\p{N}'])Barr\.(?![\p{L}\p{N}'])/giu, 'Barrister')
    .replace(/(?<![\p{L}\p{N}'])Barr(?=\s+[A-Z])/gu, 'Barrister')
    .replace(/(?<![\p{L}\p{N}'])Engr\.(?![\p{L}\p{N}'])/giu, 'Engineer')
    .replace(/(?<![\p{L}\p{N}'])Engr(?=\s+[A-Z])/gu, 'Engineer')
    .replace(/(?<![\p{L}\p{N}'])Comr\.(?![\p{L}\p{N}'])/giu, 'Comrade')
    .replace(/(?<![\p{L}\p{N}'])Comr(?=\s+[A-Z])/gu, 'Comrade')
    .replace(/(?<![\p{L}\p{N}'])Prof\.(?![\p{L}\p{N}'])/giu, 'Professor')
    .replace(/(?<![\p{L}\p{N}'])Prof(?=\s+[A-Z])/gu, 'Professor')
    .replace(/(?<![\p{L}\p{N}'])Dr\.(?![\p{L}\p{N}'])/giu, 'Doctor')
    .replace(/(?<![\p{L}\p{N}'])Arc\.(?![\p{L}\p{N}'])/giu, 'Architect')
    .replace(/(?<![\p{L}\p{N}'])Surv\.(?![\p{L}\p{N}'])/giu, 'Surveyor')
    .replace(/(?<![\p{L}\p{N}'])Pharm\.(?![\p{L}\p{N}'])/giu, 'Pharmacist')
    .replace(/(?<![\p{L}\p{N}'])Rev\.(?![\p{L}\p{N}'])/giu, 'Reverend')
    .replace(/(?<![\p{L}\p{N}'])Ven\.(?![\p{L}\p{N}'])/giu, 'Venerable')
    .replace(/(?<![\p{L}\p{N}'])Amb\.(?![\p{L}\p{N}'])/giu, 'Ambassador');
  if (lang === 'ha') {
    out = out
      .replace(/(?<![\p{L}\p{N}'])Plateau\s+State(?![\p{L}\p{N}'])/giu, 'Jihar-Filato')
      .replace(/(?<![\p{L}\p{N}'])Jihar\s+Filato(?![\p{L}\p{N}'])/giu, 'Jihar-Filato')
      .replace(/(?<![\p{L}\p{N}'])Plateau(?![\p{L}\p{N}'])/giu, 'Filato')
      .replace(/(?<![\p{L}\p{N}'])(K|k)ayi(?![\p{L}\p{N}'])/gu, '$1a yi')
      .replace(/(?<![\p{L}\p{N}'])(K|k)iyi(?![\p{L}\p{N}'])/gu, '$1i yi');
  }
  for (const p of table) {
    if (!p.written.trim() || !p.say.trim()) continue;
    if (lang === 'ha' && p.written.trim().toLowerCase() === 'plateau') continue;
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}'])${escape(p.written)}(?![\\p{L}\\p{N}'])`, 'giu'), p.say);
  }
  if (addresses.length) {
    // "Plateau" in an address is said the way the owner confirmed it ("Platoe"), in every language.
    const plateau = table.find((p) => p.written.trim().toLowerCase() === 'plateau')?.say.trim() || 'Plateau';
    out = out.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => spokenAddress(addresses[Number(i)], plateau));
  }
  return out;
}
