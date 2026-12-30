import type { Page } from '@playwright/test';

export async function chooseOption(page: Page, label: string, id: string) {
  await page.getByRole('combobox', { name: label, exact: true }).click();
  await page.getByRole('listbox').locator(`[role="option"][value="${id}"]`).click();
}
