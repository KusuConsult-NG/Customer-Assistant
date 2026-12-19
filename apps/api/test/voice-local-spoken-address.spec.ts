import { pronounced, spokenAddress, PRONUNCIATIONS } from '../src/voice-local/pronounce';
import { SpitchTts } from '../src/voice-local/tts';

// Owner's choice, 19 Dec 2026: plateaustate.gov.ng is said "plateau state dot gov dot N G"
// ("Plateau" in its owner-confirmed spoken spelling, "Platoe"). Spitch read ".ng" as "D".
describe('web and email addresses are spoken as words', () => {
  const toSpitch = (s: string, lang: 'en' | 'ha' | 'pcm' = 'en') =>
    new SpitchTts({ key: 'k', voice: 'lucy' }).spitchText(pronounced(s, PRONUNCIATIONS, lang));

  it('says the State website as the owner chose', () => {
    expect(toSpitch('You can visit plateaustate.gov.ng for more information.')).toBe(
      'You can visit Platoe state dot gov dot N G for more information',
    );
  });

  it('handles https://, www, a subdomain and a sentence end', () => {
    expect(toSpitch('The website is https://plateaustate.gov.ng.')).toBe('The website is Platoe state dot gov dot N G');
    expect(toSpitch('Visit www.plateaustate.gov.ng today.')).toBe('Visit W W W dot Platoe state dot gov dot N G today');
    expect(toSpitch('Go to contact.plateaustate.gov.ng, then call.')).toBe(
      'Go to contact dot Platoe state dot gov dot N G then call',
    );
  });

  it('says email addresses with "at"', () => {
    expect(spokenAddress('info.budget@plateaustate.gov.ng', 'Platoe')).toBe('info dot budget at Platoe state dot gov dot N G');
    expect(toSpitch('Email sdgs@plateaustate.gov.ng.')).toBe('Email sdgs at Platoe state dot gov dot N G');
  });

  it('keeps the address whole in Hausa (no "Jihar-Filato" inside it)', () => {
    expect(pronounced('Ziyarci plateaustate.gov.ng.', PRONUNCIATIONS, 'ha')).toBe('Ziyarci Platoe state dot gov dot N G.');
    expect(pronounced('Gwamnatin Plateau State.', PRONUNCIATIONS, 'ha')).toBe('Gwamnatin Jihar-Filato.');
  });

  it('leaves numbers, titles and ordinary sentences alone', () => {
    for (const s of ['It rose by 39.7 percent.', 'Call +2348000000456 today.', 'e.g. a form, i.e. this one.', 'Done.Next']) {
      expect(pronounced(s, [], 'en')).toBe(s);
    }
    expect(pronounced('Dr. Nicholas spoke.', [], 'en')).toBe('Doctor Nicholas spoke.');
  });
});
