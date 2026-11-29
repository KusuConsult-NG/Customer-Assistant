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
  withLanguageQuestion,
} from '../src/voice-local/call-setup';
import { sentenceEnd } from '../src/voice-local/llm';
import { hausaStaticLines } from '../src/voice-local/prerender';
import { pronounced } from '../src/voice-local/pronounce';
import { CachedSpeech } from '../src/voice-local/tts';
import { ALL_HAUSA_FILLERS, clipSentences, farewellFor, languageChoice, onlyAChoice, VoiceSession, welcomeClipsFor, welcomeFor } from '../src/voice-local/voice-session';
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

  it('the knowledge rule the owner approved on 29 Nov 2026, once, and no "never answer from memory"', () => {
    const prompt = callSystemPrompt(org, persona, { sip_callerstatus: 'unknown' }, NOW);
    expect(prompt.split(KNOWLEDGE_RULE).length).toBe(2);
    expect(prompt).not.toMatch(/Never guess or answer from memory/);
    expect(KNOWLEDGE_RULE).toMatch(/ALWAYS call search-knowledge first/);
    expect(KNOWLEDGE_RULE).toMatch(/only when you are confident it is correct and current/);
    expect(KNOWLEDGE_RULE).toMatch(/From what I know, \.\.\. but please confirm this with the ministry/);
    expect(KNOWLEDGE_RULE).toMatch(/ALWAYS offer the callback/);
    expect(KNOWLEDGE_RULE).toMatch(/Never invent a name, figure, date or office/);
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
    expect(aminaSaid).toEqual(welcomeClipsFor('ha'));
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

    expect(hausaStaticLines()).toEqual(
      expect.arrayContaining([...welcomeClipsFor('ha'), ...clipSentences(farewellFor('ha')).map((l) => pronounced(l, undefined, 'ha')), ...ALL_HAUSA_FILLERS]),
    );
  }, 15_000);

  it('applies Hausa diction corrections (Plateau -> Jihar-Filato, tai-ma-ka ma-ka, Gyell, Plas-cheh-ma) and splits cleanly after Jihar Filato.', () => {
    expect(pronounced('Gwamnatin Plateau State. Muna aiki a Gyel B da PLASCHEMA.', undefined, 'ha')).toBe(
      'Gwamnatin Jihar-Filato. Muna aiki a Gyell B da Plas-cheh-ma.',
    );
    expect(pronounced('Ta yaya zan iya taimaka maka yau?', undefined, 'ha')).toBe('Ta yaya zan iya tai-ma-ka ma-ka yau?');
    expect(welcomeClipsFor('ha')).toEqual([
      "Sannu da zuwa Cibiyar Tuntuɓar Jama'a. Ta Gwamnatin Jihar-Filato.",
      'Ta yaya zan iya tai-ma-ka ma-ka yau?',
    ]);
    expect(sentenceEnd('Gwamnatin Jihar Filato. Muna yi maka fatan alheri. ')).toBe('Gwamnatin Jihar Filato.'.length);
    expect(clipSentences(farewellFor('ha'))[0]).toMatch(/Jihar Filato\.$/);
    // English keeps Platoe as confirmed by ear.
    expect(pronounced('Welcome to Plateau State.', undefined, 'en')).toBe('Welcome to Platoe State.');
  });
});
