import type { Page } from '@playwright/test';

export async function selectCountryFilter(page: Page, value: string) {
  await page.getByRole('combobox', { name: 'Country', exact: true }).click();
  await page.getByRole('listbox', { name: 'Country options', exact: true })
    .locator(`button[value=${JSON.stringify(value)}]`).click();
}
