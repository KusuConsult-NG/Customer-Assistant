/**
 * Choosing the call's language (approved by the owner, 28 Nov 2026): the
 * opening asks "Which language would you prefer: English, Hausa, or Pidgin?",
 * the line hears the answer in code, and the model gets ONE language rule
 * (the ENGLISH ONLY rules stay only on the ElevenLabs backup line).
 */
import { agentPromptFor, TEAM_PERSONAS } from '../src/agent-tools/agent-tool-catalog';
import {
  LANGUAGE_QUESTION,
  LANGUAGE_RULE,
  KNOWLEDGE_RULE,
  askLanguageEnabled,
  callOpening,
  callSystemPrompt,
  callWelcome,
  multilingualScript,
  savedCallLanguage,
  withLanguageQuestion,
  withoutClosingQuestion,
} from '../src/voice-local/call-setup';
import { sentenceEnd } from '../src/voice-local/llm';
import { hausaStaticLines } from '../src/voice-local/prerender';
import { pronounced } from '../src/voice-local/pronounce';
import { hausaWelcomeRecording } from '../src/voice-local/hausa-welcome';
import { CachedSpeech } from '../src/voice-local/tts';
import { ALL_HAUSA_FILLERS, clipSentences, confirmLanguageSwitchPrompt, confirmsLanguageSwitch, farewellFor, languageChoice, midCallLanguageSwitch, midCallLanguageSwitchDetail, onlyAChoice, VoiceSession, welcomeBackFor, welcomeClipsFor, welcomeFor } from '../src/voice-local/voice-session';
import { localDescription, localToolDefinitions } from '../src/voice-local/voice-tools';

const org = {
  id: 'org-1',
  name: 'Plateau State Government Citizen Contact Centre',
  slug: 'plaschema',
  industry: 'GOVERNMENT',
  timezone: 'Africa/Lagos',
  welcomeMessage:
    '<governor>{greeting}, and welcome to the Plateau State Government Citizen Contact Centre.</governor> <break time="1.0s" /> I\'m {name}, the virtual assistant. This call is being recorded. How may I help you today?',
} as any;
const persona = TEAM_PERSONAS.nanpan;
const NOW = new Date('2026-11-28T10:00:00Z');

describe('the language question', () => {
  it('the opening asks the approved question where it asked "How may I help you today?"', () => {
    expect(LANGUAGE_QUESTION).toBe('Which language would you prefer: English, Hausa, or Pidgin?');
    const asked = callOpening(org, persona, { sip_welcome: 'How may I help you today?' }, NOW, undefined, { askLanguage: true });
    expect(asked.endsWith(LANGUAGE_QUESTION)).toBe(true);
    expect(asked).not.toContain('How may I help you today?');
    // Off: the opening exactly as before.
    const plain = callOpening(org, persona, { sip_welcome: 'How may I help you today?' }, NOW);
    expect(plain.endsWith('How may I help you today?')).toBe(true);
    expect(plain).not.toContain(LANGUAGE_QUESTION);
  });

  it('an opening without the welcome placeholder gets the question at its end', () => {
    expect(withLanguageQuestion('Hello, welcome.')).toEqual({ opening: `Hello, welcome. ${LANGUAGE_QUESTION}`, welcome: null });
    expect(withLanguageQuestion('Hello. How can I help?')).toEqual({ opening: `Hello. ${LANGUAGE_QUESTION}`, welcome: 'How can I help?' });
    expect(withLanguageQuestion('Hello. {{sip_welcome}}')).toEqual({ opening: `Hello. ${LANGUAGE_QUESTION}`, welcome: null });
  });

  it('the welcome kept for after "English" is the one the opening would have said', () => {
    // This agency's own closing question.
    expect(callWelcome(org, persona, {}, NOW)).toBe('How may I help you today?');
    // An opening ending in the name question: the call's {{sip_welcome}}, a returning caller's welcome back included.
    const named = { ...org, welcomeMessage: '<governor>{greeting}.</governor> I\'m {name}. May I have your name, please?' };
    expect(callWelcome(named, persona, { sip_welcome: 'Welcome back, Amina. How may I help you today?' }, NOW)).toBe('Welcome back, Amina. How may I help you today?');
    expect(callOpening(named, persona, { sip_welcome: 'x' }, NOW, undefined, { askLanguage: true }).endsWith(`I'm Nanpan. ${LANGUAGE_QUESTION}`)).toBe(true);
  });

  it('is on unless LOCAL_VOICE_ASK_LANGUAGE=0', () => {
    const saved = process.env.LOCAL_VOICE_ASK_LANGUAGE;
    try {
      delete process.env.LOCAL_VOICE_ASK_LANGUAGE;
      expect(askLanguageEnabled()).toBe(true);
      for (const off of ['0', 'off', 'false', 'no']) {
        process.env.LOCAL_VOICE_ASK_LANGUAGE = off;
        expect(askLanguageEnabled()).toBe(false);
      }
      process.env.LOCAL_VOICE_ASK_LANGUAGE = '1';
      expect(askLanguageEnabled()).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.LOCAL_VOICE_ASK_LANGUAGE;
      else process.env.LOCAL_VOICE_ASK_LANGUAGE = saved;
    }
  });
});

describe('hearing the choice', () => {
  it('a short answer naming a language is the choice, with the usual mishearings', () => {
    expect(languageChoice('Hausa')).toBe('ha');
    expect(languageChoice('Hausa, please.')).toBe('ha');
    expect(languageChoice('Housa')).toBe('ha');
    expect(languageChoice('Also,')).toBe('ha');
    expect(languageChoice('House please')).toBe('ha');
    expect(languageChoice('Pidgin.')).toBe('pcm');
    expect(languageChoice('Pigeon')).toBe('pcm');
    // 15 Dec 2026 live call (local-f6fdd3b4): Deepgram English ASR heard bare "Pidgin" as "agent".
    expect(languageChoice('Agent.')).toBe('pcm');
    expect(languageChoice('Pageant please')).toBe('pcm');
    expect(languageChoice('I prefer Pidgin English')).toBe('pcm');
    expect(languageChoice('Broken English')).toBe('pcm');
    expect(languageChoice('English')).toBe('en');
    expect(languageChoice('English is fine.')).toBe('en');
    expect(languageChoice('Turanci')).toBe('en');
  });

  it('a longer answer: only a language asked for counts, never one that is part of the report', () => {
    expect(languageChoice('Please can we speak in Hausa, the road in my village is bad')).toBe('ha');
    expect(languageChoice('I no sabi English well, abeg make we use Pidgin')).toBe('pcm');
    expect(languageChoice('I want to report a broken pipe in my street near the school')).toBeNull();
    expect(languageChoice('I live in Hausa quarters near the market and there is no water')).toBeNull();
    expect(languageChoice('I also want to report a broken road in Jos South')).toBeNull();
    expect(languageChoice('I want to speak to an agent')).toBeNull();
    expect(languageChoice('My name is Amina Dachung and I am calling about my enrolment')).toBeNull();
  });

  it('no language named: null (the caller went straight to their reason for calling)', () => {
    expect(languageChoice('Good morning')).toBeNull();
    expect(languageChoice('I want to report a fire')).toBeNull();
    expect(languageChoice('')).toBeNull();
  });

  it('only a choice: six words or fewer', () => {
    expect(onlyAChoice('I would like Hausa please')).toBe(true);
    expect(onlyAChoice('Hausa please, my road is very bad')).toBe(false);
  });
});

describe('one language rule for the model', () => {
  it('the local line\'s prompt has the call-language rule and none of the ENGLISH ONLY rules', () => {
    const prompt = callSystemPrompt(org, persona, { sip_callerstatus: 'unknown' }, NOW);
    expect(prompt).toContain(LANGUAGE_RULE.trim().split('\n')[0]);
    expect(prompt.split("## Language — the call's language").length).toBe(2); // exactly once
    expect(prompt).not.toMatch(/ENGLISH ONLY/);
    expect(prompt).not.toMatch(/Never switch language/);
    expect(prompt).not.toMatch(/I can only speak English on this line/);
    expect(prompt).not.toMatch(/Ask everything in English/);
    expect(prompt).not.toMatch(/continue in English/);
    expect(prompt).not.toMatch(/by name, in English/);
    expect(prompt).not.toMatch(/, in English\)/);
    // The model is never told to ask the language: the line has asked.
    expect(prompt).not.toMatch(/ask which language they prefer/i);
    // The Hausa and Pidgin yes/no words (PR #164), Hausa singular address, and full Pidgin rule are in the one rule.
    for (const w of ['"Eh"', '"Haka ne"', '"A\'a"', '"Ba haka ba"', '"Na so"', '"No be so"', '"Na lie"', 'singular masculine', 'singular feminine', 'FULL Nigerian Pidgin']) {
      expect(prompt).toContain(w);
    }
    // The place-name corrections that followed the old section are kept.
    expect(prompt).toMatch(/ASR PHONETIC HOMOPHONE/);
    expect(prompt).toMatch(/Gyel B/);
  });

  it('the knowledge rule (owner, 29 Nov 2026): the index only, once, with the callback when it has nothing', () => {
    const prompt = callSystemPrompt(org, persona, { sip_callerstatus: 'unknown' }, NOW);
    expect(prompt.split(KNOWLEDGE_RULE).length).toBe(2);
    expect(KNOWLEDGE_RULE).toMatch(/ALWAYS call search-knowledge first/);
    expect(KNOWLEDGE_RULE).toMatch(/Answer ONLY from what it returns\. Never add anything from your own knowledge/);
    expect(KNOWLEDGE_RULE).toMatch(/in the SAME reply, offer to book a callback from a desk officer/);
    expect(KNOWLEDGE_RULE).toMatch(/Never answer from memory/);
    expect(prompt).not.toMatch(/confident it is correct|From what I know/);
  });

  it('the ElevenLabs backup line keeps its ENGLISH ONLY rule (it cannot change voice or recognition)', () => {
    const backup = agentPromptFor(org, persona);
    expect(backup).toMatch(/## Language — ENGLISH ONLY/);
    expect(multilingualScript(backup)).not.toMatch(/ENGLISH ONLY/);
  });

  it('the tools the local model sees no longer say "this call stays in English"', () => {
    expect(localDescription('Only if the caller says so. Recorded for officers only: this call stays in English regardless. Never guess it.')).toBe(
      'Only if the caller says so. Recorded for officers. Never guess it.',
    );
    expect(JSON.stringify(localToolDefinitions({ contactCentre: true }))).not.toMatch(/stays in English/);
    expect(localToolDefinitions({ contactCentre: true }).map((t) => t.function.name)).toContain('set-call-language');
  });

  it('plays the official PHASE 10 farewell in Hausa (or Pidgin/English) when the model calls end_call silently', async () => {
    const aminaSaid: string[] = [];
    let sttEv: any = null;
    const tone = Buffer.alloc(16 * 80);
    const session = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev) => {
          sttEv = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: new CachedSpeech({ name: 'spitch', voice: 'lucy', synthesize: async () => tone } as any, null),
        hausaVoice: new CachedSpeech({ name: 'spitch', voice: 'amina', synthesize: async (t: string) => (aminaSaid.push(t), tone) } as any, null),
        governorVoice: null,
        llm: async function* (messages) {
          const last = messages[messages.length - 1];
          if (last.role === 'user' && /kashe|end/i.test(last.content)) {
            yield { type: 'tool_calls' as const, calls: [{ id: 'bye1', type: 'function' as const, function: { name: 'end_call', arguments: '{}' } }] };
            return;
          }
          yield { type: 'text' as const, delta: 'Sannu da zuwa, ta yaya zan taimaka maka?' };
        },
        tools: localToolDefinitions({ contactCentre: true }),
        runTool: async () => ({ ok: true }),
        log: () => undefined,
      },
      { systemPrompt: 'test', opening: `Hello. ${LANGUAGE_QUESTION}`, personal: [], askLanguage: true },
    );
    await session.start();
    await new Promise((r) => setTimeout(r, 150));
    sttEv.onFinal('Hausa', true);
    for (let i = 0; i < 80 && (session.busy || aminaSaid.length === 0); i++) await new Promise((r) => setTimeout(r, 20));
    sttEv.onFinal('Ka kashe wayar, na gode.', true);
    await session.done;
    expect(aminaSaid).toEqual(expect.arrayContaining(clipSentences(farewellFor('ha')).map((l) => pronounced(l, undefined, 'ha'))));
    expect(farewellFor('pcm')).toMatch(/Plateau State Government Citizen Contact Centre/);
    expect(farewellFor('en')).toMatch(/Thank you for calling/);
  }, 15_000);

  it('plays an instant welcome from disk after choosing Hausa or Pidgin with zero LLM round trips', async () => {
    const aminaSaid: string[] = [];
    const lucySaid: string[] = [];
    let llmCalls = 0;
    let sttEv: any = null;
    const tone = Buffer.alloc(16 * 80);
    const makeSession = () =>
      new VoiceSession(
        {
          sendAudio: () => undefined,
          close: () => undefined,
          stt: async (ev) => {
            sttEv = ev;
            return { send: () => undefined, close: () => undefined };
          },
          assistantVoice: new CachedSpeech({ name: 'spitch', voice: 'lucy', synthesize: async (t: string) => (lucySaid.push(t), tone) } as any, null),
          hausaVoice: new CachedSpeech({ name: 'spitch', voice: 'amina', synthesize: async (t: string) => (aminaSaid.push(t), tone) } as any, null),
          governorVoice: null,
          llm: async function* () {
            llmCalls++;
            yield { type: 'text' as const, delta: 'Should not be called.' };
          },
          tools: localToolDefinitions({ contactCentre: true }),
          runTool: async () => ({ ok: true }),
          log: () => undefined,
        },
        { systemPrompt: 'test', opening: `Hello. ${LANGUAGE_QUESTION}`, personal: [], askLanguage: true },
      );

    const sHa = makeSession();
    await sHa.start();
    await new Promise((r) => setTimeout(r, 150));
    sttEv.onFinal('Hausa', true);
    for (let i = 0; i < 60 && aminaSaid.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    await sHa.finish('completed');
    // The voice gets the spoken spellings; the transcript and the model get the written words.
    expect(aminaSaid).toEqual(welcomeClipsFor('ha').map((l) => pronounced(l, undefined, 'ha')));
    expect(aminaSaid.join(' ')).toContain('Jihar-Filato');
    expect(sHa.transcript.find((t) => t.role === 'agent' && /Sannu/.test(t.message))?.message).toBe(welcomeFor('ha'));
    expect(welcomeFor('ha')).not.toMatch(/-/);
    expect(llmCalls).toBe(0);

    const sPcm = makeSession();
    await sPcm.start();
    await new Promise((r) => setTimeout(r, 150));
    sttEv.onFinal('Pidgin', true);
    const pcmParts = welcomeClipsFor('pcm');
    for (let i = 0; i < 60 && !pcmParts.every((p) => lucySaid.includes(p)); i++) await new Promise((r) => setTimeout(r, 20));
    await sPcm.finish('completed');
    expect(lucySaid).toEqual(expect.arrayContaining(pcmParts));
    expect(llmCalls).toBe(0);

    const farewellClips = clipSentences(farewellFor('ha')).map((l) => pronounced(l, undefined, 'ha'));
    const welcomeClips = welcomeClipsFor('ha').map((l) => pronounced(l, undefined, 'ha'));
    // Without the owner's recording the welcome is rendered ahead too, under the key a call looks up.
    expect(hausaStaticLines(false)).toEqual(expect.arrayContaining([...welcomeClips, ...farewellClips, ...ALL_HAUSA_FILLERS]));
    // With it, the welcome is never synthesised, so nothing is rendered for it.
    expect(hausaStaticLines(true)).toEqual(expect.arrayContaining([...farewellClips, ...ALL_HAUSA_FILLERS]));
    for (const w of welcomeClips) expect(hausaStaticLines(true)).not.toContain(w);
  }, 15_000);

  it("plays the owner's Hausa welcome recording, with nothing synthesised, and keeps the written words in the transcript", async () => {
    const recording = hausaWelcomeRecording();
    expect(recording).not.toBeNull();
    // The recording on disk is the owner's file (8 kHz mono, about 6.35 s).
    expect(recording!.length / 2 / 8000).toBeGreaterThan(6);
    const aminaSaid: string[] = [];
    let llmCalls = 0;
    let sttEv: any = null;
    let sentBytes = 0;
    const tone = Buffer.alloc(16 * 80);
    const marker = Buffer.alloc(8000 * 2 * 3);
    for (let i = 0; i < marker.length / 2; i++) marker.writeInt16LE(i % 2 ? 9000 : -9000, i * 2);
    const s = new VoiceSession(
      {
        sendAudio: (f) => {
          sentBytes += f.length;
        },
        close: () => undefined,
        stt: async (ev) => {
          sttEv = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: new CachedSpeech({ name: 'spitch', voice: 'lucy', synthesize: async () => tone } as any, null),
        hausaVoice: new CachedSpeech({ name: 'spitch', voice: 'amina', synthesize: async (t: string) => (aminaSaid.push(t), tone) } as any, null),
        hausaWelcome: marker,
        governorVoice: null,
        llm: async function* () {
          llmCalls++;
          yield { type: 'text' as const, delta: 'Should not be called.' };
        },
        tools: localToolDefinitions({ contactCentre: true }),
        runTool: async () => ({ ok: true }),
        log: () => undefined,
      },
      { systemPrompt: 'test', opening: `Hello. ${LANGUAGE_QUESTION}`, personal: [], askLanguage: true },
    );
    await s.start();
    await new Promise((r) => setTimeout(r, 150));
    const before = sentBytes;
    sttEv.onFinal('Hausa', true);
    // The 3 s recording is played out (20 ms frames), without any speech engine call.
    for (let i = 0; i < 300 && sentBytes - before < marker.length; i++) await new Promise((r) => setTimeout(r, 20));
    await s.finish('completed');
    expect(sentBytes - before).toBeGreaterThanOrEqual(marker.length - 320);
    expect(aminaSaid).toEqual([]);
    expect(llmCalls).toBe(0);
    expect(s.transcript.find((t) => t.role === 'agent' && /Sannu/.test(t.message))?.message).toBe(welcomeFor('ha'));
  }, 20_000);

  it('applies Hausa diction corrections (Plateau -> Jihar-Filato, Gyell, Plas-cheh-ma) without splitting single words', () => {
    expect(pronounced('Gwamnatin Plateau State. Muna aiki a Gyel B da PLASCHEMA.', undefined, 'ha')).toBe(
      'Gwamnatin Jihar-Filato. Muna aiki a Gyell B da Plas-cheh-ma.',
    );
    expect(pronounced('Ta yaya zan iya taimaka maka yau?', undefined, 'ha')).toBe('Ta yaya zan iya taimaka maka yau?');
    expect(welcomeClipsFor('ha')).toEqual([
      "Sannu da zuwa Cibiyar Tuntuɓar Jama'a. Ta Gwamnatin Jihar Filato.",
      'Don farawa, mene ne cikakken sunanka?',
    ]);
    expect(welcomeClipsFor('ha').map((l) => pronounced(l, undefined, 'ha'))).toEqual([
      "Sannu da zuwa Cibiyar Tuntuɓar Jama'a. Ta Gwamnatin Jihar-Filato.",
      'Don farawa, mene ne cikakken sunanka?',
    ]);
    expect(sentenceEnd('Gwamnatin Jihar Filato. Muna yi maka fatan alheri. ')).toBe('Gwamnatin Jihar Filato.'.length);
    expect(clipSentences(farewellFor('ha'))[0]).toMatch(/Jihar Filato\.$/);
    // English keeps Platoe as confirmed by ear.
    expect(pronounced('Welcome to Plateau State.', undefined, 'en')).toBe('Welcome to Platoe State.');
    // "Ka yi" / "Ki yi" are two words in Hausa; single words like "sake" stay unsplit (1 Dec 2026).
    expect(pronounced('Kayi hakuri Malam Steven. Barka da sake dawowa!', undefined, 'ha')).toBe(
      'Ka yi hakuri Malam Steven. Barka da sake dawowa!',
    );
    expect(pronounced('Kiyi hakuri Hajiya.', undefined, 'ha')).toBe('Ki yi hakuri Hajiya.');
    expect(pronounced('The Commissioner is Rt. Hon. Joyce Lohya Ramnap.', undefined, 'en')).toBe(
      'The Commissioner is Right Honourable Joyce Lohya Ramnap.',
    );
    expect(pronounced('Rt. Hon. Na\'anlong Daniel', undefined, 'ha')).toBe("Right Honourable Na'anlong Daniel");
    // 10 Dec 2026: expand abbreviated official titles before TTS so Spitch never says "Hon", "Barr", "Engr", etc.
    expect(pronounced('The Commissioner for Youth is Hon. Musa Ibrahim Ashoms.', undefined, 'en')).toBe(
      'The Commissioner for Youth is Honourable Musa Ibrahim Ashoms.',
    );
    expect(pronounced('Hon Musa Ibrahim Ashoms and Barr. Philemon Audu Daffi', undefined, 'en')).toBe(
      'Honourable Musa Ibrahim Ashoms and Barrister Philemon Audu Daffi',
    );
    expect(pronounced('Engr. John, Comr. Musa, Prof. Ishaya, Dr. Kachollom, Arc. Bulus', undefined, 'en')).toBe(
      'Engineer John, Comrade Musa, Professor Ishaya, Doctor Ka-cho-lom, Architect Bulus',
    );
    expect(pronounced('The water project covers Bokkos, Langtang North, Mangu and Wase.', undefined, 'en')).toBe(
      'The water project covers Bokkos, Langtang North, Mangu and Wah-say.',
    );
    expect(pronounced('An honest person brought honey.', undefined, 'en')).toBe('An honest person brought honey.');
  });

  it('recognizes saved preferredLanguage, mid-call language switches, and re-asks on bare "Okay."', async () => {
    expect(savedCallLanguage('Hausa')).toBe('ha');
    expect(savedCallLanguage('Pidgin')).toBe('pcm');
    expect(savedCallLanguage('English')).toBe('en');
    expect(savedCallLanguage(null)).toBeNull();
    expect(withoutClosingQuestion('Good evening. {{sip_welcome}}')).toBe('Good evening.');

    expect(midCallLanguageSwitch("I said Hausa, and you're speaking in English.", 'en')).toBe('ha');
    expect(midCallLanguageSwitch('Switch to English please.', 'ha')).toBe('en');
    expect(midCallLanguageSwitch('Speak Pidgin abeg', 'ha')).toBe('pcm');
    expect(midCallLanguageSwitch('There is a pothole near Hausa quarters.', 'en')).toBeNull();

    // 1. Returning Hausa caller starts directly in Hausa (Amina + Hausa STT) without asking language.
    const sttLangs: string[] = [];
    const aminaSaid: string[] = [];
    const lucySaid: string[] = [];
    const tone = Buffer.alloc(16 * 80);
    let sttEv: any = null;
    const returning = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev, opts) => {
          sttEv = ev;
          sttLangs.push(opts?.language ?? 'en');
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: new CachedSpeech({ name: 'spitch', voice: 'lucy', synthesize: async (t: string) => (lucySaid.push(t), tone) } as any, null),
        hausaVoice: new CachedSpeech({ name: 'spitch', voice: 'amina', synthesize: async (t: string) => (aminaSaid.push(t), tone) } as any, null),
        governorVoice: null,
        llm: async function* () {
          yield { type: 'text' as const, delta: 'Sure, continuing in English.' };
        },
        tools: localToolDefinitions({ contactCentre: true }),
        runTool: async () => ({ ok: true }),
        log: () => undefined,
      },
      { systemPrompt: 'test', opening: 'Good evening. This call is recorded.', personal: [], askLanguage: false, initialLanguage: 'ha' },
    );
    await returning.start();
    await new Promise((r) => setTimeout(r, 150));
    expect(sttLangs).toEqual(['ha']);
    expect(aminaSaid).toEqual(welcomeClipsFor('ha').map((c) => pronounced(c, undefined, 'ha')));
    expect(lucySaid.some((t) => t.includes('Which language'))).toBe(false);
    // Mid-call switch back to English switches voice & STT before LLM speaks.
    sttEv.onFinal('Switch to English please.', true);
    for (let i = 0; i < 60 && !lucySaid.some((t) => /continuing in English/.test(t)); i++) await new Promise((r) => setTimeout(r, 20));
    await returning.finish('completed');
    expect(sttLangs).toEqual(['ha', 'en']);
    expect(lucySaid.some((t) => /continuing in English/.test(t))).toBe(true);

    // 2. Mid-call switch from English to Hausa ("I said Hausa, and you're speaking in English.")
    //    switches to Amina BEFORE the apology is spoken — Lucy never reads the Hausa reply.
    const lucy2: string[] = [];
    const amina2: string[] = [];
    const sttLangs2: string[] = [];
    let sttEv2: any = null;
    const midCall = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev, opts) => {
          sttEv2 = ev;
          sttLangs2.push(opts?.language ?? 'en');
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: new CachedSpeech({ name: 'spitch', voice: 'lucy', synthesize: async (t: string) => (lucy2.push(t), tone) } as any, null),
        hausaVoice: new CachedSpeech({ name: 'spitch', voice: 'amina', synthesize: async (t: string) => (amina2.push(t), tone) } as any, null),
        governorVoice: null,
        llm: async function* () {
          yield { type: 'text' as const, delta: 'Kayi hakuri Malam Steven. Barka da sake dawowa!' };
        },
        tools: localToolDefinitions({ contactCentre: true }),
        runTool: async () => ({ ok: true }),
        log: () => undefined,
      },
      { systemPrompt: 'test', opening: `Hello. ${LANGUAGE_QUESTION}`, personal: [], askLanguage: true },
    );
    await midCall.start();
    await new Promise((r) => setTimeout(r, 150));
    // Bare "Okay." re-asks the language question instead of jumping into English.
    sttEv2.onFinal('Okay.', true);
    for (let i = 0; i < 40 && lucy2.filter((t) => t === LANGUAGE_QUESTION).length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    expect(lucy2.filter((t) => t === LANGUAGE_QUESTION).length).toBe(2);

    // Now say English, then switch mid-call to Hausa.
    sttEv2.onFinal('English', true);
    await new Promise((r) => setTimeout(r, 150));
    sttEv2.onFinal("I said Hausa, and you're speaking in English.", true);
    for (let i = 0; i < 60 && amina2.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    await midCall.finish('completed');
    expect(sttLangs2).toEqual(['en', 'ha']);
    expect(amina2.join(' ')).toContain('Ka yi hakuri Malam Steven.');
    expect(amina2.join(' ')).toContain('Barka da sake dawowa!');
    expect(lucy2.some((t) => /hakuri|dawowa/.test(t))).toBe(false);
  }, 20_000);
});

describe('review of #183 (30 Nov 2026)', () => {
  it('1 and 5: only a request switches the language mid-call, never a mention; Hausa requests count too', () => {
    const cases: Array<[string, 'en' | 'ha' | 'pcm', 'en' | 'ha' | 'pcm' | null]> = [
      // Mentions: these all switched the call before.
      ['Someone stole my pigeon', 'en', null],
      ['Naija police no help me', 'ha', null],
      ['I go back to my village in Naija', 'en', null],
      ['My son goes to Hausa school', 'en', null],
      ['Is the form in English?', 'ha', null],
      ['The English teacher did not come', 'ha', null],
      ['I want to report the fire at the Hausa market in Jos', 'en', null],
      ['I want to speak to the Hausa community leader', 'en', null],
      ['There is a pothole near Hausa quarters.', 'en', null],
      ['Why are you speaking English?', 'ha', null],
      // Requests.
      ["I said Hausa, and you're speaking in English.", 'en', 'ha'],
      ['Switch to English please.', 'ha', 'en'],
      ['Speak Pidgin abeg', 'ha', 'pcm'],
      ['Hausa please', 'en', 'ha'],
      ['In English.', 'ha', 'en'],
      ['Okay, English', 'pcm', 'en'],
      ['Talk to me in Pidgin', 'en', 'pcm'],
      ['Change the language to Hausa', 'en', 'ha'],
      ['Do you speak Hausa?', 'en', 'ha'],
      // Asked in Hausa.
      ['Ina son in yi magana da Turanci', 'ha', 'en'],
      ['Turanci don Allah', 'ha', 'en'],
      ['Ka yi magana da Hausa', 'en', 'ha'],
      // 1 Dec 2026: the caller said "PICTDA"; recognition heard "Pidgin. Pidgin. Pigga. Plateau
      // said ICT Development Agency." The first clause is only a language name, so the call switched
      // to Pidgin mid-answer. A bare name is a request only when the WHOLE utterance is one.
      ['Pidgin. Pidgin. Pigga. Plateau said ICT Development Agency.', 'en', null],
      ['Pidgin. Plateau ICT agency.', 'en', null],
      ['Where is the DG of Pidgin?', 'en', null],
      ['Hausa. The road in Bokkos is bad.', 'en', null],
      // ...while a bare choice, said alone or with only small words, still counts.
      ['Pidgin. Pidgin.', 'en', 'pcm'],
      ['English. Okay.', 'pcm', 'en'],
      ['Yes, Hausa please.', 'en', 'ha'],
      // A request with a verb counts whatever else is said.
      ['Switch to Pidgin, I want to ask about PICTDA.', 'en', 'pcm'],
    ];
    for (const [said, current, want] of cases) expect({ said, got: midCallLanguageSwitch(said, current) }).toEqual({ said, got: want });
  });

  it('2: a returning Hausa or Pidgin caller is welcomed back by name, with the location check, in their language', () => {
    expect(welcomeBackFor('Welcome back, Steven. Are you still calling from Rantya, Rantya ward, Jos North?', 'ha')).toEqual({
      text: 'Barka da sake dawowa, Steven. Har yanzu daga Rantya, Rantya ward, Jos North kake kira?',
      general: false,
    });
    expect(welcomeBackFor('Welcome back, Steven. Are you still calling from Rantya, Rantya ward, Jos North?', 'pcm').text).toBe(
      'Welcome back, Steven. You still dey call from Rantya, Rantya ward, Jos North?',
    );
    // Owner's rule, 20 Dec 2026: no place on file -> "Where are you calling from?"; a name waiting for a staff check is left out.
    expect(welcomeBackFor('Welcome back, Dr. Ada Musa. Where are you calling from?', 'ha').text).toBe('Barka da sake dawowa, Dr. Ada Musa. Daga ina kake kira?');
    expect(welcomeBackFor('Welcome back, Ada. Where are you calling from?', 'pcm').text).toBe('Welcome back, Ada. Abeg, where you dey call from?');
    expect(welcomeBackFor('Welcome back. Are you still calling from Bokkos?', 'ha').text).toBe('Barka da sake dawowa. Har yanzu daga Bokkos kake kira?');
    expect(welcomeBackFor('Welcome back. Where are you calling from?', 'pcm').text).toBe('Welcome back. Abeg, where you dey call from?');
    // Nothing to personalise: the general welcome.
    expect(welcomeBackFor('How may I help you today?', 'ha')).toEqual({ text: welcomeFor('ha'), general: true });
    expect(welcomeBackFor(undefined, 'pcm')).toEqual({ text: welcomeFor('pcm'), general: true });
  });

  const voices = (said: { lucy: string[]; amina: string[] }) => {
    const tone = Buffer.alloc(16 * 80);
    return {
      assistantVoice: new CachedSpeech({ name: 'spitch', voice: 'lucy', synthesize: async (t: string) => (said.lucy.push(t), tone) } as any, null),
      hausaVoice: new CachedSpeech({ name: 'spitch', voice: 'amina', synthesize: async (t: string) => (said.amina.push(t), tone) } as any, null),
    };
  };

  it('2 and 4: the welcome back is spoken in Hausa with the name; with nothing to personalise, the owner recording plays', async () => {
    const said = { lucy: [] as string[], amina: [] as string[] };
    const named = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async () => ({ send: () => undefined, close: () => undefined }),
        ...voices(said),
        governorVoice: null,
        llm: async function* () {},
        tools: [],
        runTool: async () => ({ ok: true }),
        log: () => undefined,
      },
      {
        systemPrompt: 'test',
        opening: 'Good evening.',
        personal: ['Steven'],
        initialLanguage: 'ha',
        welcome: 'Welcome back, Steven. Are you still calling from Rantya, Rantya ward, Jos North?',
      },
    );
    await named.start();
    await named.finish('completed');
    expect(said.amina).toEqual(['Barka da sake dawowa, Steven.', 'Har yanzu daga Rantya, Rantya ward, Jos North kake kira?']);
    expect(named.transcript[0].message).toBe('Good evening. Barka da sake dawowa, Steven. Har yanzu daga Rantya, Rantya ward, Jos North kake kira?');

    const said2 = { lucy: [] as string[], amina: [] as string[] };
    let sent = 0;
    const marker = Buffer.alloc(8000 * 2);
    for (let i = 0; i < marker.length / 2; i++) marker.writeInt16LE(i % 2 ? 9000 : -9000, i * 2);
    const general = new VoiceSession(
      {
        sendAudio: (f) => {
          sent += f.length;
        },
        close: () => undefined,
        stt: async () => ({ send: () => undefined, close: () => undefined }),
        ...voices(said2),
        hausaWelcome: marker,
        governorVoice: null,
        llm: async function* () {},
        tools: [],
        runTool: async () => ({ ok: true }),
        log: () => undefined,
      },
      { systemPrompt: 'test', opening: 'Good evening.', personal: [], initialLanguage: 'ha', welcome: 'How may I help you today?' },
    );
    await general.start();
    for (let i = 0; i < 100 && sent < marker.length; i++) await new Promise((r) => setTimeout(r, 20));
    await general.finish('completed');
    expect(said2.amina).toEqual([]);
    expect(sent).toBeGreaterThanOrEqual(marker.length - 320);
    expect(general.transcript[0].message).toBe(`Good evening. ${welcomeFor('ha')}`);
  }, 15_000);

  it('3: a switch the model makes is not saved as the preference; the caller choosing or asking is', async () => {
    const saved: string[] = [];
    let sttEv: any = null;
    let turn = 0;
    const s = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev) => {
          sttEv = ev;
          return { send: () => undefined, close: () => undefined };
        },
        ...voices({ lucy: [], amina: [] }),
        governorVoice: null,
        llm: async function* () {
          turn++;
          if (turn === 1) yield { type: 'tool_calls' as const, calls: [{ id: 't1', type: 'function', function: { name: 'set-call-language', arguments: '{"language":"pcm"}' } }] as any };
          else yield { type: 'text' as const, delta: 'Okay.' };
        },
        tools: localToolDefinitions({ contactCentre: true }),
        runTool: async (name, args) => {
          if (name === 'update-caller-profile' && args.preferredLanguage) saved.push(args.preferredLanguage);
          return { ok: true };
        },
        log: () => undefined,
      },
      { systemPrompt: 'test', opening: 'Hello.', personal: [] },
    );
    await s.start();
    await new Promise((r) => setTimeout(r, 100));
    sttEv.onFinal('I have a complaint about water.', true);
    for (let i = 0; i < 60 && turn < 2; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 300));
    expect(saved).toEqual([]);
    sttEv.onFinal('Switch to Hausa please.', true);
    for (let i = 0; i < 60 && !saved.length; i++) await new Promise((r) => setTimeout(r, 20));
    await s.finish('completed');
    expect(saved).toEqual(['Hausa']);
  }, 15_000);

  it('6: the model writes "Ka yi" apart and keeps single Hausa words like "sake" unsplit for smooth speech', () => {
    expect(LANGUAGE_RULE).toContain('"Ka yi hakuri"');
    expect(LANGUAGE_RULE).toContain('"sake" as one word ("Barka da sake dawowa")');
    expect(LANGUAGE_RULE).not.toMatch(/never "Kayi", "Kiyi", or "sake"/);
    expect(pronounced('Barka da sake dawowa.', undefined, 'ha')).toBe('Barka da sake dawowa.');
  });
});

describe('Spitch Hausa STT integration in VoiceSession', () => {
  const tone = Buffer.alloc(16 * 80);
  const loudFrame = (() => {
    const b = Buffer.alloc(320);
    for (let i = 0; i < b.length; i += 2) b.writeInt16LE(i % 4 === 0 ? 2_000 : -2_000, i);
    return b;
  })();

  it('replaces garbled Deepgram Hausa text with Spitch Hausa transcript, falls back cleanly on null, and skips English', async () => {
    const seenByLlm: string[] = [];
    const logs: Array<[string, Record<string, unknown> | undefined]> = [];
    let sttEv: any = null;
    let spitchCalls = 0;
    const spitchReplies: Array<string | null> = ['ruwan sha ta water board', null];

    const session = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev) => {
          sttEv = ev;
          return { send: () => undefined, close: () => undefined };
        },
        hausaStt: async () => {
          const reply = spitchReplies[spitchCalls] ?? null;
          spitchCalls++;
          return reply;
        },
        assistantVoice: new CachedSpeech({ name: 'spitch', voice: 'lucy', synthesize: async () => tone } as any, null),
        hausaVoice: new CachedSpeech({ name: 'spitch', voice: 'amina', synthesize: async () => tone } as any, null),
        governorVoice: null,
        llm: async function* (messages) {
          const last = messages[messages.length - 1];
          if (last?.role === 'user' && typeof last.content === 'string') seenByLlm.push(last.content);
          yield { type: 'text' as const, delta: 'Mun ji korafinku.' };
        },
        tools: localToolDefinitions({ contactCentre: true }),
        runTool: async () => ({ ok: true }),
        log: (event, detail) => logs.push([event, detail]),
      },
      { systemPrompt: 'test', opening: 'Sannu.', personal: [], initialLanguage: 'ha' },
    );

    await session.start();
    // Wait for opening playback to finish so playQueue is empty before buffering caller audio.
    for (let i = 0; i < 40 && session.busy; i++) await new Promise((r) => setTimeout(r, 20));

    // Turn 1: Caller speaks Hausa + English ("Water Board"). Deepgram garbles it, Spitch fixes it.
    for (let i = 0; i < 15; i++) session.onCallerAudio(loudFrame);
    sttEv.onFinal('Ruwan sha ta wata Obot.', true);
    for (let i = 0; i < 60 && seenByLlm.length < 1; i++) await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 40 && session.busy; i++) await new Promise((r) => setTimeout(r, 20));

    expect(spitchCalls).toBe(1);
    expect(seenByLlm[0]).toBe('ruwan sha ta water board');
    expect(session.transcript.some((t) => t.role === 'user' && t.message === 'ruwan sha ta water board')).toBe(true);
    expect(logs.some(([ev, d]) => ev === 'voice_local_hausa_stt' && d?.provider === 'spitch')).toBe(true);

    // Turn 2: Spitch returns null (e.g. timeout/500) -> falls back seamlessly to Deepgram without failover.
    for (let i = 0; i < 15; i++) session.onCallerAudio(loudFrame);
    sttEv.onFinal('A unguwar Rantya ne.', true);
    for (let i = 0; i < 60 && seenByLlm.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 40 && session.busy; i++) await new Promise((r) => setTimeout(r, 20));

    expect(spitchCalls).toBe(2);
    expect(seenByLlm[1]).toBe('A unguwar Rantya ne.');
    expect(logs.some(([ev, d]) => ev === 'voice_local_hausa_stt' && d?.provider === 'deepgram_fallback')).toBe(true);
    expect(session.outcome).toBeNull();

    await session.finish('completed');

    // English call never invokes hausaStt.
    let enSpitchCalls = 0;
    let enSttEv: any = null;
    const enSeen: string[] = [];
    const enSession = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev) => {
          enSttEv = ev;
          return { send: () => undefined, close: () => undefined };
        },
        hausaStt: async () => {
          enSpitchCalls++;
          return 'should not run';
        },
        assistantVoice: new CachedSpeech({ name: 'spitch', voice: 'lucy', synthesize: async () => tone } as any, null),
        governorVoice: null,
        llm: async function* (messages) {
          const last = messages[messages.length - 1];
          if (last?.role === 'user' && typeof last.content === 'string') enSeen.push(last.content);
          yield { type: 'text' as const, delta: 'Okay.' };
        },
        tools: localToolDefinitions({ contactCentre: true }),
        runTool: async () => ({ ok: true }),
        log: () => undefined,
      },
      { systemPrompt: 'test', opening: 'Hello.', personal: [] },
    );
    await enSession.start();
    for (let i = 0; i < 40 && enSession.busy; i++) await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 15; i++) enSession.onCallerAudio(loudFrame);
    enSttEv.onFinal('I have a water complaint in Rantya.', true);
    for (let i = 0; i < 60 && enSeen.length < 1; i++) await new Promise((r) => setTimeout(r, 20));
    await enSession.finish('completed');

    expect(enSpitchCalls).toBe(0);
    expect(enSeen[0]).toBe('I have a water complaint in Rantya.');
  }, 20_000);

  it('guides search-knowledge to query in English for Hausa/Pidgin calls and reject unrelated office results', () => {
    expect(KNOWLEDGE_RULE).toContain('Always write the search-knowledge query in English');
    expect(KNOWLEDGE_RULE).toContain('do NOT read an unrelated office or result');
    const searchTool = localToolDefinitions({ contactCentre: true }).find((t) => t.function.name === 'search-knowledge');
    const queryDesc = String((searchTool?.function.parameters as any)?.properties?.query?.description ?? '');
    expect(queryDesc).toContain('Always write the search query in English');

    // Partially onboarded returning callers are asked only where they are calling from (owner's rule, 20 Dec 2026)
    const partialPrompt = callSystemPrompt(org, persona, { sip_callerstatus: 'partial', sip_callername: 'Ada', sip_callermissing: 'community' }, NOW);
    expect(partialPrompt).toContain('PARTIALLY ONBOARDED RETURNING CALLER');
    expect(partialPrompt).toMatch(/PARTIALLY ONBOARDED RETURNING CALLER[^\n]*asked "Where are you calling from\?"[^\n]*never read it back/);

    // New callers who ask a quick factual question first get answered and asked ONLY for their full name (consistent with DO NOT SKIP PHASE 2)
    const newPrompt = callSystemPrompt(org, persona, { sip_callerstatus: 'new', sip_callername: 'not on file', sip_callermissing: 'full name, LGA, ward, community' }, NOW);
    expect(newPrompt).toContain('for a quick factual question asked first, answer it immediately and in the SAME reply ask ONLY for their full name — never ask for name and LGA together');
    expect(newPrompt).toContain('For a quick factual question asked first, answer it immediately and in the SAME reply ask ONLY for their full name, then continue PHASE 2 one question at a time.');
  });

  it('asks to confirm a bare mid-call language word before switching, and stays in current language if caller clarifies', async () => {
    expect(midCallLanguageSwitchDetail('Switch to Pidgin please.', 'en')).toEqual({ language: 'pcm', explicit: true });
    expect(midCallLanguageSwitchDetail('Hausa please', 'en')).toEqual({ language: 'ha', explicit: true });
    expect(midCallLanguageSwitchDetail('Pidgin please.', 'ha')).toEqual({ language: 'pcm', explicit: true });
    expect(midCallLanguageSwitchDetail('Pidgin. Pidgin.', 'en')).toEqual({ language: 'pcm', explicit: false });
    expect(confirmsLanguageSwitch('Yes, Pidgin', 'pcm')).toBe(true);
    expect(confirmsLanguageSwitch('Pidgin', 'pcm')).toBe(true);
    expect(confirmsLanguageSwitch('No, I said PICTDA', 'pcm')).toBe(false);
    expect(confirmsLanguageSwitch('PICTDA', 'pcm')).toBe(false);

    const tone = Buffer.alloc(16 * 80);
    const spoken: string[] = [];
    const llmSeen: string[] = [];
    const sttLangs: string[] = [];
    let sttEv: any = null;
    const session = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (ev, opts) => {
          sttLangs.push(opts?.language ?? 'en');
          sttEv = ev;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: new CachedSpeech({ name: 'spitch', voice: 'lucy', synthesize: async (t: string) => (spoken.push(t), tone) } as any, null),
        hausaVoice: new CachedSpeech({ name: 'spitch', voice: 'amina', synthesize: async (t: string) => (spoken.push(t), tone) } as any, null),
        governorVoice: null,
        llm: async function* (messages) {
          const last = [...messages].reverse().find((m) => m.role === 'user') as any;
          llmSeen.push(String(last?.content ?? ''));
          yield { type: 'text' as const, delta: 'Understood.' };
        },
        tools: localToolDefinitions({ contactCentre: true }),
        runTool: async () => ({ ok: true }),
        log: () => undefined,
      },
      { systemPrompt: 'test', opening: `Hello. ${LANGUAGE_QUESTION}`, personal: [], askLanguage: true },
    );

    await session.start();
    await new Promise((r) => setTimeout(r, 150));
    sttEv.onFinal('English', true);
    await new Promise((r) => setTimeout(r, 150));

    // Bare "Pidgin." mid-call must NOT switch immediately — it asks to confirm what the caller said.
    sttEv.onFinal('Pidgin.', true);
    const confirmLine = confirmLanguageSwitchPrompt('pcm', 'en');
    for (let i = 0; i < 60 && !spoken.includes(confirmLine); i++) await new Promise((r) => setTimeout(r, 20));
    expect(spoken).toContain(confirmLine);
    expect(session.languageSwitches).toEqual([]);
    expect(sttLangs).toEqual(['en']);

    // Caller clarifies what they actually said -> stays in English and answers normally.
    sttEv.onFinal('No, I said PICTDA.', true);
    for (let i = 0; i < 60 && llmSeen.length < 1; i++) await new Promise((r) => setTimeout(r, 20));
    expect(session.languageSwitches).toEqual([]);
    expect(llmSeen[0]).toBe('No, I said PICTDA.');

    // Now bare "Pidgin." followed by "Yes" -> switches to Pidgin.
    sttEv.onFinal('Pidgin.', true);
    for (let i = 0; i < 60 && spoken.filter((s) => s === confirmLine).length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    sttEv.onFinal('Yes, continue in Pidgin.', true);
    for (let i = 0; i < 60 && llmSeen.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    await session.finish('completed');
    expect(session.languageSwitches[0]?.language).toBe('pcm');
    expect(llmSeen[1]).toContain('Nigerian Pidgin');
  }, 20_000);
});
