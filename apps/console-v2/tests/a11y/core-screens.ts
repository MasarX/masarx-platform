import { expect, type Page } from '@playwright/test';
import { decision_log } from '../../src/lib/seed-raw/decisions.js';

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
  ['Web Vitals', '/insights/web-vitals'],
];

export const VARIANTS = [
  { id: 'light-en-1440', theme: 'light', locale: 'en', width: 1440, height: 900 },
  { id: 'dark-en-1440', theme: 'dark', locale: 'en', width: 1440, height: 900 },
  { id: 'light-ar-1440', theme: 'light', locale: 'ar', width: 1440, height: 900 },
  { id: 'light-en-390', theme: 'light', locale: 'en', width: 390, height: 844 },
] as const;

// The decision the status bar shows last: streamEvidence replays the newest seed entries oldest first.
const [newestDecision] = decision_log;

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
  await expect(page.locator('html')).toHaveAttribute('dir', variant.locale === 'ar' ? 'rtl' : 'ltr');
  await expect(page.locator('main .main__inner > *').first()).toBeVisible();
  // Screens show a loading StateView before their data arrives; measure the loaded screen, not the placeholder.
  await expect(page.locator('main .state--loading')).toHaveCount(0, { timeout: 15_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // Content keeps arriving after that, so wait for both end states: the status bar's seed evidence replay
  // shows its newest decision, and main is no longer busy with a first load (each page load starts with an
  // empty cache, so secondary queries such as the map labels are first loads and render when theirs finish).
  await expect(page.locator('.status-evidence time')).toHaveAttribute('datetime', newestDecision.timestamp);
  await expect(page.locator('main#main')).toHaveAttribute('aria-busy', 'false');
}
