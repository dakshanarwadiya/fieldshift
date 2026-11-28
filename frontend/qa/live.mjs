// Run only against an authorized Fieldshift demo: node qa/live.mjs https://<demo-origin>
// Creates one synthetic order in a fresh visitor's office. Uses no existing browser profile.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, devices, request } from 'playwright';

assert.equal(process.argv.length, 3, 'Pass the exact Fieldshift demo origin as the sole argument.');
const target = new URL(process.argv[2]);
const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
assert.ok(target.protocol === 'https:' || (local && target.protocol === 'http:'), 'Use HTTPS or a loopback rehearsal host.');
assert.ok(target.pathname === '/' && !target.search && !target.hash && !target.username && !target.password,
  'Use the origin alone, without a path, credentials, query or fragment.');
const baseURL = target.origin;
const launch = { executablePath: process.env.QA_CHROMIUM_EXECUTABLE || undefined };
// A disposable local TLS rehearsal can trust only its generated certificate.
if (local && process.env.FIELDSHIFT_QA_LOOPBACK_CERT_SPKI) {
  const pin = process.env.FIELDSHIFT_QA_LOOPBACK_CERT_SPKI;
  assert.match(pin, /^[a-z\d+/]{43}=$/i);
  launch.args = ['--ignore-certificate-errors-spki-list=' + pin];
}
const options = { baseURL, ignoreHTTPSErrors: local };
const firstProfile = await mkdtemp(join(tmpdir(), 'fieldshift-public-browser-'));
const phone = offline => chromium.launchPersistentContext(firstProfile, {
  ...launch, ...devices['Pixel 5'], ...options, offline,
});
const expectedSeeds = ['WO-1042', 'WO-1043', 'WO-1044', 'WO-1045', 'WO-1046', 'WO-1047'];
const actor = 'Mira Shah';
const runID = randomUUID().slice(0, 8);
const title = 'Synthetic field inspection ' + runID;
const note = 'Synthetic offline inspection ' + runID + ': checked the indicator and confirmed normal operation.';
const button = (page, name) => page.getByRole('button', { name, exact: true });

async function enter(page) {
  const response = await page.goto(baseURL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  assert.equal(response?.status(), 200, 'Expected the Fieldshift application shell.');
  assert.equal(new URL(page.url()).origin, baseURL, 'Fieldshift redirected to another origin.');
  assert.match(await page.title(), /Fieldshift/i);
  await page.locator('.brand').getByText('Fieldshift', { exact: true }).waitFor();
  return response;
}

async function board(api) {
  const response = await api.get('/api/orders', { timeout: 45000, maxRedirects: 0 });
  assert.equal(response.status(), 200, 'Expected an isolated demo board.');
  assert.match(response.headers()['cache-control'] || '', /no-store/i);
  const value = await response.json();
  assert.match(value.office_id || '', /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i);
  assert.ok(Array.isArray(value.orders) && value.technicians.includes(actor));
  return value;
}

function checkFreshOffice(value) {
  assert.deepEqual(value.orders.map(order => order.id).sort(), expectedSeeds, 'Expected only the six seeded demo jobs.');
  assert.ok(value.orders.every(order => order.version === 1 && order.notes.length === 0), 'Expected untouched synthetic fixtures.');
}

async function selectOrder(page, id) {
  await page.getByRole('button', { name: new RegExp(id + '\\b') }).click();
  await page.locator('.record-number').filter({ hasText: id }).waitFor();
}

async function offlineReady(page) {
  try {
    await page.getByText('Available offline', { exact: true }).waitFor();
    await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  } catch (error) {
    const diagnostic = await page.evaluate(async () => ({
      secure: isSecureContext,
      registration: (await navigator.serviceWorker?.getRegistration())?.active?.state || 'none',
      controlled: !!navigator.serviceWorker?.controller,
      caches: await window.caches?.keys().then(names => names.length, e => e.name),
      deviceState: document.querySelector('.device-state')?.textContent?.trim(),
    }));
    throw new Error('Offline readiness failed: ' + JSON.stringify(diagnostic), { cause: error });
  }
}

let device, otherBrowser, independentReader;
try {
  device = await phone(false);
  device.setDefaultTimeout(45000);
  const dispatch = await device.newPage();
  await enter(dispatch);
  await dispatch.locator('.top-status').getByText('Online', { exact: true }).waitFor();
  const first = await board(device.request);
  checkFreshOffice(first);

  otherBrowser = await chromium.launch(launch);
  const other = await otherBrowser.newContext(options);
  other.setDefaultTimeout(45000);
  const stranger = await other.newPage();
  await enter(stranger);
  await stranger.locator('.top-status').getByText('Online', { exact: true }).waitFor();
  const second = await board(other.request);
  checkFreshOffice(second);
  assert.notEqual(first.office_id, second.office_id, 'This host is a shared office. The run stops before creating an order.');
  console.log('PASS Two fresh visitors opened Fieldshift at the supplied origin and received distinct, pristine offices.');
  await offlineReady(dispatch);
  // Reads the first office during the phone's offline interval without enabling its browser network.
  independentReader = await request.newContext({ ...options, storageState: await device.storageState() });
  assert.equal((await board(independentReader)).office_id, first.office_id);

  await button(dispatch, 'Dispatcher').click();
  await button(dispatch, 'New work order').click();
  const form = dispatch.getByRole('dialog', { name: 'New work order' });
  await form.getByLabel('Job title').fill(title);
  await form.getByLabel('Site', { exact: true }).fill('Synthetic service depot');
  await form.getByLabel('Area or city').fill('Pune');
  await form.getByLabel('Asset', { exact: true }).fill('Training indicator');
  await form.getByLabel('Assign to').selectOption(actor);
  await form.getByLabel('Job brief').fill('Complete the synthetic offline verification on this demo asset.');
  await button(form, 'Create work order').click();
  await dispatch.locator('.record-head').getByRole('heading', { name: title, exact: true }).waitFor();
  const created = await board(device.request);
  assert.equal(created.orders.length, first.orders.length + 1);
  const ticket = created.orders.find(order => order.title === title);
  assert.ok(ticket && /^WO-\d+$/.test(ticket.id));
  assert.deepEqual([ticket.version, ticket.status, ticket.assignee, ticket.notes.length], [1, 'assigned', actor, 0]);

  let tech = await device.newPage();
  await enter(tech);
  await tech.getByRole('heading', { name: /My work orders/ }).waitFor();
  await tech.getByText('Available offline', { exact: true }).waitFor();
  await selectOrder(tech, ticket.id);
  assert.equal(await tech.getByLabel('Acting technician').inputValue(), actor);
  await dispatch.close();
  console.log('PASS Dispatcher created ' + ticket.id + ' and the technician opened it in a second tab of the same visitor.');

  await device.setOffline(true);
  await tech.getByText('Working offline', { exact: true }).waitFor();
  await tech.getByLabel('Completion note').fill(note);
  await button(tech, 'Save completion').click();
  await tech.locator('.pending-event').getByText(note, { exact: true }).waitFor();
  await tech.getByRole('button', { name: /^Waiting to sync, 1 orders?$/ }).waitFor();
  const untouched = (await board(independentReader)).orders.find(order => order.id === ticket.id);
  assert.deepEqual([untouched.version, untouched.notes.length], [1, 0]);
  await device.close();
  device = undefined;

  device = await phone(true);
  device.setDefaultTimeout(45000);
  tech = await device.newPage();
  const restored = await enter(tech);
  assert.ok(restored.fromServiceWorker(), 'The offline navigation must use the installed service worker.');
  assert.equal(await tech.evaluate(() => navigator.onLine), false);
  await selectOrder(tech, ticket.id);
  await tech.locator('.pending-event').getByText(note, { exact: true }).waitFor();
  await tech.getByRole('button', { name: /^Waiting to sync, 1 orders?$/ }).waitFor();
  console.log('PASS The note stayed queued while offline and survived a full Chromium close and offline restart.');

  await device.setOffline(false);
  await button(tech, 'Waiting to sync, 0 orders').waitFor();
  await tech.locator('.activity').getByText('Completion recorded', { exact: true }).waitFor();
  await tech.locator('.activity').getByText(note, { exact: true }).waitFor();
  const synced = await board(device.request);
  assert.equal(synced.office_id, first.office_id, 'The visitor identity changed after browser restart.');
  const saved = synced.orders.find(order => order.id === ticket.id);
  assert.deepEqual([saved.status, saved.version, saved.notes.length], ['completed', 2, 1]);
  assert.deepEqual([saved.notes[0].author, saved.notes[0].text, saved.notes[0].state], [actor, note, 'applied']);
  assert.match(saved.notes[0].operation_id, /^[a-f\d-]{36}$/i);
  await button(tech, 'Sync now').click();
  await tech.reload();
  await tech.locator('.activity').getByText(note, { exact: true }).waitFor();
  const again = (await board(independentReader)).orders.find(order => order.id === ticket.id);
  assert.deepEqual(again, saved, 'Retry or reload changed an acknowledged completion.');
  assert.deepEqual(synced.orders.filter(order => order.id !== ticket.id), first.orders, 'Seed job data changed during the run.');
  console.log('PASS Reconnect automatically applied one exact note, advanced the version from 1 to 2 and retained the same operation after retry and reload.');

  await button(stranger, 'Dispatcher').click();
  await button(stranger, 'Sync now').click();
  await stranger.getByRole('searchbox').fill(title);
  await stranger.getByText('No work orders in this view.', { exact: true }).waitFor();
  const isolated = await board(other.request);
  assert.equal(isolated.office_id, second.office_id);
  assert.deepEqual(isolated.orders, second.orders, 'The independent visitor office changed.');
  console.log('PASS The second visitor cannot find the synthetic ticket in the dispatcher UI or board API. All six original fixtures are unchanged.');
} finally {
  await independentReader?.dispose();
  await device?.close();
  await otherBrowser?.close();
  await rm(firstProfile, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
}
