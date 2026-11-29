import {
  agentPromptFor,
  firstMessageFor,
  openingForUnknownCaller,
  renderWelcome,
  type AgentOrganization,
  type TeamPersona,
} from '../agent-tools/agent-tool-catalog';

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
 * returning-caller and correction rules, a returning caller never needs the
 * new-caller steps, and this line never places calls, so the rule for a call
 * WE made is never used. A caller whose status is not known keeps them all.
 * Still identical for every call of the same kind, so the provider's prompt
 * cache serves it.
 */
export function scriptForCaller(template: string, status: string | undefined): string {
  const drop = (text: string, start: string) => text.split('\n').filter((line) => !line.startsWith(start)).join('\n');
  let out = drop(template, '- WHEN WE CALLED THEM');
  if (status === 'new' || status === 'withheld') {
    out = drop(drop(out, '  - RETURNING CALLER'), '  - CORRECTIONS:');
  } else if (status === 'returning') {
    out = drop(out, '  - NEW OR UNPROFILED CALLER');
  }
  return out;
}

/**
 * How the agent answers questions, as the owner approved on 29 Nov 2026
 * (replacing "never answer from memory"): the knowledge base first; the
 * model's own knowledge only when it is confident, said to be general
 * information; a callback for anything official or acted on; never invented.
 */
export const KNOWLEDGE_RULE =
  'For any question about Plateau State (projects, water, roads, health, education, ministries, officials, services): ' +
  '1. ALWAYS call search-knowledge first, and answer from what it returns when it has the answer. ' +
  '2. If it has nothing, you may answer from your own knowledge, but only when you are confident it is correct and current. Say plainly that it is general information, not from the State\'s records, for example: "From what I know, ... but please confirm this with the ministry." ' +
  '3. If you are not confident, say so and offer a callback from a desk officer (request-callback). Never guess. ' +
  '4. For anything the caller will act on (fees, deadlines, office addresses, appointment dates, eligibility), give what you know if you are confident, and ALWAYS offer the callback so an officer can confirm it. ' +
  'General questions that are not official (directions, what an NIN is, how a process usually works) can be answered from your own knowledge. ' +
  'Never invent a name, figure, date or office to fill a gap.';

/** The question the opening asks in place of "How may I help you today?" (wording approved by the owner, 28 Nov 2026). */
export const LANGUAGE_QUESTION = 'Which language would you prefer: English, Hausa, or Pidgin?';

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
  `In Hausa, ALWAYS say "Jihar Filato" for Plateau State (never English "Plateau"), keep "Jihar Filato" inside the sentence with NO full stop straight after it so the voice flows smoothly without pausing, and use the exact Plateau State vocabulary (all 17 LGAs, wards like Gyel B, Bukuru, Rantya, Kabong, Gwamna Caleb Mutfwang, PLASCHEMA, SUBEB, SEMA) with clean Northern Nigerian Hausa diction. ` +
  `In Hausa, ALWAYS address the caller in the singular — NEVER use plural forms ("ku", "muku", "kuke", "kuna", "naku", "sunanku"): use singular masculine ("ka", "maka", "kake", "kana", "naka", "sunanka") by default or when the caller is male, and switch to singular feminine ("ki", "miki", "kike", "kina", "naki", "sunanki") when their name or words show the caller is female. ` +
  `In Pidgin, speak warm, respectful, FULL Nigerian Pidgin from start to finish — NEVER mix formal English sentences or copy the English script lines word for word; translate every question, read-back, and closing into natural Nigerian Pidgin (for example: "Abeg, which Local Government Area for Plateau State you dey call from?", "Which ward and community you dey?", "Dis number wey you take call us, e good make we use am call you back?", "Everything wey I read back so, e correct?"). ` +
  `Confirmations: in Hausa, "Eh", "I", "Haka ne", "Daidai ne" and "Gaskiya ne" are a clear yes, and "A'a", "Babu", "Ba haka ba" and "Ba daidai ba" are a no; ` +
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
    .replace(/ONE QUESTION AT A TIME, in English, BEFORE/g, "ONE QUESTION AT A TIME, in the call's language, BEFORE")
    .replace(/continue in English,/g, "continue in the call's language,")
    .replace(/by name, in English/g, "by name, in the call's language")
    .replace(/, in English\)/g, ", in the call's language)")
    .replace(/^ {2}- LANGUAGE: ENGLISH ONLY[^\n]*$/m, "  - LANGUAGE: the call's language (see Language — the call's language).");
}

export function callSystemPrompt(org: AgentOrganization & { timezone?: string | null }, persona: TeamPersona, vars: CallVariables, now: Date): string {
  const template = multilingualScript(scriptForCaller(agentPromptFor(org, persona), vars.sip_callerstatus));
  const used = [...new Set([...template.matchAll(/\{\{\s*([a-z_]+)\s*\}\}/g)].map((m) => m[1]))];
  return (
    template +
    `\n\n## This call\n\nThe {{placeholders}} above stand for these values on this call. Always say the value; never say a placeholder or its braces aloud.\n` +
    used.map((k) => `- {{${k}}} = ${vars[k] ? JSON.stringify(vars[k]) : '(none)'}`).join('\n') +
    `\n\nIt is now ${now.toLocaleString('en-GB', { timeZone: org.timezone || 'Africa/Lagos', dateStyle: 'full', timeStyle: 'short' })} at the agency.` +
    ` Caller status: ${vars.sip_callerstatus || 'unknown'}.` +
    `\nYou are speaking on a telephone line. Sound like a warm, natural Nigerian colleague in a free-flowing conversation — NEVER like a robot or newsreader. Keep each turn short: usually one or two sentences and ONE question, then stop and let the caller answer. Longer turns only for the script's read-backs (a name, a location, the PHASE 6 summary), a reference number, and details the caller asked for (three items at a time, then ask whether to continue). Never use lists, headings, or symbols.` +
    `\nNEVER say filler phrases like "let me check", "wait a second", "one moment", or "hold on" — this overrides any such expression suggested by the agency's text above. Call any tool silently and answer directly. Never repeat "How may I assist you today?" or repeat a location confirmation question you already asked.` +
    `\nEvery character you write is read aloud. Never write stage directions or notes such as "[Ending the call now.]"; to end the call, say goodbye and call end_call.` +
    `\nWhen you save a detail with update-caller-profile, write your spoken reply (your thanks and your next question) in the SAME response as the save, never a save on its own: the caller then hears you at once.` +
    `\nSave each detail the caller confirms with update-caller-profile straight away, in the same reply in which they confirm it. Never say you have updated, saved, registered or noted something unless the tool that does it was called in that reply and succeeded.` +
    `\nWhen a caller clearly names their Local Government Area, call update-caller-profile with that lga in the SAME reply in which you ask for their ward and community — do not wait to save it together with them. If you are not sure which LGA they said, read it back first.` +
    `\nWhen the caller has just answered your question, you may open your reply with one of the script's own short acknowledgements, word for word: "Okay, thank you.", "Thank you for that information." or "Thank you for confirming that." (the voice has these ready, so the caller hears you at once), then go on in the same reply. Vary them and never use the same one twice in a row. When the caller has asked you something, is upset, or is reporting an emergency, answer them directly instead.` +
    `\nNever ask a question the caller has already answered in this call (if they said "for two weeks", do not ask when it started); skip that question and ask the next one.` +
    `\nWhenever you read a caller's location back to them, say ALL of it: community, ward and LGA ("So you are in Rantya, Gyel B ward, Jos South. Is that correct?"), using the value on file for any part they did not just give. Never read back only the part that changed.` +
    `\n${KNOWLEDGE_RULE}` +
    `\nPhone audio can mishear Nigerian names or places (for example hearing "Plateau State" as "Black Estate"). If a phrase sounds garbled or unfamiliar to Plateau State, NEVER repeat it back as fact — politely ask the caller to repeat what they said.`
  );
}

/**
 * The opening, at THIS moment's clock (firstMessageFor has no clock and says
 * "Hello" for {greeting}, and no pre-rendered "Good morning/afternoon/evening"
 * clip ever matched). An agency opening with a Governor part keeps it for
 * every caller; otherwise the conversation-start override, else the default.
 */
export function callOpening(org: AgentOrganization, persona: TeamPersona, vars: CallVariables, now: Date, override?: string, opts: { askLanguage?: boolean } = {}): string {
  const opening = openingTemplate(org, persona, now, override);
  return fillVariables(opts.askLanguage ? withLanguageQuestion(opening).opening : opening, vars);
}

function openingTemplate(org: AgentOrganization, persona: TeamPersona, now: Date, override?: string): string {
  const hasGovernorIntro = /<governor>/i.test(org.welcomeMessage ?? '');
  return hasGovernorIntro ? openingForUnknownCaller(renderWelcome(org, now, persona)) : (override ?? firstMessageFor(org, persona));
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
  return fillVariables(own ?? '{{sip_welcome}}', vars).trim() || 'How may I help you today?';
}
