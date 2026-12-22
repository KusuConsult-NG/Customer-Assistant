/**
 * The background on each call (owner, 22 Dec 2026: "background noise usually
 * messes up the calls").
 *
 * The line decided what was the caller's voice from fixed loudness limits.
 * Beside a generator or in a market the background alone passes them, so
 * words recognition wrote from the noise counted as the caller's, and any two
 * of them stopped the agent. NoiseFloor learns the background of this call
 * and raises both limits above it; on a quiet line they stay as they were.
 *
 * What it cannot do: tell the caller from another person talking near them as
 * loudly. That needs voice isolation, a different tool.
 *
 * LOCAL_VOICE_NOISE_LIMITS: `shadow` (default) changes nothing and logs what
 * the raised limits would have done (voice_local_noise_check, and would_hold
 * on voice_local_barge_in; turn-latency.py summarises them); `on` uses them;
 * `off` does not judge. A limit too high leaves a quiet caller unheard, which
 * is worse than the noise: read the trial before turning it on.
 */
export type NoiseLimitsMode = 'off' | 'shadow' | 'on';

export function noiseLimitsMode(): NoiseLimitsMode {
  const v = process.env.LOCAL_VOICE_NOISE_LIMITS?.trim().toLowerCase();
  if (v === 'on' || v === '1' || v === 'true') return 'on';
  if (v === 'off' || v === '0' || v === 'false') return 'off';
  return 'shadow';
}

/** A caller frame louder than this (RMS) is someone speaking, on a quiet line. */
export const CALLER_VOICE_RMS = 300;
/** Caller audio louder than this, with words recognised, while we talk = barge-in, on a quiet line. */
export const BARGE_IN_RMS = 900;

/** How far above the background the caller must be: 6 dB for a voice, 8 dB to stop the agent. */
const VOICE_OVER_NOISE = 2;
const LOUD_OVER_NOISE = 2.5;
/** However bad the noise, a caller speaking up is still heard. */
const MAX_VOICE_LIMIT = 1_500;
const MAX_LOUD_LIMIT = 3_000;

/** The last 10 s of the caller's side, in 20 ms frames. */
const WINDOW = 500;
/** Judged once a second has been heard. */
const MIN_FRAMES = 50;
/** Worked out again every 200 ms. */
const EVERY = 10;

/**
 * The background level: the level the quietest tenth of the last 10 s stays
 * under. People pause between words, so speech does not raise it; steady
 * noise does, because it fills the pauses.
 */
export class NoiseFloor {
  private readonly levels: number[] = [];
  private next = 0;
  private since = 0;
  private background = 0;

  add(level: number): void {
    if (this.levels.length < WINDOW) this.levels.push(level);
    else {
      this.levels[this.next] = level;
      this.next = (this.next + 1) % WINDOW;
    }
    if (++this.since < EVERY || this.levels.length < MIN_FRAMES) return;
    this.since = 0;
    const sorted = Float64Array.from(this.levels).sort();
    this.background = sorted[Math.floor(sorted.length / 10)];
  }

  /** The background now (RMS); 0 until a second has been heard. */
  get level(): number {
    return this.background;
  }

  /** What counts as the caller's voice, and as loud enough to stop the agent, on this call now. */
  limits(): { voice: number; loud: number } {
    return {
      voice: Math.min(MAX_VOICE_LIMIT, Math.max(CALLER_VOICE_RMS, this.background * VOICE_OVER_NOISE)),
      loud: Math.min(MAX_LOUD_LIMIT, Math.max(BARGE_IN_RMS, this.background * LOUD_OVER_NOISE)),
    };
  }
}
