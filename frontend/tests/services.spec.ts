import { expect, test } from '@playwright/test';
import type { Revision } from '../src/types';

test('next service opens in the current month calendar with List still available', async ({ page, request }) => {
  const identity = await (await request.get('/api/me')).json();
  await page.goto('/service/next-service');
  const calendar = page.getByRole('button', { name: 'Month calendar', exact: true });
  await expect(calendar).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('Month', { exact: true })).toHaveValue(identity.today.slice(0, 7));
  await expect(page.getByRole('table', { name: `Services in ${identity.today.slice(0, 7)}`, exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await expect(calendar).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByLabel('Due from', { exact: true })).toBeVisible();
  await page.reload();
  await expect(calendar).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('Month', { exact: true })).toHaveValue(identity.today.slice(0, 7));
});

test('multiple planned days stay independent and can be completed, cancelled or reopened', async ({ page, request }) => {
  const identity = await (await request.get('/api/me')).json();
  const id = () => crypto.randomUUID().replaceAll('-', '');
  const accountId = id(), company = `Independent plans ${Date.now()}`;
  const headers = { 'X-SalesTrackr-Request': '1', 'X-SalesTrackr-Generation': identity.generation };
  const account = await request.post('/api/accounts', { headers, data: {
    entityId: accountId, writeId: id(), baseRevision: null, data: { name: company },
  } });
  expect(account.ok(), await account.text()).toBe(true);
  await page.goto('/service/next-service');
  await page.getByLabel('Customer', { exact: true }).selectOption(accountId);
  await page.getByRole('button', { name: 'Add service plan', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Service plan', exact: true });
  await dialog.getByRole('button', { name: 'Clear dates', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Save service plan', exact: true })).toBeDisabled();
  await dialog.getByLabel('Calendar month', { exact: true }).fill('2032-12');
  for (const day of [10, 11, 12]) await dialog.getByRole('button', { name: `${day} Dec 2032`, exact: true }).click();
  await dialog.getByRole('button', { name: '10 Dec 2032', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '10 Dec 2032', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await dialog.getByRole('button', { name: '10 Dec 2032', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('3 dates selected');
  await dialog.getByLabel('Suggestion / service plan', { exact: true }).fill('Three-day maintenance schedule');
  const writes: object[] = [];
  await page.route('**/api/next-service', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    writes.push(route.request().postDataJSON());
    if (writes.length === 1) { await route.fetch(); await route.abort('failed'); }
    else await route.continue();
  });
  await dialog.getByRole('button', { name: 'Save service plan', exact: true }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '10 Dec 2032', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Clear dates', exact: true })).toBeDisabled();
  await expect(dialog.getByLabel('Calendar month', { exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Save service plan', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(writes).toHaveLength(2); expect(writes[1]).toEqual(writes[0]);
  await page.unroute('**/api/next-service');
  await page.getByRole('button', { name: 'List', exact: true }).click();
  const table = page.getByRole('table', { name: 'Next Service', exact: true });
  await expect(table.getByRole('row')).toHaveCount(4);
  expect((await (await request.get(`/api/service-records?accountId=${accountId}`)).json()).total).toBe(0);
  await page.getByRole('button', { name: 'Month calendar', exact: true }).click();
  await page.getByLabel('Month', { exact: true }).fill('2032-12');
  for (const day of [10, 11, 12]) await expect(page.getByRole('button', { name: `${day} Dec 2032: 1 service`, exact: true })).toContainText(company);
  await page.getByRole('button', { name: '11 Dec 2032: 1 service', exact: true }).click();
  await table.getByRole('button', { name: 'Change date / notes', exact: true }).click();
  await dialog.getByLabel('Next service date *', { exact: true }).fill('2032-12-14');
  await dialog.getByRole('button', { name: 'Save service plan', exact: true }).click();
  await expect(page.getByRole('button', { name: '11 Dec 2032: 0 services', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '10 Dec 2032: 1 service', exact: true }).click();
  await table.getByRole('button', { name: 'Mark completed', exact: true }).click();
  await page.getByRole('dialog', { name: 'Mark completed', exact: true }).getByRole('button', { name: 'Mark completed', exact: true }).click();
  await expect(page.getByRole('button', { name: '10 Dec 2032: 0 services', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '12 Dec 2032: 1 service', exact: true }).click();
  await table.getByRole('button', { name: 'Cancel plan', exact: true }).click();
  const cancel = page.getByRole('dialog', { name: 'Cancel plan', exact: true });
  await cancel.getByLabel('Reason *', { exact: true }).fill('Customer unavailable');
  await cancel.getByRole('button', { name: 'Cancel plan', exact: true }).click();
  await page.getByLabel('Plan status', { exact: true }).selectOption('all');
  await expect(page.getByRole('button', { name: '10 Dec 2032: 1 service', exact: true })).toContainText('Completed');
  await expect(page.getByRole('button', { name: '12 Dec 2032: 1 service', exact: true })).toContainText('Cancelled');
  await expect(page.getByRole('button', { name: '14 Dec 2032: 1 service', exact: true })).toContainText(company);
  await table.getByRole('button', { name: 'Reopen plan', exact: true }).click();
  await page.getByRole('dialog', { name: 'Reopen plan', exact: true }).getByRole('button', { name: 'Reopen plan', exact: true }).click();
  await expect(table).not.toContainText('Cancelled');
  expect((await (await request.get(`/api/service-records?accountId=${accountId}`)).json()).total).toBe(0);
});

test('duplicate scheduled dates show a clear error without saving part of a batch', async ({ page, request }) => {
  const identity = await (await request.get('/api/me')).json();
  const id = () => crypto.randomUUID().replaceAll('-', '');
  const accountId = id(), company = `Unique service plans ${Date.now()}`;
  const headers = { 'X-SalesTrackr-Request': '1', 'X-SalesTrackr-Generation': identity.generation };
  for (const [path, entityId, data] of [
    ['/accounts', accountId, { name: company }],
    ['/next-service', id(), { accountId, dates: ['2032-12-13'], suggestion: 'Original plan notes' }],
  ] as const) {
    const response = await request.post('/api' + path, { headers, data: {
      entityId, writeId: id(), baseRevision: null, data,
    } });
    expect(response.ok(), await response.text()).toBe(true);
  }
  await page.goto('/service/next-service');
  await page.getByLabel('Customer', { exact: true }).selectOption(accountId);
  await page.getByRole('button', { name: 'Add service plan', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Service plan', exact: true });
  await dialog.getByRole('button', { name: 'Clear dates', exact: true }).click();
  await dialog.getByLabel('Calendar month', { exact: true }).fill('2032-12');
  for (const day of [13, 14]) await dialog.getByRole('button', { name: `${day} Dec 2032`, exact: true }).click();
  await dialog.getByLabel('Suggestion / service plan', { exact: true }).fill('New plan notes');
  await dialog.getByRole('button', { name: 'Save service plan', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('already scheduled');
  await expect(dialog.getByRole('alert')).toContainText('2032-12-13');
  await expect(dialog.getByRole('alert')).toContainText('No changes were saved');
  const plans = (await (await request.get(`/api/next-service?accountId=${accountId}`)).json()).items;
  expect(plans).toHaveLength(1);
  expect(plans[0].suggestion).toBe('Original plan notes');
  await dialog.getByRole('button', { name: '13 Dec 2032', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save service plan', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await expect(page.getByRole('table', { name: 'Next Service', exact: true }).getByRole('row')).toHaveCount(3);
  await page.getByRole('button', { name: 'Month calendar', exact: true }).click();
  await page.getByLabel('Month', { exact: true }).fill('2032-12');
  await expect(page.getByRole('button', { name: '13 Dec 2032: 1 service', exact: true })).toContainText(company);
  await expect(page.getByRole('button', { name: '14 Dec 2032: 1 service', exact: true })).toContainText(company);
});

test('calendar date selection persists across months, protects unsaved choices and limits a batch', async ({ page, request }) => {
  const identity = await (await request.get('/api/me')).json();
  const id = () => crypto.randomUUID().replaceAll('-', '');
  const accountId = id(), company = `Date picker ${Date.now()}`;
  const response = await request.post('/api/accounts', {
    headers: { 'X-SalesTrackr-Request': '1', 'X-SalesTrackr-Generation': identity.generation },
    data: { entityId: accountId, writeId: id(), baseRevision: null, data: { name: company } },
  });
  expect(response.ok(), await response.text()).toBe(true);
  await page.goto('/service/next-service');
  await page.getByLabel('Customer', { exact: true }).selectOption(accountId);
  await page.getByRole('button', { name: 'Add service plan', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Service plan', exact: true });
  await dialog.getByLabel('Calendar month', { exact: true }).fill('2032-12');
  const lastDay = dialog.getByRole('button', { name: '31 Dec 2032', exact: true });
  await lastDay.focus();
  await lastDay.press('Space');
  await expect(lastDay).toHaveAttribute('aria-pressed', 'true');
  const warning = page.waitForEvent('dialog').then(async confirmation => {
    expect(confirmation.message()).toContain('Discard unsaved changes');
    await confirmation.dismiss();
  });
  await dialog.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await warning;
  await expect(lastDay).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('button', { name: 'Clear dates', exact: true }).click();
  await dialog.getByLabel('Calendar month', { exact: true }).fill('2032-01');
  for (let day = 1; day <= 31; day++) await dialog.getByRole('button', { name: `${day} Jan 2032`, exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('31 dates selected');
  await dialog.getByRole('button', { name: 'Next month', exact: true }).click();
  const leapDay = dialog.getByRole('button', { name: '29 Feb 2032', exact: true });
  await expect(leapDay).toBeDisabled();
  await dialog.getByRole('button', { name: 'Remove 31 Jan 2032', exact: true }).click();
  await expect(leapDay).toBeEnabled();
  await leapDay.click();
  await expect(dialog.getByRole('status')).toHaveText('31 dates selected');
  await expect(leapDay).toBeEnabled();
  await dialog.getByRole('button', { name: 'Clear dates', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('0 dates selected');
  await expect(dialog.getByRole('button', { name: 'Save service plan', exact: true })).toBeDisabled();
  await dialog.getByLabel('Calendar month', { exact: true }).fill('2032-12');
  await lastDay.click();
  await dialog.getByRole('button', { name: 'Next month', exact: true }).click();
  await expect(dialog.getByLabel('Calendar month', { exact: true })).toHaveValue('2033-01');
  await dialog.getByRole('button', { name: '1 Jan 2033', exact: true }).click();
  await dialog.getByRole('button', { name: 'Previous month', exact: true }).click();
  await expect(lastDay).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('button', { name: 'Today', exact: true }).click();
  await expect(dialog.getByLabel('Calendar month', { exact: true })).toHaveValue(identity.today.slice(0, 7));
  await expect(dialog.getByRole('status')).toHaveText('2 dates selected');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await dialog.getByRole('table', { name: 'Choose service dates', exact: true }).evaluate(element => element.scrollWidth <= element.clientWidth)).toBeTruthy();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
  const posting = page.waitForRequest(request => request.method() === 'POST' && request.url().endsWith('/api/next-service'));
  await dialog.getByRole('button', { name: 'Save service plan', exact: true }).click();
  expect((await posting).postDataJSON().data.dates).toEqual(['2032-12-31', '2033-01-01']);
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await expect(page.getByRole('table', { name: 'Next Service', exact: true }).getByRole('row')).toHaveCount(3);
  await page.getByRole('button', { name: 'Month calendar', exact: true }).click();
  await page.getByLabel('Month', { exact: true }).fill('2033-01');
  await page.getByRole('button', { name: '1 Jan 2033: 1 service', exact: true }).click();
  await page.getByRole('button', { name: 'Add service on this day', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '1 Jan 2033', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByRole('status')).toHaveText('1 date selected');
});

test('manual service dates support company/machine plans, safe retries and month/day navigation', async ({ page, request }) => {
  const identity = await (await request.get('/api/me')).json();
  const headers = { 'X-SalesTrackr-Request': '1', 'X-SalesTrackr-Generation': identity.generation };
  const id = () => crypto.randomUUID().replaceAll('-', '');
  async function write(path: string, data: object, current?: Revision<unknown>, method = 'POST') {
    const response = await request.fetch('/api' + path, { method, headers, data: {
      writeId: id(), entityId: current?.entityId || id(), baseRevision: current?.id || null, data,
    } });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()).revision as Revision<unknown>;
  }
  const company = `Calendar customer ${Date.now()}`;
  const model = await write('/models', { name: `Calendar model ${Date.now()}` });
  let account = await write('/accounts', { name: company });
  const machine = id();
  account = await write(`/accounts/${account.entityId}/machines/${machine}`, {
    id: machine, name: 'Calendar press', serialNumber: 'CAL-001', modelId: model.entityId,
  }, account, 'PUT');
  await page.goto('/service/next-service');
  await page.getByLabel('Customer', { exact: true }).selectOption(account.entityId);
  await page.getByRole('button', { name: 'Add service plan', exact: true }).click();
  let dialog = page.getByRole('dialog', { name: 'Service plan', exact: true });
  await expect(dialog.getByRole('combobox', { name: 'Customer *', exact: true })).toHaveValue(company);
  await dialog.getByRole('button', { name: 'Clear dates', exact: true }).click();
  await dialog.getByLabel('Calendar month', { exact: true }).fill('2032-02');
  await dialog.getByRole('button', { name: '29 Feb 2032', exact: true }).click();
  await dialog.getByLabel('Suggestion / service plan', { exact: true }).fill('Company-wide inspection');
  const writes: object[] = [];
  await page.route('**/api/next-service', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    writes.push(route.request().postDataJSON());
    if (writes.length === 1) { await route.fetch(); await route.abort('failed'); }
    else await route.continue();
  });
  await dialog.getByRole('button', { name: 'Save service plan', exact: true }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await dialog.getByRole('button', { name: 'Save service plan', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  await page.unroute('**/api/next-service');
  await page.getByRole('button', { name: 'List', exact: true }).click();
  const table = page.getByRole('table', { name: 'Next Service', exact: true });
  await expect(table).toContainText('Company-wide inspection');
  await expect(table.locator('a[href^="/service/records/"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Add service plan', exact: true }).click();
  dialog = page.getByRole('dialog', { name: 'Service plan', exact: true });
  await dialog.getByLabel('Machine', { exact: true }).selectOption(machine);
  await dialog.getByRole('button', { name: 'Clear dates', exact: true }).click();
  await dialog.getByLabel('Calendar month', { exact: true }).fill('2032-02');
  await dialog.getByRole('button', { name: '29 Feb 2032', exact: true }).click();
  await dialog.getByLabel('Suggestion / service plan', { exact: true }).fill('Check press bearings');
  await dialog.getByRole('button', { name: 'Save service plan', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(table.getByRole('row')).toHaveCount(3);
  await page.getByLabel('Machine', { exact: true }).selectOption('common');
  await expect(table.getByRole('row')).toHaveCount(2);
  await page.getByLabel('Machine', { exact: true }).selectOption('');
  await page.getByRole('button', { name: 'Month calendar', exact: true }).click();
  await page.getByLabel('Month', { exact: true }).fill('2032-02');
  const leapDay = page.getByRole('button', { name: /29.*2 services/ });
  await expect(leapDay).toContainText(company);
  await expect(leapDay).toContainText('Calendar press - CAL-001');
  await leapDay.click();
  await expect(table.getByRole('row')).toHaveCount(3);
  await table.getByRole('row').filter({ hasText: 'Common' }).getByRole('button', { name: 'Change date / notes', exact: true }).click();
  dialog = page.getByRole('dialog', { name: 'Service plan', exact: true });
  await dialog.getByLabel('Next service date *', { exact: true }).fill('2032-03-01');
  await dialog.getByRole('button', { name: 'Save service plan', exact: true }).click();
  await expect(page.getByRole('button', { name: /29.*1 service$/ })).toContainText('Calendar press');
  await page.getByRole('button', { name: 'Next month', exact: true }).click();
  await expect(page.getByLabel('Month', { exact: true })).toHaveValue('2032-03');
  await expect(table).toContainText('Company-wide inspection');
  await page.getByRole('button', { name: 'Previous month', exact: true }).click();
  await expect(page.getByLabel('Month', { exact: true })).toHaveValue('2032-02');
  await page.getByRole('button', { name: /29.*1 service$/ }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
  await expect(page.getByRole('region', { name: 'Selected day services', exact: true })).toContainText('Check press bearings');
  await table.getByRole('button', { name: 'Cancel plan', exact: true }).click();
  const removal = page.getByRole('dialog', { name: 'Cancel plan', exact: true });
  await removal.getByLabel('Reason *', { exact: true }).fill('Customer changed the maintenance schedule');
  await removal.getByRole('button', { name: 'Cancel plan', exact: true }).click();
  await expect(removal).toHaveCount(0);
  await expect(page.getByRole('button', { name: /29.*0 services/ })).toBeVisible();
  await page.getByRole('button', { name: 'Today', exact: true }).click();
  await expect(page.getByLabel('Month', { exact: true })).toHaveValue(identity.today.slice(0, 7));
});

test('month calendar loads every page and rejects a changing snapshot', async ({ page }) => {
  let changed = false;
  const offsets: number[] = [];
  await page.route('**/api/next-service?**', async route => {
    const url = new URL(route.request().url()), offset = Number(url.searchParams.get('offset') || 0);
    const month = url.searchParams.get('start');
    const rows = month === '2032-02-01' ? Array.from({ length: 201 }, (_, index) => ({
      entityId: `calendar-plan-${index}`, accountId: `calendar-account-${index}`, accountName: `Calendar visit ${index + 1}`,
      machineId: '', machineName: '', nextServiceOn: '2032-02-29', finishedOn: null, suggestion: '',
      status: 'scheduled', revisionId: `calendar-revision-${index}`, due: 'upcoming',
    })) : [];
    if (rows.length) offsets.push(offset);
    await route.fulfill({ json: { items: rows.slice(offset, offset + Number(url.searchParams.get('limit') || 25)),
      total: rows.length, generation: 'calendar-generation', sequence: changed && offset ? 2 : 1, complete: true, conflictCount: 0 } });
  });
  await page.goto('/service/next-service');
  await page.getByRole('button', { name: 'Month calendar', exact: true }).click();
  await page.getByLabel('Month', { exact: true }).fill('2032-02');
  const day = page.getByRole('button', { name: /29.*201 services/ });
  await expect(day).toContainText('+198 more');
  await day.click();
  await expect(page.getByRole('table', { name: 'Next Service', exact: true }).getByRole('row')).toHaveCount(202);
  expect(offsets).toEqual([0, 200]);
  await page.getByLabel('Month', { exact: true }).fill('2032-12');
  await page.getByRole('button', { name: 'Next month', exact: true }).click();
  await expect(page.getByLabel('Month', { exact: true })).toHaveValue('2033-01');
  changed = true;
  await page.getByLabel('Month', { exact: true }).fill('2032-02');
  await expect(page.getByRole('alert')).toContainText('Service plans changed while loading the calendar');
  await expect(page.getByRole('table', { name: 'Next Service', exact: true })).toHaveCount(0);
  changed = false;
  await page.getByRole('button', { name: 'Refresh plans', exact: true }).click();
  await expect(day).toBeVisible();
});

test('ServiceTrackr separates service navigation, overview and shared Settings', async ({ page, request }) => {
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
  async function switchWorkspace(name: string) {
    await page.getByRole('button', { name: 'Switch workspace', exact: true }).click();
    await page.getByRole('group', { name: 'Available workspaces' }).getByRole('link', { name: new RegExp(`^${name}`) }).click();
  }
  await page.goto('/');
  const salesNavigation = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(salesNavigation.locator(':scope > a:nth-of-type(-n+5)')).toHaveText(['Overview', 'Accounts', 'International', 'Models', 'All sales records']);
  await expect(salesNavigation.getByRole('link', { name: 'Engineers', exact: true })).toHaveCount(0);
  await expect(salesNavigation.getByRole('link', { name: 'All service records', exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Your service pipeline' })).toHaveCount(0);
  await switchWorkspace('ServiceTrackr');
  await expect(page).toHaveURL(/\/service$/);
  await expect(page.getByRole('heading', { name: 'Service overview', exact: true })).toBeVisible();
  await expect(salesNavigation).toHaveCount(0);
  const navigation = page.getByRole('navigation', { name: 'Service navigation' });
  const primaryLinks = navigation.locator(':scope > a:nth-of-type(-n+3)');
  const primaryLabels = ['Overview', 'Engineers', 'All service records'];
  await expect(primaryLinks).toHaveText(primaryLabels);
  await expect(page.locator('nav .nav-label')).toHaveText(['SERVICE PIPELINE']);
  await expect(navigation.getByRole('link')).toHaveText([...primaryLabels, 'Leads', 'In progress', 'Completed', 'Discarded', 'Next service plan']);
  const overview = page.getByRole('region', { name: 'Your service pipeline' });
  for (const name of ['Engineers', 'All service records', 'Next service plan']) {
    await expect(overview.getByRole('link', { name, exact: true })).toHaveCount(0);
  }
  await navigation.getByRole('link', { name: 'Engineers', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Engineers', exact: true })).toBeVisible();
  await expect(navigation.locator('a.active')).toHaveAttribute('href', '/service/engineers');
  await navigation.getByRole('link', { name: 'All service records', exact: true }).click();
  await expect(page).toHaveURL(/\/service\/records$/);
  await expect(page.getByRole('heading', { name: 'Service Records', exact: true })).toBeVisible();
  await expect(navigation.locator('a.active')).toHaveAttribute('href', '/service/records');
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
  await navigation.getByRole('link', { name: 'Overview', exact: true }).click();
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
    await expect(navigation.locator('a.active')).toHaveAttribute('href', `/service/records/view/${view}`);
    await expect(filters.locator('label')).toHaveText(['Customer', 'Machine']);
    await expect(filters.getByRole('combobox')).toHaveCount(2);
    await expect(filters.locator('input')).toHaveCount(0);
    await filters.getByLabel('Customer', { exact: true }).selectOption(account.entityId);
    await expect(page.getByRole('table', { name: 'Service records', exact: true }).getByRole('row')).toHaveCount(2);
    await navigation.getByRole('link', { name: 'Overview', exact: true }).click();
  }
  await navigation.getByRole('link', { name: 'Leads', exact: true }).click();
  await filters.getByLabel('Customer', { exact: true }).selectOption(account.entityId);
  await navigation.getByRole('link', { name: 'In progress', exact: true }).click();
  await expect(filters.getByLabel('Customer', { exact: true })).toHaveValue('');
  await navigation.getByRole('link', { name: 'Next service plan', exact: true }).click();
  await expect(page).toHaveURL(/\/service\/next-service$/);
  await expect(page.getByRole('combobox', { name: 'Customer', exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Machine', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await expect(page.getByRole('tabpanel')).toContainText('ServiceTrackr shares SalesTrackr');
  await switchWorkspace('ProductTrackr');
  await expect(page.getByRole('heading', { name: 'Every job. One clear next step.', exact: true })).toBeVisible();
  await expect(navigation).toHaveCount(0);
  await switchWorkspace('ServiceTrackr');
  await expect(page.getByRole('heading', { name: 'Service overview', exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(overview.getByRole('heading', { name: 'Your service pipeline' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
  await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
  await expect(primaryLinks).toHaveText(primaryLabels);
  await navigation.getByRole('link', { name: 'All service records', exact: true }).click();
  await expect(page).toHaveURL(/\/service\/records$/);
  await expect(page.getByRole('heading', { name: 'Service Records', exact: true })).toBeVisible();
  await expect(filters.locator('label')).toHaveText(['Customer', 'Machine']);
  await expect(page.locator('.app')).not.toHaveClass(/navigation-open/);
  await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
  await navigation.getByRole('link', { name: 'Engineers', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Engineers', exact: true })).toBeVisible();
  await expect(page.locator('.app')).not.toHaveClass(/navigation-open/);
  await switchWorkspace('SalesTrackr');
  await expect(page.getByRole('heading', { name: 'A clear view of your sales.', exact: true })).toBeVisible();
  await expect(navigation).toHaveCount(0);
  await switchWorkspace('ServiceTrackr');
  await expect(page.getByRole('heading', { name: 'Service overview', exact: true })).toBeVisible();
});

test('legacy service links preserve customer context and open the same shared Settings', async ({ page, request }) => {
  const identity = await (await request.get('/api/me')).json();
  const headers = { 'X-SalesTrackr-Request': '1', 'X-SalesTrackr-Generation': identity.generation };
  const newId = () => crypto.randomUUID().replaceAll('-', '');
  const accountId = newId(), recordId = newId(), customerName = `Service links ${Date.now()}`;
  const account = await request.post('/api/accounts', { headers, data: {
    writeId: newId(), entityId: accountId, baseRevision: null, data: { name: customerName },
  } });
  expect(account.ok(), await account.text()).toBe(true);
  const record = await request.post('/api/service-records', { headers, data: {
    writeId: newId(), entityId: recordId, baseRevision: null,
    data: { accountId, issueType: 'breakdown', coverage: 'amc' },
  } });
  expect(record.ok(), await record.text()).toBe(true);
  for (const [from, to] of [
    ['/engineers', '/service/engineers'],
    ['/service-records', '/service/records'],
    ['/service-records/view/leads', '/service/records/view/leads'],
    [`/service-records/${recordId}`, `/service/records/${recordId}`],
    ['/next-service', '/service/next-service'],
    ['/service-records/new', '/service/records/new'],
  ]) {
    const suffix = `?accountId=${accountId}#saved-link`;
    await page.goto(from + suffix);
    await expect(page).toHaveURL(new URL(to + suffix, page.url()).href);
    await expect(page.getByRole('button', { name: 'Switch workspace', exact: true })).toContainText('ServiceTrackr');
  }
  await expect(page.getByRole('combobox', { name: 'Customer *', exact: true })).toHaveValue(customerName);
  await page.goto(`/accounts/${accountId}`);
  await expect(page.getByRole('region', { name: 'Service filters' })).toHaveCount(0);
  await page.getByRole('link', { name: 'View service history', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/service/records\\?accountId=${accountId}$`));
  const customer = page.getByRole('combobox', { name: 'Customer', exact: true });
  await expect(customer).toHaveValue(accountId);
  await expect(page.getByRole('table', { name: 'Service records', exact: true }).getByRole('row')).toHaveCount(2);
  const unscoped = page.waitForRequest(req => {
    const url = new URL(req.url());
    return url.pathname === '/api/service-records' && !url.searchParams.has('accountId');
  });
  await customer.selectOption('');
  await unscoped;
  await expect(customer).toHaveValue('');
  await page.goto('/service/settings?tab=backup#shared');
  await expect(page).toHaveURL(/\/settings\?tab=backup#shared$/);
  await expect(page.getByRole('tab', { name: 'Backup and recovery', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('All three Trackrs are included.', { exact: true })).toBeVisible();
  await page.goto('/service/unknown-page');
  await expect(page.getByRole('heading', { name: 'ServiceTrackr page not found', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Return to ServiceTrackr', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Service overview', exact: true })).toBeVisible();
});

test('switching out of ServiceTrackr protects an unsaved service form', async ({ page }) => {
  await page.goto('/service/records/new');
  await page.getByLabel('Issue description', { exact: true }).fill('Keep this service draft.');
  await page.getByRole('button', { name: 'Switch workspace', exact: true }).click();
  const sales = page.getByRole('group', { name: 'Available workspaces' }).getByRole('link', { name: /^SalesTrackr/ });
  page.once('dialog', dialog => dialog.dismiss());
  await sales.click();
  await expect(page).toHaveURL(/\/service\/records\/new$/);
  await expect(page.getByLabel('Issue description', { exact: true })).toHaveValue('Keep this service draft.');
  page.once('dialog', dialog => dialog.accept());
  await sales.click();
  await expect(page.getByRole('heading', { name: 'A clear view of your sales.', exact: true })).toBeVisible();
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
  await expect(page).toHaveURL(/\/service\/records\/new\?/);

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
  await page.goto('/service/engineers');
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
  await page.goto('/service/records/new');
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
  await page.goto('/service/next-service');
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await expect(page.getByRole('table', { name: 'Next Service', exact: true })).toContainText(company);
  await page.goto(recordUrl);
  await editField('Next service date', '');
  const cleared = (await (await page.request.get(`/api/service-records/${recordId}/detail`)).json()).revision.data;
  expect(cleared).toEqual({ ...saved, nextServiceOn: null, fileRoutingLocked: true });
  await page.goto('/service/next-service');
  await page.getByRole('button', { name: 'List', exact: true }).click();
  const preservedPlans = page.getByRole('table', { name: 'Next Service', exact: true }).getByRole('row').filter({ hasText: company });
  await expect(preservedPlans).toHaveCount(2);
  await expect(preservedPlans.filter({ hasText: '1 Dec 2030' })).toHaveCount(1);
  await expect(preservedPlans.filter({ hasText: '3 Feb 2031' })).toHaveCount(1);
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
