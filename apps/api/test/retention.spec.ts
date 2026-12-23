/**
 * `npm run retention:apply` (PRD §18). Pinned: report-only by default; with
 * --apply it removes old message text and transcripts for agencies that set a
 * period, with the corrected transcript, the summary, the audit's copy of the
 * correction and the recording FILE; keeps the rows, leaves recent content and
 * other agencies alone, and writes an audit entry. Also: the settings route refuses a period under 30 days.
 */
import { execFileSync, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { randomBytes } from 'crypto';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { prisma } from '@ace/database';
import { createTestApp } from './support/create-test-app';
import { createTenant, dropTenant, TestTenant } from './support/tenant';

describe('Retention', () => {
  let app: INestApplication;
  let keep: TestTenant;
  let trim: TestTenant;
  const ids: Record<string, string> = {};
  jest.setTimeout(90000);
  const SCRIPT = join(__dirname, '..', '..', '..', 'scripts', 'apply-retention.js');
  const storage = mkdtempSync(join(tmpdir(), 'retention-'));
  // Local storage only, whatever this machine's own settings are.
  const env = { ...process.env, STORAGE_DIR: storage, SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '' };
  const run = (...args: string[]) => execFileSync('node', [SCRIPT, ...args], { encoding: 'utf8', env });
  const files: Record<string, string> = {};
  /** A recording on disk, as the voice line leaves it, and its reference. */
  const recording = (t: TestTenant, key: string) => {
    const name = `${t.orgId}/1700000000000_${key}.wav`;
    files[key] = join(storage, 'call-recordings', name);
    mkdirSync(join(storage, 'call-recordings', t.orgId), { recursive: true });
    writeFileSync(files[key], 'audio');
    writeFileSync(`${files[key]}.meta.json`, '{}');
    return `local:${name}`;
  };

  const seed = async (t: TestTenant, key: string) => {
    const c = await prisma.contact.create({ data: { organizationId: t.orgId, fullName: 'C', phoneNumber: `+23480${randomBytes(4).readUInt32BE(0).toString().slice(0, 8).padStart(8, '3')}` } });
    const conv = await prisma.conversation.create({ data: { organizationId: t.orgId, contactId: c.id, channel: 'WHATSAPP' } });
    ids[`${key}Old`] = (await prisma.message.create({ data: { conversationId: conv.id, sender: 'CUSTOMER', content: 'my NIN is 12345678901', sentAt: new Date(Date.now() - 200 * 86_400_000) } })).id;
    ids[`${key}New`] = (await prisma.message.create({ data: { conversationId: conv.id, sender: 'CUSTOMER', content: 'recent question' } })).id;
    ids[`${key}Call`] = (await prisma.callLog.create({ data: { organizationId: t.orgId, contactId: c.id, callSid: `CA${randomBytes(8).toString('hex')}`, fromNumber: '+1', toNumber: '+2', transcript: 'old transcript', transcriptCorrected: 'corrected words', summary: 'what they asked', recordingUrl: recording(t, `${key}Old`), startedAt: new Date(Date.now() - 200 * 86_400_000) } })).id;
    ids[`${key}NewCall`] = (await prisma.callLog.create({ data: { organizationId: t.orgId, contactId: c.id, callSid: `CA${randomBytes(8).toString('hex')}`, fromNumber: '+1', toNumber: '+2', transcript: 'new transcript', recordingUrl: recording(t, `${key}New`) } })).id;
    ids[`${key}Audit`] = (await prisma.auditLog.create({ data: { organizationId: t.orgId, actor: 'user:x', action: 'call_review.transcript_corrected', targetType: 'CallLog', targetId: ids[`${key}Call`], previousValue: { transcript: 'old transcript' }, newValue: { transcript: 'corrected words' } } })).id;
  };

  beforeAll(async () => {
    process.env.JWT_SECRET ??= 'test_jwt_secret_that_is_at_least_32_chars_long';
    process.env.JWT_REFRESH_SECRET ??= 'test_jwt_refresh_secret_at_least_32_chars';
    app = await createTestApp();
    keep = await createTenant(app, 'retain-keep', { role: 'OWNER' });
    trim = await createTenant(app, 'retain-trim', { role: 'OWNER' });
    await seed(keep, 'keep');
    await seed(trim, 'trim');
  });

  afterAll(async () => {
    for (const t of [keep, trim]) {
      await prisma.message.deleteMany({ where: { conversation: { organizationId: t.orgId } } });
      await prisma.conversation.deleteMany({ where: { organizationId: t.orgId } });
      await prisma.callLog.deleteMany({ where: { organizationId: t.orgId } });
      await prisma.contact.deleteMany({ where: { organizationId: t.orgId } });
      await dropTenant(t.orgId);
    }
    await app?.close();
    rmSync(storage, { recursive: true, force: true });
  });

  it('refuses a period under 30 days', async () => {
    await request(app.getHttpServer()).patch('/api/organizations/settings').set('Authorization', `Bearer ${trim.token}`).send({ retentionDays: 7 }).expect(400);
    await request(app.getHttpServer()).patch('/api/organizations/settings').set('Authorization', `Bearer ${trim.token}`).send({ retentionDays: 90 }).expect(200);
  });

  it('reports first, then removes only old content for agencies with a period', async () => {
    const report = run();
    expect(report).toMatch(/retain-trim .*keep 90 days.*1 message\(s\), 1 call/);
    expect((await prisma.message.findUnique({ where: { id: ids.trimOld } }))!.content).toContain('NIN');
    expect(report).toMatch(/1 recording file/);
    expect(existsSync(files.trimOld)).toBe(true);

    // Run where the recordings are not (another machine, STORAGE_DIR unset):
    // clearing the reference would leave a file nobody can find again.
    const elsewhere = spawnSync('node', [SCRIPT, '--apply'], { encoding: 'utf8', env: { ...env, STORAGE_DIR: join(storage, 'nowhere') } });
    expect(elsewhere.status).toBe(1);
    expect(elsewhere.stderr).toMatch(/STORAGE_DIR/);
    expect((await prisma.callLog.findUnique({ where: { id: ids.trimCall } }))!.recordingUrl).toMatch(/^local:/);

    run('--apply');
    expect((await prisma.message.findUnique({ where: { id: ids.trimOld } }))!.content).toMatch(/removed under/);
    expect((await prisma.message.findUnique({ where: { id: ids.trimNew } }))!.content).toBe('recent question');
    expect(await prisma.callLog.findUnique({ where: { id: ids.trimCall } })).toMatchObject({ transcript: null, transcriptCorrected: null, summary: null, recordingUrl: null });
    expect(existsSync(files.trimOld)).toBe(false);
    expect(existsSync(`${files.trimOld}.meta.json`)).toBe(false);
    // The correction's audit entry stays; the words quoted in it do not.
    const correction = await prisma.auditLog.findUnique({ where: { id: ids.trimAudit } });
    expect(correction).toMatchObject({ action: 'call_review.transcript_corrected', previousValue: null });
    expect(JSON.stringify(correction)).not.toMatch(/old transcript|corrected words/);
    expect(existsSync(files.trimNew)).toBe(true);
    expect((await prisma.callLog.findUnique({ where: { id: ids.trimNewCall } }))!.transcript).toBe('new transcript');
    // An agency with no period keeps everything.
    expect((await prisma.message.findUnique({ where: { id: ids.keepOld } }))!.content).toContain('NIN');
    expect((await prisma.callLog.findUnique({ where: { id: ids.keepCall } }))!.transcript).toBe('old transcript');
    expect(existsSync(files.keepOld)).toBe(true);
    expect(JSON.stringify(await prisma.auditLog.findUnique({ where: { id: ids.keepAudit } }))).toContain('corrected words');
    const audit = await prisma.auditLog.findFirst({ where: { organizationId: trim.orgId, action: 'retention.applied' } });
    expect(audit!.newValue).toMatchObject({ messages: 1, calls: 1 });
  });
});
