/**
 * gpt-6.x on the Responses API (14 Dec 2026). On /v1/chat/completions
 * gpt-6.2-sol refuses function tools unless reasoning_effort is "none", which
 * this line does not use; the event names and shapes below are the ones the
 * real model streamed when probed that day. gpt-4.1 (the rollback model) and
 * Gemini stay on Chat Completions, unchanged.
 */
import {
  readResponsesUsage,
  straightQuotes,
  streamChat,
  toResponsesInput,
  toResponsesTools,
  usesResponsesApi,
  warmPromptCache,
  type ChatMessage,
  type LlmEvent,
  type LlmUsage,
} from '../src/voice-local/llm';
import { isSaveClaim } from '../src/voice-local/voice-session';
import { localToolDefinitions } from '../src/voice-local/voice-tools';
import { callbackMinutes } from '../src/agent-tools/agent-tools.service';

const sseEvents = (events: unknown[]) => {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(c) {
        // Split mid-line, as the network does.
        const raw = events.map((e: any) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
        const cut = Math.floor(raw.length / 2);
        c.enqueue(enc.encode(raw.slice(0, cut)));
        c.enqueue(enc.encode(raw.slice(cut)));
        c.close();
      },
    }),
    { status: 200 },
  );
};

const USAGE = {
  input_tokens: 14_029,
  input_tokens_details: { cached_tokens: 13_824, cache_write_tokens: 0, cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 0 } },
  output_tokens: 67,
  output_tokens_details: { reasoning_tokens: 12 },
  total_tokens: 14_096,
};

const TOOLS = [
  { type: 'function' as const, function: { name: 'search-knowledge', description: 'Search', parameters: { type: 'object', properties: { query: { type: 'string' } } } } },
  { type: 'function' as const, function: { name: 'request-callback', description: 'Callback', parameters: { type: 'object', properties: {} } } },
];

async function drain(it: AsyncIterable<LlmEvent>): Promise<LlmEvent[]> {
  const out: LlmEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

describe('gpt-6.x speaks through the Responses API', () => {
  const saved = { model: process.env.LOCAL_VOICE_LLM_MODEL, key: process.env.OPENAI_API_KEY, reasoning: process.env.LOCAL_VOICE_LLM_REASONING };
  beforeEach(() => {
    process.env.OPENAI_API_KEY = 'sk-test';
    process.env.LOCAL_VOICE_LLM_MODEL = 'gpt-6.2-sol';
    delete process.env.LOCAL_VOICE_LLM_REASONING;
    delete process.env.LOCAL_VOICE_LLM_WARMUP;
  });
  afterAll(() => {
    for (const [k, v] of [
      ['LOCAL_VOICE_LLM_MODEL', saved.model],
      ['OPENAI_API_KEY', saved.key],
      ['LOCAL_VOICE_LLM_REASONING', saved.reasoning],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('only gpt-6.x uses it: gpt-4.1 (the rollback) and Gemini keep Chat Completions', () => {
    expect(usesResponsesApi('gpt-6.2-sol')).toBe(true);
    expect(usesResponsesApi('gpt-6.1-sol')).toBe(true);
    expect(usesResponsesApi('gpt-4.1')).toBe(false);
    expect(usesResponsesApi('gemini-3.8-flash')).toBe(false);
  });

  it('the request: low reasoning (never "none"), no temperature, default tier, nothing stored, script first', async () => {
    const seen: Array<{ url: string; body: any }> = [];
    const fetchImpl = (async (url: any, init: any) => {
      seen.push({ url: String(url), body: JSON.parse(init.body) });
      return sseEvents([{ type: 'response.completed', response: { usage: USAGE } }]);
    }) as any;
    await drain(streamChat([{ role: 'system', content: 'SCRIPT' }, { role: 'user', content: 'hi' }], TOOLS, new AbortController().signal, fetchImpl));
    const { url, body } = seen[0];
    expect(url).toMatch(/\/responses$/);
    expect(body.model).toBe('gpt-6.2-sol');
    expect(body.reasoning).toEqual({ effort: 'low' });
    expect(body.service_tier).toBe('default');
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    expect(body.include).toEqual(['reasoning.encrypted_content']);
    expect(body.temperature).toBeUndefined();
    expect(body.max_tokens).toBeUndefined();
    expect(body.messages).toBeUndefined();
    expect(body.instructions).toBeUndefined();
    expect(body.prompt_cache_retention).toBeUndefined();
    expect(body.max_output_tokens).toBeGreaterThanOrEqual(600);
    expect(body.input[0]).toEqual({ role: 'developer', content: 'SCRIPT' });
    expect(body.tools.map((t: any) => t.name)).toEqual(['search-knowledge', 'request-callback']);
  });

  it('LOCAL_VOICE_LLM_REASONING can raise the effort, but "none" falls back to low', async () => {
    const efforts: string[] = [];
    const fetchImpl = (async (_u: any, init: any) => {
      efforts.push(JSON.parse(init.body).reasoning.effort);
      return sseEvents([]);
    }) as any;
    for (const v of ['medium', 'none', 'bogus']) {
      process.env.LOCAL_VOICE_LLM_REASONING = v;
      await drain(streamChat([{ role: 'user', content: 'hi' }], [], new AbortController().signal, fetchImpl));
    }
    expect(efforts).toEqual(['medium', 'low', 'low']);
  });

  it('streams the words as they come, with usage, and never yields reasoning', async () => {
    const fetchImpl = (async () =>
      sseEvents([
        { type: 'response.created', response: {} },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } },
        { type: 'response.reasoning_summary_text.delta', delta: 'THINKING ABOUT IT' },
        { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'THINKING' }], encrypted_content: 'ENC' } },
        { type: 'response.output_item.added', output_index: 1, item: { type: 'message', phase: 'final_answer' } },
        { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 1, content_index: 0, delta: 'Caleb ' },
        { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 1, content_index: 0, delta: 'Mutfwang is the governor.' },
        { type: 'response.output_text.done', text: 'Caleb Mutfwang is the governor.' },
        { type: 'response.completed', response: { usage: USAGE } },
      ])) as any;
    const usage: LlmUsage[] = [];
    const events = await drain(streamChat([{ role: 'user', content: 'hi' }], TOOLS, new AbortController().signal, fetchImpl, (u) => usage.push(u)));
    expect(events).toEqual([
      { type: 'text', delta: 'Caleb ' },
      { type: 'text', delta: 'Mutfwang is the governor.' },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/THINKING|ENC/);
    expect(usage).toEqual([{ prompt: 14_029, cached: 13_824, output: 67, cacheWrite: 0, reasoning: 12 }]);
  });

  it('parallel function calls come out once, complete, with their call_ids; argument fragments never do', async () => {
    const fetchImpl = (async () =>
      sseEvents([
        { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'SECRET' }], encrypted_content: 'ENC' } },
        { type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_a', name: 'search-knowledge', arguments: '' } },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '{"query": "gov' },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: 'ernor"}' },
        { type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_a', name: 'search-knowledge', arguments: '{"query": "governor"}' } },
        { type: 'response.output_item.done', output_index: 2, item: { type: 'function_call', id: 'fc_2', call_id: 'call_b', name: 'search-knowledge', arguments: '{"query": "deputy"}' } },
        { type: 'response.completed', response: { usage: USAGE } },
      ])) as any;
    const events = await drain(streamChat([{ role: 'user', content: 'hi' }], TOOLS, new AbortController().signal, fetchImpl));
    expect(events).toHaveLength(1);
    const ev = events[0] as Extract<LlmEvent, { type: 'tool_calls' }>;
    expect(ev.type).toBe('tool_calls');
    expect(ev.calls.map((c) => [c.id, c.function.name, c.function.arguments])).toEqual([
      ['call_a', 'search-knowledge', '{"query": "governor"}'],
      ['call_b', 'search-knowledge', '{"query": "deputy"}'],
    ]);
    // The encrypted reasoning rides on the first call, to be echoed back; its summary text is not kept.
    expect(ev.calls[0].extra_content).toEqual({ openai_reasoning: [{ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'ENC' }] });
    expect(JSON.stringify(ev)).not.toMatch(/SECRET/);
    expect(ev.calls[1].extra_content).toBeUndefined();
  });

  it('the next request carries the calls, their results and the reasoning back, in order', () => {
    const history: ChatMessage[] = [
      { role: 'system', content: 'SCRIPT' },
      { role: 'user', content: 'Who is the governor?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_a', type: 'function', function: { name: 'search-knowledge', arguments: '{"query":"governor"}' }, extra_content: { openai_reasoning: [{ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'ENC' }] } },
          { id: 'call_b', type: 'function', function: { name: 'search-knowledge', arguments: '{"query":"deputy"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_a', content: '{"answer":"Caleb Mutfwang"}' },
      { role: 'tool', tool_call_id: 'call_b', content: '{"answer":"Josephine Piyo"}' },
      { role: 'assistant', content: 'Caleb Mutfwang is the governor.' },
      { role: 'tool', tool_call_id: 'call_orphan', content: 'x' },
      { role: 'assistant', content: '   ' },
      { role: 'user', content: 'Thanks.' },
    ];
    expect(toResponsesInput(history)).toEqual([
      { role: 'developer', content: 'SCRIPT' },
      { role: 'user', content: 'Who is the governor?' },
      { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'ENC' },
      { type: 'function_call', call_id: 'call_a', name: 'search-knowledge', arguments: '{"query":"governor"}' },
      { type: 'function_call', call_id: 'call_b', name: 'search-knowledge', arguments: '{"query":"deputy"}' },
      { type: 'function_call_output', call_id: 'call_a', output: '{"answer":"Caleb Mutfwang"}' },
      { type: 'function_call_output', call_id: 'call_b', output: '{"answer":"Josephine Piyo"}' },
      { role: 'assistant', content: 'Caleb Mutfwang is the governor.' },
      { role: 'user', content: 'Thanks.' },
    ]);
  });

  it('tools keep their order and their schemas in the flat Responses shape', () => {
    expect(toResponsesTools(TOOLS)).toEqual([
      { type: 'function', name: 'search-knowledge', description: 'Search', parameters: TOOLS[0].function.parameters, strict: false },
      { type: 'function', name: 'request-callback', description: 'Callback', parameters: TOOLS[1].function.parameters, strict: false },
    ]);
  });

  it('every tool sent to gpt-6.x is non-strict, so optional profile fields stay optional', async () => {
    // Strict (the Responses API default) makes every property required: gpt-6.2-sol then sent all thirteen
    // update-caller-profile fields on each save, phoneConfirmedForFollowUp:false (a refusal of follow-up) included.
    process.env.LOCAL_VOICE_LLM_MODEL = 'gpt-6.2-sol';
    let body: any;
    const fetchImpl = (async (_url: string, init: any) => {
      body = JSON.parse(init.body);
      return sseEvents([{ type: 'response.output_text.delta', delta: 'Hello.' }]);
    }) as any;
    await drain(streamChat([{ role: 'user', content: 'hi' }], localToolDefinitions({ contactCentre: true }), new AbortController().signal, fetchImpl));
    expect(body.tools.length).toBeGreaterThan(0);
    for (const t of body.tools) expect(t.strict).toBe(false);
    const profile = body.tools.find((t: any) => t.name === 'update-caller-profile');
    // Every profile field stays optional; only the words to speak once it is saved are asked for (say, 20 Dec 2026).
    expect(profile.parameters.required).toEqual(['say']);
    expect(Object.keys(profile.parameters.properties)).toContain('phoneConfirmedForFollowUp');
    // A callback time is asked of nobody by the script; missing, it is booked within the hour (never "0", one minute).
    const callback = body.tools.find((t: any) => t.name === 'request-callback');
    expect(callback.parameters.required).toEqual(['reason', 'numberConfirmed']);
    expect(callbackMinutes(undefined)).toBe(60);
  });

  it('typographic quotes are straightened, so the hold on an unbacked save claim still sees "I’ve saved"', async () => {
    expect(isSaveClaim('I’ve saved your details.')).toBe(false); // what the guard alone would miss
    expect(straightQuotes('I’ve saved your “details”.')).toBe('I\'ve saved your "details".');
    const fetchImpl = (async () => sseEvents([{ type: 'response.output_text.delta', delta: 'I’ve saved your details.' }])) as any;
    const events = await drain(streamChat([{ role: 'user', content: 'hi' }], [], new AbortController().signal, fetchImpl));
    const said = events.map((e) => (e.type === 'text' ? e.delta : '')).join('');
    expect(isSaveClaim(said)).toBe(true);
  });

  it('one quick retry on a 5xx, as on Chat Completions; a 400 is not retried', async () => {
    let n = 0;
    const flaky = (async () => (++n === 1 ? new Response('busy', { status: 503 }) : sseEvents([{ type: 'response.output_text.delta', delta: 'Hello.' }]))) as any;
    expect(await drain(streamChat([{ role: 'user', content: 'hi' }], [], new AbortController().signal, flaky))).toEqual([{ type: 'text', delta: 'Hello.' }]);
    expect(n).toBe(2);
    let m = 0;
    const refused = (async () => (m++, new Response('{"error":"bad"}', { status: 400 }))) as any;
    await expect(drain(streamChat([{ role: 'user', content: 'hi' }], [], new AbortController().signal, refused))).rejects.toThrow(/HTTP 400/);
    expect(m).toBe(1);
  });

  it('a stream that fails part-way throws, so the call goes to the backup line instead of hanging', async () => {
    const fetchImpl = (async () =>
      sseEvents([
        { type: 'response.output_text.delta', delta: 'Hello' },
        { type: 'response.failed', response: { error: { code: 'server_error', message: 'boom' } } },
      ])) as any;
    await expect(drain(streamChat([{ role: 'user', content: 'hi' }], [], new AbortController().signal, fetchImpl))).rejects.toThrow(/server_error/);
  });

  it('an incomplete reply (budget spent) still reports its usage and what it said', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const usage: LlmUsage[] = [];
    const fetchImpl = (async () =>
      sseEvents([
        { type: 'response.output_text.delta', delta: 'Partly.' },
        { type: 'response.incomplete', response: { usage: USAGE, incomplete_details: { reason: 'max_output_tokens' } } },
      ])) as any;
    expect(await drain(streamChat([{ role: 'user', content: 'hi' }], [], new AbortController().signal, fetchImpl, (u) => usage.push(u)))).toEqual([{ type: 'text', delta: 'Partly.' }]);
    expect(usage).toHaveLength(1);
    expect(warn.mock.calls.join(' ')).toMatch(/voice_local_llm_incomplete .*reason=max_output_tokens/);
    warn.mockRestore();
  });

  it('an aborted request stops (barge-in)', async () => {
    const ac = new AbortController();
    ac.abort();
    const fetchImpl = (async (_u: any, init: any) => {
      if (init.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return sseEvents([]);
    }) as any;
    await expect(drain(streamChat([{ role: 'user', content: 'hi' }], [], ac.signal, fetchImpl))).rejects.toThrow(/aborted/);
  });

  it('gpt-6.x sends no warm-up unless LOCAL_VOICE_LLM_WARMUP=on: it cost a full prompt read a call and made no reply faster (14 Dec 2026)', async () => {
    const fetchImpl = jest.fn(async () => new Response(JSON.stringify({ usage: USAGE }), { status: 200 })) as any;
    const usage: LlmUsage[] = [];
    await warmPromptCache([{ role: 'system', content: 'SCRIPT' }], TOOLS, fetchImpl, (u) => usage.push(u));
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(usage).toEqual([]);
    for (const v of ['off', '1', 'yes', '']) {
      process.env.LOCAL_VOICE_LLM_WARMUP = v;
      await warmPromptCache([{ role: 'system', content: 'SCRIPT' }], TOOLS, fetchImpl);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    // gpt-4.1 (the rollback) still warms: there it saved about 130 ms.
    delete process.env.LOCAL_VOICE_LLM_WARMUP;
    process.env.LOCAL_VOICE_LLM_MODEL = 'gpt-4.1';
    await warmPromptCache([{ role: 'system', content: 'SCRIPT' }], TOOLS, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((fetchImpl as jest.Mock).mock.calls[0][0]).toMatch(/chat\/completions$/);
    process.env.LOCAL_VOICE_LLM_MODEL = 'gpt-6.2-sol';
  });

  it('with LOCAL_VOICE_LLM_WARMUP=on, the warm-up uses the same prefix (script, then tools) and reports its usage', async () => {
    process.env.LOCAL_VOICE_LLM_WARMUP = 'on';
    const seen: any[] = [];
    const fetchImpl = (async (url: any, init: any) => {
      seen.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ usage: USAGE }), { status: 200 });
    }) as any;
    const usage: LlmUsage[] = [];
    await warmPromptCache([{ role: 'system', content: 'SCRIPT' }], TOOLS, fetchImpl, (u) => usage.push(u));
    expect(seen[0].url).toMatch(/\/responses$/);
    expect(seen[0].body.input[0]).toEqual({ role: 'developer', content: 'SCRIPT' });
    expect(seen[0].body.tools.map((t: any) => t.name)).toEqual(['search-knowledge', 'request-callback']);
    expect(seen[0].body.stream).toBeUndefined();
    expect(seen[0].body.max_output_tokens).toBe(16);
    expect(usage[0].cached).toBe(13_824);
    delete process.env.LOCAL_VOICE_LLM_WARMUP;
  });

  it('readResponsesUsage: missing or odd fields count as 0', () => {
    expect(readResponsesUsage({ input_tokens: 5, output_tokens: 'x' })).toEqual({ prompt: 5, cached: 0, output: 0, cacheWrite: 0, reasoning: 0 });
    expect(readResponsesUsage(null)).toBeNull();
  });
});
