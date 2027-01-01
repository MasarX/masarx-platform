import { test, expect } from '@playwright/test';
import { gotoSurface } from './fixtures';

for (const [locale, dir, plan, policy, empty] of [
  ['en', 'ltr', 'Launch', 'Trial · Limits monitored', 'No plan'],
  ['ar', 'rtl', 'الانطلاق', 'تجريبية · الحدود قيد المراقبة', 'بلا باقة'],
] as const) {
  test(`Tenant directory plan and limits in the list and drawer (${locale})`, async ({ page }) => {
    await page.addInitScript((value) => localStorage.setItem('console-v2.locale', value), locale);
    await gotoSurface(page, '/platform/tenants');
    await expect(page.locator('html')).toHaveAttribute('dir', dir);
    const table = page.getByTestId('tenants-page').locator('.dt__table');
    const subscribed = table.getByRole('row').filter({ hasText: 'Swift Express KSA' });
    await expect(subscribed.locator('bdi').filter({ hasText: plan })).toBeVisible();
    await expect(subscribed.getByText(policy, { exact: true })).toBeVisible();
    await expect(table.getByRole('row').filter({ hasText: 'Rashed Logistics' })).toContainText(empty);
    await subscribed.getByText('Swift Express KSA').click();
    const panel = page.getByTestId('tenant-panel');
    await expect(panel.getByText(plan, { exact: true })).toBeVisible();
    await expect(panel.getByText(policy, { exact: true })).toBeVisible();
  });
}
