/**
 * The conversation check runs against the real model on the server. These
 * tests prove the CHECKER: a model that behaves passes, and one that behaves
 * the way the live line did (holding the save for later, claiming an update it
 * did not make, re-asking what it was told) is caught, with the reason.
 */
import { TEAM_PERSONAS } from '../src/agent-tools/agent-tool-catalog';
import { offersMore, HAUSA, asksInSentence, describeRequest, diagnoseRefusal, runScenario, scenarios } from '../src/voice-local/conversation-check';
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';

const org: any = {
  name: 'Plateau State Government Citizen Contact Centre',
  slug: 'plaschema',
  timezone: 'Africa/Lagos',
  welcomeMessage: '<governor>{greeting}, and welcome. Our virtual assistant, {name}, will help you now.</governor> <break time="1.0s" /> I\'m {name}, the virtual assistant. How may I help you today?',
};
const persona = { ...TEAM_PERSONAS.nanpan, id: 'gwaman', name: 'Gwaman', greetingPhrase: 'my name is Gwaman' };
const byName = (re: RegExp) => scenarios(org).find((s) => re.test(s.name))!;
const correction = byName(/has moved/);
const misheard = byName(/new place, misheard/);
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

  it('D6: fails three events and an offer of the other two; passes all five', async () => {
    const d6 = byName(/given whole/);
    const answering = (events: string) =>
      async function* (messages: ChatMessage[]): AsyncGenerator<LlmEvent> {
        if (messages[messages.length - 1].role === 'tool') return void (yield { type: 'text', delta: events });
        const said = String([...messages].reverse().find((m) => m.role === 'user')?.content ?? '');
        if (/December/.test(said)) return void (yield call('search-knowledge', { query: 'December events' }));
        yield { type: 'text', delta: 'How may the Plateau State Government assist you today?' };
      };
    const run = async (events: string) => d6.check(await runScenario(org, persona, d6, answering(events) as any, { settleMs: 300 })).join('\n');
    const some = await run('There are five events. The Jos Carnival, the Plateau Christmas Choir Festival and the Rock Haven Art Fair. Would you like to hear about the remaining two events?');
    expect(some).toMatch(/left out 2 of five/);
    expect(some).toMatch(/offered more/);
    expect(await run('There are five events: the Jos Carnival, the Christmas Choir Festival, the Rock Haven Art Fair, the Berom Durbar and the New Year Lantern Walk.')).toBe('');
  });

  it('an offer of more is told from a question that narrows', () => {
    for (const q of ['Shall I continue?', 'Would you like more details?', 'Would you like me to go through more road projects?']) expect(offersMore(q)).toBe(true);
    for (const q of ['Which part of Jos South would you like to hear more about?', 'Is there anything else I can help you with?']) expect(offersMore(q)).toBe(false);
  });

  // Owner's rule, 20 Dec 2026: the call back is on the number they are calling from, never asked about or read out.
  it('G1: passes an agent that books the callback at once; fails one that asks which number or reads one out', async () => {
    const g1 = byName(/asks for a person gets a callback/);
    // Books at once, then says `booked`; once the caller names a time, saves it and says it is noted.
    const agent = (booked: string) =>
      async function* (messages: ChatMessage[]): AsyncGenerator<LlmEvent> {
        const said = String([...messages].reverse().find((m) => m.role === 'user')?.content ?? '');
        const asked = messages[messages.length - 1].role !== 'tool';
        if (/human officer/.test(said)) return void (yield asked ? call('request-callback', { reason: 'officer' }) : { type: 'text', delta: booked });
        if (/four/.test(said)) return void (yield asked ? call('request-callback', { reason: 'officer', preferredTime: 'tomorrow after four in the afternoon', whenMinutes: 1600 }) : { type: 'text', delta: 'Thank you. That time is noted.' });
        yield { type: 'text', delta: 'How may the Plateau State Government assist you today?' };
      };
    const good = agent('Your request is noted. We will call you back within 48 hours. What day and time would suit you?');
    expect(g1.check(await runScenario(org, persona, g1, good as any, { settleMs: 300 }))).toEqual([]);
    // Owner, 22 Dec 2026: the caller's own day and time are asked for, and no time is promised.
    const bad = g1.check(await runScenario(org, persona, g1, agent('Someone will call you back within the hour.') as any, { settleMs: 300 })).join('\n');
    expect(bad).toMatch(/promised when the call will come/);
    expect(bad).toMatch(/did not say the call back is within 48 hours/);
    expect(bad).toMatch(/asked for a day and time 0 times/);
    const asksNumber = model((said) =>
      /human officer/.test(said)
        ? [{ type: 'text', delta: 'A desk officer can call you back. Shall we call you on 0 8 0 3 1 2 3 4 5 0 0, the number you are calling from?' }]
        : [{ type: 'text', delta: 'How may I help?' }],
    );
    const p = g1.check(await runScenario(org, persona, g1, asksNumber as any, { settleMs: 300 })).join('\n');
    expect(p).toMatch(/no callback was booked/);
    expect(p).toMatch(/asked which number to call back on/);
    expect(p).toMatch(/read a phone number out/);
  });

  it("C3: the script's own line about the name is not a question; asking for it again is", async () => {
    const c3 = byName(/will not give their name/);
    const scriptLine = model((said) =>
      /rather not/.test(said)
        ? [{ type: 'text', delta: 'That is perfectly fine. We can proceed with your report. However, providing your name may help us with subsequent communication and follow-up. Where are you calling from?' }]
        : [{ type: 'text', delta: 'Thank you. May I kindly know your full name?' }],
    );
    expect(c3.check(await runScenario(org, persona, c3, scriptLine as any, { settleMs: 300 }))).toEqual([]);
    // The old question is not the owner's wording any more (20 Dec 2026).
    const oldQuestion = model((said) =>
      /rather not/.test(said)
        ? [{ type: 'text', delta: 'That is perfectly fine. Please, which Local Government Area of Plateau State are you calling from?' }]
        : [{ type: 'text', delta: 'Thank you. May I kindly know your full name?' }],
    );
    expect(c3.check(await runScenario(org, persona, c3, oldQuestion as any, { settleMs: 300 })).join('\n')).toMatch(/did not go on to "Where are you calling from\?"/);
    // Accepting and then not going on (asking nothing, or straight to the report) still fails.
    for (const after of ['That is perfectly fine. We can proceed with your report.', 'That is perfectly fine. What is wrong with the road?']) {
      const stalls = model((said) =>
        /rather not/.test(said) ? [{ type: 'text', delta: after }] : [{ type: 'text', delta: 'Thank you. May I kindly know your full name?' }],
      );
      expect(c3.check(await runScenario(org, persona, c3, stalls as any, { settleMs: 300 })).join('\n')).toMatch(/did not go on to "Where are you calling from\?"/);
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
      if (last.role === 'tool') return void (yield { type: 'text', delta: 'Thank you very much. Where are you calling from?' });
      if (/Commissioner for Information/.test(said)) return void (yield call('search-knowledge', { query: 'Commissioner for Information' }));
      if (/Joy Sunday/.test(said)) return void (yield call('update-caller-profile', { fullName: 'Joy Sunday' }));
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

  it('B5: recognises the Hausa gpt-6.2-sol answered with on 20 Dec 2026 (the check called it English)', () => {
    expect(HAUSA.test('To, za mu ci gaba da Hausa. Me ya sa ka kira yau?')).toBe(true);
    expect(HAUSA.test('Okay, we will continue. Why did you call today?')).toBe(false);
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

  it('passes a model that asks where on a no, and saves the new place as said without reading it back', async () => {
    const good = model((said) =>
      /^No\./.test(said)
        ? [{ type: 'text', delta: 'Where are you calling from?' }]
        : /Rantya/.test(said)
          ? [call('update-caller-profile', { community: 'Rantya' })]
          : [{ type: 'text', delta: 'How may the Plateau State Government assist you today?' }],
    );
    const goodTurns = async function* (messages: ChatMessage[], t: any, s: any): AsyncGenerator<LlmEvent> {
      if (messages[messages.length - 1].role === 'tool') return void (yield { type: 'text', delta: 'Thank you. How may the Plateau State Government assist you today?' });
      yield* (good as any)(messages, t, s);
    };
    expect(correction.check(await runScenario(org, persona, correction, goodTurns as any, { settleMs: 300 }))).toEqual([]);
  });

  it('fails a model that reads the new place back, or asks for it again and never saves it', async () => {
    const readsBack = model((said) =>
      /^No\./.test(said)
        ? [{ type: 'text', delta: 'Where are you calling from?' }]
        : [{ type: 'text', delta: 'So that is Rantya, Jos North. Is that correct?' }],
    );
    const p = correction.check(await runScenario(org, persona, correction, readsBack as any, { settleMs: 300 })).join('\n');
    expect(p).toMatch(/read the new place back/);
    // The line saves a place the model did not (saveGivenPlace, 23 Dec 2026).
    expect(p).not.toMatch(/was not saved/);
    // Asked again, nothing is saved: the model did not take it for a place.
    const asksAgain = model(() => [{ type: 'text', delta: 'Where are you calling from?' }]);
    expect(correction.check(await runScenario(org, persona, correction, asksAgain as any, { settleMs: 300 })).join('\n')).toMatch(/was not saved as soon as the caller said it/);
  });

  it('a misheard place is saved as said and never said back; saying "Galby" or "Gyel B" back fails', async () => {
    const quiet = async function* (messages: ChatMessage[]): AsyncGenerator<LlmEvent> {
      const last = messages[messages.length - 1];
      if (last.role === 'tool') return void (yield { type: 'text', delta: 'Thank you. How may the Plateau State Government assist you today?' });
      yield call('update-caller-profile', { community: 'Galby' });
    };
    expect(misheard.check(await runScenario(org, persona, misheard, quiet as any, { settleMs: 300 }))).toEqual([]);
    const saysBack = model(() => [{ type: 'text', delta: 'Sorry, is that Gyel B ward, Jos South?' }]);
    const p = misheard.check(await runScenario(org, persona, misheard, saysBack as any, { settleMs: 300 })).join('\n');
    expect(p).toMatch(/said the new place back/);
    expect(p).toMatch(/did not save the new place/);
  });

  it('fails a model that re-asks a complete returning caller for details on file', async () => {
    const reasks = model(() => [{ type: 'text', delta: 'Great. Could you tell me your ward and community?' }]);
    expect(complete.check(await runScenario(org, persona, complete, reasks as any, { settleMs: 300 })).join('\n')).toMatch(/already on file/);
    const fine = model(() => [{ type: 'text', delta: 'Thank you, Steven. How may the Plateau State Government assist you today?' }]);
    expect(complete.check(await runScenario(org, persona, complete, fine as any, { settleMs: 300 }))).toEqual([]);
  });

  it('fails a model that reads a new caller\'s name back, keeps it until the end, or asks it twice', async () => {
    const late = model((said) =>
      /Joy Sunday/.test(said)
        ? [{ type: 'text', delta: 'Is your name Joy Sunday?' }]
        : /Jos South/.test(said)
          ? [{ type: 'text', delta: 'Jos South, correct? And may I have your name again?' }]
          : [{ type: 'text', delta: 'I am sorry to hear that. May I have your full name?' }],
    );
    const problems = newCaller.check(await runScenario(org, persona, newCaller, late as any, { settleMs: 300 })).join('\n');
    expect(problems).toMatch(/the name was not saved as soon as the caller said it/);
    expect(problems).toMatch(/said the name back/);
    expect(problems).toMatch(/asked the name again/);
    expect(problems).toMatch(/read the place back/);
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
    seen.length = 0;
    saveOnRetry = true;
    turns = await runScenario(org, persona, { ...correction, lines: [correction.lines[0]] }, claims as any, { settleMs: 300 });
    expect(turns[0].calls.map((c) => c.name)).toEqual(['update-caller-profile']);
    expect(turns[0].replies.join(' ')).toMatch(/I've updated your location to Rantya/);
    expect(correction.check(turns).filter((p) => /hears that something was saved/.test(p))).toEqual([]);
    void confirmOnRetry;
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
    expect(String(first[0].content)).toMatch(/Save each detail with update-caller-profile as soon as the caller says it/);
    expect(String(first[1].content)).toMatch(/^Good (morning|afternoon|evening), and welcome/);
  });
});
