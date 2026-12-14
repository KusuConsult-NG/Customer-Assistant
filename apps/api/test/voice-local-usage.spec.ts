/**
 * The model's token use, measured on every call (1 Dec 2026: the account's
 * credit ran out, and nothing on the line said where the tokens went).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readUsage, streamChat, warmPromptCache, type ChatMessage, type LlmEvent, type LlmUsage } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { TtsCache } from '../src/voice-local/tts-cache';
import { VoiceSession } from '../src/voice-local/voice-session';

const sse = (chunks: unknown[]) => {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(enc.encode(chunks.map((x) => `data: ${JSON.stringify(x)}\n\n`).join('') + 'data: [DONE]\n\n'));
        c.close();
      },
    }),
    { status: 200 },
  );
};
const USAGE = { prompt_tokens: 14_210, completion_tokens: 31, prompt_tokens_details: { cached_tokens: 13_952 } };

describe('the model client reports usage', () => {
  const saved = { model: process.env.LOCAL_VOICE_LLM_MODEL, key: process.env.OPENAI_API_KEY };
  beforeAll(() => {
    process.env.OPENAI_API_KEY = 'sk-test';
  });
  afterAll(() => {
    for (const [k, v] of [['LOCAL_VOICE_LLM_MODEL', saved.model], ['OPENAI_API_KEY', saved.key]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('asks OpenAI for it, reads the last chunk, and still streams the reply', async () => {
    process.env.LOCAL_VOICE_LLM_MODEL = 'gpt-4.1';
    const bodies: any[] = [];
    const fetchImpl = (async (_u: any, init: any) => {
      bodies.push(JSON.parse(init.body));
      return sse([{ choices: [{ delta: { content: 'Hello.' } }] }, { choices: [], usage: USAGE }]);
    }) as any;
    const got: LlmUsage[] = [];
    const events: LlmEvent[] = [];
    for await (const ev of streamChat([{ role: 'user', content: 'hi' }], [], new AbortController().signal, fetchImpl, (u) => got.push(u))) events.push(ev);
    expect(bodies[0].stream_options).toEqual({ include_usage: true });
    expect(events).toEqual([{ type: 'text', delta: 'Hello.' }]);
    expect(got).toEqual([{ prompt: 14_210, cached: 13_952, output: 31 }]);
  });

  it('is not asked of Gemini (its endpoint has not been checked with it)', async () => {
    process.env.LOCAL_VOICE_LLM_MODEL = 'gemini-3.8-flash';
    const bodies: any[] = [];
    const fetchImpl = (async (_u: any, init: any) => {
      bodies.push(JSON.parse(init.body));
      return sse([{ choices: [{ delta: { content: 'Hi' } }] }]);
    }) as any;
    for await (const _ of streamChat([{ role: 'user', content: 'hi' }], [], new AbortController().signal, fetchImpl)) {
      /* drain */
    }
    expect(bodies[0].stream_options).toBeUndefined();
  });

  it('the warm-up request reports its usage too', async () => {
    process.env.LOCAL_VOICE_LLM_MODEL = 'gpt-4.1';
    const fetchImpl = (async () => new Response(JSON.stringify({ choices: [], usage: USAGE }), { status: 200 })) as any;
    const got: LlmUsage[] = [];
    await warmPromptCache([{ role: 'system', content: 's' }], [], fetchImpl, (u) => got.push(u));
    expect(got).toEqual([{ prompt: 14_210, cached: 13_952, output: 31 }]);
  });

  it('readUsage: missing or odd fields count as 0, never NaN', () => {
    expect(readUsage({ prompt_tokens: 10, completion_tokens: 2 })).toEqual({ prompt: 10, cached: 0, output: 2 });
    expect(readUsage({ prompt_tokens: 'x', completion_tokens: -1 })).toEqual({ prompt: 0, cached: 0, output: 0 });
    expect(readUsage(null)).toBeNull();
  });
});

describe('a call adds up its usage', () => {
  it('every request and the warm-up, kept apart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-usage-'));
    const voice = new CachedSpeech({ name: 't', voice: 'v', synthesize: async () => Buffer.alloc(3200, 1) } as any, new TtsCache(dir));
    let stt: any = null;
    const s = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev: any) => {
          stt = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: voice,
        governorVoice: null,
        llm: async function* (_m: ChatMessage[], _t: unknown, _s: AbortSignal, onUsage?: (u: LlmUsage) => void): AsyncGenerator<LlmEvent> {
          yield { type: 'text', delta: 'Which ward is that in?' };
          onUsage?.({ prompt: 14_000, cached: 13_000, output: 12 });
        },
        warm: async (_m: ChatMessage[], _t: unknown, onUsage?: (u: LlmUsage) => void) => onUsage?.({ prompt: 13_500, cached: 0, output: 1 }),
        tools: [],
        runTool: async () => ({ ok: true }),
        log: () => undefined,
      } as any,
      { systemPrompt: 'test', opening: 'Hello. How can I help you?', personal: [] },
    );
    await s.start();
    await new Promise((r) => setTimeout(r, 400));
    stt.onFinal('My road is broken.', true);
    await new Promise((r) => setTimeout(r, 1_000));
    stt.onFinal('Jos South.', true);
    await new Promise((r) => setTimeout(r, 1_000));
    // cacheWrite and reasoning: reported by the Responses API only (gpt-6.x); nothing here, so 0.
    expect(s.llmUsage).toEqual({ requests: 2, warmups: 1, prompt: 13_500 + 28_000, cached: 26_000, output: 1 + 24, cacheWrite: 0, reasoning: 0 });
    await s.finish('completed');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
