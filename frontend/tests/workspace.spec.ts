import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

async function reviewCompanyMatches(page: Page) {
  await expect(page.getByText('Checking for existing accounts...', { exact: true })).toHaveCount(0);
  const review = page.getByLabel('I checked these matches; this is a different company.', { exact: true });
  if (await review.count()) await review.check();
}

test('record loads are bundled and confirmed saves avoid redundant refetches', async ({ page }) => {
  test.setTimeout(60000);
  const headers = { 'X-SalesTrackr-Request': '1' };
  const create = async (kind: string, data: object) => {
    const ticket = await (await page.request.post('/api/writes/prepare', {
      headers, data: { entityType: kind },
    })).json();
    const response = await page.request.post(`/api/${kind}s`, {
      headers, data: { ...ticket, baseRevision: null, data },
    });
    expect(response.ok()).toBe(true);
    return (await response.json()).revision;
  };
  const company = `Request count example ${Date.now()}`;
  const account = await create('account', { name: company, address: 'Request count city' });
  const contact = await create('contact', { accountId: account.entityId, name: 'Request count contact' });
  const row = await create('record', { accountId: account.entityId, contactId: contact.entityId, productNotes: 'Original requirement' });
  const gets: string[] = [];
  const attempts: object[] = [];
  const prepares: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path.startsWith('/api/')) gets.push(path);
    if (path === '/api/writes/prepare') prepares.push(path);
    if (path === `/api/records/${row.entityId}/product-notes`) attempts.push(request.postDataJSON());
  });
  const detailPath = `/api/records/${row.entityId}/detail`;
  const historyPath = `/api/entities/record/${row.entityId}/history`;
  await page.goto(`/records/${row.entityId}`);
  await expect(page.getByRole('heading', { name: company, exact: true })).toBeVisible();
  await expect(page.getByText('Request count contact', { exact: true })).toBeVisible();
  await expect(page.locator('.history-item')).toHaveCount(1);
  await expect(page.locator('.loading')).toHaveCount(0);
  expect(gets.filter(path => path === detailPath)).toHaveLength(1);
  expect(gets.some(path => /^\/api\/entities\/(account|contact)\//.test(path))).toBe(false);
  gets.length = 0;
  await page.route(`**${detailPath}`, route => route.abort());
  await page.route('**/api/status', route => route.abort());
  await page.getByRole('button', { name: 'Edit product / requirement notes', exact: true }).click();
  await page.getByLabel('Product / requirement notes', { exact: true }).fill('Updated without refetching the sale.');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.note-block').first()).toContainText('Updated without refetching the sale.');
  await expect(page.locator('.history-item')).toHaveCount(2);
  await expect(page.getByRole('heading', { name: company, exact: true })).toBeVisible();
  await expect(page.getByText('Connection check failed:', { exact: false })).toHaveCount(0);
  expect(gets.filter(path => path === detailPath || path === '/api/status')).toEqual([]);
  expect(gets.filter(path => path === historyPath)).toHaveLength(1);
  await page.unroute(`**${detailPath}`);
  await page.unroute('**/api/status');
  gets.length = 0;
  await page.getByRole('button', { name: 'Refresh data', exact: true }).click();
  await expect.poll(() => gets.filter(path => path === detailPath).length).toBe(1);
  await expect(page.getByRole('heading', { name: company, exact: true })).toBeVisible();
  expect(gets.filter(path => path === '/api/status')).toHaveLength(1);

  let versions = 2;
  for (const patch of [
    { warning: 'Saved, but synchronization is pending.' },
    { complete: false },
    { revisionIsCurrent: false },
    { revisionIsCurrent: undefined },
    { revision: row },
  ]) {
    gets.length = 0;
    await page.route(`**/api/records/${row.entityId}/product-notes`, async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), ...patch } });
    });
    await page.getByRole('button', { name: 'Edit product / requirement notes', exact: true }).click();
    await page.getByLabel('Product / requirement notes', { exact: true }).fill(`Revalidated requirement ${versions}`);
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.history-item')).toHaveCount(++versions);
    await expect(page.getByRole('heading', { name: company, exact: true })).toBeVisible();
    await expect.poll(() => gets.filter(path => path === detailPath).length).toBe(1);
    expect(gets.filter(path => path === '/api/status')).toHaveLength('revision' in patch ? 0 : 1);
    await page.unroute(`**/api/records/${row.entityId}/product-notes`);
  }
  gets.length = 0;
  let unconfirmed = true;
  await page.route(`**/api/records/${row.entityId}/product-notes`, async route => {
    const response = await route.fetch();
    if (unconfirmed) {
      unconfirmed = false;
      await route.fulfill({ status: 503, json: { error: { message: 'Synthetic unconfirmed save.', code: 'save_unknown' } } });
    } else {
      await route.fulfill({ response });
    }
  });
  await page.getByRole('button', { name: 'Edit product / requirement notes', exact: true }).click();
  await page.getByLabel('Product / requirement notes', { exact: true }).fill('Retry keeps one saved revision.');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Synthetic unconfirmed save.');
  expect(gets.filter(path => path === detailPath || path === '/api/status')).toEqual([]);
  const sent = attempts.length;
  await page.getByLabel('Product / requirement notes', { exact: true }).fill('Cannot change an unconfirmed save.');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('The previous save is unconfirmed.');
  expect(attempts).toHaveLength(sent);
  await page.getByLabel('Product / requirement notes', { exact: true }).fill('Retry keeps one saved revision.');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.note-block').first()).toContainText('Retry keeps one saved revision.');
  await expect(page.locator('.history-item')).toHaveCount(++versions);
  expect(gets.filter(path => path === detailPath || path === '/api/status')).toEqual([]);
  expect(prepares).toEqual([]);
  expect(attempts.at(-1)).toEqual(attempts.at(-2));
});

for (const fallback of [false, true]) {
  test(`new accounts and contacts allocate IDs; edits retain safe retry IDs${fallback ? ' without browser UUID support' : ''}`, async ({ page }) => {
    test.setTimeout(60000);
    if (fallback) {
      await page.addInitScript(() => {
        Object.defineProperty(globalThis.crypto, 'randomUUID', { value: undefined });
      });
    }
    const prepares: { entityType: string; entityId: string | null }[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/writes/prepare') prepares.push(request.postDataJSON());
    });
    const company = `Safe saves ${fallback} ${Date.now()}`;
    await page.goto('/accounts/new');
    await page.getByLabel('Company name *', { exact: true }).fill(company);
    await reviewCompanyMatches(page);
    await page.getByRole('button', { name: 'Create account', exact: true }).click();
    await expect(page.getByRole('heading', { name: company, exact: true })).toBeVisible();
    const accountId = new URL(page.url()).pathname.split('/').at(-1)!;
    await page.getByRole('button', { name: 'Edit account', exact: true }).click();
    await page.getByLabel('Account notes', { exact: true }).fill('Account edit remains confirmed.');
    await page.getByRole('button', { name: 'Save account', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText('Account edit remains confirmed.', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Add contact', exact: true }).click();
    await page.getByLabel('Contact name *', { exact: true }).fill('Safe retry contact');
    await page.getByRole('button', { name: 'Save contact', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Edit Safe retry contact', exact: true })).toBeVisible();
    const contacts = await (await page.request.get(`/api/contacts?accountId=${accountId}`)).json();
    const contactId = contacts.items[0].entityId;
    const attempts: { writeId: string }[] = [];
    await page.route(`**/api/contacts/${contactId}`, async route => {
      attempts.push(route.request().postDataJSON());
      const response = await route.fetch();
      if (attempts.length === 1) {
        await route.fulfill({ status: 503, json: { error: { code: 'save_unknown', message: 'Synthetic unconfirmed contact save.' } } });
      } else {
        await route.fulfill({ response });
      }
    });
    await page.getByRole('button', { name: 'Edit Safe retry contact', exact: true }).click();
    await page.getByLabel('Designation', { exact: true }).fill('One confirmed contact edit');
    await page.getByRole('dialog').locator('form').evaluate((form: HTMLFormElement) => {
      form.requestSubmit();
      form.requestSubmit();
    });
    await expect(page.getByRole('dialog')).toContainText('Synthetic unconfirmed contact save.');
    expect(attempts).toHaveLength(1);
    await page.getByRole('button', { name: 'Save contact', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByText('One confirmed contact edit', { exact: true })).toBeVisible();
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    expect(attempts[0].writeId).toMatch(/^[a-f0-9]{32}$/);
    const accountHistory = await (await page.request.get(`/api/entities/account/${accountId}/history`)).json();
    const contactHistory = await (await page.request.get(`/api/entities/contact/${contactId}/history`)).json();
    expect(accountHistory.total).toBe(2);
    expect(contactHistory.total).toBe(2);
    expect(prepares.filter(ticket => ticket.entityId === null).map(ticket => ticket.entityType)).toEqual(['account', 'contact']);
    expect(prepares).toHaveLength(fallback ? 4 : 2);
  });
}

test('sample workspace and mobile navigation', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'A clear view of your sales.' })).toBeVisible();
  await expect(page.locator('.stats')).toBeVisible();
  await expect(page.locator('.loading')).toHaveCount(0);
  const counts = (await (await page.request.get('/api/dashboard')).json()).counts;
  const pendingCard = page.locator('.stat-card').filter({ hasText: 'Payment pending' });
  await expect(pendingCard.locator('strong')).toHaveText(String(counts.pending));
  await expect(pendingCard).toContainText('Dispatched or delivered sales');
  await expect(page.getByText('PAYMENT CONFIRMATION', { exact: true })).toHaveCount(0);
  await expect(page.locator('main a[href="/view/pending"]')).toHaveCount(1);
  await page.screenshot({ path: 'test-results/overview.png', fullPage: true });
  await pendingCard.click();
  await expect(page.getByRole('heading', { name: 'Payment pending', exact: true })).toBeVisible();
  await expect(page.locator('.table-caption strong')).toHaveText(String(counts.pending));
  await expect(page.locator('tbody .badge:not(.stage-dispatched):not(.stage-delivered)')).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('navigation').getByRole('link', { name: 'Order in hand' }).click();
  await expect(page.getByRole('heading', { name: 'Order in hand' })).toBeVisible();
  await expect(page.getByLabel('Lead acquired date')).toHaveValue('all');
  await expect.poll(() => page.locator('.sidebar').evaluate(el => el.getBoundingClientRect().right)).toBeLessThanOrEqual(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: 'test-results/mobile.png', fullPage: true });
  expect(errors).toEqual([]);
});

test('new sales filter accounts by market and retain the enquiry when switching', async ({ page }) => {
  const items = ['IN', 'Japan', ''].map((country, index) => ({
    entityId: 'company-' + index, data: { name: 'Company ' + index, country },
  }));
  await page.route('**/api/accounts?**', route => route.fulfill({ json: { items, total: items.length } }));
  await page.route('**/api/contacts?**', route => route.fulfill({ json: {
    items: [{ entityId: 'person', data: { name: 'Buyer' } }],
  } }));
  await page.goto('/records/new');
  const market = page.getByLabel('Market', { exact: true });
  const account = page.getByLabel('Account *', { exact: true });
  const contact = page.getByLabel('Contact person (optional)');
  await expect(market).toHaveValue('domestic');
  await expect(account.locator('option')).toHaveText(['Select a company', 'Company 0']);
  await account.selectOption('company-0');
  await contact.selectOption('person');
  await page.getByLabel('Product / requirement notes').fill('Keep draft');
  await market.selectOption('international');
  await expect(account).toHaveValue('');
  await expect(contact).toBeDisabled();
  await expect(contact).toHaveValue('');
  await expect(account.locator('option')).toHaveText(['Select a company', 'Company 1']);
  await expect(page.getByLabel('Product / requirement notes')).toHaveValue('Keep draft');
  await market.selectOption('unassigned');
  await expect(account.locator('option')).toHaveText(['Select a company', 'Company 2']);
  await page.goto('/records/new?accountId=company-1');
  await expect(market).toHaveValue('international');
  await expect(account).toHaveValue('company-1');
  await page.getByRole('button', { name: 'Create a new account' }).click();
  await expect(page.getByRole('dialog').getByLabel('Country', { exact: true })).toHaveValue('');
});

test('create account and record, progress, pay, close, filter and retain history', async ({ page }) => {
  test.setTimeout(60000);
  const unique = Date.now();
  const account = `E2E Company ${unique}`;
  await page.goto('/records/new');
  const me = await (await page.request.get('/api/me')).json();
  const previousMonth = new Date(`${me.today}T00:00:00Z`);
  previousMonth.setUTCMonth(previousMonth.getUTCMonth() - 1, 10);
  const acquiredOn = previousMonth.toISOString().slice(0, 10);
  await page.getByRole('button', { name: 'Create a new account' }).click();
  await page.getByLabel('Company name *', { exact: true }).fill(account);
  await page.getByLabel('Location / address').fill('Pune, Maharashtra');
  await reviewCompanyMatches(page);
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByLabel('Account *', { exact: true })).not.toHaveValue('');
  await expect(page.getByLabel('Enquiry title *')).toHaveCount(0);
  await page.getByLabel('Lead acquired date', { exact: true }).fill(acquiredOn);
  await page.getByLabel('Product / requirement notes').fill('Roller and belts. Several products on one enquiry.');
  await page.getByRole('button', { name: 'Create sales record' }).click();
  await expect(page.getByRole('heading', { name: account, exact: true })).toBeVisible();
  await expect(page.locator('.page-header p')).toHaveText('Pune, Maharashtra');
  await expect(page.locator('.stages .reached')).toHaveCount(1);
  const acquired = await page.locator('.stages li').first().innerText();
  await expect(page.locator('.stages li strong')).toHaveText(['New lead', 'Follow-up', 'Order in hand', 'Dispatched', 'Delivered', 'Closed']);
  await expect(page.getByRole('button', { name: 'Received', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Feedback received', exact: true })).toBeDisabled();
  await page.getByLabel('Payment details', { exact: true }).fill('Draft bank reference');
  for (const next of ['Follow-up', 'Order in hand']) {
    await page.getByRole('button', { name: next, exact: true }).click();
    if (next === 'Follow-up') {
      await expect(page.getByLabel('Quotation number (optional)')).not.toHaveAttribute('required', '');
      await page.getByLabel('Quotation number (optional)').fill(`Q-${unique}`);
    }
    await expect(page.getByLabel('Order amount (INR) *')).toHaveCount(0);
    await page.getByRole('button', { name: 'Mark stage reached' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.stages .current strong')).toHaveText(next);
    await expect(page.getByRole('button', { name: 'Feedback received', exact: true })).toBeDisabled();
    await expect(page.getByLabel('Payment details', { exact: true })).toHaveValue('Draft bank reference');
  }
  const recordUrl = page.url();
  await expect(page.getByText(`Q-${unique}`, { exact: true }).first()).toBeVisible();
  await page.getByLabel('Payment details', { exact: true }).fill('Awaiting bank reference confirmation.');
  await page.getByRole('button', { name: 'Save details', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save details', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Payment details', { exact: true })).toHaveValue('Awaiting bank reference confirmation.');
  await expect(page.locator('.payment-panel .badge')).toHaveText('Pending');
  await expect(page.locator('.payment-panel')).not.toContainText(/amount|INR|₹|part-paid/i);
  await expect(page.locator('.stages .reached')).toHaveCount(3);
  await expect(page.getByRole('button', { name: 'Received', exact: true })).toBeEnabled();
  await page.goto('/view/pending');
  await page.getByLabel('Search', { exact: true }).fill(account);
  await expect(page.getByRole('heading', { name: 'Nothing in this view' })).toBeVisible();
  await expect(page.locator('tbody tr')).toHaveCount(0);
  await expect(page.getByRole('columnheader', { name: /Payment|Pending|Amount/ })).toHaveCount(0);
  await page.goto(recordUrl);
  await expect(page.getByRole('button', { name: 'Dispatched', exact: true })).toBeEnabled();
  for (const next of ['Dispatched', 'Delivered']) {
    await page.getByRole('button', { name: next, exact: true }).click();
    await page.getByRole('button', { name: 'Mark stage reached' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.stages .current strong')).toHaveText(next);
    await page.goto('/view/pending');
    await page.getByLabel('Search', { exact: true }).fill(account);
    await expect(page.locator('tbody tr')).toHaveCount(1);
    await expect(page.locator('tbody .badge')).toHaveText(next);
    await page.goto(recordUrl);
  }
  await expect(page.getByRole('button', { name: 'Closed', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Feedback received', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Received', exact: true }).click();
  await expect(page.locator('.stages .current strong')).toHaveText('Closed');
  await expect(page.locator('.payment-panel .badge')).toHaveText('Received');
  await expect(page.getByRole('button', { name: 'Received', exact: true })).toBeDisabled();
  expect(await page.locator('.stages li').first().innerText()).toBe(acquired.replace('\nCURRENT', ''));
  await expect(page.locator('.stages .reached')).toHaveCount(6);
  await expect(page.getByRole('button', { name: 'Discard record', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Feedback received', exact: true })).toBeEnabled();
  await expect(page.locator('.feedback-panel .badge')).toHaveText('Pending');
  const paymentBox = await page.locator('.payment-panel').boundingBox();
  const feedbackBox = await page.locator('.feedback-panel').boundingBox();
  expect(feedbackBox!.y).toBeGreaterThanOrEqual(paymentBox!.y + paymentBox!.height);
  await page.screenshot({ path: 'test-results/record.png', fullPage: true });
  await page.goto('/view/feedback-pending');
  await page.getByLabel('Search', { exact: true }).fill(account);
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.getByRole('columnheader', { name: 'Current sales stage', exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Current sales stage', { exact: true })).toHaveCount(0);
  await page.screenshot({ path: 'test-results/feedback-pending.png', fullPage: true });
  await page.getByRole('link', { name: account, exact: true }).click();
  await page.getByLabel('Payment details', { exact: true }).fill('Payment draft survives feedback confirmation.');
  await page.getByRole('button', { name: 'Feedback received', exact: true }).click();
  await expect(page.locator('.feedback-panel .badge')).toHaveText('Received');
  await expect(page.getByRole('button', { name: 'Feedback received', exact: true })).toBeDisabled();
  await expect(page.locator('.feedback-panel')).toContainText('Received on');
  await expect(page.getByLabel('Payment details', { exact: true })).toHaveValue('Payment draft survives feedback confirmation.');
  await page.getByRole('button', { name: 'Save details', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save details', exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.feedback-panel .badge')).toHaveText('Received');
  await expect(page.locator('.stages .current strong')).toHaveText('Closed');
  await expect(page.locator('.payment-panel .badge')).toHaveText('Received');
  await page.screenshot({ path: 'test-results/feedback-received.png', fullPage: true });
  await page.goto('/view/feedback-pending');
  await page.getByLabel('Search', { exact: true }).fill(account);
  await expect(page.getByRole('heading', { name: 'Nothing in this view' })).toBeVisible();
  await page.goto(recordUrl);
  await page.getByRole('button', { name: 'Undo feedback received', exact: true }).click();
  await expect(page.locator('.feedback-panel .badge')).toHaveText('Pending');
  await expect(page.getByRole('button', { name: 'Feedback received', exact: true })).toBeEnabled();
  await page.goto('/view/feedback-pending');
  await page.getByLabel('Search', { exact: true }).fill(account);
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await page.goto(recordUrl);
  await page.getByRole('button', { name: 'Feedback received', exact: true }).click();
  await expect(page.locator('.feedback-panel .badge')).toHaveText('Received');
  await page.getByRole('link', { name: account, exact: true }).click();
  await page.getByRole('link', { name: 'New sales record', exact: true }).click();
  await page.getByLabel('Product / requirement notes').fill('A separate enquiry acquired today.');
  await page.getByRole('button', { name: 'Create sales record', exact: true }).click();
  await expect(page.getByRole('heading', { name: account, exact: true })).toBeVisible();

  await page.goto('/records');
  await page.getByLabel('Search', { exact: true }).fill(account);
  await expect(page.locator('tbody tr')).toHaveCount(2);
  await page.getByLabel('Lead acquired date', { exact: true }).selectOption('day');
  await expect(page.getByRole('heading', { name: 'Choose a lead acquisition date' })).toBeVisible();
  await page.getByLabel('Acquired on', { exact: true }).fill(acquiredOn);
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.locator('tbody .badge').first()).toHaveText('Closed');
  await page.getByLabel('Lead acquired date', { exact: true }).selectOption('month');
  await page.getByLabel('Acquired month', { exact: true }).fill(acquiredOn.slice(0, 7));
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.locator('tbody .badge').first()).toHaveText('Closed');
  await page.getByLabel('Lead acquired date', { exact: true }).selectOption('today');
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.locator('tbody .badge').first()).toHaveText('New lead');

  await page.goto('/view/dispatched');
  await page.getByLabel('Search', { exact: true }).fill(account);
  await page.getByLabel('Lead acquired date', { exact: true }).selectOption('today');
  await expect(page.getByRole('heading', { name: 'Nothing in this view' })).toBeVisible();
  await page.getByLabel('Lead acquired date', { exact: true }).selectOption('month');
  await page.getByLabel('Acquired month', { exact: true }).fill(acquiredOn.slice(0, 7));
  await expect(page.getByRole('heading', { name: 'Nothing in this view' })).toBeVisible();
  await page.goto('/view/delivered');
  await page.getByLabel('Search', { exact: true }).fill(account);
  await expect(page.getByRole('heading', { name: 'Nothing in this view' })).toBeVisible();
  await page.goto('/view/closed');
  await page.getByLabel('Search', { exact: true }).fill(account);
  await page.getByLabel('Lead acquired date', { exact: true }).selectOption('month');
  await page.getByLabel('Acquired month', { exact: true }).fill(acquiredOn.slice(0, 7));
  await expect(page.getByRole('link', { name: account, exact: true })).toBeVisible();
  await expect(page.locator('tbody tr').filter({ hasText: account }).locator('.cell-sub')).toHaveText('Pune, Maharashtra');
  await page.goto('/view/orders');
  await page.getByLabel('Search', { exact: true }).fill(account);
  await expect(page.getByRole('heading', { name: 'Nothing in this view' })).toBeVisible();
  await page.goto('/view/pending');
  await page.getByLabel('Search', { exact: true }).fill(account);
  await expect(page.getByRole('heading', { name: 'Nothing in this view' })).toBeVisible();
});

test('payment can be received at Order in hand without advancing the sales stage', async ({ page }) => {
  const notes = `Early payment example ${Date.now()}`;
  await page.goto('/records/new');
  const accounts = page.getByLabel('Account *', { exact: true });
  await expect(accounts.locator('option')).not.toHaveCount(1);
  await accounts.selectOption({ index: 1 });
  await page.getByLabel('Product / requirement notes').fill(notes);
  await page.getByRole('button', { name: 'Create sales record', exact: true }).click();
  await expect(page.locator('.stages .current strong')).toHaveText('New lead');
  for (const stage of ['Follow-up', 'Order in hand']) {
    await page.getByRole('button', { name: stage, exact: true }).click();
    await page.getByRole('button', { name: 'Mark stage reached' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.stages .current strong')).toHaveText(stage);
  }
  await page.getByRole('button', { name: 'Received', exact: true }).click();
  await expect(page.locator('.payment-panel .badge')).toHaveText('Received');
  await expect(page.locator('.stages .current strong')).toHaveText('Order in hand');
  await expect(page.getByRole('button', { name: 'Dispatched', exact: true })).toBeEnabled();
  await page.reload();
  await expect(page.locator('.payment-panel .badge')).toHaveText('Received');
  await expect(page.locator('.stages .current strong')).toHaveText('Order in hand');
  const recordUrl = page.url();
  for (const [view, count] of [['pending', 0], ['paid', 1], ['orders', 1]] as const) {
    await page.goto(`/view/${view}`);
    await page.getByLabel('Search', { exact: true }).fill(notes);
    await expect(page.locator('.table-caption strong')).toHaveText(String(count));
    await expect(page.locator('tbody tr')).toHaveCount(count);
    if (view === 'paid') await expect(page.locator('tbody .badge')).toHaveText('Order in hand');
    if (view === 'orders') await expect(page.getByRole('columnheader', { name: 'Current sales stage', exact: true })).toHaveCount(0);
    if (view === 'paid') await expect(page.getByLabel('Current sales stage', { exact: true })).toHaveValue('order_received');
  }
  await page.goto(recordUrl);
  await page.getByRole('button', { name: 'Dispatched', exact: true }).click();
  await page.getByRole('button', { name: 'Mark stage reached' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.stages .current strong')).toHaveText('Dispatched');
  await page.goto('/view/paid');
  await page.getByLabel('Search', { exact: true }).fill(notes);
  const filter = page.getByLabel('Current sales stage', { exact: true });
  await expect(filter).toHaveValue('order_received');
  await expect(page.locator('.table-caption strong')).toHaveText('0');
  await filter.selectOption('');
  await expect(page.locator('.table-caption strong')).toHaveText('1');
  await filter.selectOption('dispatched');
  await expect(page.locator('tbody .badge')).toHaveText('Dispatched');
  await page.reload();
  await expect(filter).toHaveValue('order_received');
  await page.goto(recordUrl);
  await page.getByRole('button', { name: 'Delivered', exact: true }).click();
  await page.getByRole('button', { name: 'Mark stage reached' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.stages .current strong')).toHaveText('Closed');
  await expect(page.getByRole('button', { name: 'Received', exact: true })).toBeDisabled();
  await page.reload();
  await expect(page.locator('.stages .current strong')).toHaveText('Closed');
  await expect(page.getByRole('button', { name: 'Received', exact: true })).toBeDisabled();
});

test('payment received at Dispatched stays received when delivery automatically closes the sale', async ({ page }) => {
  const notes = `Paid dispatch regression ${Date.now()}`;
  await page.goto('/records/new');
  const accounts = page.getByLabel('Account *', { exact: true });
  await expect(accounts.locator('option')).not.toHaveCount(1);
  await accounts.selectOption({ index: 1 });
  await page.getByLabel('Product / requirement notes').fill(notes);
  await page.getByRole('button', { name: 'Create sales record', exact: true }).click();
  await expect(page.locator('.stages .current strong')).toHaveText('New lead');
  for (const stage of ['Follow-up', 'Order in hand', 'Dispatched']) {
    await page.getByRole('button', { name: stage, exact: true }).click();
    await page.getByRole('button', { name: 'Mark stage reached' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.stages .current strong')).toHaveText(stage);
  }
  const recordId = page.url().split('/').pop()!;
  const paymentNote = 'Bank transfer confirmed before delivery';
  await page.getByLabel('Payment details').fill(paymentNote);
  await page.getByRole('button', { name: 'Received', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Received', exact: true })).toBeDisabled();
  await expect(page.locator('.stages .current strong')).toHaveText('Dispatched');
  const before = (await (await page.request.get(`/api/records/${recordId}/detail`)).json()).revision;
  await page.getByRole('button', { name: 'Delivered', exact: true }).click();
  await page.getByRole('button', { name: 'Mark stage reached' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.stages .current strong')).toHaveText('Closed');
  await expect(page.getByRole('button', { name: 'Received', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Feedback received', exact: true })).toBeEnabled();
  await expect(page.getByLabel('Payment details')).toHaveValue(paymentNote);
  await page.reload();
  await expect(page.locator('.stages .current strong')).toHaveText('Closed');
  await expect(page.getByRole('button', { name: 'Received', exact: true })).toBeDisabled();
  const after = (await (await page.request.get(`/api/records/${recordId}/detail`)).json()).revision;
  expect(after.data.paymentReceived).toBe(true);
  expect(after.data.paymentReceivedOn).toBe(before.data.paymentReceivedOn);
  expect(after.data.paymentNote).toBe(paymentNote);
  const history = await (await page.request.get(`/api/entities/record/${recordId}/history`)).json();
  expect(history.items.filter((item: { action: string }) => item.action === 'payment')).toHaveLength(1);
  await page.getByRole('button', { name: 'Correct a stage or date' }).click();
  await page.getByLabel('Stage to correct / return to').selectOption('delivered');
  await page.getByLabel('Correction reason *').fill('Reopen to check delivery');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.stages .current strong')).toHaveText('Delivered');
  await expect(page.getByRole('button', { name: 'Received', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Undo received', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Closed', exact: true }).click();
  await page.getByRole('button', { name: 'Mark stage reached' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.stages .current strong')).toHaveText('Closed');
});

test('order PDF uses the displayed filters and recovers from download errors', async ({ page }) => {
  await page.goto('/view/orders');
  const company = await page.locator('tbody .record-title').first().innerText();
  const acquired = await page.locator('tbody time').first().getAttribute('datetime');
  await page.getByLabel('Search', { exact: true }).fill(company);
  await page.getByLabel('Lead acquired date', { exact: true }).selectOption('day');
  const downloadButton = page.getByRole('button', { name: 'Create PDF', exact: true });
  await expect(downloadButton).toBeDisabled();
  await page.getByLabel('Acquired on', { exact: true }).fill(acquired!);
  await expect(downloadButton).toBeEnabled();
  const requested = page.waitForRequest(request => new URL(request.url()).pathname === '/api/records/orders/pdf');
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/records/orders/pdf?**', async route => { await hold; await route.continue(); });
  const downloaded = page.waitForEvent('download');
  await downloadButton.click();
  const params = new URL((await requested).url()).searchParams;
  expect(params.get('search')).toBe(company);
  expect(params.get('start')).toBe(acquired);
  expect(params.has('end')).toBe(true);
  expect(params.has('offset')).toBe(false);
  expect(params.has('limit')).toBe(false);
  await expect(page.getByLabel('Search', { exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Creating PDF...', exact: true })).toBeDisabled();
  release();
  const download = await downloaded;
  expect(download.suggestedFilename()).toBe('order-in-hand.pdf');
  const file = test.info().outputPath('order-in-hand.pdf');
  await download.saveAs(file);
  expect((await readFile(file)).subarray(0, 5).toString()).toBe('%PDF-');
  await page.unroute('**/api/records/orders/pdf?**');
  await page.route('**/api/records/orders/pdf?**', route => route.fulfill({
    status: 409, contentType: 'application/json',
    body: JSON.stringify({ error: { message: 'Sales changed while preparing the PDF. Download again.' } }),
  }));
  await downloadButton.click();
  await expect(page.getByRole('alert')).toContainText('Download again');
  await expect(downloadButton).toBeEnabled();
  await expect(page.getByLabel('Search', { exact: true })).toBeEnabled();
});

test('move directly to follow-up without a quotation and add or clear it later', async ({ page }) => {
  await page.goto('/records/new');
  const accounts = page.getByLabel('Account *', { exact: true });
  await expect(accounts.locator('option')).not.toHaveCount(1);
  await accounts.selectOption({ index: 1 });
  await page.getByLabel('Product / requirement notes').fill('Optional quotation browser example');
  await page.getByRole('button', { name: 'Create sales record', exact: true }).click();
  await expect(page.locator('.stages .current strong')).toHaveText('New lead');
  await page.getByRole('button', { name: 'Follow-up', exact: true }).click();
  await expect(page.getByLabel('Quotation number (optional)')).toHaveValue('');
  await page.getByRole('button', { name: 'Mark stage reached' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.stages .current strong')).toHaveText('Follow-up');
  const dates = await page.locator('.stages').innerText();
  for (const reference of ['OPTIONAL-Q-123', '']) {
    await page.getByRole('button', { name: 'Edit details', exact: true }).click();
    await page.getByLabel('Quotation number (optional)').fill(reference);
    await page.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.details-grid div').filter({ has: page.locator('dt', { hasText: 'Quotation number' }) }).locator('dd'))
      .toHaveText(reference || 'Not added');
    expect(await page.locator('.stages').innerText()).toBe(dates);
  }
});

test('follow-up and notes do not advance a stage', async ({ page }) => {
  await page.goto('/view/leads');
  await page.locator('.record-title').first().click();
  const stagesBefore = await page.locator('.stages').innerText();
  await page.getByRole('button', { name: 'Log follow-up' }).click();
  await page.getByLabel('Follow-up note *').fill('Customer requested a call tomorrow.');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText('Customer requested a call tomorrow.', { exact: true }).first()).toBeVisible();
  expect(await page.locator('.stages').innerText()).toBe(stagesBefore);
  await page.getByRole('button', { name: 'Edit details' }).click();
  await expect(page.getByLabel('Title *', { exact: true })).toHaveCount(0);
  const contact = await page.getByLabel('Contact', { exact: true }).inputValue();
  const contactName = await page.getByLabel('Contact', { exact: true }).locator('option:checked').innerText();
  await page.getByLabel('General notes', { exact: true }).fill('Updated notes without changing dates.');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await page.locator('.stages').innerText()).toBe(stagesBefore);
  if (contact) await expect(page.getByText(contactName, { exact: true })).toBeVisible();
});

test('sales filters use acquisition dates and hide redundant stage columns', async ({ page }) => {
  const stageOptions = page.getByLabel('Current sales stage', { exact: true }).locator('option');
  for (const view of ['leads', 'followups', 'orders', 'dispatched', 'delivered', 'closed']) {
    await page.goto(`/view/${view}`);
    await expect(page.getByLabel('Current sales stage', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('Filter by date')).toHaveCount(0);
    await expect(page.locator('tbody tr').first()).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Current sales stage', exact: true })).toHaveCount(0);
    await expect(page.locator('tbody .badge')).toHaveCount(0);
    await expect(page.getByRole('columnheader', { name: 'Lead acquired' })).toHaveAttribute('aria-sort', 'descending');
    const dates = await page.locator('tbody time').evaluateAll(elements => elements.map(el => el.getAttribute('datetime') || ''));
    expect(dates).toEqual([...dates].sort().reverse());
  }
  const scopedViews = [
    ['pending', ['All stages in this view', 'Dispatched', 'Delivered']],
    ['paid', ['All stages in this view', 'Order in hand', 'Dispatched', 'Delivered', 'Closed']],
  ] as const;
  for (const [view, options] of scopedViews) {
    await page.goto(`/view/${view}`);
    await expect(stageOptions).toHaveText([...options]);
    await expect(page.getByRole('columnheader', { name: 'Current sales stage', exact: true })).toBeVisible();
  }
  await page.goto('/view/followups');
  await expect(page.getByRole('heading', { name: 'Follow-ups', exact: true })).toBeVisible();
  await expect(page.getByRole('navigation').getByRole('link')).toHaveText([
    'Overview', 'Accounts', 'International', 'All sales records', 'New leads', 'Follow-ups', 'Order in hand',
    'Dispatched', 'Delivered', 'Payment pending', 'Payment received', 'Closed', 'Feedback pending', 'Discarded',
  ]);
  await page.getByLabel('Lead acquired date', { exact: true }).selectOption('today');
  await expect(page.getByLabel('Filter by date')).toHaveCount(0);
  await expect(page.getByLabel('Date refers to')).toHaveCount(0);
  await expect(page.locator('.table-caption')).toContainText('Filtered by lead acquired date');

  await page.goto('/records');
  await page.getByLabel('Current sales stage', { exact: true }).selectOption('new_lead');
  await page.getByLabel('Lead acquired date', { exact: true }).selectOption('today');
  await expect(page.getByLabel('Current sales stage', { exact: true })).toHaveValue('new_lead');
  await page.getByLabel('Lead acquired date', { exact: true }).selectOption('all');
  await expect(page.getByLabel('Filter by date')).toHaveCount(0);
  await expect(stageOptions).toHaveText(['All stages in this view', 'New lead', 'Follow-up', 'Order in hand', 'Dispatched', 'Delivered', 'Closed']);
});

test('sales parts show compact names, IDs and quantities with expandable longer lists', async ({ page, request }) => {
  const response = await (await request.get('/api/records?limit=1')).json();
  const original = response.items[0];
  const products = [
    { id: 'gear-product', name: 'Drive gear', partNumber: 'GEAR-002' },
    { id: 'seal-product', name: 'Seal kit', partNumber: 'SEAL-014' },
    { id: 'washer-product', name: 'Unnumbered washer', partNumber: '' },
  ];
  const parts = [
    { id: 'gear-line', productId: 'gear-product', machineId: null, quantity: 2 },
    { id: 'seal-line', productId: 'seal-product', machineId: null, quantity: 5 },
  ];
  const row = { ...original, accountName: 'Parts display example', data: { ...original.data, parts, productNotes: 'Original enquiry notes' } };
  const legacy = { ...row, entityId: 'legacy-sale', accountName: 'Legacy parts example', data: { ...row.data, parts: [
    { id: 'washer-line', productId: 'washer-product', machineId: null },
    { id: 'missing-line', productId: 'missing-product', machineId: null, quantity: 3 },
  ] } };
  const empty = { ...row, entityId: 'empty-sale', accountName: 'No parts example', data: { ...row.data, parts: [] } };
  const many = { ...row, entityId: 'many-sale', accountName: 'Many parts example', data: { ...row.data, parts: [
    ...parts,
    { id: 'washer-extra', productId: 'washer-product', machineId: null, quantity: 9 },
    { id: 'gear-extra', productId: 'gear-product', machineId: null, quantity: 10 },
  ] } };
  let catalogRequests = 0, failCatalog = false;
  await page.route('**/api/me', async route => {
    const identity = await route.fetch();
    await route.fulfill({ response: identity, json: { ...await identity.json(), manufacturingEnabled: true } });
  });
  await page.route('**/api/records?**', route =>
    route.fulfill({ json: { ...response, items: [row, legacy, empty, many], total: 4 } }));
  await page.route(`**/api/records/${original.entityId}/detail`, async route => {
    const detail = await route.fetch();
    await route.fulfill({ response: detail, json: { ...await detail.json(), revision: row } });
  });
  await page.route('**/api/parts/catalog?**', route => {
    catalogRequests++;
    if (failCatalog) return route.fulfill({ status: 503, json: { error: { message: 'Catalog temporarily unavailable.' } } });
    const offset = Number(new URL(route.request().url()).searchParams.get('offset'));
    return route.fulfill({ json: { items: products.slice(offset, offset + 2), total: products.length } });
  });
  await page.goto('/view/leads');
  await expect(page.getByRole('columnheader')).toHaveText([
    'Company / location', 'Product / requirement', 'Lead acquired ↓', 'Stage date', 'Next follow-up', 'Open',
  ]);
  await expect(page.locator('tbody .record-summary').first()).toHaveText('Original enquiry notes');
  expect(catalogRequests).toBe(0);

  for (const view of ['followups', 'orders', 'dispatched', 'delivered', 'closed', 'feedback-pending', 'pending', 'paid']) {
    await page.goto(`/view/${view}`);
    await expect(page.getByRole('columnheader', { name: 'Parts', exact: true })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Product / requirement', exact: true })).toHaveCount(0);
    const partsList = page.getByRole('list', { name: 'Parts', exact: true }).first();
    await expect(partsList.getByRole('listitem')).toHaveCount(2);
    for (const [name, id, quantity] of [['Drive gear', 'GEAR-002', '2'], ['Seal kit', 'SEAL-014', '5']]) {
      const item = partsList.getByRole('listitem').filter({ hasText: name });
      await expect(item.getByText(name, { exact: true })).toBeVisible();
      await expect(item.getByLabel(`Part ID: ${id}`, { exact: true })).toBeVisible();
      await expect(item.getByLabel(`Quantity: ${quantity}`, { exact: true })).toBeVisible();
    }
    const legacyList = page.getByRole('list', { name: 'Parts', exact: true }).nth(1);
    await expect(legacyList.getByRole('listitem')).toHaveCount(2);
    await expect(legacyList.getByRole('listitem').first().getByLabel('Part ID: washer-product', { exact: true })).toBeVisible();
    await expect(legacyList.getByRole('listitem').first().getByLabel('Quantity: Not recorded', { exact: true })).toBeVisible();
    await expect(legacyList.getByRole('listitem').nth(1)).toContainText('Unavailable part');
    await expect(legacyList.getByRole('listitem').nth(1).getByLabel('Part ID: missing-product', { exact: true })).toBeVisible();
    await expect(legacyList.getByRole('listitem').nth(1).getByLabel('Quantity: 3', { exact: true })).toBeVisible();
    await expect(page.locator('tbody tr').nth(2)).toContainText('No catalog parts added.');
    await expect(page.getByRole('columnheader', { name: 'Current sales stage', exact: true }))
      .toHaveCount(['pending', 'paid'].includes(view) ? 1 : 0);
  }
  const manyRow = page.getByRole('row').filter({ hasText: 'Many parts example' });
  const more = manyRow.getByRole('button', { name: 'Show 2 more parts', exact: true });
  await expect(manyRow.getByRole('listitem')).toHaveCount(2);
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  expect((await manyRow.boundingBox())!.height).toBeLessThan(100);
  await more.focus();
  await page.keyboard.press('Enter');
  await expect(manyRow.getByRole('listitem')).toHaveCount(4);
  await expect(manyRow.getByRole('listitem').nth(2).getByLabel('Quantity: 9', { exact: true })).toBeVisible();
  await expect(manyRow.getByRole('listitem').nth(3).getByLabel('Quantity: 10', { exact: true })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Parts', exact: true }).first().getByRole('listitem')).toHaveCount(2);
  const fewer = manyRow.getByRole('button', { name: 'Show fewer parts', exact: true });
  await expect(fewer).toHaveAttribute('aria-expanded', 'true');
  await fewer.click();
  await expect(manyRow.getByRole('listitem')).toHaveCount(2);
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await page.goto(`/records/${original.entityId}`);
  const table = page.getByRole('table', { name: 'Sales parts', exact: true });
  await expect(table.getByRole('columnheader')).toHaveText(['Product', 'Part ID', 'Machine', 'Quantity']);
  await expect(table.locator('tbody tr').first().getByRole('cell')).toHaveText(['Drive gear', 'GEAR-002', 'Machine not specified', '2']);
  await expect(table.locator('tbody tr').nth(1).getByRole('cell')).toHaveText(['Seal kit', 'SEAL-014', 'Machine not specified', '5']);

  products[0].name = 'Drive gear with an extra-long specification for the main printing press';
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/view/orders');
  const longPart = page.getByRole('list', { name: 'Parts', exact: true }).first().getByRole('listitem').first();
  await expect(longPart.getByText(products[0].name, { exact: true })).toBeVisible();
  await expect(longPart.getByLabel('Quantity: 2', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await page.goto('/records');
  await expect(page.getByRole('columnheader', { name: 'Product / requirement', exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Current sales stage', exact: true })).toBeVisible();
  failCatalog = true;
  await page.goto('/view/orders');
  await expect(page.getByRole('alert')).toContainText('Catalog temporarily unavailable.');
  const unavailable = page.getByRole('list', { name: 'Parts', exact: true }).first();
  await expect(unavailable.getByRole('listitem')).toHaveCount(2);
  await expect(unavailable.getByRole('listitem').first()).toContainText('Unavailable part');
  await expect(unavailable.getByRole('listitem').first().getByLabel('Part ID: gear-product', { exact: true })).toBeVisible();
  await expect(unavailable.getByRole('listitem').first().getByLabel('Quantity: 2', { exact: true })).toBeVisible();
  await expect(unavailable.getByRole('listitem').nth(1).getByLabel('Part ID: seal-product', { exact: true })).toBeVisible();
  await expect(unavailable.getByRole('listitem').nth(1).getByLabel('Quantity: 5', { exact: true })).toBeVisible();
});

test('company location changes appear on every linked sale without an enquiry title', async ({ page }) => {
  const company = `Location example ${Date.now()}`;
  await page.goto('/accounts/new');
  await page.getByLabel('Company name *', { exact: true }).fill(company);
  await page.getByLabel('Location / address').fill('Old location');
  await reviewCompanyMatches(page);
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(page.getByRole('heading', { name: company, exact: true })).toBeVisible();
  const accountUrl = page.url();
  let recordUrl = '';
  for (const notes of ['Rollers', 'Belts']) {
    await page.goto(accountUrl);
    await page.getByRole('link', { name: 'New sales record', exact: true }).click();
    await expect(page.getByLabel('Account *', { exact: true }).locator('option:checked')).toHaveText(`${company} - Old location`);
    await expect(page.getByLabel('Enquiry title *')).toHaveCount(0);
    await page.getByLabel('Product / requirement notes').fill(notes);
    await page.getByRole('button', { name: 'Create sales record', exact: true }).click();
    await expect(page.getByRole('heading', { name: company, exact: true })).toBeVisible();
    await expect(page.locator('.page-header p')).toHaveText('Old location');
    recordUrl = page.url();
  }
  await page.goto(accountUrl);
  await page.getByRole('button', { name: 'Edit account', exact: true }).click();
  await page.getByLabel('Company name *').fill(`${company} renamed`);
  await page.getByLabel('Location / address').fill('Updated location');
  await page.getByRole('button', { name: 'Save account', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('tbody .record-title')).toHaveText([`${company} renamed`, `${company} renamed`]);
  await expect(page.locator('tbody .cell-sub')).toHaveText(['Updated location', 'Updated location']);
  expect((await page.locator('tbody .record-summary').allTextContents()).sort()).toEqual(['Belts', 'Rollers']);
  await page.getByLabel('Search', { exact: true }).fill('Updated location');
  await expect(page.locator('tbody tr')).toHaveCount(2);
  await page.getByLabel('Search', { exact: true }).fill('Belts');
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await page.goto(recordUrl);
  await expect(page.getByRole('heading', { name: `${company} renamed`, exact: true })).toBeVisible();
  await expect(page.locator('.page-header p')).toHaveText('Updated location');
  await page.goto('/accounts');
  await page.getByRole('textbox', { name: 'Search accounts' }).fill(company);
  const accountTable = page.getByRole('table', { name: 'Accounts', exact: true });
  await expect(accountTable.locator('tbody tr')).toHaveCount(1);
  await expect(accountTable).toContainText('Updated location');
  await expect(page.locator('.account-card')).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await accountTable.getByRole('link', { name: `${company} renamed`, exact: true }).click();
  await expect(page.getByRole('heading', { name: `${company} renamed`, exact: true })).toBeVisible();
});

test('unsaved form warns before leaving', async ({ page }) => {
  await page.goto('/accounts/new');
  await page.getByLabel('Company name *').fill('Unsaved company');
  page.once('dialog', dialog => dialog.dismiss());
  await page.getByRole('link', { name: 'All accounts', exact: true }).click();
  await expect(page.getByLabel('Company name *')).toHaveValue('Unsaved company');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('link', { name: 'All accounts', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your accounts.' })).toBeVisible();
});

test('acquisition sorting, focused product editing and discarding retain the saved journey', async ({ page }) => {
  test.setTimeout(90000);
  const company = `Discard example ${Date.now()}`;
  await page.goto('/accounts/new');
  const me = await (await page.request.get('/api/me')).json();
  await page.getByLabel('Company name *', { exact: true }).fill(company);
  await reviewCompanyMatches(page);
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(page.getByRole('heading', { name: company, exact: true })).toBeVisible();
  const accountUrl = page.url();
  const recordUrls: string[] = [];
  for (const [daysAgo, notes] of [[20, 'Older requirement'], [2, 'Newest requirement'], [10, 'Middle requirement']] as const) {
    const acquired = new Date(`${me.today}T00:00:00Z`);
    acquired.setUTCDate(acquired.getUTCDate() - daysAgo);
    await page.goto(accountUrl);
    await page.getByRole('link', { name: 'New sales record', exact: true }).click();
    await expect(page.getByLabel('Account *', { exact: true }).locator('option:checked')).toHaveText(company);
    await page.getByLabel('Lead acquired date', { exact: true }).fill(acquired.toISOString().slice(0, 10));
    await page.getByLabel('Product / requirement notes', { exact: true }).fill(notes);
    await page.getByLabel('General notes', { exact: true }).fill('Keep these general notes.');
    await page.getByRole('button', { name: 'Create sales record', exact: true }).click();
    await expect(page.getByRole('heading', { name: company, exact: true })).toBeVisible();
    recordUrls.push(page.url());
  }
  await page.goto('/records');
  await page.getByLabel('Search', { exact: true }).fill(company);
  await expect(page.locator('tbody .record-summary')).toHaveText(['Newest requirement', 'Middle requirement', 'Older requirement']);
  await expect(page.getByRole('columnheader', { name: 'Lead acquired' })).toHaveAttribute('aria-sort', 'descending');
  await expect(page.locator('.table-caption')).toContainText('newest first');

  await page.goto(recordUrls[0]);
  await expect(page.getByRole('button', { name: 'Edit details', exact: true })).toBeVisible();
  const id = recordUrls[0].split('/').pop();
  const original = (await (await page.request.get(`/api/entities/record/${id}`)).json()).revision;
  await page.getByLabel('Payment details', { exact: true }).fill('Unsaved payment draft');
  await page.getByRole('button', { name: 'Edit product / requirement notes', exact: true }).click();
  await expect(page.getByRole('dialog').getByRole('textbox')).toHaveCount(1);
  await page.getByLabel('Product / requirement notes', { exact: true }).fill('Updated older requirement');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const productNotes = page.locator('.note-block').filter({
    has: page.getByRole('heading', { name: 'Product / requirement notes', exact: true }),
  });
  await expect(productNotes.getByText('Updated older requirement', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Payment details', { exact: true })).toHaveValue('Unsaved payment draft');
  const edited = (await (await page.request.get(`/api/entities/record/${id}`)).json()).revision;
  expect(edited.data).toEqual({ ...original.data, productNotes: 'Updated older requirement' });
  await page.getByRole('button', { name: 'Edit details', exact: true }).click();
  await expect(page.getByLabel('General notes', { exact: true })).toHaveValue('Keep these general notes.');
  await expect(page.getByLabel('Product notes', { exact: true })).toHaveValue('Updated older requirement');
  await page.getByRole('button', { name: 'Close dialog', exact: true }).click();
  for (const stage of ['Follow-up', 'Order in hand']) {
    await page.getByRole('button', { name: stage, exact: true }).click();
    await page.getByRole('button', { name: 'Mark stage reached', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.stages .current strong')).toHaveText(stage);
  }
  const before = (await (await page.request.get(`/api/entities/record/${id}`)).json()).revision;
  const countsBefore = (await (await page.request.get('/api/dashboard')).json()).counts;
  page.once('dialog', dialog => dialog.dismiss());
  await page.getByRole('button', { name: 'Discard record', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByLabel('Payment details', { exact: true })).toHaveValue('Unsaved payment draft');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Discard record', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Discard record', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByLabel('Discard remark *', { exact: true }).fill('Customer withdrew the enquiry.');
  await page.getByRole('dialog').getByRole('button', { name: 'Discard record', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Discard details' })).toContainText('Customer withdrew the enquiry.');
  await expect(page.locator('.timeline-panel .badge')).toHaveText('Discarded');
  await expect(page.locator('.stages .current-label')).toHaveText('LAST STAGE');
  for (const name of ['Edit details', 'Edit product / requirement notes', 'Discard record', 'Received', 'Log follow-up', 'Dispatched']) {
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  }
  const discarded = (await (await page.request.get(`/api/entities/record/${id}`)).json()).revision;
  expect(discarded.data).toEqual({ ...before.data, discarded: true, discardNote: 'Customer withdrew the enquiry.', discardedOn: me.today });
  const countsAfter = (await (await page.request.get('/api/dashboard')).json()).counts;
  expect(countsAfter.orders).toBe(countsBefore.orders - 1);
  expect(countsAfter.pending).toBe(countsBefore.pending);
  expect(countsAfter.discarded).toBe(countsBefore.discarded + 1);
  expect(countsAfter.all).toBe(countsBefore.all);
  const history = (await (await page.request.get(`/api/entities/record/${id}/history`)).json()).items;
  expect(history[1]).toEqual(before);
  await page.reload();
  await expect(page.getByRole('region', { name: 'Discard details' })).toBeVisible();
  await expect(page.getByRole('heading', { name: company, exact: true })).toBeVisible();
  await expect(page.locator('.loading')).toHaveCount(0);
  await page.screenshot({ path: 'test-results/discarded-record.png', fullPage: true });
  await page.goto('/view/discarded');
  await page.getByLabel('Search', { exact: true }).fill(company);
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await expect(page.getByRole('columnheader', { name: 'Discard remark', exact: true })).toBeVisible();
  await expect(page.locator('tbody')).toContainText('Customer withdrew the enquiry.');
  await page.getByLabel('Lead acquired date', { exact: true }).selectOption('today');
  await expect(page.getByRole('heading', { name: 'Nothing in this view' })).toBeVisible();
  await page.getByLabel('Lead acquired date', { exact: true }).selectOption('all');
  await expect(page.locator('tbody tr')).toHaveCount(1);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  for (const view of ['orders', 'pending']) {
    await page.goto(`/view/${view}`);
    await page.getByLabel('Search', { exact: true }).fill(company);
    await expect(page.getByRole('heading', { name: 'Nothing in this view' })).toBeVisible();
  }
  await page.goto('/records');
  await page.getByLabel('Search', { exact: true }).fill(company);
  await expect(page.locator('tbody .record-summary')).toHaveText(['Newest requirement', 'Middle requirement', 'Updated older requirement']);
  await expect(page.locator('tbody .discarded')).toHaveCount(1);
});
