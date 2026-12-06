import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { gotoSurface } from './fixtures';

const coveredRoutes = [
  ['/platform/commands', /^Commands\b/, 'commands-search'],
  ['/workflows/review-queue', /^Review queue$/, 'wf-rq-search'],
  ['/integrations/credentials', /^Provider credentials$/, 'delivery-api-account-status'],
] as const;

for (const [path, title, readyTestId] of coveredRoutes) {
  test(`Console accessibility baseline for ${path}`, async ({ page }) => {
    await gotoSurface(page, path);
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { level: 1, name: title })).toBeVisible();
    await expect(main.getByTestId(readyTestId)).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));

    const { violations } = await new AxeBuilder({ page }).analyze();
    expect(violations).toEqual([]);
  });
}

test('Domain events accessibility baseline waits for the event stream', async ({ page }) => {
  await gotoSurface(page, '/insights/domain-events');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: 'Domain events' })).toBeVisible();
  await expect(main.getByRole('table')).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));

  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations).toEqual([]);
});

test('Settings change request dialog meets the accessibility baseline', async ({ page }) => {
  await gotoSurface(page, '/platform/config');
  await page.getByRole('main').getByRole('button', { name: 'Request change', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Request settings change' })).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));

  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations).toEqual([]);
});

test('Dashboard meets the accessibility baseline with its widgets rendered', async ({ page }) => {
  await gotoSurface(page, '/');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: 'Operations command center' })).toBeVisible();
  await expect(main.locator('.dash-grid .dash-widget').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));

  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations).toEqual([]);
});
