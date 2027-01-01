import { test, expect } from '@playwright/test';
import { gotoSurfaceBySidebar, isLiveConsoleE2E } from './fixtures';

test('closed tenant stays pending after staff submit and reopen the drawer', async ({ page }) => {
  expect(isLiveConsoleE2E()).toBe(false);
  // Seed-only journey. Refuse any real lifecycle write even if the URL is misconfigured.
  await page.route('**/rest/v1/rpc/tenant_lifecycle_change_v1*', (route) => route.abort());
  const deletes: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'DELETE') deletes.push(request.url());
  });
  await gotoSurfaceBySidebar(page, /^Tenants$/i, '/platform/tenants');
  const tenant = page.getByText('Najd Couriers', { exact: true }).first();
  await tenant.click();
  const panel = page.getByTestId('tenant-panel');
  for (const [action, title] of [
    ['schedule_closure', 'Schedule closure'],
    ['close', 'Close now'],
    ['erase', 'Erase personal data'],
  ]) {
    await panel.getByRole('button', { name: title }).click();
    const form = page.getByTestId(`tenant-form-${action}`);
    const submit = form.getByRole('button', { name: title });
    await form.getByLabel('Reason').fill('Synthetic closure request');
    if (action !== 'schedule_closure') {
      await expect(submit).toBeDisabled();
      await form.getByLabel('Type Najd Couriers to confirm').fill('Najd Couriers');
    }
    await submit.click();
    await expect(form).toBeHidden();
  }
  await expect(panel.getByText('Erasure pending')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await tenant.click();
  await expect(panel.getByText('Erasure pending')).toBeVisible();
  await expect(panel.getByText('Closed', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Erase personal data' })).toHaveCount(0);
  expect(deletes).toEqual([]);
});
