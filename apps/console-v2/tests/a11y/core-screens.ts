import { expect, type Page } from '@playwright/test';

// The Console V2 core screens and browser variants for the #301 checks: the axe pass
// (core-screens.a11y.spec.ts) and the runtime conformance checks (core-screens.conformance.a11y.spec.ts).
export const CORE_SCREENS: Array<[string, string]> = [
  ['Dashboard', '/'],
  ['Shipments', '/operate/shipments'],
  ['Dispatch', '/operate/dispatch'],
  ['Exceptions', '/operate/exceptions'],
  ['Pickups', '/operate/pickups'],
  ['Tracking Map', '/operate/tracking-map'],
  ['COD', '/finance/cod'],
];

export const VARIANTS = [
  { id: 'light-en-1440', theme: 'light', locale: 'en', width: 1440, height: 900 },
  { id: 'dark-en-1440', theme: 'dark', locale: 'en', width: 1440, height: 900 },
  { id: 'light-ar-1440', theme: 'light', locale: 'ar', width: 1440, height: 900 },
  { id: 'light-en-390', theme: 'light', locale: 'en', width: 390, height: 844 },
] as const;

export type Variant = { id: string; theme: string; locale: string; width: number; height: number };

// Opens a screen in a variant and waits until the shell has mounted it, its data has loaded and it settles.
export async function openScreen(page: Page, variant: Variant, route: string) {
  await page.setViewportSize({ width: variant.width, height: variant.height });
  await page.addInitScript(
    ([theme, locale]) => {
      // Fresh storage per variant: the app copies the legacy theme key into its shared key only once.
      localStorage.clear();
      localStorage.setItem('console-v2.theme', theme);
      localStorage.setItem('console-v2.locale', locale);
    },
    [variant.theme, variant.locale]
  );
  await page.goto(route, { waitUntil: 'load', timeout: 45_000 });
  await page.waitForSelector('main, [role="main"]', { state: 'attached', timeout: 15_000 });
  await expect(page.locator('html')).toHaveAttribute('data-theme', variant.theme);
  await expect(page.locator('html')).toHaveAttribute('lang', variant.locale);
  await expect(page.locator('main .main__inner > *').first()).toBeVisible();
  // Screens show a loading StateView before their data arrives; measure the loaded screen, not the placeholder.
  await expect(page.locator('main .state--loading')).toHaveCount(0, { timeout: 15_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // Content keeps arriving after that: the status bar replays the seed evidence entries 80 ms apart,
  // starting 200 ms after it mounts, and secondary queries (map labels) render later. Measure only once
  // no node or text has changed for 250 ms, longer than either gap; a page still changing after 5 s fails.
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const observer = new MutationObserver(() => {
          clearTimeout(quiet);
          quiet = setTimeout(settle, 250);
        });
        const settle = () => {
          observer.disconnect();
          clearTimeout(deadline);
          resolve();
        };
        let quiet = setTimeout(settle, 250);
        const deadline = setTimeout(() => {
          observer.disconnect();
          clearTimeout(quiet);
          reject(new Error('the screen was still changing after 5 s'));
        }, 5_000);
        observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      })
  );
}
