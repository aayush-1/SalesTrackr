import { expect, test } from '@playwright/test';
import { chooseOption } from './searchable-select.helpers';
import type { APIRequestContext, Page } from '@playwright/test';
import type { ManufacturingDetail, ManufacturingMeta, ManufacturingRecordDetail, ManufacturingRecordHistory, ManufacturingRecordPreview, ToolInventory } from '../src/manufacturing-types';

const identifier = () => crypto.randomUUID().replaceAll('-', '');
async function write(request: APIRequestContext, path: string, data: object, baseVersion: number | null = null, id = identifier(), method = 'POST') {
  if (path === '/products') data = { stockQuantity: 1000, minimumStockQuantity: 0, ...data };
  if (path === '/records') data = { quantity: 1, ...data };
  const meta = await (await request.get('/api/manufacturing/meta')).json() as ManufacturingMeta;
  const response = await request.fetch(`/api/manufacturing${path}`, {
    method, headers: { 'X-SalesTrackr-Request': '1', 'X-ProductTrackr-Workspace': meta.workspaceId, 'X-ProductTrackr-Generation': meta.generation },
    data: { writeId: identifier(), id, baseVersion, data },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return id;
}
async function process(request: APIRequestContext, name: string, linked = true) {
  const companyId = await write(request, '/suppliers', { name: `${name} Company` });
  const personId = await write(request, '/suppliers', { name: `${name} Specialist`, type: 'individual' });
  const internalId = await write(request, '/suppliers', { name: `${name} Workshop`, relationship: 'internal' });
  const contactId = await write(request, '/contacts', { name: `${name} Contact`, supplierId: companyId });
  const productId = await write(request, '/products', { name: `${name} Gear`, partNumber: `${name}-042` });
  const getProduct = async () => await (await request.get(`/api/manufacturing/products/${productId}`)).json() as ManufacturingDetail;
  for (const operationName of ['Raw material', 'Laser cutting', 'Inspection']) {
    const operationId = await write(request, '/operations', { name: `${name} ${operationName}` });
    const product = await getProduct();
    const stepId = await write(request, `/products/${productId}/steps`, { operationId, instructions: `Drawing ${name}: ${operationName}` }, product.entity.version);
    if (linked) {
      for (const supplierId of [companyId, personId, internalId]) {
        const step = (await getProduct()).steps.find(s => s.id === stepId)!;
        await write(request, `/steps/${stepId}/assignments`, { supplierId, contactId: supplierId === companyId ? contactId : null }, step.version);
      }
    }
  }
  return { productId, companyId, personId, internalId, contactId, getProduct };
}
async function job(request: APIRequestContext, productId: string) {
  const preview = await (await request.get(`/api/manufacturing/records/preview/${productId}`)).json() as ManufacturingRecordPreview;
  return write(request, '/records', { productId, sourceToken: preview.sourceToken });
}
async function detail(request: APIRequestContext, id: string) {
  return await (await request.get(`/api/manufacturing/records/${id}`)).json() as ManufacturingRecordDetail;
}
async function action(page: Page, title: string, fill: () => Promise<void> = async () => {}) {
  await page.getByRole('button', { name: title, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: title, exact: true });
  await expect(dialog).toBeVisible(); await fill();
  await dialog.getByRole('button', { name: title, exact: true }).click();
  await expect(dialog).toHaveCount(0);
}
async function assign(page: Page, supplierId: string, contactId?: string) {
  await action(page, 'Assign & start', async () => {
    await chooseOption(page, 'Responsible supplier', supplierId);
    if (contactId) await page.getByLabel('Company contact (optional)', { exact: true }).selectOption(contactId);
  });
  await expect(page.locator('.bt-current-work .bt-record-status')).toHaveText('In progress');
}

test('one tool inventory tracks optional multi-tool requirements, handover and pickup confirmations', async ({ page, request }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const source = await process(request, 'ToolInventory');
  const tools = [
    { code: 'TI-G-001', category: 'gauge', name: '25 mm plug gauge' },
    { code: 'TI-G-002', category: 'gauge', name: 'Thread gauge' },
    { code: 'TI-F-001', category: 'fixture', name: 'Gear machining fixture' },
    { code: 'TI-D-001', category: 'die', name: 'Gear forming die' },
    { code: 'TI-T-001', category: 'other', name: 'Special collet' },
  ];
  await page.goto('/manufacturing/tools');
  await expect(page.getByRole('navigation', { name: 'Manufacturing navigation' }).locator('.nav-label ~ a').filter({ hasText: 'Tools inventory' })).toHaveCount(1);
  for (const tool of tools) {
    await page.getByRole('button', { name: 'New tool', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'New tool', exact: true });
    await dialog.getByLabel('Tool ID', { exact: true }).fill(tool.code);
    await dialog.getByLabel('Type', { exact: true }).selectOption(tool.category);
    await dialog.getByLabel('Tool name', { exact: true }).fill(tool.name);
    await dialog.getByLabel('Specifications / description', { exact: true }).fill('Drawing TI-42; precision tooling');
    await dialog.getByRole('button', { name: 'Create tool', exact: true }).click();
    await expect(dialog).toHaveCount(0);
  }
  const grid = page.getByRole('region', { name: 'Tool inventory', exact: true });
  await page.getByLabel('Search tools', { exact: true }).fill('TI-');
  await expect(grid.locator('tbody tr')).toHaveCount(tools.length);
  await page.getByLabel('Filter tools by type', { exact: true }).selectOption('gauge');
  await expect(grid.locator('tbody tr')).toHaveCount(2);
  await expect(page.getByLabel('Filter tools by type', { exact: true }).getByRole('option', { name: 'Die (1)', exact: true })).toHaveCount(1);
  await page.getByLabel('Filter tools by type', { exact: true }).selectOption('die');
  await expect(grid.locator('tbody tr')).toHaveCount(1);
  await expect(grid.locator('tbody tr')).toContainText('TI-D-001');
  await expect(grid.locator('tbody tr').getByRole('cell', { name: 'Die', exact: true })).toBeVisible();
  await page.reload();
  await page.getByLabel('Filter tools by type', { exact: true }).selectOption('die');
  await expect(grid.locator('tbody tr')).toContainText('Gear forming die');
  await page.getByLabel('Filter tools by type', { exact: true }).selectOption('');
  await page.goto(`/manufacturing/products/${source.productId}`);
  await page.getByRole('button', { name: 'Edit ToolInventory Raw material instructions', exact: true }).click();
  const edit = page.getByRole('dialog', { name: 'Edit product operation', exact: true });
  const picker = edit.getByRole('combobox', { name: 'Tools required (optional)', exact: true });
  const selected = edit.getByRole('list', { name: 'Selected tools', exact: true });
  await expect(selected).toHaveCount(0);
  for (const tool of tools) await picker.selectOption({ label: `${tool.code} · ${tool.name}` });
  await expect(selected.getByRole('listitem')).toHaveCount(tools.length);
  await expect(picker.getByRole('option', { name: `${tools[0].code} · ${tools[0].name}`, exact: true })).toHaveCount(0);
  await expect(edit).not.toContainText('Select each physical gauge');
  await expect(edit).not.toContainText('Choose an existing operation or create one here.');
  await selected.getByRole('button', { name: `Remove tool ${tools[0].code}`, exact: true }).click();
  await expect(selected.getByRole('listitem')).toHaveCount(tools.length - 1);
  await expect(picker.getByRole('option', { name: `${tools[0].code} · ${tools[0].name}`, exact: true })).toHaveCount(1);
  await edit.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(edit).toHaveCount(0);
  await page.getByRole('button', { name: 'Edit ToolInventory Raw material instructions', exact: true }).click();
  await expect(selected.getByRole('listitem')).toHaveCount(tools.length - 1);
  await picker.selectOption({ label: `${tools[0].code} · ${tools[0].name}` });
  await expect(selected.getByRole('listitem')).toHaveCount(tools.length);
  await page.setViewportSize({ width: 320, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('operation-tools-dropdown.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await edit.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(edit).toHaveCount(0);
  await expect(page.locator('.bt-step').first()).toContainText('TI-F-001');
  await expect(page.locator('.bt-step').first()).toContainText('TI-D-001');
  await expect(page.locator('.bt-step').first()).toContainText('(Die)');
  await page.goto(`/manufacturing/records/new?productId=${source.productId}`);
  await expect(page.locator('.bt-route-preview li').first()).toContainText('TI-G-002');
  await expect(page.locator('.bt-route-preview li').first()).toContainText('TI-D-001');
  await page.getByLabel('Quantity *', { exact: true }).fill('2');
  await page.getByRole('button', { name: 'Create manufacturing record', exact: true }).click();
  await expect(page).toHaveURL(/\/manufacturing\/records\/[a-z0-9]{32}$/);
  const id = new URL(page.url()).pathname.split('/').at(-1)!;
  await assign(page, source.companyId, source.contactId);
  await page.getByRole('navigation', { name: 'Manufacturing navigation' }).getByRole('link', { name: 'Tools inventory', exact: true }).click();
  await page.getByLabel('Search tools', { exact: true }).fill('TI-');
  await page.getByLabel('Filter tools by location', { exact: true }).selectOption('vendor');
  await expect(grid.locator('tbody tr')).toHaveCount(tools.length);
  await expect(grid.locator('tbody tr').first()).toContainText('ToolInventory Company');
  await expect(grid.locator('tbody tr').first()).toContainText('ToolInventory Gear');
  await expect(grid.locator('tbody tr').first()).toContainText('ToolInventory Raw material');
  await expect(grid.getByRole('button', { name: 'Edit tool TI-F-001', exact: true })).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath('tools-inventory-desktop.png'), fullPage: true });
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.screenshot({ path: testInfo.outputPath('tools-inventory-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/manufacturing/records/${id}`);
  await page.getByRole('button', { name: 'Reassign supplier', exact: true }).click();
  let modal = page.getByRole('dialog', { name: 'Reassign supplier', exact: true });
  await chooseOption(page, 'Responsible supplier', source.personId);
  await modal.getByLabel('Reason', { exact: true }).fill('Transfer the job and tools to a specialist');
  await expect(modal.getByRole('button', { name: 'Reassign supplier', exact: true })).toBeDisabled();
  for (const tool of tools) await modal.getByLabel(`Handed over ${tool.code} · ${tool.name}`, { exact: true }).check();
  await modal.getByRole('button', { name: 'Reassign supplier', exact: true }).click();
  await expect(modal).toHaveCount(0);
  await page.getByRole('button', { name: 'Complete operation', exact: true }).click();
  modal = page.getByRole('dialog', { name: 'Complete operation', exact: true });
  const complete = modal.getByRole('button', { name: 'Complete operation', exact: true });
  await expect(complete).toBeDisabled();
  const firstCard = modal.locator('.bt-tool-confirmation').filter({ hasText: tools[0].code });
  const firstConfirmation = firstCard.getByRole('checkbox');
  await expect(firstCard).toHaveText(`${tools[0].code} · ${tools[0].name}`);
  await firstCard.click();
  await expect(firstConfirmation).toBeChecked();
  await expect(firstCard).toHaveClass(/selected/);
  await expect(firstCard).toContainText('Collected and back in-house');
  await expect(complete).toBeDisabled();
  await firstCard.click();
  await expect(firstConfirmation).not.toBeChecked();
  await expect(firstCard).not.toHaveClass(/selected/);
  await firstConfirmation.focus();
  await firstConfirmation.press('Space');
  await expect(firstConfirmation).toBeChecked();
  for (const tool of tools.slice(1)) await modal.getByLabel(`Collected ${tool.code} · ${tool.name}`, { exact: true }).check();
  await expect(complete).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('tool-pickup-confirmation.png'), fullPage: true });
  let dropped = false;
  await page.route(`**/api/manufacturing/records/${id}/complete`, async route => {
    if (!dropped) {
      dropped = true; const committed = await route.fetch(); expect(committed.ok()).toBe(true); await route.abort();
    } else await route.continue();
  });
  await complete.click();
  await expect(modal.getByRole('alert')).toContainText('retry the same change');
  await expect(modal.getByRole('checkbox').first()).toBeDisabled();
  await modal.getByRole('button', { name: 'Retry same save', exact: true }).click();
  await expect(modal).toHaveCount(0);
  await expect(page.locator('.bt-current-work')).toContainText('ToolInventory Laser cutting');
  const history = page.locator('.bt-record-history');
  await expect(history).toContainText('Complete operation');
  await expect(history).toContainText('Transfer the job and tools to a specialist');
  for (const tool of tools) await expect(history).not.toContainText(tool.code);
  await expect(history).not.toContainText('Tool handover confirmed');
  await expect(page.locator('.bt-execution-timeline')).toContainText(tools[0].code);
  const savedHistory = await (await request.get(`/api/manufacturing/records/${id}/history`)).json() as ManufacturingRecordHistory;
  const completionEvent = savedHistory.items.find(event => event.action === 'complete');
  expect(completionEvent?.tooling).toHaveLength(tools.length);
  expect(completionEvent?.collectedToolIds).toHaveLength(tools.length);
  let undoDropped = false;
  await page.route(`**/api/manufacturing/records/${id}/undo`, async route => {
    if (!undoDropped) {
      undoDropped = true; const committed = await route.fetch(); expect(committed.ok()).toBe(true); await route.abort();
    } else await route.continue();
  });
  await page.getByRole('button', { name: 'Undo last completion', exact: true }).click();
  modal = page.getByRole('dialog', { name: 'Undo last completion', exact: true });
  await expect(modal).toContainText('Undo also reverses the recorded tool pickup');
  await modal.getByLabel('Reason', { exact: true }).fill('Rework requires collecting the tools again');
  await modal.getByRole('button', { name: 'Undo last completion', exact: true }).click();
  await expect(modal.getByRole('alert')).toContainText('retry the same change');
  await expect(modal.getByLabel('Reason', { exact: true })).toBeDisabled();
  await modal.getByRole('button', { name: 'Retry same save', exact: true }).click();
  await expect(modal).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.bt-current-work')).toContainText('ToolInventory Raw material');
  await expect(page.locator('.bt-execution-timeline > li').first()).not.toContainText('Collected');
  const undone = (await detail(request, id)).record;
  expect(undone.operations[0].returnedToolIds).toEqual([]);
  expect(undone.operations[1].status).toBe('pending');
  const heldAgain = await (await request.get('/api/manufacturing/tools?search=TI-')).json() as ToolInventory;
  expect(heldAgain.items).toHaveLength(tools.length);
  expect(heldAgain.items.every(tool => tool.checkout?.recordId === id && tool.checkout?.supplierId === source.personId)).toBe(true);
  const undoHistory = await (await request.get(`/api/manufacturing/records/${id}/history`)).json() as ManufacturingRecordHistory;
  expect(undoHistory.items.filter(event => event.action === 'undo')).toHaveLength(1);
  await page.getByRole('button', { name: 'Complete operation', exact: true }).click();
  modal = page.getByRole('dialog', { name: 'Complete operation', exact: true });
  await expect(modal.getByRole('checkbox', { checked: true })).toHaveCount(0);
  await expect(modal.locator('.bt-tool-confirmation.selected')).toHaveCount(0);
  await expect(modal.getByRole('button', { name: 'Complete operation', exact: true })).toBeDisabled();
  await modal.getByRole('checkbox').first().check();
  await expect(modal.getByRole('button', { name: 'Complete operation', exact: true })).toBeDisabled();
  for (const checkbox of await modal.getByRole('checkbox').all()) await checkbox.check();
  await modal.getByRole('button', { name: 'Complete operation', exact: true }).click();
  await expect(modal).toHaveCount(0);
  await expect(page.locator('.bt-current-work')).toContainText('ToolInventory Laser cutting');
  await action(page, 'Assign & start', () => chooseOption(page, 'Responsible supplier', source.companyId));
  await page.getByRole('button', { name: 'Complete operation', exact: true }).click();
  modal = page.getByRole('dialog', { name: 'Complete operation', exact: true });
  await expect(modal.getByRole('checkbox')).toHaveCount(0);
  await expect(modal.getByRole('button', { name: 'Complete operation', exact: true })).toBeEnabled();
  await modal.getByRole('button', { name: 'Complete operation', exact: true }).click();
  await expect(modal).toHaveCount(0);
  await page.goto('/manufacturing/tools');
  await page.getByLabel('Search tools', { exact: true }).fill('TI-');
  await page.getByLabel('Filter tools by location', { exact: true }).selectOption('available');
  await expect(grid.locator('tbody tr')).toHaveCount(tools.length);
  await expect(grid.locator('tbody tr').first()).toContainText('Available in-house');
  expect(errors).toEqual([]);
});

test('undoing a completed job resets pickup cards and cannot take tools held by another job', async ({ page, request }) => {
  const supplierId = await write(request, '/suppliers', { name: 'Undo tooling shop' });
  const productId = await write(request, '/products', { name: 'Undo tooling gear' });
  const operationId = await write(request, '/operations', { name: 'Undo tooling inspection' });
  const toolIds: string[] = [];
  for (const [category, code] of [['gauge', 'UNDO-G-001'], ['fixture', 'UNDO-F-001']]) {
    toolIds.push(await write(request, '/tools', { category, code, name: `Undo ${category}` }));
  }
  const stepId = await write(request, `/products/${productId}/steps`, { operationId, toolIds }, 1);
  await write(request, `/steps/${stepId}/assignments`, { supplierId }, 1);
  const id = await job(request, productId);
  await page.goto(`/manufacturing/records/${id}`);
  await assign(page, supplierId);
  const completeWithTools = async () => action(page, 'Complete operation', async () => {
    for (const checkbox of await page.getByRole('dialog').getByRole('checkbox').all()) await checkbox.check();
  });
  await completeWithTools();
  await expect(page.locator('.bt-current-work')).toContainText('All operations complete');
  await action(page, 'Undo last completion', async () => {
    await page.getByLabel('Reason', { exact: true }).fill('Inspection must be repeated');
  });
  await page.reload();
  await expect(page.locator('.bt-current-work .bt-record-status')).toHaveText('In progress');
  expect((await detail(request, id)).record.operations[0].returnedToolIds).toEqual([]);
  const getInventory = async () => await (await request.get('/api/manufacturing/tools?search=UNDO-')).json() as ToolInventory;
  expect((await getInventory()).items.every(tool => tool.checkout?.recordId === id)).toBe(true);
  await page.getByRole('button', { name: 'Complete operation', exact: true }).click();
  let modal = page.getByRole('dialog', { name: 'Complete operation', exact: true });
  await expect(modal.getByRole('checkbox')).toHaveCount(2);
  await expect(modal.getByRole('checkbox', { checked: true })).toHaveCount(0);
  await expect(modal.getByRole('button', { name: 'Complete operation', exact: true })).toBeDisabled();
  await modal.getByRole('checkbox').first().check();
  await expect(modal.getByRole('button', { name: 'Complete operation', exact: true })).toBeDisabled();
  page.once('dialog', dialog => dialog.accept());
  await modal.getByRole('button', { name: 'Close dialog', exact: true }).click();
  await expect(modal).toHaveCount(0);
  await page.getByRole('button', { name: 'Complete operation', exact: true }).click();
  modal = page.getByRole('dialog', { name: 'Complete operation', exact: true });
  await expect(modal.getByRole('checkbox', { checked: true })).toHaveCount(0);
  for (const checkbox of await modal.getByRole('checkbox').all()) await checkbox.check();
  await modal.getByRole('button', { name: 'Complete operation', exact: true }).click();
  await expect(modal).toHaveCount(0);
  const completed = (await detail(request, id)).record;
  expect(completed.status).toBe('completed');
  expect((await (await request.get(`/api/manufacturing/products/${productId}`)).json() as ManufacturingDetail).entity).toMatchObject({ stockQuantity: 1001 });
  const otherId = await job(request, productId);
  const other = (await detail(request, otherId)).record;
  await write(request, `/records/${otherId}/assign`, { supplierId, stepId: other.operations[0].id }, other.version, otherId);
  const heldElsewhere = (await getInventory()).items;
  await page.getByRole('button', { name: 'Undo last completion', exact: true }).click();
  modal = page.getByRole('dialog', { name: 'Undo last completion', exact: true });
  await modal.getByLabel('Reason', { exact: true }).fill('Try reopening after tools were reused');
  await modal.getByRole('button', { name: 'Undo last completion', exact: true }).click();
  await expect(modal.getByRole('alert')).toContainText('already with');
  expect((await detail(request, id)).record).toEqual(completed);
  expect((await getInventory()).items).toEqual(heldElsewhere);
  expect(heldElsewhere.every(tool => tool.checkout?.recordId === otherId)).toBe(true);
});

test('removing a product operation changes only new records and unused master deletion preserves old jobs', async ({ page, request }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const source = await process(request, 'OperationRemoval');
  const oldId = await job(request, source.productId);
  const original = await source.getProduct();
  const removed = original.steps[2];
  const operationUrl = `/manufacturing/operations/${removed.operationId}`;
  await page.goto(operationUrl);
  await expect(page.getByRole('button', { name: 'Delete operation', exact: true })).toBeDisabled();
  await page.goto(`/manufacturing/products/${source.productId}`);
  const remove = page.getByRole('button', { name: 'Remove OperationRemoval Inspection from product', exact: true });
  await remove.click();
  let modal = page.getByRole('dialog', { name: 'Remove operation from product', exact: true });
  await expect(modal).toContainText('Existing records keep their copied route');
  await expect(modal.getByRole('alert')).toContainText('Awaiting assignment');
  await expect(modal.getByRole('button', { name: 'Remove operation from product', exact: true })).toBeDisabled();
  await modal.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.locator('.bt-step')).toHaveCount(3);
  await page.goto(`/manufacturing/records/${oldId}`);
  await assign(page, source.companyId, source.contactId);
  await page.goto(`/manufacturing/products/${source.productId}`);
  await remove.click();
  await expect(modal.getByRole('alert')).toContainText('In progress');
  await expect(modal.getByRole('link')).toHaveText((await detail(request, oldId)).record.number);
  await modal.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.goto(`/manufacturing/records/${oldId}`);
  await action(page, 'Complete operation');
  for (let index = 0; index < 2; index++) {
    await assign(page, source.companyId, source.contactId);
    await action(page, 'Complete operation');
  }
  const old = (await detail(request, oldId)).record;
  expect(old.status).toBe('completed');
  await page.goto(`/manufacturing/products/${source.productId}`);
  let dropped = false;
  await page.route(`**/api/manufacturing/products/${source.productId}/steps/${removed.id}/remove`, async route => {
    if (!dropped) {
      dropped = true; const committed = await route.fetch(); expect(committed.ok()).toBe(true); await route.abort();
    } else await route.continue();
  });
  await remove.click();
  await modal.getByRole('button', { name: 'Remove operation from product', exact: true }).click();
  await expect(modal.getByRole('alert')).toContainText('retry the same change');
  await expect(modal.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled();
  await modal.getByRole('button', { name: 'Retry same removal', exact: true }).click();
  await expect(modal).toHaveCount(0);
  await expect(page.locator('.bt-step')).toHaveCount(2);
  await page.reload();
  expect((await source.getProduct()).steps.map(s => s.id)).toEqual(original.steps.slice(0, 2).map(s => s.id));
  expect((await detail(request, oldId)).record).toEqual(old);
  await page.goto(operationUrl);
  await page.getByRole('button', { name: 'Delete operation', exact: true }).click();
  modal = page.getByRole('dialog', { name: 'Delete operation', exact: true });
  await modal.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'OperationRemoval Inspection', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Delete operation', exact: true }).click();
  await modal.getByRole('button', { name: 'Delete operation', exact: true }).click();
  await expect(page).toHaveURL(/\/manufacturing\/operations$/);
  expect((await request.get(`/api/manufacturing/operations/${removed.operationId}`)).status()).toBe(404);
  const additional = await write(request, '/suppliers', { name: 'Retained process workshop', type: 'individual' });
  await page.goto(`/manufacturing/records/${oldId}`);
  await action(page, 'Undo last completion', async () => { await page.getByLabel('Reason', { exact: true }).fill('Correct the completed inspection'); });
  await expect(page.getByText('This operation was removed from the product.', { exact: false })).toBeVisible();
  await expect(page.locator('.bt-execution-timeline > li')).toHaveCount(3);
  await page.getByRole('button', { name: 'Add supplier for existing records', exact: true }).click();
  await chooseOption(page, 'Manufacturing supplier', additional);
  await page.getByRole('dialog').getByRole('button', { name: 'Assign supplier', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await action(page, 'Reassign supplier', async () => {
    await chooseOption(page, 'Responsible supplier', additional);
    await page.getByLabel('Reason', { exact: true }).fill('Use the retained workshop');
  });
  await action(page, 'Complete operation');
  await expect(page.locator('.bt-current-work')).toContainText('All operations complete');
  await page.goto(`/manufacturing/records/new?productId=${source.productId}`);
  await expect(page.locator('.bt-route-preview li')).toHaveCount(2);
  await expect(page.locator('.bt-route-preview')).not.toContainText('OperationRemoval Inspection');
  await page.getByLabel('Quantity *', { exact: true }).fill('2');
  await page.getByRole('button', { name: 'Create manufacturing record', exact: true }).click();
  await expect(page.locator('.bt-execution-timeline > li')).toHaveCount(2);
  expect(errors).toEqual([]);
});

test('a job created after the removal check still blocks removal on the server', async ({ page, request }) => {
  const source = await process(request, 'ConcurrentRemoval', false);
  const original = await source.getProduct();
  const removed = original.steps[0];
  await page.goto(`/manufacturing/products/${source.productId}`);
  await page.getByRole('button', { name: 'Remove ConcurrentRemoval Raw material from product', exact: true }).click();
  const modal = page.getByRole('dialog', { name: 'Remove operation from product', exact: true });
  const remove = modal.getByRole('button', { name: 'Remove operation from product', exact: true });
  await expect(remove).toBeEnabled();
  const id = await job(request, source.productId);
  await remove.click();
  await expect(modal.getByRole('alert')).toContainText('unfinished manufacturing records');
  await expect(modal.getByRole('alert')).toContainText((await detail(request, id)).record.number);
  expect((await source.getProduct()).steps.map(s => s.id)).toEqual(original.steps.map(s => s.id));
  expect((await detail(request, id)).record.operations[0].sourceStepId).toBe(removed.id);
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});

test('removing the final unused product operation warns before leaving an empty process', async ({ page, request }) => {
  const productId = await write(request, '/products', { name: 'Single operation part' });
  const operationId = await write(request, '/operations', { name: 'Single operation' });
  await write(request, `/products/${productId}/steps`, { operationId }, 1);
  await page.goto(`/manufacturing/products/${productId}`);
  await page.getByRole('button', { name: 'Remove Single operation from product', exact: true }).click();
  const modal = page.getByRole('dialog', { name: 'Remove operation from product', exact: true });
  await expect(modal).toContainText('This product will have no operations.');
  await modal.getByRole('button', { name: 'Remove operation from product', exact: true }).click();
  await expect(modal).toHaveCount(0);
  await expect(page.getByText("Build this product's process", { exact: true })).toBeVisible();
  await page.goto(`/manufacturing/operations/${operationId}`);
  await expect(page.getByRole('button', { name: 'Delete operation', exact: true })).toBeEnabled();
});

test('supplier work sheet shows one supplier entry and opens its current manufacturing jobs', async ({ page, request }) => {
  const source = await process(request, 'SupplierSheet');
  const id = await job(request, source.productId);
  const waiting = await job(request, source.productId);
  await page.goto(`/manufacturing/records/${id}`);
  await assign(page, source.companyId, source.contactId);
  const otherProduct = await write(request, '/products', { name: 'SupplierSheet Housing', partNumber: 'SupplierSheet-043' });
  const operationId = (await source.getProduct()).steps[0].operationId;
  const stepId = await write(request, `/products/${otherProduct}/steps`, { operationId }, 1);
  await write(request, `/steps/${stepId}/assignments`, { supplierId: source.companyId, contactId: source.contactId }, 1);
  const otherId = await job(request, otherProduct);
  const other = (await detail(request, otherId)).record;
  await write(request, `/records/${otherId}/assign`, {
    stepId: other.operations[0].id, supplierId: source.companyId, contactId: source.contactId,
  }, other.version, otherId);
  await page.goto('/manufacturing');
  const sheet = page.getByRole('region', { name: 'Supplier work in progress', exact: true });
  await expect(sheet).toContainText('SupplierSheet Company');
  const supplierRow = sheet.locator('tbody tr').filter({ hasText: 'SupplierSheet Company' });
  await expect(supplierRow).toHaveCount(1);
  await expect(supplierRow.getByRole('cell', { name: '2', exact: true })).toHaveCount(2);
  await page.getByRole('navigation', { name: 'Manufacturing navigation' }).getByRole('link', { name: 'Supplier work', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Supplier work', exact: true })).toBeVisible();
  await page.getByLabel('Search supplier work').fill('SupplierSheet');
  await expect(sheet.locator('tbody tr')).toHaveCount(1);
  async function downloadWork(filter: string) {
    const download = page.waitForEvent('download');
    const request = page.waitForRequest(req => req.url().endsWith(`/records/supplier-work/pdf?${filter}`));
    await page.getByRole('button', { name: 'Create PDF', exact: true }).click();
    await request;
    expect((await download).suggestedFilename()).toBe('supplier-work.pdf');
  }
  await downloadWork('search=SupplierSheet');
  await sheet.getByRole('link', { name: 'SupplierSheet Company', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`supplier=${source.companyId}`));
  const works = page.getByRole('region', { name: 'Supplier manufacturing work', exact: true });
  await expect(works.locator('tbody tr')).toHaveCount(2);
  await downloadWork(`supplierId=${source.companyId}`);
  await expect(works).toContainText('SupplierSheet Contact');
  await expect(works).toContainText('SupplierSheet Raw material');
  await expect(works).toContainText('SupplierSheet-042');
  await expect(works).toContainText('SupplierSheet-043');
  await expect(works.getByRole('link', { name: (await detail(request, waiting)).record.number, exact: true })).toHaveCount(0);
  for (const width of [320, 390, 768, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  const current = (await detail(request, id)).record;
  await write(request, `/records/${id}/complete`, { stepId: current.operations[0].id }, current.version, id);
  const currentOther = (await detail(request, otherId)).record;
  await write(request, `/records/${otherId}/complete`, { stepId: currentOther.operations[0].id }, currentOther.version, otherId);
  await page.getByRole('button', { name: 'Refresh supplier work', exact: true }).click();
  await expect(page.getByText('No current manufacturing work', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'All suppliers in progress', exact: true }).click();
  await page.getByLabel('Search supplier work').fill('SupplierSheet');
  await expect(page.getByText('No supplier work matches', { exact: true })).toBeVisible();
});

test('independent jobs run sequentially from product creation through completed work', async ({ page, request }) => {
  const errors: string[] = [], sales: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/**', route => {
    if (route.request().url().includes('/api/manufacturing/')) return route.continue();
    sales.push(route.request().url()); return route.abort();
  });
  const source = await process(request, 'Sequential');
  await page.goto(`/manufacturing/products/${source.productId}`);
  await page.getByRole('link', { name: 'New manufacturing record', exact: true }).first().click();
  await expect(page.getByLabel('Product process', { exact: true })).toHaveValue(source.productId);
  await expect(page.locator('.bt-route-preview li')).toHaveCount(3);
  await page.getByLabel('Job notes', { exact: true }).fill('Synthetic browser job');
  await page.getByLabel('Quantity *', { exact: true }).fill('5');
  await page.getByRole('button', { name: 'Create manufacturing record', exact: true }).click();
  await expect(page).toHaveURL(/\/manufacturing\/records\/[a-z0-9]{32}$/);
  const firstId = new URL(page.url()).pathname.split('/').at(-1)!;
  const secondId = await job(request, source.productId);
  await expect(page.locator('.bt-current-work')).toContainText('Awaiting assignment');
  await assign(page, source.companyId, source.contactId);
  await expect(page.locator('.bt-current-work')).toContainText('Sequential Contact');
  await action(page, 'Complete operation');
  await expect(page.locator('.bt-current-work')).toContainText('Sequential Laser cutting');
  await expect(page.locator('.bt-current-work .bt-record-status')).toHaveText('Awaiting assignment');
  await expect(page.locator('.bt-current-work')).toContainText('No supplier has started');
  await assign(page, source.personId);
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 960 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await page.screenshot({ path: test.info().outputPath('manufacturing-job-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.locator('.sidebar').evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: test.info().outputPath('manufacturing-job-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await action(page, 'Complete operation');
  await expect(page.locator('.bt-current-work')).toContainText('Sequential Inspection');
  await assign(page, source.internalId);
  await expect(page.locator('.bt-current-work')).toContainText('In-house company');
  await action(page, 'Complete operation');
  await expect(page.locator('.bt-current-work')).toContainText('All operations complete');
  await expect(page.locator('.bt-work-step.completed')).toHaveCount(3);
  expect((await detail(request, secondId)).record.status).toBe('ready');
  expect((await detail(request, firstId)).record.completedCount).toBe(3);
  await page.goto(`/manufacturing/records?productId=${source.productId}`);
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await page.getByRole('button', { name: 'Completed', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  const first = (await detail(request, firstId)).record;
  await page.getByLabel('Search manufacturing records').fill(first.number.toLowerCase());
  await expect(page.getByRole('link', { name: first.number, exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'All records', exact: true }).click();
  await page.getByLabel('Search manufacturing records').fill('sEquEntial-042');
  await expect(page.locator('tbody tr')).toHaveCount(2);
  expect(errors).toEqual([]); expect(sales).toEqual([]);
});

test('reassignment, safe correction and reasoned cancellation retain history', async ({ page, request }) => {
  const source = await process(request, 'Corrections');
  const id = await job(request, source.productId);
  await page.goto(`/manufacturing/records/${id}`);
  await assign(page, source.companyId);
  await action(page, 'Reassign supplier', async () => {
    const supplier = page.getByLabel('Responsible supplier', { exact: true });
    await supplier.fill(' SPECIALIST ');
    await expect(page.getByRole('listbox').getByRole('option')).toHaveText(['Corrections Specialist (individual)']);
    await supplier.press('Enter');
    await expect(supplier).toHaveValue('Corrections Specialist (individual)');
    await page.getByLabel('Reason', { exact: true }).fill('Move to specialist');
  });
  await expect(page.locator('.bt-current-work')).toContainText('Corrections Specialist');
  await action(page, 'Complete operation');
  await expect(page.locator('.bt-current-work .bt-record-status')).toHaveText('Awaiting assignment');
  await action(page, 'Undo last completion', async () => { await page.getByLabel('Reason', { exact: true }).fill('Incorrect completion entry'); });
  await expect(page.locator('.bt-current-work .bt-record-status')).toHaveText('In progress');
  await expect(page.locator('.bt-current-work')).toContainText('Corrections Specialist');
  await expect(page.locator('.bt-work-step.completed')).toHaveCount(0);
  await expect(page.locator('.bt-record-history')).toContainText('Incorrect completion entry');
  await action(page, 'Complete operation');
  await expect(page.locator('.bt-current-work .bt-record-status')).toHaveText('Awaiting assignment');
  await assign(page, source.companyId);
  await expect(page.getByRole('button', { name: 'Undo last completion', exact: true })).toBeDisabled();
  await action(page, 'Cancel record', async () => { await page.getByLabel('Reason', { exact: true }).fill('Sample job withdrawn'); });
  await expect(page.locator('.bt-current-work .bt-record-status')).toHaveText('Cancelled');
  await expect(page.getByRole('button', { name: 'Complete operation', exact: true })).toHaveCount(0);
  await expect(page.locator('.bt-record-history')).toContainText('Sample job withdrawn');
  await expect(page.locator('.bt-record-history')).toContainText('Move to specialist');
  await page.reload();
  await expect(page.locator('.bt-record-status.cancelled').first()).toBeVisible();
});

test('a ready job gains live suppliers and rejects a removed link from an open dropdown', async ({ page, request }) => {
  const source = await process(request, 'LiveLinks', false);
  const id = await job(request, source.productId);
  await page.goto(`/manufacturing/records/${id}`);
  await expect(page.getByRole('button', { name: 'Assign & start', exact: true })).toBeDisabled();
  await expect(page.locator('.bt-current-work')).toContainText('No suppliers are linked');
  let sourceStep = (await source.getProduct()).steps[0];
  const linkId = await write(request, `/steps/${sourceStep.id}/assignments`, { supplierId: source.companyId }, sourceStep.version);
  await page.getByRole('button', { name: 'Refresh manufacturing record', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Assign & start', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Assign & start', exact: true }).click();
  await chooseOption(page, 'Responsible supplier', source.companyId);
  sourceStep = (await source.getProduct()).steps[0];
  await write(request, `/steps/${sourceStep.id}/assignments/${linkId}/remove`, {}, sourceStep.version, linkId);
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Assign & start', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('not currently linked');
  page.once('dialog', d => d.accept());
  await dialog.getByRole('button', { name: 'Close dialog', exact: true }).click();
  sourceStep = (await source.getProduct()).steps[0];
  await write(request, `/steps/${sourceStep.id}/assignments`, { supplierId: source.personId }, sourceStep.version);
  await page.getByRole('button', { name: 'Refresh manufacturing record', exact: true }).click();
  await assign(page, source.personId);
  expect((await detail(request, id)).record.currentSupplierId).toBe(source.personId);
});

test('lost create, completion and cancellation responses retry exact writes even after refresh', async ({ page, request }) => {
  const source = await process(request, 'RetryJobs');
  const drop = async (pattern: string) => {
    let dropped = false;
    await page.route(pattern, async route => {
      if (route.request().method() === 'POST' && !dropped) {
        dropped = true; expect((await route.fetch()).ok()).toBe(true); await route.abort();
      } else await route.continue();
    });
  };
  await drop('**/api/manufacturing/records');
  await page.goto(`/manufacturing/records/new?productId=${source.productId}`);
  await expect(page.locator('.bt-route-preview li')).toHaveCount(3);
  await page.getByLabel('Job notes', { exact: true }).fill('Retry job notes');
  await page.getByLabel('Quantity *', { exact: true }).fill('1');
  await page.getByRole('button', { name: 'Create manufacturing record', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('retry the same change');
  await expect(page.getByLabel('Job notes', { exact: true })).toBeDisabled();
  await page.locator('footer').getByRole('button', { name: 'Refresh manufacturing data', exact: true }).click();
  await page.getByRole('button', { name: 'Retry same save', exact: true }).click();
  await expect(page).toHaveURL(/\/manufacturing\/records\/[a-z0-9]{32}$/);
  const id = new URL(page.url()).pathname.split('/').at(-1)!;
  expect((await (await request.get(`/api/manufacturing/records?view=all&productId=${source.productId}`)).json()).total).toBe(1);
  await assign(page, source.companyId);
  await drop(`**/api/manufacturing/records/${id}/complete`);
  await page.getByRole('button', { name: 'Complete operation', exact: true }).click();
  let dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Complete operation', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('retry the same change');
  await expect(dialog.getByLabel('Completed on', { exact: true })).toBeDisabled();
  // Simulate a background refresh without dismissing the uncertain action.
  await page.locator('footer').getByRole('button', { name: 'Refresh manufacturing data', exact: true }).dispatchEvent('click');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Retry same save', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.bt-current-work .bt-record-status')).toHaveText('Awaiting assignment');
  expect((await detail(request, id)).record.completedCount).toBe(1);
  expect((await (await request.get(`/api/manufacturing/records/${id}/history`)).json()).total).toBe(3);
  await drop(`**/api/manufacturing/records/${id}/cancel`);
  await page.getByRole('button', { name: 'Cancel record', exact: true }).click();
  dialog = page.getByRole('dialog');
  await dialog.getByLabel('Reason', { exact: true }).fill('Retry cancellation');
  await dialog.getByRole('button', { name: 'Cancel record', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('retry the same change');
  await expect(dialog.getByLabel('Reason', { exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Retry same save', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.bt-current-work .bt-record-status')).toHaveText('Cancelled');
  expect((await (await request.get(`/api/manufacturing/records/${id}/history`)).json()).total).toBe(4);
});

test('changed creation previews are rejected without losing notes and can be reviewed again', async ({ page, request }) => {
  const source = await process(request, 'PreviewJobs');
  await page.goto(`/manufacturing/records/new?productId=${source.productId}`);
  await expect(page.locator('.bt-route-preview li')).toHaveCount(3);
  await page.getByLabel('Job notes', { exact: true }).fill('Keep this job draft');
  await page.getByLabel('Quantity *', { exact: true }).fill('1');
  const firstStep = (await source.getProduct()).steps[0];
  await write(request, `/steps/${firstStep.id}`, { operationId: firstStep.operationId, instructions: 'Revised drawing for this preview' }, firstStep.version, firstStep.id, 'PUT');
  await page.getByRole('button', { name: 'Create manufacturing record', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Product process changed');
  await expect(page.getByLabel('Job notes', { exact: true })).toHaveValue('Keep this job draft');
  await page.getByRole('button', { name: 'Reload process preview', exact: true }).click();
  await expect(page.locator('.bt-route-preview')).toContainText('Revised drawing for this preview');
  await page.getByRole('button', { name: 'Create manufacturing record', exact: true }).click();
  await expect(page).toHaveURL(/\/manufacturing\/records\/[a-z0-9]{32}$/);
  await expect(page.locator('.bt-record-notes')).toContainText('Keep this job draft');
  await expect(page.locator('.bt-execution-timeline')).toContainText('Revised drawing for this preview');
});
