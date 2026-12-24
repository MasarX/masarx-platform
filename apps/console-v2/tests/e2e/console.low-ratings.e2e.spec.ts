// console.low-ratings.e2e.spec.ts - Shipments rating chips, the "Low ratings" view and the
// low-rating support case shortcut, in English and Arabic (#2582). Seed ratings: SHP-9381205
// has 5 stars, SHP-9381221 has 2 and SHP-9381229 has 1 (the newest).
import { test, expect, type Locator, type Page } from '@playwright/test';
import enShipments from '../../src/lib/seed-raw/i18n/areas/en/shipments.ts';
import arShipments from '../../src/lib/seed-raw/i18n/areas/ar/shipments.ts';
import enShell from '../../src/lib/seed-raw/i18n/areas/en/shell.ts';
import arShell from '../../src/lib/seed-raw/i18n/areas/ar/shell.ts';
import enCases from '../../src/lib/seed-raw/i18n/areas/en/support-cases.ts';
import arCases from '../../src/lib/seed-raw/i18n/areas/ar/support-cases.ts';
import { gotoSurface } from './fixtures';

const HIGH = 'SHP-9381205';
const LOW_TWO = 'SHP-9381221';
const LOW_ONE = 'SHP-9381229';

const LOCALES = [
  ['en', enShipments.shipments.ratings, enShell.shell.table, enCases.supportCases.newCaseForm],
  ['ar', arShipments.shipments.ratings, arShell.shell.table, arCases.supportCases.newCaseForm],
] as const;

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const rows = (page: Page) => page.getByRole('main').locator('.dt__table tbody tr');
const rowWith = (page: Page, tracking: string): Locator => rows(page).filter({ hasText: tracking }).first();

for (const [locale, ratings, table, caseForm] of LOCALES) {
  test(`Low ratings - chips, URL-synced view and support case shortcut (${locale})`, async ({ page }) => {
    await page.addInitScript((value) => window.localStorage.setItem('console-v2.locale', value), locale);
    await gotoSurface(page, '/operate/shipments');
    await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');

    // Rating chip: stars plus n/5 text, never colour alone.
    const highChip = rowWith(page, HIGH).locator('.rating-chip');
    await expect(highChip).toHaveAttribute('data-rating', '5');
    await expect(highChip.locator('[aria-hidden="true"]')).toContainText('★★★★★');
    await expect(highChip.locator('bdi')).toBeVisible();
    await expect(rowWith(page, LOW_TWO).locator('.rating-chip')).toHaveAttribute('data-rating', '2');

    // "Low ratings" view: URL-synced, newest low rating first, with a text status.
    const toggle = page.getByTestId('shipments-low-ratings-filter');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await toggle.click();
    await expect(page).toHaveURL(/[?&]view=low_ratings\b/);
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('shipments-low-ratings-status')).toHaveText(ratings.lowActive);
    await expect(rows(page)).toHaveCount(2);
    await expect(rows(page).nth(0)).toContainText(LOW_ONE);
    await expect(rows(page).nth(1)).toContainText(LOW_TWO);

    // The shortcut opens the existing New case form, pre-linked to the shipment.
    await rowWith(page, LOW_TWO).getByRole('button', { name: table.rowActions }).click();
    await page.getByRole('option', { name: new RegExp(escape(ratings.openCase)) }).click();
    await expect(page).toHaveURL(/\/support\/cases\?new_case_shipment=/);
    await expect(page.getByTestId('support-new-subject')).toHaveValue(
      caseForm.lowRatingSubject.replace('{rating}', '2').replace('{max}', '5').replace('{tracking}', LOW_TWO),
    );
    const linked = page.getByTestId('support-new-linked-shipment');
    await expect(linked).toContainText(caseForm.linkedShipment);
    await expect(linked.locator('bdi')).toHaveText(LOW_TWO);
    await page.getByRole('button', { name: caseForm.cancel }).click();
    await expect(page.getByTestId('support-new-subject')).toBeHidden();

    // Back restores the view from the URL; clearing it lists every shipment again.
    await page.goBack();
    await expect(page.getByTestId('shipments-low-ratings-filter')).toHaveAttribute('aria-pressed', 'true');
    await expect(rows(page)).toHaveCount(2);
    await page.getByRole('button', { name: ratings.clearFilter }).click();
    await expect(page).not.toHaveURL(/view=low_ratings/);
    await expect(rowWith(page, HIGH)).toBeVisible();
    await expect(rows(page)).not.toHaveCount(2);
  });
}

test('Low ratings - the view toggle is a 44px tap target on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoSurface(page, '/operate/shipments?view=low_ratings');
  const toggle = page.getByTestId('shipments-low-ratings-filter');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  for (const control of [
    toggle,
    page.getByRole('button', { name: enShipments.shipments.ratings.clearFilter }),
  ]) {
    const box = await control.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
});
