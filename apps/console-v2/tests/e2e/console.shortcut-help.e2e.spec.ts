// console.shortcut-help.e2e.spec.ts - shortcut help opens from Shift+? and the status bar (#1734).
import { test, expect } from '@playwright/test';
import en from '../../src/lib/seed-raw/i18n/areas/en/shell.ts';
import ar from '../../src/lib/seed-raw/i18n/areas/ar/shell.ts';
import { gotoSurface } from './fixtures';

for (const [locale, copy] of [['en', en.shell], ['ar', ar.shell]] as const) {
  test(`Shortcut help opens from the keyboard and the status bar (${locale})`, async ({ page }) => {
    await page.addInitScript((value) => window.localStorage.setItem('console-v2.locale', value), locale);
    await gotoSurface(page, '/');
    await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');

    const help = page.getByRole('dialog', { name: copy.userMenu.shortcuts });
    await page.locator('body').press('Shift+?');
    await expect(help).toBeVisible();
    await expect(help.getByText(copy.shortcuts.help)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(help).toBeHidden();

    const button = page.getByTitle(copy.status.shortcutsTitle);
    await button.click();
    await expect(help).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(help).toBeHidden();
    await expect(button).toBeFocused();
  });
}
