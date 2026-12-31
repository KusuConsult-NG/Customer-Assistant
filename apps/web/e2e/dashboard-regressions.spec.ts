import { test, expect, Page, Route } from '@playwright/test';

/**
 * Defects found in the December 2026 audit of the dashboard, one test each.
 *
 * Every API answer is faked here, so this file needs only the web server. The
 * API's own behaviour has its own tests; what is pinned below is what the
 * browser does with an answer.
 */

const API = 'http://localhost:4000';

type Answer = { status?: number; body?: unknown } | ((route: Route) => Promise<unknown> | unknown);

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const USER = { id: 'u1', email: 'officer@example.test', fullName: 'Test Officer', role: 'OWNER', organizationId: 'org1', organizationName: 'Test Agency' };

/**
 * Answers by "METHOD /path", the path matched without its query string.
 * Anything not listed gets an empty list, which every screen can render.
 */
async function open(page: Page, path: string, answers: Record<string, Answer> = {}, opts: { user?: any; signedIn?: boolean } = {}) {
  await page.route(`${API}/**`, async (route) => {
    const req = route.request();
    const key = `${req.method()} ${new URL(req.url()).pathname}`;
    const hit = Object.entries(answers).find(([k]) => k === key || (k.includes('*') && new RegExp(`^${k.replace(/\*/g, '[^/]+')}$`).test(key)));
    if (!hit) return json(route, []);
    const a = hit[1];
    if (typeof a === 'function') return a(route);
    return json(route, 'body' in a ? a.body : {}, a.status ?? 200);
  });
  if (opts.signedIn !== false) {
    await page.addInitScript((u) => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem('ace_token', 'token-1');
      localStorage.setItem('ace_refresh_token', 'refresh-1');
      localStorage.setItem('ace_user', JSON.stringify(u));
    }, opts.user ?? USER);
  }
  await page.goto(path);
}

const stored = (page: Page, key: string) => page.evaluate((k) => localStorage.getItem(k), key);
const bearer = (route: Route) => route.request().headers()['authorization'];
const envelope = (data: any[], total = data.length, limit = 50, page = 1) => ({ data, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) });

const ADA = { id: 'c-ada', fullName: 'Ada Test', phoneNumber: '+2348000000001', email: null, tags: [], createdAt: '2026-12-01T09:00:00.000Z' };
const BEN = { id: 'c-ben', fullName: 'Ben Test', phoneNumber: '+2348000000002', email: null, tags: [], createdAt: '2026-12-01T09:00:00.000Z' };

test.describe('Session', () => {
  test('a page using the api client carries on after its token is renewed', async ({ page }) => {
    const guarded = (body: unknown) => (r: Route) => (bearer(r) === 'Bearer token-2' ? json(r, body) : json(r, { message: 'Unauthorized' }, 401));
    await open(page, '/cases', {
      'GET /api/cases': guarded([{ id: 'k1', ticketNumber: 'PL-1', caseStage: 'RECEIVED', summary: 'Broken culvert' }]),
      'GET /api/cases/summary': guarded({ byStage: {}, overdue: 0, referralsAwaitingResponse: 0 }),
      'POST /api/auth/refresh': { body: { accessToken: 'token-2', refreshToken: 'refresh-2', user: USER } },
    });
    await expect(page.getByText('Broken culvert')).toBeVisible();
    await expect(page).toHaveURL(/\/cases/);
  });

  test('a refresh lost to another tab uses the token that tab stored', async ({ page }) => {
    await open(page, '/cases', {
      'GET /api/cases': (r) => (bearer(r) === 'Bearer token-other' ? json(r, [{ id: 'k1', ticketNumber: 'PL-1', caseStage: 'RECEIVED', summary: 'Broken culvert' }]) : json(r, {}, 401)),
      'GET /api/cases/summary': { body: { byStage: {}, overdue: 0, referralsAwaitingResponse: 0 } },
      'POST /api/auth/refresh': async (r) => {
        // The other tab won: its tokens are in storage and ours is spent.
        await page.evaluate(() => {
          localStorage.setItem('ace_token', 'token-other');
          localStorage.setItem('ace_refresh_token', 'refresh-other');
        });
        return json(r, { message: 'This session has been signed out.' }, 401);
      },
    });
    await expect(page.getByText('Broken culvert')).toBeVisible();
    expect(await stored(page, 'ace_refresh_token')).toBe('refresh-other');
  });

  test('a request refused late does not spend a second refresh', async ({ page }) => {
    let refreshes = 0;
    await open(page, '/cases', {
      'GET /api/cases': (r) => (bearer(r) === 'Bearer token-2' ? json(r, [{ id: 'k1', ticketNumber: 'PL-1', caseStage: 'RECEIVED', summary: 'Broken culvert' }]) : json(r, {}, 401)),
      'GET /api/cases/summary': async (r) => {
        if (bearer(r) === 'Bearer token-2') return json(r, { byStage: {}, overdue: 0, referralsAwaitingResponse: 0 });
        await new Promise((d) => setTimeout(d, 800));
        return json(r, {}, 401);
      },
      'POST /api/auth/refresh': (r) => {
        refreshes++;
        return json(r, { accessToken: `token-${refreshes + 1}`, refreshToken: `refresh-${refreshes + 1}` });
      },
    });
    await expect(page.getByText('Broken culvert')).toBeVisible();
    expect(refreshes).toBe(1);
  });

  test('a wrong password says why, on the same form', async ({ page }) => {
    await open(page, '/login', { 'POST /api/auth/login': { status: 401, body: { message: 'Invalid email or password credentials' } } }, { signedIn: false });
    await page.locator('input[type=email]').fill('officer@example.test');
    await page.locator('input[type=password]').fill('wrong-password');
    await page.locator('button[type=submit]').click();
    await expect(page.getByText('Invalid email or password credentials')).toBeVisible();
    await expect(page.locator('input[type=email]')).toHaveValue('officer@example.test');
  });

  test('a mistyped two-step code keeps the officer on the code step', async ({ page }) => {
    await open(page, '/login', {
      'POST /api/auth/login': { body: { mfaRequired: true, mfaToken: 'step' } },
      'POST /api/auth/mfa/verify': { status: 401, body: { message: 'That code is not right, or has already been used.' } },
    }, { signedIn: false });
    await page.locator('input[type=email]').fill('officer@example.test');
    await page.locator('input[type=password]').fill('right-password');
    await page.locator('button[type=submit]').click();
    await expect(page.locator('input[type=email]')).toHaveCount(0);
    await page.locator('form input').first().fill('000000');
    await page.locator('button[type=submit]').click();
    await expect(page.getByText('That code is not right, or has already been used.')).toBeVisible();
    await expect(page.locator('input[type=email]')).toHaveCount(0);
  });

  test('changing a password keeps the new tokens', async ({ page }) => {
    await open(page, '/settings', { 'POST /api/auth/change-password': { body: { message: 'ok', accessToken: 'token-new', refreshToken: 'refresh-new' } } });
    const boxes = page.locator('input[type=password]');
    await boxes.nth(0).fill('Old-password-1');
    await boxes.nth(1).fill('New-password-1');
    await boxes.nth(2).fill('New-password-1');
    await boxes.nth(2).press('Enter');
    await expect(page.getByText('Password updated successfully!')).toBeVisible();
    expect(await stored(page, 'ace_token')).toBe('token-new');
    expect(await stored(page, 'ace_refresh_token')).toBe('refresh-new');
  });

  test('the notification socket opens after signing in, without a reload', async ({ page }) => {
    const sockets: string[] = [];
    page.on('websocket', (w) => sockets.push(w.url()));
    await open(page, '/login', { 'POST /api/auth/login': { body: { accessToken: 'token-1', refreshToken: 'refresh-1', user: USER } } }, { signedIn: false });
    await page.locator('input[type=email]').fill('officer@example.test');
    await page.locator('input[type=password]').fill('right-password');
    await page.locator('button[type=submit]').click();
    await expect(page).toHaveURL('/');
    await expect.poll(() => sockets.filter((u) => u.includes(':4000')).length).toBeGreaterThan(0);
  });

  test('a viewer, who may not answer calls, is not shown a phone error', async ({ page }) => {
    await open(page, '/callbacks', { 'POST /api/telephony/browser/token': { status: 403, body: { message: 'Forbidden resource' } } }, { user: { ...USER, role: 'VIEWER' } });
    await expect(page.getByRole('heading', { name: /callback/i }).first()).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.getByText('Forbidden resource')).toHaveCount(0);
  });
});

const THREADS = [
  { id: 't-ada', channel: 'WHATSAPP', contact: ADA, isHumanHandoffActive: true, status: 'OPEN', lastMessageAt: '2026-12-20T09:00:00.000Z', messages: [{ content: 'Ada last words', sender: 'CUSTOMER', sentAt: '2026-12-20T09:00:00.000Z' }] },
  { id: 't-ben', channel: 'WHATSAPP', contact: BEN, isHumanHandoffActive: true, status: 'OPEN', lastMessageAt: '2026-12-20T08:00:00.000Z', messages: [{ content: 'Ben last words', sender: 'CUSTOMER', sentAt: '2026-12-20T08:00:00.000Z' }] },
];
const ADA_THREAD = [{ id: 'm1', sender: 'CUSTOMER', content: 'My water is off in Ada street', sentAt: '2026-12-20T09:00:00.000Z' }];

test.describe('Conversations', () => {
  test('reads the shared, withheld list and never the old WhatsApp one', async ({ page }) => {
    const asked: string[] = [];
    page.on('request', (r) => asked.push(new URL(r.url()).pathname));
    await open(page, '/conversations', { 'GET /api/conversations': { body: THREADS } });
    await expect(page.getByText('Ada Test')).toBeVisible();
    await expect(page.getByText('Ada last words')).toBeVisible();
    expect(asked).not.toContain('/api/whatsapp/conversations');
  });

  test('a list that cannot be read is not "no conversations"', async ({ page }) => {
    await open(page, '/conversations', { 'GET /api/conversations': { status: 500, body: { message: 'Database unavailable' } } });
    await expect(page.getByText('Database unavailable')).toBeVisible();
    await expect(page.getByText('No conversations yet')).toHaveCount(0);
  });

  test('one citizen’s messages and draft never appear under another', async ({ page }) => {
    await open(page, '/conversations', {
      'GET /api/conversations': { body: THREADS },
      'GET /api/conversations/t-ada/messages': { body: ADA_THREAD },
      'GET /api/conversations/t-ben/messages': { status: 500, body: { message: 'Thread could not be read' } },
      'GET /api/conversations/*/flow': { body: null },
    });
    await page.getByText('Ada Test').click();
    await expect(page.getByText('My water is off in Ada street')).toBeVisible();
    await page.getByPlaceholder('Type a WhatsApp reply...').fill('Draft for Ada');
    await page.getByText('Ben Test').click();
    await expect(page.getByText('Thread could not be read')).toBeVisible();
    await expect(page.getByText('My water is off in Ada street')).toHaveCount(0);
    await expect(page.getByPlaceholder('Type a WhatsApp reply...')).toHaveValue('');
  });

  test('a refused reply gives the reason and keeps the words', async ({ page }) => {
    await open(page, '/conversations', {
      'GET /api/conversations': { body: THREADS },
      'GET /api/conversations/t-ada/messages': { body: ADA_THREAD },
      'GET /api/conversations/*/flow': { body: null },
      'POST /api/conversations/t-ada/messages': { status: 400, body: { message: 'WhatsApp is not connected' } },
    });
    await page.getByText('Ada Test').click();
    await page.getByPlaceholder('Type a WhatsApp reply...').fill('Hello Ada');
    await page.keyboard.press('Enter');
    await expect(page.getByText('WhatsApp is not connected')).toBeVisible();
    await expect(page.getByPlaceholder('Type a WhatsApp reply...')).toHaveValue('Hello Ada');
  });
});

test.describe('Agent console', () => {
  test('replies go through the shared route and a refusal is shown', async ({ page }) => {
    const posted: string[] = [];
    page.on('request', (r) => { if (r.method() === 'POST') posted.push(new URL(r.url()).pathname); });
    await open(page, '/agent-console', {
      'GET /api/conversations': { body: THREADS },
      'GET /api/conversations/t-ada/messages': { body: ADA_THREAD },
      'POST /api/conversations/t-ada/messages': { status: 400, body: { message: 'WhatsApp is not connected' } },
      'POST /api/whatsapp/conversations/t-ada/messages': { status: 400, body: { message: 'old route' } },
    });
    await page.getByRole('button', { name: /Ada Test/ }).click();
    await page.getByPlaceholder('Type your message to customer...').fill('Hello Ada');
    await page.keyboard.press('Enter');
    await expect(page.getByText('WhatsApp is not connected')).toBeVisible();
    expect(posted).toContain('/api/conversations/t-ada/messages');
    expect(posted).not.toContain('/api/whatsapp/conversations/t-ada/messages');
  });

  test('a quick reply fills the box and sends nothing', async ({ page }) => {
    const posted: string[] = [];
    page.on('request', (r) => { if (r.method() === 'POST') posted.push(new URL(r.url()).pathname); });
    await open(page, '/agent-console', { 'GET /api/conversations': { body: THREADS }, 'GET /api/conversations/t-ada/messages': { body: ADA_THREAD } });
    await page.getByRole('button', { name: /Ada Test/ }).click();
    await page.getByRole('button', { name: /Hello, thank you for contacting us/ }).click();
    await expect(page.getByPlaceholder('Type your message to customer...')).toHaveValue(/Hello, thank you for contacting us/);
    expect(posted.filter((p) => p.endsWith('/messages'))).toEqual([]);
  });

  test('a failed refresh keeps the open thread and says so', async ({ page }) => {
    let calls = 0;
    await open(page, '/agent-console', {
      'GET /api/conversations': (r) => (++calls === 1 ? json(r, THREADS) : json(r, { message: 'Database unavailable' }, 500)),
      'GET /api/conversations/t-ada/messages': { body: ADA_THREAD },
    });
    await page.getByRole('button', { name: /Ada Test/ }).click();
    await page.getByPlaceholder('Type your message to customer...').fill('Half a reply');
    await expect(page.getByText(/Database unavailable/)).toBeVisible({ timeout: 12000 });
    await expect(page.getByText('My water is off in Ada street', { exact: true })).toBeVisible();
    await expect(page.getByPlaceholder('Type your message to customer...')).toHaveValue('Half a reply');
  });

  test('a draft does not follow the officer to the next citizen', async ({ page }) => {
    await open(page, '/agent-console', { 'GET /api/conversations': { body: THREADS } });
    await page.getByRole('button', { name: /Ada Test/ }).click();
    await page.getByPlaceholder('Type your message to customer...').fill('Draft for Ada');
    await page.getByRole('button', { name: /Ben Test/ }).click();
    await expect(page.getByPlaceholder('Type your message to customer...')).toHaveValue('');
  });
});

test.describe('Call review', () => {
  const call = (id: string, name: string, extra: any = {}) => ({
    id, startedAt: '2026-12-20T09:00:00.000Z', fromNumber: '+2348000000001', durationSeconds: 60, summary: null, reviewedAt: null,
    transcriptCorrectedAt: null, recordingPlayable: true, transcript: `heard ${name}`, transcriptCorrected: null, transcriptCorrectedBy: null, reviewedBy: null, history: [],
    caller: { id: `x-${id}`, phoneNumber: '+2348000000001', fullName: name, community: '', ward: '', lga: '', callbackNumber: '', previousLocation: null, gender: null, genderSource: null, nameNeedsCheck: false, nameSource: null },
    ...extra,
  });
  const A = call('call-a', 'Ada Test');
  const B = call('call-b', 'Ben Test');
  const base: Record<string, Answer> = {
    'GET /api/call-review/calls': { body: { data: [A, B], total: 2, unreviewed: 2 } },
    'GET /api/call-review/calls/call-a': { body: A },
    'GET /api/call-review/calls/call-b': { body: B },
    'GET /api/calls/*/recording': (r) => r.fulfill({ status: 200, contentType: 'audio/wav', body: 'RIFF' }),
  };

  test('a recording is not carried to the next call', async ({ page }) => {
    await open(page, '/call-review', base);
    await page.getByRole('button', { name: /Ada Test/ }).click();
    await page.getByRole('button', { name: 'Play Audio' }).click();
    await expect(page.locator('audio')).toHaveCount(1);
    await page.getByRole('button', { name: /Ben Test/ }).click();
    await expect(page.getByLabel('Full name')).toHaveValue('Ben Test');
    await expect(page.locator('audio')).toHaveCount(0);
  });

  test('saving one part keeps the unsaved other part', async ({ page }) => {
    await open(page, '/call-review', {
      ...base,
      'PATCH /api/call-review/calls/call-a/caller': { body: { ...A, caller: { ...A.caller, fullName: 'Ada Corrected' } } },
      'PATCH /api/call-review/calls/call-a/transcript': { body: { ...A, transcriptCorrected: 'fixed words' } },
      'POST /api/call-review/calls/call-a/reviewed': { body: { ...A, reviewedAt: '2026-12-20T10:00:00.000Z' } },
    });
    await page.getByRole('button', { name: /Ada Test/ }).click();
    const words = page.locator('textarea');
    await words.fill('fixed words');
    await page.getByLabel('Full name').fill('Ada Corrected');
    await page.getByRole('button', { name: 'Save caller details' }).click();
    await expect(page.getByText('Caller details: saved.')).toBeVisible();
    await expect(words).toHaveValue('fixed words');
    await page.getByRole('button', { name: 'Mark as reviewed' }).click();
    await expect(page.getByText('Review: saved.')).toBeVisible();
    await expect(words).toHaveValue('fixed words');
    await page.getByLabel('Ward').fill('Naraguta');
    await page.getByRole('button', { name: 'Save corrected transcript' }).click();
    await expect(page.getByText('Transcript: saved.')).toBeVisible();
    await expect(page.getByLabel('Ward')).toHaveValue('Naraguta');
  });
});

test.describe('Call review: missed names', () => {
  test('a name the caller gave and nobody saved is listed, filled in, and saved only when staff press save', async ({ page }) => {
    const caller = { id: 'x', phoneNumber: '+2348000000001', fullName: 'Caller (···0001)', community: '', ward: '', lga: '', callbackNumber: '', previousLocation: null, gender: null, genderSource: null, nameNeedsCheck: false, nameSource: null };
    const row = {
      id: 'call-m', startedAt: '2026-12-30T09:00:00.000Z', citizenNumber: '+2348000000001', direction: 'INBOUND', durationSeconds: 60, summary: null, reviewedAt: null, transcriptCorrectedAt: null,
      recordingPlayable: true, transcript: 'Customer: This is Ada Test speaking.', transcriptCorrected: null, transcriptCorrectedBy: null, reviewedBy: null, history: [], caller, saidName: 'Ada Test',
    };
    const saved: any[] = [];
    const asked: string[] = [];
    await open(page, '/call-review', {
      'GET /api/call-review/calls': (r) => {
        asked.push(new URL(r.request().url()).searchParams.get('filter') ?? '');
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [row], total: 1, unreviewed: 1, missedNames: 1 }) });
      },
      'GET /api/call-review/calls/call-m': { body: row },
      'PATCH /api/call-review/calls/call-m/caller': (r) => {
        saved.push(r.request().postDataJSON());
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...row, saidName: null, caller: { ...caller, fullName: 'Ada Tested' } }) });
      },
    });
    await page.getByRole('button', { name: 'Missed names (1)' }).click();
    await expect.poll(() => asked.at(-1)).toBe('missed-names');
    await page.getByRole('button', { name: /Said their name: Ada Test/ }).click();
    await expect(page.getByLabel('Full name')).toHaveValue('Ada Test');
    await expect(page.getByText(/No name was saved for this caller/)).toBeVisible();
    expect(saved).toEqual([]);
    await page.getByLabel('Full name').fill('Ada Tested');
    await page.getByRole('button', { name: 'Save and confirm the name' }).click();
    await expect(page.getByText('Caller details: saved.')).toBeVisible();
    expect(saved).toEqual([{ fullName: 'Ada Tested' }]);
    await expect(page.getByText(/No name was saved for this caller/)).toHaveCount(0);
  });
});

test.describe('Cases', () => {
  const kase = (id: string, summary: string) => ({ id, ticketNumber: id, caseStage: 'RECEIVED', summary, description: 'd', contact: ADA, referrals: [], events: [] });
  test('text typed for one case is not left on the next', async ({ page }) => {
    await open(page, '/cases', {
      'GET /api/cases': { body: [kase('PL-1', 'Broken culvert'), kase('PL-2', 'No water')] },
      'GET /api/cases/summary': { body: { byStage: {}, overdue: 0, referralsAwaitingResponse: 0 } },
      'GET /api/cases/PL-1': { body: kase('PL-1', 'Broken culvert') },
      'GET /api/cases/PL-2': { body: kase('PL-2', 'No water') },
    });
    await page.getByRole('button', { name: /Broken culvert/ }).click();
    await page.getByPlaceholder('MDA name').fill('Ministry of Works');
    await page.getByPlaceholder('Add an internal note').fill('About the culvert');
    await page.getByRole('button', { name: /No water/ }).click();
    await expect(page.getByRole('heading', { name: 'No water' })).toBeVisible();
    await expect(page.getByPlaceholder('MDA name')).toHaveValue('');
    await expect(page.getByPlaceholder('Add an internal note')).toHaveValue('');
  });
});

test.describe('Citizens and contacts', () => {
  const contacts = (rows: any[], total = rows.length): Answer => ({ body: envelope(rows, total) });

  test('the History tab loads', async ({ page }) => {
    await open(page, '/crm', {
      'GET /api/crm/contacts': contacts([ADA]),
      'GET /api/crm/contacts/c-ada/timeline': { body: { timeline: [{ id: 'e1', title: 'Called about water', timestamp: '2026-12-01T09:00:00.000Z' }], healthScore: 40 } },
    });
    await page.getByRole('button', { name: /All Contacts/ }).click();
    await page.getByRole('button', { name: 'View Profile' }).click();
    await page.getByRole('button', { name: 'History' }).click();
    await expect(page.getByText('Called about water')).toBeVisible();
  });

  test('a ticket from a profile is filed under that citizen', async ({ page }) => {
    let ticket: any = null;
    let contactPosts = 0;
    await open(page, '/crm', {
      'GET /api/crm/contacts': contacts([ADA]),
      'POST /api/crm/contacts': (r) => { contactPosts++; return json(r, { message: 'exists' }, 409); },
      'POST /api/crm/tickets': (r) => { ticket = r.request().postDataJSON(); return json(r, { id: 'tk1' }, 201); },
    });
    await page.getByRole('button', { name: /All Contacts/ }).click();
    await page.getByRole('button', { name: 'View Profile' }).click();
    await page.getByRole('button', { name: 'Ticket', exact: true }).click();
    await page.getByPlaceholder('Brief issue summary').fill('No water');
    await page.getByRole('button', { name: 'Create Ticket' }).click();
    await expect.poll(() => ticket?.contactId).toBe('c-ada');
    expect(contactPosts).toBe(0);
  });

  test('a number already on file is used, and named', async ({ page }) => {
    let lead: any = null;
    await open(page, '/crm', {
      'POST /api/crm/contacts': { status: 409, body: { message: 'A contact with the phone number already exists in this organization.' } },
      'GET /api/crm/contacts/search': { body: [ADA] },
      'POST /api/crm/leads': (r) => { lead = r.request().postDataJSON(); return json(r, { id: 'l1' }, 201); },
    });
    await page.getByRole('button', { name: /Prospects/ }).click();
    await page.getByRole('button', { name: 'Add Inquiry' }).click();
    await page.getByPlaceholder('e.g. Amaka Osei').fill('Someone');
    await page.getByPlaceholder('+2348031234567').fill('08000000001');
    await page.getByRole('button', { name: 'Save Lead' }).click();
    await expect.poll(() => lead?.contactId).toBe('c-ada');
    await expect(page.getByText(/already on file as Ada Test/)).toBeVisible();
  });

  test('a deal starts at a stage the database has, and refusals keep their reason', async ({ page }) => {
    let deal: any = null;
    await open(page, '/crm', {
      'POST /api/crm/contacts': { status: 201, body: ADA },
      'POST /api/crm/deals': (r) => { deal = r.request().postDataJSON(); return json(r, { message: 'Deal amount must be a positive number.' }, 400); },
    });
    await page.getByRole('button', { name: /Service Requests/ }).click();
    await page.getByRole('button', { name: 'Add Programme Record' }).click();
    await page.getByPlaceholder('e.g. Premium Service Contract').fill('Culvert');
    await page.getByPlaceholder('Full name').fill('Ada Test');
    await page.getByPlaceholder('+234...').fill('08000000001');
    await expect(page.locator('form select option')).toHaveText(['DISCOVERY', 'PROPOSAL', 'NEGOTIATION', 'CLOSED WON', 'CLOSED LOST']);
    await page.getByRole('button', { name: 'Create Deal' }).click();
    await expect(page.getByText('Deal amount must be a positive number.')).toBeVisible();
    expect(deal.stage).toBe('DISCOVERY');
  });

  test('lists count everything held and page through it', async ({ page }) => {
    const ticket = (n: number) => ({ id: `t${n}`, subject: `Ticket number ${n}`, description: 'd', status: 'PENDING_CUSTOMER', priority: 'LOW', contact: ADA, createdAt: '2026-12-01T09:00:00.000Z' });
    await open(page, '/crm', {
      'GET /api/crm/tickets': (r) => {
        const p = Number(new URL(r.request().url()).searchParams.get('page') ?? 1);
        return json(r, envelope([ticket(p)], 120, 50, p));
      },
    });
    const tab = page.getByRole('button', { name: /Citizen Cases/ });
    await expect(tab).toContainText('120');
    await tab.click();
    await expect(page.getByText('Ticket number 1')).toBeVisible();
    await expect(page.locator('tbody select')).toHaveValue('PENDING_CUSTOMER');
    await page.getByRole('button', { name: 'Next' }).click();
    await expect(page.getByText('Ticket number 2')).toBeVisible();
    await expect(page.getByText(/Page 2 of 3/)).toBeVisible();
  });

  test('ordinary contacts are never offered for registration approval', async ({ page }) => {
    await open(page, '/crm', { 'GET /api/crm/contacts': contacts([ADA, BEN], 240) });
    await expect(page.getByText(/2 of 240/)).toBeVisible();
    await expect(page.getByRole('button', { name: /Approve/ })).toHaveCount(0);
    await expect(page.getByText('Ada Test')).toHaveCount(0);
  });

  test('an approved registration stops showing as pending', async ({ page }) => {
    let approved = false;
    await open(page, '/crm', {
      'GET /api/crm/contacts': (r) => json(r, envelope([{ ...ADA, tags: [approved ? 'enrolled-active' : 'enrollment-pending'] }])),
      'POST /api/crm/contacts/c-ada/approve-enrollee': (r) => { approved = true; return json(r, { policyId: 'REF/1' }); },
    });
    await page.getByRole('button', { name: /Approve/ }).click();
    await expect(page.getByText('Enrolled Active')).toBeVisible();
    await expect(page.getByText('Pending Verification')).toHaveCount(0);
  });

  test('a new contact appears in the table without a reload', async ({ page }) => {
    let added = false;
    await open(page, '/crm', {
      'GET /api/crm/contacts': (r) => json(r, envelope(added ? [ADA, BEN] : [ADA])),
      'POST /api/crm/contacts': (r) => { added = true; return json(r, BEN, 201); },
    });
    await page.getByRole('button', { name: /All Contacts/ }).click();
    await expect(page.getByRole('cell', { name: /Ada Test/ })).toBeVisible();
    await page.getByRole('button', { name: 'Add Citizen' }).click();
    await page.getByPlaceholder('e.g. Emeka Okafor').fill('Ben Test');
    await page.getByPlaceholder('+2348031234567').fill('08000000002');
    await page.getByRole('button', { name: 'Save Contact' }).click();
    await expect(page.getByRole('cell', { name: /Ben Test/ })).toBeVisible();
  });

  test('contacts that cannot be read are an error, and Try again tries again', async ({ page }) => {
    let broken = true;
    await open(page, '/crm', { 'GET /api/crm/contacts': (r) => (broken ? json(r, { message: 'Database unavailable' }, 500) : json(r, envelope([ADA]))) });
    await page.getByRole('button', { name: /All Contacts/ }).click();
    await expect(page.getByText('Database unavailable')).toBeVisible();
    await expect(page.getByText('No contacts yet')).toHaveCount(0);
    broken = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('cell', { name: /Ada Test/ })).toBeVisible();
  });

  test('a digital card never runs a script, on screen or in print', async ({ page, context }) => {
    const html = `<!DOCTYPE html><html><body><p>Card for Ada</p>
      <img src="x" onerror="try{(window.opener||window.parent).localStorage.setItem('hacked','1')}catch(e){}">
      <script>try{(window.opener||window.parent).localStorage.setItem('hacked','1')}catch(e){}</script></body></html>`;
    await open(page, '/crm', {
      'GET /api/crm/contacts': contacts([{ ...ADA, tags: ['enrolled-active'] }]),
      'GET /api/crm/contacts/c-ada/digital-card': { body: { html } },
    });
    await page.getByRole('button', { name: /View Digital ID/ }).click();
    const frame = page.locator('iframe[title="Digital Identity Card"]');
    await expect(frame.contentFrame().getByText('Card for Ada')).toBeVisible();
    await expect(frame).toHaveAttribute('sandbox', '');
    expect(await stored(page, 'hacked')).toBeNull();

    await page.getByRole('button', { name: /Print/ }).click();
    await page.waitForTimeout(700);
    expect(await stored(page, 'hacked')).toBeNull();
    expect(context.pages()).toHaveLength(1);
  });
});

test.describe('Settings', () => {
  const org = (extra: any = {}) => ({ id: 'org1', name: 'Test Agency', telephonyConfigs: [], whatsAppConfigs: [], users: [], ...extra });

  test('an invitation that was not emailed says so and gives the link', async ({ page }) => {
    await open(page, '/settings', {
      'GET /api/organizations/me': { body: org() },
      'POST /api/organizations/members': { status: 201, body: { id: 'u2', email: 'new@example.test', emailDelivered: false, deliveryProblem: 'No email provider is configured.', inviteUrl: 'http://localhost:3000/setup-account?token=abc' } },
    });
    await page.getByRole('button', { name: 'Team Members' }).click();
    await page.getByRole('button', { name: /Invite/ }).first().click();
    await page.locator('form input[type=email]').fill('new@example.test');
    await page.locator('form input[type=text]').first().fill('New Officer');
    await page.locator('form button[type=submit]').click();
    await expect(page.getByText(/No email provider is configured\./)).toBeVisible();
    await expect(page.getByLabel('Setup link')).toHaveValue('http://localhost:3000/setup-account?token=abc');
    await expect(page.getByText('Team member invited successfully!')).toHaveCount(0);
  });

  test('after removing a voice line the form shows the line that is left', async ({ page }) => {
    let removed = false;
    const one = { id: 'line-1', provider: 'TWILIO', phoneNumber: '+2340000000001' };
    const two = { id: 'line-2', provider: 'TELNYX', phoneNumber: '+2340000000002' };
    await open(page, '/settings', {
      'GET /api/organizations/me': (r) => json(r, org({ telephonyConfigs: removed ? [two] : [one, two] })),
      'DELETE /api/organizations/telephony-config/line-1': (r) => { removed = true; return json(r, { note: 'Line removed.' }); },
    });
    await page.getByRole('button', { name: 'Voice / Telephony' }).click();
    await expect(page.getByLabel('Phone Number')).toHaveValue('+2340000000001');
    page.once('dialog', (d) => d.accept());
    await page.getByRole('button', { name: 'Remove this line' }).click();
    await expect(page.getByLabel('Phone Number')).toHaveValue('+2340000000002');
    await expect(page.getByLabel('Provider')).toHaveValue('TELNYX');
  });

  test('white label offers nothing it does not save', async ({ page }) => {
    let saved: any = null;
    await open(page, '/white-label', {
      'GET /api/organizations/me': { body: org() },
      'PATCH /api/organizations/settings': (r) => { saved = r.request().postDataJSON(); return json(r, {}); },
    });
    await expect(page.getByText('Webhook Subscriptions')).toBeVisible();
    await expect(page.locator('input[type=color], input[type=file]')).toHaveCount(0);
    await page.getByRole('button', { name: /Save/ }).first().click();
    await expect.poll(() => saved).toEqual({ name: 'Test Agency' });
  });
});

test.describe('Broadcasts', () => {
  for (const [name, result, expected] of [
    ['none delivered', { status: 'FAILED', sentCount: 0, failedCount: 2, errors: ['Template does not exist'] }, /not delivered to anyone/],
    ['some delivered', { status: 'PARTIAL', sentCount: 1, failedCount: 1, errors: ['Template does not exist'] }, /sent to 1 of 2/],
  ] as const) {
    test(`a broadcast with ${name} is not called a success`, async ({ page }) => {
      await open(page, '/broadcasts', {
        'GET /api/whatsapp/templates': { body: [{ id: 'tp1', name: 'notice', status: 'APPROVED', category: 'UTILITY', language: 'en', bodyText: 'Hello' }] },
        'POST /api/whatsapp/broadcasts/send': { status: 201, body: { name: 'December', ...result } },
      });
      await page.getByRole('button', { name: /New Broadcast|Broadcast Campaign|Launch|Send Broadcast/i }).first().click();
      const form = page.locator('form');
      await form.locator('input[type=text]').first().fill('December');
      await form.locator('select').first().selectOption('tp1');
      const all = form.locator('input[type=checkbox]');
      if (await all.count()) { if (await all.first().isChecked()) await all.first().uncheck(); }
      await form.locator('textarea').first().fill('+2348000000001\n+2348000000002');
      await form.locator('button[type=submit]').click();
      await expect(page.getByText(expected)).toBeVisible();
      await expect(page.getByText(/Template does not exist/)).toBeVisible();
      await expect(page.getByText(/dispatched successfully/)).toHaveCount(0);
    });
  }
});

test.describe('Appointments', () => {
  // A browser far from Lagos: the diary is the agency's, not the laptop's.
  test.use({ timezoneId: 'America/New_York' });

  const booking = (id: string, service: string, startTime: string, status = 'CONFIRMED') => ({ id, reference: '48213', contactId: ADA.id, contact: ADA, serviceName: service, startTime, staffName: null, notes: null, status });
  const answers = (over: Record<string, Answer> = {}): Record<string, Answer> => ({
    'GET /api/scheduling/bookings': { body: [
      // Mon 4 Jan 2027, 08:00 in Lagos: 02:00 in New York.
      booking('b1', 'Early visit', '2027-01-04T07:00:00.000Z'),
      booking('b2', 'Next week visit', '2027-01-11T09:00:00.000Z'),
      booking('b3', 'Cancelled visit', '2027-01-05T09:00:00.000Z', 'CANCELLED'),
    ] },
    'GET /api/scheduling/reservations': { body: [{ id: 'r1', contactId: BEN.id, contact: BEN, partySize: 2, reservationTime: '2027-01-06T09:00:00.000Z', tableOrRoomNumber: null, specialRequests: null, status: 'CONFIRMED' }] },
    'GET /api/crm/contacts': { body: envelope([ADA]) },
    ...over,
  });

  test('the panels show only what is stored', async ({ page }) => {
    await open(page, '/scheduling', answers());
    await page.getByRole('row', { name: /Early visit/ }).click();
    await expect(page.getByText('Booking Inspector')).toBeVisible();
    for (const invented of ['WhatsApp AI Engine', /98\.4%/, 'Synced to Google Calendar', 'Booking Confirmed by AI Orchestrator', 'Customer Confirmation Notification Sent', /PASSED/])
      await expect(page.getByText(invented)).toHaveCount(0);
    // Said to be West Africa Time, so it must be.
    await expect(page.getByText(/4 Jan 2027, 08:00/).last()).toBeVisible();
    await page.reload();
    await page.getByRole('button', { name: /Reservations \(/ }).click();
    await page.getByRole('row', { name: /Ben Test/ }).click();
    await expect(page.getByText('Reservation Inspector')).toBeVisible();
    for (const invented of ['Voice AI Telephony Call', /Capacity OK/, 'Not Required']) await expect(page.getByText(invented)).toHaveCount(0);
  });

  test('the calendar shows one week, in Lagos time', async ({ page }) => {
    let created: any = null;
    await page.clock.setFixedTime(new Date('2027-01-05T11:30:00.000Z')); // Tuesday, 12:30 in Lagos
    await open(page, '/scheduling', answers({ 'POST /api/scheduling/bookings': (r) => { created = r.request().postDataJSON(); return json(r, { id: 'new' }, 201); } }));
    await page.getByRole('button', { name: 'Calendar Grid' }).click();

    const monday = page.getByRole('row', { name: /^Monday/ });
    const eight = await page.getByRole('columnheader').allInnerTexts().then((h) => h.findIndex((t) => t.startsWith('8:00')));
    expect(eight).toBeGreaterThan(0);
    await expect(monday.getByRole('cell').nth(eight)).toContainText('Early visit');
    await expect(page.getByText('Next week visit')).toHaveCount(0);
    await expect(page.getByText('Cancelled visit')).toHaveCount(0);

    // Monday is over: nothing to book there. Wednesday 10:00 holds a reservation, 9:00 is free.
    await expect(page.getByRole('button', { name: 'Book Monday 9:00 AM' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Book Wednesday 9:00 AM' }).click();
    await expect(page.getByLabel('Date & Time')).toHaveValue('2027-01-06T09:00');
    await page.locator('#booking-contact').selectOption('c-ada');
    await page.getByRole('button', { name: /Confirm & Create/ }).click();
    await expect.poll(() => created?.startTime).toBe('2027-01-06T08:00:00.000Z');

    await page.getByRole('button', { name: 'Next week' }).click();
    await expect(page.getByText('Next week visit')).toBeVisible();
    await expect(page.getByText('Early visit')).toHaveCount(0);
  });
});

test.describe('Knowledge and workflows', () => {
  test('pasted text that is refused says why and is not lost', async ({ page }) => {
    await open(page, '/knowledge', { 'POST /api/knowledge/documents': { status: 403, body: { message: 'Only an administrator can add knowledge.' } } });
    await page.getByRole('button', { name: 'Paste Text' }).first().click();
    await page.getByPlaceholder('e.g. Return Policy, Product Details').fill('Water board');
    await page.getByPlaceholder('Paste text content here...').fill('Opening hours');
    await page.getByRole('button', { name: 'Index Content' }).click();
    await expect(page.getByText(/Only an administrator can add knowledge\./)).toBeVisible();
    await expect(page.getByPlaceholder('Paste text content here...')).toHaveValue('Opening hours');
  });

  test('unsaved workflow edits are not dropped without asking', async ({ page }) => {
    const wf = (id: string, name: string) => ({
      id, name, triggerType: 'MESSAGE_RECEIVED', isActive: false, runs: [], edges: [],
      nodes: [
        { id: 'n1', kind: 'TRIGGER', label: 'Message received' },
        { id: 'n2', kind: 'DELAY', label: `First step ${id}`, config: { minutes: 5 } },
        { id: 'n3', kind: 'DELAY', label: `Second step ${id}`, config: { minutes: 9 } },
      ],
    });
    await open(page, '/workflows', {
      'GET /api/workflows': { body: [wf('w1', 'Flow one'), wf('w2', 'Flow two')] },
      'GET /api/workflows/w1': { body: wf('w1', 'Flow one') },
      'GET /api/workflows/w2': { body: wf('w2', 'Flow two') },
      'GET /api/workflows/capabilities': { body: { actions: [], operators: [], triggers: [] } },
    });
    await expect(page.getByRole('heading', { name: 'First step w1' })).toBeVisible();
    await page.getByTitle(/down/i).first().click();
    let asked = 0;
    page.on('dialog', (d) => { asked++; return asked === 1 ? d.dismiss() : d.accept(); });
    await page.getByText('Flow two').first().click();
    await expect.poll(() => asked).toBe(1);
    await expect(page.getByRole('heading', { name: 'First step w1' })).toBeVisible();
    await page.getByText('Flow two').first().click();
    await expect(page.getByRole('heading', { name: 'First step w2' })).toBeVisible();
  });
});

test('a published project can be withdrawn, with a reason', async ({ page }) => {
  let sent: any = null;
  const project = { id: 'p1', name: 'Test road', responsibleMda: 'Works', status: 'ONGOING', publicationStatus: 'APPROVED', _count: { observations: 0 } };
  await open(page, '/budget', {
    'GET /api/budget/projects': { body: [project] },
    'POST /api/budget/projects/p1/withdraw': (r) => { sent = r.request().postDataJSON(); return json(r, { ...project, publicationStatus: 'WITHDRAWN' }); },
  });
  await page.getByRole('tab', { name: /project/i }).or(page.getByRole('button', { name: /^projects/i })).first().click();
  page.on('dialog', (d) => d.accept('Wrong location'));
  await page.getByRole('button', { name: 'Withdraw' }).click();
  await expect.poll(() => sent?.reason).toBe('Wrong location');
  await expect(page.getByText(/Withdrawn\. The assistant/)).toBeVisible();
});

test('nobody is offered an account from outside', async ({ page }) => {
  await open(page, '/register', {}, { signedIn: false });
  await expect(page.getByRole('heading', { name: 'Accounts are by invitation' })).toBeVisible();
  await expect(page.locator('input')).toHaveCount(0);
  await page.getByRole('link', { name: 'Go to sign in' }).click();
  await expect(page).toHaveURL(/\/login/);
});
