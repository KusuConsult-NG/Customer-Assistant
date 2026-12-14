/**
 * A model request that stops answering is given up (audit F4, 14 Dec 2026).
 *
 * Before this there was no limit on a model request: a provider that accepted
 * the request and then sent nothing held the caller in silence until they
 * spoke or hung up. Now one that sends nothing for LOCAL_VOICE_LLM_TIMEOUT_MS
 * (default 8 s) is cancelled and fails like any other model failure: the call
 * goes to the backup line. These tests hold the parts that must not change on
 * the way: never retried, no half-written tool call run, the caller's own
 * cancel still a cancel, and a slow voice never taken for a slow model.
 */
import { DEFAULT_LLM_IDLE_TIMEOUT_MS, streamChat, voiceLlmTimeoutMs } from '../src/voice-local/llm';
import { failoverReason } from '../src/monitoring/system-events';

const enc = new TextEncoder();

/** A response whose body the test writes to, and which never ends unless told to. */
function controlledStream() {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => { ctrl = c; } });
  return {
    response: new Response(body, { status: 200 }),
    send: (obj: object) => ctrl.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`)),
    end: () => ctrl.close(),
  };
}

const MSGS = [{ role: 'system' as const, content: 'x' }, { role: 'user' as const, content: 'hi' }];

/** Run a stream to its end, collecting what it yields and how it ended. */
async function drain(gen: AsyncGenerator<any>, between?: () => Promise<void>) {
  const events: any[] = [];
  try {
    for await (const ev of gen) {
      events.push(ev);
      if (between) await between();
    }
    return { events, error: null as Error | null };
  } catch (e: any) {
    return { events, error: e as Error };
  }
}

describe('a model request that stops answering is given up', () => {
  const saved = { model: process.env.LOCAL_VOICE_LLM_MODEL, key: process.env.OPENAI_API_KEY, timeout: process.env.LOCAL_VOICE_LLM_TIMEOUT_MS };
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    process.env.OPENAI_API_KEY = 'sk-test';
    process.env.LOCAL_VOICE_LLM_MODEL = 'gpt-6.2-sol';
    delete process.env.LOCAL_VOICE_LLM_TIMEOUT_MS;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  afterAll(() => {
    for (const [k, v] of [['LOCAL_VOICE_LLM_MODEL', saved.model], ['OPENAI_API_KEY', saved.key], ['LOCAL_VOICE_LLM_TIMEOUT_MS', saved.timeout]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('is 8 s unless set, and a setting is held between 3 s and 30 s', () => {
    expect(voiceLlmTimeoutMs()).toBe(DEFAULT_LLM_IDLE_TIMEOUT_MS);
    expect(DEFAULT_LLM_IDLE_TIMEOUT_MS).toBe(8_000);
    for (const [v, want] of [['5000', 5_000], ['100', 3_000], ['999999', 30_000], ['abc', 8_000], ['0', 8_000], ['-5', 8_000]] as const) {
      process.env.LOCAL_VOICE_LLM_TIMEOUT_MS = v;
      expect(voiceLlmTimeoutMs()).toBe(want);
    }
  });

  it('a request that is never answered fails after the limit, once, and its connection is cancelled', async () => {
    const signals: AbortSignal[] = [];
    // A provider that ignores the cancel too: the call must give up anyway.
    const fetchImpl = jest.fn((_url: string, init: any) => {
      signals.push(init.signal);
      return new Promise<Response>(() => undefined);
    }) as any;
    const run = drain(streamChat(MSGS, [], new AbortController().signal, fetchImpl));
    await jest.advanceTimersByTimeAsync(7_900);
    expect(signals[0].aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(200);
    const { events, error } = await run;
    expect(events).toEqual([]);
    expect(error?.message).toBe('Language model timed out (nothing for 8000 ms)');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(signals[0].aborted).toBe(true);
    // Counted apart from other model failures on the health page.
    expect(failoverReason(`model: ${error!.message}`)).toBe('openai_timeout');
  });

  it('a stream that stops part-way: the words already sent stay sent, the half-written tool call is never run', async () => {
    const s = controlledStream();
    let signal!: AbortSignal;
    const fetchImpl = jest.fn(async (_u: string, init: any) => {
      signal = init.signal;
      return s.response;
    }) as any;
    const run = drain(streamChat(MSGS, [], new AbortController().signal, fetchImpl));
    await jest.advanceTimersByTimeAsync(10);
    s.send({ type: 'response.output_text.delta', delta: 'One moment.' });
    s.send({ type: 'response.output_item.added', item: { type: 'function_call', name: 'create-ticket' } });
    s.send({ type: 'response.function_call_arguments.delta', delta: '{"subject":"Ro' });
    await jest.advanceTimersByTimeAsync(8_100);
    const { events, error } = await run;
    expect(events).toEqual([{ type: 'text', delta: 'One moment.' }]);
    expect(events.some((e) => e.type === 'tool_calls')).toBe(false);
    expect(error?.message).toMatch(/timed out/);
    expect(signal.aborted).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('gpt-4.1 (the rollback, Chat Completions) is given up the same way', async () => {
    process.env.LOCAL_VOICE_LLM_MODEL = 'gpt-4.1';
    const s = controlledStream();
    const fetchImpl = jest.fn(async () => s.response) as any;
    const run = drain(streamChat(MSGS, [], new AbortController().signal, fetchImpl));
    await jest.advanceTimersByTimeAsync(10);
    s.send({ choices: [{ delta: { content: 'Hello.' } }] });
    await jest.advanceTimersByTimeAsync(8_100);
    const { events, error } = await run;
    expect(events).toEqual([{ type: 'text', delta: 'Hello.' }]);
    expect(error?.message).toMatch(/timed out/);
    expect((fetchImpl as jest.Mock).mock.calls[0][0]).toMatch(/chat\/completions$/);
  });

  it("the caller's cancel (barge-in) is still a cancel, not a timeout, and leaves no timer behind", async () => {
    const caller = new AbortController();
    const s = controlledStream();
    let signal!: AbortSignal;
    const fetchImpl = jest.fn(async (_u: string, init: any) => {
      signal = init.signal;
      return s.response;
    }) as any;
    const run = drain(streamChat(MSGS, [], caller.signal, fetchImpl));
    await jest.advanceTimersByTimeAsync(500);
    caller.abort();
    await jest.advanceTimersByTimeAsync(10);
    const { error } = await run;
    expect(error).not.toBeNull();
    expect(error!.message).not.toMatch(/timed out/);
    expect(signal.aborted).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringMatching(/voice_local_llm_timeout/));
  });

  it('a reply that keeps coming, however long in all, is never cut off', async () => {
    const s = controlledStream();
    const fetchImpl = jest.fn(async () => s.response) as any;
    const run = drain(streamChat(MSGS, [], new AbortController().signal, fetchImpl));
    for (let i = 0; i < 6; i++) {
      await jest.advanceTimersByTimeAsync(5_000);
      s.send({ type: 'response.output_text.delta', delta: `Part ${i}. ` });
    }
    s.send({ type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1 } } });
    s.end();
    const { events, error } = await run;
    expect(error).toBeNull();
    expect(events).toHaveLength(6);
  });

  it('the clock stops while the call is speaking or running a tool: a slow voice is not a slow model', async () => {
    const s = controlledStream();
    const fetchImpl = jest.fn(async () => s.response) as any;
    const gen = streamChat(MSGS, [], new AbortController().signal, fetchImpl);
    const first = gen.next();
    await jest.advanceTimersByTimeAsync(10);
    s.send({ type: 'response.output_text.delta', delta: 'Let me check that. ' });
    expect((await first).value).toEqual({ type: 'text', delta: 'Let me check that. ' });
    // The call spends 20 s with what it was given before asking for more.
    await jest.advanceTimersByTimeAsync(20_000);
    s.send({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c1', name: 'search-knowledge', arguments: '{"query":"x"}' } });
    s.send({ type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1 } } });
    s.end();
    const rest = await drain(gen);
    expect(rest.error).toBeNull();
    expect(rest.events).toEqual([{ type: 'tool_calls', calls: [{ id: 'c1', type: 'function', function: { name: 'search-knowledge', arguments: '{"query":"x"}' } }] }]);
  });

  it('a 5xx is still retried once (as before), within the same limit', async () => {
    let n = 0;
    const s = controlledStream();
    const fetchImpl = jest.fn(async () => (n++ === 0 ? new Response('busy', { status: 503 }) : s.response)) as any;
    const run = drain(streamChat(MSGS, [], new AbortController().signal, fetchImpl));
    await jest.advanceTimersByTimeAsync(400);
    s.send({ type: 'response.output_text.delta', delta: 'Hello. ' });
    s.send({ type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1 } } });
    s.end();
    const { events, error } = await run;
    expect(error).toBeNull();
    expect(events).toEqual([{ type: 'text', delta: 'Hello. ' }]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('a refusal is spoken, not dropped (audit F3, 14 Dec 2026)', () => {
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
  const sse = (lines: object[]) => new Response(lines.map((l) => `data: ${JSON.stringify(l)}\n\n`).join(''), { status: 200 });

  it('gpt-6.x: response.refusal.delta becomes words for the caller', async () => {
    process.env.LOCAL_VOICE_LLM_MODEL = 'gpt-6.2-sol';
    const fetchImpl = (async () =>
      sse([
        { type: 'response.refusal.delta', delta: 'I can’t help with that. ' },
        { type: 'response.refusal.delta', delta: 'Is there anything else?' },
        { type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1 } } },
      ])) as any;
    const { events, error } = await drain(streamChat(MSGS, [], new AbortController().signal, fetchImpl));
    expect(error).toBeNull();
    expect(events.map((e) => e.delta).join('')).toBe("I can't help with that. Is there anything else?");
  });

  it('gpt-4.1: delta.refusal becomes words for the caller', async () => {
    process.env.LOCAL_VOICE_LLM_MODEL = 'gpt-4.1';
    const fetchImpl = (async () => sse([{ choices: [{ delta: { refusal: 'I cannot help with that.' } }] }])) as any;
    const { events, error } = await drain(streamChat(MSGS, [], new AbortController().signal, fetchImpl));
    expect(error).toBeNull();
    expect(events).toEqual([{ type: 'text', delta: 'I cannot help with that.' }]);
  });
});
