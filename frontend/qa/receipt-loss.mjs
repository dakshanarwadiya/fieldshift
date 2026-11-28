import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

async function selectOrder(page, id) {
  await page.getByRole('button', { name: new RegExp(id) }).click();
  await page.locator('.record-number').filter({ hasText: id }).waitFor();
}

async function newOrder(context, office, title, assignee) {
  const response = await context.request.post('/api/orders', {
    headers: { 'X-Fieldshift-Office': office },
    data: { request_id: randomUUID(), title, assignee, site: 'Demo depot', area: 'Pune',
      asset: 'Field tablet', priority: 'normal', description: 'Disposable browser acceptance fixture.' },
  });
  assert.equal(response.status(), 201);
  return response.json();
}

// Called by offline.mjs against its disposable office. The service worker is
// disabled only here so Playwright can intercept the real server's reply.
export async function verifyLostReceipt(browser, baseURL) {
  const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
  const id = 'WO-1045';
  const completionPath = `/api/orders/${id}/completion`;
  const isCompletion = request => new URL(request.url()).pathname === completionPath;
  const note = 'Replaced the print roller and verified the test label.';
  const attempts = [];
  const gate = Promise.withResolvers();
  async function serverOrder() {
    const result = await context.request.get('/api/orders');
    assert.equal(result.status(), 200);
    return (await result.json()).orders.find(order => order.id === id);
  }

  try {
    const before = await serverOrder();
    assert.equal(before.status, 'assigned');
    await context.route(`**${completionPath}`, async route => {
      attempts.push(route.request().postDataJSON());
      if (attempts.length === 1) {
        const saved = await route.fetch();
        assert.equal(saved.status(), 200);
        await route.abort('connectionreset');
      } else {
        // Hold both tabs until each has independently read the durable outbox.
        await gate.promise;
        await route.fulfill({ response: await route.fetch() });
      }
    });

    const first = await context.newPage();
    await first.goto('/');
    await first.locator('.top-status').filter({ hasText: 'Online' }).waitFor();
    await selectOrder(first, id);
    await first.getByLabel('Completion note').fill(note);
    // A cache read can fail after the outbox write has committed. The save
    // must still succeed so the editable draft cannot create a second job note.
    await first.evaluate(() => {
      const add = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (...args) {
        const request = add.apply(this, args);
        if (this.name === 'outbox') {
          IDBObjectStore.prototype.add = add;
          const getAll = IDBObjectStore.prototype.getAll;
          IDBObjectStore.prototype.getAll = function (...keys) {
            if (this.name !== 'orders') return getAll.apply(this, keys);
            IDBObjectStore.prototype.getAll = getAll;
            throw new DOMException('Synthetic cache read failure.', 'UnknownError');
          };
        }
        return request;
      };
    });
    await Promise.all([
      first.waitForEvent('requestfailed', { predicate: isCompletion, timeout: 10000 }),
      first.getByRole('button', { name: 'Save completion' }).click(),
    ]);
    await first.locator('.pending-event').getByText(note, { exact: true }).waitFor();
    await first.getByText('Completion saved on this device.', { exact: true }).waitFor();
    assert.equal((await serverOrder()).version, before.version + 1);
    await first.close();

    const tabs = await Promise.all([context.newPage(), context.newPage()]);
    await Promise.all(tabs.map(tab => Promise.all([
      tab.waitForRequest(isCompletion, { timeout: 8000 }),
      tab.goto('/', { waitUntil: 'domcontentloaded' }),
    ])));
    gate.resolve();
    for (const tab of tabs) {
      await tab.locator('.top-status').filter({ hasText: 'Online' }).waitFor();
      await tab.locator('.activity').getByText('Completion recorded', { exact: true }).waitFor();
      assert.equal(await tab.locator('.pending-event').count(), 0);
      assert.equal(await tab.locator('.activity').getByText(note, { exact: true }).count(), 1);
    }
    assert.deepEqual(attempts, [attempts[0], attempts[0], attempts[0]]);
    assert.equal(attempts[0].note, note);
    assert.equal(attempts[0].base_version, before.version);
    const after = await serverOrder();
    assert.equal(after.status, 'completed');
    assert.equal(after.version, before.version + 1);
    assert.equal(after.notes.length, before.notes.length + 1);
    const saved = after.notes.find(entry => entry.operation_id === attempts[0].operation_id);
    assert.equal(saved.text, note);
    assert.equal(saved.author, before.assignee);
    assert.equal(saved.state, 'applied');
    console.log('PASS Lost confirmation and two concurrent tab retries produced one note and one version increment.');
  } finally {
    gate.resolve();
    await context.close();
  }
}

// One rejected entry must stay on the device without blocking other jobs.
export async function verifyRejectedEntry(browser, baseURL) {
  const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
  const rejected = 'WO-1044';
  const healthy = 'WO-1046';
  const rejectionRoute = `**/api/orders/${rejected}/completion`;
  const noteFor = id => `Offline field inspection completed for ${id}.`;
  const attempts = [];
  let rejectStatus = 503;
  try {
    const snapshot = await (await context.request.get('/api/orders')).json();
    for (const id of [rejected, healthy]) {
      const order = snapshot.orders.find(entry => entry.id === id);
      const assigned = await context.request.post(`/api/orders/${id}/assign`, {
        data: { base_version: order.version, assignee: 'Mira Shah' },
      });
      assert.equal(assigned.status(), 200);
    }
    const page = await context.newPage();
    page.on('request', request => {
      if (request.url().endsWith(`/${rejected}/completion`)) attempts.push(request.postDataJSON());
    });
    await page.goto('/');
    await page.locator('.top-status').filter({ hasText: 'Online' }).waitFor();
    await context.setOffline(true);
    await page.locator('.top-status').filter({ hasText: 'Offline' }).waitFor();
    for (const id of [rejected, healthy]) {
      await selectOrder(page, id);
      await page.getByLabel('Completion note').fill(noteFor(id));
      await page.getByRole('button', { name: 'Save completion' }).click();
      await page.locator('.pending-event').getByText(noteFor(id), { exact: true }).waitFor();
    }
    await context.route(rejectionRoute, route => {
      if (rejectStatus === 200) {
        const attempt = route.request().postDataJSON();
        const order = snapshot.orders.find(o => o.id === rejected);
        const wrongNote = { ...attempt, state: 'applied', text: 'Different text', created_at: new Date().toISOString() };
        return route.fulfill({ json: { outcome: 'applied', order: { ...order, notes: [wrongNote] } } });
      }
      return route.fulfill({ status: rejectStatus, json: { detail: 'Synthetic rejection for the first work order.' } });
    });
    await context.setOffline(false);
    await page.locator('.activity').getByText('Completion recorded', { exact: true }).waitFor({ timeout: 5000 });
    await page.locator('.top-status').filter({ hasText: 'Online' }).waitFor();
    await selectOrder(page, rejected);
    await page.locator('.pending-event').getByText('Waiting to sync', { exact: true }).waitFor();
    rejectStatus = 200;
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith(`/${rejected}/completion`) && r.status() === 200),
      page.getByRole('button', { name: 'Sync now' }).click(),
    ]);
    await page.locator('.top-status').filter({ hasText: 'Online' }).waitFor();
    await page.locator('.pending-event').getByText(noteFor(rejected), { exact: true }).waitFor();
    rejectStatus = 422;
    await page.getByRole('button', { name: 'Sync now' }).click();
    await page.locator('.pending-event').getByText('Sync needs attention', { exact: true }).waitFor();
    assert.equal(await page.locator('.pending-event').getByText(noteFor(rejected), { exact: true }).count(), 1);
    const board = await (await context.request.get('/api/orders')).json();
    assert.equal(board.orders.find(o => o.id === rejected).notes.length, 0);
    assert.equal(board.orders.find(o => o.id === healthy).notes[0].text, noteFor(healthy));

    await context.unroute(rejectionRoute);
    await page.getByRole('button', { name: 'Sync now' }).click();
    await page.locator('.activity').getByText('Completion recorded', { exact: true }).waitFor();
    assert.ok(attempts.length >= 4);
    assert.ok(attempts.every(body => JSON.stringify(body) === JSON.stringify(attempts[0])));
    const finalBoard = await (await context.request.get('/api/orders')).json();
    const [saved] = finalBoard.orders.find(o => o.id === rejected).notes;
    assert.equal(saved.operation_id, attempts[0].operation_id);
    assert.equal(saved.text, noteFor(rejected));
    console.log('PASS A 503, a mismatched HTTP 200 receipt and a 422 preserved the note while another job synced.');
  } finally {
    await context.close();
  }
}

// Switch the office behind the same origin between reading the board and
// submitting a note. The replacement office deliberately reuses the order ID.
export async function verifyOfficeBinding(browser, baseURL) {
  const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
  const note = 'Verified the charging cradle before changing offices.';
  try {
    const board = await (await context.request.get('/api/orders')).json();
    const target = await newOrder(context, board.office_id, 'Original office tablet inspection', 'Arjun Kale');
    const id = target.id;
    const assigned = await context.request.post(`/api/orders/${id}/assign`, {
      headers: { 'X-Fieldshift-Office': board.office_id },
      data: { assignee: 'Mira Shah', base_version: target.version },
    });
    assert.equal(assigned.status(), 200);
    const original = await assigned.json();
    const other = { ...board, office_id: randomUUID(), orders: [
      { ...original, version: 1, title: 'Replacement office tablet inspection', notes: [] },
    ] };
    let replaced = false;
    const uploads = [];
    await context.route('**/api/orders', async route => {
      if (replaced) await route.fulfill({ json: other });
      else await route.continue();
    });
    await context.route(`**/api/orders/${id}/completion`, async route => {
      uploads.push({ office: route.request().headers()['x-fieldshift-office'], body: route.request().postDataJSON() });
      if (uploads.length === 1 || replaced) {
        replaced = true;
        await route.fulfill({ status: 412, json: { detail: 'The office changed.' } });
      } else await route.continue();
    });
    const page = await context.newPage();
    await page.goto('/');
    await page.locator('.top-status').filter({ hasText: 'Online' }).waitFor();
    await selectOrder(page, id);
    await page.route('**/api/orders', route => route.fulfill({ json: { ...board, orders: [{ ...original, notes: null }] } }));
    await page.getByRole('button', { name: 'Sync now' }).click();
    await page.locator('.top-status').getByText('Service unavailable', { exact: true }).waitFor();
    await page.getByRole('heading', { name: original.title, exact: true }).waitFor();
    await page.unroute('**/api/orders');
    await page.getByRole('button', { name: 'Sync now' }).click();
    await page.locator('.top-status').filter({ hasText: 'Online' }).waitFor();
    await context.setOffline(true);
    await page.getByLabel('Completion note').fill(note);
    await page.getByRole('button', { name: 'Save completion' }).click();
    await page.locator('.pending-event').getByText(note, { exact: true }).waitFor();
    await Promise.all([
      page.waitForResponse(r => r.status() === 412),
      context.setOffline(false),
    ]);
    await page.getByRole('button', { name: 'Sync now' }).click();
    await page.getByRole('heading', { name: other.orders[0].title, exact: true }).waitFor();
    assert.equal(await page.getByText(note, { exact: true }).count(), 0);
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].office, board.office_id);

    await page.reload();
    await page.locator('.top-status').filter({ hasText: 'Online' }).waitFor();
    await page.getByRole('heading', { name: other.orders[0].title, exact: true }).waitFor();
    replaced = false;
    await page.getByRole('button', { name: 'Sync now' }).click();
    await selectOrder(page, id);
    await page.locator('.activity').getByText('Completion recorded', { exact: true }).waitFor();
    const result = (await (await context.request.get('/api/orders')).json()).orders.find(o => o.id === id);
    assert.deepEqual(uploads, [uploads[0], uploads[0]]);
    assert.equal(result.version, original.version + 1);
    assert.equal(result.notes.length, original.notes.length + 1);
    assert.equal(result.notes.find(n => n.operation_id === uploads[0].body.operation_id).text, note);
    console.log('PASS A same-origin office replacement saw its own lower-version order; the original office recovered its queued note exactly once.');
  } finally { await context.close(); }
}

export async function verifyLegacyAdoption(browser, baseURL) {
  const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
  try {
    const board = await (await context.request.get('/api/orders')).json();
    const order = await newOrder(context, board.office_id, 'Legacy field inspection', 'Mira Shah');
    const pending = { operation_id: randomUUID(), order_id: order.id, author: 'Mira Shah',
      base_version: 1, note: 'Legacy inspection recovered from this original office.', queued_at: new Date().toISOString() };
    const page = await context.newPage();
    await page.goto('/api/health');
    // This is the complete pre-office-ID version-one IndexedDB shape.
    await page.evaluate(({ board, order, pending }) => new Promise((resolve, reject) => {
      const request = indexedDB.open('fieldshift-office', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore('orders', { keyPath: 'id' });
        db.createObjectStore('settings');
        db.createObjectStore('outbox', { keyPath: 'operation_id' }).createIndex('jobAndAuthor', ['order_id', 'author'], { unique: true });
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction(['orders', 'settings', 'outbox'], 'readwrite');
        tx.objectStore('orders').put({ ...order, status: 'assigned', assignee: pending.author, notes: [], version: 1 });
        tx.objectStore('settings').put(order.id, 'selected');
        tx.objectStore('settings').put(board.technicians, 'technicians');
        tx.objectStore('outbox').add(pending);
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => reject(tx.error);
      };
    }), { board, order, pending });

    const writes = [];
    page.on('request', req => { if (req.method() === 'POST') writes.push(req); });
    const other = { ...board, office_id: randomUUID() };
    await page.route('**/api/orders', route => route.fulfill({ json: other }));
    await page.goto('/');
    const confirm = page.getByRole('button', { name: 'Confirm original office and send' });
    await confirm.waitFor();
    await page.locator('.pending-event').getByText(pending.note, { exact: true }).waitFor();
    await page.reload();
    await confirm.waitFor();
    assert.equal(writes.length, 0);
    await page.unroute('**/api/orders');
    await page.getByRole('button', { name: 'Sync now' }).click();
    await page.locator('.top-status').filter({ hasText: 'Online' }).waitFor();
    assert.equal(writes.length, 0);
    await confirm.click();
    await confirm.waitFor({ state: 'hidden' });
    await page.locator('.event:not(.pending-event)').getByText(pending.note, { exact: true }).waitFor();
    assert.equal(writes.length, 1);
    assert.equal(writes[0].headers()['x-fieldshift-office'], board.office_id);
    assert.equal(writes[0].postDataJSON().operation_id, pending.operation_id);
    const saved = (await (await context.request.get('/api/orders')).json()).orders.find(o => o.id === order.id);
    assert.equal(saved.notes.filter(n => n.operation_id === pending.operation_id && n.text === pending.note).length, 1);
    console.log('PASS A pre-upgrade queue survived reload with zero writes until explicit adoption by its original office.');
  } finally { await context.close(); }
}
