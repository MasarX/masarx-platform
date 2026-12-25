import { expect, type Page, type TestInfo } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { AR_STRINGS, EN_STRINGS } from '../../../apps/fieldops/src/i18n';
import { MOBILE_V2_KV_KEYS } from '../../../apps/fieldops/src/mobile-v2-display-prefs';
import { tabBarColor } from './tab-bar-color';

// Resizes the signed-in desktop session to each project's viewport and theme; no device or touch emulation.
export async function capturePersistedStopVariants(
  page: Page, info: TestInfo, directory: string, name: string, trackingNumber: string,
  statusLabel: 'deliveryCompleted' | 'deliveryFailed',
) {
  mkdirSync(directory, { recursive: true });
  for (const project of info.config.projects.filter(project => project.dependencies.includes('auth'))) {
    const { viewport, colorScheme } = project.use;
    if (!viewport || (colorScheme !== 'light' && colorScheme !== 'dark')) {
      throw new Error(`Missing capture viewport or theme for ${project.name}`);
    }
    await page.setViewportSize(viewport);
    for (const locale of ['en', 'ar'] as const) {
      await page.evaluate(({ keys, theme, language }) => {
        window.localStorage.setItem(keys.theme, theme);
        window.localStorage.setItem(keys.locale, language);
      }, { keys: MOBILE_V2_KV_KEYS, theme: colorScheme, language: locale === 'ar' ? 'ar-SA' : 'en-US' });
      await page.reload();
      const strings = locale === 'ar' ? AR_STRINGS : EN_STRINGS;
      await page.getByRole('tab', { name: locale === 'ar' ? 'المسار' : 'Route', exact: true }).click();
      await expect(page.getByRole('tablist')).toHaveCSS(
        'background-color', tabBarColor(colorScheme),
      );
      const stopName = strings.route.stopA11y
        .replace('{seq}', locale === 'ar' ? '\u2068١\u2069' : '1')
        .replace('{customer}', locale === 'ar' ? `\u2068${trackingNumber}\u2069` : trackingNumber);
      await page.getByRole('button', { name: stopName, exact: true }).click();
      await expect(page.getByRole('button', { name: strings.stop[statusLabel], exact: true })).toBeVisible();
      await page.screenshot({ path: join(directory, `viewport-${project.name}-${name}-${locale}.png`), animations: 'disabled' });
    }
  }
}
