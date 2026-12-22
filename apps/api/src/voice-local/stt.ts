import { localLineRecognitionTerms } from '../agent-tools/plateau-vocabulary';
import WebSocket from 'ws';
import { deepgramListenUrl } from '../telephony/voice-ai.service';
import { FRAME_BYTES, FRAME_MS, SAMPLE_RATE } from './audiosocket';
import { rms, wavFile } from './pcm';

export interface SttEvents {
  /** Words heard so far in the current stretch (interim results included). */
  onInterim(text: string): void;
  /**
   * A finalised piece; `endOfTurn` when Deepgram judged the caller stopped.
   * `silenceMs`: how much silence after the last word Deepgram had heard when
   * it judged so (its own audio clock), when it says. `confidence`: how sure
   * recognition was of the words (0–1), when it says.
   */
  onFinal(text: string, endOfTurn: boolean, silenceMs?: number, fromFinalize?: boolean, confidence?: number): void;
  /** Deepgram's word-gap detector: the caller has stopped, whatever endpointing said. */
  onUtteranceEnd(silenceMs?: number): void;
  onError(err: Error): void;
}

export interface SttStream {
  send(slin: Buffer): void;
  close(): void;
  /** Ask recognition to finalise the words it holds now (Deepgram `Finalize`): the answer comes back marked fromFinalize. */
  finalize?(): void;
}

export type SttLanguage = 'en' | 'ha';

export type SttFactory = (events: SttEvents, opts?: { language?: SttLanguage }) => Promise<SttStream>;

/**
 * The line's recognition model. nova-3, measured on the caller's side of four
 * real calls on 26 Nov 2026: nova-2 heard "In 10/26?" for "in 2026" and lost
 * "calling" and "projects"; nova-3 got all three in every setting.
 * LOCAL_VOICE_STT_MODEL overrides it; DEEPGRAM_MODEL is the old Twilio path's.
 */
export function localSttModel(): string {
  const m = process.env.LOCAL_VOICE_STT_MODEL?.trim();
  return m && /^[A-Za-z0-9_.-]{3,40}$/.test(m) ? m : 'nova-3';
}

/**
 * The Deepgram URL for AudioSocket audio: linear16 at 8 kHz — what Asterisk
 * sends, untranscoded. Interim results drive barge-in; endpointing plus
 * utterance-end decide when the caller has finished a turn. Plateau's LGA
 * names are boosted, because phone ASR otherwise hears "Bokkos" as "books".
 */
export function deepgramUrl(language: SttLanguage = 'en'): string {
  const model = localSttModel();
  const params = new URLSearchParams({
    model,
    language,
    encoding: 'linear16',
    sample_rate: String(SAMPLE_RATE),
    channels: '1',
    punctuate: 'true',
    smart_format: 'true',
    interim_results: 'true',
    endpointing: String(endpointingMs()),
    utterance_end_ms: String(utteranceEndMs()),
    vad_events: 'true',
  });
  // Keywords are a nova-2 feature; nova-3 calls the same thing keyterm.
  // English Plateau LGA boosts are only sent on English streams (Hausa nova-3
  // has its own vocabulary and rejects or degrades on English-only keyterms).
  if (language === 'en') {
    const boostKey = model.startsWith('nova-3') ? 'keyterm' : 'keywords';
    // A short, measured list: boosting community names put them into ordinary
    // speech (plateau-vocabulary.ts, localLineRecognitionTerms).
    for (const word of localLineRecognitionTerms()) {
      params.append(boostKey, boostKey === 'keywords' ? `${word}:2` : word);
    }
  }
  return deepgramListenUrl(params);
}

/**
 * How long the caller must be silent before recognition says their turn has
 * ended, in every language. Was 400 ms: on 30 Nov 2026 the owner heard the
 * agent answer as soon as a caller paused for a moment mid-sentence (in
 * Hausa first; English and Pidgin used the same value). 800 ms lets a caller
 * pause to think; each reply starts about 0.4 s later. LOCAL_VOICE_ENDPOINTING_MS
 * sets it, 100–3000.
 */
export const ENDPOINTING_MS = 800;
export function endpointingMs(): number {
  const raw = process.env.LOCAL_VOICE_ENDPOINTING_MS?.trim();
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 100 && n <= 3_000 ? Math.round(n) : ENDPOINTING_MS;
}

/**
 * Deepgram's word-gap fallback: a turn ends this long after the last word
 * even when line noise keeps its silence detector (endpointing) from firing.
 * 1000 ms is the least Deepgram accepts (was 1200). LOCAL_VOICE_UTTERANCE_END_MS
 * sets it, 1000–3000.
 */
/** Was 1,000: on 30 Nov 2026 most turns ended on it while callers were pausing 1–1.7 s mid-thought. */
export const UTTERANCE_END_MS = 1_500;
export function utteranceEndMs(): number {
  const n = Number(process.env.LOCAL_VOICE_UTTERANCE_END_MS?.trim() || UTTERANCE_END_MS);
  return Number.isFinite(n) ? Math.min(3_000, Math.max(1_000, Math.round(n))) : UTTERANCE_END_MS;
}

/** Silence Deepgram had heard after the last word: the audio window's end minus that word's end, in ms. */
export function silenceAfterLastWord(windowEndSecs: unknown, lastWordEndSecs: unknown): number | undefined {
  const a = Number(windowEndSecs);
  const b = Number(lastWordEndSecs);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < b) return undefined;
  return Math.round((a - b) * 1000);
}

/** One Deepgram message, handed to the session's events. Exported for tests. */
export function dispatchDeepgram(msg: any, events: SttEvents): void {
  if (msg?.type === 'UtteranceEnd') {
    // Sent once the gap after the last word reached utterance_end_ms.
    return events.onUtteranceEnd(utteranceEndMs());
  }
  if (msg?.type !== 'Results') return;
  const alt = msg.channel?.alternatives?.[0];
  const text: string = alt?.transcript ?? '';
  if (msg.is_final) {
    if (text.trim() || msg.speech_final || msg.from_finalize) {
      const words: any[] = Array.isArray(alt?.words) ? alt.words : [];
      const silence = msg.speech_final && words.length
        ? silenceAfterLastWord(Number(msg.start) + Number(msg.duration), words[words.length - 1]?.end)
        : undefined;
      const sure = Number(alt?.confidence);
      if (text.trim() && alt?.confidence != null && Number.isFinite(sure)) events.onFinal(text.trim(), msg.speech_final === true, silence, msg.from_finalize === true, sure);
      else events.onFinal(text.trim(), msg.speech_final === true, silence, msg.from_finalize === true);
    }
  } else if (text.trim()) {
    events.onInterim(text.trim());
  }
}

export const deepgramStt: SttFactory = async (events, opts) => {
  const key = process.env.DEEPGRAM_API_KEY?.trim();
  if (!key) throw new Error('Speech recognition key is not set');
  const ws = new WebSocket(deepgramUrl(opts?.language ?? 'en'), { headers: { Authorization: `Token ${key}` } });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Speech recognition did not connect within 5 s')), 5_000);
    ws.once('open', () => {
      clearTimeout(t);
      resolve();
    });
    ws.once('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
  ws.on('message', (raw) => {
    let msg: any;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    dispatchDeepgram(msg, events);
  });
  // Deepgram closes a stream that gets no audio for ~10 s (code 1011). A
  // carrier with silence suppression sends nothing while the caller is quiet,
  // so a KeepAlive every few seconds holds the stream open regardless.
  const keepAlive = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'KeepAlive' }));
  }, 4_000);
  keepAlive.unref?.();
  ws.on('error', (e) => events.onError(e as Error));
  ws.on('close', (code) => {
    clearInterval(keepAlive);
    if (code !== 1000) events.onError(new Error(`Speech recognition closed (${code})`));
  });
  return {
    send: (slin) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(slin);
    },
    finalize: () => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'Finalize' }));
    },
    close: () => {
      clearInterval(keepAlive);
      try {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'CloseStream' }));
        ws.close(1000);
      } catch {
        /* closing anyway */
      }
    },
  };
};

/**
 * Turn-level Hausa speech-to-text (Spitch). Deepgram still streams for
 * endpointing, barge-in, and fast fallback; when a Hausa turn ends, the
 * buffered caller audio is sent to Spitch `language=ha` which handles Northern
 * Nigerian Hausa + English code-switching ("Water Board", "Rantya", "Eh to")
 * far more accurately than Deepgram nova-3 ha (measured 30 Nov 2026 on live
 * call 010a558a-4a58-45fc-86b3-d8372a976c2d).
 */
export type HausaTurnTranscriber = (pcmSlin: Buffer, signal?: AbortSignal) => Promise<string | null>;

export const HAUSA_SPECIAL_WORDS =
  "Filato,Plateau,Jos,Rantya,Gyel,Bukuru,Bokkos,Mangu,Pankshin,Shendam,Langtang,Barkin Ladi,Bassa,Kanke,Kanam,Mikang,Qua'an Pan,Riyom,Wase,Water Board,PLASCHEMA,JMDB,PSIRS,SUBEB,SEMA,PRTV";

const SPITCH_STT_URL = 'https://api.spitch.app/v1/transcriptions';
const SPITCH_STT_DEFAULT_TIMEOUT_MS = 3_500;
const SPITCH_STT_MIN_AUDIO_BYTES = Math.round(SAMPLE_RATE * 2 * 0.2); // 200 ms of 8 kHz 16-bit mono PCM

/**
 * Enabled whenever SPITCH_API_KEY is set, unless LOCAL_VOICE_HAUSA_STT is
 * explicitly set to `deepgram`, `0`, `off`, or `false` (instant kill-switch in
 * server.env without a rebuild).
 */
export function spitchHausaSttEnabled(): boolean {
  const mode = process.env.LOCAL_VOICE_HAUSA_STT?.trim().toLowerCase();
  if (mode === 'deepgram' || mode === '0' || mode === 'off' || mode === 'false') return false;
  return Boolean(process.env.SPITCH_API_KEY?.trim());
}

export function spitchHausaSttTimeoutMs(): number {
  const raw = process.env.LOCAL_VOICE_HAUSA_STT_TIMEOUT_MS?.trim();
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 500 && n <= 10_000 ? Math.round(n) : SPITCH_STT_DEFAULT_TIMEOUT_MS;
}

/**
 * Strip leading and trailing silence from buffered 8 kHz 16-bit mono caller
 * PCM before uploading to Spitch, keeping `padMs` of context on each side.
 * Returns an empty Buffer if no frame exceeds `rmsThreshold`.
 */
export function trimTurnPcm(pcm: Buffer, rmsThreshold = 300, padMs = 140): Buffer {
  const totalFrames = Math.floor(pcm.length / FRAME_BYTES);
  if (totalFrames === 0) return Buffer.alloc(0);
  let first = -1;
  let last = -1;
  for (let i = 0; i < totalFrames; i++) {
    const frame = pcm.subarray(i * FRAME_BYTES, (i + 1) * FRAME_BYTES);
    if (rms(frame) >= rmsThreshold) {
      if (first === -1) first = i;
      last = i;
    }
  }
  if (first === -1) return Buffer.alloc(0);
  const padFrames = Math.ceil(padMs / FRAME_MS);
  const start = Math.max(0, first - padFrames);
  const end = Math.min(totalFrames - 1, last + padFrames);
  return pcm.subarray(start * FRAME_BYTES, Math.min(pcm.length, (end + 1) * FRAME_BYTES));
}

export function createSpitchHausaTranscriber(opts?: {
  key?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): HausaTurnTranscriber {
  const key = opts?.key?.trim() || process.env.SPITCH_API_KEY?.trim();
  if (!key) return async () => null;
  const fetchFn = opts?.fetchImpl ?? fetch;
  return async (pcmSlin: Buffer, signal?: AbortSignal): Promise<string | null> => {
    const trimmed = trimTurnPcm(pcmSlin);
    if (trimmed.length < SPITCH_STT_MIN_AUDIO_BYTES) return null;
    const wav = wavFile(trimmed, 1);
    const form = new FormData();
    form.set('language', 'ha');
    form.set('special_words', HAUSA_SPECIAL_WORDS);
    form.set('content', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'turn.wav');

    const timeout = opts?.timeoutMs ?? spitchHausaSttTimeoutMs();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    timer.unref?.();
    const onAbort = () => ac.abort();
    if (signal?.aborted) {
      clearTimeout(timer);
      return null;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await fetchFn(SPITCH_STT_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}` },
        body: form,
        signal: ac.signal,
      });
      if (!res.ok) return null;
      const body: any = await res.json().catch(() => null);
      const text = typeof body?.text === 'string' ? body.text.trim() : '';
      return text || null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  };
}
