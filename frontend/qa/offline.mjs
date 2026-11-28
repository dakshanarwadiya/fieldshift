import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium, devices } from 'playwright';
import { verifyIdlePolling } from './idle-polling.mjs';
import { verifyIntake } from './intake.mjs';
import { verifyLostReceipt, verifyRejectedEntry, verifyOfficeBinding, verifyLegacyAdoption } from './receipt-loss.mjs';
import { verifyCrewDrafts } from './crew-drafts.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const localPython = join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const python = process.env.FIELDSHIFT_PYTHON || (existsSync(localPython) ? localPython : 'python');
const launch = { headless: true, executablePath: process.env.QA_CHROMIUM_EXECUTABLE || undefined };
const artifacts = process.env.FIELDSHIFT_QA_ARTIFACTS;
const sensor = 'WO-1042';
const filter = 'WO-1043';
const sensorNote = 'Aligned the dock sensor and verified three consecutive readings.';
const filterNote = 'Replaced intake filter F-17. Airflow check passed.';

async function capture(page, name) {
  if (artifacts) await page.screenshot({ path: join(artifacts, `${name}.png`), fullPage: true });
}

async function checkWidth(page, view) {
  const { width, scroll } = await page.evaluate(() => ({
    width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth,
  }));
  assert.ok(scroll <= width, `${view} overflow: ${scroll}px content in a ${width}px viewport`);
}

async function selectOrder(page, id) {
  await page.getByRole('button', { name: new RegExp(id) }).click();
  await page.locator('.record-number').filter({ hasText: id }).waitFor();
  if (await page.evaluate(() => matchMedia('(max-width: 740px)').matches)) {
    await page.waitForFunction(() => document.activeElement?.id === 'work-order');
  }
}

async function queueNote(page, id, note) {
  await selectOrder(page, id);
  await page.getByLabel('Completion note').fill(note);
  await page.getByRole('button', { name: 'Save completion' }).click();
  await page.locator('.pending-event').getByText(note, { exact: true }).waitFor();
}

async function readOrder(baseURL, id) {
  const response = await fetch(`${baseURL}/api/orders`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const { orders } = await response.json();
  return orders.find(order => order.id === id);
}

function verifyRecord(order, { status, version, assignee, state, text }) {
  assert.deepEqual([order.status, order.version, order.assignee], [status, version, assignee]);
  assert.equal(order.notes.length, 1);
  assert.deepEqual([order.notes[0].author, order.notes[0].state, order.notes[0].text], ['Mira Shah', state, text]);
  return order.notes[0].operation_id;
}

async function verifyOffline(baseURL, browser, profile) {
  const openPhone = offline => chromium.launchPersistentContext(profile, {
    ...launch, ...devices['Pixel 5'], baseURL, offline,
  });
  const desktop = await browser.newContext({ baseURL, viewport: { width: 1440, height: 960 } });
  let phone;
  try {
    phone = await openPhone(false);
    let technician = await phone.newPage();
    await technician.goto('/');
    await technician.getByText('Available offline', { exact: true }).waitFor();
    await technician.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await technician.locator('.top-status').getByText('Online', { exact: true }).waitFor();
    await checkWidth(technician, 'Technician phone');
    await capture(technician, 'technician-mobile');

    const dispatch = await desktop.newPage();
    await dispatch.goto('/');
    await dispatch.getByRole('button', { name: 'Dispatcher', exact: true }).click();
    await dispatch.getByRole('heading', { name: /Dispatch board/ }).waitFor();
    await selectOrder(dispatch, sensor);
    await checkWidth(dispatch, 'Dispatch desktop');
    await capture(dispatch, 'dispatcher-desktop');

    await phone.setOffline(true);
    await technician.getByText('Working offline', { exact: true }).waitFor();
    await queueNote(technician, sensor, sensorNote);
    await queueNote(technician, filter, filterNote);
    await technician.getByRole('button', { name: 'Waiting to sync, 2 orders' }).waitFor();
    await capture(technician, 'technician-queued');
    assert.equal((await readOrder(baseURL, sensor)).notes.length, 0);
    assert.equal((await readOrder(baseURL, filter)).notes.length, 0);
    console.log('PASS Two technician notes queued offline while both server orders stayed unchanged.');

    await phone.close();
    phone = undefined;
    await dispatch.getByLabel('Assigned technician').selectOption('Arjun Kale');
    await dispatch.getByRole('button', { name: 'Reassign', exact: true }).click();
    await dispatch.getByText('Work order reassigned to Arjun Kale.', { exact: true }).waitFor();
    assert.equal((await readOrder(baseURL, sensor)).version, 2);

    phone = await openPhone(true);
    technician = await phone.newPage();
    const navigation = await technician.goto('/');
    assert.ok(navigation?.fromServiceWorker(), 'The offline launch must load through the installed service worker');
    assert.equal(await technician.evaluate(() => navigator.onLine), false);
    await technician.getByRole('button', { name: 'Waiting to sync, 2 orders' }).waitFor();
    for (const [id, note] of [[sensor, sensorNote], [filter, filterNote]]) {
      await selectOrder(technician, id);
      await technician.locator('.pending-event').getByText(note, { exact: true }).waitFor();
    }
    console.log('PASS The same phone profile reopened offline after a browser restart with both exact notes.');

    await phone.setOffline(false);
    await technician.getByRole('button', { name: 'Waiting to sync, 0 orders' }).waitFor();
    await technician.locator('.top-status').getByText('Online', { exact: true }).waitFor();
    await technician.getByText('Completion recorded', { exact: true }).waitFor();
    assert.equal(await technician.locator('.activity').getByText(filterNote, { exact: true }).count(), 1);
    verifyRecord(await readOrder(baseURL, filter), {
      status: 'completed', version: 2, assignee: 'Mira Shah', state: 'applied', text: filterNote,
    });
    await selectOrder(technician, sensor);
    await technician.getByText('Changes need review', { exact: true }).waitFor();
    const operationId = verifyRecord(await readOrder(baseURL, sensor), {
      status: 'assigned', version: 3, assignee: 'Arjun Kale', state: 'conflict', text: sensorNote,
    });
    console.log('PASS Reconnect automatically completed one order and retained the reassigned order for review.');

    await dispatch.getByRole('button', { name: 'Sync now' }).click();
    await dispatch.getByText('Changes need review', { exact: true }).waitFor();
    await capture(dispatch, 'dispatcher-conflict');
    await dispatch.getByRole('button', { name: 'Keep assignment' }).click();
    await dispatch.getByText('Assignment kept', { exact: true }).waitFor();
    await dispatch.reload();
    await dispatch.getByRole('button', { name: 'Dispatcher', exact: true }).click();
    await selectOrder(dispatch, sensor);
    await dispatch.getByText('Assignment kept', { exact: true }).waitFor();
    assert.equal(await dispatch.locator('.activity').getByText(sensorNote, { exact: true }).count(), 1);
    assert.equal(verifyRecord(await readOrder(baseURL, sensor), {
      status: 'assigned', version: 4, assignee: 'Arjun Kale', state: 'kept', text: sensorNote,
    }), operationId);
    console.log('PASS Keeping the assignment persisted the original note once with the same operation ID.');
  } finally {
    await phone?.close();
    await desktop.close();
  }
}

const profile = await mkdtemp(join(tmpdir(), 'fieldshift-phone-'));
const server = spawn(python, ['-B', join(root, 'frontend', 'qa', 'serve.py')], {
  cwd: root, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
});
const closed = once(server, 'close').catch(() => []);
let browser;
let baseURL;
let stopPath;
try {
  const lines = createInterface({ input: server.stdout });
  const [line] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(15000) }),
    once(server, 'exit').then(([code]) => { throw new Error(`QA server exited early (${code}).`); }),
    once(server, 'error').then(([error]) => { throw error; }),
  ]);
  const preview = /^PREVIEW (http:\/\/127\.0\.0\.1:\d+) (\/__qa\/stop\/[a-f0-9]+)$/.exec(line);
  assert.ok(preview, 'Expected the disposable QA server to announce its loopback address');
  [, baseURL, stopPath] = preview;
  let healthy = false;
  for (let attempt = 0; attempt < 50 && !healthy; attempt++) {
    healthy = await fetch(`${baseURL}/api/health`, { signal: AbortSignal.timeout(500) }).then(r => r.ok, () => false);
    if (!healthy) await delay(100);
  }
  assert.ok(healthy, 'The disposable QA server did not become ready');
  if (artifacts) await mkdir(artifacts, { recursive: true });
  browser = await chromium.launch(launch);
  await verifyOffline(baseURL, browser, profile);
  await verifyLostReceipt(browser, baseURL);
  await verifyRejectedEntry(browser, baseURL);
  await verifyIntake(browser, baseURL);
  await verifyCrewDrafts(browser, baseURL);
  await verifyOfficeBinding(browser, baseURL);
  await verifyLegacyAdoption(browser, baseURL);
  await verifyIdlePolling(browser, baseURL);
} finally {
  await browser?.close();
  if (stopPath) await fetch(baseURL + stopPath, { method: 'POST', signal: AbortSignal.timeout(3000) }).catch(() => {});
  const stopped = await Promise.race([closed.then(() => true), delay(2500, false, { ref: false })]);
  if (!stopped) { server.kill(); await closed; }
  await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
}
