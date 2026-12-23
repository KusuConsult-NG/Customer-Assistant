/**
 * Defects found by the full code audit of 23 Dec 2026: who can read, change or
 * recover what. Each one was live behaviour before its fix.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import * as bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'crypto';
import { prisma } from '@ace/database';
import { createTestApp } from './support/create-test-app';
import { createTenant, dropTenant, TestTenant } from './support/tenant';
import { redactCall } from '../src/common/case-visibility';
import { AuthService } from '../src/auth/auth.service';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const id = () => randomBytes(4).toString('hex');
const phone = () => `+23480${String(randomBytes(4).readUInt32BE(0)).padStart(10, '3').slice(0, 8)}`;

describe('Audit: access and privacy', () => {
  let app: INestApplication;
  let t: TestTenant;
  let other: TestTenant;
  jest.setTimeout(90000);

  const member = async (role: string, extra: Record<string, unknown> = {}) => {
    const user = await prisma.user.create({
      data: { organizationId: t.orgId, email: `m-${id()}@tenant.test`, passwordHash: 'SECRET-HASH', fullName: `M ${role}`, role: role as any, ...extra },
    });
    const token = app.get(JwtService).sign({ userId: user.id, organizationId: t.orgId, email: user.email, fullName: user.fullName, role, tokenVersion: user.tokenVersion });
    return { user, token };
  };
  const call = (token: string, m: 'get' | 'post' | 'patch' | 'delete', path: string) =>
    (request(app.getHttpServer()) as any)[m](path).set('Authorization', `Bearer ${token}`);
  const contact = (extra: Record<string, unknown> = {}) =>
    prisma.contact.create({ data: { organizationId: t.orgId, fullName: 'Test Citizen', phoneNumber: phone(), ...extra } as any });
  const ticket = (contactId: string, extra: Record<string, unknown> = {}) =>
    prisma.ticket.create({ data: { organizationId: t.orgId, contactId, ticketNumber: `T-${id()}`, subject: 'S', description: 'D', ...extra } as any });

  beforeAll(async () => {
    process.env.JWT_SECRET ??= 'test_jwt_secret_that_is_at_least_32_chars_long';
    process.env.JWT_REFRESH_SECRET ??= 'test_jwt_refresh_secret_at_least_32_chars';
    app = await createTestApp();
    t = await createTenant(app, 'audit-a', { role: 'OWNER' });
    other = await createTenant(app, 'audit-b', { role: 'OWNER' });
  });
  afterAll(async () => {
    await dropTenant(t?.orgId);
    await dropTenant(other?.orgId);
    await app?.close();
  });

  it('a withheld call does not carry its corrected transcript', () => {
    const r = redactCall({ direction: 'INBOUND', fromNumber: '1', toNumber: '2', transcript: 'a', transcriptCorrected: 'the whole report' } as any);
    expect(JSON.stringify(r)).not.toContain('the whole report');
  });

  it('no list of cases or members carries an officer’s password hash', async () => {
    const { user } = await member('AGENT');
    const c = await contact();
    await ticket(c.id, { assignedUserId: user.id });
    await ticket(c.id, { assignedUserId: user.id, ticketNumber: `REF-BK-${id()}` });
    const viewer = await member('VIEWER');
    const list = await call(viewer.token, 'get', '/api/crm/tickets').expect(200);
    expect(list.body.data[0].assignedUser).toEqual({ id: user.id, fullName: user.fullName });
    for (const [m, p, b] of [
      ['get', '/api/scheduling/refund-requests', undefined],
      ['post', '/api/organizations/members', { email: `new-${id()}@tenant.test`, fullName: 'New', role: 'AGENT' }],
      ['delete', `/api/organizations/members/${user.id}`, undefined],
    ] as const) {
      const r = await call(t.token, m, p).send(b);
      expect(r.status).toBeLessThan(300);
      expect(r.text).not.toMatch(/passwordHash|mfaSecret|passwordResetToken|SECRET-HASH/);
    }
  });

  describe('getting back into an account', () => {
    const reset = async (email: string) => {
      const auth = app.get(AuthService) as any;
      let raw = '';
      const spy = jest.spyOn(auth, 'sendEmail').mockImplementation(async (...a: any[]) => {
        raw = /token=([0-9a-f]+)/.exec(String(a[2]))?.[1] ?? '';
        return true;
      });
      await request(app.getHttpServer()).post('/api/auth/forgot-password').send({ email });
      spy.mockRestore();
      return raw;
    };
    const setup = (token: string) => request(app.getHttpServer()).post('/api/auth/setup-account').send({ token, password: 'Brand-New-1!' });

    it('a reset link is not an invitation', async () => {
      const { user } = await member('ADMIN', { mfaEnabledAt: new Date() });
      const raw = await reset(user.email);
      expect(raw).toHaveLength(64);
      expect((await setup(raw)).status).toBe(400);
      await request(app.getHttpServer()).post('/api/auth/reset-password').send({ token: raw, newPassword: 'Brand-New-1!' }).expect(201);
    });

    it('a deactivated officer gets no reset link, and cannot use an old invitation', async () => {
      const { user } = await member('AGENT', { isActive: false });
      expect(await reset(user.email)).toBe('');
      const raw = randomBytes(32).toString('hex');
      await prisma.user.update({ where: { id: user.id }, data: { passwordResetToken: sha(raw), passwordResetExpiresAt: new Date(Date.now() + 60_000) } });
      expect((await setup(raw)).status).toBe(400);
      expect((await prisma.user.findUnique({ where: { id: user.id } }))!.isActive).toBe(false);
    });

    it('an invited administrator still has to set up the second step when the agency requires it', async () => {
      const raw = randomBytes(32).toString('hex');
      const { user } = await member('ADMIN', { passwordResetToken: sha(raw), passwordResetExpiresAt: new Date(Date.now() + 60_000) });
      await prisma.organization.update({ where: { id: t.orgId }, data: { requireAdminMfa: true } });
      const r = await setup(raw);
      await prisma.organization.update({ where: { id: t.orgId }, data: { requireAdminMfa: false } });
      expect(r.status).toBe(201);
      expect(r.body.accessToken).toBeUndefined();
      expect((await prisma.user.findUnique({ where: { id: user.id } }))!.passwordResetToken).toBeNull();
    });

    it('knowing the password does not clear the count of wrong codes', async () => {
      const { user } = await member('AGENT', { passwordHash: await bcrypt.hash('Right-Pass-1!', 4), mfaEnabledAt: new Date(), failedLoginAttempts: 4 });
      const r = await request(app.getHttpServer()).post('/api/auth/login').send({ email: user.email, password: 'Right-Pass-1!' });
      expect(r.body.mfaRequired).toBe(true);
      expect((await prisma.user.findUnique({ where: { id: user.id } }))!.failedLoginAttempts).toBe(4);
    });

    it('a wrong current password is a mistake, not an expired session', async () => {
      const { token } = await member('AGENT', { passwordHash: await bcrypt.hash('Right-Pass-1!', 4) });
      await call(token, 'post', '/api/auth/change-password').send({ currentPassword: 'Wrong-Pass-1!', newPassword: 'Brand-New-1!' }).expect(400);
    });
  });

  it('only an owner can change, switch off or remove an owner, or make one; the last owner stays', async () => {
    const admin = await member('ADMIN');
    const agent = await member('AGENT');
    await call(admin.token, 'patch', `/api/organizations/members/${t.userId}/role`).send({ role: 'VIEWER' }).expect(403);
    await call(admin.token, 'patch', `/api/organizations/members/${t.userId}/status`).send({ isActive: false }).expect(403);
    await call(admin.token, 'delete', `/api/organizations/members/${t.userId}`).expect(403);
    await call(admin.token, 'patch', `/api/organizations/members/${admin.user.id}/role`).send({ role: 'OWNER' }).expect(403);
    await call(admin.token, 'post', '/api/organizations/members').send({ email: `o-${id()}@tenant.test`, fullName: 'O', role: 'OWNER' }).expect(403);
    await call(admin.token, 'patch', `/api/organizations/members/${agent.user.id}/role`).send({ role: 'VIEWER' }).expect(200);
    await call(t.token, 'patch', `/api/organizations/members/${t.userId}/role`).send({ role: 'AGENT' }).expect(400);
  });

  it('an agency cannot claim a number another agency already holds, however it is written', async () => {
    const local = `080${String(randomBytes(4).readUInt32BE(0)).padStart(10, '3').slice(0, 8)}`;
    await prisma.telephonyConfig.create({ data: { organizationId: t.orgId, provider: 'TWILIO', phoneNumber: `+234${local.slice(1)}` } });
    await call(other.token, 'post', '/api/organizations/telephony-config').send({ provider: 'TWILIO', phoneNumber: local }).expect(409);
    // Its own agency can still save it.
    await call(t.token, 'post', '/api/organizations/telephony-config').send({ provider: 'TWILIO', phoneNumber: local }).expect(201);
  });

  describe('changing a case from the CRM', () => {
    it('is refused to a viewer, a liaison, and an officer who may not see the case', async () => {
      const c = await contact();
      const sensitive = await ticket(c.id, { isSensitive: true });
      const viewer = await member('VIEWER');
      const liaison = await member('AGENT', { mdaName: 'Ministry of Works' });
      const agent = await member('AGENT');
      const go = (token: string) => call(token, 'patch', `/api/crm/tickets/${sensitive.id}/status`).send({ status: 'IN_PROGRESS' });
      expect((await go(viewer.token)).status).toBe(403);
      expect((await go(liaison.token)).status).toBe(403);
      expect((await go(agent.token)).status).toBe(404);
    });

    it('never answers with the reporter, keeps the stage in step, and will not close without an outcome', async () => {
      const c = await contact();
      const k = await ticket(c.id, { isAnonymous: true });
      const agent = await member('AGENT');
      const go = (status: string) => call(agent.token, 'patch', `/api/crm/tickets/${k.id}/status`).send({ status });
      const r = await go('IN_PROGRESS').expect(200);
      expect(r.text).not.toContain(c.phoneNumber);
      expect(r.text).not.toContain(c.id);
      expect((await prisma.ticket.findUnique({ where: { id: k.id } }))!.caseStage).toBe('ACTION_IN_PROGRESS');
      expect((await go('RESOLVED')).status).toBe(409);
      expect((await go('CLOSED')).status).toBe(409);
    });
  });

  it('View Only members cannot write, and a liaison is not handed the citizens list', async () => {
    const viewer = await member('VIEWER');
    const liaison = await member('AGENT', { mdaName: 'Ministry of Works' });
    const c = await contact();
    for (const [m, p] of [
      ['post', '/api/crm/contacts'], ['patch', `/api/crm/contacts/${c.id}`], ['post', '/api/crm/tickets'],
      ['post', '/api/crm/leads'], ['patch', '/api/crm/leads/x/status'], ['post', '/api/crm/deals'], ['patch', '/api/crm/deals/x/stage'],
      ['post', '/api/onboarding/selfie-requests'], ['post', '/api/onboarding/selfie-requests/x/cancel'],
      ['post', '/api/agent-provisioning/create'],
    ] as const) {
      expect([p, (await call(viewer.token, m, p).send({})).status]).toEqual([p, 403]);
    }
    expect((await call(liaison.token, 'get', '/api/crm/contacts').expect(200)).body.data).toEqual([]);
    expect((await call(liaison.token, 'get', '/api/crm/contacts/search?q=Test').expect(200)).text).not.toContain(c.phoneNumber);
    expect((await call(liaison.token, 'get', '/api/conversations').expect(200)).body).toEqual([]);
  });

  it('a ticket, lead or deal cannot be filed against another agency’s citizen', async () => {
    const theirs = await prisma.contact.create({ data: { organizationId: other.orgId, fullName: 'Theirs', phoneNumber: phone() } });
    for (const [p, b] of [['tickets', { subject: 's', description: 'd' }], ['leads', {}], ['deals', { title: 't', amount: 1 }]] as const) {
      expect([p, (await call(t.token, 'post', `/api/crm/${p}`).send({ contactId: theirs.id, ...b })).status]).toEqual([p, 404]);
    }
  });

  it('erasing a citizen also erases corrected transcripts, outcomes, referral notes and what the audit trail quoted', async () => {
    const c = await contact();
    const k = await ticket(c.id, { resolutionOutcome: 'Visited PRIVATE house' });
    await prisma.mdaReferral.create({ data: { organizationId: t.orgId, ticketId: k.id, mdaName: 'X', note: 'PRIVATE note', response: 'PRIVATE reply' } });
    const log = await prisma.callLog.create({
      data: { organizationId: t.orgId, contactId: c.id, callSid: `CA${id()}`, fromNumber: c.phoneNumber, toNumber: '2', transcript: 'x', transcriptCorrected: 'PRIVATE words' },
    });
    await prisma.callbackRequest.create({ data: { organizationId: t.orgId, contactId: c.id, phoneNumber: c.phoneNumber, reason: 'r', promisedText: 'p', dueAt: new Date(), updateNote: 'PRIVATE update' } });
    await prisma.selfieRequest.create({ data: { organizationId: t.orgId, contactId: c.id, channel: 'WEB', tokenHash: id(), expiresAt: new Date(), uploadUrl: 'PRIVATE link' } });
    await prisma.auditLog.createMany({
      data: [
        { organizationId: t.orgId, actor: t.userId, action: 'call_review.transcript_corrected', targetType: 'CallLog', targetId: log.id, newValue: { transcriptCorrected: 'PRIVATE words' } },
        { organizationId: t.orgId, actor: t.userId, action: 'call_review.caller_corrected', targetType: 'Contact', targetId: c.id, newValue: { fullName: 'PRIVATE Name' } },
      ],
    });
    const exported = await call(t.token, 'get', `/api/crm/contacts/${c.id}/export`).expect(200);
    expect(exported.text).toContain('PRIVATE words');
    expect(exported.body.photoRequests).toHaveLength(1);
    await call(t.token, 'post', `/api/crm/contacts/${c.id}/erase`).send({ confirm: 'ERASE', reason: 'asked' }).expect(201);
    const left = JSON.stringify([
      await prisma.callLog.findMany({ where: { contactId: c.id } }),
      await prisma.ticket.findMany({ where: { contactId: c.id }, include: { referrals: true } }),
      await prisma.callbackRequest.findMany({ where: { contactId: c.id } }),
      await prisma.selfieRequest.findMany({ where: { contactId: c.id } }),
      await prisma.auditLog.findMany({ where: { targetId: { in: [c.id, log.id] } } }),
    ]);
    expect(left).not.toContain('PRIVATE');
    // Who did what, and when, is still on record.
    expect(await prisma.auditLog.count({ where: { targetId: log.id, action: 'call_review.transcript_corrected' } })).toBe(1);
  });

  it('the platform trail never shows a citizen’s details, and an agency’s own acts are its own', async () => {
    const op = await createTenant(app, 'audit-op', { role: 'OWNER', isPlatformAdmin: true });
    await prisma.auditLog.create({
      data: { organizationId: t.orgId, actor: t.userId, action: 'call_review.caller_corrected', targetType: 'Contact', targetId: 'c', newValue: { fullName: 'PRIVATE Name' } },
    });
    const r = await call(op.token, 'get', '/api/platform/audit').expect(200);
    expect(r.text).not.toContain('PRIVATE Name');
    const own = await call(t.token, 'get', '/api/organizations/audit').expect(200);
    expect(own.body.entries.find((e: any) => e.action === 'call_review.caller_corrected').origin).toBe('agency');
    await dropTenant(op.orgId);
  });

  it('an FAQ cannot be moved to another agency by editing it', async () => {
    const f = await prisma.faqEntry.create({ data: { organizationId: t.orgId, question: 'Q?', answer: 'A' } as any });
    await call(t.token, 'patch', `/api/knowledge/faqs/${f.id}`).send({ answer: 'B', organizationId: other.orgId });
    const now = (await prisma.faqEntry.findUnique({ where: { id: f.id } }))!;
    expect([now.organizationId, now.answer]).toEqual([t.orgId, 'B']);
  });

  it('browser calling needs a signed-in officer', async () => {
    await request(app.getHttpServer()).post('/api/telephony/browser/token').expect(401);
  });
});
