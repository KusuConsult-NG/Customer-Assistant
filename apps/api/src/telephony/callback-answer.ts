/**
 * Whether the State's records now answer what a caller was told we did not have (owner, 23 Dec 2026).
 *
 * Looked up just before they are rung back: the figure may have been added since. The records only, never the model's own
 * knowledge, and a number the records do not hold is never given. Nothing found means the call apologises instead.
 */
export interface CallbackAnswer {
  /** What the call is about, in words that can be said to them: the booking's reason is a note between staff. */
  about: string | null;
  /** What to tell them, or null when the records do not answer it yet. */
  update: string | null;
  /** The part of it the records still do not hold. */
  missing: string | null;
}

/** On the booking, for staff and for the next look-up: the part given on an earlier call is not news again. */
export const ALREADY_TOLD = 'Already told them: ';

const MAX_QUESTIONS = 4;
/** Two local governments' projects are about 10,000: at 6,000 the second was cut off. */
const MAX_RECORD_CHARS = 14_000;
const MAX_UPDATE_CHARS = 900;

function readJson(text: string): any {
  try {
    return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  } catch {
    return null;
  }
}
/** Up to `max` characters, ending at a whole sentence; null when not even the first fits. */
const wholeSentences = (t: string, max: number) => (t.length <= max ? t : /^.*[.!?](?=\s)/.exec(t.slice(0, max + 1))?.[0] ?? null);
const phrase = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, max) : null);
const numbers = (t: string) => (t.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replace(/,/g, ''));

export async function findCallbackAnswer(input: {
  reason: string;
  search: (question: string) => Promise<string | null>;
  ask: (prompt: string) => Promise<string>;
}): Promise<CallbackAnswer | null> {
  const [owed, ...told] = input.reason.split(`\n${ALREADY_TOLD}`);
  const plan = readJson(
    await input.ask(
      'A citizen rang the Plateau State Government contact centre and is owed a call back. This is the note about it:\n' +
        `"""${owed}"""\n\n` +
        'Reply with JSON only: {"about": string, "questions": string[], "staff": string | null}\n' +
        '- about: what it is about, in under 15 words, as it would be said to the citizen after "about your request concerning". Keep the names of places and offices; leave out personal names, phone numbers and words like "caller".\n' +
        `- questions: each piece of public information they asked for, as one full question naming Plateau State, even when another part of the request is for staff. At most ${MAX_QUESTIONS}. Empty when they asked for none.\n` +
        '- staff: the part only staff can answer: the state of their own complaint, application, payment or case, or a request for a person or an action. A short phrase that fits "we do not have ... yet" (for example "an answer on your request for help from the business agency"). null when there is none.',
    ),
  );
  if (!plan) return null;
  const about = phrase(plan.about, 140);
  const none: CallbackAnswer = { about, update: null, missing: null };
  const questions = (Array.isArray(plan.questions) ? plan.questions : []).map((q: unknown) => phrase(q, 300)).filter(Boolean).slice(0, MAX_QUESTIONS) as string[];
  // What is for staff no longer stops the rest being looked up (23 Dec 2026: a request for a person hid 23 projects). It stays owed.
  const staff = phrase(plan.staff, 160)?.replace(/[.!?]+$/, '') ?? null;
  if (!questions.length) return none;

  const found = await Promise.all(questions.map(async (q) => ({ q, record: (await input.search(q))?.slice(0, MAX_RECORD_CHARS) ?? null })));
  if (!found.some((f) => f.record)) return none;

  const reply = readJson(
    await input.ask(
      'A citizen is about to be rung back with what they asked for. Use ONLY the records below, never your own knowledge.\n\n' +
        found.map((f, i) => `Question ${i + 1}: ${f.q}\nRecords: ${f.record ?? 'nothing found'}`).join('\n\n') +
        (told.length ? `\n\nThey have already been told this, so it is not an answer and is not said again:\n${told.join('\n')}` : '') +
        '\n\nReply with JSON only: {"update": string | null, "missing": string | null}\n' +
        '- update: what the records say that directly answers the questions, in one to five short sentences, at most 700 characters in all, to be read out on the phone. Copy every number and name exactly, without quotation marks. ' +
        'When there are many, say how many and name the main ones. ' +
        'Records about something else, or that say a figure is not published or not held, do not answer. null when nothing answers.\n' +
        '- missing: the part they asked for that the records do not give, as a short phrase that fits "we do not have ... yet" (for example "the 2026 PAYE collections"). null when all of it is answered; a long list you summed up is answered.',
    ),
  );
  // Cut, not dropped: 23 Dec 2026, half the answers about two local governments ran over and became an apology.
  const written = phrase(reply?.update, 10_000);
  const update = written && wholeSentences(written, MAX_UPDATE_CHARS);
  if (!update) return none;
  const held = new Set(numbers(found.map((f) => f.record ?? '').join('\n')));
  if (!numbers(update).every((n) => held.has(n))) return none;
  const missing = phrase(reply.missing, 160)?.replace(/[.!?]+$/, '') ?? null;
  return { about, update, missing: [missing, staff].filter(Boolean).join(' or ') || null };
}
