/**
 * The owner's greeting of 22 Dec 2026 ends "May I have your full name and where
 * you are calling from?". Only a caller the line does not know is asked it: saved
 * in the settings before this, it was also asked of returning callers in place of
 * "Are you still calling from Jos?", and took their short welcome away.
 */
import { openingForUnknownCaller, TEAM_PERSONAS } from '../src/agent-tools/agent-tool-catalog';
import { WELCOME_DEFAULT } from '../src/agent-tools/caller-profile';
import { callOpening, callWelcome, LANGUAGE_QUESTION, returningOpening } from '../src/voice-local/call-setup';
import { assistantStaticLines } from '../src/voice-local/prerender';

const QUESTION = 'May I have your full name and where you are calling from?';
const org: any = {
  name: 'Plateau State Government', slug: 'plateau-state-government', timezone: 'Africa/Lagos',
  welcomeMessage: `<governor>{greeting}, and welcome to the Plateau State Government Citizen Contact Centre. Our virtual assistant will help you now.</governor> <break time="1.0s" /> I'm {name}, the virtual assistant with the Ministry of Information. This call is being recorded. ${QUESTION}`,
};
const persona = { ...TEAM_PERSONAS.sarah, name: 'Lydia' };
const now = new Date('2026-12-22T12:00:00Z');
const welcome = (vars: any) => callWelcome(org, persona, vars, now);
const opening = (vars: any, askLanguage: boolean) => callOpening(org, persona, vars, now, undefined, { askLanguage });

describe('a caller the line does not know', () => {
  it.each([{}, { sip_callerstatus: 'new', sip_welcome: WELCOME_DEFAULT }])('is asked name and place in one question: %j', (vars) => {
    expect(welcome(vars)).toBe(QUESTION);
    expect(opening(vars, true).endsWith(LANGUAGE_QUESTION)).toBe(true);
    expect(opening(vars, true)).not.toContain('May I have');
    expect(opening(vars, false).endsWith(QUESTION)).toBe(true);
  });
  it('hears it from disk', () => expect(assistantStaticLines(org)).toContain(QUESTION));
});

describe('a returning caller', () => {
  it.each(['Welcome back, Steven. Are you still calling from Rantya?', 'Welcome back. Are you still calling from Jos?'])('is not asked again: %s', (line) => {
    const vars = { sip_callerstatus: 'returning', sip_welcome: line };
    expect(welcome(vars)).toBe(line);
    expect(opening(vars, false).endsWith(line)).toBe(true);
  });
  it('known by name still hears the short opening', () =>
    expect(returningOpening(org, persona, welcome({ sip_welcome: 'Welcome back, Steven. Are you still calling from Rantya?' }), { askLanguage: true })).toMatch(/good to hear from you again, Steven/));
});

it('the ElevenLabs backup greets each caller by what is known too', () =>
  expect(openingForUnknownCaller(org.welcomeMessage)).toMatch(/\{\{sip_welcome\}\}$/));
it('a greeting that asks only the name is as before', () =>
  expect(callWelcome({ ...org, welcomeMessage: org.welcomeMessage.replace(QUESTION, 'May I have your full name?') }, persona, { sip_welcome: WELCOME_DEFAULT } as any, now)).toBe(WELCOME_DEFAULT));
it('a caller who gave their place but never a name is asked only the name', () =>
  expect(welcome({ sip_callerstatus: 'new', sip_callermissing: 'full name', sip_welcome: WELCOME_DEFAULT })).toBe(WELCOME_DEFAULT));
it('a caller with neither on file is asked both', () =>
  expect(welcome({ sip_callerstatus: 'new', sip_callermissing: 'full name, where they are calling from', sip_welcome: WELCOME_DEFAULT })).toBe(QUESTION));
