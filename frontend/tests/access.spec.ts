import { expect, test } from '@playwright/test';

test('an unassigned email cannot open deep links or request workspace data', async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: `trackr-demo-${new URL(baseURL!).port}`, value: 'unknown@gmail.com', url: baseURL! }]);
  const apiCalls: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/')) apiCalls.push(path);
  });
  for (const path of ['/accounts', '/service/records', '/settings?tab=access', '/manufacturing/products']) {
    await page.goto(path);
    await expect(page.getByRole('heading', { name: 'Access not assigned' })).toBeVisible();
    await expect(page.getByRole('navigation')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Settings' })).toHaveCount(0);
  }
  expect(apiCalls.filter(path => !['/api/me', '/api/manufacturing/meta'].includes(path))).toEqual([]);
});

test('role changes apply in an open session and a stale editor cannot undo revocation', async ({ page, request, context, baseURL }) => {
  const endpoint = '/api/settings/access';
  const headers = { 'X-SalesTrackr-Request': '1' };
  const { version, roles, users } = await (await request.get(endpoint)).json();
  const email = 'temporary@gmail.com';
  const role = { id: 'temporary', name: 'Temporary staff', permissions: ['product.access'] };
  const assigned = { version, roles: [...roles, role], users: [...users, { email, roles: [role.id] }] };
  const save = (data: object) => request.put(endpoint, { headers, data });
  expect((await save(assigned)).ok()).toBe(true);
  await context.addCookies([{ name: `trackr-demo-${new URL(baseURL!).port}`, value: email, url: baseURL! }]);
  await page.goto('/manufacturing/products');
  await expect(page.getByRole('heading', { name: 'Products', exact: true })).toBeVisible();
  const edited = { ...assigned, version: version + 1, roles: [...roles, { ...role, permissions: ['sales.access'] }] };
  expect((await save(edited)).ok()).toBe(true);
  await page.getByRole('link', { name: 'Operations', exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  expect((await save({ version: version + 2, roles, users })).ok()).toBe(true);
  expect((await save(edited)).status()).toBe(409);
  await page.getByRole('link', { name: 'Accounts', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Access not assigned' })).toBeVisible();
  expect((await page.request.get('/api/accounts')).status()).toBe(403);
});

test('owner delegates Admin; Admin edits custom roles but cannot manage Admin membership', async ({ page, context, baseURL }) => {
  const email = 'delegated@gmail.com';
  const dialog = page.getByRole('dialog');
  const settings = '/settings?tab=access';
  await page.goto(settings);
  await page.getByRole('button', { name: 'Add user' }).click();
  await dialog.getByLabel('Google email').fill(email);
  await dialog.getByLabel('Admin', { exact: true }).check();
  await dialog.getByRole('button', { name: 'Save access' }).click();
  await expect(page.getByText(`Saved access for ${email}.`)).toBeVisible();
  await context.addCookies([{ name: `trackr-demo-${new URL(baseURL!).port}`, value: email, url: baseURL! }]);
  await page.goto(settings);
  await expect(page.getByText('Owner only', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: `Revoke access for ${email}` })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Delete role Admin' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Create role' }).click();
  await dialog.getByLabel('Role name').fill('Field editor');
  await dialog.getByLabel('SalesTrackr').selectOption('sales.update');
  await expect(dialog.getByLabel('SalesTrackr')).toHaveAccessibleDescription(/Accounts.*read-only/);
  await dialog.getByRole('button', { name: 'Save role' }).click();
  await expect(page.getByText('Saved role: Field editor.')).toBeVisible();
  await page.getByRole('button', { name: 'Add user' }).click();
  await expect(dialog.getByLabel('Admin', { exact: true })).toHaveCount(0);
  await dialog.getByLabel('Google email').fill('Field.Editor@gmail.com');
  await dialog.getByLabel('Field editor').check();
  await expect(dialog).toContainText('SalesTrackr · Updates only');
  await dialog.getByRole('button', { name: 'Save access' }).click();
  await expect(page.getByText('Saved access for field.editor@gmail.com.')).toBeVisible();
  await page.getByRole('button', { name: 'Edit role Field editor' }).click();
  await expect(dialog.getByLabel('SalesTrackr')).toHaveValue('sales.update');
  await dialog.getByLabel('ServiceTrackr').selectOption('service.access');
  await dialog.getByRole('button', { name: 'Save role' }).click();
  const person = page.locator('.access-row').filter({ hasText: 'field.editor@gmail.com' });
  await expect(person).toContainText('ServiceTrackr · Full');
  await expect(person).toContainText('SalesTrackr · Updates only');
  await context.clearCookies();
  await page.goto(settings);
  page.once('dialog', prompt => prompt.accept());
  await page.getByRole('button', { name: `Revoke access for ${email}` }).click();
  await expect(page.getByText(`Revoked access for ${email}.`)).toBeVisible();
  await context.addCookies([{ name: `trackr-demo-${new URL(baseURL!).port}`, value: email, url: baseURL! }]);
  await page.goto(settings);
  await expect(page.getByRole('heading', { name: 'Access not assigned' })).toBeVisible();
});

test('service customer names link to Accounts only with Sales access', async ({ page, request, context, baseURL }) => {
  const { generation, today } = await (await request.get('/api/me')).json();
  const headers = { 'X-SalesTrackr-Request': '1', 'X-SalesTrackr-Generation': generation };
  const id = () => crypto.randomUUID().replaceAll('-', '');
  const accountId = id(), visit = id(), name = `Service customer ${Date.now()}`;
  for (const [path, entityId, data] of [
    ['accounts', accountId, { name }],
    ['service-records', visit, { accountId, issueType: 'breakdown', coverage: 'complimentary' }],
    ['next-service', id(), { accountId, dates: [today] }],
  ] as const) {
    const response = await request.post(`/api/${path}`, { headers, data: { entityId, writeId: id(), data } });
    expect(response.ok(), await response.text()).toBe(true);
  }
  const endpoint = '/api/settings/access';
  const { version, roles, users } = await (await request.get(endpoint)).json();
  const role = { id: id(), name: 'Visit editors', permissions: ['service.update'] };
  const email = 'service.links@gmail.com';
  expect((await request.put(endpoint, { headers, data: {
    version, roles: [...roles, role], users: [...users, { email, roles: [role.id] }],
  } })).ok()).toBe(true);
  await context.addCookies([{ name: `trackr-demo-${new URL(baseURL!).port}`, value: email, url: baseURL! }]);
  for (const limited of [true, false]) {
    if (!limited) await context.clearCookies();
    for (const path of [`/service/records?accountId=${accountId}`, `/service/records/${visit}`, '/service/next-service']) {
      await page.goto(path);
      if (path === '/service/next-service') {
        await page.getByLabel('Customer', { exact: true }).selectOption(accountId);
        await page.getByRole('button', { name: 'List', exact: true }).click();
      }
      await expect(page.locator('td, dd').filter({ hasText: name })).toBeVisible();
      await expect(page.locator(`a[href="/accounts/${accountId}"]`)).toHaveCount(limited ? 0 : 1);
    }
  }
  expect((await request.put(endpoint, { headers, data: { version: version + 1, roles, users } })).ok()).toBe(true);
});

test('owner assigns Trackrs, previews Gmail access and revokes it', async ({ page }) => {
  const email = 'field.user@gmail.com';
  const dialog = page.getByRole('dialog');
  const switchUser = async (address?: string) => {
    await page.getByRole('button', { name: /Switch user/ }).click();
    if (address) {
      await dialog.getByLabel('Demo email').fill(address);
      await dialog.getByRole('button', { name: 'Preview access' }).click();
    } else await dialog.getByRole('button', { name: 'Return to owner' }).click();
    await expect(dialog).toHaveCount(0);
  };
  await page.goto('/settings?tab=access');
  for (const [name, trackr] of [['Field team', 'ServiceTrackr'], ['Workshop', 'ProductTrackr']]) {
    await page.getByRole('button', { name: 'Create role' }).click();
    await dialog.getByLabel('Role name').fill(name);
    await dialog.getByLabel(trackr).selectOption({ label: 'Create and update (full access)' });
    await dialog.getByRole('button', { name: 'Save role' }).click();
    await expect(page.getByText(`Saved role: ${name}.`)).toBeVisible();
  }
  await page.getByRole('button', { name: 'Add user' }).click();
  await dialog.getByLabel('Google email').fill(email);
  await dialog.getByLabel('Field team').check();
  await dialog.getByLabel('Workshop').check();
  await dialog.getByRole('button', { name: 'Save access' }).click();
  await expect(page.getByText(`Saved access for ${email}.`)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete role Workshop' })).toBeDisabled();
  await switchUser(email);
  await expect(page).toHaveURL(/\/manufacturing$/);
  await expect(page.getByRole('link', { name: 'Settings', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Switch workspace' }).click();
  const options = page.getByRole('group', { name: 'Available workspaces' });
  await expect(options.getByRole('link')).toHaveCount(2);
  await options.getByRole('link', { name: /^ServiceTrackr/ }).click();
  await expect(page.getByRole('navigation', { name: 'Service navigation' })).toBeVisible();
  await page.goto('/settings?tab=access');
  await expect(page).toHaveURL(/\/manufacturing$/);
  expect((await page.request.get('/api/settings/access')).status()).toBe(403);
  await switchUser();
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Roles and permissions' }).click();
  page.once('dialog', prompt => prompt.accept());
  await page.getByRole('button', { name: `Revoke access for ${email}` }).click();
  await expect(page.getByText(`Revoked access for ${email}.`)).toBeVisible();
  page.once('dialog', prompt => prompt.accept());
  await page.getByRole('button', { name: 'Delete role Workshop' }).click();
  await expect(page.getByText('Deleted role: Workshop.')).toBeVisible();
  await switchUser(email);
  await expect(page.getByRole('heading', { name: 'Access not assigned' })).toBeVisible();
  await switchUser();
  await expect(page.getByRole('link', { name: 'Settings', exact: true })).toBeVisible();
});
