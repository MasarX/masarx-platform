import { expect, test } from '@playwright/test';
import { MIN_WCAG_TARGET_PX } from '../../../../tests/shared/a11y-rtl-contract';
import {
  expectDocumentLocaleAndDirection,
  expectKeyboardFocusVisible,
  expectMinInteractiveTargets,
  expectNoHorizontalOverflow,
  expectRtlHorizontalMirror,
  expectWcag22AA,
} from '../../../../tests/shared/a11y-rtl-playwright';
import { openScreen, type Variant } from './core-screens';

// UI-14 (#3006): Console V2 cross-surface WCAG 2.2 AA and RTL E2E regression coverage.
// Complements core-screens.a11y.spec.ts by verifying dark Arabic RTL, phone Arabic RTL,
// shell RTL mirroring, keyboard focus visibility in RTL, and SaaS onboarding/settings routes.

const RTL_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ['Dashboard', '/'],
  ['Shipments', '/operate/shipments'],
  ['Onboarding Readiness', '/platform/onboarding-readiness'],
  ['Organization Settings', '/platform/organization-settings'],
  ['Account', '/platform/account'],
];

const RTL_VARIANTS: ReadonlyArray<Variant> = [
  { id: 'dark-ar-1440', theme: 'dark', locale: 'ar', width: 1440, height: 900 },
  { id: 'light-ar-390', theme: 'light', locale: 'ar', width: 390, height: 844 },
  { id: 'dark-ar-390', theme: 'dark', locale: 'ar', width: 390, height: 844 },
];

const MIRROR_VARIANTS: ReadonlyArray<Variant> = [
  { id: 'light-en-1440', theme: 'light', locale: 'en', width: 1440, height: 900 },
  { id: 'light-ar-1440', theme: 'light', locale: 'ar', width: 1440, height: 900 },
  { id: 'dark-ar-1440', theme: 'dark', locale: 'ar', width: 1440, height: 900 },
];

test.describe.configure({ mode: 'parallel' });

test('Console V2 mirrors primary navigation and preserves keyboard focus across EN LTR and AR RTL', async ({
  page,
}) => {
  for (const variant of MIRROR_VARIANTS) {
    await openScreen(page, variant, '/');
    await expectDocumentLocaleAndDirection(page, { locale: variant.locale }, `console-v2/${variant.id}`);
    await expectRtlHorizontalMirror(page, {
      locale: variant.locale,
      startSelector: 'nav#primary-nav.sidenav',
      endSelector: 'main#main',
      context: `console-v2/${variant.id} sidenav-vs-main`,
    });
    await expectNoHorizontalOverflow(page, `console-v2/${variant.id}`);
    await expectMinInteractiveTargets(
      page,
      '.topbar button, .page-header__actions button',
      MIN_WCAG_TARGET_PX,
      `console-v2/${variant.id} header targets`,
    );
    await expectKeyboardFocusVisible(page, `console-v2/${variant.id}`, { maxStops: 6, minStops: 2 });
  }
});

for (const [name, route] of RTL_ROUTES) {
  test(`Console V2 Arabic RTL WCAG 2.2 AA & overflow matrix: ${name} (${route})`, async ({ page }) => {
    for (const variant of RTL_VARIANTS) {
      await openScreen(page, variant, route);
      await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toBeVisible();
      await expectDocumentLocaleAndDirection(
        page,
        { locale: variant.locale, dir: 'rtl' },
        `console-v2/${name}/${variant.id}`,
      );
      await expectNoHorizontalOverflow(page, `console-v2/${name}/${variant.id}`);
      await expectMinInteractiveTargets(
        page,
        '.topbar button, main .page-header__actions button, main .page-header__actions a[href]',
        MIN_WCAG_TARGET_PX,
        `console-v2/${name}/${variant.id} targets`,
      );
      await expectWcag22AA(page, `console-v2-${name}-${variant.id}`, {
        disableRules: ['region'],
      });
    }
  });
}
