import { expect, test, type Page } from '@playwright/test';
import { en } from '../../src/lib/seed-raw/i18n/en.ts';
import { ar } from '../../src/lib/seed-raw/i18n/ar.ts';
import enTenants from '../../src/lib/seed-raw/i18n/areas/en/platform-tenants.ts';
import arTenants from '../../src/lib/seed-raw/i18n/areas/ar/platform-tenants.ts';
import enFlags from '../../src/lib/seed-raw/i18n/areas/en/platform-feature-flags.ts';
import arFlags from '../../src/lib/seed-raw/i18n/areas/ar/platform-feature-flags.ts';
import enBilling from '../../src/lib/seed-raw/i18n/areas/en/saas-billing.ts';
import arBilling from '../../src/lib/seed-raw/i18n/areas/ar/saas-billing.ts';
import enReleases from '../../src/lib/seed-raw/i18n/areas/en/platform-releases.ts';
import arReleases from '../../src/lib/seed-raw/i18n/areas/ar/platform-releases.ts';

// The seed build loads a single catalog module before the identity provider mounts.
// Keep the actual role grants, including organizations.read on a tenant administrator.
async function asTenantAdmin(page: Page) {
  await page.route(/\/(?:assets\/seed-[\w-]+|src\/lib\/seed-raw\/seed)\.js$/, (route) => {
    const source = JSON.stringify(route.request().url() + '?original');
    return route.fulfill({
      contentType: 'text/javascript',
      body: `
        export * from ${source};
        import { current_user as user, dev_roles } from ${source};
        const role = dev_roles.find(({ id }) => id === 'ops_admin');
        if (role.access_scope_type !== 'tenant' || !role.capabilities.includes('organizations.read')) {
          throw new Error('Expected a tenant admin with organizations.read');
        }
        export const current_user = { ...user, role: role.id, access_scope_type: role.access_scope_type };
        export const current_capabilities = role.capabilities;
      `,
    });
  });
}

for (const [locale, dir, copy, flags, billing, releases, all] of [
  [
    'en',
    'ltr',
    enTenants.platformTenants,
    enFlags.platformFeatureFlags,
    enBilling.saasBilling,
    enReleases.platformReleases,
    en.common.all,
  ],
  [
    'ar',
    'rtl',
    arTenants.platformTenants,
    arFlags.platformFeatureFlags,
    arBilling.saasBilling,
    arReleases.platformReleases,
    ar.common.all,
  ],
] as const) {
  test.describe(`Legacy platform bookmarks (${locale})`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((lang) => localStorage.setItem('console-v2.locale', lang), locale);
    });

    for (const [path, title, tab] of [
      ['tenants', copy.title, copy.tabs.tenants],
      ['feature-flags', flags.featureFlagsModule.titleAccent, all],
      ['plans', billing.admin.title, billing.admin.tabs.subscriptions],
      ['subscription', billing.title, billing.tabs.overview],
      ['releases', releases.title, releases.whatsNew],
    ] as const) {
      test(`opens ${path} for platform staff`, async ({ page }) => {
        await page.goto(`/console/platform/${path}?q=active`);
        await expect(page).toHaveURL(`/platform/${path}?q=active`);
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        const main = page.getByRole('main');
        await expect(main.getByRole('heading', { level: 1, name: title })).toBeVisible();
        await expect(main.getByRole('tab', { name: tab, selected: true })).toBeVisible();
      });
    }

    test('opens the support session table and keeps the original query', async ({ page }) => {
      await page.goto('/console/platform/support-access?q=active');
      await expect(page).toHaveURL('/platform/tenants?q=active&tab=support');
      await expect(page.locator('html')).toHaveAttribute('dir', dir);
      await expect(page.getByRole('tab', { name: copy.tabs.support, selected: true })).toBeVisible();
      const panel = page.getByRole('tabpanel', { name: copy.tabs.support });
      await expect(panel.getByRole('columnheader', { name: copy.columns.staff })).toBeVisible();
    });

    test('denies tenant admins access to platform support sessions', async ({ page }) => {
      await asTenantAdmin(page);
      await page.goto('/console/platform/support-access');
      await expect(page).toHaveURL('/platform/tenants?tab=support');
      await expect(page.locator('html')).toHaveAttribute('dir', dir);
      const main = page.getByRole('main');
      await expect(main.getByText(copy.platformOnly)).toBeVisible();
      await expect(main.getByRole('tab')).toHaveCount(0);
      await expect(main.getByRole('table')).toHaveCount(0);
    });
  });
}
