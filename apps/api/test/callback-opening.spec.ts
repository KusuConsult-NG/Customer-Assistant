import { callbackOpening } from '../src/telephony/callback-opening';

describe('callbackOpening', () => {
  const base = {
    greeting: 'Good afternoon',
    citizenName: 'Amina Yusuf',
    agencyName: 'Plateau State Government Citizen Contact Centre',
    reference: '12345',
  };

  it('delivers the update directly when both reason and update are present', () => {
    const line = callbackOpening({
      ...base,
      reason: 'borehole has been dry for a week',
      update: 'The Water Board will repair the borehole on Friday',
    });
    expect(line).toContain('Good afternoon, Amina Yusuf.');
    expect(line).toContain('concerning borehole has been dry for a week.');
    expect(line).toContain('Here is the update: The Water Board will repair the borehole on Friday.');
    expect(line).toContain('Do you have any questions about this?');
  });

  it('apologizes and offers to reschedule at a convenient time when no update is ready yet', () => {
    const line = callbackOpening({
      ...base,
      reason: 'details on projects in Qua’an Pan LGA',
      update: undefined,
    });
    expect(line).toContain('concerning details on projects in Qua’an Pan LGA.');
    expect(line).toContain('I apologize — we do not have an update on your request yet.');
    expect(line).toContain('reschedule your callback');
    expect(line).toContain('what day and time would be most convenient for you?');
    expect(line).not.toContain('Here is the update:');
  });

  it('apologizes and offers to reschedule when both update and reason are missing', () => {
    const line = callbackOpening({
      ...base,
      reason: '',
      update: '',
    });
    expect(line).toContain('regarding your scheduled callback');
    expect(line).toContain('I apologize — we do not have an update or the full details of your earlier request on file yet.');
    expect(line).toContain('reschedule your callback');
    expect(line).toContain('what day and time would be most convenient for you?');
    expect(line).not.toContain('concerning');
    expect(line).not.toContain('Here is the update:');
  });
});
