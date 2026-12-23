/**
 * Defects found by the full code audit of 23 Dec 2026 in what the assistant
 * does for a caller: filing a report, booking a callback, finding an answer.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { randomBytes } from 'crypto';
import { prisma, resolveLga } from '@ace/database';
import { createTestApp } from './support/create-test-app';
import { createTenant, dropTenant, type TestTenant } from './support/tenant';
import { AgentToolsService, incidentKind, isIntegrityReport } from '../src/agent-tools/agent-tools.service';
import { searchTrackedProjects } from '../src/agent-tools/project-search';
import { canSendPhotoLink } from '../src/agent-tools/photo-link';
import { mergeHybridResults } from '../src/agent-tools/relevant-passage';

const phone = () => `+23480${String(randomBytes(4).readUInt32BE(0)).padStart(10, '3').slice(0, 8)}`;

describe('Audit: an LGA is never guessed', () => {
  it.each(['Jos', 'Langtang', 'no', 'an', 'plateau'])('%s names no single LGA', (said) => expect(resolveLga(said)).toBeNull());
  it.each([
    ['jos north lga', 'Jos North'],
    ['I live in Langtang South', 'Langtang South'],
    ['Barkin', 'Barkin Ladi'],
    ["qua'an pan", "Qua'an Pan"],
    ['Mangu', 'Mangu'],
  ])('%s is %s', (said, lga) => expect(resolveLga(said)).toBe(lga));
});

describe('Audit: what makes a report an emergency or a complaint about an officer', () => {
  it.each([
    'We are afraid of losing our farmland',
    'Mobile network mast near the school',
    'They farmed the land without asking',
    'The labour office has not answered my letter',
    'The market is not stable, prices rise daily',
    'Fire service recruitment result',
  ])('not an emergency: %s', (t) => expect(incidentKind(t.toLowerCase())).toBeNull());
  it.each([
    ['gunmen are attacking our village', 'security'],
    ['armed men came at night', 'security'],
    ['he was stabbed at the market', 'security'],
    ['there is a fire in the market', 'fire'],
    ['the bridge collapsed', 'disaster'],
    ['windstorm removed our roofs', 'disaster'],
    ['a woman is in labour and there is no nurse', 'medical'],
    ['there was an accident on the road, people injured', 'medical'],
  ])('%s is %s', (t, kind) => expect(incidentKind(t)).toBe(kind));
  it.each(['Refuse has not been collected for weeks', 'My pension payment was not received', 'We pay for water from tankers', 'The road is illegal parking all day'])(
    'not a complaint about an officer: %s', (t) => expect(isIntegrityReport(t.toLowerCase(), 'other')).toBe(false));
  it.each(['The officer demanded money before he signed', 'They asked me for a bribe', 'the nurse refused to attend to my mother', 'they denied her treatment', 'patients are mistreated there'])(
    'about an officer: %s', (t) => expect(isIntegrityReport(t.toLowerCase(), 'other')).toBe(true));
});

describe('Audit: a question is a project question only when it asks about projects', () => {
  it.each([
    'free medical care for pregnant women at the hospital',
    'is there a hospital that treats cancer',
    'school resumption date',
    'road tax renewal',
    'Who is the principal of Government Secondary School Kuru',
  ])('%s', (q) => expect(searchTrackedProjects(q)).toBeNull());
  it.each(['roads in Mangu', 'which schools were built in Jos South', 'What road projects are ongoing', 'hospitals renovated in Shendam', 'rehabilitated schools in Bokkos', 'solar projects'])(
    'still finds: %s', (q) => expect(searchTrackedProjects(q)).not.toBeNull());
  it('a facility at a named place is answered from the projects only when nothing else could', () => {
    expect(searchTrackedProjects('schools in Mangu')).toBeNull();
    expect(searchTrackedProjects('schools in Mangu', { lastResort: true })).not.toBeNull();
    expect(searchTrackedProjects('is there a hospital that treats cancer', { lastResort: true })).toBeNull();
  });
  it('Langtang alone means both local governments, and says so', () => {
    const all = (q: string) => searchTrackedProjects(q, { limit: 1000 })!;
    const both = all('road projects in Langtang');
    expect(both.summary).toMatch(/Langtang North and Langtang South/);
    const either = new Set([...all('road projects in Langtang North').top, ...all('road projects in Langtang South').top].map((p) => p.code));
    expect(new Set(both.top.map((p) => p.code))).toEqual(either);
  });
});

it('Audit: a second passage of the same document, found by its words, is kept', () => {
  const vec = [{ documentId: 'd', content: 'roads' }];
  const kw = [{ documentId: 'd', content: 'the director is named here' }, { documentId: 'd', content: 'roads' }];
  expect(mergeHybridResults(vec, kw).map((r) => r.content).sort()).toEqual(['roads', 'the director is named here']);
});

it('Audit: a photograph link is promised only to a number something here can send to', () => {
  const twilio = { TWILIO_ACCOUNT_SID: 'a', TWILIO_AUTH_TOKEN: 'b', TWILIO_PHONE_NUMBER: 'c' } as any;
  expect(canSendPhotoLink('+2348030000000', twilio)).toBe(false);
  expect(canSendPhotoLink('+14155550100', twilio)).toBe(true);
  expect(canSendPhotoLink('+2348030000000', { ELEVENLABS_API_KEY: 'a', ELEVENLABS_AGENT_ID: 'b', ELEVENLABS_WHATSAPP_PHONE_NUMBER_ID: 'c', ELEVENLABS_WHATSAPP_TEMPLATE_NAME: 'd' } as any)).toBe(true);
});

describe('Audit: on the call', () => {
  let app: INestApplication;
  let t: TestTenant;
  let tools: AgentToolsService;
  jest.setTimeout(60000);
  beforeAll(async () => {
    app = await createTestApp();
    t = await createTenant(app, 'audit-tools', { role: 'OWNER', industry: 'GOVERNMENT' });
    tools = app.get(AgentToolsService);
  });
  afterAll(async () => {
    await dropTenant(t?.orgId);
    await app?.close();
  });
  const liaisonToken = async () => {
    const u = await prisma.user.create({ data: { organizationId: t.orgId, email: `l-${randomBytes(4).toString('hex')}@tenant.test`, passwordHash: 'x', fullName: 'L', role: 'AGENT' } });
    return app.get(JwtService).sign({ userId: u.id, organizationId: t.orgId, email: u.email, fullName: u.fullName, role: 'AGENT', tokenVersion: 0 });
  };
  const get = (token: string, p: string) => request(app.getHttpServer()).get(p).set('Authorization', `Bearer ${token}`);

  it('an anonymous report does not carry the caller’s number, new or already on file', async () => {
    const from = phone();
    const r = await tools.createTicket(t.orgId, { phoneNumber: from, subject: 'Bribe', description: 'An officer asked me for money', category: 'Misconduct', anonymous: true, summaryConfirmed: true } as any);
    const k = (await prisma.ticket.findUnique({ where: { id: (r.data as any).ticketId } }))!;
    expect(k.description).not.toContain(from);
    // One filed before the fix, sensitive off so an agent may open it.
    await prisma.ticket.update({ where: { id: k.id }, data: { isSensitive: false, description: `An officer asked me\nReported by phone: ${from} (Follow-up phone: ${from})` } });
    const token = await liaisonToken();
    for (const p of [`/api/cases/${k.id}`, '/api/cases', '/api/crm/tickets']) {
      const res = await get(token, p).expect(200);
      expect(res.text).toContain(k.id);
      expect(res.text).not.toContain(from);
    }
    // The owner still sees it.
    expect((await get(t.token, `/api/cases/${k.id}`).expect(200)).text).toContain(from);
  });

  it('a callback booked on another number is the same callback when the caller asks again, and can be cancelled', async () => {
    const from = phone();
    const other = phone();
    const book = (extra: object) => tools.requestCallback(t.orgId, { phoneNumber: from, reason: 'my pension', ...extra } as any);
    const first = await book({ callbackNumber: other });
    const second = await book({ preferredTime: 'tomorrow morning' });
    expect((second.data as any).callbackId).toBe((first.data as any).callbackId);
    expect(((await book({ cancel: true })).data as any).cancelled).toBe(true);
    const c = (await prisma.contact.findFirst({ where: { organizationId: t.orgId, phoneNumber: from } }))!;
    expect(await prisma.callbackRequest.count({ where: { contactId: c.id } })).toBe(1);
  });

  it('where somebody is calling from does not replace their home address', async () => {
    const from = phone();
    await prisma.contact.create({ data: { organizationId: t.orgId, fullName: 'Test Citizen', phoneNumber: from, address: '12 Example Close, Rayfield' } });
    await tools.updateCallerProfile(t.orgId, { phoneNumber: from, community: 'Bukuru' } as any);
    expect((await prisma.contact.findFirst({ where: { organizationId: t.orgId, phoneNumber: from } }))!.address).toBe('12 Example Close, Rayfield');
  });

  it('a question the line could not answer reaches the staff’s list', async () => {
    await tools.searchKnowledge(t.orgId, 'which office issues hunting permits for zebras');
    await new Promise((r) => setTimeout(r, 200));
    const gaps = await prisma.knowledgeGap.findMany({ where: { organizationId: t.orgId } });
    expect(gaps.map((g) => g.channel)).toEqual(['VOICE']);
  });

  it('a published project can be withdrawn, with a reason, by an administrator', async () => {
    const p = await prisma.governmentProject.create({ data: { organizationId: t.orgId, name: 'P', responsibleMda: 'Ministry of Works', publicationStatus: 'APPROVED' } as any });
    const go = (token: string, body: object) => request(app.getHttpServer()).post(`/api/budget/projects/${p.id}/withdraw`).set('Authorization', `Bearer ${token}`).send(body);
    expect((await go(await liaisonToken(), { reason: 'wrong value' })).status).toBe(403);
    expect((await go(t.token, { reason: ' ' })).status).toBe(400);
    expect((await go(t.token, { reason: 'wrong value' })).status).toBe(201);
    expect((await prisma.governmentProject.findUnique({ where: { id: p.id } }))!.publicationStatus).toBe('WITHDRAWN');
  });
});
