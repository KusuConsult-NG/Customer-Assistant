/**
 * A caller's name in the ways people really give it (31 Dec 2026: callers who
 * had said their name were shown as "No name given"). Eighteen of 34 ordinary
 * answers gave nothing, only the last thing the caller said was looked at, and
 * nothing read the record of the finished call for a name the agent missed.
 */
import { nameGiven, nameInCall, turnsOf } from '../src/agent-tools/caller-name';

const NAME = 'May I have your full name, please?';
const BOTH = 'May I have your full name and where you are calling from?';

describe('the name is taken from ordinary answers', () => {
  it.each([
    ['My name is Joy Sunday I am calling from Jos.', 'Joy Sunday'],
    ["My name is Joy Sunday I'm calling from Jos.", 'Joy Sunday'],
    ['Good morning. My name is Joy Sunday.', 'Joy Sunday'],
    ["Good morning. I'm Joy Sunday.", 'Joy Sunday'],
    ['Good morning, I am Joy Sunday.', 'Joy Sunday'],
    ['This is Joy Sunday speaking.', 'Joy Sunday'],
    ['Joy Sunday speaking.', 'Joy Sunday'],
    ["I am Joy Sunday I'm calling from Bukuru.", 'Joy Sunday'],
    ['My names are Joy Sunday.', 'Joy Sunday'],
    ['The name is Joy Sunday.', 'Joy Sunday'],
    ["The name's Joy Sunday.", 'Joy Sunday'],
    ['Name is Joy Sunday.', 'Joy Sunday'],
    ['You can call me Joy Sunday.', 'Joy Sunday'],
    ['Joy Sunday from Bukuru.', 'Joy Sunday'],
    ['Joy Sunday, Bukuru.', 'Joy Sunday'],
    ['Joy Sunday. Bukuru.', 'Joy Sunday'],
    ['Joy Sunday Bukuru.', 'Joy Sunday'],
    ['Joy Sunday, calling from Bukuru.', 'Joy Sunday'],
    ['My name is Joy Sunday calling from Jos North.', 'Joy Sunday'],
    ['Okay. My name is Joy. Sunday.', 'Joy'],
    ['My name is Joy Grace Sunday Pam Dung.', 'Joy Grace Sunday Pam Dung'],
    ['My name is Mr. Pam Dung.', 'Mr. Pam Dung'],
    ['I am Dr. Ada Musa.', 'Dr. Ada Musa'],
    ['Engineer Pam Dung.', 'Engineer Pam Dung'],
    ['My name is Joy S. Pam.', 'Joy S. Pam'],
    ['I am Joy.', 'Joy'],
    ['my name is joy sunday', 'joy sunday'],
    ['my name is joy sunday i am calling from jos', 'joy sunday'],
    ['sunana musa ibrahim daga jos', 'musa ibrahim'],
    ['Sunana Musa Ibrahim ina kira daga Bukuru.', 'Musa Ibrahim'],
    ['I be Joy Sunday.', 'Joy Sunday'],
    ['I am called Joy Sunday.', 'Joy Sunday'],
    ['They call me Joy Sunday.', 'Joy Sunday'],
    ['Name, Joy Sunday.', 'Joy Sunday'],
    ['Suna na Musa Ibrahim.', 'Musa Ibrahim'],
    ['Na Joy Sunday.', 'Joy Sunday'],
    ['Um, Joy Sunday, please.', 'Joy Sunday'],
  ])('%s', (said, name) => expect(nameGiven(said, BOTH)).toBe(name));

  it.each([
    'My name is not important.',
    'My name is on the list already.',
    'my name is already with you',
    'my name is in your record',
    'my name is not necessary',
    "I'm calling about a road.",
    "I'm Calling From Jos.",
    'I am from Jos South.',
    'This is about the Zaria Road.',
    'This is Jos.',
    'I am a farmer.',
    'I am Berom.',
    'I am Christian.',
    'I be farmer.',
    'It is Monday.',
    'You can call me tomorrow.',
    'You can call me on this number.',
    'Call me back.',
    'I want to report a broken borehole in Bukuru.',
    'Borehole.',
    'Report.',
    'Bokkos.',
    'Jos North, Naraguta.',
    'Good Evening.',
    'Plateau State.',
    'What is your name?',
    'The Governor.',
    'This is Radio Nigeria.',
    'Bukuru Express Way.',
    'Merry Christmas.',
    'Tudun Wada.',
    'Just Anonymous.',
    'I am Angry.',
    'Caleb Mutfwang is the governor.',
    'I would like to speak to Pam Dung.',
    'My name is Jos South.',
  ])('no name in: %s', (said) => {
    const got = nameGiven(said, BOTH);
    // "My name is Jos South" is the caller's own statement: saved as heard, and flagged for staff.
    expect(got).toBe(said === 'My name is Jos South.' ? 'Jos South' : null);
  });

  it('a place after the name is left out only when the question asked for a place too', () => {
    expect(nameGiven('Joy Sunday Bukuru.', NAME)).toBe('Joy Sunday Bukuru');
  });
});

describe('the name in a whole call', () => {
  const call = (...t: Array<[string, string]>) => t.map(([who, message]) => ({ role: who === 'c' ? 'user' : 'agent', message }));

  it('is found in an earlier turn, when the reply to it was cut short', () => {
    expect(nameInCall(call(['a', BOTH], ['c', "I'm Joy Sunday."], ['a', 'Thank'], ['c', 'Hello? Are you there?'], ['a', 'How may I help you?']))).toEqual({ name: 'Joy Sunday', sure: true });
  });

  it('a later correction wins', () => {
    expect(nameInCall(call(['a', NAME], ['c', 'My name is Joy Sunday.'], ['a', 'Thank you.'], ['c', 'No, my name is Joyce Sunday.']))?.name).toBe('Joyce Sunday');
  });

  it('one word by itself is only a suggestion for staff', () => {
    expect(nameInCall(call(['a', NAME], ['c', 'Joy.'], ['a', 'Thank you.']))).toEqual({ name: 'Joy', sure: false });
    expect(nameGiven('Joy.', NAME)).toBeNull();
  });

  it('one ordinary word is not even that', () => {
    for (const w of ['Okay.', 'Borehole.', 'Report.', 'Complaint.', 'Electricity.', 'Bokkos.', 'Hello.', 'English.'])
      expect({ w, got: nameInCall(call(['a', NAME], ['c', w])) }).toEqual({ w, got: null });
  });

  it('a caller who would not give a name has none', () => {
    expect(nameInCall(call(['a', NAME], ['c', 'I would rather not say.'], ['a', 'That is fine.'], ['c', 'The road in Bukuru is bad.']))).toBeNull();
  });

  it('reads the saved transcript, whichever way the caller is labelled', () => {
    for (const who of ['Customer', 'Caller'])
      expect(nameInCall(turnsOf(`Agent: ${BOTH}\n${who}: This is Joy Sunday speaking.\nAgent: Thank you.`))).toEqual({ name: 'Joy Sunday', sure: true });
    expect(turnsOf(null)).toEqual([]);
  });
});
