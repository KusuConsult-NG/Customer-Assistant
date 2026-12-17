/**
 * @jest-environment ./test/host-typed-arrays-environment.js
 */
/**
 * Smart Turn (17 Dec 2026): the caller's sound judged for whether they have
 * finished. Its features must be Whisper's to the decimal, or the model reads
 * noise; it is only logged unless LOCAL_VOICE_SMART_TURN=on; and on, it never
 * ends a turn the caller is still speaking, nor a Hausa one.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  createLocalJudge,
  smartTurnMode,
  smartTurnQuietMs,
  smartTurnThreshold,
  upsample8kTo16k,
  whisperFeatures,
  type SmartTurnJudge,
} from '../src/voice-local/smart-turn';
import { dispatchDeepgram } from '../src/voice-local/stt';
import { CachedSpeech } from '../src/voice-local/tts';
import { VoiceSession } from '../src/voice-local/voice-session';

const reference: { features: number[][]; feature_mean: number; up: number[][] } = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures/smart-turn-reference.json'), 'utf8'),
);
const MODEL = path.join(__dirname, '../../../data/models/smart-turn/smart-turn-v3.2-cpu.onnx');
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Smart Turn features match Whisper', () => {
  it('log-mel features equal transformers WhisperFeatureExtractor on the same signal', () => {
    const x = new Float32Array(48_000);
    for (let i = 0; i < x.length; i++) {
      x[i] = 0.3 * Math.sin(((2 * Math.PI * 220 * i) / 16000) * (1 + i / 64000)) + 0.05 * Math.sin((2 * Math.PI * 1700 * i) / 16000) + 0.02 * Math.sin((i * i) / 7919);
    }
    const f = whisperFeatures(x);
    expect(f.length).toBe(80 * 800);
    for (const [m, t, want] of reference.features) expect({ m, t, got: f[m * 800 + t] }).toEqual({ m, t, got: expect.closeTo(want, 4) });
    const mean = f.reduce((a, b) => a + b, 0) / f.length;
    expect(mean).toBeCloseTo(reference.feature_mean, 5);
  });

  it('8 kHz phone audio is brought to 16 kHz as scipy resample_poly(x, 2, 1) does', () => {
    const s8 = Buffer.alloc(800 * 2);
    for (let j = 0; j < 800; j++) s8.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * j) / 8000) + 3000 * Math.sin((2 * Math.PI * 2900 * j) / 8000)), j * 2);
    const up = upsample8kTo16k(s8);
    expect(up.length).toBe(1600);
    for (const [k, want] of reference.up) expect({ k, got: up[k] }).toEqual({ k, got: expect.closeTo(want, 5) });
  });

  it('the model loads and answers a probability', async () => {
    const judge = await createLocalJudge(MODEL);
    const tone = Buffer.alloc(16_000 * 2);
    for (let i = 0; i < 16_000; i++) tone.writeInt16LE(Math.round(6000 * Math.sin(i / 3)), i * 2);
    const p = await judge.judge(tone);
    expect(p).toBeGreaterThanOrEqual(0);
    expect(p).toBeLessThanOrEqual(1);
    expect(await judge.judge(tone)).toBeCloseTo(p, 6);
  }, 30_000);
});

describe('Smart Turn settings', () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of ['LOCAL_VOICE_SMART_TURN', 'LOCAL_VOICE_SMART_TURN_THRESHOLD', 'LOCAL_VOICE_SMART_TURN_QUIET_MS']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('logs only, by default; on and off by LOCAL_VOICE_SMART_TURN', () => {
    delete process.env.LOCAL_VOICE_SMART_TURN;
    expect(smartTurnMode()).toBe('shadow');
    process.env.LOCAL_VOICE_SMART_TURN = 'on';
    expect(smartTurnMode()).toBe('on');
    process.env.LOCAL_VOICE_SMART_TURN = 'off';
    expect(smartTurnMode()).toBe('off');
  });

  it('threshold and quiet wait stay in their ranges', () => {
    delete process.env.LOCAL_VOICE_SMART_TURN_THRESHOLD;
    expect(smartTurnThreshold()).toBe(0.85);
    process.env.LOCAL_VOICE_SMART_TURN_THRESHOLD = '0.2';
    expect(smartTurnThreshold()).toBe(0.85);
    process.env.LOCAL_VOICE_SMART_TURN_THRESHOLD = '0.9';
    expect(smartTurnThreshold()).toBe(0.9);
    process.env.LOCAL_VOICE_SMART_TURN_QUIET_MS = '20';
    expect(smartTurnQuietMs()).toBe(300);
  });

  it('a finalised Deepgram result reaches the session marked as such', () => {
    const got: any[] = [];
    const ev = { onInterim: () => undefined, onFinal: (...a: any[]) => got.push(a), onUtteranceEnd: () => undefined, onError: () => undefined };
    dispatchDeepgram({ type: 'Results', is_final: true, speech_final: false, from_finalize: true, channel: { alternatives: [{ transcript: 'My road is broken', words: [] }] } }, ev);
    dispatchDeepgram({ type: 'Results', is_final: true, speech_final: false, from_finalize: true, channel: { alternatives: [{ transcript: '', words: [] }] } }, ev);
    expect(got).toEqual([
      ['My road is broken', false, undefined, true],
      ['', false, undefined, true],
    ]);
  });
});

describe('Smart Turn in a call', () => {
  const loud = Buffer.alloc(320);
  for (let i = 0; i < 160; i++) loud.writeInt16LE(Math.round(9000 * Math.sin(i / 2)), i * 2);
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.LOCAL_VOICE_SMART_TURN_QUIET_MS = '150';
  });
  afterEach(() => {
    for (const k of ['LOCAL_VOICE_SMART_TURN', 'LOCAL_VOICE_SMART_TURN_QUIET_MS']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  async function call(p: number, opts: { initialLanguage?: 'ha' } = {}) {
    const logs: Array<[string, any]> = [];
    let stt: any = null;
    let finalized = 0;
    let judged = 0;
    let models = 0;
    const judge: SmartTurnJudge = {
      judge: async () => {
        judged++;
        return p;
      },
    };
    const v = new CachedSpeech({ name: 't', synthesize: async () => Buffer.alloc(320) } as any, null);
    const s = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev: any) => {
          stt = ev;
          return { send: () => undefined, close: () => undefined, finalize: () => void finalized++ };
        },
        assistantVoice: v,
        hausaVoice: v,
        governorVoice: null,
        llm: async function* () {
          models++;
          yield { type: 'text' as const, delta: 'Which ward is that in?' };
        },
        tools: [],
        runTool: async () => ({ ok: true }),
        log: (e: string, d: any) => void logs.push([e, d]),
        smartTurn: judge,
      } as any,
      { systemPrompt: 'test', opening: 'Hello.', personal: [], ...(opts.initialLanguage ? { initialLanguage: opts.initialLanguage } : {}) },
    );
    await s.start();
    await wait(300);
    const speak = (frames: number) => {
      for (let i = 0; i < frames; i++) s.onCallerAudio(loud);
    };
    return { s, stt: () => stt, speak, logs, finalized: () => finalized, judged: () => judged, models: () => models };
  }
  const smartLog = (logs: Array<[string, any]>) => logs.filter(([e]) => e === 'voice_local_smart_turn').map(([, d]) => d);

  it('logs only by default: judged at the pause, never acted on; logs how much sooner it could have answered', async () => {
    delete process.env.LOCAL_VOICE_SMART_TURN;
    const t = await call(0.95);
    t.speak(40);
    await wait(300);
    expect(t.judged()).toBe(1);
    expect(t.finalized()).toBe(0);
    expect(t.models()).toBe(0);
    t.stt().onFinal('My road in Rantya is broken.', true);
    await wait(400);
    expect(t.models()).toBe(1);
    const [line] = smartLog(t.logs);
    expect(line).toMatchObject({ mode: 'shadow', ended_by: 'speech_final', checks: 1, false_finish: 0, last_p: 0.95, language: 'en' });
    expect(line.saved_ms).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(line)).not.toMatch(/Rantya|road/);
    await t.s.finish('completed');
  });

  it('a pause it called finished, after which the caller went on, is counted: a caller it would have cut off', async () => {
    delete process.env.LOCAL_VOICE_SMART_TURN;
    const t = await call(0.95);
    t.speak(40);
    await wait(300);
    t.speak(40);
    await wait(300);
    t.stt().onFinal('My road in Rantya is broken and the bridge too.', true);
    await wait(300);
    const [line] = smartLog(t.logs);
    expect(line).toMatchObject({ checks: 2, false_finish: 1 });
    await t.s.finish('completed');
  });

  it('on: a sure "finished" asks recognition to finalise, and the finalised words end the turn without waiting for its silence', async () => {
    process.env.LOCAL_VOICE_SMART_TURN = 'on';
    const t = await call(0.95);
    t.speak(40);
    await wait(300);
    expect(t.finalized()).toBe(1);
    t.stt().onFinal('My road in Rantya is broken.', false, undefined, true);
    await wait(400);
    expect(t.models()).toBe(1);
    expect(smartLog(t.logs)[0]).toMatchObject({ mode: 'on', ended_by: 'smart_turn' });
    await t.s.finish('completed');
  });

  it('on: an unsure model, or a caller who goes on before the words come back, leaves the turn to recognition', async () => {
    process.env.LOCAL_VOICE_SMART_TURN = 'on';
    const unsure = await call(0.4);
    unsure.speak(40);
    await wait(300);
    expect(unsure.finalized()).toBe(0);
    await unsure.s.finish('completed');

    const t = await call(0.95);
    t.speak(40);
    await wait(300);
    expect(t.finalized()).toBe(1);
    t.speak(5); // they went on
    t.stt().onFinal('My road in Rantya', false, undefined, true);
    await wait(300);
    expect(t.models()).toBe(0);
    t.stt().onFinal('is broken.', true);
    await wait(400);
    expect(t.models()).toBe(1);
    await t.s.finish('completed');
  });

  it('never judges a Hausa turn', async () => {
    process.env.LOCAL_VOICE_SMART_TURN = 'on';
    const t = await call(0.95, { initialLanguage: 'ha' });
    t.speak(40);
    await wait(300);
    expect(t.judged()).toBe(0);
    expect(t.finalized()).toBe(0);
    await t.s.finish('completed');
  });
});
