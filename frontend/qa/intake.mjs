import assert from 'node:assert/strict';

export async function verifyIntake(browser, baseURL) {
  // Intercept just the first confirmation to exercise the uncertain delivery case.
  const dispatch = await browser.newContext({ baseURL, serviceWorkers: 'block', viewport: { width: 360, height: 780 } });
  const tech = await browser.newContext({ baseURL });
  const attempts = [];
  let showLimit = true;
  const title = 'Test dock alignment at shift change';
  const note = 'Dock aligned. Return-to-service check passed.';
  const read = async () => (await (await fetch(baseURL + '/api/orders')).json()).orders;
  try {
    const start = (await read()).length;
    await dispatch.route('**/api/orders', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      if (showLimit) {
        showLimit = false;
        return route.fulfill({ status: 409, json: { detail: 'This demo office can hold up to 32 work orders.' } });
      }
      attempts.push(route.request().postDataJSON());
      if (attempts.length === 1) {
        assert.equal((await route.fetch()).status(), 201);
        return route.abort('connectionreset');
      }
      return route.continue();
    });
    let page = await dispatch.newPage();
    await page.goto('/');
    await page.getByRole('button', { name: 'Dispatcher', exact: true }).click();
    await page.getByRole('button', { name: 'New work order' }).click();
    let form = page.getByRole('dialog');
    await form.getByLabel('Job title').press('Escape');
    await form.waitFor({ state: 'hidden' });
    assert.ok(await page.getByRole('button', { name: 'New work order' }).evaluate(el => el === document.activeElement));
    await page.getByRole('button', { name: 'New work order' }).click();
    await form.getByLabel('Job title').fill(title);
    await form.getByLabel('Site', { exact: true }).fill('Test service depot');
    await form.getByLabel('Area or city').fill('Nagpur');
    await form.getByLabel('Asset', { exact: true }).fill('Lift bay 3');
    await form.getByLabel('Assign to').selectOption('Leena Patil');
    await form.getByLabel('Priority').selectOption('high');
    await form.getByLabel('Job brief').fill('Check the bay before the next shift.');
    assert.ok(await form.evaluate(el => el.scrollWidth <= el.clientWidth));
    await form.getByRole('button', { name: 'Create work order' }).click();
    await form.getByText('This demo office can hold up to 32 work orders.').waitFor();
    assert.ok(await form.getByLabel('Job title').isEditable());
    await form.getByRole('button', { name: 'Create work order' }).click();
    await form.getByText(/No confirmation received/).waitFor();
    await page.close();
    page = await dispatch.newPage();
    await page.goto('/');
    await page.getByRole('button', { name: 'Dispatcher', exact: true }).click();
    await page.getByRole('button', { name: 'New work order' }).click();
    form = page.getByRole('dialog');
    assert.equal(await form.getByLabel('Job title').inputValue(), title);
    await form.getByRole('button', { name: 'Retry creation' }).click();
    await page.locator('.record-head').getByRole('heading', { name: title }).waitFor();
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], attempts[1]);
    const after = await read();
    assert.equal(after.length, start + 1);
    const order = after.find(o => o.title === title);
    assert.deepEqual([order.assignee, order.priority, order.version], ['Leena Patil', 'high', 1]);
    console.log('PASS Dispatcher created one work order after a lost confirmation, tab closure and retry.');

    const device = await tech.newPage();
    await device.goto('/');
    await device.getByText('Available offline', { exact: true }).waitFor();
    await device.getByLabel('Acting technician').selectOption('Leena Patil');
    await device.getByRole('button', { name: new RegExp(order.id) }).click();
    await device.locator('.record-number').filter({ hasText: order.id }).waitFor();
    await tech.setOffline(true);
    await device.getByLabel('Completion note').fill(note);
    await device.getByRole('button', { name: 'Save completion' }).click();
    await device.locator('.pending-event').getByText(note, { exact: true }).waitFor();
    await tech.setOffline(false);
    await device.locator('.activity').getByText('Completion recorded', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Sync now' }).click();
    await page.locator('.activity').getByText(note, { exact: true }).waitFor();
    const done = (await read()).find(o => o.id === order.id);
    assert.equal(done.notes.length, 1);
    assert.deepEqual([done.status, done.notes[0].author, done.notes[0].text], ['completed', 'Leena Patil', note]);
    console.log('PASS The assigned technician completed the new job offline and dispatch received the exact note.');
  } finally {
    await tech.close();
    await dispatch.close();
  }
}
