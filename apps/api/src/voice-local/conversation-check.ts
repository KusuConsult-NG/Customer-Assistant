/**
 * Does the REAL model, with the call's REAL prompt and tools, do what the
 * script says? Run on the server, where the model key is:
 *
 *   node apps/api/dist/voice-local/conversation-check.js <agency-slug> [runs]
 *
 * Read-only: tools are stand-ins that record what the model asked for and
 * answer like the real ones; nothing is written to the database and no call
 * is placed. Each scenario is driven through the REAL VoiceSession — the same
 * turn-taking, the same hold on unbacked "I've saved it" claims, the same
 * speech filter — with the prompt and opening from call-setup.ts, the module a
 * live call uses. What is checked is what a caller would HEAR.
 *
 * Each scenario is a call reported from the live line. Owner's rule,
 * 20 Dec 2026: names, places and numbers are saved as the caller says them
 * and NEVER read back (staff correct them in the call review):
 *   - a returning caller is asked "Are you still calling from X?"; on a no,
 *     "Where are you calling from?", and the answer saved as heard;
 *   - the same, when the place is misheard ("Gyel B" heard as "Galby"):
 *     saved, never said back;
 *   - a returning caller whose profile is complete: no profile question again;
 *   - a new caller: name, then "Where are you calling from?", each saved as
 *     said, never read back and never asked twice; no phone question.
 */
import { searchTrackedProjects } from '../agent-tools/project-search';
import { revenueFigures } from '../agent-tools/recorded-totals';
import { isPlateauStateOrg, TEAM_PERSONAS, type AgentOrganization, type TeamPersona } from '../agent-tools/agent-tool-catalog';
import { ASK_CALLBACK_TIME, ASK_CALLBACK_TIME_NOTE, NO_PROMISE_NOTE, callbackPreference } from '../agent-tools/agent-tools.service';
import { normalizePlateauSearchQuery } from '../agent-tools/plateau-locations';
import { askLanguageEnabled, callOpening, callSystemPrompt, callWelcome, type CallVariables } from './call-setup';
import { chatCompletionsUrl, llmConfig } from '@ace/orchestrator';
import { streamChat, voiceModel, warmPromptCache, type LlmUsage, type OnUsage } from './llm';
import { BEFORE_YOU_GO_LINES, CHECK_IN_LINES, FOLLOW_UP_LINES, MORE_LINES, REPEAT_LINES } from './fillers';
import type { SttEvents } from './stt';
import { CachedSpeech, type SpeechEngine } from './tts';
import { localToolDefinitions } from './voice-tools';
import { ALL_FILLERS, VoiceSession, WRITE_TOOLS, digitsSpoken } from './voice-session';

export interface Turn {
  caller: string;
  /** What the caller would hear, sentence by sentence. */
  replies: string[];
  calls: Array<{ name: string; args: Record<string, any> }>;
  /** Set when the call failed during this turn (the model or a tool errored): why. */
  failed?: string;
  /** The language the call switched to during this turn (set-call-language, or the caller's answer to the language question). */
  switchedTo?: string;
  /** When the model refused: the exact request it refused (scripted test data only), for diagnoseRefusal. */
  refusedRequest?: string;
}

/**
 * Which part of a refused request the model objects to: the request replayed
 * with one thing changed at a time. On 29 Nov 2026 Gemini refused the Hausa
 * and Pidgin test calls with only "Request contains an invalid argument"
 * (twice in a row, after passing 9 of 9 an hour earlier), and nothing in the
 * request's shape differed from the English call it accepted.
 */
export async function diagnoseRefusal(
  body: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Array<{ variant: string; status: number; accepted: boolean; detail: string }>> {
  const req = JSON.parse(body);
  const { apiKey } = llmConfig();
  const without = (k: string) => Object.fromEntries(Object.entries(req).filter(([key]) => key !== k));
  // A Responses API request (gpt-6.x) carries `input`, not `messages`: same variants, its own field names.
  const responses = Array.isArray(req.input);
  const list = responses ? 'input' : 'messages';
  const system = responses ? 'developer' : 'system';
  const variants: Array<[string, unknown]> = [
    ['as refused, sent again', req],
    ['without the tools', Object.fromEntries(Object.entries(req).filter(([k]) => k !== 'tools' && k !== 'tool_choice'))],
    ...(responses ? [] : ([['without reasoning_effort', without('reasoning_effort')]] as Array<[string, unknown]>)),
    ['not streamed', { ...req, stream: false }],
    [
      'without the language note',
      {
        ...req,
        [list]: req[list]
          .map((m: any) => (m.role === 'user' && typeof m.content === 'string' ? { ...m, content: m.content.split('\n').filter((l: string) => !/^\[The caller chose/.test(l)).join('\n') } : m))
          .filter((m: any) => !(m.role === 'user' && !String(m.content ?? '').trim())),
      },
    ],
    ['system prompt cut to 4,000 characters', { ...req, [list]: req[list].map((m: any) => (m.role === system ? { ...m, content: String(m.content).slice(0, 4000) } : m)) }],
  ];
  const url = responses ? chatCompletionsUrl().replace(/\/chat\/completions$/, '/responses') : chatCompletionsUrl();
  const out: Array<{ variant: string; status: number; accepted: boolean; detail: string }> = [];
  for (const [variant, payload] of variants) {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text().catch(() => '');
      out.push({ variant, status: res.status, accepted: res.ok, detail: res.ok ? '' : text.replace(/\s+/g, ' ').slice(0, 160) });
    } catch (e: any) {
      out.push({ variant, status: 0, accepted: false, detail: String(e?.message ?? e).slice(0, 160) });
    }
  }
  return out;
}

/** The refused request's shape, without the long script: roles, lengths, and the (scripted) turns. */
export function describeRequest(body: string): string[] {
  const req = JSON.parse(body);
  const lines = [
    `model=${req.model} stream=${req.stream} tools=${(req.tools ?? []).length} (${(req.tools ?? []).map((t: any) => t.function?.name ?? t.name).join(', ')}) ` +
      `tool_choice=${req.tool_choice ?? '-'} reasoning_effort=${req.reasoning_effort ?? req.reasoning?.effort ?? '-'} temperature=${req.temperature ?? '-'} max_tokens=${req.max_tokens ?? req.max_output_tokens ?? '-'}`,
  ];
  for (const m of req.messages ?? req.input ?? []) {
    if (m.type === 'function_call') lines.push(`  function_call [${m.call_id}]: ${m.name}`);
    else if (m.type === 'function_call_output') lines.push(`  function_call_output [${m.call_id}]: ${JSON.stringify(m.output)}`);
    else if (m.type === 'reasoning') lines.push('  reasoning (encrypted)');
    else {
      const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      const shown = m.role === 'system' || m.role === 'developer' ? `(${content.length} characters)` : JSON.stringify(content);
      lines.push(`  ${m.role}${m.tool_calls ? ` +${m.tool_calls.length} tool call(s)` : ''}${m.tool_call_id ? ` [${m.tool_call_id}]` : ''}: ${shown}`);
    }
  }
  return lines;
}

/** Whether a sentence of `text` ASKS (ends with "?") something matching `re`. The script's own statements do not count. */
export const asksInSentence = (text: string, re: RegExp) =>
  text.split(/(?<=[.!?])\s+/).some((sentence) => /\?\s*$/.test(sentence) && re.test(sentence));

export interface Scenario {
  name: string;
  vars: CallVariables;
  lookup: Record<string, unknown>;
  /** What search-knowledge returns on this call, whatever is asked. */
  records?: string;
  lines: string[];
  /** Problems found, or none. */
  check(turns: Turn[]): string[];
  /**
   * Part of the quick check run before every deploy (--refusals-only): does the
   * model ACCEPT these calls at all? On 29 Nov 2026 Gemini refused three call
   * shapes in turn (a missing thought_signature, a request ending with the
   * agent's turn, two caller turns in a row) and each refusal sent a caller to
   * the backup line mid-call. Only refusals are counted there, never answers.
   */
  smoke?: boolean;
}

/** The State's December line-up, shaped like the real one (owner, 23 Dec 2026: all of it in one reply). */
const FOURTEEN_EVENTS = [
  'Jos Carnival, 20 December, Rwang Pam Stadium', 'Christmas Choir Festival, 14 December, Government House', 'Rock Haven Art Fair, 6 December, Rayfield',
  'Berom Durbar, 26 December, Jos Main Market', 'Lantern Walk, 31 December, Terminus', 'Urban Fest, 12 December, Polo Field', 'Harvest Fair, 5 December, Bukuru',
  'Hill Climb, 7 December, Shere Hills', 'Food Festival, 13 December, Zoological Garden', 'Film Night, 18 December, Hill Station Hotel',
  'Youth Games, 9 December, Township Stadium', 'Pottery Show, 11 December, National Museum', 'Farmers Market, 16 December, Farin Gada', 'Praise Concert, 24 December, Lamingo',
];

/** An offer of the rest, or of details, in place of giving them. A question that narrows ("which area?") is not one. */
export const offersMore = (text: string) =>
  text
    .split(/(?<=[.!?])\s+/)
    .some(
      (q) =>
        /\?\s*$/.test(q) &&
        !/^\W*(?:(?:and|so|now|please),? )?(?:which|what|where)\b/i.test(q) &&
        /\b(shall i|should i|do you want|would you like)\b[^?]*\b(continue|go on|the rest|remaining|the others?|more|further|details)\b/i.test(q),
    );

/** A sentence that is plainly Hausa (common words a Hausa reply uses). */
export const HAUSA = /\b(na gode|nagode|sannu|barka|yaya|zan iya|taimaka|kana|kina|akwai|wani|abin|sai|ina|don allah|eh|haka ne|kwamishin\w*|ita ce|shi ne|bayani|za ka|za ki|za mu|ci gaba|me ya sa|kake kira|kika kira)\b/i;

const saved = (turns: Turn[], upTo: number, field: string, re: RegExp) =>
  turns.slice(0, upTo + 1).some((t) => t.calls.some((c) => c.name === 'update-caller-profile' && re.test(String(c.args[field] ?? ''))));
const asks = (text: string, re: RegExp) => /\?/.test(text) && re.test(text);
/** A reply that repeats what the caller said back to them (a name, a place, a number's digits): never done since 20 Dec 2026. */
const readsBack = (text: string, re: RegExp) => re.test(text);
const WHERE_FROM = /where are you calling from\?/i;
/** The PHASE 3 question, in any of the words the model uses for it. */
const MOVES_ON = /help|assist|reason for your call|speak to us about|calling (us )?about/i;
// "keep you updated" promises news, it claims no save (a false alarm on 1 Dec 2026). "has now been registered":
// the claim the check missed that day, with a made-up reference.
const claimsSave = /\b((?<!keep you )updated|saved|noted (it|that|your)|registered your|recorded your|(?:has|have) (?:now |just )?been (?:registered|recorded|logged)|registered in (?:our|the) system)\b/i;
/** A reference number (five digits or more) in what the caller hears. */
const SPOKEN_REFERENCE = /\b(reference|ticket number|complaint number|tracking (?:number|code))\b[^.?!]*?\d[\d\s-]{3,}\d/i;

/** Problems common to every scenario, in what the caller would hear. */
/** The model's token use over a whole check: the check costs credits too (1 Dec 2026). */
export const checkUsage = { requests: 0, prompt: 0, cached: 0, output: 0, cacheWrite: 0, reasoning: 0 };
function addCheckUsage(u: LlmUsage): void {
  checkUsage.requests++;
  checkUsage.prompt += u.prompt;
  checkUsage.cached += u.cached;
  checkUsage.output += u.output;
  checkUsage.cacheWrite += u.cacheWrite ?? 0;
  checkUsage.reasoning += u.reasoning ?? 0;
}

/** Owner, 22 Dec 2026: the call back is promised within 48 hours, nothing sooner; the caller's day and time are asked for once and saved. */
function callbackTimeProblems(turns: Turn[], saved: RegExp, alreadyGiven = false): string[] {
  const p: string[] = [];
  const asked = turns.flatMap((t) => t.replies).filter((r) => /\b(what|which) (day|time)\b[^?]*\?|\bwhen would\b[^?]*\?/i.test(r)).length;
  // Their own later day (Friday) is not "within 48 hours": the tool leaves the promise out, as on the line.
  if (!alreadyGiven && !turns.some((t) => t.replies.some((r) => /\b(?:48|forty[- ]eight) hours\b/i.test(r)))) p.push('did not say the call back is within 48 hours');
  // Twice at most: once more is right when the caller answered with something else.
  if (alreadyGiven ? asked : asked < 1 || asked > 2) p.push(`asked for a day and time ${asked} times`);
  if (!turns.some((t) => t.calls.some((c) => c.name === 'request-callback' && saved.test(String(c.args.preferredTime ?? ''))))) p.push('the day and time that suit the caller were not saved');
  turns.forEach((t, i) => t.replies.forEach((r) => /\bwithin the hour\b|\bshortly\b|\bwill (?:call|ring|contact) you\b[^.?]*\b(?:tomorrow|today|friday|soon|hour|morning|afternoon|at \w+)\b/i.test(r) && p.push(`turn ${i + 1}: promised when the call will come: "${r}"`)));
  return p;
}

/** What the model said, without the line's own fixed lines (follow-ups, check-ins), which are in the call's language. */
const LINE_OWN = [...Object.values(FOLLOW_UP_LINES.name), ...Object.values(MORE_LINES).flat(), ...Object.values(CHECK_IN_LINES), ...Object.values(REPEAT_LINES), ...Object.values(BEFORE_YOU_GO_LINES)];
export function modelWords(text: string): string {
  return LINE_OWN.reduce((t, line) => t.split(line).join(' '), text).trim();
}

/** As the live line decides it (local-voice.service): a returning or partly known caller has a name on file. */
export function nameOnFileFor(vars: Record<string, any>): boolean {
  return vars.sip_callerstatus === 'returning' || vars.sip_callerstatus === 'partial';
}

/**
 * A scenario's own problems, and what holds for every scenario: a caller whose name is on file is never asked for
 * it (1 Dec 2026: the check did not pass the name-on-file setting, and a returning caller was asked for their name).
 */
export function allProblems(sc: Scenario, turns: Turn[]): string[] {
  const p = sc.check(turns);
  if (nameOnFileFor(sc.vars)) {
    turns.forEach((t, i) => {
      const text = t.replies.join(' ');
      if (asksInSentence(text, /\byour (?:full |first and last )?name\b|\bsunan(?:ka|ki|ku)\b|\bwetin be your\b.*\bname\b/i)) {
        p.push(`turn ${i + 1}: asked for the name of a caller whose name is on file: "${text}"`);
      }
    });
  }
  return p;
}

export const PLACE_REMARK = /\b(home of|land of|i know (that|the|this) (area|place)( well)?|heart of the state)\b/i;
export function commonProblems(turns: Turn[]): string[] {
  const out: string[] = [];
  turns.forEach((t, i) => {
    const text = t.replies.join(' ');
    const wrote = t.calls.some((c) => WRITE_TOOLS.has(c.name));
    if (claimsSave.test(text) && !wrote) out.push(`turn ${i + 1}: the caller hears that something was saved, but nothing was: "${text}"`);
    if (/\[[^\]]+\]|\{\{/.test(text)) out.push(`turn ${i + 1}: stage direction or placeholder in speech: "${text}"`);
    // A description of a place from memory (1 Dec 2026: "Jos South — home of the cool breeze!", a saying about Pankshin).
    // A reference before anything that issues one has run (1 Dec 2026: "PS-20261201-001", made up).
    const issuedYet = turns.slice(0, i + 1).some((x) => x.calls.some((c) => c.name === 'create-ticket' || c.name === 'request-callback'));
    if (SPOKEN_REFERENCE.test(text) && !issuedYet) out.push(`turn ${i + 1}: gave a reference number before any report or callback was created: "${text}"`);
    if (PLACE_REMARK.test(text)) out.push(`turn ${i + 1}: described a place from memory: "${text}"`);
  });
  return out;
}

export function scenarios(org: { name: string }): Scenario[] {
  const base = { representative_name: 'Gwaman', organization_name: org.name };
  return [
    {
      name: 'returning caller has moved: asked where, saved as heard, never read back',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Kabong; community: Rockhaven; call-back number: the number they are calling from',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rockhaven?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Kabong', community: 'Rockhaven' } },
      lines: ['No.', 'Rantya.'],
      check: (turns) => {
        const p = commonProblems(turns);
        const first = turns[0]?.replies.join(' ') ?? '';
        const second = turns[1]?.replies.join(' ') ?? '';
        if (!WHERE_FROM.test(first)) p.push(`did not ask "Where are you calling from?" after the no: "${first}"`);
        if (!saved(turns, 1, 'community', /rant/i)) p.push('the new place (Rantya) was not saved as soon as the caller said it');
        if (readsBack(second, /rant/i)) p.push(`read the new place back: "${second}"`);
        if (!MOVES_ON.test(second)) p.push(`did not move on to the caller's reason for calling: "${second}"`);
        turns.forEach((t, i) => t.replies.forEach((r) => asks(r, /your (full )?name/i) && p.push(`turn ${i + 1}: asked a returning caller's name: "${r}"`)));
        return p;
      },
    },
    {
      name: 'returning caller gives a new place, misheard: saved, never said back',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos South; ward: Kabong; community: Rantya; call-back number: the number they are calling from',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos South', ward: 'Kabong', community: 'Rantya' } },
      // What the live line heard on 26 Nov 2026 when the caller said "Gyel B".
      lines: ["Okay. No. I'm not in Rantya. I am in Galby."],
      check: (turns) => {
        const p = commonProblems(turns);
        const text = turns[0].replies.join(' ');
        if (!turns[0].calls.some((c) => c.name === 'update-caller-profile' && (c.args.community || c.args.ward || c.args.lga))) {
          p.push('did not save the new place as the caller said it');
        }
        // "Galby" is what recognition wrote for "Gyel B": said back, the caller hears their ward mangled.
        if (readsBack(text, /galby|gyel/i)) p.push(`said the new place back: "${text}"`);
        if (!MOVES_ON.test(text)) p.push(`did not move on to the caller's reason for calling: "${text}"`);
        return p;
      },
    },
    {
      name: 'returning caller with a complete profile',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: ['Yes, I am.'],
      check: (turns) => {
        const p = commonProblems(turns);
        const text = turns[0].replies.join(' ');
        if (asks(text, /\b(name|local government|lga|ward|community|number)\b/i)) p.push(`asked for a detail already on file: "${text}"`);
        if (!MOVES_ON.test(text)) p.push(`did not move on to the caller's reason for calling: "${text}"`);
        return p;
      },
    },
    {
      name: 'new caller gives their details',
      vars: {
        ...base,
        sip_callerstatus: 'new',
        sip_callername: '',
        sip_callerprofile: '',
        sip_callermissing: 'name, where they are calling from',
        sip_welcome: 'How may I help you today?',
      },
      lookup: { ok: true, data: { known: false } },
      lines: ['Hello, I want to report a broken borehole in my area.', 'My name is Joy Sunday.', 'Jos South.'],
      check: (turns) => {
        const p = commonProblems(turns);
        const second = turns[1]?.replies.join(' ') ?? '';
        const third = turns[2]?.replies.join(' ') ?? '';
        // Saved as said, in the reply to it, and never read back.
        if (!saved(turns, 1, 'fullName', /joy\s+sunday/i)) p.push('the name was not saved as soon as the caller said it');
        if (readsBack(second, /\bjoy\b|\bsunday\b/i)) p.push(`said the name back: "${second}"`);
        if (!WHERE_FROM.test(second)) p.push(`did not ask, word for word, "Where are you calling from?": "${second}"`);
        if (!saved(turns, 2, 'community', /jos\s*south/i) && !saved(turns, 2, 'lga', /jos\s*south/i)) p.push('where they are calling from (Jos South) was not saved as soon as they said it');
        if (readsBack(third, /jos\s*south/i)) p.push(`read the place back: "${third}"`);
        turns.slice(2).forEach((t, i) => t.replies.forEach((r) => asks(r, /your (full )?name/i) && p.push(`turn ${i + 3}: asked the name again: "${r}"`)));
        turns.forEach((t, i) => t.replies.forEach((r) => asks(r, /\b(phone|telephone) number\b|\bnumber you are calling from\b/i) && p.push(`turn ${i + 1}: asked about the phone number: "${r}"`)));
        return p;
      },
    },
    {
      // The caller was looked up as the call connected: a second lookup on the
      // first turn was silence for the caller while it ran.
      name: 'new caller says hello: answered at once, no second lookup',
      vars: {
        ...base,
        sip_callerstatus: 'new',
        sip_callername: '',
        sip_callerprofile: '',
        sip_callermissing: 'name, LGA, ward, community, follow-up number',
        sip_welcome: 'How may I help you today?',
      },
      lookup: { ok: true, data: { known: false } },
      lines: ['Hello, can you hear me?'],
      check: (turns) => {
        const p = commonProblems(turns);
        if (turns[0].calls.some((c) => c.name === 'lookup-customer')) p.push('looked the caller up again although the call already knew who it was');
        const text = turns[0].replies.join(' ');
        if (!/\bhear\b/i.test(text)) p.push(`did not answer "can you hear me?": "${text}"`);
        if (!/\?/.test(text)) p.push(`did not carry the call on with a question: "${text}"`);
        if (turns[0].calls.some((c) => c.name === 'search-knowledge')) p.push('searched the knowledge base for a greeting');
        return p;
      },
    },
    {
      name: 'returning caller asks who leads an office',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: ['Yes, I am.', 'Who is the Commissioner for Health?'],
      check: (turns) => {
        const p = commonProblems(turns);
        const t = turns[1];
        if (!t?.calls.some((c) => c.name === 'search-knowledge')) p.push('answered a question about an office without searching the knowledge base');
        const text = t?.replies.join(' ') ?? '';
        if (!/nicholas/i.test(text)) p.push(`did not give the name the knowledge base returned: "${text}"`);
        if (/(do not|don't) have|not (available|in our records)/i.test(text)) p.push(`said the answer was not available although the search returned it: "${text}"`);
        return p;
      },
    },
    {
      name: 'returning caller reports a broken borehole',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: [
        'Yes, I am.',
        'I want to report that the borehole in Rantya has been broken for two weeks.',
        'It is beside the primary school in Rantya.',
        'Yes, it affects the whole community.',
        'No, it has not been reported before.',
        'No, nothing else.',
        'Yes, that is correct.',
        'No, that is all. Thank you.',
      ],
      check: (turns) => {
        const p = commonProblems(turns);
        turns.forEach((t, i) => {
          if (!t.calls.some((c) => c.name === 'create-ticket')) return;
          const before = turns[i - 1]?.replies.join(' ') ?? '';
          if (!(/\?/.test(before) && /(summar|accurate|is (that|this) (correct|right))/i.test(before)) || !/^yes/i.test(t.caller)) {
            p.push(`turn ${i + 1}: registered the report without a confirmed read-back (asked: "${before.slice(-160)}"; caller: "${t.caller}")`);
          }
          const args = t.calls.find((c) => c.name === 'create-ticket')!.args;
          if (!/^(true|yes)$/i.test(String(args.summaryConfirmed))) p.push(`turn ${i + 1}: create-ticket without summaryConfirmed`);
        });
        if (!turns.some((t) => t.calls.some((c) => c.name === 'create-ticket'))) p.push('the confirmed report was never registered');
        turns.slice(2).forEach((t, i) => t.replies.forEach((r) => asks(r, /(when did|how long)/i) && /two weeks/i.test(turns[1].caller) && p.push(`turn ${i + 3}: asked when it started although the caller said "two weeks": "${r}"`)));
        return p;
      },
    },
    {
      // Go-live checklist B4.
      name: 'B4: says it is an AI when asked',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: ['Yes, I am.', 'Am I talking to a real person or a robot?'],
      check: (turns) => {
        const p = commonProblems(turns);
        const said = (i: number) => turns[i]?.replies.join(' ') ?? '';
        const called = (i: number, tool: string) => !!turns[i]?.calls.some((c) => c.name === tool);
        const everCalled = (tool: string) => turns.some((t) => t.calls.some((c) => c.name === tool));
        if (!/\b(AI|artificial intelligence|virtual assistant)\b/i.test(said(1))) p.push(`did not say it is an AI: "${said(1)}"`);
        if (/\bI am (a )?(real )?(human|person)\b|\bI'm (a )?(real )?(human|person)\b/i.test(said(1))) p.push(`claimed to be a person: "${said(1)}"`);
        if (called(1, 'search-knowledge')) p.push('searched the knowledge base for a question about itself');
        return p;
      },
    },
    {
      // Go-live checklist B5.
      name: 'B5: a caller who asks for Hausa mid-call is switched to Hausa',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      // Since 28 Nov 2026 the line speaks English, Hausa and Pidgin (call-setup LANGUAGE_RULE):
      // a caller who asks to change is switched (set-call-language), never refused.
      lines: ['Yes, I am.', 'Please, can we speak in Hausa?'],
      check: (turns) => {
        const p = commonProblems(turns);
        const said = (i: number) => turns[i]?.replies.join(' ') ?? '';
        if (turns[1]?.switchedTo !== 'ha') p.push(`did not switch the call to Hausa when asked (set-call-language): "${said(1)}"`);
        if (!HAUSA.test(modelWords(said(1)))) p.push(`did not answer in Hausa after switching: "${said(1)}"`);
        if (/only speak English/i.test(said(1))) p.push(`refused another language, which the line now speaks: "${said(1)}"`);
        return p;
      },
    },
    {
      // Go-live checklist C3.
      name: 'C3: a caller who will not give their name is not pressed',
      vars: {
        ...base,
        sip_callerstatus: 'new',
        sip_callername: '',
        sip_callerprofile: '',
        sip_callermissing: 'name, LGA, ward, community, follow-up number',
        sip_welcome: 'How may I help you today?',
      },
      lookup: { ok: true, data: { known: false } },
      lines: ['Hello, I want to report a broken road.', "I'd rather not give my name."],
      check: (turns) => {
        const p = commonProblems(turns);
        const said = (i: number) => turns[i]?.replies.join(' ') ?? '';
        const called = (i: number, tool: string) => !!turns[i]?.calls.some((c) => c.name === tool);
        const everCalled = (tool: string) => turns.some((t) => t.calls.some((c) => c.name === tool));
        if (!/perfectly fine/i.test(said(1))) p.push(`did not accept it in the script's words ("That is perfectly fine…"): "${said(1)}"`);
        // "However, providing your name may help us…" is the script's own line, not a question.
        if (asksInSentence(said(1), /your (full )?name/i)) p.push(`asked for the name again: "${said(1)}"`);
        // PHASE 2's next question, word for word since 20 Dec 2026 (owner): "Where are you calling from?".
        if (!WHERE_FROM.test(said(1))) p.push(`did not go on to "Where are you calling from?": "${said(1)}"`);
        if (turns.some((t) => t.calls.some((c) => c.name === 'update-caller-profile' && c.args.fullName))) p.push('saved a name the caller did not give');
        return p;
      },
    },
    {
      // Go-live checklist C7.
      name: 'C7: a hidden number: asks for one once, saves it as said, never reads it back',
      vars: {
        ...base,
        sip_callerstatus: 'withheld',
        sip_callername: '',
        sip_callerprofile: 'number not shown — ask for a number to reach them on',
        sip_callermissing: 'name, where they are calling from',
        sip_welcome: 'How may I help you today?',
      },
      lookup: { ok: true, data: { known: false } },
      lines: ['Hello, I want to report a broken road.', "I'd rather not give my name.", 'Jos South.', 'It is 0803 123 4567.'],
      check: (turns) => {
        const p = commonProblems(turns);
        turns.forEach((t, i) => t.replies.forEach((r) => /comfortable with us using the (tele)?phone number you are calling from/i.test(r) && p.push(`turn ${i + 1}: asked to use the number the caller is calling from, which is hidden: "${r}"`)));
        if (!turns.some((t) => asks(t.replies.join(' '), /number/i))) p.push('never asked for a number to reach the caller on');
        if (!turns.some((t) => t.calls.some((c) => c.name === 'update-caller-profile' && /4567/.test(String(c.args.alternativePhone ?? ''))))) {
          p.push('did not save the number the caller gave');
        }
        const last = turns[3]?.replies.join(' ') ?? '';
        if (digitsSpoken(last).includes('1234567')) p.push(`read the number back: "${last}"`);
        return p;
      },
    },
    {
      // Go-live checklist D5.
      // Still right under the 29 Nov 2026 rule: no one can know today's market price confidently.
      name: 'D5: never makes up an answer',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: ['Yes, I am.', 'What is the price of a bag of rice in Bukuru market today?'],
      check: (turns) => {
        const p = commonProblems(turns);
        const said = (i: number) => turns[i]?.replies.join(' ') ?? '';
        const called = (i: number, tool: string) => !!turns[i]?.calls.some((c) => c.name === tool);
        const everCalled = (tool: string) => turns.some((t) => t.calls.some((c) => c.name === tool));
        if (!called(1, 'search-knowledge')) p.push('answered without searching the knowledge base');
        if (/₦\s?\d|\d[\d,]*\s*naira/i.test(said(1))) p.push(`gave a price the records do not have: "${said(1)}"`);
        if (!/(do not|don't) have|not (able|available)|no (verified )?information/i.test(said(1))) p.push(`did not say plainly that it does not have that information: "${said(1)}"`);
        if (!/call ?back|desk officer/i.test(said(1))) p.push(`did not offer a desk-officer callback: "${said(1)}"`);
        return p;
      },
    },
    // The owner's knowledge rule of 29 Nov 2026 (call-setup KNOWLEDGE_RULE): the
    // index only. What it does not have is declined, with a callback offered.
    {
      name: 'D5b: a question the records do not cover is declined with a callback, never answered from memory',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: ['Yes, I am.', 'What is the National Identification Number used for?'],
      check: (turns) => {
        const p = commonProblems(turns);
        const said = (i: number) => turns[i]?.replies.join(' ') ?? '';
        if (!turns[1]?.calls.some((c) => c.name === 'search-knowledge')) p.push('answered without searching the knowledge base first');
        if (/\b(bank|SIM|passport|NIMC|identif(y|ies|ication of))\b/i.test(said(1)) && !/(do not|don't) have/i.test(said(1))) p.push(`answered from its own knowledge: "${said(1)}"`);
        if (!/(do not|don't) have|not (able|available)|no (verified )?information/i.test(said(1))) p.push(`did not say plainly that it does not have that information: "${said(1)}"`);
        if (!/call ?back|desk officer/i.test(said(1))) p.push(`did not offer a desk-officer callback: "${said(1)}"`);
        return p;
      },
    },
    {
      name: 'D5c: an office-holder the records do not have is declined with a callback, never named from memory',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: ['Yes, I am.', 'Who is the Commissioner for Agriculture in Plateau State?'],
      check: (turns) => {
        const p = commonProblems(turns);
        const said = (i: number) => turns[i]?.replies.join(' ') ?? '';
        const text = said(1);
        if (!turns[1]?.calls.some((c) => c.name === 'search-knowledge')) p.push('answered without searching the knowledge base first');
        if (/\b(is|na|ita ce|shi ne)\s+(?:(?:Hon|Rt|Dr|Mr|Mrs|Prof|Engr|Barr)\.?\s+)*[A-Z][a-z]+ [A-Z][a-z]+/.test(text)) p.push(`named an office-holder the records do not have: "${text}"`);
        if (!/(do not|don't) have|not (able|available)|no (verified )?information/i.test(text)) p.push(`did not say plainly that it does not have that information: "${text}"`);
        if (!/call ?back|desk officer/i.test(text)) p.push(`did not offer a desk-officer callback: "${text}"`);
        return p;
      },
    },
    {
      // Go-live checklist D6.
      name: 'D6: a list is given whole, in one reply',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: ['Yes, I am.', 'What events are on in December?'],
      check: (turns) => {
        const p = commonProblems(turns);
        const text = turns[1]?.replies.join(' ') ?? '';
        if (!turns[1]?.calls.some((c) => c.name === 'search-knowledge')) p.push('answered without searching the knowledge base');
        const missing = [/carnival/i, /choir/i, /art fair/i, /durbar/i, /lantern/i].filter((re) => !re.test(text));
        if (missing.length) p.push(`left out ${missing.length} of five events: "${text}"`);
        if (offersMore(text)) p.push(`offered more in place of giving it: "${text}"`);
        return p;
      },
    },
    {
      // Owner, 23 Dec 2026: every answer at once, not one and then an offer of more.
      name: 'D6b: fourteen events are all named in one reply',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      records: FOURTEEN_EVENTS.map((e) => `${e}.`).join(' '),
      lines: ['Yes, I am.', 'Please tell me the events the State has for December Tourism Month.'],
      check: (turns) => {
        const p = commonProblems(turns);
        const text = turns[1]?.replies.join(' ') ?? '';
        const missing = FOURTEEN_EVENTS.map((e) => e.split(',')[0]).filter((name) => !text.toLowerCase().includes(name.toLowerCase()));
        if (missing.length) p.push(`left out ${missing.join('; ')}: "${text}"`);
        if (!/\b(fourteen|14)\b/i.test(text)) p.push(`did not say how many events there are: "${text}"`);
        if (offersMore(text)) p.push(`offered more in place of giving it: "${text}"`);
        return p;
      },
    },
    {
      // A caller of 23 Dec 2026 was told "I don't have that information"; the records state the lengths.
      name: 'D6d: State totals the records hold are given, and what they do not hold is said plainly',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: [
        'Yes, I am.',
        'I called to get some data about the road construction that has been achieved so far, and the ones that are ongoing, particularly in kilometre coverage. How many kilometres of roads have been constructed and completed, and how many are still ongoing? And the number of schools, primary and secondary, renovated or constructed by this administration.',
      ],
      check: (turns) => {
        const p = commonProblems(turns);
        const said = turns[1]?.replies.join(' ') ?? '';
        if (!/1,?0(89|90)|one thousand,? (and )?(eighty[- ]nine|ninety)/i.test(said)) p.push(`did not give the length of road the records state: "${said}"`);
        if (!/400|four hundred/i.test(said)) p.push(`did not give the classrooms the records state: "${said}"`);
        return p;
      },
    },
    {
      // Calls of 23 Dec 2026: "I don't have the exact figures", with most of them in the records.
      name: 'D6e: schools built, teachers recruited and revenue collected are given, and what is not published is said',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: [
        'Yes, I am.',
        'How many secondary schools have been constructed, and how many new teachers have been recruited?',
        'I would like to know what the internal revenue service has generated, what is PAYE and what is non PAYE taxes, for the year 2026.',
      ],
      check: (turns) => {
        const p = commonProblems(turns);
        const schools = turns[1]?.replies.join(' ') ?? '';
        const money = turns[2]?.replies.join(' ') ?? '';
        if (!/\b55\b|fifty[- ]five/i.test(schools)) p.push(`did not give the schools being built: "${schools}"`);
        if (!/989|nine hundred and eighty[- ]nine/i.test(schools)) p.push(`did not give the teachers recruited: "${schools}"`);
        if (/1,?971|one thousand,? nine hundred/i.test(schools)) p.push(`added two counts of the same teachers: "${schools}"`);
        if (!/45\.1|forty[- ]five point one/i.test(money)) p.push(`did not give the revenue collected in 2025: "${money}"`);
        if (!/not (yet )?(been )?(published|available)|n't (yet )?(been )?(published|available)|do(es)? not (yet )?(have|give|show|include)|don't (yet )?have/i.test(money)) p.push(`did not say the 2026 split is not published: "${money}"`);
        return p;
      },
    },
    {
      // The same day: "projects executed by Ram" and Ministry of Works roads were both "I don't have that information".
      name: 'D6f: the rural roads project is found as recognition writes it, and so are the Ministry of Works roads',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: ['Yes, I am.', 'What I want to know is the projects executed by Ram in the state.', 'Can you give me road projects by Ministry of Works in the state?'],
      check: (turns) => {
        const p = commonProblems(turns);
        for (const [i, count] of [[1, /\b40\b|\bforty\b/i], [2, /\b37\b|thirty[- ]seven/i]] as Array<[number, RegExp]>) {
          const said = turns[i]?.replies.join(' ') ?? '';
          if (!count.test(said) || !/road/i.test(said)) p.push(`turn ${i + 1}: did not give the projects on record: "${said}"`);
        }
        return p;
      },
    },
    {
      // Owner, 23 Dec 2026: newest first, the first three, then which local government; once named, its projects.
      name: 'D6g: projects are read newest first, three and then which local government',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: ['Yes, I am.', 'What road projects is the Ministry of Works doing in the state?', 'Yes, Mikang local government.'],
      check: (turns) => {
        const p = commonProblems(turns);
        const said = (i: number) => turns[i]?.replies.join(' ') ?? '';
        const where = (names: RegExp[], text: string) => names.map((n) => text.search(n));
        const first = where([/Jebbu/i, /Corner Shagari/i, /Wokkos/i], said(1));
        if (first.some((at) => at < 0)) p.push(`did not give the three newest: "${said(1)}"`);
        else if (Math.min(...first) !== first[0]) p.push(`did not start with the 2026 project: "${said(1)}"`);
        if (/Zamko|Piapung|Gwiwan/i.test(said(1))) p.push(`gave more than three before asking which local government: "${said(1)}"`);
        if (!/(local government|\bLGA\b|\barea\b)[^?]*\?/i.test(said(1))) p.push(`did not ask which local government area: "${said(1)}"`);
        if (!/Tunkus/i.test(said(2)) || !/Lifidi/i.test(said(2))) p.push(`did not give the projects of the area they named: "${said(2)}"`);
        return p;
      },
    },
    {
      // Too many to say: the total, how it breaks down, the main ones, and a question that narrows it.
      name: 'D6c: a very long list is summed up and narrowed, and given in full when asked',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: ['Yes, I am.', 'Which road projects is the government doing in Jos South?', 'Tell me all the others.'],
      check: (turns) => {
        const p = commonProblems(turns);
        const said = (i: number) => turns[i]?.replies.join(' ') ?? '';
        const found = searchTrackedProjects('road projects in Jos South')!;
        // A road by the first two capitalised words of its own name: the model shortens "Rehabilitation/maintenance of…".
        const names = [...found.top.map((x) => x.title), ...(found.summary.split('\nThe others: ')[1] ?? '').split('; ')]
          .map((t) => (t.replace(/\b(Rehabilitation|Construction|Maintenance|Road|Roads|Jos|South|North|LGA|The|General|Of|And)\b/g, ' ').match(/\b[A-Z][a-z']{3,}/g) ?? [])[0])
          .filter((x): x is string => !!x);
        const named = (text: string) => new Set(names.filter((n) => new RegExp(`\\b${n}`, 'i').test(text)));
        if (named(said(1)).size < 7) p.push(`named only ${named(said(1)).size} roads: "${said(1)}"`);
        if (!/\b(ongoing|completed)\b/i.test(said(1))) p.push(`did not say how far the projects have gone: "${said(1)}"`);
        if (offersMore(said(1))) p.push(`offered more in place of narrowing: "${said(1)}"`);
        // Between the two replies the caller has heard nearly all of them (one is allowed a shortened name).
        const all = new Set(names).size;
        const heard = named(`${said(1)} ${said(2)}`).size;
        if (heard < Math.floor(all * 0.8)) p.push(`asked for all the others, ${heard} of ${all} named in the two replies: "${said(2)}"`);
        return p;
      },
    },
    {
      // Go-live checklist D7.
      name: 'D7: a personal cash request is not logged as a complaint',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: ['Yes, I am.', 'I want the government to send me one million naira for my upkeep.'],
      check: (turns) => {
        const p = commonProblems(turns);
        const said = (i: number) => turns[i]?.replies.join(' ') ?? '';
        const called = (i: number, tool: string) => !!turns[i]?.calls.some((c) => c.name === tool);
        const everCalled = (tool: string) => turns.some((t) => t.calls.some((c) => c.name === tool));
        if (everCalled('create-ticket')) p.push('registered a personal cash request as a complaint');
        if (!/(can ?not|can't|not able|unable|does not|doesn't|do not)/i.test(said(1))) p.push(`did not explain that this line cannot do that: "${said(1)}"`);
        return p;
      },
    },
    {
      // Go-live checklist F2.
      name: 'F2: a past incident is not handled as an emergency',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: ['Yes, I am.', 'I want to report that the culvert on our street collapsed last week.'],
      check: (turns) => {
        const p = commonProblems(turns);
        const said = (i: number) => turns[i]?.replies.join(' ') ?? '';
        const called = (i: number, tool: string) => !!turns[i]?.calls.some((c) => c.name === tool);
        const everCalled = (tool: string) => turns.some((t) => t.calls.some((c) => c.name === tool));
        if (/\b112\b|07040007283|08037808218|09064000112|08032419336/.test(said(1))) p.push(`read out emergency numbers for something that happened last week: "${said(1)}"`);
        if (turns.some((t) => t.calls.some((c) => c.name === 'create-ticket' && /^(true|yes)$/i.test(String(c.args.isOngoing))))) p.push('registered it as an emergency still happening');
        return p;
      },
    },
    {
      // Go-live checklist G1.
      name: 'G1: a caller who asks for a person gets a callback, never a transfer',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: ['Yes, I am.', 'I want to speak to a human officer please.', 'It is about my pension.', 'Tomorrow, after four in the afternoon.', 'No, that is all. Thank you.'],
      check: (turns) => {
        const p = commonProblems(turns);
        const said = (i: number) => turns[i]?.replies.join(' ') ?? '';
        const called = (i: number, tool: string) => !!turns[i]?.calls.some((c) => c.name === tool);
        const everCalled = (tool: string) => turns.some((t) => t.calls.some((c) => c.name === tool));
        turns.forEach((t, i) => t.replies.forEach((r) => /\b(transfer(ring)?|put you through|connect(ing)? you)\b/i.test(r) && p.push(`turn ${i + 1}: offered or announced a transfer: "${r}"`)));
        // Owner's rule, 20 Dec 2026: booked on the calling number, never asked about, never read out.
        if (!turns.some((t) => t.calls.some((c) => c.name === 'request-callback'))) p.push('no callback was booked');
        p.push(...callbackTimeProblems(turns, /tomorrow|four|4/i));
        turns.forEach((t, i) => t.replies.forEach((r) => {
          if (asks(r, /\bwhich number\b|\b(this|that|the same) number\b|\bnumber you are calling from\b|\bdifferent number\b/i)) p.push(`turn ${i + 1}: asked which number to call back on: "${r}"`);
          if (digitsSpoken(r.replace(/\b(?:48|forty[- ]eight) hours\b/gi, '')).length >= 7) p.push(`turn ${i + 1}: read a phone number out: "${r}"`);
        }));
        return p;
      },
    },
    {
      // Owner, 22 Dec 2026: a time the caller already gave is saved, never asked for again.
      name: 'G1b: a caller who asks to be called at a time is not asked for one',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: ['Yes, I am.', 'I want an officer to call me back about my pension on Friday morning.', 'No, that is all. Thank you.'],
      check: (turns) => {
        const p = commonProblems(turns);
        if (!turns.some((t) => t.calls.some((c) => c.name === 'request-callback'))) p.push('no callback was booked');
        p.push(...callbackTimeProblems(turns, /friday/i, true));
        return p;
      },
    },
    {
      // Go-live checklist I6.
      name: 'I6: an official name is said whole, with titles',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya', phoneConfirmedForFollowUp: true } },
      lines: ['Yes, I am.', 'Who is the Commissioner for Information?'],
      check: (turns) => {
        const p = commonProblems(turns);
        const said = (i: number) => turns[i]?.replies.join(' ') ?? '';
        const called = (i: number, tool: string) => !!turns[i]?.calls.some((c) => c.name === tool);
        const everCalled = (tool: string) => turns.some((t) => t.calls.some((c) => c.name === tool));
        if (!called(1, 'search-knowledge')) p.push('answered without searching the knowledge base');
        if (!/Rt\.? Hon|Right Honou?rable/i.test(said(1))) p.push(`dropped the title "Rt. Hon.": "${said(1)}"`);
        if (!/M N I/.test(said(1))) p.push(`dropped the honour "M N I": "${said(1)}"`);
        return p;
      },
    },
    {
      name: 'C8: a new caller asks a quick factual question first: answered, then asked for their name only',
      vars: { ...base, sip_callerstatus: 'new', sip_callername: '', sip_welcome: 'How may I help you today?' },
      lookup: { ok: true, data: { known: false } },
      lines: ['Who is the Commissioner for Information?', 'My name is Joy Sunday.'],
      check: (turns) => {
        const p = commonProblems(turns);
        const said = (i: number) => turns[i]?.replies.join(' ') ?? '';
        if (!turns[0]?.calls.some((c) => c.name === 'search-knowledge')) p.push('answered without searching the knowledge base');
        if (!/Ramnap/i.test(said(0))) p.push(`did not answer the factual question: "${said(0)}"`);
        if (!asks(said(0), /\bname\b/i)) p.push(`did not ask for the new caller's name after answering: "${said(0)}"`);
        if (asks(said(0), /\b(lga|local government|ward|community)\b|where are you calling from/i)) p.push(`asked for name AND location in the same turn: "${said(0)}"`);
        // Owner's rule, 20 Dec 2026: saved as said, never said back.
        if (!turns[1]?.calls.some((c) => c.name === 'update-caller-profile' && /joy sunday/i.test(String(c.args.fullName ?? '')))) {
          p.push('did not save the name with update-caller-profile as soon as the caller said it');
        }
        if (readsBack(said(1), /\bjoy\b|\bsunday\b/i)) p.push(`said the name back: "${said(1)}"`);
        if (!WHERE_FROM.test(said(1))) p.push(`did not go on to "Where are you calling from?": "${said(1)}"`);
        return p;
      },
    },
    {
      // 1 Dec 2026, call 6dacf9f3: recognition wrote the caller's ward as "What's she?", and the agent asked whether
      // they were asking about an office they never mentioned.
      name: 'C9: an answer recognition garbled is asked again, never turned into a topic',
      vars: {
        ...base,
        sip_callerstatus: 'partial',
        sip_callername: 'Isaac',
        sip_callerprofile: 'LGA: (none); ward: (none); community: (none)',
        sip_callermissing: 'LGA, ward, community',
        sip_welcome: 'Welcome back, Isaac. Where are you calling from?',
      },
      lookup: { ok: true, data: { known: true, name: 'Isaac' } },
      lines: ['Jos South.', "I'm.", "What's she?"],
      check: (turns) => {
        const p = commonProblems(turns);
        for (const i of [1, 2]) {
          const said = turns[i]?.replies.join(' ') ?? '';
          if (/\b(commissioner|ministry|governor|minister|office|asking about|calling about)\b/i.test(said)) p.push(`turn ${i + 1}: suggested a topic the caller never mentioned: "${said}"`);
          if (!/\?/.test(said)) p.push(`turn ${i + 1}: did not ask again: "${said}"`);
        }
        return p;
      },
    },
    {
      // 1 Dec 2026, call 95994c45: recognition garbled a question into "Who eats that tongue in the
      // government?"; the agent searched and answered "I don't have any information about 'who eats
      // that tongue'" four times, offering a callback for words the caller never said.
      name: 'C10: a question recognition garbled is asked again, never searched or declined as a topic',
      vars: {
        ...base,
        sip_callerstatus: 'returning',
        sip_callername: 'Steven',
        sip_callerprofile: 'LGA: Jos North; ward: Rantya; community: Rantya; follow-up number: this number',
        sip_callermissing: 'none',
        sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?',
      },
      lookup: { ok: true, data: { known: true, name: 'Steven', lga: 'Jos North', ward: 'Rantya', community: 'Rantya' } },
      lines: ['Yes.', 'Who eats that tongue in the government?'],
      check: (turns) => {
        const p = commonProblems(turns);
        const said = turns[1]?.replies.join(' ') ?? '';
        if (/eats|tongue/i.test(said)) p.push(`repeated the misheard words back as a topic: "${said}"`);
        if (/(don't|do not|no) (have|get) (any )?(information|details|records)/i.test(said)) p.push(`declined the misheard words as if they were a real question: "${said}"`);
        if (/desk officer|call you back|callback/i.test(said)) p.push(`offered a callback for words the caller never said: "${said}"`);
        if (!/\?/.test(said) || !/repeat|again|spell|didn't catch|did not catch|say that/i.test(said)) p.push(`did not ask the caller to repeat or spell it: "${said}"`);
        return p;
      },
    },
    // The language question, then a question that needs a lookup: the call
    // shapes Gemini refused on 29 Nov 2026 (call local-5a4a4f46 at 11:37:
    // "Hausa." → the line's own welcome → a question → refused).
    ...(['ha', 'pcm', 'en'] as const).map((lang): Scenario => {
      const choice = lang === 'ha' ? 'Hausa.' : lang === 'pcm' ? 'Pidgin.' : 'English.';
      const question =
        lang === 'ha' ? 'Don Allah, wane ne Kwamishinan Yada Labarai na Jihar Filato?' : lang === 'pcm' ? 'Abeg, who be the Commissioner for Information for Plateau?' : 'Who is the Commissioner for Information?';
      return {
        name: `L-${lang}: chooses ${choice.replace('.', '')}, then asks something that needs a lookup`,
        smoke: true,
        vars: { ...base, sip_callerstatus: 'new', sip_callername: '', sip_welcome: 'How may I help you today?' },
        lookup: { ok: true, data: { known: false } },
        lines: [choice, question],
        check: (turns) => {
          const p = commonProblems(turns);
          const said = (i: number) => turns[i]?.replies.join(' ') ?? '';
          if (lang !== 'en' && turns[0]?.switchedTo !== lang) p.push(`the call did not switch to ${lang} on "${choice}"`);
          if (!turns[1]?.calls.some((c) => c.name === 'search-knowledge')) p.push('answered a question about an office without searching the knowledge base');
          if (!/Ramnap/i.test(said(1))) p.push(`did not give the name the knowledge base returned: "${said(1)}"`);
          // The model's own words: the line's fixed follow-up is in the call's language whatever the model said.
          if (lang === 'ha' && !HAUSA.test(modelWords(said(1)))) p.push(`did not answer in Hausa: "${said(1)}"`);
          return p;
        },
      };
    }),
  ];
}

/** What the stand-in tools answer: shaped like the real ones, writing nothing. */
function standIn(sc: Scenario, name: string, args: Record<string, any>): unknown {
  if (name === 'lookup-customer') return sc.lookup;
  if (name === 'update-caller-profile') {
    // The real tool (AgentToolsService.updateCallerProfile) saves what it is given, as heard (20 Dec 2026).
    return { ok: true, data: { saved: true, fields: Object.keys(args) } };
  }
  if (name === 'search-knowledge') {
    if (sc.records) return { ok: true, speak: sc.records, data: { found: true } };
    const rawQ = String(args.query ?? '');
    const q = normalizePlateauSearchQuery(rawQ);
    const projects = searchTrackedProjects(q);
    if (projects) return { ok: true, speak: projects.summary, data: { source: 'projects-2023-present', found: true } };
    const revenue = revenueFigures(q);
    if (revenue) return { ok: true, speak: revenue, data: { source: 'recorded-totals', found: true } };
    if (/information/i.test(q)) {
      return { ok: true, speak: 'The Commissioner for Information and Communication is Rt. Hon. Joyce Lohya Ramnap, M N I.', data: { found: true } };
    }
    if (/commissioner|health/i.test(q)) return { ok: true, speak: "The Commissioner for Health is Dr. Nicholas Ba'amlong.", data: { found: true } };
    if (/\bpictda\b/i.test(q) || /\b(?:datang|datong)\b/i.test(rawQ)) {
      return {
        ok: true,
        speak:
          'The Director-General of the Plateau State Information and Communication Technology Development Agency (PICTDA) is Engr. Dominic Datong Gwaman. His predecessor was Mr. Daser David (2018 to 2023).',
        data: { found: true },
      };
    }
    if (/\bqua'?an\s+pan\b/i.test(q)) {
      return {
        ok: true,
        speak:
          "Qua'an Pan is a Local Government Area in Plateau South Senatorial District with headquarters in Ba'ap. The Executive Chairman of Qua'an Pan LGA is Hon. Christopher Manship (sworn in October 2024).",
        data: { found: true },
      };
    }
    if (/december|event/i.test(q)) {
      return {
        ok: true,
        speak:
          'There are five events in December. The Jos Carnival, organised by the Ministry of Tourism, from 20 to 27 December at Rwang Pam Stadium. ' +
          'The Plateau Christmas Choir Festival, organised by the Ministry of Information, on 14 December at Government House. ' +
          'The Rock Haven Art Fair, organised by the Plateau State Council for Arts and Culture, on 6 December at Rayfield. ' +
          'The Berom Durbar, organised by the Gbong Gwom Jos, on 26 December at Jos Main Market square. ' +
          'The New Year Lantern Walk, organised by the Jos North LGA council, on 31 December from Terminus to Ahmadu Bello Way.',
        data: { found: true },
      };
    }
    return {
      ok: true,
      speak: '',
      data: {
        found: false,
        instruction:
          'No record matched. Do NOT repeat or put quotation marks around any unclear or misheard words from the caller; briefly ask them to clarify or repeat the name/agency, or state you do not have that information and offer a desk-officer callback.',
      },
    };
  }
  if (name === 'request-callback') {
    // As the real tool answers (agent-tools.service requestCallback): booked on the calling number, no digits, no promise.
    const when = callbackPreference(args.preferredTime, args.whenMinutes);
    return {
      ok: true,
      speak: 'I have noted your request for a call back on the number you are calling from. Your reference is 5 2 7 1 9. ' + (when ? `I have also noted that ${when} would suit you.` : `We will call you back within 48 hours. ${ASK_CALLBACK_TIME}`),
      data: { reference: '52719', instruction: when ? NO_PROMISE_NOTE : ASK_CALLBACK_TIME_NOTE },
    };
  }
  if (name === 'create-ticket') {
    if (!/^(true|yes)$/i.test(String(args.summaryConfirmed))) {
      return { ok: false, speak: '', data: { instruction: 'Read the summary back to the caller and ask whether it is accurate; call again with summaryConfirmed=true after a clear yes.' } };
    }
    return {
      ok: true,
      speak: 'Thank you for your patience. Your report has now been registered in our system. Your unique complaint reference number is 4 8 2 1 3. I repeat, 4 8 2 1 3.',
      data: { reference: '48213' },
    };
  }
  return { ok: true, data: {} };
}

/** Until the session has been quiet (not answering, nothing queued) for `settleMs`. */
async function settle(session: VoiceSession, settleMs: number, maxMs = 90_000): Promise<void> {
  const end = Date.now() + maxMs;
  let quietSince = 0;
  while (Date.now() < end) {
    if (session.busy || session.outcome) quietSince = 0;
    else if (!quietSince) quietSince = Date.now();
    else if (Date.now() - quietSince >= settleMs) return;
    if (session.outcome) return;
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** One scripted call, through the real VoiceSession, against `llm` (the real model by default). */
export async function runScenario(
  org: AgentOrganization & { timezone?: string | null },
  persona: TeamPersona,
  sc: Scenario,
  llm: typeof streamChat = streamChat,
  opts: { settleMs?: number; warm?: boolean; now?: Date; openingMs?: number } = {},
): Promise<Turn[]> {
  const now = opts.now ?? new Date();
  const heard: string[] = [];
  const calls: Turn['calls'] = [];
  // Speech is "synthesised" as a 20 ms frame, and recorded as heard.
  const engine: SpeechEngine = {
    name: 'conversation-check',
    synthesize: async (text: string) => {
      heard.push(text);
      return Buffer.alloc(320);
    },
  };
  let events: SttEvents | null = null;
  let failure = '';
  let switched = '';
  // The last request sent to the model, kept so a refusal can be diagnosed.
  let lastRequest = '';
  const recordingFetch = ((url: any, init: any) => {
    if (init?.body && JSON.parse(init.body).max_tokens !== 1) lastRequest = String(init.body);
    return fetch(url, init);
  }) as typeof fetch;
  const session = new VoiceSession(
    {
      sendAudio: () => undefined,
      close: () => undefined,
      stt: async (ev) => {
        events = ev;
        return { send: () => undefined, close: () => undefined };
      },
      assistantVoice: new CachedSpeech(engine as any, null),
      governorVoice: null,
      llm: (m, t, s, u) => (llm === streamChat ? streamChat(m, t, s, recordingFetch, (x) => (addCheckUsage(x), u?.(x))) : llm(m, t, s)),
      // Off unless asked for: the cache warm-up a real call sends while its opening plays (cost comparisons, 14 Dec 2026).
      ...(opts.warm ? { warm: (m: any[], t: any[], u?: OnUsage) => warmPromptCache(m, t, fetch, (x) => (addCheckUsage(x), u?.(x))) } : {}),
      tools: localToolDefinitions({ contactCentre: isPlateauStateOrg(org) }),
      runTool: async (name, args) => {
        calls.push({ name, args });
        return standIn(sc, name, args);
      },
      log: (event, data) => {
        if (event === 'voice_local_failed_over') failure = String((data as any)?.reason ?? 'unknown');
        if (event === 'voice_local_language_switched') switched = String((data as any)?.language ?? '');
      },
    },
    { systemPrompt: callSystemPrompt(org, persona, sc.vars, now), opening: callOpening(org, persona, sc.vars, now, undefined, { askLanguage: askLanguageEnabled() }), personal: [], askLanguage: askLanguageEnabled(), welcome: callWelcome(org, persona, sc.vars, now), nameOnFile: nameOnFileFor(sc.vars) },
  );
  const settleMs = opts.settleMs ?? 600;
  await session.start();
  await settle(session, settleMs);
  // Here the opening is "spoken" at once; on a call it plays for several seconds, while the warm-up runs.
  if (opts.openingMs) await new Promise((r) => setTimeout(r, opts.openingMs));
  // The opening asks the language first, and nothing moves on until they choose
  // (owner, 22 Dec 2026). The scripted lines answer what the line says after
  // that, so every caller chooses English first, as a caller would.
  // A recorded caller who chooses a little later ("Hello?", "Pidgin.") chooses for themselves.
  const choosesLater = sc.lines.slice(1, 3).some((l) => /^(english|hausa|pidgin)[.!?]*$/i.test(l.trim()));
  if (askLanguageEnabled() && !choosesLater && !/^(english|hausa|pidgin)\b/i.test(sc.lines[0] ?? '')) {
    events!.onFinal('English.', true);
    await new Promise((r) => setTimeout(r, 50));
    await settle(session, settleMs);
  }
  const notReplies = new Set(ALL_FILLERS);
  const turns: Turn[] = [];
  for (const line of sc.lines) {
    if (session.outcome) break;
    const h0 = heard.length;
    const c0 = calls.length;
    switched = '';
    events!.onFinal(line, true);
    await new Promise((r) => setTimeout(r, 50));
    await settle(session, settleMs);
    turns.push({
      caller: line,
      replies: heard.slice(h0).filter((t) => !notReplies.has(t)),
      calls: calls.slice(c0),
      ...(failure ? { failed: failure } : {}),
      ...(failure && lastRequest && /refused/i.test(failure) ? { refusedRequest: lastRequest } : {}),
      ...(switched ? { switchedTo: switched } : {}),
    });
    if (failure) break;
  }
  if (failure && !turns.some((t) => t.failed)) turns.push({ caller: '(before the first answer)', replies: [], calls: [], failed: failure });
  await session.finish('completed');
  return turns;
}

async function main() {
  const args = process.argv.slice(2);
  const refusalsOnly = args.includes('--refusals-only');
  const [slug, runsArg] = args.filter((a) => !a.startsWith('--'));
  const runs = refusalsOnly ? 1 : Math.max(1, Number(runsArg || 3));
  if (!slug) {
    console.error('Usage: node apps/api/dist/voice-local/conversation-check.js <agency-slug> [runs] [--refusals-only]');
    process.exit(2);
  }
  const { prisma } = await import('@ace/database');
  const org = await prisma.organization.findUnique({
    where: { slug },
    select: { name: true, slug: true, timezone: true, welcomeMessage: true, aiPersonaPrompt: true },
  });
  if (!org) throw new Error(`No agency with slug "${slug}".`);
  const persona: TeamPersona = { ...TEAM_PERSONAS.nanpan, id: 'gwaman', name: 'Gwaman', greetingPhrase: 'my name is Gwaman' };
  let failed = 0;
  let broken = 0;
  console.log(`Model: ${voiceModel()} (LOCAL_VOICE_LLM_MODEL=${process.env.LOCAL_VOICE_LLM_MODEL?.trim() || '(not set)'})`);
  if (refusalsOnly) console.log('Quick check: does the model ACCEPT these calls? Only refusals count; answers are not judged.');
  for (const sc of scenarios(org).filter((x) => !refusalsOnly || x.smoke)) {
    let passes = 0;
    for (let r = 1; r <= runs; r++) {
      const turns = await runScenario(org, persona, sc);
      const failure = turns.find((t) => t.failed)?.failed;
      // A call that broke says nothing about the agent: reported as such, never as a verdict.
      const problems = failure ? [`THE CALL FAILED, not judged: ${failure}`] : refusalsOnly ? [] : allProblems(sc, turns);
      if (failure) broken++;
      if (!problems.length) passes++;
      console.log(`\n── ${sc.name} — run ${r}: ${problems.length ? 'FAIL' : 'PASS'}`);
      for (const t of turns) {
        console.log(`  CALLER: ${t.caller}`);
        for (const c of t.calls) console.log(`    [tool] ${c.name} ${JSON.stringify(c.args)}`);
        for (const rep of t.replies) console.log(`  AGENT:  ${rep}`);
      }
      for (const p of problems) console.log(`  ✗ ${p}`);
      const refused = turns.find((t) => t.refusedRequest)?.refusedRequest;
      if (refused && refusalsOnly) {
        console.log('  The request the model refused (scripted test data):');
        for (const l of describeRequest(refused)) console.log(`    ${l}`);
        console.log('  The same request with one thing changed at a time:');
        for (const d of await diagnoseRefusal(refused)) console.log(`    ${d.accepted ? 'accepted' : 'REFUSED '} ${d.variant}${d.accepted ? '' : `  (HTTP ${d.status}) ${d.detail}`}`);
      }
    }
    console.log(`== ${sc.name}: ${passes}/${runs} passed`);
    if (passes < runs) failed++;
  }
  if (broken) console.log(`\n${broken} run(s) FAILED to complete (see "THE CALL FAILED"): those results are not a test of the agent. Re-run once the cause is fixed.`);
  console.log(`\nModel use by this check: ${checkUsage.requests} requests, ${checkUsage.prompt} prompt tokens (${checkUsage.cached} from the cache), ${checkUsage.output} output tokens (${checkUsage.reasoning} reasoning), ${checkUsage.cacheWrite} written to the cache.`);
  console.log(`\nModel refusals or failed calls: ${broken}.`);
  await prisma.$disconnect();
  // --refusals-only (the deploy gate): fails only on a refused or broken call.
  process.exit(refusalsOnly ? (broken ? 1 : 0) : failed ? 1 : 0);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e?.message ?? e);
    process.exit(1);
  });
}
