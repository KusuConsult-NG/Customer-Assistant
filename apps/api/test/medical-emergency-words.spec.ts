/**
 * A caller is asked to choose a language until they do, except in distress, which never waits. The commonest medical
 * emergencies ("my mother cannot breathe") used none of the words the line knew, so the caller would have
 * been asked "English, Hausa or Pidgin?" twice more first (found before release, 24 Dec 2026).
 */
import { isDistress } from '../src/voice-local/fillers';
import { unbackedFacts } from '../src/voice-local/voice-session';

it.each([
  'My mother cannot breathe.',
  "She can't breathe.",
  'My baby is not breathing.',
  'He is struggling to breathe.',
  'She has fainted.',
  'My child is unconscious.',
  'He collapsed just now.',
  'My daughter is convulsing.',
  'My son is having a seizure.',
  'My wife is in labour and there is no doctor.',
  'My wife is giving birth now.',
  'A snake bit my son.',
  'A dog bite.',
  'She was hit by a car.',
  'She took poison.',
  'He is choking.',
  'My husband had a stroke.',
  'He has chest pain.',
  'I need an ambulance.',
  'My pikin no dey breathe.',
  'My wife wan born now now.',
  'My papa don faint.',
  'Yarona ya suma.',
  'Matata tana naƙuda.',
  'Maciji ya sari yarona.',
  'Ba ta numfashi.',
])('a medical emergency never waits for a language: %s', (said) => expect(isDistress(said)).toBe(true));

it.each([
  'I want to register for health insurance.',
  'How much is the plan for one person?',
  'My card is lost.',
  'I have a pregnant wife and I want to enrol her.',
  'I work with the labour union.',
  'I am calling from the Ministry of Labour.',
  'What is my date of birth on the record?',
  'My wife gave birth last year, can I add the baby?',
  'Does the plan cover antenatal care?',
  'I was born in Bokkos.',
  'Ina so in yi rijista.',
  'Abeg how I go take register?',
])('an everyday call is not an emergency: %s', (said) => expect(isDistress(said)).toBe(false));

it('112 is never held back as a number the search did not return', () => {
  expect(unbackedFacts('Please call 112 now, or get her to the nearest hospital.', 'Hospitals in Jos North: none found.', '')).toBeNull();
  expect(unbackedFacts('Please call 119 now.', 'Hospitals in Jos North: none found.', '')).toEqual(['119']);
});
