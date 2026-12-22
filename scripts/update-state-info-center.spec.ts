/**
 * Until 22 Dec 2026 every run of this script wrote its own greeting over the
 * saved one, so a refresh of the records would have undone the owner's edit.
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
