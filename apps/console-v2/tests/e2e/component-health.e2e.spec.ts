import { expect, test } from '@playwright/test';
import { gotoSurface } from './fixtures';

for (const [locale, heading, refresh] of [
  ['en', 'Component health', 'Refresh'],
  ['ar', 'صحة المكونات', 'تحديث'],
] as const) {
  test(`Component health operator surface renders in ${locale}`, async ({ page }) => {
    await page.addInitScript((value) => window.localStorage.setItem('console-v2.locale', value), locale);
    await gotoSurface(page, '/platform/component-health');
    await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
    const surface = page.getByTestId('component-health-page');
    await expect(surface.getByRole('heading', { name: heading, exact: true })).toBeVisible();
    await expect(surface.getByRole('button', { name: refresh, exact: true })).toBeVisible();
  });
}
