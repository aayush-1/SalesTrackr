import { expect, test } from '@playwright/test';

test('typing filters country options without applying arbitrary text, with keyboard and map selection', async ({ page }) => {
  const rows = ['India', 'Pakistan', 'Macao'].map((country, index) => ({ id: `search-revision-${index}`,
    entityId: `search-account-${index}`, entityType: 'account', parents: [],
    data: { name: `${country} search example`, country, address: '', notes: '', taxReference: '' } }));
  let lastFilter = '';
  await page.route('**/api/accounts?**', route => {
    const params = new URL(route.request().url()).searchParams;
    lastFilter = params.get('country') || '';
    const matching = rows.filter(row => !lastFilter || row.data.country === lastFilter);
    return route.fulfill({ json: { items: matching, total: matching.length,
      complete: true, conflictCount: 0, generation: null, storageBackend: 'drive' } });
  });
  await page.goto('/accounts');
  const country = page.getByRole('combobox', { name: 'Country', exact: true });
  const table = page.getByRole('table', { name: 'Accounts', exact: true });
  await expect(country).toHaveCount(0);
  await expect(table).toContainText('India search example');
  expect(lastFilter).toBe('India');
  await page.getByRole('link', { name: 'International', exact: true }).click();
  await expect(country).toHaveValue('All countries (2)');
  await expect(table).not.toContainText('India search example');
  await country.fill('not-a-country');
  await expect(page.getByText('No countries match. Try another spelling.', { exact: true })).toBeVisible();
  await country.press('Escape');
  await expect(country).toHaveValue('All countries (2)');
  await page.setViewportSize({ width: 390, height: 844 });
  await country.fill('Pak');
  await expect(page.getByRole('option')).toHaveText(['Pakistan (1)']);
  await country.press('ArrowDown');
  await expect(country).toHaveAttribute('aria-activedescendant', /.+/);
  await country.press('Enter');
  await expect(table).toContainText('Pakistan search example');
  const map = page.getByRole('group', { name: 'World map of accounts', exact: true });
  await expect(map.getByRole('button', { name: 'Pakistan: 1 accounts', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(map.locator('[data-world-country="in"]')).not.toHaveClass(/has-accounts|selected/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('dragging a zoomed map pans without selecting a country and reset restores the world', async ({ page }) => {
  const items = ['India', 'IN', 'Japan', 'Brazil', ''].map((country, index) => ({
    entityId: String(index), data: { country, name: 'Company ' + index },
  }));
  await page.route('**/api/accounts?**', route => route.fulfill({ json: { items, total: items.length, complete: true } }));
  await page.goto('/international');
  const country = page.getByRole('combobox', { name: 'Country', exact: true });
  await expect(country).toHaveValue('All countries (2)');
  const shapes = page.locator('.world-map-shapes');
  const initial = await shapes.getAttribute('transform');
  await page.getByRole('button', { name: 'Zoom in world map' }).click();
  const zoomed = await shapes.getAttribute('transform');
  const brazil = page.locator('[data-world-country="br"]');
  await brazil.hover();
  await page.mouse.down();
  const box = (await brazil.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect(shapes).not.toHaveAttribute('transform', zoomed!);
  await expect(country).toHaveValue('All countries (2)');
  await page.getByRole('button', { name: 'Reset world map zoom' }).click();
  await expect(shapes).toHaveAttribute('transform', initial!);
  await brazil.click();
  await expect(country).toHaveValue('Brazil (1)');
});
