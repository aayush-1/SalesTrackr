import { expect, test, type APIRequestContext } from '@playwright/test';
import type { Contact, Revision, SalesRecord } from '../src/types';

async function write<T>(request: APIRequestContext, kind: string, data: object, current?: Revision<T>, suffix = '') {
  const me = await (await request.get('/api/me')).json();
  const response = await request.fetch(`/api/${kind}s${current ? `/${current.entityId}${suffix}` : ''}`, {
    method: current && !suffix ? 'PATCH' : 'POST',
    headers: { 'X-SalesTrackr-Request': '1', ...(me.generation ? { 'X-SalesTrackr-Generation': me.generation } : {}) },
    data: { writeId: crypto.randomUUID().replaceAll('-', ''), entityId: current?.entityId || crypto.randomUUID().replaceAll('-', ''),
      baseRevision: current?.id || null, data },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).revision as Revision<T>;
}

test('multiple SPIC contact cards require every payout and preserve order percentages and phones', async ({ page, request }) => {
  const name = `SPIC example ${Date.now()}`;
  const account = await write(request, 'account', { name });
  await page.goto(`/accounts/${account.entityId}`);
  await page.getByRole('button', { name: 'Add contact', exact: true }).click();
  const contactForm = page.getByRole('dialog', { name: 'Add contact', exact: true });
  await contactForm.getByLabel('Contact name *', { exact: true }).fill(`${name} Installer`);
  await contactForm.getByLabel('Phone', { exact: true }).fill('LOCAL-DEMO-01');
  await contactForm.getByLabel('SPIC contact', { exact: true }).check();
  const tickSize = await contactForm.locator('.check-card-tick').evaluate(element => element.getBoundingClientRect().width);
  expect(tickSize).toBe(20);
  expect(await contactForm.locator('.check-card').evaluate(element => element.getBoundingClientRect().height)).toBeLessThan(60);
  await contactForm.getByLabel('SPIC percentage *', { exact: true }).fill('7.5');
  await contactForm.getByRole('button', { name: 'Save contact', exact: true }).click();
  await expect(contactForm).toHaveCount(0);
  await expect(page.locator('.contact-row')).toContainText('SPIC · 7.5%');
  await expect(page.getByText('SPIC enabled · 1 contact', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Add contact', exact: true }).click();
  await contactForm.getByLabel('Contact name *', { exact: true }).fill(`${name} Assistant`);
  await contactForm.getByLabel('Phone', { exact: true }).fill('LOCAL-DEMO-02');
  await contactForm.getByLabel('SPIC contact', { exact: true }).check();
  await contactForm.getByLabel('SPIC percentage *', { exact: true }).fill('3');
  await contactForm.getByRole('button', { name: 'Save contact', exact: true }).click();
  await expect(contactForm).toHaveCount(0);
  await expect(page.locator('.contact-row')).toHaveCount(2);
  await expect(page.getByText('SPIC enabled · 2 contacts', { exact: true })).toBeVisible();
  await page.goto(`/records/new?accountId=${account.entityId}`);
  await expect(page.getByRole('option', { name: `${name} Installer`, exact: true })).toHaveCount(1);
  await expect(page.getByText('SPIC applies:', { exact: false })).toHaveCount(0);
  let row = await write<SalesRecord>(request, 'record', { accountId: account.entityId, productNotes: 'SPIC installation order' });
  for (const stage of ['follow_up', 'order_received', 'dispatched', 'delivered']) {
    row = await write(request, 'record', { stage }, row, '/stage');
  }
  const contacts = await (await request.get(`/api/contacts?accountId=${account.entityId}`)).json();
  const installer = (contacts.items as Revision<Contact>[]).find(contact => contact.data.name === `${name} Installer`)!;
  const editedInstaller = await write(request, 'contact', {
    ...installer.data, name: `${name} Renamed installer`, phone: 'LOCAL-DEMO-UPDATED', spicPercentage: 9,
  }, installer);
  expect(editedInstaller.entityId).toBe(installer.entityId);
  await page.goto(`/accounts/${account.entityId}`);
  await expect(page.locator('.contact-row').filter({ hasText: `${name} Renamed installer` })).toContainText('LOCAL-DEMO-UPDATED');
  await expect(page.locator(`a[href="/records/${row.entityId}"]`).first()).toBeVisible();
  await page.goto(`/records/${row.entityId}`);
  const spic = page.getByRole('region', { name: 'SPIC payment', exact: true });
  await expect(spic).toContainText('7.5%');
  await expect(spic.getByRole('checkbox')).toHaveCount(2);
  await expect(spic).toContainText('LOCAL-DEMO-01');
  await expect(spic).toContainText('LOCAL-DEMO-02');
  await expect(spic).not.toContainText('Spare part installation charges.');
  await expect(spic).toContainText(`${name} Installer`);
  await expect(spic).not.toContainText(`${name} Renamed installer`);
  expect(await spic.locator('.check-card-tick').first().evaluate(element => element.getBoundingClientRect().width)).toBe(20);
  expect(await spic.locator('.check-card').first().evaluate(element => element.getBoundingClientRect().height)).toBeLessThan(100);
  const payment = page.locator('.payment-panel');
  await expect(payment.getByRole('button', { name: 'Received', exact: true })).toBeDisabled();
  await spic.getByLabel(`SPIC paid to ${name} Installer (7.5%)`, { exact: true }).check();
  await expect(payment.getByRole('button', { name: 'Received', exact: true })).toBeDisabled();
  await payment.getByRole('button', { name: 'Save details', exact: true }).click();
  await expect(spic).toContainText('Paid on');
  await expect(payment.getByRole('button', { name: 'Save details', exact: true })).toHaveCount(0);
  await page.reload();
  await expect(spic.getByLabel(`SPIC paid to ${name} Installer (7.5%)`, { exact: true })).toBeChecked();
  await expect(payment.getByRole('button', { name: 'Received', exact: true })).toBeDisabled();
  await spic.locator('.check-card').filter({ hasText: `${name} Assistant` }).click();
  await expect(payment.getByRole('button', { name: 'Received', exact: true })).toBeEnabled();
  const installerTick = spic.getByLabel(`SPIC paid to ${name} Installer (7.5%)`, { exact: true });
  await installerTick.focus();
  await installerTick.press('Space');
  await expect(payment.getByRole('button', { name: 'Received', exact: true })).toBeDisabled();
  await installerTick.press('Space');
  await expect(payment.getByRole('button', { name: 'Received', exact: true })).toBeEnabled();
  await page.setViewportSize({ width: 390, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await payment.getByRole('button', { name: 'Received', exact: true }).click();
  await expect(page.locator('.completed-label')).toContainText('Delivered, paid, and closed');
  await expect(spic).toContainText('Paid on');
  await expect(spic.getByRole('checkbox').first()).toBeDisabled();
  await expect(spic.getByRole('checkbox').last()).toBeDisabled();
  const saved = await (await request.get(`/api/entities/record/${row.entityId}`)).json();
  expect(saved.revision.data.spics.find((spic: { contactId: string }) => spic.contactId === installer.entityId).percentage).toBe(7.5);
  expect(saved.revision.data.spics.every((spic: { paid: boolean }) => spic.paid)).toBe(true);
  expect(saved.revision.data.stageDates.closed).toBeTruthy();
  await write(request, 'contact', { ...editedInstaller.data, spicPercentage: null }, editedInstaller);
  await page.goto(`/accounts/${account.entityId}`);
  await expect(page.getByText('SPIC enabled · 1 contact', { exact: true })).toBeVisible();
  const historical = await (await request.get(`/api/entities/record/${row.entityId}`)).json();
  expect(historical.revision.data.spics).toEqual(saved.revision.data.spics);
});

test('an unconfirmed SPIC payout retries the same receipt without allowing checklist edits', async ({ page, request }) => {
  const account = await write(request, 'account', { name: `SPIC retry ${Date.now()}` });
  await write(request, 'contact', { accountId: account.entityId, name: 'SPIC retry installer', spicPercentage: 5 });
  await write(request, 'contact', { accountId: account.entityId, name: 'SPIC retry assistant', spicPercentage: 2 });
  let row = await write<SalesRecord>(request, 'record', { accountId: account.entityId });
  for (const stage of ['follow_up', 'order_received', 'dispatched', 'delivered']) row = await write(request, 'record', { stage }, row, '/stage');
  await page.goto(`/records/${row.entityId}`);
  const panel = page.locator('.payment-panel');
  const checkbox = panel.getByLabel('SPIC paid to SPIC retry installer (5%)', { exact: true });
  await checkbox.check();
  const assistant = panel.getByLabel('SPIC paid to SPIC retry assistant (2%)', { exact: true });
  await assistant.check();
  const attempts: object[] = [];
  await page.route(`**/api/records/${row.entityId}/payment`, async route => {
    attempts.push(route.request().postDataJSON());
    const response = await route.fetch();
    if (attempts.length === 1) await route.fulfill({ status: 503, json: { error: { message: 'Receipt response interrupted.' } } });
    else await route.fulfill({ response });
  });
  await panel.getByRole('button', { name: 'Received', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText('Receipt response interrupted.');
  await expect(checkbox).toBeDisabled();
  await expect(assistant).toBeDisabled();
  await expect(panel.getByLabel('Payment details', { exact: true })).toBeDisabled();
  await panel.getByRole('button', { name: 'Received', exact: true }).click();
  await expect(page.locator('.completed-label')).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toEqual(attempts[1]);
});

test('an unconfirmed checklist save must retry details before switching to Received', async ({ page, request }) => {
  const account = await write(request, 'account', { name: `SPIC checklist retry ${Date.now()}` });
  for (const name of ['First installer', 'Second installer']) {
    await write(request, 'contact', { accountId: account.entityId, name, spicPercentage: 4 });
  }
  let row = await write<SalesRecord>(request, 'record', { accountId: account.entityId });
  for (const stage of ['follow_up', 'order_received', 'dispatched', 'delivered']) {
    row = await write(request, 'record', { stage }, row, '/stage');
  }
  await page.goto(`/records/${row.entityId}`);
  const panel = page.locator('.payment-panel');
  await panel.getByRole('checkbox').first().check();
  await panel.getByRole('checkbox').last().check();
  const attempts: object[] = [];
  await page.route(`**/api/records/${row.entityId}/payment`, async route => {
    attempts.push(route.request().postDataJSON());
    const response = await route.fetch();
    if (attempts.length === 1) await route.fulfill({ status: 503, json: { error: { message: 'Checklist response interrupted.' } } });
    else await route.fulfill({ response });
  });
  await panel.getByRole('button', { name: 'Save details', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText('Checklist response interrupted.');
  await expect(panel.getByRole('button', { name: 'Received', exact: true })).toBeDisabled();
  await expect(panel.getByRole('checkbox').first()).toBeDisabled();
  await panel.getByRole('button', { name: 'Save details', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Received', exact: true })).toBeEnabled();
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toEqual(attempts[1]);
  const saved = await (await request.get(`/api/entities/record/${row.entityId}`)).json();
  expect(saved.revision.data.spics.every((spic: { paid: boolean }) => spic.paid)).toBe(true);
  expect(saved.revision.data.paymentReceived).toBe(false);
  expect(saved.revision.data.stageDates.closed).toBeUndefined();
});
