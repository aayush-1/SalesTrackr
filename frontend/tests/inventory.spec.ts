import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { chooseOption } from './searchable-select.helpers';

const id = () => crypto.randomUUID().replaceAll('-', '');
async function manufacturing(request: APIRequestContext, path: string, data: object, baseVersion: number | null = null, entityId = id()) {
  const meta = await (await request.get('/api/manufacturing/meta')).json();
  const response = await request.post(`/api/manufacturing${path}`, {
    headers: { 'X-SalesTrackr-Request': '1', 'X-ProductTrackr-Workspace': meta.workspaceId, 'X-ProductTrackr-Generation': meta.generation },
    data: { writeId: id(), id: entityId, baseVersion, data },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return entityId;
}
async function sales(request: APIRequestContext, kind: string, data: object) {
  const meta = await (await request.get('/api/me')).json();
  const response = await request.post(`/api/${kind}s`, {
    headers: { 'X-SalesTrackr-Request': '1', 'X-SalesTrackr-Generation': meta.generation },
    data: { writeId: id(), entityId: id(), baseRevision: null, data },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).revision;
}
async function advance(page: Page, stage: string) {
  await page.getByRole('button', { name: stage, exact: true }).click();
  await page.getByRole('button', { name: 'Mark stage reached', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.stages .current strong')).toHaveText(stage);
}

test('updates only allows existing records across Trackrs but not directory edits or creation', async ({ page, request, context, baseURL }) => {
  const name = `Updates ${Date.now()}`;
  const account = await sales(request, 'account', { name });
  const record = await sales(request, 'record', { accountId: account.entityId });
  const service = { accountId: account.entityId, issueType: 'breakdown', coverage: 'complimentary' };
  const visit = await sales(request, 'service-record', service);
  const product = await manufacturing(request, '/products', { name, partNumber: name, stockQuantity: 10, minimumStockQuantity: 0 });
  const operationId = await manufacturing(request, '/operations', { name });
  const step = await manufacturing(request, `/products/${product}/steps`, { operationId }, 1);
  const supplierId = await manufacturing(request, '/suppliers', { name, relationship: 'internal' });
  await manufacturing(request, `/steps/${step}/assignments`, { supplierId }, 1);
  const { sourceToken } = await (await request.get(`/api/manufacturing/records/preview/${product}`)).json();
  const job = await manufacturing(request, '/records', { productId: product, sourceToken, quantity: 1 });
  await page.goto('/settings?tab=access');
  await page.getByRole('button', { name: 'Create role' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Role name').fill(name);
  for (const label of ['SalesTrackr', 'ServiceTrackr', 'ProductTrackr']) {
    const choice = dialog.getByLabel(label);
    await expect(choice).toHaveValue('');
    await choice.selectOption({ label: 'Update existing records only' });
  }
  await dialog.getByRole('button', { name: 'Save role' }).click();
  await expect(page.getByText(`Saved role: ${name}.`)).toBeVisible();
  const email = 'editor@gmail.com';
  await page.getByRole('button', { name: 'Add user' }).click();
  await dialog.getByLabel('Google email').fill(email);
  await dialog.getByLabel(name).check();
  await dialog.getByRole('button', { name: 'Save access' }).click();
  await expect(page.getByText(`Saved access for ${email}.`)).toBeVisible();
  await context.addCookies([{ name: `trackr-demo-${new URL(baseURL!).port}`, value: email, url: baseURL! }]);
  const { generation } = await (await page.request.get('/api/me')).json();
  const headers = { 'X-SalesTrackr-Request': '1', 'X-SalesTrackr-Generation': generation };
  for (const [path, row, data, label] of [
    ['records', record, { accountId: account.entityId, notes: name }, 'Edit details'],
    ['service-records', visit, { ...service, issueDescription: name }, 'Edit service'],
  ] as const) {
    await page.goto(`/${path === 'records' ? 'records' : 'service/records'}/${row.entityId}`);
    await expect(page.getByRole('button', { name: label, exact: true })).toBeVisible();
    await expect(page.locator('input[type=file]')).toHaveCount(0);
    const body = { writeId: id(), entityId: row.entityId, baseRevision: row.id, data };
    const result = await page.request.patch(`/api/${path}/${row.entityId}`, { headers, data: body });
    expect(result.ok(), await result.text()).toBe(true);
    expect((await result.json()).revision.data).toMatchObject(data);
    expect((await page.request.post(`/api/${path}`, { headers, data: { writeId: id(), entityId: id(), data } })).status()).toBe(403);
  }
  await page.goto(`/manufacturing/records/${job}`);
  await expect(page.getByRole('button', { name: 'Correct quantity' })).toBeVisible();
  await manufacturing(page.request, `/records/${job}/quantity`, { quantity: 2, reason: name }, 1, job);
  for (const path of [`/accounts/${account.entityId}`, `/manufacturing/products/${product}`]) {
    await page.goto(path);
    await expect(page.getByRole('heading', { name, exact: true }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /Edit account|Edit product|Edit stock|Add machine|Add contact|Add operation/ })).toHaveCount(0);
    await expect(page.locator('a[href*="/new"]')).toHaveCount(0);
  }
  for (const path of ['/accounts/new', '/international/new', '/records/new', '/service/records/new', '/manufacturing/records/new']) {
    await page.goto(path);
    await expect(page).not.toHaveURL(/new$/);
  }
});

test('shortages keep data visible without links to unassigned Trackrs', async ({ page, request }) => {
  const name = `Restricted roller ${Date.now()}`;
  const productId = await manufacturing(request, '/products', {
    name, partNumber: 'ACCESS-INV', stockQuantity: 1, minimumStockQuantity: 0,
  });
  const customer = `Restricted customer ${Date.now()}`;
  const account = await sales(request, 'account', { name: customer });
  await sales(request, 'record', {
    accountId: account.entityId, parts: [{ id: id(), productId, quantity: 3 }],
  });
  for (const [path, endpoint, permission] of [
    ['/order-shortages', '/me', 'sales.access'],
    ['/manufacturing/order-shortages', '/manufacturing/meta', 'product.access'],
  ]) {
    await page.route(`**/api${endpoint}`, async route => {
      const response = await route.fetch();
      await route.fulfill({ json: { ...await response.json(), isAdmin: false, isOwner: false, permissions: [permission] } });
    });
    await page.goto(path);
    const row = page.getByRole('row').filter({ hasText: name });
    await expect(row).toBeVisible();
    if (permission === 'sales.access') await expect(row.getByRole('link')).toHaveCount(0);
    else await expect(row.getByRole('link', { name })).toBeVisible();
    await row.getByRole('button', { name: /sales records/ }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(customer);
    await expect(dialog.getByRole('link', { name: customer })).toHaveCount(permission === 'sales.access' ? 1 : 0);
  }
  const product = (await (await request.get(`/api/manufacturing/products/${productId}`)).json()).entity;
  await manufacturing(request, `/products/${productId}/stock`, {
    stockQuantity: 3, minimumStockQuantity: 0, reason: 'Clear access test shortage',
  }, product.version, productId);
});

test('stock reports download PDFs in both workspaces and show recoverable errors', async ({ page, request }) => {
  const productId = await manufacturing(request, '/products', {
    name: `PDF inventory ${Date.now()}`, partNumber: 'PDF-INV', stockQuantity: 1, minimumStockQuantity: 5,
  });
  const account = await sales(request, 'account', { name: `PDF inventory customer ${Date.now()}` });
  const order = await sales(request, 'record', {
    accountId: account.entityId, parts: [{ id: id(), productId, quantity: 3 }],
  });
  await page.goto(`/records/${order.entityId}`);
  await advance(page, 'Follow-up'); await advance(page, 'Order in hand');
  for (const [path, report, filename] of [
    ['/order-shortages', 'order-shortages', 'order-in-hand-shortage.pdf'],
    ['/manufacturing/order-shortages', 'order-shortages', 'order-in-hand-shortage.pdf'],
    ['/manufacturing/low-stock', 'low-stock', 'low-stock.pdf'],
  ]) {
    await page.goto(path);
    const button = page.getByRole('button', { name: 'Create PDF', exact: true });
    await expect(button).toBeEnabled();
    const requested = page.waitForRequest(request => new URL(request.url()).pathname === `/api/manufacturing/inventory/${report}/pdf`);
    const downloaded = page.waitForEvent('download');
    await button.click();
    expect(new URL((await requested).url()).search).toBe('');
    const download = await downloaded;
    expect(download.suggestedFilename()).toBe(filename);
    const file = test.info().outputPath(filename);
    await download.saveAs(file);
    expect((await readFile(file)).subarray(0, 5).toString()).toBe('%PDF-');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.route('**/api/manufacturing/inventory/low-stock/pdf', route => route.fulfill({
    status: 409, contentType: 'application/json',
    body: JSON.stringify({ error: { message: 'Stock changed while preparing the PDF. Download again.' } }),
  }));
  await page.getByRole('button', { name: 'Create PDF', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Stock changed');
  await expect(page.getByRole('button', { name: 'Create PDF', exact: true })).toBeEnabled();
  const product = (await (await request.get(`/api/manufacturing/products/${productId}`)).json()).entity;
  await manufacturing(request, `/products/${productId}/stock`, {
    stockQuantity: 10, minimumStockQuantity: 5, reason: 'Clear PDF test shortage',
  }, product.version, productId);
});

test('real quantities, combined shortages, Dispatch retry/reversal, production and manual stock', async ({ page, request }) => {
  test.setTimeout(240_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const name = `Inventory UI bearing ${Date.now()}`;
  await page.goto('/manufacturing/products');
  await page.getByRole('button', { name: 'New product', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Product name', { exact: true }).fill(name);
  await dialog.getByLabel('Part number', { exact: true }).fill('UI-INV');
  await expect(dialog.getByLabel('Stock quantity *', { exact: true })).toHaveValue('');
  await expect(dialog.getByLabel('Minimum stock quantity *', { exact: true })).toHaveValue('');
  await dialog.getByRole('button', { name: 'Create product', exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Stock quantity *', { exact: true }).fill('10');
  await dialog.getByLabel('Minimum stock quantity *', { exact: true }).fill('5');
  await dialog.getByRole('button', { name: 'Create product', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const productId = page.url().split('/').at(-1)!;
  const product = async () => (await (await request.get(`/api/manufacturing/products/${productId}`)).json()).entity;
  const operationId = await manufacturing(request, '/operations', { name: `${name} inspection` });
  const supplierId = await manufacturing(request, '/suppliers', { name: `${name} workshop`, relationship: 'internal' });
  const stepId = await manufacturing(request, `/products/${productId}/steps`, { operationId }, (await product()).version);
  await manufacturing(request, `/steps/${stepId}/assignments`, { supplierId }, 1);
  const account = await sales(request, 'account', { name: `${name} customer` });
  await page.goto(`/records/new?accountId=${account.entityId}`);
  await page.getByRole('button', { name: 'Add part', exact: true }).click();
  await chooseOption(page, 'Product 1 *', productId);
  await expect(page.getByLabel('Quantity 1 *', { exact: true })).toHaveValue('');
  await page.getByLabel('Quantity 1 *', { exact: true }).fill('4');
  await page.getByRole('button', { name: 'Create sales record', exact: true }).click();
  await expect(page.getByRole('heading', { name: account.data.name, exact: true })).toBeVisible();
  const firstId = page.url().split('/').at(-1)!;
  const remaining = [];
  for (let index = 0; index < 2; index++) remaining.push(await sales(request, 'record', {
    accountId: account.entityId, parts: [{ id: id(), productId, quantity: 4 }],
  }));
  await advance(page, 'Follow-up');
  await page.goto('/order-shortages');
  await expect(page.getByText('No order shortages', { exact: true })).toBeVisible();
  await page.goto(`/records/${firstId}`);
  await advance(page, 'Order in hand');
  for (const row of remaining) {
    await page.goto(`/records/${row.entityId}`);
    await advance(page, 'Follow-up'); await advance(page, 'Order in hand');
  }
  await page.goto('/order-shortages');
  const shortage = page.getByRole('table', { name: 'Order in hand shortage', exact: true }).getByRole('row').filter({ hasText: name });
  await expect(shortage).toContainText('12');
  await expect(shortage.getByRole('cell', { name: '10', exact: true })).toBeVisible();
  await expect(shortage.getByRole('cell', { name: '2', exact: true })).toBeVisible();
  await shortage.getByRole('button', { name: '3 sales records' }).click();
  await expect(page.getByRole('dialog').getByRole('link')).toHaveCount(3);
  await expect(page.getByRole('dialog').getByRole('link', { name: account.data.name, exact: true })).toHaveCount(3);
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await page.goto('/manufacturing/order-shortages');
  const nav = page.getByRole('navigation', { name: 'Manufacturing navigation', exact: true });
  const titles = await nav.getByRole('link').allTextContents();
  expect(titles.indexOf('Order in hand shortage')).toBeLessThan(titles.indexOf('Low stock'));
  await expect(shortage).toContainText('12');
  await shortage.getByRole('button', { name: '3 sales records' }).click();
  await expect(page.getByRole('dialog').getByRole('link', { name: account.data.name, exact: true })).toHaveCount(3);
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await page.locator('footer').getByRole('button', { name: 'Refresh manufacturing data', exact: true }).click();
  await expect(shortage.getByRole('cell', { name: '10', exact: true })).toBeVisible();
  await page.goto(`/records/${firstId}`);
  await expect(page.getByRole('region', { name: 'Stock update', exact: true })).toHaveCount(0);
  let lose = true;
  const attempts: unknown[] = [];
  await page.route(`**/api/records/${firstId}/stage`, async route => {
    attempts.push(route.request().postDataJSON());
    if (attempts.length === 1) return route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: {
        code: 'database_unavailable',
        message: 'The database request could not be confirmed. Retry the same action.',
      } }),
    });
    const response = await route.fetch();
    expect(response.ok(), await response.text()).toBe(true);
    if (lose) { lose = false; return route.abort(); }
    return route.fulfill({ response });
  });
  await page.getByRole('button', { name: 'Dispatched', exact: true }).click();
  await page.getByRole('button', { name: 'Mark stage reached', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Retry the same action');
  expect((await product()).stockQuantity).toBe(10);
  await page.getByRole('button', { name: 'Mark stage reached', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
  await page.getByRole('button', { name: 'Mark stage reached', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(attempts).toHaveLength(3);
  expect(attempts[0]).toEqual(attempts[1]); expect(attempts[1]).toEqual(attempts[2]);
  expect((await product()).stockQuantity).toBe(6);
  await page.unroute(`**/api/records/${firstId}/stage`);
  for (const [index, row] of remaining.entries()) {
    await page.goto(`/records/${row.entityId}`);
    if (index === 0) await advance(page, 'Dispatched');
  }
  await page.getByRole('button', { name: 'Dispatched', exact: true }).click();
  await page.getByRole('button', { name: 'Mark stage reached', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Insufficient stock');
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect(page.locator('.stages .current strong')).toHaveText('Order in hand');
  expect((await product()).stockQuantity).toBe(2);
  await page.goto('/order-shortages');
  await expect(shortage.getByRole('cell', { name: '4', exact: true })).toBeVisible();
  await shortage.getByRole('link', { name: 'Create manufacturing record', exact: true }).click();
  await expect(page.getByLabel('Quantity *', { exact: true })).toHaveValue('2');
  await page.getByRole('button', { name: 'Create manufacturing record', exact: true }).click();
  await expect(page).toHaveURL(/\/manufacturing\/records\/[a-z0-9]{32}$/);
  const jobId = page.url().split('/').at(-1)!;
  await page.getByRole('button', { name: 'Assign & start', exact: true }).click();
  await chooseOption(page, 'Responsible supplier', supplierId);
  await page.getByRole('dialog').getByRole('button', { name: 'Assign & start', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const complete = async () => {
    await page.getByRole('button', { name: 'Complete operation', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Complete operation', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  };
  await complete();
  expect((await product()).stockQuantity).toBe(4);
  await page.goto('/order-shortages');
  await expect(page.getByText('No order shortages', { exact: true })).toBeVisible();
  await page.goto('/manufacturing/low-stock');
  const low = page.getByRole('table', { name: 'Low stock', exact: true }).getByRole('row').filter({ hasText: name });
  await expect(low.getByRole('cell', { name: '1', exact: true })).toBeVisible();
  await page.goto(`/manufacturing/records/${jobId}`);
  await page.getByRole('button', { name: 'Correct quantity', exact: true }).click();
  await page.getByLabel('Quantity *', { exact: true }).fill('3');
  await page.getByLabel('Reason', { exact: true }).fill('One additional finished bearing');
  await page.getByRole('dialog').getByRole('button', { name: 'Correct quantity', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect((await product()).stockQuantity).toBe(5);
  await page.goto(`/records/${remaining[1].entityId}`);
  await advance(page, 'Dispatched');
  expect((await product()).stockQuantity).toBe(1);
  await page.goto(`/manufacturing/records/${jobId}`);
  await page.getByRole('button', { name: 'Undo last completion', exact: true }).click();
  await page.getByLabel('Reason', { exact: true }).fill('Attempt to correct consumed output');
  await page.getByRole('dialog').getByRole('button', { name: 'Undo last completion', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('alert').filter({ hasText: 'Insufficient stock' })).toBeVisible();
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await page.goto(`/manufacturing/products/${productId}`);
  await page.getByRole('button', { name: 'Edit stock', exact: true }).click();
  await page.getByLabel('Stock quantity *', { exact: true }).fill('10');
  await page.getByLabel('Reason *', { exact: true }).fill('Physical stock count');
  await page.getByRole('button', { name: 'Save stock', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('table', { name: 'Stock history', exact: true })).toContainText('Physical stock count');
  expect((await product()).stockQuantity).toBe(10);
  await page.goto(`/records/${firstId}`);
  await advance(page, 'Delivered');
  await page.getByRole('button', { name: 'Received', exact: true }).click();
  await expect(page.locator('.stages .current strong')).toHaveText('Closed');
  const correct = async (target: string) => {
    await page.getByRole('button', { name: 'Correct a stage or date', exact: true }).click();
    await page.getByLabel('Stage to correct / return to', { exact: true }).selectOption(target);
    await page.getByLabel('Correction reason *', { exact: true }).fill('Correct premature stage');
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  };
  await correct('dispatched'); expect((await product()).stockQuantity).toBe(10);
  await correct('order_received'); expect((await product()).stockQuantity).toBe(14);
  await advance(page, 'Dispatched'); expect((await product()).stockQuantity).toBe(10);
  for (const path of ['/order-shortages', '/manufacturing/low-stock', `/manufacturing/products/${productId}`]) {
    await page.goto(path);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  expect(errors).toEqual([]);
});
