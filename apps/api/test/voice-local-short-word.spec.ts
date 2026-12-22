/**
 * 22 Dec 2026, call 4bd9ebbc: a caller who said "Hello? Yes, I hear you." waited
 * about 11 s. The reply was written and waiting for the voice when they said
 * "Okay."; it was thrown away and another one made. And "Do you have a
 * particular service in mind, or an issue you're calling about?" was held back
 * as a purpose the caller never gave; they heard "Is there anything else…?".
 */
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { onlyListening, presumedPurpose, VoiceSession } from '../src/voice-local/voice-session';

jest.setTimeout(20_000);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('a word that only says "I am listening"', () => {
  it.each(['Okay.', 'ok', 'Hello?', 'Mm-hmm.', 'Alright.', 'Okay, okay.'])('is: %s', (w) => expect(onlyListening(w)).toBe(true));
  it.each(['Yes.', 'No.', 'Wait.', 'Okay, I am in Bokkos', 'Sorry', 'Stop.', ''])('is not: %s', (w) => expect(onlyListening(w)).toBe(false));
});

describe('while a reply is being made and nothing of it has been heard', () => {
  async function call() {
    const requests: ChatMessage[][] = [];
    const logs: string[] = [];
    let stt: any = null;
    let frames = 0;
    const s = new VoiceSession(
      {
        sendAudio: (f: Buffer) => void (f.some((b) => b) && frames++),
        close: () => undefined,
        stt: async (ev: any) => ((stt = ev), { send: () => undefined, close: () => undefined }),
        // The voice is slow, as on the call.
        assistantVoice: new CachedSpeech({ name: 't', voice: 'v', synthesize: async (t: string) => (await wait(/go ahead/.test(t) ? 1_200 : 1), Buffer.alloc(3_200, 9)) } as any, null),
        governorVoice: null,
        llm: async function* (m: ChatMessage[]): AsyncGenerator<LlmEvent> {
          requests.push(m.map((x) => ({ ...x })) as ChatMessage[]);
          yield { type: 'text', delta: 'I can hear you clearly, please go ahead.' };
        },
        tools: [],
        runTool: async () => ({ ok: true }),
        log: (e: string) => logs.push(e),
      } as any,
      { systemPrompt: 'test', opening: 'How may I help you today?', personal: [], nameOnFile: true },
    );
    await s.start();
    await wait(600);
    frames = 0;
    return { s, stt, requests, logs, frames: () => frames };
  }

  it('"Okay." leaves the reply to play, once, and is kept in the record', async () => {
    const c = await call();
    c.stt.onFinal('Yes, I hear you.', true);
    await wait(500);
    c.stt.onInterim('Okay');
    c.stt.onFinal('Okay.', true);
    await wait(1_500);
    expect(c.requests).toHaveLength(1);
    expect(c.frames()).toBeGreaterThan(0);
    expect(c.logs).not.toContain('voice_local_barge_in');
    expect(c.s.transcript.filter((t) => t.role === 'user').map((t) => t.message).join(' ')).toBe('Yes, I hear you. Okay.');
    await c.s.finish('completed');
  });

  it('"Okay" that goes on into a sentence still stops it, and the whole of it is answered', async () => {
    const c = await call();
    c.stt.onFinal('Yes, I hear you.', true);
    await wait(500);
    c.stt.onInterim('Okay');
    c.stt.onInterim('Okay I am calling');
    c.stt.onFinal('Okay, I am calling about the road.', true);
    await wait(1_600);
    expect(c.requests).toHaveLength(2);
    expect(String(c.requests[1].filter((m) => m.role === 'user').pop()?.content)).toMatch(/calling about the road/);
    await c.s.finish('completed');
  });
});

describe('naming no topic is not claiming one', () => {
  it.each([
    "Do you have a particular service in mind, or an issue you're calling about?",
    'Are you calling about a particular service, or a problem you are having?',
    'Would you like to ask about a specific service, or do you want to report an issue?',
  ])('spoken: %s', (s) => expect(presumedPurpose(s, 'Okay. Let me get the question first.')).toBeNull());
  it.each(['Are you calling about the fertiliser service?', 'You are asking about a particular commissioner.'])('still held: %s', (s) =>
    expect(presumedPurpose(s, 'Okay. Let me get the question first.')).not.toBeNull());
});
