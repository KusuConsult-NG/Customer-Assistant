/**
 * 22 Dec 2026 (owner): the caller was asked their language, gave no answer, and was asked their full name. Any words
 * the line heard counted as an answer: a stray word after the question, or voices heard during the greeting.
 */
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { LANGUAGE_QUESTION } from '../src/voice-local/call-setup';
import { VoiceSession } from '../src/voice-local/voice-session';

jest.setTimeout(30_000);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const NAME = 'To get started, may I kindly know your full name?';

async function call(early: string[], late: string[], greeting = 'This call is recorded.', welcome = NAME) {
  const requests: ChatMessage[][] = [];
  let stt: any = null;
  let clock = 0;
  const s = new VoiceSession(
    {
      sendAudio: () => undefined, close: () => undefined,
      stt: async (ev: any) => ((stt = ev), { send: () => undefined, close: () => undefined }),
      assistantVoice: new CachedSpeech({ name: 't', voice: 'v', synthesize: async (t: string) => Buffer.alloc(t === greeting ? 16_000 : 640, 9) } as any, null),
      governorVoice: null,
      llm: async function* (m: ChatMessage[]): AsyncGenerator<LlmEvent> {
        requests.push(m.map((x) => ({ ...x })) as ChatMessage[]);
        yield { type: 'text', delta: 'Which road is it?' };
      },
      tools: [], runTool: async () => ({ ok: true }), log: () => undefined,
      now: () => Date.now() + clock,
    } as any,
    { systemPrompt: 'test', opening: `${greeting} ${LANGUAGE_QUESTION}`, personal: [], askLanguage: true, welcome } as any,
  );
  await s.start();
  await wait(200);
  for (const w of early) stt.onFinal(w, true);
  await wait(3_000);
  for (const w of late) { stt.onFinal(w, true); await wait(2_500); }
  const said = s.transcript.filter((t) => t.role === 'agent').slice(1).map((t) => t.message);
  return { s, said, requests, skip: (ms: number) => (clock += ms), agent: () => s.transcript.filter((t) => t.role === 'agent').slice(1).map((t) => t.message) };
}

it.each(['You.', 'The one.', 'Yes.', 'Come and eat.', 'I will see you at the market tomorrow.', 'I want to report a bad road.'])('a stray "%s" is asked the language again, not their name', async (w) => {
  const r = await call([], [w]);
  expect(r.said).toEqual([LANGUAGE_QUESTION]);
  expect(r.requests).toHaveLength(0);
  await r.s.finish('completed');
});
it('is asked twice more, then helped in the language they are speaking, never trapped', async () => {
  const r = await call([], ['The one.', 'I will see you at the market.', 'I want to report a bad road.']);
  expect(r.said).toEqual([LANGUAGE_QUESTION, LANGUAGE_QUESTION, 'Which road is it?']);
  await r.s.finish('completed');
});
it('voices during the greeting are not an answer: the line waits for the language', async () => {
  const r = await call(['I will see you at the market tomorrow.'], []);
  expect(r.said).toEqual([]);
  expect(r.requests).toHaveLength(0);
  await r.s.finish('completed');
});
it('a reason given during the greeting is not lost: the model has it for its first reply', async () => {
  const r = await call(['I want to report a bad road in Bukuru.'], ['English.', 'My name is Joy Sunday, from Bukuru.']);
  expect(r.said).toEqual([NAME, 'Which road is it?']);
  expect(r.requests).toHaveLength(1);
  expect(JSON.stringify(r.requests[0])).toMatch(/bad road in Bukuru/);
  await r.s.finish('completed');
});
it.each([[['Please help, there is a fire in my house!'], []], [[], ['Fire! Help!']], [[], ['My mother cannot breathe.']]])('distress is answered at once: %j %j', async (early, late) => {
  const r = await call(early as string[], late as string[]);
  expect(r.requests).toHaveLength(1);
  await r.s.finish('completed');
});
it('a request made instead of a choice is not lost either', async () => {
  const r = await call([], ['I want to report a bad road in Bukuru.', 'English.', 'Yes, I am.'], undefined, 'Welcome back. Are you still calling from Jos?');
  expect(r.said).toEqual([LANGUAGE_QUESTION, 'Welcome back. Are you still calling from Jos?', 'Which road is it?']);
  expect(JSON.stringify(r.requests[0])).toMatch(/bad road in Bukuru/);
  await r.s.finish('completed');
});
it('and a returning caller is not asked for it again', async () => {
  const r = await call(['I want to report a bad road in Bukuru.'], ['English.', 'Yes, I am.'], undefined, 'Welcome back. Are you still calling from Jos?');
  expect(r.said).toEqual(['Welcome back. Are you still calling from Jos?', 'Which road is it?']);
  await r.s.finish('completed');
});
it('silence: the language is asked again before "are you still there?"', async () => {
  const r = await call([], []);
  r.skip(13_000); await wait(1_500);
  expect(r.agent()).toEqual([LANGUAGE_QUESTION]);
  r.skip(13_000); await wait(1_500);
  expect(r.agent()[1]).toMatch(/are you still there/);
  expect(r.requests).toHaveLength(0);
  await r.s.finish('completed');
});
