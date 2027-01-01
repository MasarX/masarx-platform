import { expect, test } from '@playwright/test';
import { gotoSurface } from './fixtures';

test('Metric health owner drilldown route renders its capability-gated shell', async ({ page }) => {
  await gotoSurface(page, '/insights/metric-health');

  await expect(page.getByTestId('metric-health-page')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'Metric health', exact: true })).toBeVisible();
});
