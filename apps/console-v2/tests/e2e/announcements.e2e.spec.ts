import { test, expect } from '@playwright/test';
import { gotoSurface } from './fixtures';
test('SYS-05 · announcements management screen renders scoped editor', async ({ page }) => {
  await gotoSurface(page, '/platform/announcements');
  await expect(page.getByTestId('announcement-editor')).toBeVisible();
  await expect(page.getByLabel(/English title/i)).toBeVisible();
  await expect(page.getByLabel(/Arabic title/i)).toBeVisible();
  await expect(page.getByTestId('console-announcement-banners')).toHaveCount(0);
});

test('SYS-05 · Arabic tenant sees the RTL editor without unrelated banners', async ({ page }) => {
  await page.addInitScript(() => window.localStorage.setItem('console-v2.locale', 'ar'));
  await gotoSurface(page, '/platform/announcements');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.getByLabel('العنوان بالعربية')).toBeVisible();
  await expect(page.getByText('لا توجد إعلانات نشطة')).toBeVisible();
  await expect(page.getByTestId('console-announcement-banners')).toHaveCount(0);
});

test('SYS-05 · announcement editor submits UTC, IANA, audience, and auto-clear fields', async ({ page }) => {
  await gotoSurface(page, '/platform/announcements');
  await page.getByLabel('English title').fill('Planned notice');
  await page.getByLabel('Arabic title').fill('إشعار مخطط');
  await page.getByLabel('English content').fill('Body');
  await page.getByLabel('Arabic content').fill('المحتوى');
  await page.getByLabel('Starts in UTC').fill('2026-12-30T03:00');
  await page.getByLabel('Display time zone').fill('Asia/Riyadh');
  await page.getByText('Audience options').click();
  await page.getByLabel('Target roles, comma separated').fill('ops_admin, account_manager');
  await page.getByLabel('FieldOps').uncheck();
  await expect(page.getByLabel('Auto-clear after end')).toBeChecked();
  await page.getByTestId('announcement-publish').click();
  await expect(page.getByTestId('announcement-publish')).toHaveText('Saved');
});
