/**
 * One open callback per citizen, even when two calls arrive at once.
 *
 * 2 Dec 2026, production: two citizens each held more than one open callback
 * (audit finding C1). "Is there an open one? If not, create one" was two steps,
 * so simultaneous requests from one number each found none and each made one,
 * and two officers would ring the same person. The check and the create now
 * run as one step per citizen (withCitizenCallbackLock).
 */
import { INestApplication } from '@nestjs/common';
import { prisma, OPEN_CALLBACK_STATUSES } from '@ace/database';
import { queueHandoffCallback } from '../src/telephony/handoff-callback';
import { createTestApp } from './support/create-test-app';
import { createTenant, dropTenant, type TestTenant } from './support/tenant';

describe('one open callback per citizen', () => {
  let app: INestApplication;
  let tenant: TestTenant;
  beforeAll(async () => {
    app = await createTestApp();
    tenant = await createTenant(app, 'callback-one-open', { role: 'OWNER' });
  }, 60_000);
  afterAll(async () => {
    await dropTenant(tenant?.orgId);
    await app?.close();
  });

  it('eight simultaneous hand-overs from one number make ONE open callback, and every caller hears its reference', async () => {
    const number = `+23480${Date.now().toString().slice(-8)}`;
    const errors: unknown[] = [];
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        queueHandoffCallback({ organizationId: tenant.orgId, fromNumber: number, lastUtterance: `call ${i}: I need to speak to a person`, onError: (e) => errors.push(e) }),
      ),
    );
    expect(errors).toEqual([]);
    expect(results.every((r) => r.kind === 'queued')).toBe(true);
    const open = await prisma.callbackRequest.findMany({
      where: { organizationId: tenant.orgId, phoneNumber: number, status: { in: [...OPEN_CALLBACK_STATUSES] as any } },
    });
    expect(open).toHaveLength(1);
    const refs = new Set(results.map((r) => (r.kind === 'queued' ? r.reference : null)));
    expect(refs.size).toBe(1);
    expect(results.filter((r) => r.kind === 'queued' && !r.existing)).toHaveLength(1);
  }, 60_000);

  it('an emergency on a second, simultaneous call makes the one open callback urgent rather than adding another', async () => {
    const number = `+23481${Date.now().toString().slice(-8)}`;
    await Promise.all([
      queueHandoffCallback({ organizationId: tenant.orgId, fromNumber: number, lastUtterance: 'I want to ask about my case' }),
      queueHandoffCallback({ organizationId: tenant.orgId, fromNumber: number, lastUtterance: 'There is a fire, people are trapped', urgent: true }),
    ]);
    const open = await prisma.callbackRequest.findMany({ where: { organizationId: tenant.orgId, phoneNumber: number, status: { in: [...OPEN_CALLBACK_STATUSES] as any } } });
    expect(open).toHaveLength(1);
    expect(open[0].reason).toMatch(/^EMERGENCY/);
  }, 60_000);
});
