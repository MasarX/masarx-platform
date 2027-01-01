import { test, expect } from '@playwright/test';
import { gotoSurface } from './fixtures';
test('cross-tenant export workflow shows scoped request controls and audit list', async ({ page }) => {
  await gotoSurface(page, '/platform/exports');
  const surface = page.getByTestId('cross-tenant-exports-page');
  await expect(surface).toBeVisible();
  await expect(surface.getByRole('heading', { name: 'Cross-tenant exports' })).toBeVisible();
  await expect(surface.getByTestId('cross-tenant-export-form')).toContainText('Ticket or case reference');
  await expect(surface.getByRole('group').first()).toContainText('Tenants');
  await expect(surface.getByText('No export jobs yet')).toBeVisible();
});
