/**
 * A report must not be lost at the goodbye (22 Dec 2026). The agent asked "Is
 * there anything else you'd like us to include in the report?", the caller
 * said "No, nothing else.", and the line's own goodbye shortcut took that as
 * the end of the call: farewell, hang-up, nothing registered.
 */
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { BEFORE_YOU_GO_LINES } from '../src/voice-local/fillers';
import { callerIsLeaving, refusesTheReport, reportUnregistered, VoiceSession } from '../src/voice-local/voice-session';

jest.setTimeout(30_000);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('"No" to a question about the report is not a goodbye', () => {
  it.each([
    "Understood. Is there anything else you'd like us to include in the report?",
    "Is there anything else you'd like me to add?",
    'Is there any other thing you want to mention about the borehole?',
    'Is there anything else you would like us to know?',
    'Anything else wey you wan make we put for the report?',
    'Akwai wani abu kuma da kake so mu saka a rahoton?',
  ])('%s', (agent) => {
    expect(callerIsLeaving('No, nothing else.', agent)).toBe(false);
  });
  it.each([
    'Your report has been registered. Is there anything else I can assist you with today, or may I go ahead and end the call?',
    'Is there anything else I can assist you with today?',
    'How else may I help you today?',
  ])('still a goodbye after: %s', (agent) => {
    expect(callerIsLeaving("No, that's all.", agent)).toBe(true);
  });
});

const agent = (content: string): ChatMessage => ({ role: 'assistant', content }) as ChatMessage;
const caller = (content: string): ChatMessage => ({ role: 'user', content }) as ChatMessage;
const ran = (name: string, ok: boolean): ChatMessage[] => [
  { role: 'assistant', content: null, tool_calls: [{ id: `c-${name}`, type: 'function', function: { name, arguments: '{}' } }] } as any,
  { role: 'tool', tool_call_id: `c-${name}`, content: JSON.stringify({ ok, message: 'x' }) } as any,
];

describe('whether a report is being taken and is not registered yet', () => {
  const taking = [caller('The borehole is broken.'), agent('Has this matter previously been reported to any government office?'), caller('No.')];
  it('once the agent has asked its report questions', () => {
    expect(reportUnregistered(taking)).toBe(true);
    expect(reportUnregistered([agent('Is there any additional information, evidence or detail you would like us to include in your report?')])).toBe(true);
    expect(reportUnregistered([agent('Is that an accurate summary of your complaint?')])).toBe(true);
  });
  it('not after it was registered, or a callback was booked', () => {
    expect(reportUnregistered([...taking, ...ran('create-ticket', true), agent('Your report has now been registered.')])).toBe(false);
    expect(reportUnregistered([...taking, ...ran('request-callback', true)])).toBe(false);
  });
  it('still, when registering it failed', () => {
    expect(reportUnregistered([...taking, ...ran('create-ticket', false)])).toBe(true);
  });
  it('not on a call that only asks for information', () => {
    expect(reportUnregistered([caller('Who is the Commissioner for Health?'), agent('The Commissioner is Dr. X. Is there anything else I can assist you with today?')])).toBe(false);
  });
});

// The agent's own sentences on real-model Hausa and Pidgin report calls, 22 Dec 2026.
describe('a report being taken in Hausa or Pidgin', () => {
  it.each([
    'An taɓa kai rahoton matsalar rijiyar ga wani ofishin gwamnati?',
    'Ka taɓa kai rahoton matsalar ga wani ofishin gwamnati?',
    'An riga an kai rahoton lalacewar rijiyar ga wani ofishin gwamnati?',
    'Wane ofishin gwamnati aka kai wa rahoton?',
    'To, na fahimta. Akwai wani ƙarin bayani ko wata shaida da kake so mu haɗa da rahoton?',
    'Akwai wani ƙarin bayani ko wata shaida da kake so mu saka a rahoton?',
    'Bari in taƙaita rahotonka. Rijiyar ta lalace tun mako biyu. Shin bayanin nan daidai ne?',
    'Ga abin da ka bayar da rahoto a kai. Rijiyar ta lalace. Wannan bayani daidai ne?',
    'Matsalar ta shafi al\'umma baki ɗaya. Na fahimci rahotonka daidai?',
    'Una don report this matter to any government office before?',
    'Abeg, una don tell any government office about the borehole before?',
    'Any other detail or evidence wey you want make we put for the report?',
    'Make I read wetin you report. The borehole don spoil. Everything wey I read back so, e correct?',
  ])('%s', (said) => expect(reportUnregistered([agent(said)])).toBe(true));
  it.each([
    'Barka da sake dawowa, Steven. Har yanzu daga Rantya kake kira?',
    'Akwai wani abu kuma da zan iya taimaka maka da shi?',
    'Kwamishinan Lafiya shi ne Dr. X. Ofishin gwamnati yana Jos.',
    'Welcome back, Steven. You still dey call from Rantya?',
    'Anything else wey I fit help you with today?',
  ])('not: %s', (said) => expect(reportUnregistered([agent(said)])).toBe(false));
});

describe('whether the caller refuses the report', () => {
  it.each(["A'a, a bar shi.", 'Kar a rubuta rahoton, sai an jima.', 'Na fasa, na gode.', 'Abeg leave am, bye.', 'No, forget it.', "Don't register it, bye.", 'Leave it, thank you.', 'Never mind. Bye.'])('refuses: %s', (w) => expect(refusesTheReport(w)).toBe(true));
  it.each(['No. Thank you, bye.', "I don't know. Bye.", 'No, nothing else.', "A'a, na gode, sai an jima."])('does not: %s', (w) => expect(refusesTheReport(w)).toBe(false));
});

describe('on a call', () => {
  async function call(reply: (m: ChatMessage[], n: number) => LlmEvent[]) {
    const logs: Array<{ event: string; data?: any }> = [];
    const requests: ChatMessage[][] = [];
    let stt: any = null;
    const s = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev) => ((stt = ev), { send: () => undefined, close: () => undefined }),
        assistantVoice: new CachedSpeech({ name: 'test', voice: 'v', synthesize: async () => Buffer.alloc(320) } as any, null),
        governorVoice: null,
        llm: async function* (m: ChatMessage[]): AsyncGenerator<LlmEvent> {
          requests.push(m.map((x) => ({ ...x })) as ChatMessage[]);
          for (const e of reply(m, requests.length)) yield e;
        },
        tools: [],
        runTool: async () => ({ ok: true }),
        log: (event, data) => logs.push({ event, data }),
      },
      { systemPrompt: 'test', opening: 'Hello.', personal: [] },
    );
    await s.start();
    await wait(300);
    const say = async (t: string) => {
      stt.onFinal(t, true);
      await wait(900);
    };
    return { s, say, requests, saw: (e: string) => logs.some((l) => l.event === e) };
  }
  const text = (delta: string): LlmEvent[] => [{ type: 'text', delta }];
  const endCall: LlmEvent[] = [{ type: 'tool_calls', calls: [{ id: 'end', type: 'function', function: { name: 'end_call', arguments: '{}' } }] } as any];

  it('"No, nothing else." goes to the model, which reads the summary back', async () => {
    const t = await call((_m, n) => text(n === 1 ? "Is there anything else you'd like us to include in the report?" : 'Is that an accurate summary of your complaint?'));
    await t.say('The borehole in Rantya is broken.');
    await t.say('No, nothing else.');
    expect(t.saw('voice_local_caller_goodbye')).toBe(false);
    expect(t.requests).toHaveLength(2);
    expect(t.s.outcome).toBeFalsy();
    await t.s.finish('completed');
  });

  it('a goodbye in the middle of a report: the line asks once, with no model call, and a no ends the call', async () => {
    const t = await call(() => text('Has this matter previously been reported to any government office?'));
    await t.say('The borehole in Rantya is broken.');
    await t.say('No. Thank you, bye.');
    expect(t.saw('voice_local_goodbye_report_open')).toBe(true);
    expect(t.saw('voice_local_caller_goodbye')).toBe(false);
    expect(t.requests).toHaveLength(1);
    expect(t.s.transcript.at(-1)!.message).toBe(BEFORE_YOU_GO_LINES.en);
    expect(t.s.outcome).toBeFalsy();
    await t.s.finish('completed');
  });

  it.each([
    ['ha', 'An taɓa kai rahoton matsalar ga wani ofishin gwamnati?', "A'a. Na gode, sai an jima."],
    ['pcm', 'Una don report this matter to any government office before?', 'No. Thank you, bye-bye.'],
  ] as const)('in %s the line asks the approved question in that language', async (lang, question, bye) => {
    const t = await call(() => text(question));
    (t.s as any).activeLanguage = lang;
    await t.say('The borehole in Rantya is broken.');
    await t.say(bye);
    expect(t.s.transcript.at(-1)!.message).toBe(BEFORE_YOU_GO_LINES[lang]);
    expect(t.requests).toHaveLength(1);
    expect(t.s.outcome).toBeFalsy();
    await t.s.finish('completed');
  });

  it('a caller who does not want the report made is not held', async () => {
    const t = await call((_m, n) => (n === 1 ? text('Has this matter previously been reported to any government office?') : endCall));
    await t.say('The borehole in Rantya is broken.');
    await t.say('No, forget it, please do not register anything. Bye.');
    await wait(2_500);
    expect(t.saw('voice_local_goodbye_report_open')).toBe(false);
    expect(t.saw('voice_local_end_call_report_open')).toBe(false);
    expect(t.s.outcome).toBe('completed');
  });

  it('the model ending the call on an unregistered report is stopped once, and told to register it', async () => {
    const t = await call((m, n) => {
      if (n === 1) return text('Has this matter previously been reported to any government office?');
      if (n === 2) return endCall;
      return m[m.length - 1].role === 'tool' ? text('Before you go, is this summary accurate?') : endCall;
    });
    await t.say('The borehole in Rantya is broken.');
    await t.say('No, it has not been reported before.');
    expect(t.saw('voice_local_end_call_report_open')).toBe(true);
    expect(String(t.requests[2].at(-1)!.content)).toMatch(/not registered/i);
    expect(t.s.outcome).toBeFalsy();
    // A caller who does not want it registered is let go.
    await t.say('Leave it, I do not want it registered.');
    await wait(2_500);
    expect(t.s.outcome).toBe('completed');
  });
});
