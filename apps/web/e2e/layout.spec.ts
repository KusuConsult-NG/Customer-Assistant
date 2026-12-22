import { test, expect, Page } from '@playwright/test';

/**
 * Every page fits the screen an officer actually uses.
 *
 * Found 22 Dec 2026 on the callback queue: with one real callback in it, the
 * reason was squeezed into a strip one word wide, "Take it" and everything
 * after it was cut off, and nothing could be scrolled to reach them. No test
 * looked at a page with real-length content in it.
 *
 * What fails here:
 *  - a control or a word cut off by a box that cannot be scrolled
 *  - a long text squeezed into a thin strip
 *  - a short button label broken over two lines
 *  - a page wider than the screen
 */

const API_URL = process.env.PLAYWRIGHT_API_URL || 'http://localhost:4000';

const ROUTES = [
  '/', '/analytics', '/crm', '/conversations', '/agent-console', '/knowledge', '/workflows', '/broadcasts',
  '/telephony', '/call-review', '/scheduling', '/callbacks', '/cases', '/budget', '/agent-provisioning',
  '/services', '/white-label', '/settings', '/platform', '/system-health',
];

const LONG =
  'Caller accepted a callback for the exact statewide counts of new secondary schools built and secondary school teachers recruited. ' +
  'Also requests the actual 2026 collections broken down by PAYE and non-PAYE taxes, and exact counts of new secondary schools built.';

const CALLBACKS = (['PENDING', 'DUE', 'FAILED', 'COMPLETED', 'IN_PROGRESS'] as const).map((status, i) => ({
  id: `cb-${i}`, reference: String(93450 + i), phoneNumber: '+2348000000000', reason: LONG,
  promisedText: 'No time promised', dueAt: new Date(Date.now() + (i - 2) * 86_400_000).toISOString(), status,
  attempts: i, maxAttempts: 3, failureReason: i === 2 ? 'The carrier never reported what happened to this call.' : null,
  overdue: i < 2, escalated: i === 0, preferredTime: 'Friday by 2 PM', updateNote: i === 1 ? LONG : null, noUpdateCalls: i,
  assignedUser: null, attemptLog: [{ id: 'a', outcome: 'NO_ANSWER', via: 'OWN_PHONE', note: null, createdAt: new Date().toISOString() }],
  contact: { id: 'c', fullName: 'Test Caller Oluwaseunfunmi-Alexandrovich', phoneNumber: '+2348000000000' },
}));

// ElevenLabs' refusal, as the API passes it on: one unbroken run of JSON. It ran
// off a phone's screen, and only where ElevenLabs could be reached to refuse.
const REFUSED =
  'ElevenLabs rejected the agent status (HTTP 401): ' +
  '{"detail":{"type":"authentication_error","code":"invalid_api_key","message":"Invalid_API_key","status":"invalid_api_key","request_id":"0123456789abcdef0123456789abcdef"}}';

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

async function open(page: Page) {
  await page.addInitScript(
    ([token, user]) => {
      localStorage.setItem('ace_token', token as string);
      localStorage.setItem('ace_user', JSON.stringify(user));
    },
    [session.accessToken, session.user] as const
  );
  await page.route('**/api/callbacks', (r) => r.fulfill({ json: CALLBACKS }));
  await page.route('**/api/agent-provisioning/**', (r) => r.fulfill({ status: 400, json: { message: REFUSED } }));
}

/** Runs in the page. Returns what does not fit, in words. */
const MEASURE = () => {
  const out: string[] = [];
  const words = (e: Element) => ((e as HTMLElement).innerText || e.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 50);
  const seen = (e: Element) => {
    const r = e.getBoundingClientRect();
    const s = getComputedStyle(e);
    // Off-screen on purpose: the closed phone menu, and text only for screen readers.
    return r.width > 1 && r.height > 1 && r.right > 0 && s.visibility !== 'hidden' && +s.opacity > 0;
  };
  if (document.documentElement.scrollWidth > innerWidth + 4) out.push(`the page is ${document.documentElement.scrollWidth - innerWidth}px wider than the screen`);

  for (const e of Array.from(document.querySelectorAll('button,select,input,a,td,th,p,span,h1,h2,h3,label,div'))) {
    if (!seen(e) || !words(e)) continue;
    if (e.tagName === 'DIV' && !Array.from(e.childNodes).some((n) => n.nodeType === 3 && n.textContent!.trim())) continue;
    const r = e.getBoundingClientRect();
    for (let p = e.parentElement; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      // A table that scrolls sideways is fine. The whole page doing it is not.
      const wholePage = p === document.body || p.tagName === 'MAIN';
      if (!wholePage && /auto|scroll/.test(s.overflowX)) break;
      if (!/hidden|clip|auto|scroll/.test(s.overflowX) || s.textOverflow === 'ellipsis') continue;
      const box = p.getBoundingClientRect();
      if (box.width > 2 && r.right > box.right + 4) out.push(`cut off by ${Math.round(r.right - box.right)}px: "${words(e)}"`);
      break;
    }
  }
  for (const e of Array.from(document.querySelectorAll('td,p,div,span,button,a'))) {
    if (!seen(e)) continue;
    const own = Array.from(e.childNodes).filter((n) => n.nodeType === 3 && n.textContent!.trim());
    if (!own.length) continue;
    const text = own.map((n) => n.textContent).join('').trim();
    const tops = new Set<number>();
    for (const n of own) {
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const q of Array.from(range.getClientRects())) if (q.width > 1) tops.add(Math.round(q.top / 6));
    }
    if (text.length > 60 && tops.size >= 8 && e.getBoundingClientRect().width < 170) out.push(`squeezed into ${tops.size} lines: "${words(e)}"`);
    if (e.tagName === 'BUTTON' && text.length < 26 && tops.size > 1) out.push(`button on ${tops.size} lines: "${words(e)}"`);
  }
  return Array.from(new Set(out));
};

for (const [name, viewport] of [['laptop', { width: 1280, height: 720 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`every page fits a ${name}`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize(viewport);
    await open(page);
    const found: string[] = [];
    for (const route of ROUTES) {
      await page.goto(route, { waitUntil: 'networkidle' });
      await page.waitForTimeout(500);
      for (const f of await page.evaluate(MEASURE)) found.push(`  ${route}  ${f}`);
    }
    expect(found.length, `Does not fit a ${name}:\n${found.join('\n')}`).toBe(0);
  });
}

test('every action on a callback can be reached on a laptop', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await open(page);
  await page.goto('/callbacks');
  const row = page.locator('[data-callback-row="93450"]');
  for (const label of ['Call now', 'Add update', 'Take it', 'Reschedule', 'Mark done', 'Cancel']) {
    const box = await row.getByRole('button', { name: label, exact: true }).boundingBox();
    expect(box, label).not.toBeNull();
    expect(box!.x + box!.width, `${label} runs off the screen`).toBeLessThanOrEqual(1280);
  }
});

test('Analytics is light until the officer chooses dark, and follows the switch at once', async ({ page }) => {
  await open(page); // no theme saved, as on a first visit
  await page.goto('/analytics');
  const card = page.locator('section[aria-labelledby="standards"]');
  await expect(card).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await page.getByTitle('Switch to Dark Mode').click();
  await expect(card).not.toHaveCSS('background-color', 'rgb(255, 255, 255)');
});
