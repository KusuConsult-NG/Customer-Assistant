import {
  HAUSA_SPECIAL_WORDS,
  createSpitchHausaTranscriber,
  deepgramUrl,
  dispatchDeepgram,
  silenceAfterLastWord,
  spitchHausaSttEnabled,
  trimTurnPcm,
  utteranceEndMs,
  type SttEvents,
} from '../src/voice-local/stt';
import { FRAME_BYTES } from '../src/voice-local/audiosocket';

const recorder = () => {
  const calls: any[] = [];
  const events: SttEvents = {
    onInterim: (t) => calls.push(['interim', t]),
    onFinal: (t, end, silence) => calls.push(['final', t, end, silence]),
    onUtteranceEnd: (silence) => calls.push(['utterance_end', silence]),
    onError: () => undefined,
  };
  return { calls, events };
};

describe('speech recognition: how a turn ends', () => {
  const saved = process.env.LOCAL_VOICE_UTTERANCE_END_MS;
  afterEach(() => {
    if (saved === undefined) delete process.env.LOCAL_VOICE_UTTERANCE_END_MS;
    else process.env.LOCAL_VOICE_UTTERANCE_END_MS = saved;
  });

  it('ends a turn 1.5 s after the last word when line noise keeps the silence detector from firing (was 1.0 s, and before that 1.2 s)', () => {
    delete process.env.LOCAL_VOICE_UTTERANCE_END_MS;
    expect(utteranceEndMs()).toBe(1_500);
    expect(deepgramUrl()).toContain('utterance_end_ms=1500');
    process.env.LOCAL_VOICE_UTTERANCE_END_MS = '1500';
    expect(utteranceEndMs()).toBe(1_500);
    for (const [v, want] of [['500', 1_000], ['9000', 3_000], ['soon', 1_500]] as const) {
      process.env.LOCAL_VOICE_UTTERANCE_END_MS = v;
      expect(utteranceEndMs()).toBe(want); // Deepgram refuses less than 1000
    }
  });

  it("reports the silence Deepgram heard after the caller's last word, from its own audio clock", () => {
    const { calls, events } = recorder();
    dispatchDeepgram(
      {
        type: 'Results',
        is_final: true,
        speech_final: true,
        start: 3.0,
        duration: 2.0,
        channel: { alternatives: [{ transcript: 'I am in Jos South', words: [{ word: 'south', end: 4.55 }] }] },
      },
      events,
    );
    expect(calls).toEqual([['final', 'I am in Jos South', true, 450]]);
  });

  it('a final piece within the turn carries no silence; interim words are passed on; the word-gap fallback says its gap', () => {
    const { calls, events } = recorder();
    dispatchDeepgram({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'I am' }] } }, events);
    dispatchDeepgram({ type: 'Results', is_final: true, speech_final: false, start: 0, duration: 1, channel: { alternatives: [{ transcript: 'I am', words: [{ end: 0.8 }] }] } }, events);
    dispatchDeepgram({ type: 'UtteranceEnd', last_word_end: 0.8 }, events);
    dispatchDeepgram({ type: 'Metadata' }, events);
    expect(calls).toEqual([
      ['interim', 'I am'],
      ['final', 'I am', false, undefined],
      ['utterance_end', 1_500],
    ]);
  });

  it('never invents a silence from missing or backwards timestamps', () => {
    expect(silenceAfterLastWord(undefined, 1)).toBeUndefined();
    expect(silenceAfterLastWord(1, 2)).toBeUndefined();
    expect(silenceAfterLastWord(2.5, 2.1)).toBe(400);
  });
});

function pcmFrames(count: number, amplitude: number): Buffer {
  const buf = Buffer.alloc(count * FRAME_BYTES);
  if (amplitude !== 0) {
    for (let i = 0; i < buf.length; i += 2) {
      buf.writeInt16LE(i % 4 === 0 ? amplitude : -amplitude, i);
    }
  }
  return buf;
}

describe('Spitch Hausa turn transcriber', () => {
  const savedKey = process.env.SPITCH_API_KEY;
  const savedMode = process.env.LOCAL_VOICE_HAUSA_STT;
  afterEach(() => {
    if (savedKey === undefined) delete process.env.SPITCH_API_KEY;
    else process.env.SPITCH_API_KEY = savedKey;
    if (savedMode === undefined) delete process.env.LOCAL_VOICE_HAUSA_STT;
    else process.env.LOCAL_VOICE_HAUSA_STT = savedMode;
  });

  it('is enabled when SPITCH_API_KEY is set and disabled by LOCAL_VOICE_HAUSA_STT=deepgram/0/off/false', () => {
    delete process.env.LOCAL_VOICE_HAUSA_STT;
    delete process.env.SPITCH_API_KEY;
    expect(spitchHausaSttEnabled()).toBe(false);

    process.env.SPITCH_API_KEY = 'sk-test';
    expect(spitchHausaSttEnabled()).toBe(true);

    for (const off of ['deepgram', '0', 'off', 'false']) {
      process.env.LOCAL_VOICE_HAUSA_STT = off;
      expect(spitchHausaSttEnabled()).toBe(false);
    }
    process.env.LOCAL_VOICE_HAUSA_STT = 'spitch';
    expect(spitchHausaSttEnabled()).toBe(true);
  });

  it('trimTurnPcm strips leading and trailing silence while preserving speech + padding', () => {
    // 50 silent frames (1 s) + 20 speech frames (0.4 s) + 50 silent frames (1 s)
    const raw = Buffer.concat([pcmFrames(50, 0), pcmFrames(20, 2_000), pcmFrames(50, 0)]);
    const trimmed = trimTurnPcm(raw, 300, 140); // 140 ms = 7 frames each side
    expect(trimmed.length).toBe((20 + 7 + 7) * FRAME_BYTES);
    // Pure silence returns empty buffer
    expect(trimTurnPcm(pcmFrames(30, 0)).length).toBe(0);
  });

  it('posts language=ha, special_words, and WAV FormData to Spitch and returns trimmed text', async () => {
    let seenUrl = '';
    let seenAuth = '';
    let seenLang = '';
    let seenSpecial = '';
    let seenContentSize = 0;

    const fakeFetch: typeof fetch = async (url, init: any) => {
      seenUrl = String(url);
      seenAuth = String(init?.headers?.Authorization ?? '');
      const form = init?.body as FormData;
      seenLang = String(form.get('language') ?? '');
      seenSpecial = String(form.get('special_words') ?? '');
      const file = form.get('content') as Blob;
      seenContentSize = file?.size ?? 0;
      return new Response(JSON.stringify({ text: '  ruwan sha ta water board  ' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const transcribe = createSpitchHausaTranscriber({ key: 'spitch-secret', fetchImpl: fakeFetch });
    const speech = pcmFrames(30, 2_500); // 600 ms
    const result = await transcribe(speech);

    expect(result).toBe('ruwan sha ta water board');
    expect(seenUrl).toBe('https://api.spitch.app/v1/transcriptions');
    expect(seenAuth).toBe('Bearer spitch-secret');
    expect(seenLang).toBe('ha');
    expect(seenSpecial).toBe(HAUSA_SPECIAL_WORDS);
    expect(seenContentSize).toBeGreaterThan(44); // WAV header + PCM
  });

  it('returns null gracefully on HTTP error, timeout, or audio shorter than 200 ms', async () => {
    const speech = pcmFrames(25, 2_500);

    const errTranscribe = createSpitchHausaTranscriber({
      key: 'spitch-secret',
      fetchImpl: async () => new Response('Internal error', { status: 500 }),
    });
    expect(await errTranscribe(speech)).toBeNull();

    const slowTranscribe = createSpitchHausaTranscriber({
      key: 'spitch-secret',
      timeoutMs: 30,
      fetchImpl: async (_url, init: any) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    expect(await slowTranscribe(speech)).toBeNull();

    // Audio shorter than 200 ms (5 frames = 100 ms) skips HTTP completely
    let called = false;
    const shortTranscribe = createSpitchHausaTranscriber({
      key: 'spitch-secret',
      fetchImpl: async () => {
        called = true;
        return new Response(JSON.stringify({ text: 'nope' }), { status: 200 });
      },
    });
    expect(await shortTranscribe(pcmFrames(5, 2_500))).toBeNull();
    expect(called).toBe(false);
  });
});
