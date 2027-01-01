import { test, expect } from '@playwright/test';
import { gotoSurface } from './fixtures';

test('upgrade notices dashboard is progressive and clears cleanly when no records are affected', async ({
  page,
}) => {
  await gotoSurface(page, '/');
  const panel = page.getByRole('region', { name: 'Upgrade notices' });
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('heading', { name: 'Everything is up to date' })).toBeVisible();
  await expect(panel.getByText('Fixed records clear automatically.')).toBeVisible();
});

test('upgrade notices dashboard remains readable in Arabic RTL', async ({ page }) => {
  await gotoSurface(page, '/');
  await page.evaluate(() => localStorage.setItem('console-v2.locale', 'ar'));
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.getByRole('heading', { name: 'إشعارات الترقية' })).toBeVisible();
});
