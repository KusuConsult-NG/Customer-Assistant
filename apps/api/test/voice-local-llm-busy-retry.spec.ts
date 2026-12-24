/**
 * A reply OpenAI fails because it is overloaded is asked once more (17 Dec
 * 2026). The deploy replay that day failed twice on `server_is_overloaded`;
 * on a live call each such failure sent the caller to the backup line.
 */
import { streamChat } from '../src/voice-local/llm';

const enc = new TextEncoder();
const MSGS = [{ role: 'system' as const, content: 'x' }, { role: 'user' as const, content: 'hi' }];

const sse = (...events: object[]) =>
  new Response(enc.encode(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')), { status: 200 });
const failed = (code: string) => ({ type: 'response.failed', response: { error: { code, message: 'Our servers are currently overloaded.' } } });
const text = (delta: string) => ({ type: 'response.output_text.delta', delta });
const done = { type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1 } } };

/** A fetch that answers each request with the next response in the list. */
function fetchSeq(...responses: Array<() => Response>) {
  let n = 0;
  const f = jest.fn(async () => responses[Math.min(n++, responses.length - 1)]());
  return f as unknown as typeof fetch & jest.Mock;
}

async function drain(gen: AsyncGenerator<any>) {
  const events: any[] = [];
  try {
    for await (const ev of gen) events.push(ev);
    return { events, error: null as Error | null };
  } catch (e: any) {
    return { events, error: e as Error };
  }
}

describe('a reply OpenAI fails because it is busy is asked once more', () => {
  const saved = { model: process.env.LOCAL_VOICE_LLM_MODEL, key: process.env.OPENAI_API_KEY };
  let warn: jest.SpyInstance;
  beforeEach(() => {
    process.env.OPENAI_API_KEY = 'sk-test';
    process.env.LOCAL_VOICE_LLM_MODEL = 'gpt-6.2-sol';
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => {
    for (const [k, v] of [['LOCAL_VOICE_LLM_MODEL', saved.model], ['OPENAI_API_KEY', saved.key]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it.each(['server_is_overloaded', 'server_error'])('%s before any reply: asked again, and the caller hears the answer', async (code) => {
    const f = fetchSeq(() => sse(failed(code)), () => sse(text('The Commissioner is Joyce Ramnap.'), done));
    const r = await drain(streamChat(MSGS, [], new AbortController().signal, f));
    expect(r.error).toBeNull();
    expect(r.events).toEqual([{ type: 'text', delta: 'The Commissioner is Joyce Ramnap.' }]);
    expect(f).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.flat().join(' ')).toContain(`voice_local_llm_busy_retry model=gpt-6.2-sol code=${code}`);
  });

  // 24 Dec 2026: the account's per-minute allowance was full for 10 ms and seven practice calls went to the backup line.
  const limited = 'Rate limit reached on tokens per min (TPM): Limit 4000000. Please try again in 10ms.';
  it('over the per-minute limit, in the stream or as HTTP 429: asked again after the wait OpenAI names', async () => {
    const inStream = { type: 'response.failed', response: { error: { code: 'rate_limit_exceeded', message: limited } } };
    const http = () => new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: limited } }), { status: 429 });
    for (const first of [() => sse(inStream), http]) {
      const f = fetchSeq(first, () => sse(text('Hello.'), done));
      const r = await drain(streamChat(MSGS, [], new AbortController().signal, f));
      expect(r.error).toBeNull();
      expect(r.events).toEqual([{ type: 'text', delta: 'Hello.' }]);
    }
  });
  it('no credit left, or a wait too long for a caller: not asked again', async () => {
    for (const [code, message] of [['insufficient_quota', 'You exceeded your current quota.'], ['rate_limit_exceeded', 'Please try again in 20s.']]) {
      const f = fetchSeq(() => new Response(JSON.stringify({ error: { code, message } }), { status: 429 }));
      const r = await drain(streamChat(MSGS, [], new AbortController().signal, f));
      expect(r.error).not.toBeNull();
      expect(f).toHaveBeenCalledTimes(1);
    }
  });

  it('asked once more only: still busy, the reply fails as before (the call goes to the backup line)', async () => {
    const f = fetchSeq(() => sse(failed('server_is_overloaded')));
    const r = await drain(streamChat(MSGS, [], new AbortController().signal, f));
    expect(r.error?.message).toMatch(/Language model failed mid-reply \(server_is_overloaded\)/);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('never asked again once part of the reply was yielded', async () => {
    const f = fetchSeq(() => sse(text('The Commissioner'), failed('server_is_overloaded')), () => sse(text('again'), done));
    const r = await drain(streamChat(MSGS, [], new AbortController().signal, f));
    expect(r.events).toEqual([{ type: 'text', delta: 'The Commissioner' }]);
    expect(r.error?.message).toMatch(/server_is_overloaded/);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('other failures are not asked again', async () => {
    const f = fetchSeq(() => sse(failed('invalid_prompt')), () => sse(text('no'), done));
    const r = await drain(streamChat(MSGS, [], new AbortController().signal, f));
    expect(r.error?.message).toMatch(/invalid_prompt/);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('a caller who cancels during the wait is not asked for again', async () => {
    const ac = new AbortController();
    const f = fetchSeq(() => {
      setTimeout(() => ac.abort(new Error('barge-in')), 50);
      return sse(failed('server_is_overloaded'));
    }, () => sse(text('late'), done));
    const r = await drain(streamChat(MSGS, [], ac.signal, f));
    expect(r.error).not.toBeNull();
    expect(r.events).toEqual([]);
    expect(f).toHaveBeenCalledTimes(1);
  });
});
