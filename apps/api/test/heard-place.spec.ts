/** "Jos" is heard as "Jaws" and "Joe's" (call 4bd9ebbc, 22 Dec 2026): saved so, the agent asked "Are you still calling from Jaws?". */
import { heardPlace } from '../src/agent-tools/plateau-vocabulary';
import { placeOnFile, profileOf } from '../src/agent-tools/caller-profile';
it.each([['Jaws', 'Jos'], ["Joe's", 'Jos'], ['Joss.', 'Jos'], ['jaws south', 'Jos South'], ["Joe's North", 'Jos North']])('%s is %s', (a, b) => expect(heardPlace(a)).toBe(b));
it.each(['Jos', 'Bukuru', "Joe's compound, Rantya", 'Jose', 'Rantya'])('left as heard: %s', (a) => expect(heardPlace(a)).toBe(a));
it('a record saved before this is asked about correctly', () =>
  expect(placeOnFile(profileOf({ fullName: 'A B', city: null, metadata: { community: 'Jaws' } } as any))).toBe('Jos'));
