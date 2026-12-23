/**
 * How much of an answer the caller is given (owner, 23 Dec 2026, replacing
 * "three at a time, then ask whether to continue"): all of it, at once. One
 * place, because the old rule was written in seven and one of them disagreed.
 */

/** Up to this many are each given with their details. */
const WITH_DETAILS = 5;
/** Up to this many are all named in one reply; beyond it the reply sums up, names the main ones and narrows. */
const ALL_AT_ONCE = 15;
/** How many the search describes in full, and how many a reply about a very long list names. */
export const MAIN_ONES = 10;

/** The whole rule, for the agent's instructions. */
export const FULL_ANSWER_RULE =
  `when a question has several answers (events, projects, offices, services, steps, officers), pull them all together and give them in ONE reply. Never give one or a few and then offer the others, more details, or to go on: the caller asked, so tell them. ` +
  `Up to ${WITH_DETAILS} items: every one, with the date, place, organiser, status, office or number that answers the question. ` +
  `${WITH_DETAILS + 1} to ${ALL_AT_ONCE} items: say how many, then name every one in a few words with the one fact that matters most (an event's date and venue, a project's place and status). ` +
  `More than ${ALL_AT_ONCE}: say the total and how it breaks down (by status, kind or place), name the ${MAIN_ONES} that matter most, then ask ONE question that narrows it to what the caller needs, such as which area, which kind or which year. If they then ask for all of them, give all the remaining ones. ` +
  `If an event's date or venue is not fixed yet, say so. Keep each item to one short spoken sentence and add nothing that does not answer the question; the caller can interrupt at any time. ` +
  `A question with one answer gets one or two sentences.`;

/** The reminder that travels with each search result. */
export const FULL_ANSWER_NOTE =
  'Follow COMPLETE ANSWERS: give every item here that answers the question in this one reply, or, when there are too many to say, the total, how it breaks down and the main ones with one narrowing question. Never offer the others or more details in place of giving them.';
