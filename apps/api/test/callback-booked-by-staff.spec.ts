/**
 * "New callback" on the Callbacks page: an officer books a call at a set time (owner, 23 Dec 2026).
 *
 * Pinned: the time is the one they chose, or it is refused with the reason, never quietly moved; one person never holds
 * two open bookings; and the answer says whether the assistant will ring or a member of staff must.
 */
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { prisma } from '@ace/database';
import { createTestApp } from './support/create-test-app';
import { createTenant, dropTenant, TestTenant } from './support/tenant';
import { CallbackDispatcherService } from '../src/telephony/callback-dispatcher.service';

const UPDATE = 'Your road complaint has been sent to the Ministry of Works.';
/** 12:00 in Plateau State, `days` from today. */
const noon = (days: number) => {
  const d = new Date(Date.now() + 3_600_000 + days * 86_400_000);
  return new Date(`${d.toISOString().slice(0, 10)}T12:00:00+01:00`);
};

describe('a callback booked by staff', () => {
  let app: INestApplication;
  let t: TestTenant;
  let other: TestTenant;
  let n = 0;
  jest.setTimeout(60_000);
  const env = { dial: process.env.CALLBACK_AUTO_DIAL, only: process.env.CALLBACK_AUTO_DIAL_ONLY };

  const person = (org = t.orgId, phoneNumber = `+2348${String(Date.now()).slice(-7)}${String(n++).padStart(2, '0')}`) =>
    prisma.contact.create({ data: { organizationId: org, fullName: 'Test Citizen', phoneNumber } });
  const book = (body: Record<string, unknown>, token = t.token) =>
    request(app.getHttpServer()).post('/api/callbacks').set('Authorization', `Bearer ${token}`).send(body);

  beforeAll(async () => {
    app = await createTestApp();
    t = await createTenant(app, 'cb-staff', { role: 'AGENT', industry: 'GOVERNMENT' });
    other = await createTenant(app, 'cb-staff-other', { role: 'AGENT', industry: 'GOVERNMENT' });
    await prisma.organization.update({
      where: { id: t.orgId },
      data: { outboundOpeningHour: 8, outboundClosingHour: 20, outboundDays: [0, 1, 2, 3, 4, 5, 6] },
    });
  });
  beforeEach(() => {
    delete process.env.CALLBACK_AUTO_DIAL;
    delete process.env.CALLBACK_AUTO_DIAL_ONLY;
  });
  afterAll(async () => {
    env.dial === undefined ? delete process.env.CALLBACK_AUTO_DIAL : (process.env.CALLBACK_AUTO_DIAL = env.dial);
    env.only === undefined ? delete process.env.CALLBACK_AUTO_DIAL_ONLY : (process.env.CALLBACK_AUTO_DIAL_ONLY = env.only);
    await dropTenant(t?.orgId);
    await dropTenant(other?.orgId);
    await app?.close();
  });

  it('is due at exactly the time chosen, and carries what the assistant must say', async () => {
    const c = await person();
    const at = noon(1);
    const res = await book({ contactId: c.id, reason: 'Road complaint', dueAt: at.toISOString(), update: UPDATE }).expect(201);
    expect(res.body).toMatchObject({ dueAt: at.toISOString(), updateNote: UPDATE, status: 'PENDING', existing: false });
    expect(res.body.reference).toMatch(/^\d{5}/);
    expect(res.body.promisedText).toMatch(/12:00/);
  });

  it('refuses a time that has passed, is not a time, or is outside contact hours, and books nothing', async () => {
    const c = await person();
    const night = new Date(noon(1).getTime() + 11 * 3_600_000);
    for (const [dueAt, why] of [
      [new Date(Date.now() - 3_600_000).toISOString(), /passed/i],
      ['tomorrow', /date and time/i],
      [night.toISOString(), /contact hours/i],
    ] as const) {
      const res = await book({ contactId: c.id, reason: 'Road complaint', dueAt }).expect(400);
      expect(res.body.message).toMatch(why);
    }
    expect(await prisma.callbackRequest.count({ where: { contactId: c.id } })).toBe(0);
  });

  it('refuses a message too short to tell anybody anything, and a number that cannot be rung', async () => {
    const c = await person();
    await book({ contactId: c.id, reason: 'Road complaint', dueAt: noon(1).toISOString(), update: 'ok' }).expect(400);
    const withheld = await person(t.orgId, `withheld-${Date.now()}`);
    const res = await book({ contactId: withheld.id, reason: 'Road complaint', dueAt: noon(1).toISOString() }).expect(400);
    expect(res.body.message).toMatch(/phone number/i);
  });

  it('changes the booking a person already has rather than ringing them twice', async () => {
    const c = await person();
    const first = await book({ contactId: c.id, reason: 'Road complaint', dueAt: noon(1).toISOString() }).expect(201);
    const second = await book({ contactId: c.id, reason: 'Water supply', dueAt: noon(2).toISOString(), update: UPDATE }).expect(201);
    expect(second.body).toMatchObject({ id: first.body.id, existing: true, dueAt: noon(2).toISOString(), updateNote: UPDATE });
    expect(second.body.reason).toMatch(/Road complaint[\s\S]*Water supply/);
    expect(await prisma.callbackRequest.count({ where: { contactId: c.id } })).toBe(1);
  });

  it('two officers pressing at once still make one booking', async () => {
    const c = await person();
    await Promise.all([1, 2, 3, 4].map((d) => book({ contactId: c.id, reason: `Matter ${d}`, dueAt: noon(d).toISOString() })));
    expect(await prisma.callbackRequest.count({ where: { contactId: c.id } })).toBe(1);
  });

  it('does not touch a call that is being dialled', async () => {
    const c = await person();
    const { body } = await book({ contactId: c.id, reason: 'Road complaint', dueAt: noon(1).toISOString() }).expect(201);
    await prisma.callbackRequest.update({ where: { id: body.id }, data: { status: 'IN_PROGRESS' } });
    await book({ contactId: c.id, reason: 'Road complaint', dueAt: noon(2).toISOString() }).expect(409);
  });

  it('says who will ring: staff while automatic calls are off, on trial for others, or with nothing to say', async () => {
    const send = async (over: Record<string, unknown> = {}) =>
      (await book({ contactId: (await person()).id, reason: 'Road complaint', dueAt: noon(1).toISOString(), ...over }).expect(201)).body;
    expect(await send({ update: UPDATE })).toMatchObject({ ringsItself: false, automaticCalls: 'off' });
    process.env.CALLBACK_AUTO_DIAL = '1';
    expect(await send({ update: UPDATE })).toMatchObject({ ringsItself: true, automaticCalls: 'on' });
    expect(await send()).toMatchObject({ ringsItself: false });
    process.env.CALLBACK_AUTO_DIAL_ONLY = '+2347000000001';
    expect(await send({ update: UPDATE })).toMatchObject({ ringsItself: false, automaticCalls: 'trial' });
    expect(await send({ update: UPDATE, phoneNumber: '07000000001' })).toMatchObject({ ringsItself: true });
  });

  it('the assistant rings it when the time comes, not before, and leaves one with nothing to say to staff', async () => {
    process.env.CALLBACK_AUTO_DIAL = '1';
    const at = noon(1);
    const told = (await book({ contactId: (await person()).id, reason: 'Road complaint', dueAt: at.toISOString(), update: UPDATE }).expect(201)).body;
    const untold = (await book({ contactId: (await person()).id, reason: 'Road complaint', dueAt: at.toISOString() }).expect(201)).body;
    process.env.CALLBACK_AUTO_DIAL_ONLY = [told.phoneNumber, untold.phoneNumber].join(',');
    const dispatcher = app.get(CallbackDispatcherService);
    const rung: string[] = [];
    const spy = jest.spyOn(dispatcher, 'placeOne').mockImplementation(async (id: string) => (rung.push(id), 'placed') as any);
    try {
      await dispatcher.sweep(new Date(at.getTime() - 60_000));
      expect(rung).toEqual([]);
      await dispatcher.sweep(new Date(at.getTime() + 60_000));
      expect(rung).toEqual([told.id]);
    } finally {
      spy.mockRestore();
    }
  });

  it("cannot book another agency's citizen", async () => {
    const c = await person(other.orgId);
    await book({ contactId: c.id, reason: 'Road complaint', dueAt: noon(1).toISOString() }).expect(400);
  });
});
