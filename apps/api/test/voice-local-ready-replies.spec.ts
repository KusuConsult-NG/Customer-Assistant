/**
 * Replies the line gives itself, without the model (22 Dec 2026, owner: spend less on OpenAI). Only where there is
 * one right reply: "Can you hear me?", and a plain yes to "Are you still calling from …?". Anything more is the model's.
 */
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { assistantStaticLines, scriptLines } from '../src/voice-local/prerender';
import { pronounced } from '../src/voice-local/pronounce';
import { readyReply, VoiceSession } from '../src/voice-local/voice-session';

jest.setTimeout(20_000);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PLACE = 'Welcome back, Steven. Are you still calling from Jos?';
const HELP = 'Thank you for confirming that. Now, how may the Plateau State Government assist you today?';

describe('a plain yes to the place on file', () => {
  it.each(['Yes.', 'Yes, I am.', 'Yeah.', 'Yes, still.', "Yes, I'm still in Jos.", 'Yes, I am still calling from Jos.', 'Yes please.', "That's right."])('%s', (w) =>
    expect(readyReply(w, PLACE)?.text).toBe(HELP));
  it.each(['No.', "Yes, but I'm in Bukuru now.", 'Yes, I want to report a bad road.', 'Yes, I am in Rantya.', 'I am in Jos', 'Yes, what about the water project?'])('is left to the model: %s', (w) =>
    expect(readyReply(w, PLACE)).toBeNull());
  it('only right after that question', () => expect(readyReply('Yes.', 'Shall I register it now?')).toBeNull());
});

describe('"Can you hear me?"', () => {
  it.each(['Can you hear me?', 'Hello, can you hear me?', 'Hello? Hello? Are you there?', 'Can you hear me now?', 'Are you hearing me?'])('%s', (w) =>
    expect(readyReply(w, 'Thank you. Where are you calling from?')?.text).toBe('Yes, I can hear you clearly. Where are you calling from?'));
  it('with nothing asked, invites them on', () =>
    expect(readyReply('Can you hear me?', 'I have noted that.')?.text).toBe('Yes, I can hear you clearly. Please go ahead.'));
  it('"Hello?" alone: the question they missed, or the model when nothing was asked (audit of 22 Dec 2026)', () => {
    expect(readyReply('Hello?', 'Where are you calling from?')?.text).toBe('Yes, I can hear you clearly. Where are you calling from?');
    expect(readyReply('Hello?', 'The Commissioner for Health is in Jos.')).toBeNull();
  });
  it.each(['Can you hear me? I want to report a fire.', 'Can you help me?'])('is left to the model: %s', (w) =>
    expect(readyReply(w, 'Where are you calling from?')).toBeNull());
});

it('the words play from disk', () => {
  const disk = [...assistantStaticLines({ name: 'Plateau State Government', slug: 'plateau-state-government', welcomeMessage: 'Hi.' } as any), ...scriptLines()];
  for (const l of ['Thank you for confirming that.', 'Now, how may the Plateau State Government assist you today?', 'Yes, I can hear you clearly.', 'Please go ahead.']) expect(disk).toContain(pronounced(l));
});

describe('on a call', () => {
  async function call(words: string[], env?: string) {
    if (env) process.env.LOCAL_VOICE_READY_REPLIES = env;
    const requests: ChatMessage[][] = [];
    let stt: any = null;
    const s = new VoiceSession(
      {
        sendAudio: () => undefined, close: () => undefined,
        stt: async (ev: any) => ((stt = ev), { send: () => undefined, close: () => undefined }),
        assistantVoice: new CachedSpeech({ name: 't', voice: 'v', synthesize: async () => Buffer.alloc(320, 9) } as any, null),
        governorVoice: null,
        llm: async function* (m: ChatMessage[]): AsyncGenerator<LlmEvent> {
          requests.push(m.map((x) => ({ ...x })) as ChatMessage[]);
          yield { type: 'text', delta: 'Which road is it?' };
        },
        tools: [], runTool: async () => ({ ok: true }), log: () => undefined,
      } as any,
      { systemPrompt: 'test', opening: PLACE, personal: ['Steven'], nameOnFile: true },
    );
    await s.start();
    await wait(1_400);
    for (const w of words) { stt.onFinal(w, true); await wait(2_500); }
    const said = s.transcript.filter((t) => t.role === 'agent').slice(1).map((t) => t.message);
    await s.finish('completed');
    delete process.env.LOCAL_VOICE_READY_REPLIES;
    return { said, requests };
  }
  it('a plain yes costs no request, and the model sees it all on the next turn', async () => {
    const r = await call(['Yes, I am.', 'I want to report a bad road.']);
    expect(r.said).toEqual([HELP, 'Which road is it?']);
    expect(r.requests).toHaveLength(1);
    expect(r.requests[0].slice(-3).map((m) => m.content)).toEqual(['Yes, I am.', HELP, 'I want to report a bad road.']);
  });
  it('LOCAL_VOICE_READY_REPLIES=off leaves it to the model', async () => expect((await call(['Yes, I am.'], 'off')).requests).toHaveLength(1));
});
