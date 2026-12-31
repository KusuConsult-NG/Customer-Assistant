import { nameLooksWrong, placeNotName } from './plateau-vocabulary';
import { resolvePlateauLocation } from './plateau-locations';

/**
 * The caller's own name in what they said. One reading, used three times: on
 * the line when the model moves on without saving it, on the record of the
 * finished call when it is still missing, and on the Call Review page for
 * staff. Written after callers who had given their name were shown as "No
 * name given" (31 Dec 2026).
 *
 * Saved as heard (owner, 20 Dec 2026), so nothing here corrects a name. It
 * only decides whether the words are plainly one, and where it ends.
 */

/** The agent asking for the caller's name (English, Pidgin, Hausa). */
export const ASKS_NAME = /\b(your (?:full )?names?|sunanka|sunanki|sunanku|cikakken suna)\b/i;
/** …and, in the same question, where they are calling from. */
const ASKS_PLACE_TOO = /\bname\b[^?]*\band (?:where|the place|which place)\b[^?]*\?/i;

const TITLE = /^(?:mr|mrs|miss|ms|dr|doctor|engr|engineer|barr|barrister|prof|professor|pastor|rev|reverend|bishop|imam|alhaji|alhaja|hajiya|mallam|malam|chief|elder|hon|honou?rable|comrade|evangelist)\.?$/i;
const words = (list: string) => new Set(list.split(/\s+/).filter(Boolean));
/** A name ends before these: the caller has gone on to something else. */
const ENDS_NAME = words(
  "i i'm im i've i'd my and but from calling call calls speaking here by please sir ma madam who that so ina daga nake kira ne ce shi ita thank thanks wey dey for we because with",
);
/** With one of these in it, what looks like a name is an office, a place or something else. */
const NOT_A_NAME = words(
  "good morning afternoon evening day hello hi you yes no not okay ok english hausa pidgin sorry what why where when how the a an in at of to is are was on ministry commissioner governor government state local lga office road roads street water school hospital clinic market village ward area bridge project nothing none caller about it's its this there your our they we name radio television express way street estate angwan anguwan unguwar tudun dogon gada merry christmas happy new year god just anonymous very",
);
/** After "I am" or "It is", one word is as likely what the caller is as who they are. */
const NOT_ONE_WORD_NAMES = words(
  `berom birom hausa fulani igbo yoruba tarok goemai ngas angas mwaghavul afizere anaguta irigwe youm taroh christian muslim nigerian african plateau
   monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december`,
);
/** One ordinary word given for a name, which recognition writes with a capital like any first word. */
const ORDINARY = words(
  `jos report complaint borehole electricity light emergency fire robbery accident help information enquiry inquiry question problem issue health education
   agriculture security police army flood flooding rubbish waste job jobs employment pension salary tax land farm farmer driver teacher nurse doctor trader
   student citizen resident exactly correct true sure definitely certainly speaking hold wait pardon excuse repeat again come continue alright fine great
   nice right private secret anonymous someone nobody somebody me him her them home house angry tired hungry sick lost worried happy sad scared confused ready busy unemployed pregnant blind deaf`,
);
/** Written without capitals ("my name is already with you"): any of these, and it is not a name. */
const ORDINARY_LOWER = words(
  `already with your on in important necessary needed required private secret confidential known there same still also only just very too really something
   anonymous wrong right correct spelt spelled written registered saved recorded unknown bad fine none going been being called`,
);

const FILLERS =
  /^(?:(?:okay|ok|yes|yeah|no|nope|alright|all right|sure|hello|hi|hey|well|um+|uh+|er+|erm|so|and|please|sir|ma|madam|thank you|thanks|good (?:morning|afternoon|evening|day)|happy new year)\b[\s,.!-]*)+/i;
/** "My name is …": the caller's own statement, wherever it comes and whatever was asked. */
const STATED = /(?:^|[\s,])(?:my (?:full )?names? (?:is|are|na|be)|my (?:full )?name's|sunana|suna na)(?: (?:shi ne|ita ce))?\s+/i;
/** What introduces a name only in answer to the question. */
const ANSWERED = /^(?:the |full )?names?(?:,| is| are| na| be)\s+|^(?:they|people) call me\s+|^(?:i am|i'm) called\s+|^(?:the )?name's\s+|^(?:you (?:can|may) )?call me\s+|^(?:i am|i'm|im|i be|this is|it is|it's|na me be|it na|na)\s+/i;

/** A title's or an initial's full stop does not end a sentence: kept as this until the name is read. */
const DOT = '\u0001';
const sentencesOf = (text: string) =>
  text
    .replace(/[’‘`]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/\b(Mr|Mrs|Ms|Dr|Engr|Barr|Prof|Rev|Hon)\.(?=\s)/gi, `$1${DOT}`)
    .replace(/(\s\p{Lu})\.(?=\s\p{Lu})/gu, `$1${DOT}`)
    .match(/[^.!?]+[.!?]*/g) ?? [];

const CAPITAL = /^\p{Lu}[\p{L}'-]+$/u;
const INITIAL = new RegExp(`^\\p{Lu}${DOT}?$`, 'u');

/**
 * The name `text` begins with, or null. `stated`: after "My name is", when any other word may follow and a name may
 * be written without capitals (Hausa recognition writes none).
 */
function nameAtStart(text: string, stated: boolean): string | null {
  const out: string[] = [];
  let named = 0;
  let ended = false;
  const lower = stated && /^\p{Ll}/u.test(text);
  for (const raw of text.trim().split(' ')) {
    if (ended) break;
    const word = raw.replace(/[,;:.!?"()]+$/u, '');
    const key = word.toLowerCase().replace(DOT, '');
    if (!word) break;
    if (TITLE.test(key) && !named) {
      out.push(word);
      continue;
    }
    if (NOT_A_NAME.has(key)) return null;
    if (ENDS_NAME.has(key)) break;
    if (lower) {
      if (ORDINARY_LOWER.has(key) || !/^\p{L}[\p{L}'-]+$/u.test(word)) return null;
    } else if (!CAPITAL.test(word) && !(named && INITIAL.test(word))) {
      if (!stated) return null;
      break;
    }
    out.push(word);
    named += 1;
    ended = word !== raw;
  }
  if (!named || named > (lower ? 3 : 6) || (lower && named < 2)) return null;
  return out.join(' ').replaceAll(DOT, '.');
}

/** "Joy Sunday Bukuru", when both were asked: the place they added is not part of the name. */
function withoutPlaceAtEnd(name: string): string {
  const parts = name.split(' ');
  for (const n of [2, 1]) {
    if (parts.length - n < 2) continue;
    const end = parts.slice(-n).join(' ');
    if (placeNotName(end) !== null || resolvePlateauLocation(end, null).kind === 'unique') return parts.slice(0, -n).join(' ');
  }
  return name;
}

const wordsIn = (name: string) => name.split(' ').filter((w) => !TITLE.test(w));

/** What the caller's words give for a name, and whether it is sure enough to save without a person looking. */
function read(said: string, agentBefore: string): { name: string; sure: boolean; stated: boolean } | null {
  const asked = ASKS_NAME.test(agentBefore);
  const tidy = (name: string) => (ASKS_PLACE_TOO.test(agentBefore) ? withoutPlaceAtEnd(name) : name);
  const sentences = sentencesOf(said.trim());
  for (const s of sentences) {
    const m = STATED.exec(s);
    const name = m && nameAtStart(s.slice(m.index + m[0].length), true);
    if (name) return { name: tidy(name), sure: true, stated: true };
  }
  if (!asked) return null;
  let hint: string | null = null;
  for (const [i, s] of sentences.entries()) {
    if (s.includes('?')) continue;
    const plain = s.trim().replace(FILLERS, '');
    const lead = ANSWERED.exec(plain);
    let name = nameAtStart(lead ? plain.slice(lead[0].length) : plain, false);
    if (!name) continue;
    // "Joy. Sunday.": a pause between the two names is written as a full stop.
    const next = sentences[i + 1]?.trim().replace(/[.!]+$/, '') ?? '';
    if (!lead && wordsIn(name).length === 1 && CAPITAL.test(next) && nameAtStart(next, false) && placeNotName(next) === null && !ORDINARY.has(next.toLowerCase())) name = `${name} ${next}`;
    name = tidy(name);
    if (wordsIn(name).length > 1 || TITLE.test(name.split(' ')[0])) {
      if (!nameLooksWrong(name) || TITLE.test(name.split(' ')[0])) return { name, sure: true, stated: false };
      continue;
    }
    const key = name.toLowerCase();
    if (NOT_ONE_WORD_NAMES.has(key) || ORDINARY.has(key) || placeNotName(name) !== null || resolvePlateauLocation(name, null).kind === 'unique') continue;
    // A capital in the middle of a sentence is a name's; the first word of an answer always has one.
    if (lead) return { name, sure: true, stated: false };
    hint ??= name;
  }
  return hint ? { name: hint, sure: false, stated: false } : null;
}

/**
 * The caller's own name, when what they said plainly gives it; null when it might be anything else. "My name is …" is
 * enough by itself. Any other form counts only as the answer to the name question.
 */
export function nameGiven(said: string, agentBefore: string): string | null {
  const got = read(said, agentBefore);
  return got?.sure ? got.name : null;
}

export interface Turn {
  role?: string;
  message?: string | null;
}

/** The turns of a call as its transcript is stored ("Agent: …", "Customer: …"). */
export function turnsOf(transcript: string | null | undefined): Turn[] {
  const turns: Turn[] = [];
  for (const line of (transcript ?? '').split(/\r?\n/)) {
    const m = /^\s*(Agent|Assistant|Customer|Caller|User):\s*(.*)$/i.exec(line);
    if (m) turns.push({ role: /^a/i.test(m[1]) ? 'agent' : 'user', message: m[2] });
    else if (turns.length && line.trim()) turns[turns.length - 1].message += ` ${line.trim()}`;
  }
  return turns;
}

/**
 * The caller's name anywhere in a call. The last one they gave wins (a correction); `sure: false` is only a
 * suggestion for staff: one bare word, or an answer after which the agent had to ask again.
 */
export function nameInCall(turns: readonly Turn[]): { name: string; sure: boolean } | null {
  const said = turns.map((t) => ({ caller: t.role === 'user', text: String(t.message ?? '').trim().replace(/^\(Said while the greeting was still playing[^)]*\)\s*/, '') })).filter((t) => t.text && !t.text.startsWith('['));
  let sure: string | null = null;
  let hint: string | null = null;
  const agent: string[] = [];
  for (const [i, t] of said.entries()) {
    if (!t.caller) {
      agent.push(t.text);
      continue;
    }
    // "Yes, I can hear you." between the question and the answer does not take the question away.
    const last = agent.at(-1) ?? '';
    const got = read(t.text, last.includes('?') ? last : `${agent.at(-2) ?? ''} ${last}`);
    if (!got) continue;
    const reply = said.slice(i + 1).find((x) => !x.caller)?.text ?? '';
    if (got.sure && (got.stated || !ASKS_NAME.test(reply))) sure = got.name;
    else hint = got.name;
  }
  return sure ? { name: sure, sure: true } : hint ? { name: hint, sure: false } : null;
}
