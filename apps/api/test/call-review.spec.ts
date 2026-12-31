/**
 * Staff review of every call (owner's rule, 20 Dec 2026).
 *
 * The voice agent saves a name, a place and a number as the phone line heard
 * them and never reads them back; a person corrects them here. These drive the
 * real routes: the original transcript is never overwritten, a corrected name
 * is what the caller is greeted with next time, every change is in the audit
 * log, and a VIEWER can read but not correct.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { randomBytes } from 'crypto';
import { prisma } from '@ace/database';
import { createTestApp } from './support/create-test-app';
import { createTenant, dropTenant, type TestTenant } from './support/tenant';
import { profileOf, welcomeLineFor } from '../src/agent-tools/caller-profile';

describe('Call review: every call checked, and corrected by a person', () => {
  let app: INestApplication;
  let owner: TestTenant;
  let other: TestTenant;
  let viewerToken: string;
  let seq = 0;
  const phone = () => `+2348032${String(Date.now() % 1000).padStart(3, '0')}${String((seq += 1)).padStart(3, '0')}`;
  const api = (token: string) => ({
    get: (p: string) => request(app.getHttpServer()).get(p).set('Authorization', `Bearer ${token}`),
    patch: (p: string, b: object) => request(app.getHttpServer()).patch(p).set('Authorization', `Bearer ${token}`).send(b),
    post: (p: string, b: object = {}) => request(app.getHttpServer()).post(p).set('Authorization', `Bearer ${token}`).send(b),
  });

  /** A call the line took from a caller whose name it heard wrong ("Jos South"). */
  const misheardCall = async () => {
    const number = phone();
    const contact = await prisma.contact.create({
      data: {
        organizationId: owner.orgId,
        phoneNumber: number,
        fullName: 'Jos South',
        city: 'Jos South',
        metadata: { community: 'Bukuru', nameNeedsCheck: true, nameSource: 'agent', phoneConfirmedForFollowUp: true },
      },
    });
    const call = await prisma.callLog.create({
      data: {
        organizationId: owner.orgId,
        contactId: contact.id,
        callSid: `review-${randomBytes(6).toString('hex')}`,
        fromNumber: number,
        toNumber: '+2348000000456',
        status: 'COMPLETED',
        durationSeconds: 95,
        transcript: 'Agent: May I have your full name?\nCaller: My name is Jos South.',
      },
    });
    return { contact, call };
  };

  beforeAll(async () => {
    app = await createTestApp();
    owner = await createTenant(app, 'review');
    other = await createTenant(app, 'review-other');
    const viewer = await prisma.user.create({
      data: { organizationId: owner.orgId, email: `viewer-${randomBytes(3).toString('hex')}@tenant.test`, passwordHash: 'x', fullName: 'Read Only', role: 'VIEWER' as any },
    });
    viewerToken = app.get(JwtService).sign({
      userId: viewer.id,
      organizationId: owner.orgId,
      email: viewer.email,
      fullName: viewer.fullName,
      role: viewer.role,
      tokenVersion: viewer.tokenVersion,
    });
  }, 60_000);

  afterAll(async () => {
    await dropTenant(owner?.orgId);
    await dropTenant(other?.orgId);
    await app?.close();
  }, 60_000);

  it('lists unreviewed calls with the caller as heard, and a name waiting for a check', async () => {
    const { call } = await misheardCall();
    const res = await api(owner.token).get('/api/call-review/calls').expect(200);
    const row = res.body.data.find((r: any) => r.id === call.id);
    expect(row).toMatchObject({ reviewedAt: null, caller: { fullName: 'Jos South', community: 'Bukuru', nameNeedsCheck: true } });
    expect(res.body.unreviewed).toBeGreaterThanOrEqual(1);
    // Another agency never sees it.
    const theirs = await api(other.token).get('/api/call-review/calls?filter=all').expect(200);
    expect(theirs.body.data.map((r: any) => r.id)).not.toContain(call.id);
    await api(other.token).get(`/api/call-review/calls/${call.id}`).expect(404);
  });

  it('lists the calls whose caller gave a name the record does not hold, until it is saved', async () => {
    const say = async (fullName: string, words: string, extra: object = {}) => {
      const number = phone();
      const contact = await prisma.contact.create({ data: { organizationId: owner.orgId, phoneNumber: number, fullName } });
      const log = () =>
        prisma.callLog.create({
          data: { organizationId: owner.orgId, contactId: contact.id, callSid: `missed-${randomBytes(6).toString('hex')}`, fromNumber: number, toNumber: '+2348000000456', status: 'COMPLETED', durationSeconds: 60, transcript: `Agent: May I have your full name and where you are calling from?\nCustomer: ${words}\nAgent: Thank you.`, ...extra },
        });
      return { call: await log(), log };
    };
    const missed = await say('Caller (···1234)', 'This is Joy Sunday speaking.');
    const again = await missed.log();
    const oneWord = await say('Caller 5678', 'Joy.');
    const declined = await say('Caller (···1111)', 'I would rather not say.');
    const named = await say('Ada Musa', 'This is Joy Sunday speaking.');
    const old = await say('Caller (···2222)', 'This is Joy Sunday speaking.', { startedAt: new Date(Date.now() - 200 * 86_400_000) });
    const list = async () => (await api(owner.token).get('/api/call-review/calls?filter=missed-names&limit=100').expect(200)).body;
    const body = await list();
    const ids = body.data.map((r: any) => r.id);
    // One line for a caller, their latest call.
    expect(ids).toContain(again.id);
    expect(ids).not.toContain(missed.call.id);
    expect(body.data.find((r: any) => r.id === again.id).saidName).toBe('Joy Sunday');
    expect(body.data.find((r: any) => r.id === oneWord.call.id).saidName).toBe('Joy');
    for (const x of [declined, named, old]) expect(ids).not.toContain(x.call.id);
    expect(body.missedNames).toBe(body.total);
    // The transcript itself is not sent with the list, nor to another agency.
    expect(body.data[0]).not.toHaveProperty('transcript');
    expect((await api(other.token).get('/api/call-review/calls?filter=missed-names').expect(200)).body.data).toEqual([]);
    // Nothing is saved until a person does.
    expect((await api(owner.token).get(`/api/call-review/calls/${again.id}`).expect(200)).body).toMatchObject({ saidName: 'Joy Sunday', caller: { fullName: 'Caller (···1234)' } });
    await api(owner.token).patch(`/api/call-review/calls/${again.id}/caller`, { fullName: 'Joy Sunday' }).expect(200);
    // Not a name after all: marked reviewed, it leaves the list.
    await api(owner.token).post(`/api/call-review/calls/${oneWord.call.id}/reviewed`).expect(201);
    const after = (await list()).data.map((r: any) => r.id);
    for (const id of [again.id, missed.call.id, oneWord.call.id]) expect(after).not.toContain(id);
  });

  it('a corrected transcript is kept beside the original, which is never changed', async () => {
    const { call } = await misheardCall();
    const fixed = 'Agent: May I have your full name?\nCaller: My name is Yusuf Domshak.';
    const res = await api(owner.token).patch(`/api/call-review/calls/${call.id}/transcript`, { transcript: fixed }).expect(200);
    expect(res.body.transcript).toBe(call.transcript);
    expect(res.body.transcriptCorrected).toBe(fixed);
    expect(res.body.transcriptCorrectedBy).toBe('review Tester');
    const row = await prisma.callLog.findUniqueOrThrow({ where: { id: call.id } });
    expect(row.transcript).toBe(call.transcript);
    expect(row.transcriptCorrected).toBe(fixed);
    const audit = await prisma.auditLog.findFirst({ where: { targetId: call.id, action: 'call_review.transcript_corrected' } });
    expect(audit).toMatchObject({ actor: owner.userId, organizationId: owner.orgId });
  });

  it('a corrected name is what the caller is greeted with next time; the change is audited', async () => {
    const { call, contact } = await misheardCall();
    // Before the check, the welcome back leaves the doubtful name out.
    expect(welcomeLineFor(profileOf(contact as any))).toBe('Welcome back. Are you still calling from Bukuru?');
    const res = await api(owner.token)
      .patch(`/api/call-review/calls/${call.id}/caller`, { fullName: 'Yusuf Domshak', community: 'Bokkos Town', lga: 'Bokkos', callbackNumber: '0803 555 1234' })
      .expect(200);
    expect(res.body.caller).toMatchObject({ fullName: 'Yusuf Domshak', community: 'Bokkos Town', lga: 'Bokkos', callbackNumber: '+2348035551234', nameNeedsCheck: false, nameSource: 'staff' });
    const saved = await prisma.contact.findUniqueOrThrow({ where: { id: contact.id } });
    expect(welcomeLineFor(profileOf(saved as any))).toBe('Welcome back, Yusuf Domshak. Are you still calling from Bokkos Town?');
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { targetId: contact.id, action: 'call_review.caller_corrected' } });
    expect(audit.previousValue).toMatchObject({ callLogId: call.id, fullName: 'Jos South', nameNeedsCheck: true });
    expect(audit.newValue).toMatchObject({ fullName: 'Yusuf Domshak', nameNeedsCheck: false });
    expect(res.body.history.map((h: any) => h.action)).toContain('call_review.caller_corrected');
    // Clearing the call-back number goes back to the number they call from.
    const cleared = await api(owner.token).patch(`/api/call-review/calls/${call.id}/caller`, { callbackNumber: '' }).expect(200);
    expect(cleared.body.caller.callbackNumber).toBeNull();
    await api(owner.token).patch(`/api/call-review/calls/${call.id}/caller`, { fullName: '  ' }).expect(400);
    await api(owner.token).patch(`/api/call-review/calls/${call.id}/caller`, { callbackNumber: 'abc' }).expect(400);
  });

  it('staff set how the caller is addressed (Sir or Ma), and can clear it; both are audited', async () => {
    const { call, contact } = await misheardCall();
    await prisma.contact.update({ where: { id: contact.id }, data: { metadata: { community: 'Bukuru', gender: 'male', genderSource: 'voice' } } });
    const url = `/api/call-review/calls/${call.id}`;
    expect((await api(owner.token).get(url).expect(200)).body.caller).toMatchObject({ gender: 'male', genderSource: 'voice' });
    const set = await api(owner.token).patch(`${url}/caller`, { gender: 'female' }).expect(200);
    expect(set.body.caller).toMatchObject({ gender: 'female', genderSource: 'staff', community: 'Bukuru' });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { targetId: contact.id, action: 'call_review.caller_corrected' } });
    expect(audit.previousValue).toMatchObject({ gender: 'male', genderSource: 'voice' });
    expect(audit.newValue).toMatchObject({ gender: 'female', genderSource: 'staff' });
    const cleared = await api(owner.token).patch(`${url}/caller`, { gender: '' }).expect(200);
    expect(cleared.body.caller).toMatchObject({ gender: null, genderSource: null });
    await api(owner.token).patch(`${url}/caller`, { gender: 'someone' }).expect(400);
  });

  it('marking reviewed takes the call off the list, and can be undone', async () => {
    const { call } = await misheardCall();
    const done = await api(owner.token).post(`/api/call-review/calls/${call.id}/reviewed`).expect(201);
    expect(done.body.reviewedAt).toBeTruthy();
    expect(done.body.reviewedBy).toBe('review Tester');
    const open = await api(owner.token).get('/api/call-review/calls?limit=100').expect(200);
    expect(open.body.data.map((r: any) => r.id)).not.toContain(call.id);
    const reviewed = await api(owner.token).get('/api/call-review/calls?filter=reviewed&limit=100').expect(200);
    expect(reviewed.body.data.map((r: any) => r.id)).toContain(call.id);
    const undone = await api(owner.token).post(`/api/call-review/calls/${call.id}/reviewed`, { reviewed: false }).expect(201);
    expect(undone.body.reviewedAt).toBeNull();
    expect(await prisma.auditLog.count({ where: { targetId: call.id, action: { in: ['call_review.reviewed', 'call_review.reopened'] } } })).toBe(2);
  });

  it('a VIEWER can read a call but not correct it', async () => {
    const { call } = await misheardCall();
    await api(viewerToken).get(`/api/call-review/calls/${call.id}`).expect(200);
    await api(viewerToken).patch(`/api/call-review/calls/${call.id}/transcript`, { transcript: 'x' }).expect(403);
    await api(viewerToken).patch(`/api/call-review/calls/${call.id}/caller`, { fullName: 'X Y' }).expect(403);
    await api(viewerToken).post(`/api/call-review/calls/${call.id}/reviewed`).expect(403);
  });
});
