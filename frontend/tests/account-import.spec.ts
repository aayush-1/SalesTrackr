import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import type { Account, Revision } from '../src/types';
import type { CountryCatalog } from '../src/pages/account-country-names';
import { selectCountryFilter } from './country-filter.helpers';

test('JSON is the default template and imports Account fields with duplicate and missing-country handling', async ({ page, request }) => {
  test.setTimeout(60000);
  const prefix = `JSON ${randomUUID()}`;
  await page.goto('/accounts');
  await page.getByRole('button', { name: 'Bulk upload', exact: true }).click();
  await expect(page.getByLabel('Template format', { exact: true })).toHaveValue('json');
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download JSON template', exact: true }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('accounts-template.json');
  const filename = test.info().outputPath('accounts-template.json');
  await download.saveAs(filename);
  const accounts = JSON.parse(await readFile(filename, 'utf8'));
  expect(accounts[0].country).toBe('India');
  expect(accounts[0]).toMatchObject({ contactName: '', email: '', phone: '', designation: '' });
  Object.assign(accounts[0], { name: `${prefix} Japan`, country: 'JP', state: 'Tokyo', city: 'Tokyo',
    address: 'Unit 1\nIndustrial Road', taxReference: '001234567', notes: 'JSON notes\n日本' });
  accounts.push({ name: `${prefix} Missing country` }, { ...accounts[0] });
  await page.getByLabel('Import file', { exact: true }).setInputFiles({ name: 'accounts-template.json',
    mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(accounts)) });
  await expect(page.getByText('2 new accounts, 1 duplicates skipped, 0 invalid rows.', { exact: false })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole('button', { name: 'Import 2 accounts', exact: true }).click();
  await expect(page.getByText('Import complete. 2 of 2 accounts imported.', { exact: true })).toBeVisible({ timeout: 30000 });
  const result = await (await request.get(`/api/accounts?search=${encodeURIComponent(prefix)}`)).json();
  expect(result.items).toHaveLength(2);
  const japan = result.items.find((row: Revision<Account>) => row.data.country === 'Japan');
  expect(japan.data).toMatchObject({ name: accounts[0].name, country: 'Japan', city: 'Tokyo', state: 'Tokyo',
    address: accounts[0].address, taxReference: '001234567', notes: accounts[0].notes });
  expect((await (await request.get(`/api/contacts?accountId=${japan.entityId}`)).json()).items).toHaveLength(0);
  expect(result.items.find((row: Revision<Account>) => row.data.name.endsWith('Missing country')).data.country).toBe('');
});

test('malformed JSON and incorrect field types cannot be imported', async ({ page }) => {
  let writes = 0;
  page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/accounts') writes++; });
  await page.goto('/accounts');
  await page.getByRole('button', { name: 'Bulk upload', exact: true }).click();
  const file = page.getByLabel('Import file', { exact: true });
  await file.setInputFiles({ name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from('{') });
  await expect(page.getByRole('alert')).toContainText('valid UTF-8 JSON');
  await file.setInputFiles({ name: 'invalid.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify([{ name: `JSON preview ${randomUUID()}` }, { name: 'Invalid city', city: 123 }])) });
  await expect(page.getByRole('alert')).toContainText('Fix the invalid rows');
  await expect(page.getByRole('button', { name: 'Import 1 accounts', exact: true })).toBeDisabled();
  expect(writes).toBe(0);
});

test('downloaded CSV template imports every actual Account field and remains editable', async ({ page, request }) => {
  test.setTimeout(60000);
  const name = `Template ${randomUUID()}`;
  await page.goto('/accounts');
  await page.getByRole('button', { name: 'Bulk upload', exact: true }).click();
  await page.getByLabel('Template format', { exact: true }).selectOption('csv');
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download CSV template', exact: true }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('accounts-template.csv');
  const filename = test.info().outputPath('accounts-template.csv');
  await download.saveAs(filename);
  const template = await readFile(filename, 'utf8');
  const row = `${name},India,Maharashtra,Pune,"Unit 12, Industrial Road",001234567,"Demo notes, template validation"\r\n`;
  await page.getByLabel('Import file', { exact: true }).setInputFiles({ name: 'accounts-template.csv',
    mimeType: 'text/csv', buffer: Buffer.from(template + row) });
  await expect(page.getByText('1 new accounts, 0 duplicates skipped, 0 invalid rows.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Import 1 accounts', exact: true }).click();
  await expect(page.getByText('Import complete. 1 of 1 accounts imported.', { exact: true })).toBeVisible({ timeout: 30000 });
  const result = await (await request.get(`/api/accounts?search=${encodeURIComponent(name)}`)).json();
  expect(result.items).toHaveLength(1);
  expect(result.items[0].data).toMatchObject({ name, country: 'India', state: 'Maharashtra', city: 'Pune',
    address: 'Unit 12, Industrial Road', taxReference: '001234567', notes: 'Demo notes, template validation' });
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await page.goto(`/accounts/${result.items[0].entityId}`);
  await page.getByRole('button', { name: 'Edit account', exact: true }).click();
  await expect(page.getByLabel('Company name *', { exact: true })).toHaveValue(name);
  await expect(page.getByLabel('Country', { exact: true })).toHaveValue('India');
  await expect(page.getByLabel('State', { exact: true })).toHaveValue('Maharashtra');
  await expect(page.getByLabel('City', { exact: true })).toHaveValue('Pune');
  await expect(page.getByLabel('Location / address', { exact: true })).toHaveValue('Unit 12, Industrial Road');
  await expect(page.getByLabel('GST / tax reference', { exact: true })).toHaveValue('001234567');
  await expect(page.getByLabel('Account notes', { exact: true })).toHaveValue('Demo notes, template validation');
});

test('CSV preview skips duplicates and imports contact and machine information without overwriting', async ({ page, request }) => {
  const prefix = `CSV ${randomUUID().slice(0, 8)}`;
  let writes = 0;
  page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/accounts') writes++; });
  await page.goto('/accounts');
  await expect(page.getByRole('tab', { name: 'Bulk upload', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Bulk upload', exact: true }).click();
  await page.getByLabel('Import file', { exact: true }).setInputFiles({ name: 'companies.csv', mimeType: 'text/csv', buffer: Buffer.from(
    `Company,Country,Location,Category,Komori machine(s),Email,Phone,Website\n"${prefix} Japan",Japan,"Tokyo, Japan",Historical,Lithrone GL-440,sales@example.com,+81 123,https://example.com\n${prefix} Taiwan,Taiwan,Taipei,Operator,Lithrone 40,,,\n${prefix} Japan,Japan,,,,,,\n`,
  ) });
  await expect(page.getByText('2 new accounts, 1 duplicates skipped, 0 invalid rows.', { exact: false })).toBeVisible();
  expect(writes).toBe(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByText('Review details', { exact: true }).first().click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const lastDetails = page.getByText('Review details', { exact: true }).last();
  await lastDetails.focus();
  await lastDetails.press('Tab');
  await expect(page.getByRole('button', { name: 'Close dialog', exact: true })).toBeFocused();
  await page.getByRole('button', { name: 'Import 2 accounts', exact: true }).click();
  await expect(page.getByText('Import complete. 2 of 2 accounts imported.', { exact: true })).toBeVisible({ timeout: 15000 });
  expect(writes).toBe(2);
  const result = await (await request.get(`/api/accounts?search=${encodeURIComponent(prefix)}`)).json();
  expect(result.total).toBe(2);
  const japan = result.items.find((row: Revision<Account>) => row.data.country === 'Japan');
  expect(japan.data.notes).toContain('Category: Historical');
  expect(japan.data.notes).toContain('Phone: +81 123');
  expect(japan.data.notes).toContain('sales@example.com');
  const contacts = await (await request.get(`/api/contacts?accountId=${japan.entityId}`)).json();
  expect(contacts.items.map((item: { data: unknown }) => item.data)).toEqual([{
    accountId: japan.entityId, name: japan.data.name, email: 'sales@example.com', phone: '+81 123', designation: '', spicPercentage: null,
  }]);
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await page.getByRole('link', { name: 'International', exact: true }).click();
  await selectCountryFilter(page, 'country:japan');
  await page.getByLabel('Search country accounts').fill(prefix);
  const table = page.getByRole('table', { name: 'Accounts', exact: true });
  await expect(table.locator('tbody tr')).toHaveCount(1);
  await expect(table).toContainText(`${prefix} Japan`);
  await expect(table).not.toContainText(`${prefix} Taiwan`);
});

test('Excel country tabs are previewed and imported together, preserving evidence', async ({ page, request }) => {
  test.setTimeout(60000);
  const prefix = `Excel ${randomUUID().slice(0, 8)}`;
  const filename = test.info().outputPath('countries.xlsx');
  const python = path.resolve('..', '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  execFileSync(python, ['-c', [
    'import sys', 'from openpyxl import Workbook', 'from openpyxl.comments import Comment',
    'book = Workbook()', 'book.remove(book.active)',
    'for country in ("Japan", "Taiwan"):',
    ' sheet = book.create_sheet(country)',
    ' sheet.append(["Company", "Country", "Komori machine(s)", "Contact name", "Email"])',
    ' sheet.append([sys.argv[2] + " " + country, country, "Komori GL-440", "Alex", "alex@example.org"])',
    ' sheet["C2"].hyperlink = "https://example.com/equipment"',
    ' sheet["C2"].comment = Comment("2024 manufacturer evidence; verify current ownership", "Source")',
    'book.save(sys.argv[1])',
  ].join('\n'), filename, prefix]);
  await page.goto('/accounts');
  await page.getByRole('button', { name: 'Bulk upload', exact: true }).click();
  await page.getByLabel('Import file', { exact: true }).setInputFiles(filename);
  await expect(page.getByRole('table', { name: 'Account upload preview' })).toContainText('Taiwan, row 2');
  await page.getByRole('button', { name: 'Import 2 accounts', exact: true }).click();
  await expect(page.getByText('Import complete. 2 of 2 accounts imported.', { exact: true })).toBeVisible({ timeout: 45000 });
  const result = await (await request.get(`/api/accounts?search=${encodeURIComponent(prefix)}`)).json();
  expect(result.items).toHaveLength(2);
  for (const row of result.items) {
    expect(row.data.notes).toContain('https://example.com/equipment');
    expect(row.data.notes).toContain('verify current ownership');
    const contacts = await (await request.get(`/api/contacts?accountId=${row.entityId}`)).json();
    expect(contacts.items[0].data).toMatchObject({ accountId: row.entityId, name: 'Alex', email: 'alex@example.org' });
  }
});

test('invalid rows block import until the file is corrected', async ({ page }) => {
  await page.goto('/accounts');
  await page.getByRole('button', { name: 'Bulk upload', exact: true }).click();
  await page.getByLabel('Import file', { exact: true }).setInputFiles({ name: 'invalid.csv', mimeType: 'text/csv',
    buffer: Buffer.from('Company,Country\nValid demo,Japan\n,Taiwan\n') });
  await expect(page.getByRole('alert')).toContainText('Fix the invalid rows');
  await expect(page.getByRole('button', { name: 'Import 1 accounts', exact: true })).toBeDisabled();
});

test('retry confirms a lost response using the same write ID instead of duplicating accounts', async ({ page, request }) => {
  const prefix = `Retry ${randomUUID().slice(0, 8)}`;
  const ids: string[] = [];
  let loseResponse = true;
  await page.route('**/api/accounts', async route => {
    if (route.request().method() !== 'POST') { await route.continue(); return; }
    ids.push(route.request().postDataJSON().writeId);
    if (loseResponse) {
      loseResponse = false;
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort('failed');
    } else await route.continue();
  });
  await page.goto('/accounts');
  await page.getByRole('button', { name: 'Bulk upload', exact: true }).click();
  await page.getByLabel('Import file', { exact: true }).setInputFiles({ name: 'retry.csv', mimeType: 'text/csv',
    buffer: Buffer.from(`Company,Country\n${prefix} First,Japan\n${prefix} Second,Taiwan\n`) });
  await page.getByRole('button', { name: 'Import 2 accounts', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Connection lost');
  await expect(page.getByRole('link', { name: 'New account', exact: true })).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByRole('button', { name: 'Close dialog', exact: true })).toBeDisabled();
  await expect(page.getByLabel('Import file', { exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Retry remaining accounts', exact: true }).click();
  await expect(page.getByText('Import complete. 2 of 2 accounts imported.', { exact: true })).toBeVisible({ timeout: 15000 });
  expect(ids).toHaveLength(3);
  expect(ids[0]).toBe(ids[1]);
  expect(ids[2]).not.toBe(ids[0]);
  const result = await (await request.get(`/api/accounts?search=${encodeURIComponent(prefix)}`)).json();
  expect(result.total).toBe(2);
});

test('retry a lost JSON contact save without creating another account or contact', async ({ page, request }) => {
  const name = `Contact retry ${randomUUID()}`;
  const ids: string[] = [];
  let writes = 0;
  page.on('request', req => { if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/accounts') writes++; });
  await page.route('**/api/contacts', async route => {
    ids.push(route.request().postDataJSON().writeId);
    if (ids.length === 1) {
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort('failed');
    } else await route.continue();
  });
  await page.goto('/accounts');
  await page.getByRole('button', { name: 'Bulk upload', exact: true }).click();
  const row = { name, contactName: 'Jo', designation: 'Manager', email: 'jo@example.org', phone: '+1 234' };
  await page.getByLabel('Import file', { exact: true }).setInputFiles({ name: 'contacts.json',
    mimeType: 'application/json', buffer: Buffer.from(JSON.stringify([row, row])) });
  await page.getByRole('button', { name: 'Import 1 accounts', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('account saved');
  await expect(page.getByLabel('Import file', { exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Retry remaining accounts' }).click();
  await expect(page.getByText('Import complete.', { exact: false })).toBeVisible();
  expect(writes).toBe(1);
  expect(ids).toEqual([ids[0], ids[0]]);
  const accountId = (await (await request.get(`/api/accounts?search=${encodeURIComponent(name)}`)).json()).items[0].entityId;
  const contacts = await (await request.get(`/api/contacts?accountId=${accountId}`)).json();
  expect(contacts.items).toHaveLength(1);
  expect(contacts.items[0].data).toEqual({ accountId, name: 'Jo', designation: 'Manager', email: row.email, phone: row.phone, spicPercentage: null });
});

test('bulk upload rejects misspelled countries without importing accounts', async ({ page }) => {
  let writes = 0;
  page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/accounts') writes++; });
  await page.goto('/accounts');
  await page.getByRole('button', { name: 'Bulk upload', exact: true }).click();
  await page.getByLabel('Import file', { exact: true }).setInputFiles({ name: 'countries.csv', mimeType: 'text/csv',
    buffer: Buffer.from('Company,Country\nCountry selection example,Pakistan\nCountry abbreviation example,Pak\nCountry typo example,Japna\n') });
  await expect(page.getByRole('table', { name: 'Account upload preview' })).toContainText('Select a country from the list');
  await expect(page.getByRole('alert')).toContainText('Fix the invalid rows');
  await expect(page.getByRole('button', { name: 'Import 1 accounts', exact: true })).toBeDisabled();
  expect(writes).toBe(0);
});

test('every country selectable from the backend catalogue has a matching interactive map location', async ({ page, request }) => {
  const response = await request.get('/api/accounts/countries');
  expect(response.ok()).toBe(true);
  const catalog: CountryCatalog = await response.json();
  const rows = catalog.countries.map((country, index) => ({ id: `catalog-revision-${index}`, entityId: `catalog-account-${index}`,
    entityType: 'account', parents: [], data: { name: `${country} Company`, country, address: '', notes: '', taxReference: '' } }));
  await page.route('**/api/accounts?**', route => {
    const offset = Number(new URL(route.request().url()).searchParams.get('offset') || 0);
    return route.fulfill({ json: { items: rows.slice(offset, offset + 200), total: rows.length,
      complete: true, conflictCount: 0, generation: null, storageBackend: 'drive' } });
  });
  await page.goto('/international');
  const map = page.getByRole('group', { name: 'World map of accounts', exact: true });
  await expect(map).toBeVisible();
  await expect.poll(async () => {
    const labels = await map.getByRole('button').evaluateAll(elements => elements.map(element => element.getAttribute('aria-label')));
    return catalog.countries.filter(country => country !== 'India' && !labels.includes(`${country}: 1 accounts`));
  }).toEqual([]);
  const country = page.getByRole('combobox', { name: 'Country', exact: true });
  await country.click();
  await expect(page.getByRole('listbox', { name: 'Country options', exact: true }).getByRole('option')).toHaveCount(catalog.countries.length);
  await country.press('Escape');
  await expect(page.locator('.world-map-unmatched')).toHaveCount(0);
  await map.getByRole('button', { name: 'Antarctica: 1 accounts', exact: true }).click();
  await expect(country).toHaveValue('Antarctica (1)');
  await expect(page.getByRole('table', { name: 'Accounts', exact: true })).toContainText('Antarctica Company');
  await expect(page.getByText('Antarctica uses an approximate polar marker.', { exact: true })).toBeVisible();
  const islands = map.getByRole('button', { name: 'U.S. Outlying Islands: 1 accounts', exact: true }).first();
  await islands.focus();
  await islands.press('Enter');
  await expect(page.getByRole('table', { name: 'Accounts', exact: true })).toContainText('U.S. Outlying Islands Company');
});

test('country totals include later account pages, normalize names and keep missing countries separate', async ({ page }) => {
  const rows = Array.from({ length: 204 }, (_, index) => ({
    id: `revision-${index}`, entityId: `account-${index}`, entityType: 'account', parents: [],
    createdAt: '2026-12-26T00:00:00Z', actor: 'demo', action: 'demo', reason: '',
    data: { name: `Company ${String(index).padStart(3, '0')}`, address: '', notes: '', taxReference: '',
      country: index < 200 ? 'Japan' : index === 200 ? 'Taiwan' : index === 201 ? '' : index === 202 ? ' japan ' : 'South Korea' },
  }));
  await page.route('**/api/accounts?**', route => {
    const params = new URL(route.request().url()).searchParams;
    const offset = Number(params.get('offset') || 0), limit = Number(params.get('limit') || 100);
    return route.fulfill({ json: { items: rows.slice(offset, offset + limit), total: rows.length,
      complete: true, conflictCount: 0, syncedAt: null, generation: null, storageBackend: 'drive' } });
  });
  await page.goto('/international');
  const country = page.getByRole('combobox', { name: 'Country', exact: true });
  await country.click();
  await expect(page.getByRole('option', { name: 'Japan (201)', exact: true })).toHaveCount(1);
  await country.press('Escape');
  await selectCountryFilter(page, 'country:taiwan');
  const table = page.getByRole('table', { name: 'Accounts', exact: true });
  await expect(table.locator('tbody tr')).toHaveCount(1);
  await expect(table).toContainText('Company 200');
  await selectCountryFilter(page, 'country:');
  await expect(table).toContainText('Company 201');
  await selectCountryFilter(page, 'country:japan');
  await expect(table.locator('tbody tr')).toHaveCount(24);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(table).toContainText('Company 024');
  await page.getByRole('button', { name: 'Taiwan: 1 accounts', exact: true }).click();
  await expect(country).toHaveValue('Taiwan (1)');
  await expect(page.getByRole('button', { name: 'Previous', exact: true })).toBeDisabled();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('world map and dropdown share selection, support aliases, small countries and keyboard access', async ({ page }) => {
  const countries = ['Japan', 'Singapore', 'United States', 'USA', 'UAE', 'United Arab Emirates', 'Laos', 'Brunei', 'Hong Kong', 'Macao', 'Unmapped Demo Region'];
  const rows = countries.map((country, index) => ({ id: `revision-${index}`, entityId: `account-${index}`, entityType: 'account', parents: [],
    createdAt: '2026-12-26T00:00:00Z', actor: 'demo', action: 'demo', reason: '',
    data: { name: `Map Company ${index}`, country, address: '', notes: '', taxReference: '' } }));
  await page.route('**/api/accounts?**', route => route.fulfill({ json: {
    items: rows, total: rows.length, complete: true, conflictCount: 0, syncedAt: null, generation: null, storageBackend: 'drive',
  } }));
  await page.goto('/international');
  const country = page.getByRole('combobox', { name: 'Country', exact: true });
  await country.click();
  await expect(page.getByRole('option', { name: 'United States (2)', exact: true })).toHaveCount(1);
  await expect(page.getByRole('option', { name: 'United Arab Emirates (2)', exact: true })).toHaveCount(1);
  await country.press('Escape');
  const singapore = page.getByRole('button', { name: 'Singapore: 1 accounts', exact: true });
  await singapore.focus();
  await singapore.press('Enter');
  await expect(country).toHaveValue('Singapore (1)');
  await expect(page.getByRole('table', { name: 'Accounts', exact: true })).toContainText('Map Company 1');
  await page.getByRole('button', { name: 'Zoom in world map', exact: true }).click();
  await expect(page.locator('.world-map-shapes')).toHaveAttribute('transform', /scale\(1\.5\)/);
  await page.getByRole('button', { name: 'Reset world map zoom', exact: true }).click();
  await expect(page.locator('.world-map-shapes')).toHaveAttribute('transform', /scale\(1\)/);
  await selectCountryFilter(page, 'country:unitedstates');
  await expect(page.getByRole('button', { name: 'United States: 2 accounts', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('table', { name: 'Accounts', exact: true }).locator('tbody tr')).toHaveCount(2);
  await selectCountryFilter(page, 'country:unmappeddemoregion');
  await expect(page.getByRole('table', { name: 'Accounts', exact: true })).toContainText('Map Company 10');
  await expect(page.getByText('1 country name(s) could not be placed on this map.', { exact: false })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('country-map-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await selectCountryFilter(page, 'country:japan');
  await expect(page.getByRole('button', { name: 'Japan: 1 accounts', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('country-map-mobile.png'), fullPage: true });
});

test('refresh resets a country selection that no longer has accounts', async ({ page }) => {
  let countryName = 'Japan';
  await page.route('**/api/accounts?**', route => route.fulfill({ json: {
    items: [{ id: 'revision-1', entityId: 'account-1', entityType: 'account', parents: [],
      createdAt: '2026-12-26T00:00:00Z', actor: 'demo', action: 'demo', reason: '',
      data: { name: `${countryName} Company`, country: countryName, address: '', notes: '', taxReference: '' } }],
    total: 1, complete: true, conflictCount: 0, syncedAt: null, generation: null, storageBackend: 'drive',
  } }));
  await page.goto('/international');
  const country = page.getByRole('combobox', { name: 'Country', exact: true });
  await selectCountryFilter(page, 'country:japan');
  countryName = 'Taiwan';
  await page.getByRole('button', { name: 'Refresh data', exact: true }).click();
  await expect(country).toHaveValue('All countries (1)');
  await expect(page.getByRole('table', { name: 'Accounts', exact: true })).toContainText('Taiwan Company');
});
