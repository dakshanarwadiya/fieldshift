import assert from 'node:assert/strict';

export async function verifyCrewDrafts(browser, baseURL) {
  const office = await browser.newContext({ baseURL, serviceWorkers: 'block' });
  const device = await browser.newContext({ baseURL, serviceWorkers: 'block', viewport: { width: 320, height: 740 } });
  const id = 'WO-1047';
  const draft = 'Measured the tablet battery before dispatch switched crews.';
  const finished = 'Replaced the battery and verified charge on the tablet.';
  const role = (page, name) => page.getByRole('button', { name, exact: true });
  async function openJob(page) {
    await page.getByRole('button', { name: new RegExp(id) }).click();
    await page.locator('.record-number').filter({ hasText: id }).waitFor();
  }
  async function officeRecord() {
    const response = await office.request.get('/api/orders');
    assert.equal(response.status(), 200);
    return (await response.json()).orders.find(order => order.id === id);
  }
  try {
    let tech = await device.newPage();
    await tech.goto('/');
    await tech.getByLabel('Acting technician').selectOption('Arjun Kale');
    await openJob(tech);
    const full = '🔧'.repeat(2000);
    await tech.getByLabel('Completion note').fill(full);
    await tech.getByText('2000 / 2,000 characters', { exact: true }).waitFor();
    assert.equal(await role(tech, 'Save completion').isEnabled(), true);
    await tech.getByLabel('Completion note').fill(full + '!');
    await tech.getByText(/2001 \/ 2,000 characters/).waitFor();
    assert.equal(await role(tech, 'Save completion').isEnabled(), false);
    console.log('PASS The 2,000-character limit counts full Unicode characters and preserves over-limit text for editing.');
    await tech.getByLabel('Completion note').fill(draft);
    await tech.getByText('Draft saved on this device.', { exact: true }).waitFor();
    await tech.close();
    assert.equal((await officeRecord()).notes.length, 0);

    const dispatch = await office.newPage();
    await dispatch.goto('/');
    await role(dispatch, 'Dispatcher').click();
    await openJob(dispatch);
    await dispatch.getByLabel('Assigned technician').selectOption('Leena Patil');
    await role(dispatch, 'Reassign').click();
    await dispatch.getByText('Work order reassigned to Leena Patil.', { exact: true }).waitFor();

    tech = await device.newPage();
    await tech.goto('/');
    await tech.getByLabel('Acting technician').selectOption('Leena Patil');
    await openJob(tech);
    assert.equal(await tech.getByLabel('Completion note').inputValue(), '');
    await tech.getByLabel('Acting technician').selectOption('Arjun Kale');
    await openJob(tech);
    assert.equal(await tech.getByLabel('Completion note').inputValue(), draft);
    await role(tech, 'Save completion').click();
    await tech.getByText('Needs dispatcher review', { exact: true }).waitFor();
    assert.equal((await officeRecord()).notes.length, 1);
    console.log('PASS Unsubmitted draft survived closing the tab and reassignment, stayed with its author and retained its original order version.');

    await role(dispatch, 'Sync now').click();
    await role(dispatch, 'Keep assignment').click();
    await dispatch.getByText('Assignment kept', { exact: true }).waitFor();
    await tech.getByLabel('Acting technician').selectOption('Leena Patil');
    await role(tech, 'Sync now').click();
    await openJob(tech);
    await tech.getByLabel('Completion note').fill(finished);
    await role(tech, 'Save completion').click();
    await tech.getByText('Completion recorded', { exact: true }).waitFor();
    assert.equal(await tech.locator('.activity').getByText(draft, { exact: true }).count(), 0);
    const record = await officeRecord();
    assert.equal(record.status, 'completed');
    assert.deepEqual(record.notes.map(n => [n.author, n.text, n.state]), [
      ['Arjun Kale', draft, 'kept'], ['Leena Patil', finished, 'applied']
    ]);
    await tech.reload();
    await tech.getByRole('button', { name: new RegExp(id) }).waitFor();
    assert.equal(await tech.getByLabel('Acting technician').inputValue(), 'Leena Patil');
    assert.equal(await tech.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    console.log('PASS Receiving technician completed the reassigned order, saw only their own work log, and retained their role on reload at 320px.');
  } finally { await device.close(); await office.close(); }
}
