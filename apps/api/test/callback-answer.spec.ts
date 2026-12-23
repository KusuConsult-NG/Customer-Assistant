/**
 * Owner, 23 Dec 2026: what was missing when the caller rang, and has been added to the records since, is given to them on
 * the call back, without staff having to copy it on to the booking. Still missing at the promised time: an apology, and
 * a request for another 48 hours.
 */
import { randomBytes } from 'crypto';
import { prisma, WITHIN_48_HOURS } from '@ace/database';
import { CallbackDispatcherService } from '../src/telephony/callback-dispatcher.service';
import { callbackOpening, QUEUE_CALLBACK_REASON } from '../src/telephony/callback-opening';
import { findCallbackAnswer, type CallbackAnswer } from '../src/telephony/callback-answer';

jest.setTimeout(60_000);
const RECORD = 'The records state 55 new secondary schools: 35 junior and 20 senior. 1,500 basic-school teachers were recruited.';

describe('looking the question up before ringing', () => {
  const REASON = 'Caller accepted a callback for the exact number of new secondary schools built and the 2026 PAYE collections.';
  const run = (replies: string[], records: Record<string, string> = { default: RECORD }) => {
    const searched: string[] = [];
    const prompts: string[] = [];
    return findCallbackAnswer({
      reason: REASON,
      search: async (q) => (searched.push(q), records[q] ?? records.default ?? null),
      ask: async (p) => (prompts.push(p), replies.shift() ?? ''),
    }).then((answer) => ({ answer, searched, prompts }));
  };
  const QUESTIONS = JSON.stringify({ about: 'new secondary schools and PAYE collections', staff: null, questions: ['How many new secondary schools were built?', 'How much PAYE was collected in 2026?'] });

  it('searches each thing they asked, and gives what the records now hold and what they still do not', async () => {
    const { answer, searched, prompts } = await run([QUESTIONS, JSON.stringify({ update: '55 new secondary schools were built: 35 junior and 20 senior.', missing: 'the 2026 PAYE collections' })]);
    expect(searched).toHaveLength(2);
    expect(prompts[1]).toContain(RECORD);
    expect(answer).toEqual({ about: 'new secondary schools and PAYE collections', update: '55 new secondary schools were built: 35 junior and 20 senior.', missing: 'the 2026 PAYE collections' });
  });
  it('a number that is not in the records is never given to a citizen', async () => {
    const { answer } = await run([QUESTIONS, JSON.stringify({ update: '75 new secondary schools were built.', missing: null })]);
    expect(answer?.update).toBeNull();
  });
  it('a number written without its comma is the same number', async () => {
    const { answer } = await run([QUESTIONS, JSON.stringify({ update: '1500 teachers were recruited.', missing: null })]);
    expect(answer?.update).toMatch(/1500/);
  });
  it('what they were told on an earlier call is shown to the model as already told', async () => {
    const prompts: string[] = [];
    const replies = [QUESTIONS, JSON.stringify({ update: null, missing: null })];
    await findCallbackAnswer({ reason: 'the 2026 PAYE collections\nAlready told them: 55 were built.', search: async () => RECORD, ask: async (p) => (prompts.push(p), replies.shift()!) });
    expect(prompts[0]).not.toContain('55 were built');
    expect(prompts[1]).toMatch(/already been told[\s\S]*55 were built/);
  });
  it('their own case is for staff: nothing is searched', async () => {
    const { answer, searched } = await run([JSON.stringify({ about: 'your complaint', questions: [], staff: 'an answer on your complaint' })]);
    expect(searched).toEqual([]);
    expect(answer?.update).toBeNull();
  });
  it('part of it is for staff: the rest is still looked up, and the staff part stays owed (23 Dec 2026)', async () => {
    const plan = JSON.stringify({ about: 'projects in Bokkos and help from PLASMEDA', questions: ['Which projects are in Bokkos?'], staff: 'an answer on your request for help from PLASMEDA' });
    const { answer, searched, prompts } = await run([plan, JSON.stringify({ update: '55 were built.', missing: null })]);
    expect(prompts[0]).toMatch(/even when another part of the request is for staff/);
    expect(searched).toEqual(['Which projects are in Bokkos?']);
    expect(answer).toEqual({ about: 'projects in Bokkos and help from PLASMEDA', update: '55 were built.', missing: 'an answer on your request for help from PLASMEDA' });
  });
  it('a missing figure and a staff part are both still owed', async () => {
    const plan = JSON.stringify({ about: 'schools', questions: ['How many schools?'], staff: 'an answer on your application' });
    const { answer } = await run([plan, JSON.stringify({ update: '55 were built.', missing: 'the 2026 PAYE collections.' })]);
    expect(answer?.missing).toBe('the 2026 PAYE collections or an answer on your application');
  });
  it('an answer that runs too long is given up to its last whole sentence, not thrown away (23 Dec 2026)', async () => {
    const { answer, prompts } = await run([QUESTIONS, JSON.stringify({ update: '55 new secondary schools were built. '.repeat(40), missing: null })]);
    expect(prompts[1]).toMatch(/at most 700 characters/);
    expect(answer?.update?.length).toBeGreaterThan(800);
    expect(answer?.update?.length).toBeLessThanOrEqual(900);
    expect(answer?.update).toMatch(/were built\.$/);
    expect((await run([QUESTIONS, JSON.stringify({ update: 'schools and '.repeat(100), missing: null })])).answer?.update).toBeNull();
  });
  it('a long record reaches the model whole: the second local government comes after the first', async () => {
    const { prompts } = await run([QUESTIONS, JSON.stringify({ update: null, missing: null })], { default: `${'Jos North project. '.repeat(500)}LAST OF JOS SOUTH` });
    expect(prompts[1]).toContain('LAST OF JOS SOUTH');
  });
  it('nothing found, or a reply that cannot be read, gives no update', async () => {
    expect((await run([QUESTIONS, JSON.stringify({ update: null, missing: 'all of it' })])).answer?.update).toBeNull();
    expect((await run([QUESTIONS, 'I think there are many schools'])).answer?.update).toBeNull();
    expect((await run(['no'])).answer).toBeNull();
  });
});

describe('what they hear', () => {
  const base = { greeting: 'Good morning', citizenName: null, agencyName: 'Contact Centre', reference: '12345', reason: 'Caller accepted a callback for schools' };
  it('nothing yet: an apology and a request for another 48 hours', () => {
    expect(callbackOpening(base)).toMatch(/I am sorry, the information you asked for is not available yet\. Please allow us another 48 hours, and we will call you again\./);
  });
  it('the note of what they were told already is not read out', () => {
    expect(callbackOpening({ ...base, reason: 'the 2026 PAYE collections\nAlready told them: 55 were built.' })).toMatch(/concerning the 2026 PAYE collections\. I am sorry/);
  });
  it('part of it: what we have, then the apology for the rest', () => {
    const said = callbackOpening({ ...base, about: 'new secondary schools', update: '55 were built', missing: 'the 2026 PAYE collections' });
    expect(said).toMatch(/concerning new secondary schools\./);
    expect(said).not.toMatch(/Caller accepted/);
    expect(said).toMatch(/Here is the update: 55 were built\. I am sorry, we do not have the 2026 PAYE collections yet\. Please allow us another 48 hours, and we will call you again\./);
  });
});

describe('the call back', () => {
  let org = '';
  let contact = '';
  let seq = 0;
  const run = randomBytes(2).readUInt16BE(0) % 10000;
  const phone = () => `+23482${String(run).padStart(4, '0')}${String(++seq).padStart(4, '0')}`;
  const env = { ...process.env };
  const rang: Array<{ to: string; said: string }> = [];
  let looked: string[] = [];
  const dispatcher = (found: CallbackAnswer | null | Error) => {
    const d = new CallbackDispatcherService(
      { initiateOutboundCall: async (_o: string, to: string, _p: any, _c: any, ctx: any) => (rang.push({ to, said: ctx.firstMessage }), { callId: `sip-${to}` }) } as any,
      { emitAsync: () => undefined } as any,
    );
    d.lookUp = async (_org, reason) => {
      looked.push(reason);
      if (found instanceof Error) throw found;
      return found;
    };
    return d;
  };
  const book = (over: Record<string, any> = {}) =>
    prisma.callbackRequest.create({ data: { organizationId: org, contactId: contact, phoneNumber: phone(), reason: 'schools and PAYE', promisedText: WITHIN_48_HOURS, dueAt: new Date(Date.now() - 60_000), ...over } });
  const get = (id: string) => prisma.callbackRequest.findUniqueOrThrow({ where: { id } });
  const answered = (to: string) =>
    prisma.callLog.create({ data: { organizationId: org, callSid: `conv-${randomBytes(6).toString('hex')}`, fromNumber: '+2348000000456', toNumber: to, direction: 'OUTBOUND', status: 'COMPLETED', durationSeconds: 40, transcript: 'Agent: Good morning.\nCustomer: Okay, thank you.', startedAt: new Date(), endedAt: new Date(Date.now() + 40_000) } });

  beforeAll(async () => {
    org = (await prisma.organization.create({ data: { name: 'CBA', slug: `cba-${run}-${Date.now()}`, outboundOpeningHour: 0, outboundClosingHour: 24, outboundDays: [0, 1, 2, 3, 4, 5, 6] } })).id;
    contact = (await prisma.contact.create({ data: { organizationId: org, phoneNumber: phone(), fullName: 'Test Citizen' } })).id;
  });
  beforeEach(() => {
    process.env.CALLBACK_AUTO_DIAL = '1';
    delete process.env.CALLBACK_AUTO_DIAL_ONLY;
    rang.length = 0;
    looked = [];
  });
  afterEach(() => prisma.callbackRequest.deleteMany({ where: { organizationId: org } }));
  afterAll(async () => {
    process.env = env;
    await prisma.organization.delete({ where: { id: org } });
  });

  it('the records now answer it: they are told, it is closed, and staff see what was said', async () => {
    const row = await book();
    const d = dispatcher({ about: 'new schools', update: '55 were built.', missing: null });
    await d.sweep();
    expect(rang[0].said).toMatch(/Here is the update: 55 were built\./);
    await answered(row.phoneNumber);
    await d.sweep(new Date(Date.now() + 60_000));
    expect(await get(row.id)).toMatchObject({ status: 'COMPLETED', updateNote: '55 were built.' });
  });
  it('part of it: the rest is owed within 48 hours, and only the rest', async () => {
    const row = await book();
    const d = dispatcher({ about: 'new schools', update: '55 were built.', missing: 'the 2026 PAYE collections' });
    await d.sweep();
    await answered(row.phoneNumber);
    await d.sweep(new Date(Date.now() + 60_000));
    const after = await get(row.id);
    expect(after).toMatchObject({ status: 'PENDING', reason: 'the 2026 PAYE collections\nAlready told them: 55 were built.', updateNote: null });
    expect(after.dueAt.getTime()).toBeGreaterThan(Date.now() + 12 * 3_600_000);
  });
  it('what they added on that call is not lost', async () => {
    const row = await book();
    const d = dispatcher({ about: 'new schools', update: '55 were built.', missing: 'the 2026 PAYE collections' });
    await d.sweep();
    await prisma.callbackRequest.update({ where: { id: row.id }, data: { reason: 'schools and PAYE\nAlso roads in Mangu' } });
    await answered(row.phoneNumber);
    await d.sweep(new Date(Date.now() + 60_000));
    expect((await get(row.id)).reason).toMatch(/Also roads in Mangu/);
  });
  it('still nothing: the apology, another 48 hours, and it is looked up again next time', async () => {
    const row = await book();
    const d = dispatcher({ about: 'new schools', update: null, missing: null });
    await d.sweep();
    expect(rang[0].said).toMatch(/not available yet\. Please allow us another 48 hours/);
    await answered(row.phoneNumber);
    await d.sweep(new Date(Date.now() + 60_000));
    expect(await get(row.id)).toMatchObject({ status: 'PENDING', noUpdateCalls: 1 });
    await d.sweep(new Date(Date.now() + 49 * 3_600_000));
    expect(looked).toHaveLength(2);
  });
  it("staff's own update is given as written; a caller the busy line turned away is not looked up", async () => {
    await book({ updateNote: 'Your pension is approved' });
    await book({ reason: QUEUE_CALLBACK_REASON });
    await dispatcher({ about: null, update: 'something else', missing: null }).sweep();
    expect(looked).toEqual([]);
    expect(rang.some((r) => /Your pension is approved/.test(r.said))).toBe(true);
  });
  it('nothing is looked up before the time comes', async () => {
    await book({ dueAt: new Date(Date.now() + 3_600_000) });
    await dispatcher(null).sweep();
    expect(looked).toEqual([]);
  });
  it('a look-up that fails never stops the call', async () => {
    await book();
    await dispatcher(new Error('model busy')).sweep();
    expect(rang[0].said).toMatch(/not available yet/);
  });
});
