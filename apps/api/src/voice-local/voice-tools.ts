import { agentToolCatalog, CALLER_VARIABLE, CONTACT_CENTRE_TOOLS, CONVERSATION_VARIABLE, TOOL_NAMES, type ToolName } from '../agent-tools/agent-tool-catalog';
import type { AgentToolsService, ToolResult } from '../agent-tools/agent-tools.service';

/**
 * The SAME tools the ElevenLabs agent calls, offered to the local model.
 *
 * Built from `agentToolCatalog` — the one source of every tool's name,
 * description and parameters — so the two engines cannot drift into telling
 * citizens different things. Parameters the catalog BINDS to the platform
 * (the caller's number, the conversation id) are removed from what the model
 * sees and filled in by the session, exactly as ElevenLabs fills them from
 * dynamic variables: a model-supplied phone number could cancel a stranger's
 * appointment.
 *
 * `handoff` is left out: it is disabled for live transfer and only ever told
 * the agent to use request-callback, which this model is offered directly.
 */
export const LOCAL_TOOLS: ToolName[] = TOOL_NAMES.filter((t) => t !== 'handoff');

export interface OpenAiTool {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export const END_CALL_TOOL: OpenAiTool = {
  type: 'function',
  function: {
    name: 'end_call',
    description:
      'Hang up. Call ONLY after the PHASE 10 farewell has been said and the caller confirmed they are done, or after two unanswered "are you still there?" checks.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
};

export const SET_CALL_LANGUAGE_TOOL: OpenAiTool = {
  type: 'function',
  function: {
    name: 'set-call-language',
    description:
      'Switch the live phone call language once the caller chooses English ("en"), Hausa ("ha"), or Nigerian Pidgin ("pcm"). ' +
      'For Hausa ("ha") this switches speech recognition to Hausa and the voice to Amina; for Pidgin ("pcm") and English ("en") it keeps Lucy. ' +
      'Call ONLY when the caller clearly chooses or requests that language — never switch unprompted during an English conversation.',
    parameters: {
      type: 'object',
      properties: {
        language: {
          type: 'string',
          enum: ['en', 'ha', 'pcm'],
          description: '"en" for English, "ha" for Hausa, "pcm" for Nigerian Pidgin.',
        },
      },
      required: ['language'],
    },
  },
};

/**
 * `contactCentre`: the State contact centre's line, which takes reports and
 * books callbacks only (CONTACT_CENTRE_TOOLS). Every other agency gets every
 * catalog tool, as before.
 */
/**
 * A catalog description as the multilingual local line needs it: the
 * catalog's "this call stays in English regardless" is for the ElevenLabs
 * backup line, and here contradicted the line's own language rule.
 */
export function localDescription(text: string): string {
  return text.replace(/\s*Recorded for officers only: this call stays in English regardless\./g, ' Recorded for officers.');
}

/**
 * On the phone line the caller is looked up before the call is answered, and
 * what was found is in the script ("## This call"). The catalog's "look the
 * caller up at the start of EVERY conversation" (written for the ElevenLabs
 * backup line) had gpt-6.2-sol look them up again on its first reply
 * (conversation check, 14 Dec 2026): a request and a pause for nothing.
 */
export const LOCAL_LOOKUP_DESCRIPTION =
  'This call has ALREADY looked the caller up: what was found (name, status, location, follow-up number) is in your instructions under "This call". ' +
  'It only looks up the number this call comes from, which is done: do not call it.';

/**
 * What the agent says next, written into the save itself. 19 Dec 2026 logs: every one of 24 replies whose first
 * model request only saved the profile said nothing in it, despite the script's "write your reply in the SAME
 * response as the save"; the caller waited for a second request (about 1 s to its first words) to hear the next
 * question. 20 Dec 2026, gpt-6.2-sol with the call's real script: 0 of 6 confirmed names and locations spoke with
 * the save, as is or with the rule repeated in the tool's description; with this field, 6 of 6 wrote the right next
 * question in it. The line speaks it once the save succeeds (voice-session.ts). LOCAL_VOICE_SAY_WITH_SAVE=off removes it.
 */
export const SAY_WITH_SAVE_DESCRIPTION =
  'What you say to the caller now, in the language of the call: your thanks and your next question from the script. ' +
  'The caller hears it as soon as the details are saved; do not write it again as text.';

export function sayWithSaveOn(): boolean {
  return !/^(0|off|false|no)$/i.test(process.env.LOCAL_VOICE_SAY_WITH_SAVE?.trim() ?? '');
}

export function localToolDefinitions(opts: { contactCentre?: boolean } = {}): OpenAiTool[] {
  const catalog = agentToolCatalog({ baseUrl: 'http://local.invalid', authorization: 'local' });
  const names = opts.contactCentre ? LOCAL_TOOLS.filter((t) => CONTACT_CENTRE_TOOLS.has(t)) : LOCAL_TOOLS;
  const defs = names.map((name) => {
    const cfg: any = (catalog[name] as any).toolConfig;
    const schema = cfg.apiSchema.requestBodySchema;
    const properties: Record<string, unknown> = {};
    const bound = new Set<string>();
    for (const [key, prop] of Object.entries<any>(schema.properties ?? {})) {
      if (prop?.dynamicVariable) {
        bound.add(key);
        continue;
      }
      let description = prop.description ? localDescription(String(prop.description)) : undefined;
      if (name === 'search-knowledge' && key === 'query') {
        const englishHint = 'Always write the search query in English even when the caller speaks Hausa or Pidgin (the knowledge base is indexed in English).';
        description = description ? `${description} ${englishHint}` : englishHint;
      }
      properties[key] = { type: prop.type, ...(description ? { description } : {}) };
    }
    const required: string[] = (schema.required ?? []).filter((r: string) => !bound.has(r));
    if (name === 'update-caller-profile' && sayWithSaveOn()) {
      properties.say = { type: 'string', description: SAY_WITH_SAVE_DESCRIPTION };
      required.push('say');
    }
    return {
      type: 'function' as const,
      function: {
        name,
        description: name === 'lookup-customer' ? LOCAL_LOOKUP_DESCRIPTION : cfg.description,
        parameters: {
          type: 'object',
          properties,
          required,
        },
      },
    };
  });
  return [...defs, SET_CALL_LANGUAGE_TOOL, END_CALL_TOOL];
}

/** Which catalog parameters are bound, and to what — read from the catalog, never restated. */
export function boundParameters(): Record<string, Record<string, string>> {
  const catalog = agentToolCatalog({ baseUrl: 'http://local.invalid', authorization: 'local' });
  const out: Record<string, Record<string, string>> = {};
  for (const name of LOCAL_TOOLS) {
    const props = (catalog[name] as any).toolConfig.apiSchema.requestBodySchema.properties ?? {};
    for (const [key, prop] of Object.entries<any>(props)) {
      if (prop?.dynamicVariable) (out[name] ??= {})[key] = prop.dynamicVariable;
    }
  }
  return out;
}

export interface CallIdentity {
  organizationId: string;
  /** The caller's number as the carrier gave it (E.164), or '' when withheld. */
  callerNumber: string;
  conversationId: string;
}

/**
 * Run one tool exactly as the HTTP controller would, with the bound
 * parameters supplied by the session. A thrown error becomes an honest failed
 * result for the model — never an exception that leaves the caller in silence.
 */
export async function runLocalTool(
  tools: AgentToolsService,
  name: string,
  rawArgs: Record<string, any>,
  who: CallIdentity,
): Promise<ToolResult | { ok: false; message: string }> {
  const bound = boundParameters()[name] ?? {};
  const args: Record<string, any> = { ...rawArgs };
  for (const [key, variable] of Object.entries(bound)) {
    if (variable === CALLER_VARIABLE) args[key] = who.callerNumber;
    if (variable === CONVERSATION_VARIABLE) args[key] = who.conversationId;
  }
  const org = who.organizationId;
  try {
    switch (name as ToolName) {
      case 'lookup-customer':
        return await tools.lookupCustomer(org, args.phoneNumber ?? '');
      case 'update-caller-profile':
        return await tools.updateCallerProfile(org, args as any);
      case 'check-booking':
        return await tools.checkBooking(org, args.phoneNumber ?? '');
      case 'check-availability':
        return await tools.checkAvailability(org, args);
      case 'book-appointment':
        return await tools.bookAppointment(org, args as any);
      case 'reschedule-booking':
        return await tools.rescheduleBooking(org, args.phoneNumber ?? '', args.newStartTime ?? '', args.reference);
      case 'cancel-booking':
        return await tools.cancelBooking(org, args.phoneNumber ?? '', args.reason, args.reference);
      case 'create-ticket':
        return await tools.createTicket(org, args as any);
      case 'request-callback':
        return await tools.requestCallback(org, args as any);
      case 'payment-details':
        return await tools.paymentDetails(org);
      case 'search-knowledge':
        return await tools.searchKnowledge(org, args.query ?? '');
      case 'register-enrollee':
        return await tools.registerEnrollee(org, args as any);
      default:
        return { ok: false, message: `There is no tool called ${name}. Do not call it again.` };
    }
  } catch (err: any) {
    return {
      ok: false,
      message:
        'That did not work just now, so nothing was saved. Tell the caller honestly and offer a desk-officer callback. ' +
        `(${String(err?.message ?? err).slice(0, 160)})`,
    };
  }
}
