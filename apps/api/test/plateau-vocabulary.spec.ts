/**
 * What each phone line's speech recognition is told to expect.
 *
 * 26 Nov 2026, the caller's side of four real calls streamed through five
 * settings: boosting the community and ward names on the server's own line put
 * them into ordinary speech ("I'm calling" heard as "I'm Kabong", "What
 * project" as "What Rock", "Gyel" in a call where nobody said it), and the
 * assistant told a caller on a clear line that it could not hear him. nova-3
 * with only the LGAs, the Governor's name and the agencies got every question
 * right and inserted nothing. These tests hold the line to that setting.
 */
import { PLATEAU_LGAS } from '@ace/database';
import { agentDefinition } from '../src/agent-tools/elevenlabs-contracts';
import { PLATEAU_PLACES, localLineRecognitionTerms, plateauPlaceWords } from '../src/agent-tools/plateau-vocabulary';
import { deepgramUrl, localSttModel } from '../src/voice-local/stt';

const local = () => new URL(deepgramUrl()).searchParams;
const agentWords = (): string[] =>
  (agentDefinition({ name: 'a', firstMessage: 'Hello', systemPrompt: 'p', toolIds: ['t'], timezone: 'Africa/Lagos' }) as any).conversationConfig.asr.keywords;

describe('the local line (Deepgram)', () => {
  const saved = process.env.LOCAL_VOICE_STT_MODEL;
  afterEach(() => {
    if (saved === undefined) delete process.env.LOCAL_VOICE_STT_MODEL;
    else process.env.LOCAL_VOICE_STT_MODEL = saved;
  });

  it('listens with nova-3, and boosts with keyterms (nova-3 has no keywords)', () => {
    delete process.env.LOCAL_VOICE_STT_MODEL;
    expect(localSttModel()).toBe('nova-3');
    expect(local().get('model')).toBe('nova-3');
    expect(local().getAll('keywords')).toEqual([]);
    expect(local().getAll('keyterm')).toEqual(localLineRecognitionTerms());
  });

  it('is told every LGA, the Governor\'s full name, and the call languages', () => {
    for (const lga of PLATEAU_LGAS) expect(local().getAll('keyterm')).toContain(lga);
    expect(local().getAll('keyterm')).toContain('Caleb Mutfwang');
    expect(local().getAll('keyterm')).toContain('Hausa');
    expect(local().getAll('keyterm')).toContain('Pidgin');
  });

  // 19 Dec 2026, call fbea27ba: the LGA names were written where nobody said them ("My name is Jos South").
  it('LOCAL_VOICE_STT_LGA_TERMS=off: no LGA name is expected; the Governor, the agencies and the languages still are', () => {
    const was = process.env.LOCAL_VOICE_STT_LGA_TERMS;
    try {
      process.env.LOCAL_VOICE_STT_LGA_TERMS = 'off';
      const terms = local().getAll('keyterm');
      for (const lga of PLATEAU_LGAS) expect(terms).not.toContain(lga);
      for (const w of ['Caleb Mutfwang', 'Plateau', 'PLASCHEMA', 'SUBEB', 'SEMA', 'Hausa', 'Pidgin']) expect(terms).toContain(w);
      process.env.LOCAL_VOICE_STT_LGA_TERMS = 'on';
      expect(local().getAll('keyterm')).toContain('Jos South');
    } finally {
      if (was === undefined) delete process.env.LOCAL_VOICE_STT_LGA_TERMS;
      else process.env.LOCAL_VOICE_STT_LGA_TERMS = was;
    }
  });

  it('is NOT told the community and ward names: boosted, they were heard in ordinary speech', () => {
    const terms = local().getAll('keyterm');
    for (const place of PLATEAU_PLACES) expect(terms).not.toContain(place);
  });

  it('an override picks another model, and a nova-2 model boosts with keywords', () => {
    process.env.LOCAL_VOICE_STT_MODEL = 'nova-2';
    expect(local().get('model')).toBe('nova-2');
    expect(local().getAll('keyterm')).toEqual([]);
    expect(local().getAll('keywords')).toContain('Jos South:2');
    process.env.LOCAL_VOICE_STT_MODEL = 'nova-2; rm -rf /';
    expect(localSttModel()).toBe('nova-3');
  });
});

describe('the ElevenLabs agent', () => {
  it('is still told every place, the LGAs and the communities, once each', () => {
    const words = agentWords();
    for (const p of plateauPlaceWords()) expect(words).toContain(p);
    expect(words).toContain('Gyel');
    expect(new Set(words).size).toBe(words.length);
  });
});
