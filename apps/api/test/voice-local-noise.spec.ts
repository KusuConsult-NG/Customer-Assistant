/**
 * Background noise (owner, 22 Dec 2026: "background noise usually messes up the
 * calls"). The line's loudness limits were fixed, so beside a generator every
 * frame passed as the caller's voice. NoiseFloor learns each call's background;
 * the speech here is a real recording with noise mixed in at a known level.
 */
import * as fs from 'fs';
import * as path from 'path';
import { NoiseFloor, noiseLimitsMode } from '../src/voice-local/noise';
import { measureCall, summarise } from '../src/voice-local/noise-report';
import { rms, toFrames, wavFile } from '../src/voice-local/pcm';
import { recordingChannel } from '../src/voice-local/replay';
import { dispatchDeepgram } from '../src/voice-local/stt';
import { CachedSpeech } from '../src/voice-local/tts';
import { BARGE_IN_RMS, CALLER_VOICE_RMS, VoiceSession } from '../src/voice-local/voice-session';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Repeatable noise of a given RMS (a small fixed-seed generator, so a failure can be reproduced). */
function noise(ms: number, level: number, seed = 1): Buffer {
  let x = seed;
  const n = ms * 8;
  const out = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out.writeInt16LE(Math.round((x / 0x7fffffff - 0.5) * 2 * Math.sqrt(3) * level), i * 2);
  }
  return out;
}
function mix(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i + 1 < a.length; i += 2) {
    out.writeInt16LE(Math.max(-32768, Math.min(32767, a.readInt16LE(i) + (i + 1 < b.length ? b.readInt16LE(i) : 0))), i);
  }
  return out;
}
const speech = fs.readFileSync(path.join(__dirname, '../../../data/voice-assets/governor/good-morning.wav')).subarray(44, 44 + 16_000 * 10);

/** Of the frames after the first 2 s, how many pass the call's own voice limit. */
function passing(audio: Buffer): number {
  const f = new NoiseFloor();
  let over = 0;
  let n = 0;
  toFrames(audio).forEach((frame, i) => {
    const level = rms(frame);
    f.add(level);
    if (i < 100) return;
    n++;
    if (level > f.limits().voice) over++;
  });
  return over / n;
}

describe('NoiseFloor', () => {
  it('keeps the fixed limits on a quiet line', () => {
    const f = new NoiseFloor();
    toFrames(noise(5_000, 40)).forEach((x) => f.add(rms(x)));
    expect(f.limits()).toEqual({ voice: CALLER_VOICE_RMS, loud: BARGE_IN_RMS });
  });

  it('keeps the fixed limits until it has heard a second of the line', () => {
    const f = new NoiseFloor();
    toFrames(noise(900, 800)).forEach((x) => f.add(rms(x)));
    expect(f.limits()).toEqual({ voice: CALLER_VOICE_RMS, loud: BARGE_IN_RMS });
  });

  it('steady noise that passed the fixed limit is no longer taken for a voice', () => {
    const generator = noise(8_000, 600);
    expect(toFrames(generator).every((x) => rms(x) > CALLER_VOICE_RMS)).toBe(true);
    expect(passing(generator)).toBeLessThan(0.01);
  });

  it('ten seconds of someone talking without a break, on a quiet line, is still a voice', () => {
    const fixed = toFrames(speech).slice(100).filter((x) => rms(x) > CALLER_VOICE_RMS).length / (toFrames(speech).length - 100);
    expect(passing(speech)).toBeGreaterThan(fixed * 0.9);
  });

  it('a caller speaking over the noise is still heard', () => {
    expect(passing(mix(speech, noise(10_000, 400)))).toBeGreaterThan(0.25);
  });

  it('never asks for more than a loud caller gives, however bad the noise', () => {
    const f = new NoiseFloor();
    toFrames(noise(5_000, 6_000)).forEach((x) => f.add(rms(x)));
    expect(f.limits().voice).toBeLessThanOrEqual(1_500);
    expect(f.limits().loud).toBeLessThanOrEqual(3_000);
  });

  it('follows the line back down when the noise stops', () => {
    const f = new NoiseFloor();
    toFrames(noise(5_000, 700)).forEach((x) => f.add(rms(x)));
    expect(f.limits().voice).toBeGreaterThan(CALLER_VOICE_RMS);
    toFrames(noise(3_000, 40)).forEach((x) => f.add(rms(x)));
    expect(f.limits().voice).toBe(CALLER_VOICE_RMS);
  });
});

describe('LOCAL_VOICE_NOISE_LIMITS', () => {
  afterEach(() => delete process.env.LOCAL_VOICE_NOISE_LIMITS);
  it.each([[undefined, 'shadow'], ['', 'shadow'], ['nonsense', 'shadow'], ['on', 'on'], ['1', 'on'], ['off', 'off'], ['0', 'off']])('%s is %s', (v, mode) => {
    if (v === undefined) delete process.env.LOCAL_VOICE_NOISE_LIMITS;
    else process.env.LOCAL_VOICE_NOISE_LIMITS = v;
    expect(noiseLimitsMode()).toBe(mode);
  });
});

it('recognition hands over how sure it was of the words', () => {
  const onFinal = jest.fn();
  dispatchDeepgram(
    { type: 'Results', is_final: true, speech_final: true, start: 0, duration: 2, channel: { alternatives: [{ transcript: 'What is she', confidence: 0.41, words: [{ end: 1 }] }] } },
    { onInterim: () => undefined, onFinal, onUtteranceEnd: () => undefined, onError: () => undefined },
  );
  expect(onFinal).toHaveBeenCalledWith('What is she', true, 1000, false, 0.41);
});

describe('on a noisy call', () => {
  async function call(mode: string | null) {
    if (mode) process.env.LOCAL_VOICE_NOISE_LIMITS = mode;
    else delete process.env.LOCAL_VOICE_NOISE_LIMITS;
    let stt: any = null;
    let clock = Date.now();
    const logs: Array<{ event: string; detail: any }> = [];
    let modelCalls = 0;
    const s = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev: any) => ((stt = ev), { send: () => undefined, close: () => undefined }),
        assistantVoice: new CachedSpeech({ name: 't', synthesize: async () => Buffer.alloc(320, 1) } as any, null),
        governorVoice: null,
        now: () => clock,
        llm: async function* () {
          modelCalls++;
          yield { type: 'text' as const, delta: 'How may I help you?' };
        },
        tools: [],
        runTool: async () => ({ ok: true }),
        log: (event: string, detail?: any) => logs.push({ event, detail }),
      } as any,
      { systemPrompt: 'test', opening: 'How may I help you today?', personal: [] },
    );
    await s.start();
    await wait(300);
    const play = (audio: Buffer) => toFrames(audio).forEach((f) => ((clock += 20), s.onCallerAudio(f)));
    return { s, play, logs, say: (t: string, c = 0.9) => stt.onFinal(t, true, 800, false, c), interim: (t: string) => stt.onInterim(t), calls: () => modelCalls, of: (e: string) => logs.filter((l) => l.event === e) };
  }
  afterEach(() => delete process.env.LOCAL_VOICE_NOISE_LIMITS);

  it('the trial changes nothing: words from the noise are still answered, and the log says they would not be', async () => {
    const c = await call(null);
    c.play(noise(6_000, 600));
    c.say('and then she', 0.38);
    await wait(400);
    expect(c.calls()).toBe(1);
    const [check] = c.of('voice_local_noise_check');
    expect(check.detail).toMatchObject({ mode: 'shadow', would_drop: true, words: 3, confidence: 0.38 });
    expect(check.detail.background).toBeGreaterThan(450);
    expect(JSON.stringify(check.detail)).not.toMatch(/then she/);
    await c.s.finish('completed');
  });

  it('switched on, words with only the noise behind them are not the caller’s', async () => {
    const c = await call('on');
    c.play(noise(6_000, 600));
    c.say('and then she');
    await wait(400);
    expect(c.calls()).toBe(0);
    expect(c.of('voice_local_words_without_voice')).toHaveLength(1);
    await c.s.finish('completed');
  });

  it('switched on, a caller speaking over the same noise is answered', async () => {
    const c = await call('on');
    c.play(noise(3_000, 400));
    c.play(mix(speech.subarray(0, 16_000 * 4), noise(4_000, 400, 7)));
    c.say('My street light is broken');
    await wait(400);
    expect(c.calls()).toBe(1);
    expect(c.of('voice_local_noise_check')[0].detail.would_drop).toBe(false);
    await c.s.finish('completed');
  });

  it('off: nothing is judged', async () => {
    const c = await call('off');
    c.play(noise(6_000, 600));
    c.say('and then she');
    await wait(400);
    expect(c.calls()).toBe(1);
    expect(c.of('voice_local_noise_check')).toHaveLength(0);
    await c.s.finish('completed');
  });

  it.each([['shadow', 1], ['on', 0]])('%s: words heard over noise louder than the fixed limit interrupt the agent %i time(s)', async (mode, times) => {
    const c = await call(mode);
    (c.s as any).responding = true;
    c.play(noise(5_000, 1_100));
    c.interim('the price is');
    expect(c.of('voice_local_barge_in')).toHaveLength(times);
    if (times) expect(c.of('voice_local_barge_in')[0].detail.would_hold).toBe(true);
    (c.s as any).responding = false;
    await c.s.finish('completed');
  });
});

describe('the noise report', () => {
  const stereo = (left: Buffer, right: Buffer) => {
    const out = Buffer.alloc(left.length * 2);
    for (let i = 0; i + 1 < left.length; i += 2) {
      out.writeInt16LE(left.readInt16LE(i), i * 2);
      out.writeInt16LE(i + 1 < right.length ? right.readInt16LE(i) : 0, i * 2 + 2);
    }
    return wavFile(out, 2);
  };

  it('reads each side of the recording', () => {
    const wav = stereo(noise(1_000, 500), Buffer.alloc(16_000));
    expect(rms(recordingChannel(wav, 0))).toBeGreaterThan(400);
    expect(rms(recordingChannel(wav, 1))).toBe(0);
  });

  it('tells a noisy call from a quiet one, and counts the sound over the agent', () => {
    const agent = speech.subarray(0, 16_000 * 8);
    const noisy = measureCall(noise(8_000, 1_100), agent);
    const quiet = measureCall(noise(8_000, 40), agent);
    expect(noisy.background).toBeGreaterThan(800);
    expect(noisy.noisy).toBe(true);
    expect(noisy.overAgentSecs.fixed).toBeGreaterThan(2);
    // The first second, before the background is known, still counts.
    expect(noisy.overAgentSecs.adaptive).toBeLessThanOrEqual(1);
    expect(quiet).toMatchObject({ noisy: false, overAgentSecs: { fixed: 0, adaptive: 0 } });
  });

  it('compares how often noisy and quiet calls went wrong', () => {
    const m = (noisy: boolean) => ({ ...measureCall(noise(2_000, noisy ? 700 : 40), Buffer.alloc(32_000)), noisy });
    expect(summarise([{ m: m(true), flagged: true }, { m: m(true), flagged: false }, { m: m(false), flagged: false }, { m: m(false), flagged: null }])).toEqual({
      noisy: { calls: 2, checked: 2, flagged: 1 },
      quiet: { calls: 2, checked: 1, flagged: 0 },
    });
  });
});
