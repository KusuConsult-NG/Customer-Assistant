/**
 * Defects found by the full code audit of 23 Dec 2026 in what runs behind the
 * dashboard: automations, WhatsApp deliveries, callbacks, lists and charts.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { randomBytes } from 'crypto';
import { Queue } from 'bullmq';
import { prisma } from '@ace/database';
import { createTestApp } from './support/create-test-app';
import { createTenant, dropTenant, type TestTenant } from './support/tenant';
import { WorkflowTriggerService } from '../src/workflows/workflow-trigger.service';
import { WorkflowExecutorService } from '../src/workflows/workflow-executor.service';
import { WorkflowActionsService } from '../src/workflows/workflow-actions.service';
import { WhatsappService } from '../src/whatsapp/whatsapp.service';
import { CallbackDispatcherService } from '../src/telephony/callback-dispatcher.service';
import { TelephonyService } from '../src/telephony/telephony.service';
import { AnalyticsInsightsService } from '../src/analytics/analytics-insights.service';
import { ConversationClosingService } from '../src/whatsapp/conversation-closing.service';
import { VoiceReadinessService } from '../src/telephony/voice-readiness.service';
import { outgoingCalls } from '../src/telephony/outgoing-calls';
import { startOfLagosDay } from '../src/monitoring/monitoring.service';
import { FilesController } from '../src/files/files.controller';
import * as storage from '../src/common/object-storage';

const hex = () => randomBytes(4).toString('hex');
const phone = () => `+23481${String(randomBytes(4).readUInt32BE(0)).padStart(10, '3').slice(0, 8)}`;

describe('Audit: behind the dashboard', () => {
  let app: INestApplication;
  let t: TestTenant;
  let contactId: string;
  let number: string;
  const saved = { ...process.env };
  jest.setTimeout(90_000);
  const get = (p: string) => request(app.getHttpServer()).get(p).set('Authorization', `Bearer ${t.token}`);

  beforeAll(async () => {
    app = await createTestApp();
    t = await createTenant(app, 'audit-ops', { role: 'OWNER', industry: 'GOVERNMENT' });
    number = phone();
    contactId = (await prisma.contact.create({ data: { organizationId: t.orgId, fullName: 'Test Citizen', phoneNumber: number } })).id;
  });
  afterEach(() => {
    jest.restoreAllMocks();
    process.env.LOCAL_VOICE_PIPELINE = saved.LOCAL_VOICE_PIPELINE;
    if (saved.LOCAL_VOICE_PIPELINE === undefined) delete process.env.LOCAL_VOICE_PIPELINE;
    outgoingCalls.reset();
  });
  afterAll(async () => {
    await dropTenant(t?.orgId);
    await app?.close();
  });

  describe('automations', () => {
    const nodes = [
      { id: 't', kind: 'TRIGGER' },
      { id: 'a', kind: 'ACTION', action: 'CREATE_TICKET', config: { subject: 'first' } },
      { id: 'd', kind: 'DELAY', delaySeconds: 3600 },
      { id: 'b', kind: 'ACTION', action: 'CREATE_TICKET', config: { subject: 'second' } },
    ];
    const edges = [{ from: 't', to: 'a' }, { from: 'a', to: 'd' }, { from: 'd', to: 'b' }];
    // Never picked up by the app's own worker or sweeper: nothing emits it, and it is not marked inline.
    const newRun = async () => {
      const wf = await prisma.workflow.create({ data: { organizationId: t.orgId, name: hex(), triggerType: 'NONE', nodes, edges } as any });
      return prisma.workflowRun.create({ data: { organizationId: t.orgId, workflowId: wf.id, triggerType: 'NONE', status: 'QUEUED', payload: { contactId } } });
    };
    const spied = () => {
      const did: string[] = [];
      jest.spyOn(app.get(WorkflowActionsService), 'execute').mockImplementation(async (node: any) => {
        did.push(node.id);
        return { output: {} } as any;
      });
      return did;
    };

    it('a wait step waits once, repeats nothing before it, and then goes on', async () => {
      const did = spied();
      const run = await newRun();
      const ex = app.get(WorkflowExecutorService);
      expect((await ex.run(run.id)).pausedUntil).toBeInstanceOf(Date);
      // Looked at again before the hour is up: still waiting, for the same time.
      const again = await ex.run(run.id);
      expect(again.pausedUntil!.getTime()).toBeLessThanOrEqual(Date.now() + 3600_000);
      expect(did).toEqual(['a']);
      expect((await prisma.workflowRun.findUnique({ where: { id: run.id } }))!.attempt).toBe(0);
      const step = (await prisma.workflowRunStep.findFirst({ where: { runId: run.id, nodeId: 'd' } }))!;
      await prisma.workflowRunStep.update({ where: { id: step.id }, data: { output: { resumeAt: new Date(Date.now() - 1000).toISOString() } } });
      expect((await ex.run(run.id)).status).toBe('SUCCEEDED');
      expect(did).toEqual(['a', 'b']);
    });

    it('a retry after a failed step does not repeat the steps that worked', async () => {
      const did: string[] = [];
      let fail = true;
      jest.spyOn(app.get(WorkflowActionsService), 'execute').mockImplementation(async (node: any) => {
        did.push(node.id);
        if (node.id === 'b' && fail) throw new Error('Meta refused');
        return { output: {} } as any;
      });
      const wf = await prisma.workflow.create({
        data: { organizationId: t.orgId, name: hex(), triggerType: 'NONE', nodes: nodes.filter((n) => n.id !== 'd'), edges: [{ from: 't', to: 'a' }, { from: 'a', to: 'b' }] } as any,
      });
      const run = await prisma.workflowRun.create({ data: { organizationId: t.orgId, workflowId: wf.id, triggerType: 'NONE', status: 'QUEUED', payload: {} } });
      const ex = app.get(WorkflowExecutorService);
      expect((await ex.run(run.id)).status).toBe('FAILED');
      fail = false;
      expect((await ex.run(run.id)).status).toBe('SUCCEEDED');
      expect(did).toEqual(['a', 'b', 'b']);
    });

    it('a run can be queued again (the queue refuses a colon in a job id)', async () => {
      const add = jest.spyOn(Queue.prototype, 'add').mockResolvedValue({} as any);
      expect(await app.get(WorkflowTriggerService).requeue('run-1', 10)).toBe(true);
      expect((add.mock.calls[0][2] as any).jobId).not.toContain(':');
    });

    it('a run the queue would not take is left for the sweeper, not stranded', async () => {
      jest.spyOn(Queue.prototype, 'add').mockRejectedValue(new Error('READONLY'));
      await prisma.workflow.create({ data: { organizationId: t.orgId, name: hex(), triggerType: 'CALLBACK_FAILED', isActive: true, nodes, edges } as any });
      const { runIds } = await app.get(WorkflowTriggerService).emit(t.orgId, 'CALLBACK_FAILED' as any, {});
      expect(runIds).toHaveLength(1);
      expect((await prisma.workflowRun.findUnique({ where: { id: runIds[0] } }))!.ranInline).toBe(true);
      await prisma.workflow.updateMany({ where: { organizationId: t.orgId }, data: { isActive: false } });
    });
  });

  it('every message in one WhatsApp delivery is handled', async () => {
    const from = phone().slice(1);
    const phoneNumberId = `pn-${hex()}`;
    const org = await createTenant(app, 'audit-ops-wa', { role: 'OWNER', industry: 'GOVERNMENT' });
    try {
      await prisma.whatsAppConfig.create({ data: { organizationId: org.orgId, phoneNumberId, whatsappBusinessId: 'w', displayPhoneNumber: '+2349000000000', accessToken: 'x', webhookVerifyToken: 'v', isActive: true } as any });
      const c = await prisma.contact.create({ data: { organizationId: org.orgId, fullName: 'Test', phoneNumber: `+${from}` } });
      // Held by a person, so nothing is answered: what is pinned is that both messages are kept.
      await prisma.conversation.create({ data: { organizationId: org.orgId, contactId: c.id, channel: 'WHATSAPP', isHumanHandoffActive: true } as any });
      const text = (body: string) => ({ from, id: `wamid.${hex()}`, type: 'text', timestamp: '1', text: { body } });
      const value = (messages: any[]) => ({ field: 'messages', value: { metadata: { phone_number_id: phoneNumberId }, contacts: [{ wa_id: from, profile: { name: 'Test' } }], messages } });
      await app.get(WhatsappService).processIncomingWebhook(
        { object: 'whatsapp_business_account', entry: [{ changes: [value([text('one'), text('two')]), value([text('three')])] }, { changes: [value([text('four')])] }] },
        't',
      );
      const kept = await prisma.message.findMany({ where: { conversation: { organizationId: org.orgId }, sender: 'CUSTOMER' }, orderBy: { sentAt: 'asc' } });
      expect(kept.map((m) => m.content)).toEqual(['one', 'two', 'three', 'four']);
    } finally {
      await dropTenant(org.orgId);
    }
  });

  describe('callbacks', () => {
    const row = (over: object = {}) =>
      prisma.callbackRequest.create({
        data: { organizationId: t.orgId, contactId, phoneNumber: number, reason: 'my pension', promisedText: 'within 48 hours', dueAt: new Date(Date.now() - 1000), ...over } as any,
      });
    afterEach(() => prisma.callbackRequest.deleteMany({ where: { organizationId: t.orgId } }));

    it('keeps the news an officer typed when the citizen does not answer', async () => {
      const r = await row();
      jest.spyOn(app.get(TelephonyService), 'initiateOutboundCall').mockResolvedValue({ callId: `x-${hex()}` } as any);
      await app.get(CallbackDispatcherService).placeOne(r.id, { update: 'Your file has been approved.' });
      expect((await prisma.callbackRequest.findUnique({ where: { id: r.id } }))!.updateNote).toBe('Your file has been approved.');
    });

    it('a call our own line still holds is not put back in the queue', async () => {
      process.env.LOCAL_VOICE_PIPELINE = '1';
      outgoingCalls.next(5, 0);
      const { callId } = outgoingCalls.request({ organizationId: t.orgId, to: number, from: '+2348000000456' });
      const live = await row({ status: 'IN_PROGRESS', callSid: callId, attempts: 1, lastAttemptAt: new Date(Date.now() - 20 * 60_000) });
      const lost = await row({ status: 'IN_PROGRESS', callSid: 'local-gone', attempts: 1, lastAttemptAt: new Date(Date.now() - 20 * 60_000) });
      await (app.get(CallbackDispatcherService) as any).reopenAbandoned(new Date());
      const status = async (id: string) => (await prisma.callbackRequest.findUnique({ where: { id } }))!.status;
      expect(await status(live.id)).toBe('IN_PROGRESS');
      expect(await status(lost.id)).toBe('PENDING');
    });

    it('knows whether the phone bridge is there to ring anybody', () => {
      expect(outgoingCalls.ready()).toBe(false);
      outgoingCalls.next(5, 0);
      expect(outgoingCalls.ready()).toBe(true);
    });

    it('the queue shows every open callback, however many are finished', async () => {
      await prisma.callbackRequest.createMany({
        data: Array.from({ length: 230 }, (_, i) => ({
          organizationId: t.orgId, contactId, phoneNumber: number, reason: `r${i}`, promisedText: 'x', status: 'DUE' as any, dueAt: new Date(Date.now() - i * 1000),
        })),
      });
      const done = await row({ status: 'COMPLETED', completedAt: new Date() });
      const rows = (await get('/api/callbacks').expect(200)).body;
      expect(rows.filter((r: any) => r.status === 'DUE')).toHaveLength(230);
      expect(rows.map((r: any) => r.id)).toContain(done.id);
    });
  });

  describe('cases', () => {
    it('open cases are all listed, before the finished ones', async () => {
      const mk = (i: number, stage: string, status: string) => ({
        organizationId: t.orgId, contactId, ticketNumber: `T-${hex()}-${i}`, subject: `s${i}`, description: 'd', status: status as any, caseStage: stage as any, dueAt: new Date(2020, 0, 1),
      });
      await prisma.ticket.createMany({ data: Array.from({ length: 305 }, (_, i) => mk(i, 'CLOSED', 'CLOSED')) as any });
      const fresh = await prisma.ticket.create({ data: { ...mk(999, 'RECEIVED', 'OPEN'), dueAt: null } as any });
      const rows = (await get('/api/cases').expect(200)).body;
      expect(rows[0].id).toBe(fresh.id);
      expect(rows.length).toBeGreaterThan(100);
    });

    it('a reopened case needs a new outcome to be resolved again, and says so', async () => {
      const k = await prisma.ticket.create({
        data: { organizationId: t.orgId, contactId, ticketNumber: `T-${hex()}`, subject: 's', description: 'd', status: 'RESOLVED', caseStage: 'RESOLVED', resolutionOutcome: 'Fixed.' } as any,
      });
      const move = (body: object) => request(app.getHttpServer()).post(`/api/cases/${k.id}/stage`).set('Authorization', `Bearer ${t.token}`).send(body);
      await move({ stage: 'REOPENED' }).expect((r) => expect(r.status).toBeLessThan(300));
      const again = await move({ stage: 'RESOLVED' });
      expect(again.status).toBe(409);
      expect(again.text).toMatch(/what was actually done/);
    });
  });

  it('the demand chart is in Lagos time', async () => {
    const at = new Date();
    at.setUTCHours(at.getUTCHours() - 2, 15, 0, 0);
    await prisma.callLog.create({ data: { organizationId: t.orgId, callSid: hex(), fromNumber: number, toNumber: '+2348000000456', direction: 'INBOUND', status: 'COMPLETED', startedAt: at } as any });
    const hours = await (app.get(AnalyticsInsightsService) as any).hourlyDemand(t.orgId, new Date(Date.now() - 7 * 864e5));
    expect(hours.filter((h: any) => h.calls > 0).map((h: any) => h.hour)).toEqual([(at.getUTCHours() + 1) % 24]);
    // The day turns over at midnight in Jos, 23:00 UTC.
    const late = new Date(Date.now() - 2 * 864e5);
    late.setUTCHours(23, 30, 0, 0);
    await prisma.callLog.create({ data: { organizationId: t.orgId, callSid: hex(), fromNumber: number, toNumber: '+2348000000456', direction: 'INBOUND', status: 'COMPLETED', startedAt: late } as any });
    const trend = await (app.get(AnalyticsInsightsService) as any).volumeTrend(t.orgId, new Date(Date.now() - 7 * 864e5));
    const day = new Date(late.getTime() + 3600_000).toISOString().slice(0, 10);
    expect(trend.find((d: any) => d.date === day).calls).toBeGreaterThanOrEqual(1);
    expect(trend.find((d: any) => d.date === late.toISOString().slice(0, 10)).calls).toBe(at.toISOString().slice(0, 10) === late.toISOString().slice(0, 10) ? 1 : 0);
    expect(startOfLagosDay(new Date('2026-12-22T23:30:00Z')).toISOString()).toBe('2026-12-22T23:00:00.000Z');
    expect(startOfLagosDay(new Date('2026-12-22T22:30:00Z')).toISOString()).toBe('2026-12-21T23:00:00.000Z');
  });

  it('a chat that can be closed is reached however many cannot be', async () => {
    const quiet = (min: number) => new Date(Date.now() - min * 60_000);
    const conv = (min: number, last: object) =>
      prisma.conversation.create({ data: { organization: { connect: { id: t.orgId } }, contact: { create: { organizationId: t.orgId, fullName: 'Test', phoneNumber: phone() } }, channel: 'WHATSAPP', lastMessageAt: quiet(min), messages: { create: { content: 'x', sentAt: quiet(min), ...last } } } as any });
    await Promise.all(Array.from({ length: 110 }, () => conv(600, { sender: 'AI', metadata: { closedAfterSilence: true } })));
    const open = await conv(45, { sender: 'AI' });
    const tried: string[] = [];
    const closing = app.get(ConversationClosingService);
    jest.spyOn(closing as any, 'closeOne').mockImplementation(async (c: any) => (tried.push(c.id), false));
    await closing.sweep();
    expect(tried).toContain(open.id);
  });

  it('the readiness report names the line that is really answering', async () => {
    process.env.LOCAL_VOICE_PIPELINE = '1';
    const r = await app.get(VoiceReadinessService).forOrganization(t.orgId);
    expect(r.checks.find((c: any) => c.id === 'engine')!.detail).toMatch(/own voice line/);
    expect(JSON.stringify(r)).not.toMatch(/has ever been completed|No call has been confirmed/);
  });

  it('a file that cannot be read ends the download, not the server', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ace-file-')), 'a.pdf');
    fs.writeFileSync(file, 'x');
    jest.spyOn(storage, 'openSignedFile').mockReturnValue({ file, contentType: 'application/pdf', fileName: 'a.pdf' } as any);
    const broken = new PassThrough();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    jest.spyOn(require('fs'), 'createReadStream').mockReturnValue(broken as any);
    const res: any = Object.assign(new PassThrough(), { setHeader: () => undefined });
    res.on('error', () => undefined);
    app.get(FilesController).serve('b', { params: { 0: 'a.pdf' } } as any, '1', 's', res);
    expect(EventEmitter.listenerCount(broken, 'error')).toBeGreaterThan(0);
  });
});
