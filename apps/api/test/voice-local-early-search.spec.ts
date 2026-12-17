/**
 * The knowledge search starts at the caller's pause (17 Dec 2026). The line
 * already searched with the caller's words before asking the model, but only
 * once recognition had ended the turn (0.8–1.5 s after they stopped); replies
 * that needed a search took 6.6 s of silence against 3.7 s. Now it starts as
 * soon as they pause after a question, and is used only for the same question.
 */
import { CachedSpeech } from '../src/voice-local/tts';
import { sameQuestion, VoiceSession } from '../src/voice-local/voice-session';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('sameQuestion', () => {
  it('the same words, punctuation and case aside', () => {
    expect(sameQuestion('who is the commissioner for information', 'Who is the Commissioner for Information?')).toBe(true);
    expect(sameQuestion('Who is the Commissioner for Information? Um', 'Who is the Commissioner for Information?')).toBe(true);
  });
  it('not when the caller said more that matters, or something else', () => {
    expect(sameQuestion('Who is the Commissioner for', 'Who is the Commissioner for Health?')).toBe(false);
    expect(sameQuestion('Who is the Commissioner for Information', 'Who is the Commissioner for Information and Communication in Plateau?')).toBe(false);
    expect(sameQuestion('', 'Who is the Governor?')).toBe(false);
  });
});

describe('the search starts at the caller pause', () => {
  const loud = Buffer.alloc(320);
  for (let i = 0; i < 160; i++) loud.writeInt16LE(Math.round(9000 * Math.sin(i / 2)), i * 2);
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.LOCAL_VOICE_SMART_TURN_QUIET_MS = '150';
  });
  afterEach(() => {
    for (const k of ['LOCAL_VOICE_SMART_TURN_QUIET_MS', 'LOCAL_VOICE_EARLY_SEARCH']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  async function call() {
    const searches: string[] = [];
    const logs: Array<[string, any]> = [];
    const requests: any[][] = [];
    let stt: any = null;
    const v = new CachedSpeech({ name: 't', synthesize: async () => Buffer.alloc(320) } as any, null);
    const s = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev: any) => {
          stt = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: v,
        governorVoice: null,
        llm: async function* (m: any[]) {
          requests.push(m.map((x) => ({ ...x })));
          yield { type: 'text' as const, delta: 'The Commissioner for Information is Joyce Ramnap.' };
        },
        tools: [],
        runTool: async (name: string, args: any) => {
          if (name === 'search-knowledge') searches.push(String(args.query));
          return { ok: true, speak: 'The Commissioner for Information and Communication is Joyce Lohya Ramnap.', data: { found: true } };
        },
        log: (e: string, d: any) => void logs.push([e, d]),
      } as any,
      { systemPrompt: 'test', opening: 'Hello.', personal: [] },
    );
    await s.start();
    await wait(300);
    const speak = (frames: number) => {
      for (let i = 0; i < frames; i++) s.onCallerAudio(loud);
    };
    return { s, stt: () => stt, speak, searches, logs, requests };
  }
  const prefetchLog = (logs: Array<[string, any]>) => logs.filter(([e]) => e === 'voice_local_prefetched_search').map(([, d]) => d);

  it('searched at the pause with the words heard so far; the turn then uses that search, not a second one', async () => {
    const t = await call();
    t.speak(30);
    t.stt().onInterim('Who is the Commissioner for Information?');
    await wait(300);
    expect(t.searches).toEqual(['Who is the Commissioner for Information?']);
    t.stt().onFinal('Who is the Commissioner for Information?', true);
    await wait(500);
    expect(t.searches).toHaveLength(1);
    expect(prefetchLog(t.logs)[0]).toMatchObject({ found: true, early: true });
    expect(prefetchLog(t.logs)[0].early_ms).toBeGreaterThanOrEqual(0);
    expect(t.requests[0].some((m: any) => String(m.content).includes('Joyce Lohya Ramnap'))).toBe(true);
    await t.s.finish('completed');
  });

  it('a different final question is searched again with its own words', async () => {
    const t = await call();
    t.speak(30);
    t.stt().onInterim('Who is the Commissioner for Information?');
    await wait(300);
    t.speak(30);
    t.stt().onFinal('Who is the Commissioner for Information and Communication in Plateau State?', true);
    await wait(500);
    expect(t.searches).toEqual(['Who is the Commissioner for Information?', 'Who is the Commissioner for Information and Communication in Plateau State?']);
    expect(t.logs.some(([e]) => e === 'voice_local_early_search_unused')).toBe(true);
    expect(prefetchLog(t.logs)[0].early).toBeUndefined();
    await t.s.finish('completed');
  });

  it('nothing early for words that are not a question for the records, nor with LOCAL_VOICE_EARLY_SEARCH=off', async () => {
    const t = await call();
    t.speak(30);
    t.stt().onInterim('Okay.');
    await wait(300);
    expect(t.searches).toEqual([]);
    await t.s.finish('completed');

    process.env.LOCAL_VOICE_EARLY_SEARCH = 'off';
    const off = await call();
    off.speak(30);
    off.stt().onInterim('Who is the Commissioner for Information?');
    await wait(300);
    expect(off.searches).toEqual([]);
    off.stt().onFinal('Who is the Commissioner for Information?', true);
    await wait(500);
    expect(off.searches).toEqual(['Who is the Commissioner for Information?']);
    await off.s.finish('completed');
  });
});
