import { expect, test } from '@playwright/test';
import en from '../../src/lib/seed-raw/i18n/areas/en/platform-alerts.ts';
import ar from '../../src/lib/seed-raw/i18n/areas/ar/platform-alerts.ts';
import { gotoSurface } from './fixtures';

for (const [locale, catalog] of [
  ['en', en],
  ['ar', ar],
] as const) {
  test(`Alert operations, delivery failures and incident details (${locale})`, async ({ page }) => {
    const labels = catalog.platformAlerts.alertOperations;
    await page.addInitScript((value) => localStorage.setItem('console-v2.locale', value), locale);
    await gotoSurface(page, '/platform/alerts');
    await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
    await page.getByRole('tab', { name: labels.tab, exact: true }).click();
    const operations = page.getByTestId('alert-operations');
    await expect(operations.getByText('Planned route solver upgrade')).toBeVisible();
    await expect(operations.getByText('Webhook provider maintenance')).toBeVisible();
    await expect(operations.getByText('provider_timeout')).toBeVisible();
    await expect(operations.getByRole('heading', { name: labels.escalation })).toBeVisible();
    await expect(operations.getByText(labels.values.investigating)).toBeVisible();
    await operations.getByText('INC-2026-0426-01').click();
    await expect(operations.getByText('On-call acknowledged the alert')).toBeVisible();
    await expect(operations.getByText('opa_002')).toBeVisible();
    await expect(
      operations.getByText('Capture the API ingress failure timeline and follow-up actions.'),
    ).toBeVisible();
    await expect(operations.getByText(labels.values.draft).first()).toBeVisible();
  });
}
