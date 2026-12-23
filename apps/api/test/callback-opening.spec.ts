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

  it('apologises and promises another call when no update is ready, with or without a reason', () => {
    for (const reason of ['details on projects in Qua’an Pan LGA', '']) {
      const line = callbackOpening({ ...base, reason, update: '' });
      expect(line).toContain(reason ? 'concerning details on projects in Qua’an Pan LGA.' : 'about your scheduled callback');
      expect(line).toContain('the information you asked for is not available yet.');
      expect(line).toContain('Please allow us another 48 hours, and we will call you again.');
      expect(line).not.toContain('Here is the update:');
    }
  });
});
