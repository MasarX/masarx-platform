import { expect, test } from '@playwright/test';
import en from '../../src/lib/seed-raw/i18n/areas/en/insights-audit-reporting.ts';
import ar from '../../src/lib/seed-raw/i18n/areas/ar/insights-audit-reporting.ts';
import { clickFirstDataTableRow, gotoSurface } from './fixtures';

test('Intake mapping workspace opens with its mapping profiles and authoring action', async ({ page }) => {
  await gotoSurface(page, '/integrations/mapping');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: 'Intake mappings' })).toBeVisible();
  await expect(main.getByRole('table')).toBeVisible();
  await expect(main.getByRole('button', { name: 'New mapping' })).toBeEnabled();
});

test('Commands search and section controls change the visible catalog', async ({ page }) => {
  await gotoSurface(page, '/platform/commands');
  const search = page.getByTestId('commands-search');
  const workflow = page.getByTestId('command-card-workflow_templates.create');
  const shipment = page.getByTestId('command-card-shipments.create');
  await expect(workflow).toBeVisible();
  await expect(shipment).toBeVisible();

  await search.fill('workflow_templates.create');
  await expect(workflow).toBeVisible();
  await expect(shipment).toHaveCount(0);
  await search.clear();

  await page.getByTestId('commands-section-Shipments').click();
  await expect(shipment).toBeVisible();
  await expect(workflow).toHaveCount(0);
  await page.getByRole('main').getByRole('button', { name: 'All', exact: true }).click();
  await expect(workflow).toBeVisible();
});

test('Sidebar pin and keyboard command palette work without a page reload', async ({ page }) => {
  await gotoSurface(page, '/');
  const runtimeErrors: string[] = [];
  const navigations: string[] = [];
  page.on('pageerror', (error) => runtimeErrors.push(error.message));
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url());
  });

  const sidebar = page.locator('#primary-nav');
  await expect(sidebar).toHaveCount(1);
  await expect(sidebar).toBeVisible();
  const pin = sidebar.getByRole('button', { name: 'Pin sidebar open' });
  await pin.click();
  await expect(sidebar.getByRole('button', { name: 'Unpin sidebar' })).toBeVisible();
  await sidebar.getByRole('button', { name: 'Unpin sidebar' }).click();
  await expect(pin).toBeVisible();

  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette.getByRole('combobox')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();
  expect(navigations).toEqual([]);
  expect(runtimeErrors).toEqual([]);
});

for (const path of ['/resources/unknown-e2e-resource', '/resources/unknown-e2e-resource/deep/nested']) {
  test('Unknown Console route offers a way back: ' + path, async ({ page }) => {
    const runtimeErrors: string[] = [];
    page.on('pageerror', (error) => runtimeErrors.push(error.message));
    await page.goto(path);

    await expect(page.getByText('Page not found', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Back to dashboard' }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/');
    await expect(
      page.getByRole('main').getByRole('heading', {
        level: 1,
        name: 'Home',
        exact: true,
      }),
    ).toBeVisible();
    expect(runtimeErrors).toEqual([]);
  });
}

test('Shipment creation rejects an empty reference and leaves the form usable', async ({ page }) => {
  const runtimeErrors: string[] = [];
  page.on('pageerror', (error) => runtimeErrors.push(error.message));
  await gotoSurface(page, '/operate/shipments');
  const rows = page.locator('.dt__table tbody tr[tabindex="0"]');
  await expect(rows.first()).toBeVisible();
  const countBefore = await rows.count();
  await page.getByRole('button', { name: 'Create shipment', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: 'New shipment' });
  const reference = dialog.locator('input[placeholder*="EXAMPLEMARKET"]');
  const create = dialog.getByRole('button', { name: 'Create', exact: true });
  await expect(reference).toHaveValue('');
  await expect(create).toBeEnabled();
  await create.click();

  await expect(dialog.getByText('Client reference is required.', { exact: true })).toBeVisible();
  await expect(dialog).toBeVisible();
  await expect(create).toBeEnabled();
  await expect(rows).toHaveCount(countBefore);
  await expect(page).toHaveURL(/\/operate\/shipments$/);
  expect(runtimeErrors).toEqual([]);
});

for (const [path, title, detail] of [
  ['/insights/audit?range=all', 'Audit log', 'Audit entry'],
  ['/insights/domain-events', 'Domain events', 'Activity details'],
] as const) {
  test(title + ' opens the details of a visible ledger row', async ({ page }) => {
    await gotoSurface(page, path);
    await expect(page.getByRole('main').getByRole('heading', { level: 1, name: title })).toBeVisible();
    await clickFirstDataTableRow(page);
    await expect(page.getByRole('dialog', { name: detail })).toBeVisible();
  });
}

for (const [locale, copy] of [
  ['en', en.insightsAudit],
  ['ar', ar.insightsAudit],
] as const) {
  test(`Audit Explorer distinguishes a support read from a tenant revocation (${locale})`, async ({
    page,
  }) => {
    await page.addInitScript((value) => window.localStorage.setItem('console-v2.locale', value), locale);
    await gotoSurface(page, '/insights/audit');
    await expect(page.locator('html')).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
    const main = page.getByRole('main');
    const revoked = main.getByText(copy.event.tenant_support_sessions_ended, { exact: true });
    await revoked.click();
    const drawer = page.getByRole('dialog', { name: copy.entry.title });
    await expect(drawer.getByText('Lina Omar', { exact: true })).toBeVisible();
    await expect(drawer.getByText(copy.authorization.direct, { exact: true })).toBeVisible();
    await expect(drawer.getByText('ses_support_1', { exact: true })).toBeVisible();
    await expect(drawer.getByText(copy.entry.onBehalfOf, { exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    await main.getByRole('button', { name: copy.filters.button, exact: true }).click();
    await main.getByRole('combobox', { name: copy.filters.authorization }).selectOption('support_session');
    await main.getByRole('combobox', { name: copy.filters.represented }).selectOption('usr_admin_rashed');
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get('authorization') === 'support_session' &&
        url.searchParams.get('represented') === 'usr_admin_rashed',
    );
    await expect(
      main.getByRole('row').filter({ hasText: copy.event.tenant_support_sessions_ended }),
    ).toHaveCount(0);
    await main.getByRole('row').filter({ hasText: copy.event.organization_lifecycle_read }).click();
    for (const label of [
      'Maha Al-Qahtani',
      'Rashed Al-Otaibi',
      copy.authorization.support_session,
      copy.activity.readOnly,
    ]) {
      await expect(drawer.getByText(label, { exact: true })).toBeVisible();
    }
  });
}
