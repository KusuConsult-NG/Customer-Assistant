/**
 * An open question is not a claim about why the caller called (22 Dec 2026).
 * A returning caller confirmed where they were, the agent said "Thank you for
 * confirming that. Please tell me what you're calling about today.", and the
 * check against presumed purposes held the question back: the caller heard a
 * thank-you and then silence, in 24 of 100 real-model calls.
 */
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { CachedSpeech } from '../src/voice-local/tts';
import { presumedPurpose, saidNothingOfSubstance, VoiceSession } from '../src/voice-local/voice-session';

jest.setTimeout(20_000);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('open questions about the reason for the call are spoken', () => {
  it.each([
    "Please tell me what you're calling about today.",
    "Please go ahead and tell me what you're calling about.",
    'Could you tell me what you are calling about?',
    'May I know why you are calling for assistance today?',
    "Please share what it is you're asking about.",
    'Kindly explain what you would like to report.',
    'Abeg tell me wetin you dey call about today.',
    'Don Allah ka faɗa min abin da kake kira game da shi.',
    'Don Allah ka gaya min abin da kake son sani.',
  ])('%s', (s) => expect(presumedPurpose(s, 'Yes, I am.')).toBeNull());
  it.each([
    "I understand you're calling about a broken road.",
    'Are you asking about the current Commissioner for Information?',
    "Please tell me what you're calling about, or are you asking about the Commissioner for Health?",
    "Tell me what happened, since you're calling about a flooded farm.",
    'Kana tambaya game da makarantar sakandare?',
    'You dey ask about the hospital matter?',
  ])('still held: %s', (s) => expect(presumedPurpose(s, 'Yes, I am.')).not.toBeNull());
});

describe('a reply left with only an acknowledgement', () => {
  it.each(['Thank you for confirming that.', 'Okay, thank you.', 'Thank you for that information.', 'Okay.'])('says nothing: %s', (s) =>
    expect(saidNothingOfSubstance(s)).toBe(true),
  );
  it('a question is something', () => expect(saidNothingOfSubstance('Thank you for confirming that. How may I help you today?')).toBe(false));
});

describe('on a call', () => {
  // These words are answered without the model now (readyReply); the guards on what the model says still have to hold.
  beforeAll(() => void (process.env.LOCAL_VOICE_READY_REPLIES = 'off'));
  afterAll(() => void delete process.env.LOCAL_VOICE_READY_REPLIES);
  async function call(rounds: string[]) {
    const requests: ChatMessage[][] = [];
    let stt: any = null;
    const s = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev) => ((stt = ev), { send: () => undefined, close: () => undefined }),
        assistantVoice: new CachedSpeech({ name: 'test', voice: 'v', synthesize: async () => Buffer.alloc(320) } as any, null),
        governorVoice: null,
        llm: async function* (m: ChatMessage[]): AsyncGenerator<LlmEvent> {
          requests.push(m.map((x) => ({ ...x })) as ChatMessage[]);
          yield { type: 'text', delta: rounds[Math.min(requests.length, rounds.length) - 1] };
        },
        tools: [],
        runTool: async () => ({ ok: true }),
        log: () => undefined,
      },
      { systemPrompt: 'test', opening: 'Welcome back, Steven. Are you still calling from Rantya?', personal: [], nameOnFile: true },
    );
    await s.start();
    await wait(200);
    stt.onFinal('Yes, I am.', true);
    await wait(3_000);
    const said = s.transcript.filter((t) => t.role === 'agent').slice(1).map((t) => t.message).join(' ');
    await s.finish('completed');
    return { said, requests };
  }

  it('the caller hears the question', async () => {
    const r = await call(["Thank you for confirming that. Please tell me what you're calling about today."]);
    expect(r.said).toContain("what you're calling about today");
    expect(r.requests).toHaveLength(1);
  });

  it('when a claim is held and only the thank-you is left, the model asks instead', async () => {
    const r = await call(["Thank you for confirming that. I understand you're calling about a flooded farm.", 'How may I help you today?']);
    expect(r.said).not.toContain('flooded');
    expect(r.said).toContain('How may I help you today?');
    expect(r.requests).toHaveLength(2);
  });
});
