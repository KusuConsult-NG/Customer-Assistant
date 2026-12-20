import {
  LANGUAGE_QUESTION,
  returningGreeting,
  returningOpening,
  SHORT_RECORDING_NOTICE,
  shortReturningOpeningEnabled,
  welcomedName,
  withoutWelcomeBack,
} from '../src/voice-local/call-setup';
import { assistantStaticLines } from '../src/voice-local/prerender';
import { CachedSpeech } from '../src/voice-local/tts';
import { VoiceSession } from '../src/voice-local/voice-session';

// A caller the line knows by name hears a short opening (owner, 17 Dec 2026):
// welcomed back first, a short recording notice, the language question. The
// Governor's greeting and the full notice are for new callers only.

const plateau = { name: 'Plateau State Government', slug: 'plateau-state', welcomeMessage: null } as any;
const lucy = { name: 'Lucy' } as any;
const STEVEN = 'Welcome back, Steven. Are you still calling from Rantya, Kabong ward, Jos North?';

describe('returning caller opening', () => {
  const env = process.env.LOCAL_VOICE_SHORT_RETURNING_OPENING;
  afterEach(() => {
    if (env === undefined) delete process.env.LOCAL_VOICE_SHORT_RETURNING_OPENING;
    else process.env.LOCAL_VOICE_SHORT_RETURNING_OPENING = env;
  });

  it('welcomes a known caller back by name, with the short notice and the language question', () => {
    expect(returningOpening(plateau, lucy, STEVEN, { askLanguage: true })).toBe(
      "Welcome back to the Plateau State Government Citizen Contact Centre. It's good to hear from you again, Steven. I'm Lucy. This call is recorded. " +
        LANGUAGE_QUESTION,
    );
  });

  it('without the language question, ends with the location check and does not say the name twice', () => {
    expect(returningOpening(plateau, lucy, STEVEN, { askLanguage: false })).toBe(
      "Welcome back to the Plateau State Government Citizen Contact Centre. It's good to hear from you again, Steven. I'm Lucy. This call is recorded. Are you still calling from Rantya, Kabong ward, Jos North?",
    );
  });

  it('keeps a name with a full stop in it whole', () => {
    const w = 'Welcome back, Dr. Ada Musa. Please, which Local Government Area of Plateau State are you calling from?';
    expect(welcomedName(w)).toBe('Dr. Ada Musa');
    expect(returningOpening(plateau, lucy, w, { askLanguage: true })).toContain("It's good to hear from you again, Dr. Ada Musa.");
  });

  it('is null for a caller not known by name: they hear the full opening', () => {
    expect(returningOpening(plateau, lucy, 'How may I help you today?', { askLanguage: true })).toBeNull();
    expect(returningOpening(plateau, lucy, undefined, { askLanguage: true })).toBeNull();
    expect(welcomedName('Welcome back. How may I help you today?')).toBeNull();
  });

  // Owner's rule, 20 Dec 2026: the new welcome lines, and a name waiting for a staff check never said.
  it('reads the name from the new welcome lines; a nameless welcome back gets the full opening', () => {
    expect(welcomedName('Welcome back, Ada Musa. Where are you calling from?')).toBe('Ada Musa');
    expect(withoutWelcomeBack('Barka da sake dawowa, Ada Musa. Daga ina kake kira?')).toBe('Daga ina kake kira?');
    expect(returningOpening(plateau, lucy, 'Welcome back. Are you still calling from Bukuru?', { askLanguage: true })).toBeNull();
    expect(returningOpening(plateau, lucy, 'Welcome back. Where are you calling from?', { askLanguage: false })).toBeNull();
  });

  it('names another organisation by its own name', () => {
    expect(returningGreeting({ name: 'Acme Water', slug: 'acme', welcomeMessage: null } as any)).toBe('Welcome back to Acme Water.');
  });

  it('LOCAL_VOICE_SHORT_RETURNING_OPENING=off turns it off', () => {
    delete process.env.LOCAL_VOICE_SHORT_RETURNING_OPENING;
    expect(shortReturningOpeningEnabled()).toBe(true);
    for (const v of ['off', '0', 'false', 'no']) {
      process.env.LOCAL_VOICE_SHORT_RETURNING_OPENING = v;
      expect(shortReturningOpeningEnabled()).toBe(false);
    }
  });

  it('withoutWelcomeBack drops "Welcome back, <name>." in English, Pidgin and Hausa', () => {
    expect(withoutWelcomeBack(STEVEN)).toBe('Are you still calling from Rantya, Kabong ward, Jos North?');
    expect(withoutWelcomeBack('Welcome back, Steven. You still dey call from Rantya, Kabong ward, Jos North?')).toBe(
      'You still dey call from Rantya, Kabong ward, Jos North?',
    );
    expect(withoutWelcomeBack('Barka da sake dawowa, Steven. Har yanzu daga Rantya kake kira?')).toBe('Har yanzu daga Rantya kake kira?');
    expect(withoutWelcomeBack('How may I help you today?')).toBe('How may I help you today?');
  });

  it('its fixed sentences are prerendered; nothing with a name is', () => {
    const lines = assistantStaticLines(plateau);
    expect(lines).toContain(returningGreeting(plateau));
    expect(lines).toContain(SHORT_RECORDING_NOTICE);
    expect(lines.some((l) => /Steven|good to hear from you again/.test(l))).toBe(false);
  });

  const session = (said: { lucy: string[]; amina: string[] }) => {
    const tone = Buffer.alloc(16 * 80);
    let ev: any = null;
    const s = new VoiceSession(
      {
        sendAudio: () => undefined,
        close: () => undefined,
        stt: async (e) => {
          ev = e;
          return { send: () => undefined, close: () => undefined };
        },
        assistantVoice: new CachedSpeech({ name: 'spitch', voice: 'lucy', synthesize: async (t: string) => (said.lucy.push(t), tone) } as any, null),
        hausaVoice: new CachedSpeech({ name: 'spitch', voice: 'amina', synthesize: async (t: string) => (said.amina.push(t), tone) } as any, null),
        governorVoice: null,
        llm: async function* () {},
        tools: [],
        runTool: async () => ({ ok: true }),
        log: () => undefined,
      },
      {
        systemPrompt: 'test',
        opening: returningOpening(plateau, lucy, STEVEN, { askLanguage: true })!,
        personal: ['Steven'],
        askLanguage: true,
        welcome: STEVEN,
        greetedByName: true,
      },
    );
    return { s, answer: (t: string) => ev.onFinal(t, true) };
  };

  const settle = async (done: () => boolean) => {
    for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 20));
  };

  it('after "English", asks the location without welcoming them back again', async () => {
    const said = { lucy: [] as string[], amina: [] as string[] };
    const { s, answer } = session(said);
    await s.start();
    await settle(() => said.lucy.some((t) => t.includes('Which language')));
    answer('English');
    await settle(() => said.lucy.some((t) => /Are you still calling/.test(t)));
    await s.finish('completed');
    expect(said.lucy[0]).toBe('Welcome back to the Plateau State Government Citizen Contact Centre.');
    const after = said.lucy.slice(said.lucy.findIndex((t) => t.includes('Which language')) + 1);
    expect(after.some((t) => /Are you still calling from Rantya/.test(t))).toBe(true);
    expect(after.some((t) => /Welcome back/.test(t))).toBe(false);
  }, 15_000);

  it('after "Hausa", asks the location in Hausa without "Barka da sake dawowa, Steven."', async () => {
    const said = { lucy: [] as string[], amina: [] as string[] };
    const { s, answer } = session(said);
    await s.start();
    await settle(() => said.lucy.some((t) => t.includes('Which language')));
    answer('Hausa');
    await settle(() => said.amina.some((t) => /Har yanzu/.test(t)));
    await s.finish('completed');
    expect(said.amina.some((t) => /Har yanzu daga Rantya/.test(t))).toBe(true);
    expect(said.amina.some((t) => /Barka da sake dawowa/.test(t))).toBe(false);
  }, 15_000);
});
