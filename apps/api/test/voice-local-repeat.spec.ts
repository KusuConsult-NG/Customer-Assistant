/**
 * Callers repeating themselves into a slow answer (30 Nov 2026: answers took
 * about 5 s, some 10–16 s). A repeat or a "hello?" while the answer is being
 * prepared no longer drops it and starts again; and when nothing has been
 * heard a few seconds on, one approved "I'm still with you" line plays
 * (fillers.ts HOLD_LINES).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { TtsCache } from '../src/voice-local/tts-cache';
import { holdAfterMs, repeatOrCheckIn, VoiceSession } from '../src/voice-local/voice-session';
import { ALL_FILLERS, ALL_HAUSA_FILLERS, ALL_PIDGIN_FILLERS, HAUSA_HOLD_LINES, HOLD_LINES, PIDGIN_HOLD_LINES, holdPool } from '../src/voice-local/fillers';

jest.setTimeout(30_000);

describe('a repeat is told from new words', () => {
  const asked = 'My road in Rantya is broken and the water pipe is leaking.';
  it.each([
    ['hello?', 'repeat'],
    ['Hello hello', 'repeat'],
    ['Are you there?', 'repeat'],
    ['Can you hear me?', 'repeat'],
    ['You dey hear me?', 'repeat'],
    ['Kana ji na?', 'repeat'],
    ['I said my road in Rantya is broken.', 'repeat'],
    ['The water pipe is leaking in Rantya.', 'repeat'],
    ['Wait, wait please', 'new'],
    ['Hold on, there is more', 'new'],
    ['Also the school roof fell down yesterday.', 'new'],
    ['Rantya', 'undecided'],
    ['The road', 'undecided'],
  ] as const)('%s → %s', (said, want) => {
    expect(repeatOrCheckIn(said, asked)).toBe(want);
  });

  it('the approved hold lines, in every language, recorded ahead with the other fillers', () => {
    expect(HOLD_LINES).toEqual(['I heard you. Just a moment.', "I'm still with you, one moment please.", "Thank you for waiting, I'm nearly there.", 'Still here with you, just a few seconds.']);
    expect(HAUSA_HOLD_LINES).toEqual(['Na ji. Dan jira kadan.', 'Ina nan, dan jira kadan.', 'Na gode da hakuri, kusan na gama.']);
    expect(PIDGIN_HOLD_LINES).toEqual(['I don hear you. Small time.', 'I still dey here with you, abeg wait small.', 'Thank you as you dey wait, I don almost finish.']);
    for (const l of HOLD_LINES) expect(ALL_FILLERS).toContain(l);
    for (const l of HAUSA_HOLD_LINES) expect(ALL_HAUSA_FILLERS).toContain(l);
    for (const l of PIDGIN_HOLD_LINES) expect(ALL_PIDGIN_FILLERS).toContain(l);
    expect(holdPool('ha')).toBe(HAUSA_HOLD_LINES);
    const saved = process.env.LOCAL_VOICE_HOLD_AFTER_MS;
    try {
      delete process.env.LOCAL_VOICE_HOLD_AFTER_MS;
      expect(holdAfterMs()).toBe(3_000);
      process.env.LOCAL_VOICE_HOLD_AFTER_MS = '0';
      expect(holdAfterMs()).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.LOCAL_VOICE_HOLD_AFTER_MS;
      else process.env.LOCAL_VOICE_HOLD_AFTER_MS = saved;
    }
  });
});

describe('on a call', () => {
  /** A session whose model takes `modelMs` to answer, with every filler on disk. */
  async function call(modelMs: number) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-repeat-'));
    const cache = new TtsCache(dir);
    const said: string[] = [];
    const engine = { name: 'test', voice: 'v', synthesize: async (t: string) => (said.push(t), Buffer.alloc(16 * 200, 1)) };
    const voice = new CachedSpeech(engine as any, cache);
    for (const t of ALL_FILLERS) await voice.speak(t, { alwaysCache: true });
    said.length = 0;
    const requests: ChatMessage[][] = [];
    const logs: Array<{ event: string; data?: any }> = [];
    let stt: any = null;
    const s = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev) => {
          stt = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: voice,
        governorVoice: null,
        llm: async function* (m: ChatMessage[], _t, signal): AsyncGenerator<LlmEvent> {
          requests.push(m.map((x) => ({ ...x })) as ChatMessage[]);
          await new Promise((r) => setTimeout(r, modelMs));
          if (!signal?.aborted) yield { type: 'text', delta: 'Which ward is that in?' };
        },
        tools: [],
        runTool: async () => ({ ok: true }),
        log: (event, data) => logs.push({ event, data }),
      },
      { systemPrompt: 'test', opening: 'Hello.', personal: [] },
    );
    await s.start();
    await new Promise((r) => setTimeout(r, 400));
    const cleanup = async () => {
      await s.finish('completed');
      fs.rmSync(dir, { recursive: true, force: true });
    };
    return { s, said, requests, logs, stt: () => stt, cleanup, events: (e: string) => logs.filter((l) => l.event === e) };
  }
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('a "hello?" into the wait keeps the answer being prepared: one request, answered once', async () => {
    const t = await call(1_500);
    t.stt().onFinal('My road in Rantya is broken.', true);
    await wait(500);
    t.stt().onInterim('hello');
    t.stt().onFinal('Hello?', true);
    await wait(1_600);
    expect(t.requests).toHaveLength(1);
    expect(t.said).toContain('Which ward is that in?');
    expect(t.events('voice_local_repeat_ignored')).toHaveLength(1);
    expect(t.events('voice_local_continuation')).toHaveLength(0);
    // Kept in the call record as said.
    expect(t.s.transcript.some((x: any) => x.role === 'user' && x.message === 'Hello?')).toBe(true);
    await t.cleanup();
  });

  it('the caller saying it all again keeps the answer too', async () => {
    const t = await call(1_500);
    t.stt().onFinal('My road in Rantya is broken.', true);
    await wait(500);
    t.stt().onInterim('my road in rantya is broken');
    t.stt().onFinal('I said my road in Rantya is broken.', true);
    await wait(1_600);
    expect(t.requests).toHaveLength(1);
    expect(t.events('voice_local_repeat_kept_reply')).toHaveLength(1);
    await t.cleanup();
  });

  it('new words still drop the half-made answer and answer the whole thing', async () => {
    const t = await call(1_500);
    t.stt().onFinal('My road in Rantya is broken.', true);
    await wait(500);
    t.stt().onInterim('also the school roof fell down');
    t.stt().onFinal('Also the school roof fell down.', true);
    await wait(2_000);
    expect(t.events('voice_local_continuation')).toHaveLength(1);
    expect(t.requests.length).toBeGreaterThanOrEqual(2);
    expect(String(t.requests[t.requests.length - 1].filter((m) => m.role === 'user').pop()?.content)).toContain('school roof');
    await t.cleanup();
  });

  it('nothing heard 3 s on: one approved hold line, once per turn, and never when the answer comes first', async () => {
    const slow = await call(4_500);
    slow.stt().onFinal('My road in Rantya is broken.', true);
    await wait(4_000);
    const holds = slow.events('voice_local_hold_line');
    expect(holds).toHaveLength(1);
    expect(HOLD_LINES).toContain(holds[0].data.text);
    expect(holds[0].data.ms).toBeGreaterThanOrEqual(2_900);
    await slow.cleanup();

    const quick = await call(500);
    quick.stt().onFinal('My road in Rantya is broken.', true);
    await wait(3_600);
    expect(quick.events('voice_local_hold_line')).toHaveLength(0);
    await quick.cleanup();
  });
});
