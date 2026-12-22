/**
 * The "I'm still with you" line (owner, 22 Dec 2026): only when it is needed,
 * so the call stays warm and calm. A pause is not a reason to speak; a caller
 * who has finished, is waiting, and has nothing on its way is. In trial
 * (`shadow`, the default) nothing is played: the log says when it would be.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { TtsCache } from '../src/voice-local/tts-cache';
import { VoiceSession } from '../src/voice-local/voice-session';
import { ALL_FILLERS, holdNeeded, type HoldState } from '../src/voice-local/fillers';

jest.setTimeout(30_000);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const KEYS = ['LOCAL_VOICE_HOLD_LINES', 'LOCAL_VOICE_HOLD_AFTER_MS', 'LOCAL_VOICE_THANKS_FILLER', 'LOCAL_VOICE_LOOKUP_LINES'];
const saved = KEYS.map((k) => process.env[k]);
beforeEach(() => {
  for (const k of KEYS) delete process.env[k];
  process.env.LOCAL_VOICE_HOLD_AFTER_MS = '1000';
});
afterAll(() => KEYS.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i]))));

describe('whether the caller needs to hear anything', () => {
  const waiting: HoldState = { replyStarted: false, greeting: false, distress: false, fillerSaid: false, callerQuietMs: 3_000, finishedScore: 0.9, replyComingMs: null };
  it.each([
    ['a finished caller with nothing on its way', {}, 'needed'],
    ['no opinion from Smart Turn (Hausa)', { finishedScore: null }, 'needed'],
    ['the reply has started', { replyStarted: true }, 'reply_started'],
    ['the reply is being turned into speech', { replyComingMs: 400 }, 'reply_coming'],
    ['the reply was on its way but is late', { replyComingMs: 2_500 }, 'needed'],
    ['the caller is still making sound', { callerQuietMs: 200 }, 'caller_speaking'],
    ['the caller sounded mid-sentence', { finishedScore: 0.2 }, 'caller_not_finished'],
    ['a filler was already said for this reply', { fillerSaid: true }, 'already_said'],
    ['the caller is distressed', { distress: true }, 'distress'],
    ['the greeting is still playing', { greeting: true }, 'greeting'],
  ] as Array<[string, Partial<HoldState>, string]>)('%s: %s', (_n, change, want) => {
    expect(holdNeeded({ ...waiting, ...change })).toBe(want);
  });
});

describe('on a call', () => {
  async function call(modelMs: number, opts: { voiceMs?: number } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-hold-'));
    const cache = new TtsCache(dir);
    let voiceMs = 0;
    const voice = new CachedSpeech(
      { name: 'test', voice: 'v', synthesize: async () => (await wait(voiceMs), Buffer.alloc(16 * 200, 1)) } as any,
      cache,
    );
    for (const t of ALL_FILLERS) await voice.speak(t, { alwaysCache: true });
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
        llm: async function* (_m: ChatMessage[], _t, signal): AsyncGenerator<LlmEvent> {
          await wait(modelMs);
          if (!signal?.aborted) yield { type: 'text', delta: 'Has this been reported to any government office?' };
        },
        tools: [],
        runTool: async () => ({ ok: true }),
        log: (event, data) => logs.push({ event, data }),
      },
      { systemPrompt: 'test', opening: 'Hello. How may I help you today?', personal: [] },
    );
    await s.start();
    await wait(400);
    voiceMs = opts.voiceMs ?? 0;
    return {
      s,
      events: (e: string) => logs.filter((l) => l.event === e).map((l) => l.data),
      say: (t: string) => stt.onFinal(t, true),
      end: async () => {
        await s.finish('completed');
        fs.rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  it('switched on: a caller left waiting hears "I\'m still with you" once', async () => {
    process.env.LOCAL_VOICE_HOLD_LINES = 'on';
    const t = await call(3_500);
    t.say('The borehole in Rantya is broken.');
    await wait(4_200);
    expect(t.events('voice_local_hold_line').map((d) => d.text)).toEqual(["I'm still with you, one moment please."]);
    expect(t.events('voice_local_turn')[0]).toMatchObject({ filler: 'hold' });
    await t.end();
  });

  it('in trial, the default: nothing is played, and the log says when it would have been and how long the reply still took', async () => {
    const t = await call(2_500);
    t.say('The borehole in Rantya is broken.');
    await wait(3_200);
    expect(t.events('voice_local_hold_line')).toEqual([]);
    expect(t.events('voice_local_hold_check')).toEqual([expect.objectContaining({ mode: 'shadow', verdict: 'needed' })]);
    const turn = t.events('voice_local_turn')[0];
    expect(turn.filler).toBeNull();
    expect(turn.first_audio_ms - turn.hold_ms).toBeGreaterThan(800);
    await t.end();
  });

  it('silent when the reply is on its way', async () => {
    process.env.LOCAL_VOICE_HOLD_LINES = 'on';
    const t = await call(700, { voiceMs: 1_000 });
    t.say('The borehole in Rantya is broken.');
    await wait(2_400);
    expect(t.events('voice_local_hold_line')).toEqual([]);
    expect(t.events('voice_local_turn')).toHaveLength(1);
    await t.end();
  });

  it('silent after "let me check", and on words of distress', async () => {
    process.env.LOCAL_VOICE_HOLD_LINES = 'on';
    process.env.LOCAL_VOICE_HOLD_AFTER_MS = '1800';
    const asked = await call(3_500);
    asked.say('Who is the Commissioner for Health?');
    const hurt = await call(3_500);
    hurt.say('There is a fire in my house, please help.');
    await wait(3_300);
    expect(asked.events('voice_local_lookup_line')).toHaveLength(1);
    expect(asked.events('voice_local_hold_line')).toEqual([]);
    expect(hurt.events('voice_local_hold_line')).toEqual([]);
    await asked.end();
    await hurt.end();
  });

  it('never over a caller who is making sound', async () => {
    process.env.LOCAL_VOICE_HOLD_LINES = 'on';
    const t = await call(3_000);
    t.say('The borehole in Rantya is broken.');
    const loud = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) loud.writeInt16LE(i % 20 < 10 ? 6_000 : -6_000, i * 2);
    const talking = setInterval(() => t.s.onCallerAudio(loud), 20);
    await wait(2_500);
    clearInterval(talking);
    expect(t.events('voice_local_hold_line')).toEqual([]);
    await t.end();
  });

  it('"let me check" is held back too when the answer is on its way', async () => {
    process.env.LOCAL_VOICE_HOLD_LINES = 'on';
    const t = await call(1_200, { voiceMs: 900 });
    t.say('Who is the Commissioner for Health?');
    await wait(2_600);
    expect(t.events('voice_local_lookup_line')).toEqual([]);
    expect(t.events('voice_local_turn')).toHaveLength(1);
    await t.end();
  });

  it('LOCAL_VOICE_HOLD_LINES=off: not judged at all', async () => {
    process.env.LOCAL_VOICE_HOLD_LINES = 'off';
    const t = await call(2_000);
    t.say('The borehole in Rantya is broken.');
    await wait(2_500);
    expect(t.events('voice_local_hold_check')).toEqual([]);
    await t.end();
  });
});
