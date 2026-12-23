/**
 * Owner, 22 Dec 2026: a citizen is called back within 48 hours. With no update yet, the assistant apologises that the
 * information is not available and calls again within the next 48 hours. Real citizens' phones ring, so: a finished call
 * is never rung again as "outcome unknown", old bookings are never swept up, and a trial can be limited to one number.
 */
import { randomBytes } from 'crypto';
import { prisma, callbackDueAt, WITHIN_48_HOURS, NO_TIME_PROMISED } from '@ace/database';
import { autoDialMode, CallbackDispatcherService } from '../src/telephony/callback-dispatcher.service';
import { callbackOpening } from '../src/telephony/callback-opening';
import { QUEUE_CALLBACK_REASON } from '../src/telephony/callback-opening';

jest.setTimeout(60_000);
const H = 3_600_000;
const always = { openHour: 0, closeHour: 24, days: [0, 1, 2, 3, 4, 5, 6] };
const office = { openHour: 8, closeHour: 18, days: [0, 1, 2, 3, 4, 5, 6] };

describe('when a call falls due', () => {
  it('no time asked for: inside contact hours and within 48 hours, with room to try again', () => {
    for (const at of ['2026-12-22T09:00:00Z', '2026-12-22T22:30:00Z', '2026-12-23T04:00:00Z']) {
      const now = new Date(at);
      const due = callbackDueAt(office, now);
      expect(due.getTime() - now.getTime()).toBeLessThanOrEqual(46 * H);
      expect(due.getTime() - now.getTime()).toBeGreaterThan(12 * H);
      const lagos = (due.getUTCHours() + 1) % 24;
      expect(lagos).toBeGreaterThanOrEqual(8);
      expect(lagos).toBeLessThan(18);
    }
  });
  it('a time they asked for is kept, even past 48 hours', () => {
    const now = new Date('2026-12-22T09:00:00Z');
    expect(callbackDueAt(office, now, 60).getTime() - now.getTime()).toBe(1 * H);
    expect(callbackDueAt(office, now, 72 * 60).getTime() - now.getTime()).toBe(72 * H);
  });
});

describe('what the citizen hears', () => {
  const base = { greeting: 'Good morning', citizenName: null, agencyName: 'Contact Centre', reference: '12345', reason: 'my pension' };
  it('no update: an apology, and a call again within 48 hours', () => {
    const line = callbackOpening(base);
    expect(line).toMatch(/I am sorry, the information you asked for is not available yet\./);
    expect(line).toMatch(/Please allow us another 48 hours, and we will call you again\./);
  });
  it('an update is given first, with no apology', () => {
    const line = callbackOpening({ ...base, update: 'Your pension is approved' });
    expect(line).toMatch(/Here is the update: Your pension is approved\./);
    expect(line).not.toMatch(/sorry|48 hours/);
  });
  it('a caller the busy line turned away is asked how we can help, not told there is no update', () => {
    const line = callbackOpening({ ...base, reason: QUEUE_CALLBACK_REASON });
    expect(line).toMatch(/all our lines were busy/);
    expect(line).toMatch(/How may I help you today\?$/);
    expect(line).not.toMatch(/not available yet|48 hours/);
  });
});

describe('automatic calls', () => {
  let org = '';
  let contact = '';
  let seq = 0;
  const run = randomBytes(2).readUInt16BE(0) % 10000;
  const phone = () => `+23481${String(run).padStart(4, '0')}${String(++seq).padStart(4, '0')}`;
  const env = { ...process.env };
  const rang: Array<{ to: string; said: string }> = [];
  const dispatcher = () =>
    new CallbackDispatcherService(
      { initiateOutboundCall: async (_o: string, to: string, _p: any, _c: any, ctx: any) => (rang.push({ to, said: ctx.firstMessage }), { callId: `sip-${to}` }) } as any,
      { emitAsync: () => undefined } as any,
    );
  const book = (over: Record<string, any> = {}) =>
    prisma.callbackRequest.create({ data: { organizationId: org, contactId: contact, phoneNumber: phone(), reason: 'my pension', promisedText: WITHIN_48_HOURS, dueAt: new Date(Date.now() - 60_000), ...over } });
  const get = (id: string) => prisma.callbackRequest.findUniqueOrThrow({ where: { id } });
  /** What the ElevenLabs webhook or sync writes when a call ends, under its own id. */
  const ended = (to: string, over: Record<string, any> = {}) =>
    prisma.callLog.create({ data: { organizationId: org, callSid: `conv-${randomBytes(6).toString('hex')}`, fromNumber: '+2348000000456', toNumber: to, direction: 'OUTBOUND', status: 'COMPLETED', durationSeconds: 40, transcript: 'Agent: Good morning.\nCustomer: Okay, thank you.', startedAt: new Date(), endedAt: new Date(Date.now() + 40_000), ...over } });

  beforeAll(async () => {
    const o = await prisma.organization.create({ data: { name: 'CB48', slug: `cb48-${run}-${Date.now()}`, outboundOpeningHour: 0, outboundClosingHour: 24, outboundDays: always.days } });
    org = o.id;
    contact = (await prisma.contact.create({ data: { organizationId: org, phoneNumber: phone(), fullName: 'Joy Sunday' } })).id;
  });
  beforeEach(() => {
    process.env.CALLBACK_AUTO_DIAL = '1';
    delete process.env.CALLBACK_AUTO_DIAL_ONLY;
    rang.length = 0;
  });
  afterEach(() => prisma.callbackRequest.deleteMany({ where: { organizationId: org } }));
  afterAll(async () => {
    process.env = env;
    await prisma.organization.delete({ where: { id: org } });
  });

  it('switched off, nobody is rung', async () => {
    delete process.env.CALLBACK_AUTO_DIAL;
    await book();
    await dispatcher().sweep();
    expect(rang).toHaveLength(0);
  });
  it('rings only what was promised within 48 hours, or has an update: never the old backlog', async () => {
    await book({ promisedText: NO_TIME_PROMISED });
    await book({ promisedText: 'Within the hour' });
    const promised = await book();
    const news = await book({ promisedText: NO_TIME_PROMISED, updateNote: 'Your pension is approved' });
    await dispatcher().sweep();
    expect(rang.map((r) => r.to).sort()).toEqual([promised.phoneNumber, news.phoneNumber].sort());
    expect(rang.find((r) => r.to === news.phoneNumber)!.said).toMatch(/Here is the update: Your pension is approved/);
  });
  it('a trial rings only the numbers listed', async () => {
    const mine = await book();
    await book();
    process.env.CALLBACK_AUTO_DIAL_ONLY = ` 0${mine.phoneNumber.slice(4)} `;
    await dispatcher().sweep();
    expect(rang.map((r) => r.to)).toEqual([mine.phoneNumber]);
  });
  it('answered with no update: owed another call within 48 hours, not rung again meanwhile', async () => {
    const row = await book();
    await dispatcher().sweep();
    await ended(row.phoneNumber);
    await dispatcher().sweep(new Date(Date.now() + 60_000));
    const after = await get(row.id);
    expect(after).toMatchObject({ status: 'PENDING', attempts: 0, noUpdateCalls: 1, failureReason: null });
    expect(after.dueAt.getTime() - Date.now()).toBeGreaterThan(24 * H);
    expect(after.dueAt.getTime() - Date.now()).toBeLessThanOrEqual(48 * H);
    await dispatcher().sweep(new Date(Date.now() + 20 * 60_000));
    expect(rang).toHaveLength(1);
  });
  it('a time the citizen chose on that call is kept', async () => {
    const row = await book();
    await dispatcher().sweep();
    const chosen = new Date(Date.now() + 5 * H);
    await prisma.callbackRequest.update({ where: { id: row.id }, data: { dueAt: chosen, preferredTime: 'this evening' } });
    await ended(row.phoneNumber);
    await dispatcher().sweep(new Date(Date.now() + 60_000));
    expect((await get(row.id)).dueAt.getTime()).toBe(chosen.getTime());
  });
  it('answered with an update: done', async () => {
    const row = await book({ updateNote: 'Your pension is approved' });
    await dispatcher().sweep();
    await ended(row.phoneNumber);
    await dispatcher().sweep(new Date(Date.now() + 60_000));
    expect((await get(row.id)).status).toBe('COMPLETED');
  });
  it('picked up and nobody heard: staff ring them; never connected: one more try. Neither counts as told', async () => {
    const quiet = await book();
    const refused = await book();
    await dispatcher().sweep();
    await ended(quiet.phoneNumber, { transcript: 'Agent: Good morning.' });
    await ended(refused.phoneNumber, { status: 'FAILED', durationSeconds: 0, transcript: null });
    await dispatcher().sweep(new Date(Date.now() + 60_000));
    expect(await get(quiet.id)).toMatchObject({ status: 'FAILED', attempts: 1, noUpdateCalls: 0 });
    const after = await get(refused.id);
    expect(after).toMatchObject({ status: 'PENDING', attempts: 1, noUpdateCalls: 0 });
    expect(after.dueAt.getTime() - Date.now()).toBeLessThan(2 * H);
  });
  it.each(['The number you are calling is switched off.', 'Please leave a message after the tone.'])('an announcement is not the citizen: %s', async (said) => {
    const row = await book({ updateNote: 'Your pension is approved' });
    await dispatcher().sweep();
    await ended(row.phoneNumber, { transcript: `Agent: Good morning.\nCustomer: ${said}` });
    await dispatcher().sweep(new Date(Date.now() + 60_000));
    expect((await get(row.id)).status).toBe('PENDING');
  });
  it('no word of what happened: not rung again within minutes, they may have answered', async () => {
    const row = await book();
    await dispatcher().sweep();
    await dispatcher().sweep(new Date(Date.now() + 16 * 60_000));
    const after = await get(row.id);
    expect(after.status).toBe('PENDING');
    expect(after.dueAt.getTime() - Date.now()).toBeGreaterThan(12 * H);
  });
  it('an earlier call to the same number is not mistaken for this one', async () => {
    const row = await book();
    await ended(row.phoneNumber, { startedAt: new Date(Date.now() - 2 * H), endedAt: new Date(Date.now() - 2 * H) });
    await dispatcher().sweep();
    await dispatcher().sweep(new Date(Date.now() + 60_000));
    expect((await get(row.id)).status).toBe('IN_PROGRESS');
  });
  it('a caller the busy line turned away is done once they have been answered', async () => {
    const row = await book({ reason: QUEUE_CALLBACK_REASON });
    await dispatcher().sweep();
    await ended(row.phoneNumber);
    await dispatcher().sweep(new Date(Date.now() + 60_000));
    expect((await get(row.id)).status).toBe('COMPLETED');
  });
  it('a doubtful name is not spoken', async () => {
    await prisma.contact.update({ where: { id: contact }, data: { metadata: { nameNeedsCheck: true } } });
    await book();
    await dispatcher().sweep();
    expect(rang[0].said).not.toMatch(/Joy/);
    await prisma.contact.update({ where: { id: contact }, data: { metadata: {} } });
  });
});

it('System Health can say whether citizens are rung automatically: off, a trial to named numbers, or everyone promised', () => {
  const saved = { a: process.env.CALLBACK_AUTO_DIAL, o: process.env.CALLBACK_AUTO_DIAL_ONLY };
  const mode = (auto?: string, only?: string) => {
    if (auto === undefined) delete process.env.CALLBACK_AUTO_DIAL;
    else process.env.CALLBACK_AUTO_DIAL = auto;
    process.env.CALLBACK_AUTO_DIAL_ONLY = only ?? '';
    return autoDialMode();
  };
  try {
    expect(mode()).toBe('off');
    expect(mode('true')).toBe('off'); // only 1 turns it on
    expect(mode('1', '08030000001')).toBe('trial');
    expect(mode('1')).toBe('on');
  } finally {
    for (const [k, v] of [['CALLBACK_AUTO_DIAL', saved.a], ['CALLBACK_AUTO_DIAL_ONLY', saved.o]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
