import { expect, test } from '@playwright/test';

test('Web Vitals observability view exposes redacted p75 dimensions', async ({ page }) => {
  await page.goto('/insights/web-vitals');
  await expect(page.getByTestId('web-vitals-module')).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Surface' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Route' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'Release' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: 'CLS p75' })).toBeVisible();
  await expect(page.getByText(/Routes are normalized before collection/)).toBeVisible();
});
