/**
 * Smart Turn v3.2 (Pipecat, BSD-2-Clause): does the caller's voice sound
 * finished? It reads the sound, not the words: a falling or rising tone, a
 * trailing "and…", a breath before more. Deepgram decides a turn has ended
 * only after 800 ms of silence, or 1.5 s after the last word when line noise
 * keeps its silence detector from firing; on 17 Dec 2026, 94 of 283 turns
 * waited for that 1.5 s.
 *
 * Checked on 300 labelled English clips from Pipecat's test set (150 finished,
 * 150 cut mid-sentence), first as recorded and then cut down to 8 kHz μ-law,
 * the sound this line gets: 92.3% and 92.0% right at 0.5. It also called about
 * one mid-sentence pause in ten finished, which is why the line first only
 * logs what it would have decided (LOCAL_VOICE_SMART_TURN, see
 * smartTurnMode). Hausa is not among its 23 languages, so Hausa turns are
 * never judged.
 *
 * The model is Whisper Tiny's encoder with a small head: it takes Whisper's
 * log-mel features of the last 8 s at 16 kHz. Those features are computed
 * here exactly as transformers' WhisperFeatureExtractor does (checked against
 * it in test/voice-local-smart-turn.spec.ts), so no Python is needed.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const SMART_TURN_RATE = 16_000;
const SECONDS = 8;
const N_SAMPLES = SMART_TURN_RATE * SECONDS;
const N_FFT = 400;
const HOP = 160;
const N_MELS = 80;
const N_FRAMES = N_SAMPLES / HOP; // 800: the last of the 801 STFT frames is dropped, as Whisper does.
const N_BINS = N_FFT / 2 + 1;

/** off: not loaded. shadow (the default): judged and logged, never acted on. on: a finished-sounding turn is answered sooner. */
export type SmartTurnMode = 'off' | 'shadow' | 'on';
export function smartTurnMode(): SmartTurnMode {
  const v = process.env.LOCAL_VOICE_SMART_TURN?.trim().toLowerCase();
  if (v === 'on') return 'on';
  if (v && /^(0|off|false|no)$/.test(v)) return 'off';
  return 'shadow';
}

/** How sure the model must be that the caller has finished before the line answers early (mode on). LOCAL_VOICE_SMART_TURN_THRESHOLD, 0.5–0.99. */
export const SMART_TURN_THRESHOLD = 0.85;
export function smartTurnThreshold(): number {
  const n = Number(process.env.LOCAL_VOICE_SMART_TURN_THRESHOLD?.trim());
  return Number.isFinite(n) && n >= 0.5 && n <= 0.99 ? n : SMART_TURN_THRESHOLD;
}

/** How long the caller must have been quiet before the model is asked (ms). LOCAL_VOICE_SMART_TURN_QUIET_MS, 150–800. */
export const SMART_TURN_QUIET_MS = 300;
export function smartTurnQuietMs(): number {
  const n = Number(process.env.LOCAL_VOICE_SMART_TURN_QUIET_MS?.trim());
  return Number.isFinite(n) && n >= 150 && n <= 800 ? Math.round(n) : SMART_TURN_QUIET_MS;
}

// ── 8 kHz → 16 kHz ──────────────────────────────────────────────────────────

/**
 * The low-pass for 2× upsampling, as scipy's resample_poly(x, 2, 1) makes it:
 * firwin(41, 0.5, window=("kaiser", 5.0)), scaled to a gain of 2. The model
 * is sensitive to how the missing upper band is filled, so this matches the
 * reference rather than being merely good.
 */
const UP_TAPS = (() => {
  const n = 41;
  const beta = 5.0;
  const i0 = (x: number) => {
    let sum = 1;
    let term = 1;
    for (let k = 1; k < 50; k++) {
      term *= (x / (2 * k)) ** 2;
      sum += term;
    }
    return sum;
  };
  const mid = (n - 1) / 2;
  const h = new Float64Array(n);
  let total = 0;
  for (let i = 0; i < n; i++) {
    const t = 0.5 * (i - mid);
    const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
    const w = i0(beta * Math.sqrt(1 - ((2 * i) / (n - 1) - 1) ** 2)) / i0(beta);
    h[i] = 0.5 * sinc * w;
    total += h[i];
  }
  for (let i = 0; i < n; i++) h[i] = (h[i] / total) * 2;
  return h;
})();

/** Signed 16-bit 8 kHz PCM (the AudioSocket frames) to float 16 kHz in [-1, 1]. */
export function upsample8kTo16k(slin8k: Buffer): Float32Array {
  const n = slin8k.length >> 1;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = slin8k.readInt16LE(i * 2) / 32768;
  const out = new Float32Array(n * 2);
  const half = (UP_TAPS.length - 1) / 2;
  for (let j = 0; j < out.length; j++) {
    // Output j = Σ h[k] · z[j - k + half], where z is x with a zero between samples: only even indices count.
    let acc = 0;
    const kStart = (j + half) % 2; // k with (j - k + half) even
    for (let k = kStart; k < UP_TAPS.length; k += 2) {
      const zi = j - k + half;
      if (zi < 0) break;
      const xi = zi >> 1;
      if (xi < n) acc += UP_TAPS[k] * x[xi];
    }
    out[j] = acc;
  }
  return out;
}

// ── Whisper log-mel features ────────────────────────────────────────────────

const HANN = (() => {
  // Periodic Hann, as transformers' window_function(400, "hann").
  const w = new Float64Array(N_FFT);
  for (let i = 0; i < N_FFT; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N_FFT);
  return w;
})();

const hzToMel = (f: number) => (f < 1000 ? (3 * f) / 200 : 15 + (Math.log(f / 1000) * 27) / Math.log(6.4));
const melToHz = (m: number) => (m < 15 ? (200 * m) / 3 : 1000 * Math.exp((Math.log(6.4) / 27) * (m - 15)));

/** Slaney mel filters, 80 × 201, as transformers' mel_filter_bank(201, 80, 0, 8000, 16000, norm="slaney", mel_scale="slaney"). */
const MEL = (() => {
  const mMin = hzToMel(0);
  const mMax = hzToMel(SMART_TURN_RATE / 2);
  const fPts = new Float64Array(N_MELS + 2);
  for (let i = 0; i < N_MELS + 2; i++) fPts[i] = melToHz(mMin + ((mMax - mMin) * i) / (N_MELS + 1));
  const filters: Float64Array[] = [];
  for (let m = 0; m < N_MELS; m++) {
    const row = new Float64Array(N_BINS);
    const enorm = 2 / (fPts[m + 2] - fPts[m]);
    for (let b = 0; b < N_BINS; b++) {
      const f = (b * (SMART_TURN_RATE / 2)) / (N_BINS - 1);
      const down = (f - fPts[m]) / (fPts[m + 1] - fPts[m]);
      const up = (fPts[m + 2] - f) / (fPts[m + 2] - fPts[m + 1]);
      row[b] = Math.max(0, Math.min(down, up)) * enorm;
    }
    filters.push(row);
  }
  return filters;
})();

/** First and last non-zero bin of each filter, so the product skips the zeros. */
const MEL_SPAN = MEL.map((row) => {
  let a = 0;
  while (a < N_BINS && row[a] === 0) a++;
  let b = N_BINS - 1;
  while (b > a && row[b] === 0) b--;
  return [a, b] as const;
});

/**
 * The power spectrum of one 400-sample frame, bins 0–200, by a four-step
 * FFT (400 = 16 × 25): sixteen-point DFTs of the real input, twiddles, then
 * twenty-five-point DFTs only for the bins needed. About 12,000 multiply-adds
 * a frame instead of 160,000 for the direct transform.
 */
const N1 = 16;
const N2 = 25;
const COS16 = Float64Array.from({ length: N1 * N1 }, (_, i) => Math.cos((-2 * Math.PI * Math.floor(i / N1) * (i % N1)) / N1));
const SIN16 = Float64Array.from({ length: N1 * N1 }, (_, i) => Math.sin((-2 * Math.PI * Math.floor(i / N1) * (i % N1)) / N1));
const COS25 = Float64Array.from({ length: N2 * N2 }, (_, i) => Math.cos((-2 * Math.PI * Math.floor(i / N2) * (i % N2)) / N2));
const SIN25 = Float64Array.from({ length: N2 * N2 }, (_, i) => Math.sin((-2 * Math.PI * Math.floor(i / N2) * (i % N2)) / N2));
const TW_COS = Float64Array.from({ length: N2 * N1 }, (_, i) => Math.cos((-2 * Math.PI * Math.floor(i / N1) * (i % N1)) / N_FFT));
const TW_SIN = Float64Array.from({ length: N2 * N1 }, (_, i) => Math.sin((-2 * Math.PI * Math.floor(i / N1) * (i % N1)) / N_FFT));
const aRe = new Float64Array(N2 * N1);
const aIm = new Float64Array(N2 * N1);

/** frame: 400 windowed samples; power: 201 bins out. */
export function powerSpectrum400(frame: Float64Array, power: Float64Array): void {
  // A[n2][k1] = Σ_n1 x[N2·n1 + n2] · W16^(n1·k1), times the twiddle W400^(n2·k1).
  for (let n2 = 0; n2 < N2; n2++) {
    for (let k1 = 0; k1 < N1; k1++) {
      let r = 0;
      let im = 0;
      const row = k1 * N1;
      for (let n1 = 0; n1 < N1; n1++) {
        const x = frame[N2 * n1 + n2];
        r += x * COS16[row + n1];
        im += x * SIN16[row + n1];
      }
      const t = n2 * N1 + k1;
      const c = TW_COS[t];
      const s = TW_SIN[t];
      aRe[t] = r * c - im * s;
      aIm[t] = r * s + im * c;
    }
  }
  // X[k1 + N1·k2] = Σ_n2 A[n2][k1] · W25^(n2·k2), for the bins up to 200.
  for (let k1 = 0; k1 < N1; k1++) {
    for (let k2 = 0; k2 < N2; k2++) {
      const k = k1 + N1 * k2;
      if (k >= N_BINS) break;
      let r = 0;
      let im = 0;
      const row = k2 * N2;
      for (let n2 = 0; n2 < N2; n2++) {
        const t = n2 * N1 + k1;
        const c = COS25[row + n2];
        const s = SIN25[row + n2];
        r += aRe[t] * c - aIm[t] * s;
        im += aRe[t] * s + aIm[t] * c;
      }
      power[k] = r * r + im * im;
    }
  }
}

/**
 * Whisper's log-mel features for the last 8 s of 16 kHz audio, as
 * WhisperFeatureExtractor(chunk_length=8)(audio, padding="max_length",
 * truncation=True, do_normalize=True): the audio normalised to zero mean and
 * unit variance, zeros after it to 8 s, a centred STFT (reflect padding),
 * power, Slaney mel, log10 floored at 1e-10, floored again at 8 below the
 * peak, then (x + 4) / 4. Returned as 80 rows of 800, flattened.
 */
export function whisperFeatures(audio16k: Float32Array): Float32Array {
  const real = audio16k.length > N_SAMPLES ? audio16k.subarray(audio16k.length - N_SAMPLES) : audio16k;
  const len = real.length;
  const wav = new Float64Array(N_SAMPLES);
  if (len > 0) {
    let mean = 0;
    for (let i = 0; i < len; i++) mean += real[i];
    mean /= len;
    let v = 0;
    for (let i = 0; i < len; i++) v += (real[i] - mean) ** 2;
    v /= len;
    const sd = Math.sqrt(v + 1e-7);
    for (let i = 0; i < len; i++) wav[i] = (real[i] - mean) / sd;
  }
  // Centre the frames: reflect N_FFT/2 samples at each end.
  const pad = N_FFT / 2;
  const padded = new Float64Array(N_SAMPLES + 2 * pad);
  padded.set(wav, pad);
  for (let i = 0; i < pad; i++) {
    padded[pad - 1 - i] = wav[i + 1];
    padded[pad + N_SAMPLES + i] = wav[N_SAMPLES - 2 - i];
  }
  const logSpec = new Float64Array(N_MELS * N_FRAMES);
  const frame = new Float64Array(N_FFT);
  const power = new Float64Array(N_BINS);
  let peak = -Infinity;
  // A frame wholly inside the zero padding has no energy: its value is the floor, log10(1e-10).
  const lastLive = Math.min(N_FRAMES - 1, Math.ceil((len + pad) / HOP));
  for (let t = 0; t < N_FRAMES; t++) {
    if (t > lastLive) {
      for (let m = 0; m < N_MELS; m++) logSpec[m * N_FRAMES + t] = -10;
      continue;
    }
    const start = t * HOP;
    for (let i = 0; i < N_FFT; i++) frame[i] = padded[start + i] * HANN[i];
    powerSpectrum400(frame, power);
    for (let m = 0; m < N_MELS; m++) {
      const row = MEL[m];
      const [a, z] = MEL_SPAN[m];
      let e = 0;
      for (let b = a; b <= z; b++) e += row[b] * power[b];
      const l = Math.log10(Math.max(e, 1e-10));
      logSpec[m * N_FRAMES + t] = l;
    }
  }
  for (let i = 0; i < logSpec.length; i++) if (logSpec[i] > peak) peak = logSpec[i];
  const out = new Float32Array(logSpec.length);
  for (let i = 0; i < logSpec.length; i++) out[i] = (Math.max(logSpec[i], peak - 8) + 4) / 4;
  return out;
}

// ── The model ───────────────────────────────────────────────────────────────

/** Where the model file is: LOCAL_VOICE_SMART_TURN_MODEL, else data/models/smart-turn in the image or the repository. */
export function smartTurnModelPath(): string | null {
  const set = process.env.LOCAL_VOICE_SMART_TURN_MODEL?.trim();
  const candidates = set
    ? [set]
    : [
        join(process.cwd(), 'data/models/smart-turn/smart-turn-v3.2-cpu.onnx'),
        join(__dirname, '../../../../data/models/smart-turn/smart-turn-v3.2-cpu.onnx'),
        join(__dirname, '../../../../../data/models/smart-turn/smart-turn-v3.2-cpu.onnx'),
      ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

export interface SmartTurnJudge {
  /** The probability (0–1) that the caller has finished, from their last 8 s of 8 kHz audio. */
  judge(slin8k: Buffer): Promise<number>;
}

/** The model in this thread: used inside the worker, and by tests. */
export async function createLocalJudge(path: string): Promise<SmartTurnJudge> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const ort = require('onnxruntime-node') as typeof import('onnxruntime-node');
  const session = await ort.InferenceSession.create(path, {
    executionMode: 'sequential',
    interOpNumThreads: 1,
    intraOpNumThreads: 1,
    graphOptimizationLevel: 'all',
  });
  const input = session.inputNames[0];
  const output = session.outputNames[0];
  return {
    async judge(slin8k: Buffer): Promise<number> {
      const features = whisperFeatures(upsample8kTo16k(slin8k));
      const result = await session.run({ [input]: new ort.Tensor('float32', features, [1, N_MELS, N_FRAMES]) });
      return Number((result[output].data as Float32Array)[0]);
    },
  };
}

/**
 * The model in a worker thread. The features take about 30 ms of arithmetic,
 * and the call's audio runs on the main thread in 20 ms frames: done there,
 * every caller's sound would stall while one caller's turn was judged.
 */
function workerJudge(script: string, path: string): Promise<SmartTurnJudge> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Worker } = require('node:worker_threads') as typeof import('node:worker_threads');
  const worker = new Worker(script, { workerData: { path } });
  worker.unref();
  const pending = new Map<number, { resolve: (p: number) => void; reject: (e: Error) => void }>();
  let next = 0;
  let failed: Error | null = null;
  const failAll = (e: Error) => {
    failed = e;
    for (const p of pending.values()) p.reject(e);
    pending.clear();
  };
  worker.on('message', (m: { id?: number; p?: number; error?: string; ready?: boolean }) => {
    if (m.id == null) return;
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error));
    else p.resolve(Number(m.p));
  });
  worker.on('error', (e) => failAll(e));
  worker.on('exit', (code) => failAll(new Error(`smart turn worker exited (${code})`)));
  return new Promise((resolve, reject) => {
    const onReady = (m: { ready?: boolean; error?: string }) => {
      if (m.ready) {
        worker.off('message', onReady);
        resolve({
          judge(slin8k: Buffer): Promise<number> {
            if (failed) return Promise.reject(failed);
            const id = next++;
            return new Promise<number>((res, rej) => {
              pending.set(id, { resolve: res, reject: rej });
              const copy = new Uint8Array(slin8k.length);
              copy.set(slin8k);
              worker.postMessage({ id, audio: copy }, [copy.buffer]);
            });
          },
        });
      } else if (m.error && (m as any).id == null) {
        worker.off('message', onReady);
        reject(new Error(m.error));
      }
    };
    worker.on('message', onReady);
    worker.once('error', reject);
  });
}

let loading: Promise<SmartTurnJudge | null> | null = null;

/**
 * The model, loaded once for the process. Null when it is off, when the file
 * or onnxruntime is missing, or when it fails to load: the line then ends
 * turns as it always has. Never throws.
 */
export function loadSmartTurn(log: (event: string, data?: Record<string, unknown>) => void = () => undefined): Promise<SmartTurnJudge | null> {
  if (smartTurnMode() === 'off') return Promise.resolve(null);
  loading ??= (async () => {
    const path = smartTurnModelPath();
    if (!path) {
      log('voice_local_smart_turn_unavailable', { reason: 'model file not found' });
      return null;
    }
    try {
      // The compiled worker sits next to this file; under ts-jest there is none, and the model runs here.
      const script = join(__dirname, 'smart-turn-worker.js');
      const judge = existsSync(script) ? await workerJudge(script, path) : await createLocalJudge(path);
      // One run on silence, so the first caller does not pay for the warm-up.
      await judge.judge(Buffer.alloc(16_000));
      log('voice_local_smart_turn_ready', { mode: smartTurnMode(), worker: existsSync(script) });
      return judge;
    } catch (err: any) {
      log('voice_local_smart_turn_unavailable', { reason: String(err?.message ?? err).slice(0, 200) });
      return null;
    }
  })();
  return loading;
}

/** Tests only. */
export function resetSmartTurnForTests(): void {
  loading = null;
}
