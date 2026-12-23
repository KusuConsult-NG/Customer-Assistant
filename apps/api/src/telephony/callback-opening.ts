/**
 * What the assistant says first when it rings a citizen back.
 *
 * Callbacks were dialled with no context at all: the agent opened with the
 * inbound greeting ("welcome to the Contact Centre… how may I help you?"), as
 * if the citizen had rung us, and never said why it was calling. And they were
 * dialled on a timer, whether or not anything had happened. The agency's rule
 * is the opposite: ring back only when there is something to tell — the matter
 * is resolved, or there is news — and say so at once.
 *
 * So a callback call now opens with who is calling, which request it is about
 * (its reference and the citizen's own words), and the update an officer typed
 * before pressing "Call now". The agent's rules (agentPromptFor) keep it on
 * that matter rather than treating the call as a new enquiry.
 */

import { spokenReference } from '../agent-tools/spoken-replies';
import { ALREADY_TOLD } from './callback-answer';

/** Why a caller the busy line turned away is rung: there is no update to give, only the help they rang for. */
export const QUEUE_CALLBACK_REASON =
  'Called the contact centre while every line was busy and could not be answered in time. Please call back and ask how we can help.';

/** The citizen's words can be long; the opening names the matter, it does not repeat it. */
const MAX_REASON_CHARS = 140;

export interface CallbackOpeningInput {
  /** "Good morning" / "Good afternoon" / "Good evening" at the agency's clock. */
  greeting: string;
  /** The citizen's name, or null when we only hold a placeholder. */
  citizenName: string | null;
  agencyName: string;
  /** The reference they were given: five digits, or CB-… on an older request. */
  reference: string;
  /** Why they asked for a callback, in their words (may be empty if missing on file). */
  reason?: string | null;
  /** The same in words made to be said to them, when the records were looked up (callback-answer.ts). */
  about?: string | null;
  /** The part of what they asked for that the records still do not hold, when `update` gives the rest. */
  missing?: string | null;
  /** What has changed, typed by the officer (omitted when no update is ready yet). */
  update?: string | null;
}

function shorten(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), max - 20)).replace(/[,;:\s]+$/, '')}…`;
}

const sentence = (t: string) => {
  const s = t.trim();
  return /[.!?]$/.test(s) ? s : `${s}.`;
};

/**
 * The same words in the two parts our own voice line says them (owner, 22 Dec 2026: nothing moves on until the
 * language is chosen): who is calling as they answer, and what it is about once they have chosen. The matter is
 * therefore not read out to whoever picked up before they have said a word.
 */
export function callbackWords(input: CallbackOpeningInput): { hello: string; message: string; personal: string[] } {
  const who = input.citizenName ? `${input.greeting}, ${input.citizenName}.` : `${input.greeting}.`;
  const caller = `This is the virtual assistant calling from the ${input.agencyName}`;
  const whole = callbackOpening(input);
  const rest = whole.slice(`${who} ${caller}`.length);
  return {
    hello: `${who} ${caller}.`,
    message: rest.startsWith(', ') ? `I am calling ${rest.slice(2)}` : rest.replace(/^\.\s*/, ''),
    personal: input.citizenName ? [input.citizenName] : [],
  };
}

const ANOTHER_48_HOURS = 'Please allow us another 48 hours, and we will call you again.';

export function callbackOpening(input: CallbackOpeningInput): string {
  const who = input.citizenName ? `${input.greeting}, ${input.citizenName}.` : `${input.greeting}.`;
  const ref = spokenReference(input.reference);
  const reason = (input.reason ?? '').split(`\n${ALREADY_TOLD}`)[0].replace(/\s+/g, ' ').trim();
  const update = (input.update ?? '').trim();

  if (!update && reason === QUEUE_CALLBACK_REASON) {
    return [
      who,
      `This is the virtual assistant calling from the ${input.agencyName}.`,
      'You called us and all our lines were busy. We are sorry that we could not answer you.',
      'How may I help you today?',
    ].join(' ');
  }

  const matter = (input.about ?? '').trim() || reason;
  const about = matter
    ? `about your request, reference ${ref}, concerning ${shorten(matter, MAX_REASON_CHARS).replace(/[.!?]+$/, '')}.`
    : `about your scheduled callback, reference ${ref}.`;
  // Owner, 22 and 23 Dec 2026: with no update yet, apologise that the information is not available and ask for another
  // 48 hours (the dispatcher books that call when this one is answered).
  if (!update) {
    return [
      who,
      `This is the virtual assistant calling from the ${input.agencyName},`,
      about,
      'I am sorry, the information you asked for is not available yet.',
      ANOTHER_48_HOURS,
      'Is there anything you would like to add to your request?',
    ].join(' ');
  }
  return [
    who,
    `This is the virtual assistant calling from the ${input.agencyName},`,
    about,
    `Here is the update: ${sentence(update)}`,
    ...(input.missing ? [`I am sorry, we do not have ${input.missing} yet.`, ANOTHER_48_HOURS] : []),
    'Do you have any questions about this?',
  ].join(' ');
}

/** The shortest update worth ringing somebody for. Anything shorter says nothing. */
export const MIN_UPDATE_CHARS = 10;
