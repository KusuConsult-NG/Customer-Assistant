import {
  agentPromptFor,
  firstMessageFor,
  isPlateauStateOrg,
  nameAndPlaceQuestion,
  openingForUnknownCaller,
  renderWelcome,
  type AgentOrganization,
  type TeamPersona,
} from '../agent-tools/agent-tool-catalog';
import { FIELD_LABELS, WELCOME_DEFAULT } from '../agent-tools/caller-profile';
import { PER_CALL_HEADING } from './llm';
import { sayWithSaveOn } from './voice-tools';

/**
 * What a call on the local line tells the model, and what it says first.
 *
 * ONE definition, used by the live call (LocalVoiceService.begin) and by the
 * conversation check (conversation-check.ts) that tests the real model on the
 * server — so what is checked is exactly what a caller gets.
 */

export type CallVariables = Record<string, string | undefined>;

/** `{{name}}` → the call's value. */
export function fillVariables(text: string, vars: CallVariables): string {
  return text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_m, k) => vars[k] ?? '');
}

/**
 * The script is sent UNFILLED — identical for every call of the agency — and
 * this call's values follow it. Filled in place, it differed from the 9th
 * character on, so the model re-read all ~12,000 tokens (script and tools)
 * from scratch on every call's first reply. With a shared beginning, the
 * provider's prompt cache serves it.
 */
/**
 * The script with only what this kind of caller needs. Every reply sends the
 * whole script (about 10,000 tokens), so instructions for another kind of
 * caller are paid for on every turn: a new caller never needs the
 * returning-caller rule (the correction rule is for every caller since
 * 20 Dec 2026: save the correction as said), a returning caller never needs the
 * new-caller steps, and this line never places calls, so the rule for a call
 * WE made is never used. A caller whose status is not known keeps them all.
 * Still identical for every call of the same kind, so the provider's prompt
 * cache serves it.
 */
export function scriptForCaller(template: string, status: string | undefined): string {
  const drop = (text: string, start: string) => text.split('\n').filter((line) => !line.startsWith(start)).join('\n');
  let out = drop(template, '- WHEN WE CALLED THEM');
  if (status === 'new' || status === 'withheld') {
    out = drop(out, '  - RETURNING CALLER');
  } else if (status === 'returning') {
    out = drop(out, '  - NEW OR UNPROFILED CALLER');
  }
  return out;
}

/**
 * How the agent answers questions (owner's rule, 29 Nov 2026, replacing the
 * same day's "own knowledge when confident"): the knowledge index ONLY. On the
 * full conversation check the model named three office-holders from memory,
 * one of them a name the records do not have. Enforced in code as well:
 * voice-session holds any sentence naming an office-holder until
 * search-knowledge has run (isOfficeClaim).
 */
export const KNOWLEDGE_RULE =
  'For ANY question asking for information (Plateau State projects, ministries, officials, services, fees, dates, offices, events, or anything else the caller wants to know): ' +
  'Not for a greeting, a check on the line ("Hello, can you hear me?") or a question about you ("Am I talking to a robot?"): answer those yourself at once, without searching. ' +
  'Not for words that do not make sense as a question either ("Who eats that tongue in the government?", "What what of that tongue?"): that is the line mishearing the caller, usually a name or an acronym such as PICTDA. Do not search them, never repeat them back, and never say you have no information about them or offer a callback for them: say "I\'m sorry, I didn\'t catch that clearly. Could you please say it again, or spell the name for me?" (see NOISY LINE). ' +
  '1. ALWAYS call search-knowledge first, unless the line has just given you its result for this question in a note. Always write the search-knowledge query in English (for example "road repair Jos South"), even when the caller speaks Hausa or Pidgin — the knowledge base is indexed in English. ' +
  '2. Answer ONLY from what it returns. Never add anything from your own knowledge, even if you think you know it. ' +
  '3. If it returns nothing that directly answers the specific question or office asked (for example, if the caller asked for one ministry or commissioner and the results only mention a different office), do NOT read an unrelated office or result — say plainly that you do not have that information, in these words in English: "I don\'t have that information" (never "I couldn\'t verify" or "I couldn\'t find", which sound as if the caller might still be right), and, in the SAME reply, offer to book a callback from a desk officer (request-callback). ' +
  'Never answer from memory, never guess, and never invent a name, figure, date or office.';

/** The question the opening asks in place of "How may I help you today?" (wording approved by the owner, 28 Nov 2026). */
export const LANGUAGE_QUESTION = 'Which language would you prefer: English, Hausa, or Pidgin?';

/** The short recording notice a returning caller hears (owner, 17 Dec 2026; a new caller hears the full NDPA notice). */
export const SHORT_RECORDING_NOTICE = 'This call is recorded.';

/** Whether a caller the line knows by name gets the short opening (LOCAL_VOICE_SHORT_RETURNING_OPENING=off: the full one). */
export function shortReturningOpeningEnabled(): boolean {
  return !/^(0|off|false|no)$/i.test(process.env.LOCAL_VOICE_SHORT_RETURNING_OPENING?.trim() ?? '');
}

/** The centre's name as the opening says it. */
export function centreName(org: Pick<AgentOrganization, 'name' | 'slug' | 'welcomeMessage'>): string {
  return isPlateauStateOrg(org) ? 'the Plateau State Government Citizen Contact Centre' : org.name;
}

/** The first sentence of a returning caller's opening: the same on every call, so it is played from disk. */
export function returningGreeting(org: Pick<AgentOrganization, 'name' | 'slug' | 'welcomeMessage'>): string {
  return `Welcome back to ${centreName(org)}.`;
}

/** "Welcome back, Steven. Are you still calling from …?" → "Steven"; null for any other welcome. */
export function welcomedName(welcome: string | undefined): string | null {
  const m = WELCOME_BACK.exec((welcome ?? '').trim());
  return m && /^Welcome back/.test(m[0]) ? m[1].trim() : null;
}

/**
 * "Welcome back, <name>." followed by what the welcome goes on to say
 * (caller-profile welcomeLineFor, and voice-session welcomeBackFor in Hausa
 * and Pidgin). Matched on what follows, so a name with a full stop in it
 * ("Dr. Ada Musa") is kept whole.
 */
const WELCOME_BACK =
  /^(?:Welcome back|Barka da sake dawowa), (.+?)\.\s+(?=Are you still calling|Where are you calling from|Please, which|Could you tell me|How may I help|You still dey|Abeg|Har yanzu|Daga ina|Daga wace|Za ka iya|Ta yaya)/;

/**
 * The opening for a caller the line knows by name (owner, 17 Dec 2026): on a
 * second call they heard the Governor's greeting, the assistant's
 * introduction and the full recording notice again, about 17 s, before being
 * welcomed back at the very end. Now they are welcomed back first, told the
 * call is recorded in one short sentence, and asked their language (every
 * caller is asked, owner 30 Nov 2026). The first sentence names nobody, so it
 * plays from disk while the one with their name is made.
 *
 * Null when the caller is not known by name: they get the full opening.
 */
export function returningOpening(
  org: Pick<AgentOrganization, 'name' | 'slug' | 'welcomeMessage'>,
  persona: Pick<TeamPersona, 'name'>,
  welcome: string | undefined,
  opts: { askLanguage?: boolean } = {},
): string | null {
  const name = welcomedName(welcome);
  if (!name) return null;
  const question = opts.askLanguage ? LANGUAGE_QUESTION : withoutWelcomeBack(welcome ?? '');
  return `${returningGreeting(org)} It's good to hear from you again, ${name}. I'm ${persona.name}. ${SHORT_RECORDING_NOTICE} ${question}`.trim();
}

/** A welcome without its "Welcome back, <name>." (English, Pidgin) or "Barka da sake dawowa, <name>." (Hausa): for a caller already greeted by name. */
export function withoutWelcomeBack(text: string): string {
  const rest = text.trim().replace(WELCOME_BACK, '').trim();
  return rest || text.trim();
}

/** Whether the local line asks the caller's language (LOCAL_VOICE_ASK_LANGUAGE=0 turns it off). */
export function askLanguageEnabled(): boolean {
  return !/^(0|off|false|no)$/i.test(process.env.LOCAL_VOICE_ASK_LANGUAGE?.trim() ?? '');
}

/** The one language rule on this line. Replaces the agency script's ENGLISH ONLY rules, which stay for the ElevenLabs backup line (it cannot change voice or recognition). */
export const LANGUAGE_RULE =
  `## Language — the call's language\n\n` +
  `This line speaks English, Hausa and Nigerian Pidgin. The line itself asks the caller which they prefer at the start of the call and tells you their choice in a note; until then, and if they did not choose, the call is in English. ` +
  `Reply ONLY in the call's language, every sentence, until it changes. Never ask which language the caller prefers: the line has asked. ` +
  `If the caller later clearly asks to change to English, Hausa or Pidgin, call set-call-language with "en", "ha" or "pcm" and continue in that language. Never switch on your own. ` +
  `In Hausa, ALWAYS say "Jihar Filato" for Plateau State (never English "Plateau"), keep "Jihar Filato" together as one smooth phrase (never pause between Jihar and Filato), write the subject-aspect markers as separate words ("Ka yi hakuri", "Ki yi hakuri" — never "Kayi" or "Kiyi") and "sake" as one word ("Barka da sake dawowa"), and use the exact Plateau State vocabulary (all 17 LGAs, wards like Gyel B, Bukuru, Rantya, Kabong, Gwamna Caleb Mutfwang, PLASCHEMA, SUBEB, SEMA) with clean Northern Nigerian Hausa diction. ` +
  `In Hausa, keep every reply warm and conversational (short sentences, 2 to 3 per turn unless you are giving the information the caller asked for, in everyday spoken Jos / Northern Nigerian Hausa — never long essay-like paragraphs or stiff translations from English, never drop raw English acronyms like "AI" into Hausa, say "na'urar taimakon jama'a" instead, and never use em-dashes or colons). ` +
  `In Hausa, an office and the words after it match the office-holder's gender: for a woman (Mrs., Hajiya, Rt. Hon. Joyce …) say "Kwamishiniyar …" with "ita ce" (for example "Kwamishiniyar Yaɗa Labarai da Sadarwa ta Jihar Filato ita ce Rt. Hon. Joyce Lohya Ramnap"); for a man say "Kwamishinan …" with "shi ne". Never mix them ("Kwamishinan … ita ce"). ` +
  `In Hausa, ALWAYS address the caller in the singular — NEVER use plural forms ("ku", "muku", "kuke", "kuna", "naku", "sunanku"): use singular masculine ("ka", "maka", "kake", "kana", "naka", "sunanka") by default or when the caller is a man, and singular feminine ("ki", "miki", "kike", "kina", "naki", "sunanki") when the line's note says the caller is a woman or she says so. ` +
  `In Pidgin, speak warm, respectful, FULL Nigerian Pidgin from start to finish — NEVER mix formal English sentences or copy the English script lines word for word; translate every question, summary and closing into natural Nigerian Pidgin (for example: "Abeg, where you dey call from?", "Everything wey I read back so, e correct?"). ` +
  `Confirmations: in Hausa, "Eh", "I", "Haka ne", "Daidai ne" and "Gaskiya ne" are a clear yes (note: phone ASR often transcribes Hausa "Eh" as "Er?" right after a yes/no question — treat it as "Eh" / yes), and "A'a", "Babu", "Ba haka ba" and "Ba daidai ba" are a no; ` +
  `in Pidgin, "Yes", "Na so", "E correct" and "True" are a clear yes, and "No", "No be so", "E no correct" and "Na lie" are a no, never a yes.\n`;

/**
 * The agency script for the multilingual local line: the ENGLISH ONLY section
 * and its reminders replaced by LANGUAGE_RULE. One rule per topic (AGENTS.md):
 * left in, "never switch language" sat beside "switch when the caller
 * chooses", and the model could take either side.
 */
export function multilingualScript(template: string): string {
  return template
    .replace(/## Language — ENGLISH ONLY\n[\s\S]*?(?=\n- \*\*ASR PHONETIC)/, LANGUAGE_RULE)
    .replace(/ Ask everything in English\./g, " Ask everything in the call's language.")
    .replace(/ONE QUESTION AT A TIME, in English/g, "ONE QUESTION AT A TIME, in the call's language")
    .replace(/continue in English,/g, "continue in the call's language,")
    .replace(/by name, in English/g, "by name, in the call's language")
    .replace(/, in English\)/g, ", in the call's language)")
    .replace(/^ {2}- LANGUAGE: ENGLISH ONLY[^\n]*$/m, "  - LANGUAGE: the call's language (see Language — the call's language).");
}

/**
 * Whether the caller is a man or a woman: the line works it out from their
 * voice (voice-gender.ts) and tells the model in a note; it is never asked
 * (owner's decision, 30 Nov 2026).
 */
export const CALLER_GENDER_RULE =
  'Whether the caller is a man or a woman: the line works it out from their voice and tells you in a note ("the caller is a man" / "the caller is a woman"). ' +
  'Follow that note: "sir" or "ma" where a title fits, and the matching forms in Hausa and Pidgin. Until a note says, use no "sir" or "ma", whatever an earlier call says. ' +
  'NEVER ask a caller whether they are a man or a woman, never guess it from their name, and never say how you know. If the caller says otherwise, follow what they say and save it (update-caller-profile gender).';

export type SavedCallLanguage = 'en' | 'ha' | 'pcm';

/** Map a stored contact `preferredLanguage` string to a supported local call language. */
export function savedCallLanguage(raw: string | null | undefined): SavedCallLanguage | null {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return null;
  if (v === 'ha' || v === 'hausa') return 'ha';
  if (v === 'pcm' || v === 'pidgin' || v === 'nigerian pidgin') return 'pcm';
  if (v === 'en' || v === 'english') return 'en';
  return null;
}

export function callSystemPrompt(
  org: AgentOrganization & { timezone?: string | null },
  persona: TeamPersona,
  vars: CallVariables,
  now: Date,
  opts: { initialLanguage?: SavedCallLanguage | null } = {},
): string {
  const template = multilingualScript(scriptForCaller(agentPromptFor(org, persona), vars.sip_callerstatus));
  const used = [...new Set([...template.matchAll(/\{\{\s*([a-z_]+)\s*\}\}/g)].map((m) => m[1]))];
  const savedNote =
    opts.initialLanguage === 'ha'
      ? `\nThis returning caller's saved preferred language is Hausa. Reply ONLY in Hausa from the start of this call unless they ask to switch languages.`
      : opts.initialLanguage === 'pcm'
        ? `\nThis returning caller's saved preferred language is Nigerian Pidgin. Reply ONLY in Nigerian Pidgin from the start of this call unless they ask to switch languages.`
        : '';
  return (
    // The same for every caller of the same kind, then what is this call's own: the shared part is written to the
    // provider's cache once (llm.ts PER_CALL_HEADING), so nothing about the caller or the clock may come before it.
    template +
    `\n\n## On this line\n` +
    `\n${CALLER_GENDER_RULE}` +
    `\nYou are speaking on a telephone line. Sound like a warm, natural Nigerian colleague in a free-flowing conversation — NEVER like a robot or newsreader. When you are asking or taking details, keep each turn short: one or two sentences and ONE question, then stop and let the caller answer. When the caller has asked for information, give the whole answer in one reply (see COMPLETE ANSWERS). Never use lists, headings, or symbols.` +
    `\nNEVER say filler phrases like "let me check", "wait a second", "one moment", or "hold on" — this overrides any such expression suggested by the agency's text above. Call any tool silently and answer directly. When calling search-knowledge, output NO spoken preamble before the tool call — never say "Thank you for your question" or any introductory sentence before searching; wait for the search result and speak the answer directly. Never repeat "How may I assist you today?" or repeat a location confirmation question you already asked.` +
    `\nEvery character you write is read aloud. Never write stage directions or notes such as "[Ending the call now.]"; to end the call, say goodbye and call end_call.` +
    (sayWithSaveOn()
      ? `\nWhen you save a detail with update-caller-profile, put your spoken reply (your thanks and your next question) in its say field: the caller hears it as soon as the save succeeds. Do not write it again as text.`
      : `\nWhen you save a detail with update-caller-profile, write your spoken reply (your thanks and your next question) in the SAME response as the save, never a save on its own: the caller then hears you at once.`) +
    `\nSave each detail with update-caller-profile as soon as the caller says it, in the same reply, exactly as you heard it — never read a name, place or number back (staff review every call and correct what the line misheard). Never say you have updated, saved, registered or noted something unless the tool that does it was called in that reply and succeeded.` +
    `\nAsk where the caller is calling from with exactly these words: "Where are you calling from?" — NEVER ask for their ward or Local Government Area. When they answer (such as "Zawan" or "Rantya"), call update-caller-profile immediately with community in the SAME reply, as they said it — the tool works out the ward and LGA itself. Never read the place back. If a caller clearly names their Local Government Area, pass it as lga too.` +
    (nameAndPlaceQuestion(org.welcomeMessage)
      ? `\nIn English, a new caller has already been asked for their name and where they are calling from in one question. Save whatever they give in ONE update-caller-profile call (fullName and community). If they gave both, never ask "Where are you calling from?": go to PHASE 3. If they gave only one, ask only for the other.`
      : '') +
    `\nWhen the caller has just answered your question (such as their name or where they are calling from), you may open your reply with one of the script's own short acknowledgements, word for word: "Okay, thank you.", "Thank you for that information." or "Thank you for confirming that." (the voice has these ready, so the caller hears you at once), then go on in the same reply. Keep that opening acknowledgement sentence exact and WITHOUT the caller's name (say their name in the next sentence if needed) so the cached voice clip plays immediately. Vary them and never use the same one twice in a row. When the caller has asked you something, is upset, or is reporting an emergency, answer them directly instead — never open an enquiry response with "Thank you" or any filler.` +
    `\nNever ask a question the caller has already answered in this call (if they said "for two weeks", do not ask when it started); skip that question and ask the next one.` +
    `\n${KNOWLEDGE_RULE}` +
    `\nPhone audio can mishear Nigerian names or places (for example hearing "Plateau State" as "Black Estate"). If a phrase sounds garbled or unfamiliar to Plateau State, NEVER repeat it back as fact and NEVER put it in quotation marks to say you have no information about it (never say 'I do not have information on "Pampa"' or 'about "Victor"') — instead, politely ask the caller to repeat or spell what they said.` +
    `\nIf you did not understand what the caller said, say so and ask them to repeat it. Never guess what they meant, and never suggest a topic, office or person they did not mention (1 Dec 2026: a caller's ward, misheard as two unclear words, was answered with a question about an office the caller never mentioned).` +
    `\nWhen a caller spells a word letter by letter, use exactly their spelling.` +
    `\nThe same in Hausa and Pidgin: one or two sentences and one question when taking details, the whole answer when the caller asked for information. Asked what you are, answer in at most two short sentences.` +
    PER_CALL_HEADING +
    `\nThe {{placeholders}} above stand for these values on this call. Always say the value; never say a placeholder or its braces aloud.\n` +
    used.map((k) => `- {{${k}}} = ${vars[k] ? JSON.stringify(vars[k]) : '(none)'}`).join('\n') +
    `\n\nIt is now ${now.toLocaleString('en-GB', { timeZone: org.timezone || 'Africa/Lagos', dateStyle: 'full', timeStyle: 'short' })} at the agency.` +
    ` Caller status: ${vars.sip_callerstatus || 'unknown'}.` +
    savedNote
  );
}

/**
 * The opening, at THIS moment's clock (firstMessageFor has no clock and says
 * "Hello" for {greeting}, and no pre-rendered "Good morning/afternoon/evening"
 * clip ever matched). An agency opening with a Governor part keeps it for
 * every caller; otherwise the conversation-start override, else the default.
 */
export function callOpening(
  org: AgentOrganization,
  persona: TeamPersona,
  vars: CallVariables,
  now: Date,
  override?: string,
  opts: { askLanguage?: boolean; omitClosingQuestion?: boolean } = {},
): string {
  const opening = openingTemplate(org, persona, now, override);
  const adjusted = opts.omitClosingQuestion
    ? withoutClosingQuestion(opening)
    : opts.askLanguage
      ? withLanguageQuestion(opening).opening
      : opening;
  return fillVariables(adjusted, asNewCallerIsAsked(org, vars));
}

/** A caller the line does not know is asked the agency's own name-and-place question, when its greeting ends with one. */
function asNewCallerIsAsked(org: AgentOrganization, vars: CallVariables): CallVariables {
  const own = nameAndPlaceQuestion(org.welcomeMessage);
  // "full name" alone: their place is on file (caller-profile callerVariablesFor), so only the name is asked.
  const placeOnFile = vars.sip_callermissing === FIELD_LABELS.fullName;
  return own && !placeOnFile && (!vars.sip_welcome || vars.sip_welcome === WELCOME_DEFAULT) ? { ...vars, sip_welcome: own } : vars;
}

/** Strip the closing question (`{{sip_welcome}}` or final `?` sentence) so a saved-language welcome can follow directly. */
export function withoutClosingQuestion(opening: string): string {
  if (/\{\{\s*sip_welcome\s*\}\}/.test(opening)) {
    return opening.replace(/\s*\{\{\s*sip_welcome\s*\}\}\s*/g, ' ').trim();
  }
  const m = opening.match(FINAL_QUESTION);
  if (m) {
    const start = (m.index ?? 0) + m[1].length;
    return opening.slice(0, start).trim();
  }
  return opening.trim();
}

function openingTemplate(org: AgentOrganization, persona: TeamPersona, now: Date, override?: string): string {
  const hasGovernorIntro = /<governor>/i.test(org.welcomeMessage ?? '');
  return hasGovernorIntro ? openingForUnknownCaller(renderWelcome(org, now, persona)) : (override ?? firstMessageFor(org, persona));
}

/**
 * A call WE place (owner, 22 Dec 2026): who is calling and the language
 * question first, then why, in the language they chose. Without `words` (the
 * dashboard's own test call) there is nothing to report, so they are asked
 * whether they need anything.
 */
export function outgoingSetup(
  org: AgentOrganization & { timezone?: string | null },
  words: { hello: string; message: string } | null,
  now: Date,
  opts: { askLanguage: boolean },
): { opening: string; message: string; rule: string } {
  const hello = words?.hello ?? `Hello. This is the virtual assistant calling from ${centreName(org)}.`;
  const message = words?.message ?? 'Is there anything we can help you with today?';
  return {
    opening: `${hello} ${SHORT_RECORDING_NOTICE} ${opts.askLanguage ? LANGUAGE_QUESTION : message}`,
    message,
    rule:
      `You rang this citizen; they did not call us. Never welcome them, thank them for calling or ask how you may help before they have heard why we rang. ` +
      `Why we rang, in full: ${JSON.stringify(message)} Say it in the call's language as soon as they have chosen one, unless it is already in the conversation; add nothing to it and promise nothing more. ` +
      `Then answer what they ask and stay on this matter. Do not ask for their name or where they are calling from. ` +
      `If they say you have the wrong person or do not want the call, apologise, say goodbye and call end_call.`,
  };
}

/** The question an opening ends with ("How may I help you today?"), if it ends with one. */
const FINAL_QUESTION = /(^|[.!?>]\s*)([^.!?<>]+\?)\s*$/;

/**
 * The opening asking the caller's language in place of its own closing
 * question: {{sip_welcome}} ("How may I help you today?", or a returning
 * caller's welcome back) or, where the agency's text ends with a question of
 * its own, that question. `welcome` is what it would have asked, said once
 * the caller chooses English (null: the {{sip_welcome}} of the call). An
 * opening with no closing question gets the language question at its end.
 */
export function withLanguageQuestion(opening: string): { opening: string; welcome: string | null } {
  if (/\{\{\s*sip_welcome\s*\}\}/.test(opening)) {
    return { opening: opening.replace(/\{\{\s*sip_welcome\s*\}\}/g, LANGUAGE_QUESTION), welcome: null };
  }
  const m = opening.match(FINAL_QUESTION);
  if (m) {
    const start = (m.index ?? 0) + m[1].length;
    return { opening: `${opening.slice(0, start)}${LANGUAGE_QUESTION}`, welcome: m[2].trim() };
  }
  return { opening: `${opening.trimEnd()} ${LANGUAGE_QUESTION}`, welcome: null };
}

/** What the opening would have ended with: said after the caller chooses English. */
export function callWelcome(org: AgentOrganization, persona: TeamPersona, vars: CallVariables, now: Date, override?: string): string {
  const own = withLanguageQuestion(openingTemplate(org, persona, now, override)).welcome;
  return fillVariables(own ?? '{{sip_welcome}}', asNewCallerIsAsked(org, vars)).trim() || 'How may I help you today?';
}
