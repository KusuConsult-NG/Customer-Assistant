/**
 * 22 Dec 2026, production: run to load the 2026 budget, this script also put
 * its own old greeting back over the one the owner had chosen that day, so new
 * callers would no longer be asked where they are calling from.
 */
const { organizationUpdate, STATE_WELCOME_MESSAGE, STATE_PERSONA_PROMPT } = require('./update-state-info-center.js');

describe('update-state-info-center: the greeting', () => {
  it('never replaces a greeting the agency has saved', () => {
    const data = organizationUpdate({ welcomeMessage: 'Welcome. May I have your full name and where you are calling from?' });
    expect(data).not.toHaveProperty('welcomeMessage');
    expect(data.aiPersonaPrompt).toBe(STATE_PERSONA_PROMPT);
  });

  it.each([null, '', '   '])('fills in an empty one (%p) with the current greeting', (welcomeMessage) => {
    expect(organizationUpdate({ welcomeMessage }).welcomeMessage).toBe(STATE_WELCOME_MESSAGE);
    expect(STATE_WELCOME_MESSAGE).toMatch(/May I have your full name and where you are calling from\?$/);
  });
});
