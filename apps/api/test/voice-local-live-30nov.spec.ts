/**
 * The owner's two test calls on 30 Nov 2026, after 58617a9 was deployed:
 *
 * English (13cb3172): the caller carried on three times while the answer was
 * prepared; each restart played a new filler (four in 24 s), the right
 * Commissioner was then held as "not searched" though two searches had run,
 * and a filler 0.35 s after a pause played over the caller.
 *
 * Hausa (9b49eaa7): the caller's "Eh" (yes) was written "Er?" by recognition;
 * the line waited 1.5 s more ("er" sounds unfinished), searched the records
 * for "Er?", and the model asked whether they could hear it.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { TtsCache } from '../src/voice-local/tts-cache';
import { ACK_AFTER_MS, asksForInformation, hausaShortYes, searchesSince, PREFETCHED_SEARCH_NOTE, VoiceSession } from '../src/voice-local/voice-session';
import { ALL_FILLERS, ALL_HAUSA_FILLERS } from '../src/voice-local/fillers';

// These tests cover the thank-you filler's behaviour when it is on; it is off by default since 19 Dec 2026
// (thanksFillerOn). The default is tested in voice-local.spec.ts.
process.env.LOCAL_VOICE_THANKS_FILLER = 'on';

jest.setTimeout(40_000);

const COMMISSIONER = 'The Commissioner for Information and Communication is Right Honourable Joyce Lohya Ramnap.';
const RESULT = { ok: true, speak: 'Commissioner for Information and Communication: Right Honourable Joyce Lohya Ramnap, M N I.', data: { found: true } };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Model = (m: ChatMessage[], call: number, signal?: AbortSignal) => AsyncGenerator<LlmEvent>;

async function call(model: Model, opts: { lang?: 'ha'; opening?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-live30-'));
  const cache = new TtsCache(dir);
  const said: string[] = [];
  const engine = (voice: string) => ({
    name: 'test',
    voice,
    synthesize: async (t: string) => {
      said.push(t);
      return Buffer.alloc(16 * 200, 1);
    },
  });
  const assistant = new CachedSpeech(engine('a') as any, cache);
  const hausa = new CachedSpeech(engine('h') as any, cache);
  for (const t of ALL_FILLERS) await assistant.speak(t, { alwaysCache: true });
  for (const t of ALL_HAUSA_FILLERS) await hausa.speak(t, { alwaysCache: true });
  said.length = 0;
  const requests: ChatMessage[][] = [];
  const tools: string[] = [];
  const logs: Array<{ event: string; data?: any }> = [];
  let stt: any = null;
  let n = 0;
  const s = new VoiceSession(
    {
      sendAudio: () => undefined,
      close: () => undefined,
      stt: async (ev: any) => {
        stt = ev;
        return { send: () => undefined, close: () => undefined };
      },
      assistantVoice: assistant,
      hausaVoice: hausa,
      governorVoice: null,
      llm: (m: ChatMessage[], _t: unknown, signal?: AbortSignal) => {
        requests.push(m.map((x) => ({ ...x })) as ChatMessage[]);
        return model(m, ++n, signal);
      },
      tools: [],
      runTool: async (name: string, args: any) => {
        tools.push(`${name}:${args?.query ?? ''}`);
        return name === 'search-knowledge' ? RESULT : { ok: true };
      },
      log: (event: string, data?: any) => logs.push({ event, data }),
    } as any,
    { systemPrompt: 'test', opening: opts.opening ?? 'Hello. How can I help you?', personal: [], ...(opts.lang ? { initialLanguage: opts.lang } : {}) },
  );
  await s.start();
  await wait(400);
  return {
    s,
    said,
    requests,
    tools,
    stt: () => stt,
    events: (e: string) => logs.filter((l) => l.event === e),
    cleanup: async () => {
      await s.finish('completed');
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The model is slow (`ms`), then says `text` (aborted replies say nothing). */
const slowly = (ms: number, text: string): Model =>
  async function* (_m, _n, signal) {
    await wait(ms);
    if (!signal?.aborted) yield { type: 'text', delta: text };
  };

describe('E1: one filler until the caller hears the answer', () => {
  it('replays 13cb3172: the caller carries on three times during a slow answer, and hears ONE filler, not four', async () => {
    const t = await call(slowly(3_000, 'Which ward is that in?'));
    t.stt().onFinal('My road in Rantya is broken.', true);
    for (const more of ['and the water pipe', 'is leaking too', 'near the market']) {
      await wait(ACK_AFTER_MS + 300); // the filler plays (once), then the caller carries on
      t.stt().onInterim(more);
      t.stt().onFinal(`${more}.`, true);
    }
    await wait(4_500);
    expect(t.events('voice_local_continuation').length).toBeGreaterThanOrEqual(2);
    expect(t.events('voice_local_ack')).toHaveLength(1);
    expect(t.said).toContain('Which ward is that in?');
    // After the answer, a second slow answer in the same call gets no repeated thank-you filler (owner, 16 Dec 2026).
    t.stt().onFinal('Gyel B ward.', true);
    await wait(ACK_AFTER_MS + 500);
    expect(t.events('voice_local_ack')).toHaveLength(1);
    await t.cleanup();
  });
});

describe('E2: a restarted reply keeps the searches already made', () => {
  it.each([['the line searched first', '1'], ['the model searched (line search off)', '0']])(
    'replays 13cb3172 (%s): after the caller carries on, the right Commissioner is spoken, not held',
    async (_label, prefetch) => {
      const saved = process.env.LOCAL_VOICE_PREFETCH_SEARCH;
      process.env.LOCAL_VOICE_PREFETCH_SEARCH = prefetch;
      try {
        // Call 1 searches (the model's own search) and is then slow and dropped when the caller carries on.
        // The restarted reply answers straight away, from the result already in the history.
        let slowOnce = true;
        const model: Model = async function* (m, n, signal) {
          const hasResult = m.some((x: any) => x.role === 'tool' || (x.role === 'user' && String(x.content).startsWith(PREFETCHED_SEARCH_NOTE)));
          if (!hasResult) {
            yield { type: 'tool_calls', calls: [{ id: `s${n}`, type: 'function', function: { name: 'search-knowledge', arguments: '{"query":"commissioner for information"}' } }] } as any;
            return;
          }
          if (slowOnce) {
            slowOnce = false;
            await wait(3_000); // the first answer is slow; the caller carries on meanwhile
          }
          if (!signal?.aborted) yield { type: 'text', delta: COMMISSIONER };
        };
        const t = await call(model);
        t.stt().onFinal('Who is the Commissioner for Information?', true);
        await wait(1_800);
        t.stt().onInterim('in plateau state');
        t.stt().onFinal('In Plateau State.', true);
        await wait(3_500);
        expect(t.events('voice_local_unsearched_office')).toHaveLength(0);
        expect(t.events('voice_local_unbacked_fact')).toHaveLength(0);
        expect(t.said).toContain(COMMISSIONER);
        await t.cleanup();
      } finally {
        if (saved === undefined) delete process.env.LOCAL_VOICE_PREFETCH_SEARCH;
        else process.env.LOCAL_VOICE_PREFETCH_SEARCH = saved;
      }
    },
  );

  it('searchesSince: the line\'s note and the model\'s search-knowledge results after the caller\'s message, nothing else', () => {
    const m: any[] = [
      { role: 'system', content: 's' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'old', function: { name: 'search-knowledge' } }] },
      { role: 'tool', tool_call_id: 'old', content: 'OLD RESULT' },
      { role: 'user', content: 'Who is the Commissioner?' },
      { role: 'user', content: `${PREFETCHED_SEARCH_NOTE}\nLINE RESULT` },
      { role: 'assistant', content: null, tool_calls: [{ id: 'a', function: { name: 'search-knowledge' } }, { id: 'b', function: { name: 'update-caller-profile' } }] },
      { role: 'tool', tool_call_id: 'a', content: 'MODEL RESULT' },
      { role: 'tool', tool_call_id: 'b', content: 'PROFILE SAVED' },
    ];
    const got = searchesSince(m, 3);
    expect(got).toContain('LINE RESULT');
    expect(got).toContain('MODEL RESULT');
    expect(got).not.toContain('OLD RESULT');
    expect(got).not.toContain('PROFILE SAVED');
    expect(searchesSince(m, -1)).toBe('');
  });
});

describe('E3: the filler waits, and never plays while the caller is making sound', () => {
  const loud = Buffer.alloc(320);
  for (let i = 0; i < 160; i++) loud.writeInt16LE(Math.round(9000 * Math.sin(i / 2)), i * 2);

  it(`no filler before ${ACK_AFTER_MS} ms; one after it on a slow answer`, async () => {
    const t = await call(slowly(3_000, 'Which ward is that in?'));
    expect(ACK_AFTER_MS).toBe(1_500); // was 0.35 s: it played over callers who had only paused
    t.stt().onFinal('My road in Rantya is broken.', true);
    await wait(1_100);
    expect(t.events('voice_local_ack')).toHaveLength(0);
    await wait(700);
    expect(t.events('voice_local_ack')).toHaveLength(1);
    await t.cleanup();
  });

  it('no filler while sound keeps coming from the caller (they are still talking)', async () => {
    const t = await call(slowly(3_000, 'Which ward is that in?'));
    t.stt().onFinal('My road in Rantya is broken.', true);
    const until = Date.now() + ACK_AFTER_MS + 600;
    while (Date.now() < until) {
      t.s.onCallerAudio(loud);
      await wait(20);
    }
    expect(t.events('voice_local_ack')).toHaveLength(0);
    await t.cleanup();
  });
});

describe('H: a Hausa "Eh" (yes) written as "Er?"', () => {
  it.each(['Er?', 'Eh.', 'Ee', 'I.', 'Iya', "Na'am", 'Haka ne.', 'To', 'Yauwa'])('%s is a short Hausa yes', (w) => {
    expect(hausaShortYes(w)).toBe(true);
  });
  it.each(["A'a", 'Aa', 'Er, my road is broken', 'Ina Rantya', 'Kana ji na?', ''])('%s is not', (w) => {
    expect(hausaShortYes(w)).toBe(false);
  });

  it('"Er?" and other short sounds are not questions for the records; a real question still is', () => {
    expect(asksForInformation('Er?')).toBe(false);
    expect(asksForInformation('Huh?')).toBe(false);
    expect(asksForInformation('Is the road open?')).toBe(true);
    expect(asksForInformation('Wane ne Kwamishinan Yada Labarai?')).toBe(true);
    expect(asksForInformation('Who is the Governor')).toBe(true);
  });

  it('replays 9b49eaa7: "Er?" after a Hausa question reaches the model as yes, with no extra wait and no search', async () => {
    const t = await call(slowly(200, 'To, mun gode. Yaya za mu taimaka maka yau?'), {
      lang: 'ha',
      opening: 'Barka da sake dawowa. Har yanzu daga Rantya kake kira?',
    });
    t.stt().onFinal('Er?', true);
    await wait(1_200); // well under the 1.5 s unfinished-sentence wait
    expect(t.events('voice_local_unfinished_wait')).toHaveLength(0);
    expect(t.events('voice_local_prefetched_search')).toHaveLength(0);
    expect(t.tools).toEqual([]);
    expect(t.requests).toHaveLength(1);
    const notes = t.requests[0].filter((x) => x.role === 'user').map((x) => String(x.content));
    expect(notes.some((c) => c.startsWith('[Note from the system') && c.includes('means yes'))).toBe(true);
    expect(t.events('voice_local_hausa_yes')).toHaveLength(1);
    await t.cleanup();
  });

  it('in English, "Er?" gets no yes note', async () => {
    const t = await call(slowly(200, 'Sorry, could you say that again?'), { opening: 'Are you still calling from Rantya?' });
    t.stt().onFinal('Er?', true);
    await wait(3_500); // "er" sounds unfinished in English: the line may wait 1.5 s for more
    expect(t.requests.length).toBeGreaterThanOrEqual(1);
    const last = t.requests[t.requests.length - 1];
    expect(last.some((x) => String(x.content ?? '').includes('means yes'))).toBe(false);
    await t.cleanup();
  });
});

describe('endpoint_ms when Hausa recognition sends its words only at the end of the turn', () => {
  it('times from the caller\'s own silence, not from words in an earlier turn', async () => {
    const logs: any[] = [];
    const t = await call(slowly(100, 'To.'), { lang: 'ha', opening: 'Har yanzu daga Rantya kake kira?' });
    t.stt().onInterim('hausa'); // an earlier word, then nothing until the end of the next turn
    await wait(4_600);
    t.stt().onFinal('Ina Rantya.', true, 1_500);
    await wait(800);
    const turn = t.events('voice_local_turn')[0]?.data;
    logs.push(turn);
    expect(turn.endpoint_ms).toBeGreaterThanOrEqual(1_400);
    expect(turn.endpoint_ms).toBeLessThan(2_500);
    await t.cleanup();
  });
});
