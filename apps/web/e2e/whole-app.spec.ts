import { test, expect, Page } from '@playwright/test';
import { randomBytes } from 'crypto';

/**
 * Every screen, against the real API with nothing faked: it opens without
 * crashing or printing a broken value, every control has a name, times are
 * Nigeria's whatever the laptop is set to, and an MDA liaison is offered only
 * their own work. Found missing on 23 Dec 2026.
 */
const createdOrgIds: string[] = [];
const PAGES = ['/', '/analytics', '/crm', '/agent-console', '/conversations', '/knowledge', '/workflows', '/broadcasts', '/telephony', '/scheduling', '/callbacks', '/call-review', '/cases', '/services', '/budget', '/settings', '/system-health', '/white-label'];

// A laptop far from Nigeria: 23:30 UTC is already the next day in Jos, and still the afternoon here.
test.use({ timezoneId: 'America/Los_Angeles', locale: 'en-US' });

async function signIn(page: Page, user: { fullName: string; mdaName?: string; role: string }) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { prisma } = require('@ace/database');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const jwt = require('jsonwebtoken');
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET must be set for the whole-app e2e.');
  const tag = `e2ewhole-${randomBytes(3).toString('hex')}`;
  const org = await prisma.organization.create({ data: { name: `${tag} Agency`, slug: tag, industry: 'GOVERNMENT' } });
  createdOrgIds.push(org.id);
  const u = await prisma.user.create({ data: { organizationId: org.id, email: `${tag}@mda.test`, passwordHash: 'x', ...user } });
  const token = jwt.sign({ userId: u.id, email: u.email, fullName: u.fullName, organizationId: org.id, role: u.role, tokenVersion: u.tokenVersion ?? 0 }, secret, { expiresIn: '1h' });
  await page.addInitScript(([t, stored]) => {
    localStorage.setItem('ace_token', t);
    localStorage.setItem('ace_user', stored);
  }, [token, JSON.stringify({ id: u.id, email: u.email, role: u.role, fullName: u.fullName, mdaName: u.mdaName, organizationName: org.name })]);
  return { prisma, org };
}

test.afterAll(async () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { prisma } = require('@ace/database');
  for (const id of createdOrgIds) await prisma.organization.delete({ where: { id } }).catch(() => {});
});

for (const [size, viewport] of [['a computer', { width: 1366, height: 900 }], ['a phone', { width: 390, height: 844 }]] as const) {
  test(`every screen opens cleanly on ${size}, and every control has a name`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize(viewport);
    const crashes: string[] = [];
    page.on('pageerror', (e) => crashes.push(`${page.url()} ${e.message}`));
    await signIn(page, { fullName: 'Dr. Test Okafor', role: 'OWNER' });
    for (const path of PAGES) {
      await page.goto(path);
      await expect(page.locator('main, h1, h2').first()).toBeVisible();
      await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
      const bad = await page.evaluate(() => {
        const out: string[] = [];
        for (const el of document.querySelectorAll<HTMLElement>('button, textarea')) {
          if (!el.offsetParent) continue;
          const named = el.innerText?.trim() || el.getAttribute('aria-label') || el.title || (el as HTMLTextAreaElement).labels?.length || (el as HTMLTextAreaElement).placeholder;
          if (!named) out.push(`no name: ${el.outerHTML.slice(0, 120)}`);
        }
        const broken = document.body.innerText.match(/.{0,20}(\bundefined\b|\bNaN\b|Invalid Date|\[object Object\]).{0,20}/);
        if (broken) out.push(`shows: ${broken[0]}`);
        if (document.documentElement.scrollWidth > window.innerWidth + 1) out.push('wider than the screen');
        return out;
      });
      expect({ path, bad }).toEqual({ path, bad: [] });
    }
    expect(crashes).toEqual([]);
  });
}

test('a member with a title is greeted by name, not by the title', async ({ page }) => {
  await signIn(page, { fullName: 'Dr. Test Okafor', role: 'OWNER' });
  await page.goto('/');
  await expect(page.getByText('Welcome back, Dr. Okafor')).toBeVisible();
});

test('a call is shown at Nigeria’s time, with the citizen’s number, on a laptop set to another country', async ({ page }) => {
  const { prisma, org } = await signIn(page, { fullName: 'Desk Officer', role: 'OWNER' });
  await prisma.callLog.create({
    data: { organizationId: org.id, callSid: `e2e-${randomBytes(5).toString('hex')}`, direction: 'OUTBOUND', status: 'COMPLETED', provider: 'SIP_TRUNK', fromNumber: '+2348000000999', toNumber: '+2348030000777', durationSeconds: 98, startedAt: new Date('2026-12-20T23:30:00Z') },
  });
  await page.goto('/call-review');
  await expect(page.getByText('We called +2348030000777').first()).toBeVisible();
  await expect(page.getByText('21 Dec 2026, 00:30').first()).toBeVisible();
  await page.goto('/');
  await expect(page.getByText('To +2348030000777 · 1m 38s')).toBeVisible();
});

test('an MDA liaison lands on their cases and is offered nothing else', async ({ page }) => {
  await signIn(page, { fullName: 'Lia Ison', role: 'AGENT', mdaName: 'Ministry of Works' });
  await page.goto('/');
  await expect(page).toHaveURL(/\/cases$/);
  await expect(page.getByText('You are signed in as the liaison for')).toBeVisible();
  const nav = page.locator('nav').first();
  await expect(nav.getByRole('link', { name: 'Cases' })).toBeVisible();
  for (const name of ['Dashboard', 'Appointments', 'Citizens & Contacts', 'Telephone Service']) await expect(nav.getByRole('link', { name })).toHaveCount(0);
});

test('the sign-in help pages do not claim what did not happen', async ({ page }) => {
  await page.goto('/forgot-password');
  await page.fill('input[type=email]', `nobody-${randomBytes(4).toString('hex')}@mda.test`);
  await page.click('button[type=submit]');
  await expect(page.getByText('If that email has an account here')).toBeVisible();
  await page.goto('/setup-account');
  await expect(page.getByText('This page opens from the link in your invitation email')).toBeVisible();
  await expect(page.locator('input[type=password]')).toHaveCount(0);
});

test('a case filed from the Registration Desk is shown to the officer who filed it', async ({ page }) => {
  await signIn(page, { role: 'ADMIN', fullName: 'Front Desk' });
  await page.goto('/crm');
  await page.getByRole('button', { name: 'Add Case Ticket' }).click();
  await page.getByLabel('Customer Name').fill('Test Caller');
  await page.getByLabel('Phone').fill('08030000001');
  await page.getByLabel('Subject').fill('Broken pipe');
  await page.getByLabel('Description').fill('Water on the road');
  await page.locator('form button[type=submit]').click();
  // It was saved, and the page stayed on "No registrations yet" without a word.
  await expect(page.getByText('Case ticket saved.')).toBeVisible();
  await expect(page.getByRole('cell', { name: /Broken pipe/ }).or(page.getByText('Broken pipe')).first()).toBeVisible();
});

test('a budget draft clears its form once saved, so a second press cannot make a second one', async ({ page }) => {
  await signIn(page, { role: 'OWNER', fullName: 'Budget Officer' });
  await page.goto('/budget');
  await page.getByLabel('Title').fill('Test Appropriation Law');
  await page.getByRole('button', { name: 'Create draft' }).click();
  await expect(page.getByText('Draft created. Import its lines next.')).toBeVisible();
  await expect(page.getByLabel('Title')).toHaveValue('');
});
