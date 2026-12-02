import { expect, test } from '@playwright/test';
import type { Revision } from '../src/types';

test('combined recovery restores engineers, service plans and report downloads', async ({ page, request }) => {
  const identity = await (await request.get('/api/me')).json();
  const headers = { 'X-SalesTrackr-Request': '1', 'X-SalesTrackr-Generation': identity.generation };
  const id = () => crypto.randomUUID().replaceAll('-', '');
  async function write(path: string, data: object, current?: Revision<unknown>) {
    const response = await request.post('/api' + path, { headers, data: {
      writeId: id(), entityId: current?.entityId || id(), baseRevision: current?.id || null, data,
    } });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()).revision as Revision<unknown>;
  }
  const company = `Service recovery ${Date.now()}`;
  const account = await write('/accounts', { name: company });
  const engineer = await write('/engineers', { name: company, phone: '555-0101', engineerType: 'electrical' });
  let record = await write('/service-records', { accountId: account.entityId, engineerIds: [engineer.entityId], issueType: 'breakdown', coverage: 'complimentary' });
  const base = `/service-records/${record.entityId}`;
  record = await write(`${base}/stage`, { status: 'in_progress' }, record);
  record = await write(`${base}/stage`, { status: 'completed', activities: 'Replaced worn filter', nextServiceOn: '2031-01-02' }, record);
  await page.goto(`/service/records/${record.entityId}`);
  await page.getByLabel('Upload service report', { exact: true }).setInputFiles({ name: 'recovery-report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') });
  await page.getByRole('button', { name: 'Upload report', exact: true }).click();
  await expect(page.getByRole('table', { name: 'Service reports', exact: true })).toContainText('recovery-report.pdf');
  const scheduled = await request.post('/api/next-service', { headers, data: {
    writeId: id(), entityId: id(), baseRevision: null,
    data: { accountId: account.entityId, dates: ['2031-02-03', '2031-02-04'], suggestion: 'Restorable manual schedule' },
  } });
  expect(scheduled.ok(), await scheduled.text()).toBe(true);
  const firstPlan = (await scheduled.json()).revision as Revision<unknown>;
  await write(`/next-service/${firstPlan.entityId}/status`, { status: 'completed' }, firstPlan);
  const plans = (await (await request.get(`/api/next-service?accountId=${account.entityId}`)).json()).items;
  const secondPlan = plans.find((plan: { nextServiceOn: string }) => plan.nextServiceOn === '2031-02-04');
  await write(`/next-service/${secondPlan.entityId}/status`, { status: 'cancelled', reason: 'Customer postponed' },
    { entityId: secondPlan.entityId, id: secondPlan.revisionId } as Revision<unknown>);
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Backup and recovery', exact: true }).click();
  await page.getByRole('button', { name: 'Create simulated backup', exact: true }).click();
  await expect(page.getByText('Local simulated backup created.', { exact: false })).toBeVisible();
  const backup = (await (await request.get('/api/settings/backup-recovery')).json()).backups[0];
  const extra = await write('/engineers', { name: 'After service backup', phone: '555-0102', engineerType: 'mechanical' });
  await page.getByLabel('Choose a simulated backup', { exact: true }).selectOption(backup.id);
  await page.getByRole('button', { name: 'Preview and validate backup', exact: true }).click();
  await expect(page.locator('.restore-preview')).toContainText('Service report links');
  await expect(page.locator('.restore-preview')).toContainText('Service plans');
  await page.getByLabel('Type RESTORE to confirm full rollback', { exact: true }).fill('RESTORE');
  const reloaded = page.waitForEvent('load');
  await page.getByRole('button', { name: 'Restore local demo workspace', exact: true }).click();
  await reloaded;
  expect((await request.get(`/api/entities/engineer/${extra.entityId}`)).status()).toBe(404);
  await page.goto(`/service/records/${record.entityId}`);
  await expect(page.getByRole('table', { name: 'Service reports', exact: true })).toContainText('recovery-report.pdf');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download recovery-report.pdf', exact: true }).click();
  expect((await download).suggestedFilename()).toContain('recovery-report');
  await page.goto('/service/next-service');
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await page.getByLabel('Customer', { exact: true }).selectOption(account.entityId);
  await page.getByLabel('Plan status', { exact: true }).selectOption('all');
  await expect(page.getByRole('table', { name: 'Next Service', exact: true })).toContainText(company);
  await expect(page.getByRole('table', { name: 'Next Service', exact: true })).toContainText('Restorable manual schedule');
  await page.getByRole('button', { name: 'Month calendar', exact: true }).click();
  await page.getByLabel('Month', { exact: true }).fill('2031-02');
  await expect(page.getByRole('button', { name: '3 Feb 2031: 1 service', exact: true })).toContainText(company);
  await expect(page.getByRole('button', { name: '3 Feb 2031: 1 service', exact: true })).toContainText('Completed');
  await expect(page.getByRole('button', { name: '4 Feb 2031: 1 service', exact: true })).toContainText(company);
  await expect(page.getByRole('button', { name: '4 Feb 2031: 1 service', exact: true })).toContainText('Cancelled');
});
