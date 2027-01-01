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

  test(`Resolve an incident and complete its postmortem (${locale})`, async ({ page }) => {
    const ops = catalog.platformAlerts.alertOperations;
    const labels = ops.workflow;
    await page.addInitScript((value) => localStorage.setItem('console-v2.locale', value), locale);
    await gotoSurface(page, '/platform/alerts');
    await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
    const open = async () => {
      await page
        .getByTestId('alerts-global-ops-alerts')
        .getByText(/API ingress error rate exceeded/)
        .click();
      await page.getByRole('button', { name: labels.open, exact: true }).click();
    };
    await open();
    const details = page.getByRole('region', { name: /API ingress error rate exceeded/ });
    const click = (name: string) => details.getByRole('button', { name, exact: true }).click();
    const history = details.getByRole('list');
    await expect(details.getByText('ops_alr_2026_apr_26_001', { exact: true })).toBeVisible();
    await details.getByLabel(labels.choose).selectOption('ops_alr_2026_apr_26_002');
    await click(labels.link);
    await expect(details.getByText('ops_alr_2026_apr_26_002', { exact: true })).toBeVisible();
    for (const [action, note] of [
      [labels.note, 'Team notified'],
      [labels.investigating, 'Tracing requests'],
      [labels.mitigated, 'Rollback applied'],
      [labels.resolved, 'Service restored'],
    ]) {
      await details.getByLabel(action === labels.resolved ? labels.resolution : labels.update).fill(note);
      await click(action);
      await expect(history.getByText(note, { exact: true })).toBeVisible();
    }
    await details.getByLabel(labels.summary).fill('Ingress recovered');
    await details.getByLabel(labels.cause).fill('Bad route');
    await details.getByLabel(labels.action).fill('Validate routes');
    await click(labels.draft);
    await expect(details.locator('dd').filter({ hasText: 'Bad route' })).toBeVisible();
    await click(labels.published);
    await expect(history.getByText(ops.values.published, { exact: true })).toBeVisible();
    await page.getByRole('tab', { name: new RegExp(catalog.platformAlerts.live.tabOpen) }).click();
    await open();
    await expect(details.getByText('Validate routes', { exact: true })).toBeVisible();
    await expect(history.getByRole('listitem')).toHaveCount(8);
    await expect(details.getByRole('button', { name: labels.draft })).toHaveCount(0);
  });
}
