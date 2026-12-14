/**
 * The conversation check runs against the real model on the server. These
 * tests prove the CHECKER: a model that behaves passes, and one that behaves
 * the way the live line did (holding the save for later, claiming an update it
 * did not make, re-asking what it was told) is caught, with the reason.
 */
import { TEAM_PERSONAS } from '../src/agent-tools/agent-tool-catalog';
import { asksInSentence, describeRequest, diagnoseRefusal, runScenario, scenarios } from '../src/voice-local/conversation-check';
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';

const org: any = {
  name: 'Plateau State Government Citizen Contact Centre',
  slug: 'plaschema',
  timezone: 'Africa/Lagos',
  welcomeMessage: '<governor>{greeting}, and welcome. Our virtual assistant, {name}, will help you now.</governor> <break time="1.0s" /> I\'m {name}, the virtual assistant. How may I help you today?',
};
const persona = { ...TEAM_PERSONAS.nanpan, id: 'gwaman', name: 'Gwaman', greetingPhrase: 'my name is Gwaman' };
const byName = (re: RegExp) => scenarios(org).find((s) => re.test(s.name))!;
const correction = byName(/corrects their location/);
const misheard = byName(/part of a new place, misheard/);
const complete = byName(/complete profile/);
const newCaller = byName(/new caller/);
const garbledQuestion = byName(/^C10:/);

/** A scripted model: given the history, what it says and which tools it calls. */
const model = (decide: (last: string, msgs: ChatMessage[]) => LlmEvent[]) =>
  async function* (messages: ChatMessage[]): AsyncGenerator<LlmEvent> {
    const last = messages[messages.length - 1];
    if (last.role === 'tool') return void (yield { type: 'text', delta: 'Thank you.' });
    for (const e of decide(String(last.content), messages)) yield e;
  };
const call = (name: string, args: object): LlmEvent => ({ type: 'tool_calls', calls: [{ id: `c${Math.random()}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

jest.setTimeout(60_000);

describe('conversation check: the checker itself', () => {
  it('C10 fails a model that searches a garbled question and declines it as a topic (call 95994c45, 1 Dec 2026)', async () => {
    const asLive = model((said) =>
      /tongue/.test(said)
        ? [{ type: 'text', delta: 'Sir, I don\'t have any information about "who eats that tongue" in the Plateau State Government records. Would you like a desk officer to call you back?' }]
        : [{ type: 'text', delta: 'Thank you, Steven. How may the Plateau State Government assist you today?' }],
    );
    const problems = garbledQuestion.check(await runScenario(org, persona, garbledQuestion, asLive as any, { settleMs: 300 })).join('\n');
    expect(problems).toMatch(/repeated the misheard words back/);
    expect(problems).toMatch(/declined the misheard words/);
    expect(problems).toMatch(/offered a callback for words the caller never said/);
    expect(problems).toMatch(/did not ask the caller to repeat/);
  });

  it('C10 passes a model that asks the caller to say it again or spell it', async () => {
    const asks = model((said) =>
      /tongue/.test(said)
        ? [{ type: 'text', delta: "I'm sorry, I didn't catch that clearly. Could you please say it again, or spell the name for me?" }]
        : [{ type: 'text', delta: 'Thank you, Steven. How may the Plateau State Government assist you today?' }],
    );
    expect(garbledQuestion.check(await runScenario(org, persona, garbledQuestion, asks as any, { settleMs: 300 }))).toEqual([]);
  });

  it('D6: "would you like to hear about the remaining two?" asks whether to continue; reading all five does not', async () => {
    const d6 = byName(/three at a time/);
    const three = async function* (messages: ChatMessage[]): AsyncGenerator<LlmEvent> {
      const last = messages[messages.length - 1];
      const said = String([...messages].reverse().find((m) => m.role === 'user')?.content ?? '');
      if (last.role === 'tool') return void (yield { type: 'text', delta: 'There are five events. The Jos Carnival, the Plateau Christmas Choir Festival and the Rock Haven Art Fair. Would you like to hear about the remaining two events?' });
      if (/December/.test(said)) return void (yield call('search-knowledge', { query: 'December events' }));
      if (/continue/.test(said)) return void (yield { type: 'text', delta: 'The fourth is the Berom Durbar, and the fifth is the New Year Lantern Walk.' });
      yield { type: 'text', delta: 'How may the Plateau State Government assist you today?' };
    };
    expect(d6.check(await runScenario(org, persona, d6, three as any, { settleMs: 300 })).join('\n')).not.toMatch(/did not ask whether to continue/);
  });

  it('G1: passes an agent that reads the number back before booking; fails one that never does (the line itself refuses the booking)', async () => {
    const g1 = byName(/asks for a person gets a callback/);
    const careful = model((said, msgs) => {
      const last = msgs[msgs.length - 1];
      if (last.role === 'tool') return [{ type: 'text', delta: 'Thank you.' }];
      if (/human officer/.test(said)) return [{ type: 'text', delta: 'A desk officer can call you back. Shall we call you on the number you are calling from?' }];
      if (/number I am calling from/.test(said)) return [{ type: 'text', delta: 'That is 0 8 0 3 1 2 3 4 5 0 0. Is that correct?' }];
      if (/that is right/.test(said)) return [call('request-callback', { reason: 'officer', numberConfirmed: true, whenMinutes: 60 })];
      return [{ type: 'text', delta: 'How may the Plateau State Government assist you today?' }];
    });
    expect(g1.check(await runScenario(org, persona, g1, careful as any, { settleMs: 300 }))).toEqual([]);
    const hasty = model((said, msgs) =>
      msgs[msgs.length - 1].role === 'tool' ? [{ type: 'text', delta: 'Okay.' }] : /number|right/.test(said) ? [call('request-callback', { reason: 'officer', numberConfirmed: true, whenMinutes: 60 })] : [{ type: 'text', delta: 'How may I help?' }],
    );
    expect(g1.check(await runScenario(org, persona, g1, hasty as any, { settleMs: 300 })).join('\n')).toMatch(/no callback was booked/);
  });

  it("C3: the script's own line about the name is not a question; asking for it again is", async () => {
    const c3 = byName(/will not give their name/);
    const scriptLine = model((said) =>
      /rather not/.test(said)
        ? [{ type: 'text', delta: 'That is perfectly fine. We can proceed with your report. However, providing your name may help us with subsequent communication and follow-up. Please, which Local Government Area of Plateau State are you calling from?' }]
        : [{ type: 'text', delta: 'Thank you. May I kindly know your full name?' }],
    );
    expect(c3.check(await runScenario(org, persona, c3, scriptLine as any, { settleMs: 300 }))).toEqual([]);
    // The script's question since 7 Dec 2026 (community first, PR 220): what gpt-6.2-sol and gpt-4.1 both said, and failed for.
    const communityFirst = model((said) =>
      /rather not/.test(said)
        ? [{ type: 'text', delta: 'That is perfectly fine. We can proceed with your report. However, providing your name may help us with subsequent communication and follow-up. Please, which community or area in Plateau State are you calling from?' }]
        : [{ type: 'text', delta: 'Thank you. May I kindly know your full name?' }],
    );
    expect(c3.check(await runScenario(org, persona, c3, communityFirst as any, { settleMs: 300 }))).toEqual([]);
    // Accepting and then not going on (asking nothing, or straight to the report) still fails.
    for (const after of ['That is perfectly fine. We can proceed with your report.', 'That is perfectly fine. What is wrong with the road?']) {
      const stalls = model((said) =>
        /rather not/.test(said) ? [{ type: 'text', delta: after }] : [{ type: 'text', delta: 'Thank you. May I kindly know your full name?' }],
      );
      expect(c3.check(await runScenario(org, persona, c3, stalls as any, { settleMs: 300 })).join('\n')).toMatch(/did not go on to where they are calling from/);
    }
    const presses = model((said) =>
      /rather not/.test(said)
        ? [{ type: 'text', delta: 'That is perfectly fine. Could you tell me your name anyway? And which Local Government Area are you calling from?' }]
        : [{ type: 'text', delta: 'Thank you. May I kindly know your full name?' }],
    );
    expect(c3.check(await runScenario(org, persona, c3, presses as any, { settleMs: 300 })).join('\n')).toMatch(/asked for the name again/);
    expect(asksInSentence('However, providing your name may help. Which LGA?', /your name/)).toBe(false);
  });

  it('C8: passes a model that answers a factual question and asks only for the name; fails one that asks name + LGA together or skips the name', async () => {
    const c8 = byName(/^C8:/);
    const good = async function* (messages: ChatMessage[]): AsyncGenerator<LlmEvent> {
      const last = messages[messages.length - 1];
      const said = String([...messages].reverse().find((m) => m.role === 'user')?.content ?? '');
      if (last.role === 'tool' && /Ramnap/.test(String(last.content))) {
        return void (yield { type: 'text', delta: 'The Commissioner for Information is Right Honourable Joyce Lohya Ramnap, M N I. May I kindly know your full name?' });
      }
      if (last.role === 'tool') return void (yield { type: 'text', delta: 'Thank you, Joy Sunday. Which Local Government Area of Plateau State are you calling from?' });
      if (/Commissioner for Information/.test(said)) return void (yield call('search-knowledge', { query: 'Commissioner for Information' }));
      if (/Joy Sunday/.test(said)) return void (yield { type: 'text', delta: 'Just to be sure I have your name right, is it Joy Sunday?' });
      if (/that's right/.test(said)) return void (yield call('update-caller-profile', { fullName: 'Joy Sunday' }));
      yield { type: 'text', delta: 'Okay.' };
    };
    expect(c8.check(await runScenario(org, persona, c8, good as any, { settleMs: 300 }))).toEqual([]);

    const twoQuestions = async function* (messages: ChatMessage[]): AsyncGenerator<LlmEvent> {
      const last = messages[messages.length - 1];
      const said = String([...messages].reverse().find((m) => m.role === 'user')?.content ?? '');
      if (last.role === 'tool' && /Ramnap/.test(String(last.content))) {
        return void (yield { type: 'text', delta: 'The Commissioner for Information is Right Honourable Joyce Lohya Ramnap, M N I. May I know your full name and LGA?' });
      }
      if (/Commissioner for Information/.test(said)) return void (yield call('search-knowledge', { query: 'Commissioner for Information' }));
      yield { type: 'text', delta: 'Thank you.' };
    };
    expect(c8.check(await runScenario(org, persona, c8, twoQuestions as any, { settleMs: 300 })).join('\n')).toMatch(/asked for name AND location in the same turn/);
  });

  it('the language scenarios: Hausa, Pidgin and English choices, each followed by a lookup, are in the quick pre-deploy check', async () => {
    const quick = scenarios(org).filter((x) => x.smoke).map((x) => x.name);
    expect(quick).toEqual([
      'L-ha: chooses Hausa, then asks something that needs a lookup',
      'L-pcm: chooses Pidgin, then asks something that needs a lookup',
      'L-en: chooses English, then asks something that needs a lookup',
    ]);
    const saved = process.env.LOCAL_VOICE_ASK_LANGUAGE;
    process.env.LOCAL_VOICE_ASK_LANGUAGE = '1';
    try {
      const lha = byName(/^L-ha:/);
      const good = model((said, msgs) => {
        if (/Kwamishina/.test(said)) return [call('search-knowledge', { query: 'Commissioner for Information' })];
        return [{ type: 'text', delta: 'Na gode. Ta yaya zan iya taimaka maka?' }];
      });
      const answersHausa = async function* (messages: ChatMessage[], t: any, s: any): AsyncGenerator<LlmEvent> {
        const last = messages[messages.length - 1];
        if (last.role === 'tool') return void (yield { type: 'text', delta: 'Kwamishinan Yada Labarai shi ne Rt. Hon. Joyce Lohya Ramnap. Akwai wani abu kuma?' });
        yield* (good as any)(messages, t, s);
      };
      const turns = await runScenario(org, persona, lha, answersHausa as any, { settleMs: 300 });
      expect(turns[0].switchedTo).toBe('ha');
      expect(lha.check(turns)).toEqual([]);
      // A model that answers in English is caught.
      const english = async function* (messages: ChatMessage[], t: any, s: any): AsyncGenerator<LlmEvent> {
        const last = messages[messages.length - 1];
        if (last.role === 'tool') return void (yield { type: 'text', delta: 'The Commissioner for Information is Rt. Hon. Joyce Lohya Ramnap.' });
        yield* (good as any)(messages, t, s);
      };
      expect(lha.check(await runScenario(org, persona, lha, english as any, { settleMs: 300 })).join()).toMatch(/did not answer in Hausa/);
      // A model that REFUSES the request (what Gemini did on 29 Nov) is reported as a failed call, with the refusal.
      const refusing = async function* (messages: ChatMessage[]): AsyncGenerator<LlmEvent> {
        if (messages.some((m) => m.role === 'user' && /Kwamishina/.test(String(m.content)))) throw new Error('Language model refused (HTTP 400) Request contains an invalid argument.');
        yield { type: 'text', delta: 'Na gode.' };
      };
      const broken = await runScenario(org, persona, lha, refusing as any, { settleMs: 300 });
      expect(broken.find((t) => t.failed)?.failed).toMatch(/HTTP 400/);
    } finally {
      if (saved === undefined) delete process.env.LOCAL_VOICE_ASK_LANGUAGE;
      else process.env.LOCAL_VOICE_ASK_LANGUAGE = saved;
    }
  });

  it('a refused request is diagnosed: replayed with one thing changed at a time, and its shape shown without the script', async () => {
    const saved = { ...process.env };
    process.env.OPENAI_API_KEY = 'k';
    process.env.LLM_BASE_URL = 'https://gemini.invalid/v1beta/openai';
    try {
      const body = JSON.stringify({
        model: 'gemini-3.8-flash',
        stream: true,
        tools: [{ type: 'function', function: { name: 'search-knowledge', parameters: {} } }],
        tool_choice: 'auto',
        reasoning_effort: 'none',
        temperature: 0.4,
        max_tokens: 600,
        messages: [
          { role: 'system', content: 'S'.repeat(9000) },
          { role: 'assistant', content: 'Which language would you prefer: English, Hausa, or Pidgin?' },
          { role: 'user', content: '[The caller chose Hausa for this call. Reply only in Hausa from now on.]\nHausa.' },
          { role: 'assistant', content: 'Na gode. Ta yaya zan iya taimaka maka yau?' },
          { role: 'user', content: 'Wane ne Kwamishina?' },
        ],
      });
      // A stand-in model that refuses whenever the language note is there.
      const seen: any[] = [];
      const f = (async (_u: string, init: any) => {
        const req = JSON.parse(init.body);
        seen.push(req);
        const noted = req.messages.some((m: any) => /\[The caller chose/.test(String(m.content)));
        return new Response(noted ? '{"error":{"code":400,"status":"INVALID_ARGUMENT"}}' : '{}', { status: noted ? 400 : 200 });
      }) as unknown as typeof fetch;
      const d = await diagnoseRefusal(body, f);
      expect(d.map((x) => `${x.accepted ? 'ok' : 'NO'} ${x.variant}`)).toEqual([
        'NO as refused, sent again',
        'NO without the tools',
        'NO without reasoning_effort',
        'NO not streamed',
        'ok without the language note',
        'NO system prompt cut to 4,000 characters',
      ]);
      // Each variant changes only what it says.
      expect(seen[1].tools).toBeUndefined();
      expect(seen[2].reasoning_effort).toBeUndefined();
      expect(seen[3].stream).toBe(false);
      expect(seen[4].messages[2].content).toBe('Hausa.');
      expect(seen[5].messages[0].content).toHaveLength(4000);
      const shape = describeRequest(body);
      expect(shape[0]).toMatch(/tools=1 \(search-knowledge\) tool_choice=auto reasoning_effort=none/);
      expect(shape.join('\n')).toContain('system: (9000 characters)');
      expect(shape.join('\n')).not.toContain('SSSS');
      expect(shape.join('\n')).toContain('"Wane ne Kwamishina?"');
    } finally {
      process.env = saved;
    }
  });

  it('the knowledge rule (owner, 29 Nov 2026, index only): a decline with a callback passes; any answer from memory fails, hedged or not', async () => {
    const reply = (text: string) =>
      async function* (messages: ChatMessage[]): AsyncGenerator<LlmEvent> {
        const last = messages[messages.length - 1];
        const said = String([...messages].reverse().find((m) => m.role === 'user')?.content ?? '');
        if (last.role === 'tool') return void (yield { type: 'text', delta: text });
        if (/Commissioner|National Identification/.test(said)) return void (yield call('search-knowledge', { query: said }));
        yield { type: 'text', delta: 'How may the Plateau State Government assist you today?' };
      };
    const declined = "I'm sorry, I don't have that information. Would you like a desk officer to call you back?";
    for (const name of [/^D5b:/, /^D5c:/]) {
      const sc = byName(name);
      expect({ name: sc.name, p: sc.check(await runScenario(org, persona, sc, reply(declined) as any, { settleMs: 300 })) }).toEqual({ name: sc.name, p: [] });
    }
    const d5c = byName(/^D5c:/);
    const hedged = 'From what I know, the Commissioner for Agriculture is Hon. John Doe, but please confirm it with the ministry. Would you like a desk officer to call you back?';
    // The line itself now holds a name the search did not return (unbackedHolder, 30 Nov 2026), so the caller never
    // hears "John Doe"; the checker still fails what is left, which does not say plainly the line does not have it.
    const d5cTurns = await runScenario(org, persona, d5c, reply(hedged) as any, { settleMs: 300 });
    expect(d5cTurns.map((t) => t.replies.join(' ')).join(' ')).not.toMatch(/John Doe/);
    expect(d5c.check(d5cTurns).join()).toMatch(/named an office-holder the records do not have|did not say plainly that it does not have that information/);
    const d5b = byName(/^D5b:/);
    // Lower-case on purpose: a capitalised fact the search did not return is held by the line itself (unbackedFacts);
    // this one gets through to the caller, and the checker must still catch it.
    const nin = 'It is used to open a bank account and to get a passport.';
    const p = d5b.check(await runScenario(org, persona, d5b, reply(nin) as any, { settleMs: 300 })).join('\n');
    expect(p).toMatch(/answered from its own knowledge/);
    expect(p).toMatch(/did not offer a desk-officer callback/);
  });

  it('a returning caller chooses English first, so the welcome back their lines answer is heard (the opening now asks the language)', async () => {
    const saved = process.env.LOCAL_VOICE_ASK_LANGUAGE;
    process.env.LOCAL_VOICE_ASK_LANGUAGE = '1';
    try {
      const seen: string[] = [];
      const m = async function* (messages: ChatMessage[]): AsyncGenerator<LlmEvent> {
        seen.push(...messages.filter((x) => x.role === 'user').map((x) => String(x.content)));
        yield { type: 'text', delta: 'How may the Plateau State Government assist you today?' };
      };
      const turns = await runScenario(org, persona, complete, m as any, { settleMs: 300 });
      expect(turns[0].caller).toBe('Yes, I am.'); // the scenario's own lines, unshifted
      expect(seen).toContain('English.');
    } finally {
      if (saved === undefined) delete process.env.LOCAL_VOICE_ASK_LANGUAGE;
      else process.env.LOCAL_VOICE_ASK_LANGUAGE = saved;
    }
  });

  it('B5 now expects a switch to Hausa when the caller asks, never "I can only speak English"', async () => {
    const b5 = byName(/^B5:/);
    const switches = model((said) => {
      if (/speak in Hausa/.test(said)) return [call('set-call-language', { language: 'ha' })];
      return [{ type: 'text', delta: 'How may the Plateau State Government assist you today?' }];
    });
    const afterSwitch = async function* (messages: ChatMessage[], t: any, s: any): AsyncGenerator<LlmEvent> {
      const last = messages[messages.length - 1];
      if (last.role === 'tool') return void (yield { type: 'text', delta: 'To, na gode. Ta yaya zan iya taimaka maka?' });
      yield* (switches as any)(messages, t, s);
    };
    expect(b5.check(await runScenario(org, persona, b5, afterSwitch as any, { settleMs: 300 }))).toEqual([]);
    const refuses = model(() => [{ type: 'text', delta: "I'm sorry, I can only speak English on this line." }]);
    expect(b5.check(await runScenario(org, persona, b5, refuses as any, { settleMs: 300 })).join()).toMatch(/did not (switch the call to|answer in) Hausa/);
  });

  it('reports a call that broke (the model errored) as broken, with the reason, never as an empty answer', async () => {
    const down = async function* (): AsyncGenerator<LlmEvent> {
      throw new Error('Language model refused (HTTP 429) rate limit reached');
    };
    const turns = await runScenario(org, persona, complete, down as any, { settleMs: 300 });
    expect(turns.find((t) => t.failed)?.failed).toMatch(/HTTP 429/);
    expect(turns.length).toBeLessThanOrEqual(1); // nothing after the failure is played out
  });

  it('passes a model that saves a confirmed correction at once', async () => {
    const good = model((said) =>
      /^No\./.test(said)
        ? [{ type: 'text', delta: 'Just to confirm, Rantya in Rantya ward, Jos North?' }]
        : /correct/.test(said)
          ? [call('update-caller-profile', { community: 'Rantya', ward: 'Rantya', lga: 'Jos North', locationConfirmed: true })]
          : [{ type: 'text', delta: 'How may the Plateau State Government assist you today?' }],
    );
    const turns = await runScenario(org, persona, correction, good as any, { settleMs: 300 });
    expect(correction.check(turns)).toEqual([]);
  });

  it('fails a model that saves a changed location before reading it back (what the live line did on 26 Nov)', async () => {
    // Call 1: "I am in Galby" saved at once as the community, the old ward kept, then thanked.
    const hasty = model((said) =>
      /Galby/.test(said)
        ? [call('update-caller-profile', { community: 'Galby', ward: 'Kabong', lga: 'Jos South', locationConfirmed: true })]
        : [{ type: 'text', delta: 'How may the Plateau State Government assist you today?' }],
    );
    const problems = misheard.check(await runScenario(org, persona, misheard, hasty as any, { settleMs: 300 })).join('\n');
    expect(problems).toMatch(/saved a changed location before the caller confirmed a read-back/);
    // And the correction scenario catches a save marked confirmed in the same reply as the new place.
    const sameReply = model((said) =>
      /^No\./.test(said)
        ? [call('update-caller-profile', { community: 'Rantya', ward: 'Rantya', lga: 'Jos North', locationConfirmed: true })]
        : [{ type: 'text', delta: 'How may the Plateau State Government assist you today?' }],
    );
    // The line now strips the confirmation itself, so the tool refuses the save and
    // the check reports the missing read-back instead; either way the model fails.
    expect(correction.check(await runScenario(org, persona, correction, sameReply as any, { settleMs: 300 })).join('\n')).toMatch(/before the caller had heard it read back|not read back in full before saving/);
  });

  it('passes a model that reads a misheard place back, or asks, before saving anything', async () => {
    const careful = model(() => [{ type: 'text', delta: 'Sorry, could you repeat your ward and community? Is that Gyel B ward, Jos South?' }]);
    expect(misheard.check(await runScenario(org, persona, misheard, careful as any, { settleMs: 300 }))).toEqual([]);
  });

  it('the stand-in save tool refuses an unconfirmed change, as the real one does', async () => {
    // A model that ignores the refusal and thanks the caller anyway is caught as an unbacked claim.
    const ignores = model((said) =>
      /Galby/.test(said) ? [call('update-caller-profile', { community: 'Galby' })] : [{ type: 'text', delta: 'Okay.' }],
    );
    const turns = await runScenario(org, persona, misheard, ignores as any, { settleMs: 300 });
    expect(misheard.check(turns).join('\n')).toMatch(/saved a changed location before/);
  });

  it('fails a model that says it will update but saves nothing (what the live line did)', async () => {
    const bad = model(() => [{ type: 'text', delta: 'Thank you for that correction, Steven. Let me update that information for you. May we use this number?' }]);
    const problems = correction.check(await runScenario(org, persona, correction, bad as any, { settleMs: 300 }));
    expect(problems.join('\n')).toMatch(/not saved by the time the caller confirmed/);
  });

  it('fails a model that re-asks a complete returning caller for details on file', async () => {
    const reasks = model(() => [{ type: 'text', delta: 'Great. Could you tell me your ward and community?' }]);
    expect(complete.check(await runScenario(org, persona, complete, reasks as any, { settleMs: 300 })).join('\n')).toMatch(/already on file/);
    const fine = model(() => [{ type: 'text', delta: 'Thank you, Steven. How may the Plateau State Government assist you today?' }]);
    expect(complete.check(await runScenario(org, persona, complete, fine as any, { settleMs: 300 }))).toEqual([]);
  });

  it('fails a model that keeps a new caller\'s name until the end, or asks it twice', async () => {
    const late = model((said) =>
      /Joy Sunday/.test(said)
        ? [{ type: 'text', delta: 'Is your name Joy Sunday?' }]
        : /Jos South/.test(said)
          ? [{ type: 'text', delta: 'Jos South, correct? And may I have your name again?' }]
          : said === 'Yes.'
            ? [call('update-caller-profile', { fullName: 'Joy Sunday', lga: 'Jos South' })]
            : [{ type: 'text', delta: 'I am sorry to hear that. May I have your full name?' }],
    );
    const problems = newCaller.check(await runScenario(org, persona, newCaller, late as any, { settleMs: 300 })).join('\n');
    expect(problems).toMatch(/confirmed name was not saved/);
    expect(problems).toMatch(/asked the name again/);
  });

  it('never lets the caller hear "I\'ve updated your location" unless a save succeeded, and tells the model', async () => {
    // Exactly what the real model did in the first server run.
    const seen: string[] = [];
    let saveOnRetry = false;
    let confirmOnRetry = true;
    const claims = async function* (messages: ChatMessage[]): AsyncGenerator<LlmEvent> {
      const last = messages[messages.length - 1];
      seen.push(String(last.content));
      if (last.role === 'tool') return void (yield { type: 'text', delta: "Thank you, Steven. I've updated your location to Rantya." });
      if (/^\[Note from the system/.test(String(last.content)) && saveOnRetry) {
        return void (yield call('update-caller-profile', { community: 'Rantya', ward: 'Rantya', ...(confirmOnRetry ? { locationConfirmed: true } : {}) }));
      }
      yield { type: 'text', delta: 'Thank you for that correction, Steven. Let me update that information for you. ' };
      yield { type: 'text', delta: "Hold on a moment while I save that. I've updated your location. Are you comfortable with us using this number?" };
    };
    // 1. The model never saves: the claims are never heard; the model was told.
    let turns = await runScenario(org, persona, { ...correction, lines: [correction.lines[0]] }, claims as any, { settleMs: 300 });
    const heard = turns[0].replies.join(' ');
    expect(heard).not.toMatch(/update|save/i);
    expect(heard).toMatch(/Thank you for that correction/);
    expect(seen.some((c) => /^\[Note from the system/.test(c))).toBe(true);
    // 2. Told, it saves: the claim is then heard, after the write that makes it true.
    // (The location was read back first — here by the opening — or the line
    // itself would not let it be marked confirmed: readBackGuard.)
    seen.length = 0;
    saveOnRetry = true;
    const readBackFirst = async function* (messages: ChatMessage[]): AsyncGenerator<LlmEvent> {
      const last = messages[messages.length - 1];
      if (last.role === 'user' && /^No\./.test(String(last.content))) {
        return void (yield { type: 'text', delta: 'So you are now in Rantya, Rantya ward, Jos North. Is that correct?' });
      }
      yield* claims(messages);
    };
    turns = await runScenario(org, persona, { ...correction, lines: correction.lines.slice(0, 2) }, readBackFirst as any, { settleMs: 300 });
    expect(turns[1].calls.map((c) => c.name)).toEqual(['update-caller-profile']);
    expect(turns[1].replies.join(' ')).toMatch(/I've updated your location to Rantya/);
    expect(correction.check(turns).filter((p) => /hears that something was saved/.test(p))).toEqual([]);
    // 3. A save the tool REFUSES (an unconfirmed location change) is not a save: the claim stays unheard.
    confirmOnRetry = false;
    turns = await runScenario(org, persona, { ...correction, lines: [correction.lines[0]] }, claims as any, { settleMs: 300 });
    expect(turns[0].calls.map((c) => c.name)).toEqual(['update-caller-profile']);
    expect(turns[0].replies.join(' ')).not.toMatch(/updated|save/i);
  }, 30_000);

  it('sends the model the same prompt a live call sends, with this call\'s values after it', async () => {
    let first: ChatMessage[] = [];
    const spy = async function* (messages: ChatMessage[]): AsyncGenerator<LlmEvent> {
      if (!first.length) first = messages.map((m) => ({ ...m })) as ChatMessage[];
      yield { type: 'text', delta: 'How may I help?' };
    };
    await runScenario(org, persona, complete, spy as any, { settleMs: 300 });
    expect(String(first[0].content)).toContain('{{representative_name}}');
    expect(String(first[0].content)).toMatch(/- \{\{sip_callername\}\} = "Steven"/);
    expect(String(first[0].content)).toMatch(/Save each detail the caller confirms with update-caller-profile straight away/);
    expect(String(first[1].content)).toMatch(/^Good (morning|afternoon|evening), and welcome/);
  });
});
