import { test, expect, Page } from '@playwright/test';

/**
 * "New callback" (owner, 23 Dec 2026): an officer books a call for a person at a set time.
 *
 * What is checked is the request that is sent and what the page then says about who will ring: an officer who believes
 * the assistant will ring, when automatic calls are off, leaves a citizen waiting.
 */
const API_URL = process.env.PLAYWRIGHT_API_URL || 'http://localhost:4000';
const PERSON = { id: 'person-1', fullName: 'Test Citizen', phoneNumber: '+2348000000000' };

let session: any;
test.beforeAll(async () => {
  const res = await fetch(`${API_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@acedemo.com', password: 'Admin@2030!' }),
  });
  if (!res.ok) throw new Error(`E2E login failed: ${res.status} ${await res.text()}`);
  session = await res.json();
});

async function open(page: Page, answer: { status?: number; json: any }, role?: string) {
  const sent: any[] = [];
  await page.addInitScript(
    ([token, user]) => {
      localStorage.setItem('ace_token', token as string);
      localStorage.setItem('ace_user', JSON.stringify(user));
    },
    [session.accessToken, { ...session.user, ...(role ? { role, isPlatformAdmin: false } : {}) }] as const,
  );
  await page.route('**/api/crm/contacts/search**', (r) =>
    r.fulfill({ json: /nobody/i.test(decodeURIComponent(r.request().url())) ? [] : [PERSON] }));
  await page.route('**/api/callbacks', (r) => {
    if (r.request().method() !== 'POST') return r.fulfill({ json: [] });
    sent.push(r.request().postDataJSON());
    return r.fulfill({ status: answer.status ?? 201, json: answer.json });
  });
  await page.goto('/callbacks');
  return sent;
}

async function fill(page: Page, update = 'Your road complaint has been sent to the Ministry of Works.') {
  await page.getByRole('button', { name: 'New callback', exact: true }).click();
  await page.getByLabel('Who should be called?').fill('Test Cit');
  await page.getByRole('button', { name: /Test Citizen/ }).click();
  await page.getByLabel(/^Date and time/).fill('2030-01-07T12:00');
  await page.getByLabel(/^What is it about/).fill('Road complaint');
  if (update) await page.getByLabel(/^What should the assistant tell them/).fill(update);
}

const booked = (over: object) => ({
  json: { id: 'cb', reference: '48213', dueAt: '2030-01-07T11:00:00.000Z', existing: false, ringsItself: true, automaticCalls: 'on', ...over },
});

test.describe('on a computer set to another time zone', () => {
  test.use({ timezoneId: 'America/New_York' });
  test('books the person for 12:00 in Plateau State, and says the assistant will ring', async ({ page }) => {
    const sent = await open(page, booked({}));
    await fill(page);
    await page.getByRole('button', { name: 'Book callback' }).click();
    const done = page.getByRole('status').filter({ hasText: '48213' });
    await expect(done).toContainText('The assistant will ring');
    await expect(done).toContainText(/12:00/);
    expect(sent).toEqual([
      {
        contactId: 'person-1', phoneNumber: '+2348000000000', reason: 'Road complaint',
        dueAt: '2030-01-07T11:00:00.000Z', update: 'Your road complaint has been sent to the Ministry of Works.',
      },
    ]);
  });
});

test('says plainly that staff must ring while automatic calls are off', async ({ page }) => {
  await open(page, booked({ ringsItself: false, automaticCalls: 'off' }));
  await fill(page);
  await page.getByRole('button', { name: 'Book callback' }).click();
  const done = page.getByRole('status').filter({ hasText: '48213' });
  await expect(done).toContainText('Automatic calls are off');
  await expect(done).toContainText('must ring');
});

test('with no message for the assistant, says a member of staff must ring', async ({ page }) => {
  const sent = await open(page, booked({ ringsItself: false }));
  await fill(page, '');
  await page.getByRole('button', { name: 'Book callback' }).click();
  await expect(page.getByRole('status').filter({ hasText: '48213' })).toContainText('no message for the assistant');
  expect(sent[0]).not.toHaveProperty('update');
});

test('a refusal is shown in the form, with what was typed kept', async ({ page }) => {
  const why = 'That is outside your contact hours. The next time we may ring is Mon, 7 Jan, 8:00 am.';
  await open(page, { status: 400, json: { message: why } });
  await fill(page);
  await page.getByRole('button', { name: 'Book callback' }).click();
  await expect(page.getByText(why)).toBeVisible();
  await expect(page.getByLabel(/^What is it about/)).toHaveValue('Road complaint');
});

test('nobody of that name: the officer is sent to add them first', async ({ page }) => {
  await open(page, booked({}));
  await page.getByRole('button', { name: 'New callback', exact: true }).click();
  await page.getByLabel('Who should be called?').fill('Nobody Here');
  await expect(page.getByRole('link', { name: 'Citizens & Contacts page' })).toHaveAttribute('href', '/crm');
  await expect(page.getByRole('button', { name: 'Book callback' })).toBeDisabled();
});

test('a member who may only look is not offered it', async ({ page }) => {
  await open(page, booked({}), 'VIEWER');
  await expect(page.getByRole('heading', { name: 'Callback Queue' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'New callback', exact: true })).toHaveCount(0);
});

for (const [name, width, height] of [['phone', 390, 844], ['laptop', 1280, 720]] as const) {
  test(`the form fits a ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await open(page, booked({}));
    await fill(page);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(over).toBeLessThanOrEqual(0);
    const box = await page.getByRole('button', { name: 'Book callback' }).boundingBox();
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
  });
}
