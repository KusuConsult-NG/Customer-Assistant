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
const MAX_RECORD_CHARS = 6_000;
const MAX_UPDATE_CHARS = 900;

function readJson(text: string): any {
  try {
    return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  } catch {
    return null;
  }
}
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
        'Reply with JSON only: {"about": string, "personal": boolean, "questions": string[]}\n' +
        '- about: what it is about, in under 15 words, as it would be said to the citizen after "about your request concerning". Keep the names of places and offices; leave out personal names, phone numbers and words like "caller".\n' +
        '- personal: true when only staff can answer it: the state of their own complaint, application, payment or case, or a request for a person or an action.\n' +
        `- questions: each piece of public information they asked for, as one full question naming Plateau State. At most ${MAX_QUESTIONS}. Empty when personal.`,
    ),
  );
  if (!plan) return null;
  const about = phrase(plan.about, 140);
  const none: CallbackAnswer = { about, update: null, missing: null };
  const questions = (Array.isArray(plan.questions) ? plan.questions : []).map((q: unknown) => phrase(q, 300)).filter(Boolean).slice(0, MAX_QUESTIONS) as string[];
  if (plan.personal || !questions.length) return none;

  const found = await Promise.all(questions.map(async (q) => ({ q, record: (await input.search(q))?.slice(0, MAX_RECORD_CHARS) ?? null })));
  if (!found.some((f) => f.record)) return none;

  const reply = readJson(
    await input.ask(
      'A citizen is about to be rung back with what they asked for. Use ONLY the records below, never your own knowledge.\n\n' +
        found.map((f, i) => `Question ${i + 1}: ${f.q}\nRecords: ${f.record ?? 'nothing found'}`).join('\n\n') +
        (told.length ? `\n\nThey have already been told this, so it is not an answer and is not said again:\n${told.join('\n')}` : '') +
        '\n\nReply with JSON only: {"update": string | null, "missing": string | null}\n' +
        '- update: what the records say that directly answers the questions, in one to five short sentences to be read out on the phone. Copy every number and name exactly. ' +
        'Records about something else, or that say a figure is not published or not held, do not answer. null when nothing answers.\n' +
        '- missing: the part they asked for that the records do not give, as a short phrase that fits "we do not have ... yet" (for example "the 2026 PAYE collections"). null when all of it is answered.',
    ),
  );
  const update = phrase(reply?.update, MAX_UPDATE_CHARS + 1);
  if (!update || update.length > MAX_UPDATE_CHARS) return none;
  const held = new Set(numbers(found.map((f) => f.record ?? '').join('\n')));
  if (!numbers(update).every((n) => held.has(n))) return none;
  return { about, update, missing: phrase(reply.missing, 160)?.replace(/[.!?]+$/, '') ?? null };
}
