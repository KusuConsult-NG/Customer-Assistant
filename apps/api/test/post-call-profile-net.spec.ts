/** After an ElevenLabs call the details are read again from its record. That must never undo what the tool refused, or what staff corrected. */
import { missingDetails } from '../src/agent-tools/caller-profile';
const contact = { fullName: 'Caller (1234)', city: null, metadata: {} } as any;
it('"Yeah" is not a name and "Okay" is not a place', () => expect(missingDetails(contact, { fullName: 'Yeah', lga: 'Okay' })).toEqual({}));
it('a name that was missed is filled in, and marked when doubtful', () => {
  expect(missingDetails(contact, { fullName: 'Joy Sunday', lga: 'Jos South' })).toEqual({ fullName: 'Joy Sunday', city: 'Jos South', nameNeedsCheck: false });
  expect(missingDetails(contact, { fullName: 'Jos South' })).toEqual({ fullName: 'Jos South', nameNeedsCheck: true });
});
it('a name or place on record is never replaced', () =>
  expect(missingDetails({ ...contact, fullName: 'Yusuf Domshak', city: 'Bokkos' }, { fullName: 'Yusuf Tomshak', lga: 'Jos North' })).toEqual({}));
