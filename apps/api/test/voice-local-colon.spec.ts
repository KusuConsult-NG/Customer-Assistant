import { SpitchTts } from '../src/voice-local/tts';
import { callbackOpening } from '../src/telephony/callback-opening';
import { LANGUAGE_QUESTION } from '../src/voice-local/call-setup';

/** Owner, 23 Dec 2026, on the first automatic call: "the agent said colon in the speech". */
describe('a colon or semicolon is never sent to the Spitch voice', () => {
  const sent = (t: string, keepCommas = true) => new SpitchTts({ key: 'k', voice: 'lucy', keepCommas } as any).spitchText(t);

  it("the callback's update, and the language question", () => {
    const said = callbackOpening({ greeting: 'Good afternoon', citizenName: null, agencyName: 'Contact Centre', reference: '48213', reason: 'roads', update: 'The road is open' });
    expect(said).toMatch(/update: The road/);
    expect(sent(said)).not.toMatch(/[:;]/);
    expect(sent(LANGUAGE_QUESTION)).not.toMatch(/[:;]/);
  });
  it('becomes a comma, so the pause stays; without commas it is only a space', () => {
    expect(sent('Here is the update: the road is open.')).toBe('Here is the update, the road is open');
    expect(sent('Two are done; one is not.')).toBe('Two are done, one is not');
    expect(sent('Here is the update: the road is open.', false)).toBe('Here is the update the road is open');
    expect(sent('Dates:Monday, Friday')).toBe('Dates, Monday, Friday');
  });
  it('one at the end goes, and a time of day keeps its own', () => {
    expect(sent('Here is the list:')).toBe('Here is the list');
    expect(sent('We open at 8:30 in the morning: come early.')).toBe('We open at 8:30 in the morning, come early');
  });
});
