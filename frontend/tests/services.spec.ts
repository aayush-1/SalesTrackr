import { expect, test } from '@playwright/test';
import type { Revision } from '../src/types';

test('service navigation uses primary directories and overview cards open scoped lists', async ({ page, request }) => {
  const identity = await (await request.get('/api/me')).json();
  const headers = { 'X-SalesTrackr-Request': '1', 'X-SalesTrackr-Generation': identity.generation };
  const newId = () => crypto.randomUUID().replaceAll('-', '');
  async function save(path: string, data: object, current?: Revision<unknown>) {
    const response = await request.post(`/api${path}`, { headers, data: {
      writeId: newId(), entityId: current?.entityId || newId(), baseRevision: current?.id || null, data,
    } });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()).revision as Revision<unknown>;
  }
  const account = await save('/accounts', { name: `Service navigation ${Date.now()}` });
  const engineer = await save('/engineers', { name: 'Navigation sample engineer', phone: '555-0105', engineerType: 'both' });
  for (const status of ['lead', 'in_progress', 'completed', 'discarded']) {
    let row = await save('/service-records', { accountId: account.entityId, engineerIds: [engineer.entityId], issueType: 'breakdown', coverage: 'amc' });
    const base = `/service-records/${row.entityId}`;
    if (['in_progress', 'completed'].includes(status)) row = await save(`${base}/stage`, { status: 'in_progress' }, row);
    if (status === 'completed') await save(`${base}/stage`, { status: 'completed', activities: 'Completed inspection' }, row);
    if (status === 'discarded') await save(`${base}/discard`, { reason: 'Sample duplicate' }, row);
  }
  const counts = (await (await request.get('/api/service-records/summary')).json()).counts;
  await page.goto('/');
  const mainNavigation = page.getByRole('navigation', { name: 'Main navigation' });
  const navigation = page.getByRole('group', { name: 'Service navigation' });
  const primaryLinks = mainNavigation.locator(':scope > a:nth-of-type(-n+6)');
  const primaryLabels = ['Overview', 'Accounts', 'Models', 'Engineers', 'All sales records', 'All service records'];
  await expect(primaryLinks).toHaveText(primaryLabels);
  await expect(page.locator('nav .nav-label')).toHaveText(['PIPELINE & COLLECTIONS', 'SERVICE']);
  await expect(navigation.getByRole('link')).toHaveText(['Leads', 'In progress', 'Completed', 'Discarded', 'Next service plan']);
  const overview = page.getByRole('region', { name: 'Your service pipeline' });
  for (const name of ['Engineers', 'All service records', 'Next service plan']) {
    await expect(overview.getByRole('link', { name, exact: true })).toHaveCount(0);
  }
  await mainNavigation.getByRole('link', { name: 'Engineers', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Engineers', exact: true })).toBeVisible();
  await expect(mainNavigation.locator('a.active')).toHaveAttribute('href', '/engineers');
  await mainNavigation.getByRole('link', { name: 'All service records', exact: true }).click();
  await expect(page).toHaveURL(/\/service-records$/);
  await expect(page.getByRole('heading', { name: 'Service Records', exact: true })).toBeVisible();
  await expect(mainNavigation.locator('a.active')).toHaveAttribute('href', '/service-records');
  const filters = page.getByRole('region', { name: 'Service filters' });
  await expect(filters.locator('label')).toHaveText(['Customer', 'Machine']);
  await expect(filters.getByRole('combobox')).toHaveCount(2);
  await expect(filters.locator('input')).toHaveCount(0);
  await filters.getByLabel('Customer', { exact: true }).selectOption(account.entityId);
  const machineQuery = page.waitForRequest(req => {
    const url = new URL(req.url());
    return url.pathname === '/api/service-records' && url.searchParams.get('accountId') === account.entityId
      && url.searchParams.get('machineId') === 'common';
  });
  await filters.getByLabel('Machine', { exact: true }).selectOption('common');
  await machineQuery;
  await expect(page.getByRole('table', { name: 'Service records', exact: true }).getByRole('row')).toHaveCount(4);
  await filters.getByLabel('Customer', { exact: true }).selectOption('');
  await expect(filters.getByLabel('Machine', { exact: true })).toHaveValue('');
  await mainNavigation.getByRole('link', { name: 'Overview', exact: true }).click();
  const cases = [
    ['leads', 'New service leads', 'Service leads', 'lead'],
    ['in-progress', 'Services in progress', 'Services in progress', 'in_progress'],
    ['completed', 'Completed services', 'Completed services', 'completed'],
    ['discarded', 'Discarded services', 'Discarded services', ''],
  ];
  for (const [view, label, heading, status] of cases) {
    const card = overview.getByRole('link', { name: new RegExp(label) });
    await expect(card.locator('strong')).toHaveText(String(counts[view]));
    const queried = page.waitForRequest(req => {
      const url = new URL(req.url());
      return url.pathname === '/api/service-records' && url.searchParams.get('discarded') === String(view === 'discarded')
        && (url.searchParams.get('status') || '') === status;
    });
    await card.click();
    await queried;
    await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    await expect(navigation.locator('a.active')).toHaveAttribute('href', `/service-records/view/${view}`);
    await expect(filters.locator('label')).toHaveText(['Customer', 'Machine']);
    await expect(filters.getByRole('combobox')).toHaveCount(2);
    await expect(filters.locator('input')).toHaveCount(0);
    await filters.getByLabel('Customer', { exact: true }).selectOption(account.entityId);
    await expect(page.getByRole('table', { name: 'Service records', exact: true }).getByRole('row')).toHaveCount(2);
    await mainNavigation.getByRole('link', { name: 'Overview', exact: true }).click();
  }
  await navigation.getByRole('link', { name: 'Leads', exact: true }).click();
  await filters.getByLabel('Customer', { exact: true }).selectOption(account.entityId);
  await navigation.getByRole('link', { name: 'In progress', exact: true }).click();
  await expect(filters.getByLabel('Customer', { exact: true })).toHaveValue('');
  await navigation.getByRole('link', { name: 'Next service plan', exact: true }).click();
  await expect(page).toHaveURL(/\/next-service$/);
  await expect(page.getByRole('combobox', { name: 'Customer', exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Machine', exact: true })).toBeVisible();
  await page.goto('/');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(overview.getByRole('heading', { name: 'Your service pipeline' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
  await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
  await expect(primaryLinks).toHaveText(primaryLabels);
  await mainNavigation.getByRole('link', { name: 'All service records', exact: true }).click();
  await expect(page).toHaveURL(/\/service-records$/);
  await expect(page.getByRole('heading', { name: 'Service Records', exact: true })).toBeVisible();
  await expect(filters.locator('label')).toHaveText(['Customer', 'Machine']);
  await expect(page.locator('.app')).not.toHaveClass(/navigation-open/);
  await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
  await mainNavigation.getByRole('link', { name: 'Engineers', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Engineers', exact: true })).toBeVisible();
  await expect(page.locator('.app')).not.toHaveClass(/navigation-open/);
});

test('service customer picker supports prefill, keyboard search and safe machine resets', async ({ page, request }) => {
  const identity = await (await request.get('/api/me')).json();
  const headers = { 'X-SalesTrackr-Request': '1', 'X-SalesTrackr-Generation': identity.generation };
  const newId = () => crypto.randomUUID().replaceAll('-', '');
  async function save(path: string, data: object, current?: Revision<unknown>, method = 'POST') {
    const response = await request.fetch(`/api${path}`, { method, headers, data: {
      writeId: newId(), entityId: current?.entityId || newId(), baseRevision: current?.id || null, data,
    } });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()).revision as Revision<unknown>;
  }
  const prefix = `Picker customer ${Date.now()}`;
  const firstName = `${prefix} A`, secondName = `${prefix} B`;
  const model = await save('/models', { name: `${prefix} model` });
  const first = await save('/accounts', { name: firstName });
  const second = await save('/accounts', { name: secondName });
  const machineId = newId();
  await save(`/accounts/${first.entityId}/machines/${machineId}`, {
    id: machineId, name: 'Customer-specific machine', modelId: model.entityId,
  }, first, 'PUT');
  await page.route('**/api/accounts?**', async route => {
    const url = new URL(route.request().url());
    url.searchParams.set('limit', '1');
    await route.fulfill({ response: await route.fetch({ url: url.toString() }) });
  });
  await page.goto(`/accounts/${first.entityId}`);
  await page.getByRole('link', { name: 'New service record', exact: true }).click();
  const customer = page.getByRole('combobox', { name: 'Customer *', exact: true });
  const choices = page.getByRole('listbox', { name: 'Customers', exact: true });
  const machine = page.getByLabel('Machine', { exact: true });
  await expect(customer).toHaveValue(firstName);
  await expect(page.getByLabel('Search customer', { exact: true })).toHaveCount(0);
  await expect(page.locator('form')).not.toHaveAttribute('data-dirty', 'true');
  await customer.click();
  await customer.press('Escape');
  await expect(customer).toHaveAttribute('aria-expanded', 'false');
  await expect(customer).toHaveValue(firstName);
  await page.getByRole('button', { name: 'Toggle customer options', exact: true }).click();
  await choices.getByRole('option', { name: secondName, exact: true }).click();
  await expect(customer).toHaveValue(secondName);
  await expect(page.locator('form')).toHaveAttribute('data-dirty', 'true');
  await customer.fill(firstName);
  await customer.press('Enter');
  await machine.selectOption(machineId);
  await customer.click();
  await choices.getByRole('option', { name: firstName, exact: true }).click();
  await expect(machine).toHaveValue(machineId);

  const writes: string[] = [];
  page.on('request', req => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/service-records') writes.push(req.url());
  });
  await customer.fill(`No such customer ${prefix}`);
  await expect(page.getByText('No matching customers.', { exact: true })).toBeVisible();
  await expect(machine).toHaveValue('');
  await expect(machine).toBeDisabled();
  await page.getByRole('button', { name: 'Create service record', exact: true }).click();
  await expect(customer).toHaveJSProperty('validationMessage', 'Choose a customer from the list.');
  expect(writes).toHaveLength(0);
  await expect(page).toHaveURL(/\/service-records\/new\?/);

  await page.setViewportSize({ width: 390, height: 844 });
  await customer.fill(prefix.toUpperCase());
  await expect(choices.getByRole('option')).toHaveText([firstName, secondName]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
  await customer.press('ArrowDown');
  await expect(choices.getByRole('option', { selected: true })).toHaveText(firstName);
  await customer.press('ArrowUp');
  await expect(choices.getByRole('option', { selected: true })).toHaveText(secondName);
  await customer.press('Enter');
  await expect(customer).toHaveValue(secondName);
  await expect(choices).toHaveCount(0);
  await expect(machine.locator('option')).toHaveText(['Common']);
  await page.getByRole('button', { name: 'Create service record', exact: true }).click();
  await expect(page.getByRole('heading', { name: /^SR-/ })).toBeVisible();
  const recordId = page.url().split('/').at(-1)!;
  const detail = await (await request.get(`/api/service-records/${recordId}/detail`)).json();
  expect(detail.revision.data.accountId).toBe(second.entityId);
  expect(detail.revision.data.machineId).toBeNull();
  expect(writes).toHaveLength(1);
});

test('engineers, service stages, report retry, withdrawal and next service', async ({ page }) => {
  const suffix = Date.now(), company = `Service demo ${suffix}`, engineer = `Engineer ${suffix}`;
  await page.goto('/engineers');
  await page.getByRole('button', { name: 'Add engineer', exact: true }).click();
  await page.getByLabel('Engineer name *', { exact: true }).fill(engineer);
  await page.getByLabel('Phone *', { exact: true }).fill('555-0100');
  await page.getByLabel('Type *', { exact: true }).selectOption('both');
  await page.getByRole('button', { name: 'Save engineer', exact: true }).click();
  await expect(page.getByRole('table', { name: 'Engineers' })).toContainText(engineer);
  await page.goto('/accounts/new');
  await page.getByLabel('Company name *', { exact: true }).fill(company);
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(page.getByRole('heading', { name: company, exact: true })).toBeVisible();
  await page.goto('/service-records/new');
  const customer = page.getByRole('combobox', { name: 'Customer *', exact: true });
  await expect(page.getByLabel('Search customer', { exact: true })).toHaveCount(0);
  await customer.fill(`No such customer ${suffix}`);
  await expect(page.getByText('No matching customers.', { exact: true })).toBeVisible();
  await expect(page.getByRole('listbox', { name: 'Customers', exact: true }).getByRole('option')).toHaveCount(0);
  await customer.fill(company.toUpperCase());
  await page.getByRole('option', { name: company, exact: true }).click();
  await expect(customer).toHaveValue(company);
  await expect(customer).toHaveAttribute('aria-expanded', 'false');
  await page.getByLabel('Type of issue *', { exact: true }).selectOption('preventive_without_spares');
  await page.getByLabel('Service coverage *', { exact: true }).selectOption('amc');
  await page.getByRole('button', { name: 'Create service record', exact: true }).click();
  await expect(page.getByRole('heading', { name: /^SR-/ })).toBeVisible();
  const recordUrl = page.url();
  const recordId = recordUrl.split('/').at(-1)!;
  const noteLabels = ['Issue description', 'Activities performed', 'Suggestion / next service plan', 'Customer feedback'];
  for (const label of noteLabels) {
    const box = page.getByRole('region', { name: label, exact: true });
    await expect(box.getByRole('heading', { name: label, exact: true })).toBeVisible();
    await expect(box.getByRole('button', { name: `Edit ${label}`, exact: true })).toBeVisible();
    await expect(box.getByText('Not added', { exact: true })).toBeVisible();
  }
  async function editField(label: string, value: string) {
    await page.getByRole('button', { name: `Edit ${label}`, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `Edit ${label}`, exact: true });
    await expect(dialog.getByRole('textbox').or(dialog.locator('input[type="date"]'))).toHaveCount(1);
    await dialog.getByLabel(label, { exact: true }).fill(value);
    await dialog.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(dialog).toHaveCount(0);
  }
  const issueDescription = `Filter needs cleaning and inspection.\nCheck seals and lubrication.\nReference: ${'FILTER'.repeat(60)}`;
  await editField('Issue description', issueDescription);
  const issueBox = page.getByRole('region', { name: 'Issue description', exact: true });
  await expect(issueBox.locator('p')).toHaveJSProperty('textContent', issueDescription);
  await expect(issueBox.locator('p')).toHaveCSS('white-space', 'pre-wrap');
  await editField('Activities performed', 'Preliminary inspection recorded.');
  await page.getByRole('button', { name: 'Edit Engineers on duty', exact: true }).click();
  await page.getByRole('dialog').getByRole('checkbox', { name: new RegExp(engineer) }).check();
  await page.getByRole('dialog').getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  for (const [label, value] of [['Type of issue', 'preventive_with_spares'], ['Service coverage', 'complimentary']]) {
    await page.getByRole('button', { name: `Edit ${label}`, exact: true }).click();
    await page.getByRole('dialog').getByLabel(label, { exact: true }).selectOption(value);
    await page.getByRole('dialog').getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }
  await expect(issueBox.locator('p')).toHaveJSProperty('textContent', issueDescription);
  await page.getByRole('button', { name: 'Start service', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm service stage', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Complete service', exact: true })).toBeVisible();
  await editField('Suggestion / next service plan', 'Check the filter after 30 days.');
  await page.getByRole('button', { name: 'Complete service', exact: true }).click();
  await page.getByLabel('Activities performed *', { exact: true }).fill('Cleaned, lubricated and inspected filters.');
  await page.getByRole('dialog').getByLabel('Suggestion / next service plan', { exact: true }).fill('Replace filter at next visit.');
  await page.getByLabel('Next service date', { exact: true }).fill('2030-12-01');
  await page.getByRole('button', { name: 'Confirm service stage', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await editField('Customer feedback', 'Satisfied with the service.');
  await editField('Next service date', '2031-02-03');
  const saved = (await (await page.request.get(`/api/service-records/${recordId}/detail`)).json()).revision.data;
  expect(saved.issueDescription).toBe(issueDescription);
  expect(saved.activities).toBe('Cleaned, lubricated and inspected filters.');
  expect(saved.suggestion).toBe('Replace filter at next visit.');
  expect(saved.customerFeedback).toBe('Satisfied with the service.');
  expect(saved.nextServiceOn).toBe('2031-02-03');
  expect(saved.status).toBe('completed');
  expect(saved.coverage).toBe('complimentary');
  expect(saved.issueType).toBe('preventive_with_spares');
  expect(saved.engineers).toHaveLength(1);
  expect(saved.engineers[0].name).toBe(engineer);
  await expect(page.getByText('20 MB limit', { exact: true })).toBeVisible();
  await expect(page.getByText('Reports stay private;', { exact: false })).toHaveCount(0);
  await page.getByLabel('Upload service report', { exact: true }).setInputFiles({
    name: 'invalid-report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('<html>not a PDF</html>'),
  });
  await page.getByRole('button', { name: 'Upload report', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('file contents do not match');
  await expect(page.getByLabel('Upload service report', { exact: true })).toBeEnabled();
  let lose = true;
  await page.route('**/uploads/*/content', async route => {
    if (!lose) return route.continue();
    lose = false; await route.fetch(); await route.abort('failed');
  });
  await page.getByLabel('Upload service report', { exact: true }).setInputFiles({
    name: 'service-report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% Synthetic report\n%%EOF\n'),
  });
  await page.getByRole('button', { name: 'Upload report', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Retry same upload', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Retry same upload', exact: true }).click();
  const reports = page.getByRole('table', { name: 'Service reports', exact: true });
  await expect(reports.getByRole('row')).toHaveCount(2);
  await expect(page.getByRole('button', { name: 'Edit Machine', exact: true })).toHaveCount(0);
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download service-report.pdf', exact: true }).click();
  expect((await downloaded).suggestedFilename()).toContain('SR-');
  await page.getByRole('button', { name: 'Withdraw', exact: true }).click();
  await page.getByLabel('Withdrawal reason *', { exact: true }).fill('Superseded scan');
  await page.getByRole('button', { name: 'Withdraw report', exact: true }).click();
  await expect(page.getByText('No reports attached.', { exact: true })).toBeVisible();
  await page.getByRole('checkbox', { name: 'Show withdrawn reports' }).check();
  await expect(reports).toContainText('Withdrawn: Superseded scan');
  await page.goto('/next-service');
  await expect(page.getByRole('table', { name: 'Next Service', exact: true })).toContainText(company);
  await page.goto(recordUrl);
  await editField('Next service date', '');
  const cleared = (await (await page.request.get(`/api/service-records/${recordId}/detail`)).json()).revision.data;
  expect(cleared).toEqual({ ...saved, nextServiceOn: null, fileRoutingLocked: true });
  await page.goto('/next-service');
  await expect(page.getByRole('table', { name: 'Next Service', exact: true }).getByRole('row').filter({ hasText: company })).toHaveCount(0);
  await page.goto(recordUrl);
  await page.getByRole('button', { name: 'Edit service', exact: true }).click();
  await expect(page.getByLabel('Machine', { exact: true })).toBeDisabled();
  await page.getByRole('dialog').getByLabel('Customer feedback', { exact: true }).fill('Machine working normally');
  await page.getByRole('button', { name: 'Save service', exact: true }).click();
  await expect(page.getByText('Machine working normally', { exact: true }).first()).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
  for (const label of noteLabels) {
    const box = page.getByRole('region', { name: label, exact: true });
    await box.scrollIntoViewIfNeeded();
    const edit = await box.getByRole('button', { name: `Edit ${label}`, exact: true }).boundingBox();
    const content = await box.locator('p').boundingBox();
    expect(edit!.y + edit!.height).toBeLessThanOrEqual(content!.y);
    expect(await box.evaluate(element => element.scrollWidth <= element.clientWidth)).toBeTruthy();
  }
  await page.getByRole('button', { name: 'Discard service', exact: true }).click();
  await page.getByLabel('Reason *', { exact: true }).fill('Test record is no longer needed');
  await page.getByRole('button', { name: 'Confirm discard', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  for (const field of ['Issue description', 'Activities performed', 'Suggestion / next service plan', 'Customer feedback', 'Next service date', 'Type of issue', 'Service coverage', 'Engineers on duty']) {
    await expect(page.getByRole('button', { name: `Edit ${field}`, exact: true })).toHaveCount(0);
  }
  await expect(issueBox.locator('p')).toHaveJSProperty('textContent', issueDescription);
});
