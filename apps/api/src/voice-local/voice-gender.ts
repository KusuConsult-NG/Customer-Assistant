/**
 * Whether a caller is a man or a woman, from their voice (owner's decision,
 * 30 Nov 2026: the agent should know without asking). Measured in code, on
 * the caller's own audio, from the pitch of their voice:
 *
 * - each 40 ms of the caller's speech gets a pitch by autocorrelation
 *   (70–350 Hz). A telephone line drops the fundamental below ~300 Hz, but
 *   the harmonics above it repeat at the same period, which is what this finds;
 * - after at least MIN_VOICED_WINDOWS of speech, the MEDIAN pitch decides:
 *   at or below MALE_MAX_HZ a man, at or above FEMALE_MIN_HZ a woman.
 *   Between the two it is NOT decided: deep women's and high men's voices
 *   (and children's) overlap there, and a wrong "sir" or "ma" is worse
 *   than neither. Do not lower FEMALE_MIN_HZ to catch more women without new
 *   evidence: on 603 Hausa, Igbo and Yoruba clips (22 Dec 2026) 175 Hz found
 *   nearly all the women but also called 39 of 282 men women; men with high
 *   voices sit at 182–200 Hz, exactly where most women do.
 *
 * Only the caller's leg is analysed, and only while the line is not
 * speaking, so the agent's own voice coming back down the line never counts.
 */
export type CallerGender = 'male' | 'female';

const RATE = 8000;
const MIN_HZ = 70;
const MAX_HZ = 350;
/** How alike a window is to itself one period later for it to count as voiced speech (0–1). */
const VOICED_CORRELATION = 0.6;
/** About 2.0 s of voiced speech before deciding (avoids locking on a single short word). */
export const MIN_VOICED_WINDOWS = 100;
export const MALE_MAX_HZ = 155;
export const FEMALE_MIN_HZ = 210;
/** Enough to decide well; analysis stops after this much voiced speech. */
const MAX_VOICED_WINDOWS = 600;

/** The pitch of one window of 8 kHz audio in Hz, or null when it is not voiced speech. */
export function windowPitchHz(samples: Int16Array): number | null {
  const n = samples.length;
  const minLag = Math.floor(RATE / MAX_HZ);
  const maxLag = Math.ceil(RATE / MIN_HZ);
  if (n < maxLag * 2) return null;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += samples[i];
  mean /= n;
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = samples[i] - mean;
  const corr = (lag: number) => {
    let num = 0;
    let a = 0;
    let b = 0;
    for (let i = 0; i + lag < n; i++) {
      num += x[i] * x[i + lag];
      a += x[i] * x[i];
      b += x[i + lag] * x[i + lag];
    }
    return a > 0 && b > 0 ? num / Math.sqrt(a * b) : 0;
  };
  let best = -1;
  let bestLag = 0;
  const r: number[] = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    const c = corr(lag);
    r[lag] = c;
    if (c > best) {
      best = c;
      bestLag = lag;
    }
  }
  if (best < VOICED_CORRELATION) return null;
  // A voice repeats at twice its period too: when half the lag is (nearly) as
  // alike, the shorter one is the period, not a pitch an octave too low.
  for (const div of [3, 2]) {
    const lag = Math.round(bestLag / div);
    if (lag >= minLag && (r[lag] ?? corr(lag)) >= 0.9 * best) {
      bestLag = lag;
      break;
    }
  }
  return RATE / bestLag;
}

/** The caller's voice, frame by frame: 20 ms frames of 8 kHz 16-bit audio, as AudioSocket sends them. */
export class VoiceGender {
  private prev: Int16Array | null = null;
  private readonly pitches: number[] = [];
  private windows = 0;

  /** A frame of the caller speaking. */
  add(frame: Buffer): void {
    const cur = new Int16Array(frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.length - (frame.length % 2)));
    if (this.pitches.length >= MAX_VOICED_WINDOWS) return;
    if (this.prev) {
      const win = new Int16Array(this.prev.length + cur.length);
      win.set(this.prev, 0);
      win.set(cur, this.prev.length);
      const hz = windowPitchHz(win);
      this.windows++;
      if (hz !== null) this.pitches.push(hz);
    }
    this.prev = cur;
  }

  /** Audio that was not analysed came between: the next frame starts a new window. */
  gap(): void {
    this.prev = null;
  }

  /** The median pitch so far and what it says; gender is null until there is enough speech, or when it is between the two ranges. */
  verdict(): { gender: CallerGender | null; hz: number | null; voiced: number } {
    const voiced = this.pitches.length;
    if (voiced < MIN_VOICED_WINDOWS) return { gender: null, hz: null, voiced };
    const sorted = [...this.pitches].sort((a, b) => a - b);
    const hz = Math.round(sorted[Math.floor(sorted.length / 2)]);
    const gender: CallerGender | null = hz <= MALE_MAX_HZ ? 'male' : hz >= FEMALE_MIN_HZ ? 'female' : null;
    return { gender, hz, voiced };
  }
}

/** Told to the model once the line knows (never heard by the caller). */
export function callerGenderNote(gender: CallerGender): string {
  return gender === 'male'
    ? '[Note from the system, not the caller: the caller is a man. Where a title fits, address him as "sir" (in Hausa "Malam", with the singular masculine forms such as "ka", "kana", "maka"; in Pidgin "Oga"). Never say how you know, and never ask the caller whether they are a man or a woman. If the caller says otherwise, follow what they say.]'
    : '[Note from the system, not the caller: the caller is a woman. Where a title fits, address her as "ma", never "madam" (in Hausa "Hajiya", with the singular feminine forms such as "ki", "kina", "miki"; in Pidgin "Ma"). Never say how you know, and never ask the caller whether they are a man or a woman. If the caller says otherwise, follow what they say.]';
}

/** What a stored or spoken value means: "male"/"sir"/"Malam"/"Oga" or "female"/"madam"/"Hajiya"; null for anything else. */
export function genderFrom(raw: unknown): CallerGender | null {
  const v = String(raw ?? '').trim().toLowerCase();
  if (/^(male|man|sir|mr|mister|malam|oga|gentleman)$/.test(v)) return 'male';
  if (/^(female|woman|madam|ma|ma'am|mrs|miss|ms|hajiya|lady)$/.test(v)) return 'female';
  return null;
}

/**
 * What a caller's record says, only when a PERSON said it: the caller, or
 * staff on the Call Review page. A gender an earlier call read from a voice
 * is left out: phones are shared, and about half of women's voices fall
 * between the two ranges, so a wrong "man" was never corrected and a woman
 * was called "sir" (22 Dec 2026). Each call's own voice decides again.
 */
export function checkedGender(metadata: unknown): CallerGender | null {
  const m = metadata as Record<string, unknown> | null;
  return m?.genderSource === 'caller' || m?.genderSource === 'staff' ? genderFrom(m.gender) : null;
}
