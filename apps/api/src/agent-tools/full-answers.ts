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

/** With no place named, this many projects are said before asking which local government. */
export const PROJECTS_FIRST = 3;

/**
 * Projects are the exception (owner, 23 Dec 2026): newest first, the first three, then the question that narrows them.
 * Once a local government is named, its projects follow the rule for every other list.
 */
const PROJECTS_RULE =
  `PROJECTS are the one exception: always newest first (2026, then 2025, 2024, 2023). When the caller has not named a local government area, say how many there are and how many are completed or ongoing, give the ${PROJECTS_FIRST} newest with their place, year and status, then ask whether they want the projects in a particular local government area. When they name one, give that area's projects, newest first, as above. If they want more without naming an area, give the next ones. `;

/** The whole rule, for the agent's instructions. */
export const FULL_ANSWER_RULE =
  `when a question has several answers (events, projects, offices, services, steps, officers), pull them all together and give them in ONE reply. Never give one or a few and then offer the others, more details, or to go on: the caller asked, so tell them. ` +
  `Up to ${WITH_DETAILS} items: every one, with the date, place, organiser, status, office or number that answers the question. ` +
  `${WITH_DETAILS + 1} to ${ALL_AT_ONCE} items: say how many, then name every one in a few words with the one fact that matters most (an event's date and venue, a project's place and status). ` +
  `More than ${ALL_AT_ONCE}: say the total and how it breaks down (by status, kind or place), name the ${MAIN_ONES} that matter most, then ask ONE question that narrows it to what the caller needs, such as which area, which kind or which year. If they then ask for all of them, give all the remaining ones. ` +
  PROJECTS_RULE +
  `If an event's date or venue is not fixed yet, say so. Keep each item to one short spoken sentence and add nothing that does not answer the question; the caller can interrupt at any time. ` +
  `A question with one answer gets one or two sentences.`;

/** The reminder that travels with each search result. */
export const FULL_ANSWER_NOTE =
  'Follow COMPLETE ANSWERS: give every item here that answers the question in this one reply, or, when there are too many to say, the total, how it breaks down and the main ones with one narrowing question. Never offer the others or more details in place of giving them. The one exception is projects with no local government area named: the total, the three newest, then ask which area.';
