import { expect, test, type APIRequestContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Account, Revision } from '../src/types';
import { selectCountryFilter } from './country-filter.helpers';

async function createAccount(request: APIRequestContext, data: Partial<Account>) {
  const headers = { 'X-SalesTrackr-Request': '1' };
  const prepared = await request.post('/api/writes/prepare', { headers, data: { entityType: 'account' } });
  expect(prepared.ok()).toBe(true);
  const response = await request.post('/api/accounts', {
    headers, data: { ...await prepared.json(), baseRevision: null, data },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).revision as Revision<Account>;
}

test('account notes preserve text and expose clickable web links in a mobile-friendly box', async ({ page, request }) => {
  const link = 'https://example.com/komori?model=G40&lang=en';
  const longLink = `https://example.com/evidence/${'a'.repeat(350)}`;
  const notes = [
    `Komori: ${link}.`,
    'Brochure (https://example.com/Komori_(press)).',
    'Supplier: www.jsd-komor.com/contact,',
    'Older evidence: HTTP://EXAMPLE.COM/history;',
    `Repeated: ${link}.`,
    `Long evidence: ${longLink}`,
    '<script>window.notesExecuted = true</script>',
    'Unsafe: javascript:alert(1), data:text/html,<img src=x onerror=alert(1)>',
  ].join('\n');
  const account = await createAccount(request, { name: `Linked notes ${randomUUID()}`, notes });
  await page.goto(`/accounts/${account.entityId}`);
  const box = page.getByRole('region', { name: 'Saved account notes', exact: true }).locator('.account-notes-content');
  await expect(box).toHaveJSProperty('textContent', notes);
  const links = box.getByRole('link');
  await expect(links).toHaveCount(6);
  await expect(links.nth(0)).toHaveAttribute('href', link);
  await expect(links.nth(1)).toHaveAttribute('href', 'https://example.com/Komori_(press)');
  await expect(links.nth(1)).toHaveText('https://example.com/Komori_(press)');
  await expect(links.nth(2)).toHaveAttribute('href', 'https://www.jsd-komor.com/contact');
  await expect(links.nth(3)).toHaveAttribute('href', 'http://example.com/history');
  await expect(links.nth(4)).toHaveAttribute('href', link);
  await expect(links.nth(5)).toHaveAttribute('href', longLink);
  for (const anchor of await links.all()) {
    await expect(anchor).toHaveAttribute('target', '_blank');
    await expect(anchor).toHaveAttribute('rel', 'noopener noreferrer');
  }
  await expect(box.locator('script, img')).toHaveCount(0);
  expect(await page.evaluate(() => Reflect.get(window, 'notesExecuted'))).toBeUndefined();
  await page.context().route('https://example.com/**', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><title>Notes link</title>',
  }));
  const opening = page.waitForEvent('popup');
  await links.nth(0).click();
  const popup = await opening;
  await expect(popup).toHaveURL(link);
  expect(await popup.evaluate(() => window.opener)).toBeNull();
  await popup.close();
  await page.getByRole('button', { name: 'Edit account', exact: true }).click();
  await expect(page.getByLabel('Account notes', { exact: true })).toHaveValue(notes);
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(box).toBeVisible();
  expect(await box.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('account notes handle empty text and edited non-links without changing stored content', async ({ page, request }) => {
  const account = await createAccount(request, { name: `Plain notes ${randomUUID()}` });
  await page.goto(`/accounts/${account.entityId}`);
  const box = page.getByRole('region', { name: 'Saved account notes', exact: true }).locator('.account-notes-content');
  await expect(box).toHaveText('No notes yet.');
  await expect(box.getByRole('link')).toHaveCount(0);
  const notes = 'Plain notes\nMalformed: https:// and https://?broken.\nNot links: javascript:alert(1), data:text/plain,hello, file:///tmp/test.';
  await page.getByRole('button', { name: 'Edit account', exact: true }).click();
  await page.getByLabel('Account notes', { exact: true }).fill(notes);
  await page.getByRole('button', { name: 'Save account', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.reload();
  await expect(box).toHaveJSProperty('textContent', notes);
  await expect(box.getByRole('link')).toHaveCount(0);
  await page.getByRole('button', { name: 'Edit account', exact: true }).click();
  await expect(page.getByLabel('Account notes', { exact: true })).toHaveValue(notes);
});

test('city and state are optional on create and edit and persist after reload', async ({ page }) => {
  test.setTimeout(60000);
  const name = `Location ${randomUUID()}`;
  let creates = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/accounts') creates++;
  });
  await page.goto('/accounts/new');
  await page.getByLabel('Company name *', { exact: true }).fill(name);
  await page.getByLabel('Location / address', { exact: true }).fill('Unit 12, Industrial Road');
  const city = page.getByLabel('City', { exact: true });
  const state = page.getByLabel('State', { exact: true });
  const country = page.getByLabel('Country', { exact: true });
  await expect(country).toHaveValue('India');
  const submit = page.getByRole('button', { name: 'Create account', exact: true });
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible({ timeout: 15000 });
  expect(creates).toBe(1);
  await page.getByRole('button', { name: 'Edit account', exact: true }).click();
  await expect(city).toHaveValue('');
  await expect(state).toHaveValue('');
  await expect(country).toHaveValue('India');
  await city.fill('Mumbai');
  await state.selectOption('Maharashtra');
  await page.getByRole('button', { name: 'Save account', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.page-header p')).toContainText('Mumbai, Maharashtra', { timeout: 15000 });
  await page.getByRole('button', { name: 'Edit account', exact: true }).click();
  await city.fill('');
  await state.selectOption('');
  await page.getByRole('button', { name: 'Save account', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.reload();
  await page.getByRole('button', { name: 'Edit account', exact: true }).click();
  await expect(city).toHaveValue('');
  await expect(state).toHaveValue('');
});

test('default country can be changed or cleared without being reset on edit', async ({ page }) => {
  test.setTimeout(60000);
  const name = `Country ${randomUUID()}`;
  await page.goto('/accounts/new');
  await page.getByLabel('Company name *', { exact: true }).fill(name);
  const country = page.getByLabel('Country', { exact: true });
  await expect(country).toHaveValue('India');
  const state = page.getByLabel('State', { exact: true });
  await expect(country).toHaveJSProperty('tagName', 'SELECT');
  await expect(country.locator('option[value="Pak"]')).toHaveCount(0);
  await expect(country.getByRole('option', { name: 'Pakistan', exact: true })).toHaveCount(1);
  await country.selectOption('Pakistan');
  await expect(state).toHaveJSProperty('tagName', 'INPUT');
  await country.selectOption('India');
  await expect(state).toHaveJSProperty('tagName', 'SELECT');
  await expect(state.locator('option[value="Ladakh"]')).toHaveCount(1);
  await expect(state.locator('option[value="Delhi"]')).toHaveCount(1);
  await country.selectOption('Canada');
  await expect(state).toHaveJSProperty('tagName', 'INPUT');
  await state.fill('Ontario');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible({ timeout: 15000 });
  await page.reload();
  await page.getByRole('button', { name: 'Edit account', exact: true }).click();
  await expect(country).toHaveValue('Canada');
  await expect(state).toHaveValue('Ontario');
  await country.selectOption('India');
  await expect(state).toHaveJSProperty('tagName', 'SELECT');
  await expect(state).toHaveValue('Ontario');
  await state.selectOption('Delhi');
  await country.selectOption('Canada');
  await expect(state).toHaveValue('Delhi');
  await state.fill('Ontario');
  await country.selectOption('');
  await page.getByRole('button', { name: 'Save account', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.reload();
  await page.getByRole('button', { name: 'Edit account', exact: true }).click();
  await expect(country).toHaveValue('');
});

test('saved city suggestions are scoped, deduplicated and reused when saving', async ({ page, request }) => {
  test.setTimeout(90000);
  const suffix = randomUUID().slice(0, 8);
  const cityName = `Demo City ${suffix}`;
  await createAccount(request, { name: `First city ${suffix}`, city: cityName, state: 'Maharashtra' });
  await createAccount(request, { name: `Repeated city ${suffix}`, city: `demo   city ${suffix}`, state: 'Maharashtra' });
  await createAccount(request, {
    name: `Foreign city ${suffix}`, country: 'Canada', state: 'Ontario', city: `Other City ${suffix}`,
  });
  await page.goto('/accounts/new');
  const country = page.getByLabel('Country', { exact: true });
  const state = page.getByLabel('State', { exact: true });
  const city = page.getByLabel('City', { exact: true });
  await state.selectOption('Maharashtra');
  await city.focus();
  const options = page.getByRole('listbox', { name: 'Saved cities', exact: true });
  await expect(options.getByRole('option', { name: cityName, exact: true })).toHaveCount(1);
  await expect(options.getByRole('option', { name: `Other City ${suffix}`, exact: true })).toHaveCount(0);
  await city.fill(`  demo   CITY ${suffix}  `);
  await expect(options.getByRole('option', { name: cityName, exact: true })).toBeVisible();
  await page.getByLabel('Company name *', { exact: true }).fill(`City reuse ${randomUUID()}`);
  await expect(city).toHaveValue(cityName);
  const saved = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/accounts');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  const result = await (await saved).json();
  expect(result.revision.data.city).toBe(cityName);
  await expect(page.getByRole('button', { name: 'Edit account', exact: true })).toBeVisible({ timeout: 15000 });
  await page.getByRole('button', { name: 'Edit account', exact: true }).click();
  await country.selectOption('Canada');
  await state.fill('Ontario');
  await city.focus();
  await expect(options.getByRole('option', { name: `Other City ${suffix}`, exact: true })).toHaveCount(1);
  await expect(options.getByRole('option', { name: cityName, exact: true })).toHaveCount(0);
  await page.route('**/api/accounts/cities?**', route => route.abort());
  await state.fill('Quebec');
  await expect(page.getByText('Suggestions unavailable. You can still enter a city.', { exact: true })).toBeVisible();
  await city.fill(`New City ${suffix}`);
  await page.getByRole('button', { name: 'Save account', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.page-header p')).toContainText(`New City ${suffix}`);
});

test('city dropdown supports selection, keyboard navigation and custom entry without losing unsaved changes', async ({ page }) => {
  await page.route('**/api/accounts/cities?**', route => route.fulfill({ json: { cities: ['Mumbai', 'Pune'] } }));
  await page.goto('/accounts/new');
  const city = page.getByRole('combobox', { name: 'City', exact: true });
  const options = page.getByRole('listbox', { name: 'Saved cities', exact: true });
  const toggle = page.getByRole('button', { name: 'Toggle city suggestions', exact: true });
  await city.focus();
  await expect(options.getByRole('option')).toHaveCount(2);
  await options.getByRole('option', { name: 'Pune', exact: true }).click();
  await expect(city).toHaveValue('Pune');
  await expect(city).toBeFocused();
  await expect(city).toHaveAttribute('aria-expanded', 'false');
  const leaving = page.waitForEvent('dialog');
  const navigating = page.getByRole('link', { name: 'All accounts', exact: true }).click();
  const warning = await leaving;
  expect(warning.message()).toContain('discard unsaved changes');
  await warning.dismiss();
  await navigating;
  await expect(page).toHaveURL(/\/accounts\/new$/);
  await toggle.click();
  await expect(options.getByRole('option')).toHaveCount(2);
  await city.press('ArrowUp');
  await expect(options.getByRole('option', { name: 'Pune', exact: true })).toHaveAttribute('aria-selected', 'true');
  await city.press('ArrowDown');
  await expect(options.getByRole('option', { name: 'Mumbai', exact: true })).toHaveAttribute('aria-selected', 'true');
  await city.press('Escape');
  await expect(options).toHaveCount(0);
  await expect(city).toHaveValue('Pune');
  await page.getByLabel('Company name *', { exact: true }).fill(`Dropdown ${randomUUID()}`);
  const submit = page.getByRole('button', { name: 'Create account', exact: true });
  await expect(submit).toBeEnabled();
  await city.fill('mum');
  await expect(options.getByRole('option')).toHaveText(['Mumbai']);
  await city.press('ArrowDown');
  await city.press('Enter');
  await expect(city).toHaveValue('Mumbai');
  await expect(submit).toBeEnabled();
  await expect(page).toHaveURL(/\/accounts\/new$/);
  await toggle.click();
  await city.press('Tab');
  await expect(options).toHaveCount(0);
  await city.fill('New City');
  await expect(page.getByText('No saved cities match. You can enter a new city.', { exact: true })).toBeVisible();
  await city.press('Enter');
  await expect(options).toHaveCount(0);
  await expect(city).toHaveValue('New City');
  await expect(submit).toBeEnabled();
  await page.setViewportSize({ width: 390, height: 844 });
  await toggle.click();
  await expect(options.getByRole('option')).toHaveCount(2);
  const bounds = await options.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('domestic state filters reset pagination and PDF exports every matching page', async ({ page, request }) => {
  test.setTimeout(90000);
  const prefix = `Directory ${randomUUID().slice(0, 8)}`;
  for (let index = 0; index < 26; index++) {
    await createAccount(request, {
      name: `${prefix} ${String(index).padStart(2, '0')}`,
      address: `Unit ${index}, Industrial Road`, city: 'Pune', state: 'Maharashtra', country: 'India',
    });
  }
  await createAccount(request, { name: `${prefix} Mumbai`, country: 'India', city: 'Mumbai', state: 'Maharashtra' });
  await createAccount(request, { name: `${prefix} other state`, city: 'Pune', state: 'Karnataka', country: 'India' });
  await createAccount(request, { name: `${prefix} Canada`, city: 'Pune', state: 'Maharashtra', country: 'Canada' });
  await page.goto('/accounts');
  const table = page.getByRole('table', { name: 'Accounts', exact: true });
  await page.getByLabel('Search accounts', { exact: true }).fill(prefix);
  await expect(page.locator('.pagination')).toContainText('28 accounts');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(table.locator('tbody tr')).toHaveCount(4);
  await page.getByLabel('State', { exact: true }).fill('MAHARASHTRA');
  await expect(page.getByRole('button', { name: 'Previous', exact: true })).toBeDisabled();
  await expect(page.locator('.pagination')).toContainText('27 accounts');
  await expect(table.locator('tbody tr')).toHaveCount(24);
  await expect(table).not.toContainText(`${prefix} Mumbai`);
  await expect(table).not.toContainText(`${prefix} other state`);
  await expect(table).not.toContainText(`${prefix} Canada`);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(table.locator('tbody tr')).toHaveCount(3);
  const requested = page.waitForRequest(request => new URL(request.url()).pathname === '/api/accounts/pdf');
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Create PDF', exact: true }).click();
  const url = new URL((await requested).url());
  expect(Object.fromEntries(url.searchParams)).toEqual({ search: prefix, market: 'domestic', state: 'MAHARASHTRA', country: 'India' });
  const download = await downloading;
  expect(download.suggestedFilename()).toBe('accounts.pdf');
  const file = test.info().outputPath('accounts.pdf');
  await download.saveAs(file);
  expect((await readFile(file)).subarray(0, 5).toString()).toBe('%PDF-');
  await page.screenshot({ path: test.info().outputPath('accounts-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.locator('.sidebar').evaluate(element => element.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
  await expect(page.getByRole('button', { name: 'Create PDF', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('accounts-mobile.png'), fullPage: true });
  await page.getByLabel('State', { exact: true }).fill('Gujarat');
  await expect(page.getByText('No accounts found', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters', exact: true }).click();
  await expect(page.getByLabel('State', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('Search accounts', { exact: true })).toHaveValue('');
});

test('legacy misspelled countries require an explicit correction in the account editor', async ({ page }) => {
  await page.route('**/api/entities/account/legacy-country-demo', route => route.fulfill({ json: {
    revision: { id: 'legacy-country-revision', entityId: 'legacy-country-demo', entityType: 'account', parents: [],
      data: { name: 'Legacy country example', country: 'Pak', state: '', city: '', notes: '', address: '', taxReference: '' } },
    complete: true, conflicted: false, conflictCount: 0,
  } }));
  await page.goto('/accounts/legacy-country-demo');
  await page.getByRole('button', { name: 'Edit account', exact: true }).click();
  const country = page.getByRole('combobox', { name: 'Country', exact: true });
  await expect(country).toHaveValue('Pak');
  await expect(page.getByText('The saved country is not recognised. Choose the correct country before saving.', { exact: true })).toBeVisible();
  await expect(country.locator('option[value="Pak"]')).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Save account', exact: true })).toBeDisabled();
  await country.selectOption('Pakistan');
  await expect(page.getByRole('button', { name: 'Save account', exact: true })).toBeEnabled();
});

test('an unavailable country list blocks account saves rather than allowing free text', async ({ page }) => {
  await page.route('**/api/accounts/countries', route => route.abort());
  await page.goto('/accounts/new');
  await page.getByLabel('Company name *', { exact: true }).fill(`Country lookup ${randomUUID()}`);
  await expect(page.getByRole('alert')).toContainText('Could not load countries');
  await expect(page.getByRole('combobox', { name: 'Country', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Create account', exact: true })).toBeDisabled();
});

test('the country selected for an account is saved under the same name used by the world map', async ({ page }) => {
  test.setTimeout(60000);
  const name = `Pakistan selection ${randomUUID()}`;
  await page.goto('/accounts/new');
  await page.getByLabel('Company name *', { exact: true }).fill(name);
  await page.getByRole('combobox', { name: 'Country', exact: true }).selectOption('Pakistan');
  const response = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/accounts');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  const stored = await (await response).json();
  expect(stored.revision.data.country).toBe('Pakistan');
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible({ timeout: 30000 });
  await page.getByRole('link', { name: 'International accounts', exact: true }).click();
  const map = page.getByRole('group', { name: 'World map of accounts', exact: true });
  await map.getByRole('button', { name: /^Pakistan: \d+ accounts$/ }).first().click();
  await expect(page.getByRole('combobox', { name: 'Country', exact: true })).toHaveValue(/^Pakistan \(/);
  await page.getByLabel('Search country accounts', { exact: true }).fill(name);
  await expect(page.getByRole('table', { name: 'Accounts', exact: true }).locator('tbody tr')).toHaveCount(1);
  await expect(page.getByRole('table', { name: 'Accounts', exact: true })).toContainText(name);
  await page.reload();
  await selectCountryFilter(page, 'country:pakistan');
  await page.getByLabel('Search country accounts', { exact: true }).fill(name);
  await expect(page.getByRole('table', { name: 'Accounts', exact: true })).toContainText(name);
});
