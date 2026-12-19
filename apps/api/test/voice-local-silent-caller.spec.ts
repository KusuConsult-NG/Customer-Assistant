/**
 * 1 Dec 2026, call 6dacf9f3: recognition wrote a caller's ward as "What's
 * she?", and the agent asked "are you asking about the current Commissioner
 * for Information…?" — a purpose the caller never said. And the other ways the
 * same thing can happen: a silent caller answered by the model, and words
 * recognition wrote from noise. Also call 1c7b269a: "d a t o n g" saved as
 * "Dattong".
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ChatMessage, LlmEvent } from '../src/voice-local/llm';
import { placeNotName } from '../src/agent-tools/plateau-vocabulary';
import { CachedSpeech } from '../src/voice-local/tts';
import { TtsCache } from '../src/voice-local/tts-cache';
import { CHECK_IN_LINES } from '../src/voice-local/fillers';
import { KNOWLEDGE_RULE, callSystemPrompt } from '../src/voice-local/call-setup';
import { scenarios } from '../src/voice-local/conversation-check';
import {
  PRESUMED_PURPOSE_NOTE,
  VoiceSession,
  editDistance,
  lastSpelledWord,
  presumedPurpose,
  readBackGuard,
  requireVoiceForWords,
  isLateWords,
  LATE_WORDS_MS,
} from '../src/voice-local/voice-session';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('a purpose the caller never said is never put to them', () => {
  const heard = "English Jos South I'm What's she?";
  it.each([
    'Sir, just to clarify—are you asking about the current Commissioner for Information in Plateau State, or did you mean something else?',
    'You are asking about the Commissioner for Information.',
    'I see you are calling about the fertiliser subsidy.',
    'Did you mean the Ministry of Health?',
    'Kana tambaya game da Kwamishinan Yada Labarai?',
    'You dey ask about the Commissioner for Information?',
    'You wan know about the carnival?',
  ])('held: %s', (s) => expect(presumedPurpose(s, heard)).not.toBeNull());

  it.each([
    'Sorry, I did not catch your ward and community. Could you say them again?',
    'Are you calling to report something?',
    'Do you want me to arrange a callback?',
    'Would you like to hear the remaining two events?',
    'If you want to report a broken road, I can help.',
    'Thank you. Which ward in Jos South are you calling from?',
    'Ban ji sosai ba, don Allah ka sake fada?',
    'Abeg, you fit talk am again?',
  ])('spoken: %s', (s) => expect(presumedPurpose(s, heard)).toBeNull());

  it('a purpose the caller DID say is restated freely', () => {
    expect(presumedPurpose('So you are asking about the Commissioner for Health.', 'Who is the Commissioner for Health?')).toBeNull();
    expect(presumedPurpose('You are calling about the broken borehole in Rantya.', 'The borehole in Rantya is broken.')).toBeNull();
  });

  it('on a call: the reply to "What\'s she?" is never heard; the model is told to ask instead, and the caller hears that', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-purpose-'));
    const said: string[] = [];
    const voice = new CachedSpeech({ name: 't', voice: 'v', synthesize: async (t: string) => (said.push(t), Buffer.alloc(3200, 1)) } as any, new TtsCache(dir));
    const requests: ChatMessage[][] = [];
    let stt: any = null;
    const s = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev: any) => {
          stt = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: voice,
        governorVoice: null,
        llm: async function* (m: ChatMessage[]): AsyncGenerator<LlmEvent> {
          requests.push(m.map((x) => ({ ...x })) as ChatMessage[]);
          if (String(m[m.length - 1].content).startsWith(PRESUMED_PURPOSE_NOTE)) {
            return void (yield { type: 'text', delta: 'Sorry, I did not catch that. Could you tell me your ward and community again?' });
          }
          yield { type: 'text', delta: 'Sir, just to clarify—are you asking about the current Commissioner for Information in Plateau State, or did you mean something else?' };
        },
        tools: [],
        runTool: async () => ({ ok: true }),
        log: () => undefined,
      } as any,
      { systemPrompt: 'test', opening: 'Alright, Jos South. Could you also tell me your ward and community?', personal: [] },
    );
    await s.start();
    await wait(400);
    said.length = 0;
    stt.onFinal("What's she?", true);
    await wait(2_000);
    expect(said.join(' ')).not.toMatch(/Commissioner/);
    expect(said.join(' ')).toMatch(/Could you tell me your ward and community again\?/);
    expect(requests).toHaveLength(2);
    await s.finish('completed');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('a silent caller hears fixed lines in their language, never the model', () => {
  it('the approved lines', () => {
    expect(CHECK_IN_LINES).toEqual({
      en: 'Hello, are you still there? Please go ahead, I am listening.',
      ha: 'Sannu, kana nan? Ina sauraro, ka ci gaba.',
      pcm: 'Hello, you still dey there? Abeg talk, I dey hear you.',
    });
  });

  it.each([['ha'], ['pcm']] as const)('in %s: the check-in line in that language, and the model is never asked', async (lang) => {
    let offset = 0;
    let modelCalls = 0;
    const spoken: string[] = [];
    const v = new CachedSpeech({ name: 't', synthesize: async (t: string) => (spoken.push(t), Buffer.alloc(320)) } as any, null);
    const s = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async () => ({ send: () => undefined, close: () => undefined }),
        assistantVoice: v,
        hausaVoice: v,
        governorVoice: null,
        now: () => Date.now() + offset,
        llm: async function* () {
          modelCalls++;
          yield { type: 'text' as const, delta: 'Kana tambaya game da Kwamishina?' };
        },
        tools: [],
        runTool: async () => ({ ok: true }),
        log: () => undefined,
      } as any,
      { systemPrompt: 'test', opening: 'Sannu.', personal: [], initialLanguage: lang },
    );
    await s.start();
    await wait(600);
    offset += 12_500;
    await wait(1_500);
    expect(modelCalls).toBe(0);
    expect(spoken.join(' ')).toContain(lang === 'ha' ? 'Sannu, kana nan?' : 'Hello, you still dey there?');
    await s.finish('completed');
  });
});

describe('words with no voice behind them are not a turn', () => {
  const loud = Buffer.alloc(320);
  for (let i = 0; i < 160; i++) loud.writeInt16LE(Math.round(9000 * Math.sin(i / 2)), i * 2);
  const quiet = Buffer.alloc(320);

  async function call() {
    let modelCalls = 0;
    const logs: string[] = [];
    let stt: any = null;
    const s = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev: any) => {
          stt = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: new CachedSpeech({ name: 't', synthesize: async () => Buffer.alloc(320) } as any, null),
        governorVoice: null,
        llm: async function* () {
          modelCalls++;
          yield { type: 'text' as const, delta: 'Which ward is that in?' };
        },
        tools: [],
        runTool: async () => ({ ok: true }),
        log: (e: string) => void logs.push(e),
      } as any,
      { systemPrompt: 'test', opening: 'Hello.', personal: [] },
    );
    await s.start();
    await wait(300);
    return { s, stt: () => stt, models: () => modelCalls, logs };
  }

  it('on by default', () => {
    const saved = process.env.LOCAL_VOICE_REQUIRE_VOICE;
    delete process.env.LOCAL_VOICE_REQUIRE_VOICE;
    expect(requireVoiceForWords()).toBe(true);
    if (saved !== undefined) process.env.LOCAL_VOICE_REQUIRE_VOICE = saved;
  });

  it('only silence on the line, yet recognition wrote a question: dropped, logged, never answered', async () => {
    const t = await call();
    for (let i = 0; i < 100; i++) t.s.onCallerAudio(quiet);
    t.stt().onFinal('Who is the Commissioner for Information?', true);
    await wait(1_000);
    expect(t.models()).toBe(0);
    expect(t.logs).toContain('voice_local_words_without_voice');
    await t.s.finish('completed');
  });

  it('a real voice: answered as usual', async () => {
    const t = await call();
    for (let i = 0; i < 60; i++) t.s.onCallerAudio(quiet);
    for (let i = 0; i < 40; i++) t.s.onCallerAudio(loud);
    t.stt().onFinal('My road in Rantya is broken.', true);
    await wait(1_000);
    expect(t.models()).toBe(1);
    expect(t.logs).not.toContain('voice_local_words_without_voice');
    await t.s.finish('completed');
  });

  // 19 Dec 2026, call 73e4d654: "Okay, my name is Samuel" ended the turn; "Wilson" was finalised 4.6 s later
  // with 60 ms of voice and dropped, so the agent asked for the surname the caller had already given.
  it('a word finalised late, right after a voiced turn, is the caller\'s: answered, not dropped', async () => {
    const t = await call();
    for (let i = 0; i < 60; i++) t.s.onCallerAudio(quiet);
    for (let i = 0; i < 40; i++) t.s.onCallerAudio(loud);
    t.stt().onFinal('Okay, my name is Samuel.', true);
    await wait(1_000);
    expect(t.models()).toBe(1);
    for (let i = 0; i < 20; i++) t.s.onCallerAudio(quiet);
    t.stt().onFinal('Wilson.', true);
    await wait(1_000);
    expect(t.models()).toBe(2);
    expect(t.logs).toContain('voice_local_late_words');
    expect(t.logs).not.toContain('voice_local_words_without_voice');
    await t.s.finish('completed');
  });

  it('late words only within LATE_WORDS_MS of a voiced turn', () => {
    expect(isLateWords(4_600, 40)).toBe(true);
    expect(isLateWords(LATE_WORDS_MS + 1, 40)).toBe(false);
    expect(isLateWords(1_000, 0)).toBe(false);
  });
});

describe('a name the caller spelled is saved as spelled', () => {
  it.each([
    ["Dattong. That's d a t o n g.", 'datong'],
    ['My name is D-A-T-O-N-G', 'datong'],
    ['It is j. o. y.', 'joy'],
    ['My name is Joy Sunday.', null],
    ['Call me on 0 8 0 3 1 2 3', null],
  ] as Array<[string, string | null]>)('%s → %s', (said, want) => expect(lastSpelledWord(said)).toBe(want));

  it('"Dattong" after "d a t o n g" is not saved; the spelling is', () => {
    const earlier = "English Can you correct my name? Dattong. That's d a t o n g.";
    const g = readBackGuard('update-caller-profile', { fullName: 'Dattong' }, 'Just to be sure, is it Dattong?', 'Yes.', earlier);
    expect(g.args.fullName).toBeUndefined();
    expect(g.note).toMatch(/spelled it "d a t o n g".*Use their spelling \("Datong"\)/);
    const ok = readBackGuard('update-caller-profile', { fullName: 'Datong' }, 'Just to be sure, is it Datong?', 'Yes.', earlier);
    expect(ok.args.fullName).toBe('Datong');
  });

  it('a community spelled earlier does not block a different name', () => {
    const earlier = "I'm in R a n t y a. My name is Joy Sunday.";
    expect(readBackGuard('update-caller-profile', { fullName: 'Joy Sunday' }, 'Is it Joy Sunday?', 'Yes.', earlier).args.fullName).toBe('Joy Sunday');
    expect(editDistance('datong', 'dattong')).toBe(1);
  });
});

describe('the instructions', () => {
  const org: any = { name: 'Plateau State Government Citizen Contact Centre', slug: 'plateau-state', timezone: 'Africa/Lagos', welcomeMessage: '<governor>x</governor>' };
  const prompt = callSystemPrompt(org, { id: 'x', name: 'Ngozi', gender: 'female' } as any, { sip_callerstatus: 'new' }, new Date('2026-12-01T10:00:00Z'));
  it('no longer use "Commissioner for Information" as an example the model can reach for', () => {
    expect(KNOWLEDGE_RULE).not.toMatch(/Commissioner for Information/);
    expect(prompt).not.toMatch(/Commissioner for Information/);
  });
  it('say: ask again, never suggest a topic; use the caller\'s spelling; short in every language', () => {
    expect(prompt).toMatch(/never suggest a topic, office or person they did not mention/);
    expect(prompt).toMatch(/When a caller spells a word letter by letter, use exactly their spelling/);
    expect(prompt).toMatch(/Keep replies short in Hausa and Pidgin exactly as in English/);
  });
  it('the conversation check has the garbled-answer call (C9)', () => {
    const c9 = scenarios({ name: 'Plateau' }).find((s) => /^C9:/.test(s.name))!;
    const turn = (replies: string[]) => ({ said: '', replies, calls: [] }) as any;
    expect(c9.check([turn(['Alright, Jos South. Your ward?']), turn(['Sorry, could you say your ward again?']), turn(['Are you asking about the Commissioner for Information?'])]).join('\n')).toMatch(/suggested a topic/);
    expect(c9.check([turn(['Alright, Jos South. Your ward?']), turn(['Sorry, could you say your ward again?']), turn(['I did not catch that. Which ward, please?'])])).toEqual([]);
  });
});

describe('a place is not a name (placeNotName)', () => {
  it.each([
    ['Jos South', 'Jos South'],
    ['jos south.', 'Jos South'],
    ['Bokkos', 'Bokkos'],
    ['Yusuf Jos South', 'Jos South'],
    ['Barkin Ladi Local Government', 'Barkin Ladi'],
    ['Plateau State', 'plateau state'],
    ['Yusuf Domshak', null],
    ['Joel Du', null],
    ['Ladi Pam', null],
    ['Samuel Wilson', null],
  ] as Array<[string, string | null]>)('%s → %s', (name, place) => expect(placeNotName(name)).toBe(place));
});
