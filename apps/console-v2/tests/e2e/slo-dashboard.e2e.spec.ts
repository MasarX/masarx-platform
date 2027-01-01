import { test, expect } from '@playwright/test';
import { gotoSurfaceBySidebar } from './fixtures';

test.describe('System Owner SLO dashboard', () => {
  test('shows an outage and a recovery state from probe history', async ({ page }) => {
    await gotoSurfaceBySidebar(page, /SLO error budget/i, '/platform/slo');
    await expect(page.getByTestId('slo-dashboard')).toBeVisible();
    await expect(page.getByTestId('slo-state-supabase-auth')).toHaveText(/Outage/i);
    await expect(page.getByTestId('slo-state-edge-api-gateway')).toHaveText(/Recovering/i);
  });

  test('opens a service drilldown with recent probe history', async ({ page }) => {
    await gotoSurfaceBySidebar(page, /SLO error budget/i, '/platform/slo');
    await page.getByRole('button', { name: /Open details for api-ingress/i }).click();
    await expect(page.getByTestId('slo-service-detail')).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'Failure code' })).toBeVisible();
  });
});
