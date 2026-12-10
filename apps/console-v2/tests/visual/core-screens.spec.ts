import { expect, test } from '@playwright/test';
import { decision_log } from '../../src/lib/seed-raw/decisions.js';
import { CORE_SCREENS, openScreen } from '../a11y/core-screens';

const viewports = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];

for (const locale of ['en', 'ar'] as const) {
  for (const theme of ['light', 'dark'] as const) {
    for (const viewport of viewports) {
      const id = `${theme}-${locale}-${viewport.width}`;
      test.describe(id, () => {
        test.use({ locale, colorScheme: theme, viewport });

        for (const [name, route] of CORE_SCREENS) {
          test(name, async ({ page }) => {
            // Keep relative timestamps stable while the seed evidence timers still run.
            await page.clock.setFixedTime(new Date(decision_log[0].timestamp));
            await openScreen(page, { id, locale, theme, ...viewport }, route);

            const screen = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
            await expect(page).toHaveScreenshot(`${id}--${screen}.png`);
          });
        }
      });
    }
  }
}
