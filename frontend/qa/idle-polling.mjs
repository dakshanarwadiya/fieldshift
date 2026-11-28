import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const order = { id: 'WO-1500', title: 'Check the fixture tablet', site: 'Test depot', area: 'Pune',
  asset: 'Tablet', priority: 'normal', assignee: 'Mira Shah', status: 'assigned', version: 1,
  description: 'Verify the test device.', notes: [] };

async function visibility(page, hidden) {
  // Headless Chromium keeps both Playwright tabs visible. Exercise the same
  // visibility API/event pair a real minimized window sends to the app.
  await page.evaluate(hidden => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

export async function verifyIdlePolling(browser, baseURL) {
  const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
  const board = { office_id: randomUUID(), technicians: ['Mira Shah'], orders: [order] };
  try {
    const page = await context.newPage();
    await page.clock.install();
    await page.addInitScript(() => {
      const original = window.fetch.bind(window);
      window.qaBoardReads = 0;
      window.fetch = (...args) => {
        if (args[0] === '/api/orders' && args[1]?.method === 'GET') window.qaBoardReads++;
        return original(...args);
      };
    });
    const reads = () => page.evaluate(() => window.qaBoardReads);
    let attempts = 0;
    await page.route('**/api/orders', route => {
      return route.fulfill({ json: board });
    });
    await page.route('**/completion', route => {
      attempts++;
      if (attempts === 1) return route.fulfill({ status: 503, json: { detail: 'Transient failure' } });
      const { operation_id, author, note } = route.request().postDataJSON();
      board.orders = [{ ...order, status: 'completed', version: 2,
        notes: [{ operation_id, author, text: note, state: 'applied', created_at: new Date().toISOString() }] }];
      return route.fulfill({ json: { outcome: 'applied', order: board.orders[0] } });
    });
    const online = page.locator('.top-status').filter({ hasText: 'Online' });
    await page.goto('/');
    await online.waitFor();
    const first = await reads();
    assert.ok(first >= 1);
    await page.clock.setSystemTime(new Date(Date.now() + 120000));
    await page.clock.fastForward(60000);
    assert.equal(await reads(), first, 'An idle visible tab must leave the board asleep');
    await Promise.all([page.waitForResponse('**/api/orders'), page.keyboard.press('Shift')]);
    await online.waitFor();
    await visibility(page, true);
    const hidden = await reads();
    await page.clock.fastForward(60000);
    assert.equal(await reads(), hidden, 'A hidden tab without pending work must not poll');
    await Promise.all([page.waitForResponse('**/api/orders'), visibility(page, false)]);
    await online.waitFor();

    await context.setOffline(true);
    await page.getByText('Working offline', { exact: true }).waitFor();
    await page.getByLabel('Completion note').fill('Queued before minimizing the tab.');
    await page.getByRole('button', { name: 'Save completion' }).click();
    await page.locator('.pending-event').waitFor();
    await visibility(page, true);
    await Promise.all([page.waitForResponse(r => r.status() === 503), context.setOffline(false)]);
    await online.waitFor();
    await Promise.all([page.waitForResponse(r => r.url().endsWith('/completion') && r.status() === 200),
      page.clock.fastForward(16000)]);
    await page.getByText('Completion recorded', { exact: true }).waitFor();
    await online.waitFor();
    assert.equal(attempts, 2);
    const finished = await reads();
    await page.clock.fastForward(120000);
    assert.equal(await reads(), finished, 'The hidden tab must stop again after the receipt');
    console.log('PASS Hidden and idle tabs stopped polling, activity resumed refresh, and hidden pending work retried once.');
  } finally { await context.close(); }
  await verifyFirstVisitor(browser, baseURL);
}

async function verifyFirstVisitor(browser, baseURL) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const gate = Promise.withResolvers();
  const firstRequest = Promise.withResolvers();
  const cookies = [];
  try {
    // Intercept this loopback HTTPS origin locally. Hold the initial response
    // until the other tab is waiting to load its board, then issue the cookie.
    await context.route('https://fieldshift.localhost/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/orders') {
        cookies.push(await route.request().headerValue('cookie'));
        if (cookies.length === 1) { firstRequest.resolve(); await gate.promise; }
        return route.fulfill({
          headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'qa_visitor=first; Path=/; HttpOnly; Secure; SameSite=Lax' },
          body: JSON.stringify({ office_id: '18c6c4ea-a2a6-42fa-9814-b75328bb6390', technicians: ['Mira Shah'], orders: [order] }),
        });
      }
      const file = await context.request.get(new URL(url.pathname + url.search, baseURL).href);
      return route.fulfill({ response: file });
    });
    const tabs = await Promise.all([context.newPage(), context.newPage()]);
    const firstRead = tabs.map(tab => tab.waitForRequest('**/api/orders', { timeout: 5000 }));
    await Promise.all(tabs.map(tab => tab.goto('https://fieldshift.localhost/', { waitUntil: 'domcontentloaded' })));
    await tabs[0].waitForFunction(async () => (await navigator.locks.query()).pending.some(lock =>
      lock.name === 'fieldshift-first-board'), undefined, { timeout: 5000 });
    await Promise.race(firstRead);
    await firstRequest.promise;
    assert.deepEqual(cookies, [null]);
    gate.resolve();
    await Promise.all(tabs.map(tab => tab.locator('.top-status').filter({ hasText: 'Online' }).waitFor()));
    assert.ok(cookies.length >= 2);
    assert.ok(cookies.slice(1).every(cookie => cookie?.includes('qa_visitor=first')));
    console.log('PASS Two simultaneous first HTTPS visits shared the same cookie before their board requests completed.');
  } finally { gate.resolve(); await context.close(); }
}
