import { median, percentile, timeBody, timeModelReply } from '../src/voice-local/latency-probe';

describe('latency probe', () => {
  it('times a streamed body to its first byte, its first 4 KB and its end', async () => {
    let t = 1_000;
    const chunks = [Buffer.alloc(44), Buffer.alloc(5_000), Buffer.alloc(5_000)];
    const stamps = [1_100, 1_400, 1_900, 1_900];
    let i = 0;
    const res = { body: { getReader: () => ({ read: async () => { t = stamps[i]; const c = chunks[i++]; return c ? { done: false, value: c } : { done: true }; } }) } } as any;
    expect(await timeBody(1_000, res, () => t)).toEqual({ firstByteMs: 100, first4kMs: 400, lastByteMs: 900, bytes: 10_044 });
  });

  it('reports the end when the body never reaches 4 KB', async () => {
    let t = 0;
    const stamps = [50, 80];
    let i = 0;
    const res = { body: { getReader: () => ({ read: async () => { t = stamps[i]; return i++ === 0 ? { done: false, value: Buffer.alloc(10) } : { done: true }; } }) } } as any;
    expect(await timeBody(0, res, () => t)).toEqual({ firstByteMs: 50, first4kMs: 80, lastByteMs: 80, bytes: 10 });
  });

  it('takes the middle run', () => {
    expect(median([900, 100, 400])).toBe(400);
    expect(median([300, 100])).toBe(100);
  });

  it('reports p50, p95 and p99 by nearest rank, ignoring runs that never spoke', () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect([percentile(xs, 50), percentile(xs, 95), percentile(xs, 99)]).toEqual([50, 95, 99]);
    expect(percentile([300, -1, 100, 200], 50)).toBe(200);
    expect(percentile([], 50)).toBeNaN();
  });

  describe('times a reply the way a call asks for it (14 Dec 2026: the old probe sent temperature and max_tokens, which gpt-6.2-sol refuses)', () => {
    const sse = (lines: object[]) =>
      new Response(lines.map((l) => `data: ${JSON.stringify(l)}\n\n`).join(''), { status: 200 });
    const before = { key: process.env.OPENAI_API_KEY, model: process.env.LOCAL_VOICE_LLM_MODEL };
    beforeAll(() => {
      process.env.OPENAI_API_KEY = 'sk-test';
      process.env.LOCAL_VOICE_LLM_MODEL = 'gpt-4.1';
    });
    afterAll(() => {
      process.env.OPENAI_API_KEY = before.key;
      if (before.model === undefined) delete process.env.LOCAL_VOICE_LLM_MODEL;
      else process.env.LOCAL_VOICE_LLM_MODEL = before.model;
    });

    it('gpt-6.x goes to /responses with no temperature or max_tokens, and the first sentence is timed', async () => {
      const seen: Array<{ url: string; body: any }> = [];
      const fetchImpl = (async (url: string, init: any) => {
        seen.push({ url: String(url), body: JSON.parse(init.body) });
        return sse([
          { type: 'response.output_text.delta', delta: 'Thank you.' },
          { type: 'response.output_text.delta', delta: ' Which ward?' },
          { type: 'response.completed', response: { usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 80 }, output_tokens: 6 } } },
        ]);
      }) as any;
      let t = 0;
      const run = await timeModelReply('gpt-6.2-sol', [{ role: 'system', content: 'x' }, { role: 'user', content: 'hi' }], fetchImpl, () => (t += 100));
      expect(seen).toHaveLength(1);
      expect(seen[0].url).toMatch(/\/responses$/);
      expect(seen[0].body.model).toBe('gpt-6.2-sol');
      expect(seen[0].body).not.toHaveProperty('temperature');
      expect(seen[0].body).not.toHaveProperty('max_tokens');
      expect(run.error).toBeUndefined();
      expect(run.firstTextMs).toBeGreaterThan(0);
      // "Thank you." ends a sentence once the space after it arrives.
      expect(run.firstSentenceMs).toBeGreaterThan(run.firstTextMs);
      expect(run.totalMs).toBeGreaterThanOrEqual(run.firstSentenceMs);
      expect([run.prompt, run.cached, run.output]).toEqual([100, 80, 6]);
      // The model the line is set to is put back.
      expect(process.env.LOCAL_VOICE_LLM_MODEL).toBe('gpt-4.1');
    });

    it('gpt-4.1 (the rollback) still goes to Chat Completions', async () => {
      const urls: string[] = [];
      const fetchImpl = (async (url: string) => {
        urls.push(String(url));
        return sse([{ choices: [{ delta: { content: 'Thank you. ' } }] }]);
      }) as any;
      const run = await timeModelReply('gpt-4.1', [{ role: 'system', content: 'x' }, { role: 'user', content: 'hi' }], fetchImpl);
      expect(urls[0]).toMatch(/\/chat\/completions$/);
      expect(run.error).toBeUndefined();
      expect(run.firstSentenceMs).toBeGreaterThanOrEqual(0);
    });

    it('a reply that is a tool call is timed as one, not as a reply with no words', async () => {
      const fetchImpl = (async () =>
        sse([
          { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c1', name: 'update-caller-profile', arguments: '{}' } },
          { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 3 } } },
        ])) as any;
      let t = 0;
      const run = await timeModelReply('gpt-6.2-sol', [{ role: 'system', content: 'x' }, { role: 'user', content: 'hi' }], fetchImpl, () => (t += 50));
      expect(run.tools).toEqual(['update-caller-profile']);
      expect(run.toolCallMs).toBeGreaterThan(0);
      expect(run.firstTextMs).toBe(-1);
    });

    it('a refused request is counted as failed, not timed as a fast reply', async () => {
      const fetchImpl = (async () => new Response('{"error":{"message":"bad"}}', { status: 400 })) as any;
      const run = await timeModelReply('gpt-6.2-sol', [{ role: 'system', content: 'x' }, { role: 'user', content: 'hi' }], fetchImpl);
      expect(run.error).toBeDefined();
      expect(run.firstTextMs).toBe(-1);
    });
  });
});
