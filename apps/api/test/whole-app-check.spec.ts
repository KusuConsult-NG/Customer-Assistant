/**
 * Defects found by using the whole app as staff do, 23 Dec 2026. Each one was
 * live behaviour before its fix.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { randomBytes } from 'crypto';
import { prisma } from '@ace/database';
import { createTestApp } from './support/create-test-app';
import { createTenant, dropTenant, TestTenant } from './support/tenant';

const id = () => randomBytes(4).toString('hex');
const local = () => `080${String(randomBytes(4).readUInt32BE(0)).padStart(10, '3').slice(0, 8)}`;

describe('Whole-app check', () => {
  let app: INestApplication;
  let t: TestTenant;
  jest.setTimeout(90000);

  const member = async (role: string, extra: Record<string, unknown> = {}) => {
    const user = await prisma.user.create({
      data: { organizationId: t.orgId, email: `w-${id()}@tenant.test`, passwordHash: 'x', fullName: `M ${role}`, role: role as any, ...extra },
    });
    return app.get(JwtService).sign({ userId: user.id, organizationId: t.orgId, email: user.email, fullName: user.fullName, role, tokenVersion: user.tokenVersion });
  };
  const call = (token: string, m: 'get' | 'post' | 'patch' | 'delete', path: string) =>
    (request(app.getHttpServer()) as any)[m](path).set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    process.env.JWT_SECRET ??= 'test_jwt_secret_that_is_at_least_32_chars_long';
    process.env.JWT_REFRESH_SECRET ??= 'test_jwt_refresh_secret_at_least_32_chars';
    app = await createTestApp();
    t = await createTenant(app, 'whole-app', { role: 'OWNER' });
  });
  afterAll(async () => {
    await dropTenant(t?.orgId);
    await app?.close();
  });

  describe('an MDA liaison', () => {
    let liaison: string;
    beforeAll(async () => { liaison = await member('AGENT', { mdaName: 'Ministry of Works' }); });

    it.each([
      ['get', '/api/scheduling/bookings'],
      ['get', '/api/scheduling/reservations'],
      ['get', '/api/crm/leads'],
      ['get', '/api/crm/deals'],
      ['get', '/api/analytics/dashboard'],
      ['get', '/api/onboarding/selfie-requests'],
      ['post', '/api/telephony/outbound'],
      ['post', '/api/crm/contacts'],
      ['post', '/api/crm/tickets'],
      ['post', '/api/scheduling/bookings'],
      ['post', '/api/callbacks'],
      ['get', '/API/Scheduling/bookings/'],
    ] as const)('is refused %s %s', async (m, p) => {
      expect((await call(liaison, m, p).send(m === 'get' ? undefined : {})).status).toBe(403);
    });

    it.each(['/api/cases', '/api/cases/summary', '/api/organizations/me', '/api/conversations', '/api/crm/tickets', '/api/telephony/calls'])('still opens %s', async (p) => {
      expect((await call(liaison, 'get', p)).status).toBe(200);
    });

    it('a desk officer is not affected', async () => {
      await call(await member('AGENT'), 'get', '/api/scheduling/bookings').expect(200);
    });
  });

  it('a View Only member cannot take over a live call', async () => {
    await call(await member('VIEWER'), 'post', '/api/agent-provisioning/live/x/takeover').expect(403);
  });

  it('a citizen needs a name and a number that can be rung', async () => {
    for (const body of [{}, { fullName: '  ', phoneNumber: local() }, { fullName: 'Ngo' }, { fullName: 'Ngo', phoneNumber: '0803111' }, { fullName: 'Ngo', phoneNumber: 'none' }, { fullName: 5, phoneNumber: 7 }]) {
      const r = await call(t.token, 'post', '/api/crm/contacts').send(body);
      expect([JSON.stringify(body), r.status]).toEqual([JSON.stringify(body), 400]);
      expect(r.body.message).toMatch(/name|number/i);
    }
    const c = await call(t.token, 'post', '/api/crm/contacts').send({ fullName: ' Ngo Test ', phoneNumber: local() }).expect(201);
    expect(c.body.fullName).toBe('Ngo Test');
    await call(t.token, 'patch', `/api/crm/contacts/${c.body.id}`).send({ phoneNumber: '12' }).expect(400);
    await call(t.token, 'patch', `/api/crm/contacts/${c.body.id}`).send({ fullName: ' ' }).expect(400);
    await call(t.token, 'patch', `/api/crm/contacts/${c.body.id}`).send({ city: 'Mangu' }).expect(200);
  });

  it('a citizen is found by the number as people write it', async () => {
    const n = local();
    const c = await call(t.token, 'post', '/api/crm/contacts').send({ fullName: 'Findable', phoneNumber: n }).expect(201);
    for (const q of [n, `${n.slice(0, 4)} ${n.slice(4, 7)} ${n.slice(7)}`, n.slice(0, 8), `+234${n.slice(1)}`, n.slice(-6)]) {
      const r = await call(t.token, 'get', `/api/crm/contacts/search?q=${encodeURIComponent(q)}`).expect(200);
      expect([q, r.body.map((x: any) => x.id)]).toEqual([q, expect.arrayContaining([c.body.id])]);
    }
    // A name with no digits must not match every number.
    expect((await call(t.token, 'get', '/api/crm/contacts/search?q=zzqq').expect(200)).body).toEqual([]);
  });

  it('says what is missing instead of an unexpected error', async () => {
    for (const [p, body] of [
      ['/api/knowledge/faqs', {}],
      ['/api/knowledge/faqs', { question: ' ', answer: 'x' }],
      ['/api/telephony/outbound', {}],
      ['/api/telephony/outbound', { toNumber: '123' }],
      ['/api/catalogue/services', { name: 5 }],
      ['/api/catalogue/locations', { name: 5, lga: 5 }],
      ['/api/organizations/members', { email: 9, fullName: 7, role: 'AGENT' }],
      ['/api/callbacks', { contactId: 'x', reason: 3 }],
      ['/api/workflows', { name: 5, nodes: 'x', edges: 4 }],
    ] as const) {
      const r = await call(t.token, 'post', p).send(body);
      expect([p, JSON.stringify(body), r.status]).toEqual([p, JSON.stringify(body), 400]);
    }
  });

  it('every page counts open cases the same way: being worked on is still open', async () => {
    const o = await createTenant(app, 'whole-open', { role: 'OWNER' });
    try {
      const c = await prisma.contact.create({ data: { organizationId: o.orgId, fullName: 'C', phoneNumber: '+2348030000001' } });
      for (const status of ['OPEN', 'IN_PROGRESS', 'PENDING_CUSTOMER', 'RESOLVED', 'CLOSED'] as const) {
        await prisma.ticket.create({ data: { organizationId: o.orgId, contactId: c.id, ticketNumber: `W-${id()}`, subject: 'S', description: 'D', status, priority: 'HIGH' } });
      }
      const dash = (await call(o.token, 'get', '/api/analytics/dashboard').expect(200)).body;
      expect(dash.metrics.openTickets).toBe(3);
      expect(dash.aiMetrics.resolutionRate).toBe(40);
      const flow = JSON.stringify((await call(o.token, 'get', '/api/analytics/insights').expect(200)).body);
      expect(flow).toContain('"openByPriority":[{"priority":"HIGH","count":3}]');
      expect(flow).toContain('"resolved":2');
    } finally {
      await dropTenant(o.orgId);
    }
  });

  it('officers sharing one office connection do not use up each other’s allowance', async () => {
    const [a, b] = [await member('AGENT'), await member('AGENT')];
    await app.listen(0, '127.0.0.1');
    const base = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    const ask = (token: string) => fetch(`${base}/api/catalogue/lgas`, { headers: { authorization: `Bearer ${token}` } });
    const askMany = async (n: number, token: (i: number) => string) => {
      const codes: number[] = [];
      for (let i = 0; i < n; i += 10) {
        const batch = await Promise.all(Array.from({ length: 10 }, async (_, k) => { const r = await ask(token(i + k)); await r.text(); return r.status; }));
        codes.push(...batch);
      }
      return codes;
    };
    // The Agent Console asks every 8 seconds, so 16 officers in one office passed 120 a minute.
    expect((await askMany(130, () => a)).filter((c) => c === 200)).toHaveLength(120);
    const refused = await ask(a);
    expect(refused.status).toBe(429);
    expect((await refused.json()).message).toBe('Too many requests in a short time. Wait a minute, then try again.');
    expect((await ask(b)).status).toBe(200);
    // A made-up token buys nothing: it is counted against the connection, like no token at all.
    expect(await askMany(130, (i) => `forged.${i}.x`)).toContain(429);
  });

  it('Call Review says whom we rang on a call we placed', async () => {
    const row = await prisma.callLog.create({
      data: { organizationId: t.orgId, callSid: `W-${id()}`, direction: 'OUTBOUND', status: 'COMPLETED', provider: 'SIP_TRUNK', fromNumber: '+2348000000999', toNumber: '+2348030000777' } as any,
    });
    const list = (await call(t.token, 'get', '/api/call-review/calls?filter=all').expect(200)).body.data.find((r: any) => r.id === row.id);
    expect(list.citizenNumber).toBe('+2348030000777');
    expect((await call(t.token, 'get', `/api/call-review/calls/${row.id}`).expect(200)).body.citizenNumber).toBe('+2348030000777');
  });
});
