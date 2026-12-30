import { expect, test } from '@playwright/test';
import { gotoSurface } from './fixtures';

for (const [locale, heading] of [
  ['en', 'Component health'],
  ['ar', 'صحة المكونات'],
] as const) {
  test(`Component health operator surface renders in ${locale}`, async ({ page }) => {
    await page.addInitScript((value) => window.localStorage.setItem('console-v2.locale', value), locale);
    await gotoSurface(page, '/platform/component-health');
    await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
    await expect(
      page.getByTestId('component-health-page').getByRole('heading', { name: heading }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeVisible();
  });
}
