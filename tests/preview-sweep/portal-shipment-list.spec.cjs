'use strict';

const { test, expect } = require('@playwright/test');
const { randomUUID } = require('node:crypto');
const { mkdir } = require('node:fs/promises');
const { join } = require('node:path');
const { loopback, origin, ports, startFixture } = require('../../scripts/ci-hosted/preview-sweep-fixture.cjs');
const { projects } = require('../../scripts/ci-hosted/signed-in-journeys.cjs');
const { assertMasksUncovered } = require('../e2e/utils/mask-coverage.cjs');

const locale = process.env.SWEEP_LOCALE;
const copy = require('../../apps/portal/messages/areas/' + locale + '/shipments.json');
const { status: statusWords } = require('../../apps/portal/messages/areas/' + locale + '/kit.json');
const baseURL = origin(ports.portal);
const allowedOrigins = new Set([baseURL, origin(ports.fixture)]);
const output = join(process.env.RUNNER_TEMP, 'signed-in-previews');
const listPath = '/resources/shipments';

test.beforeAll(async () => {
  await mkdir(output, { recursive: true });
});

// The journey fixture chooses one row by sender scope and requires empty list filters.
// Supply the list RPC values directly. This exercises rendering, not the database projection.
for (const { name, use } of projects) {
  test.describe('Portal sender list ' + name, () => {
    test.use({ ...use, baseURL, locale, reducedMotion: 'reduce' });

    for (const [status, date] of [
      ['pending_dispatch', '2026-12-10'],
      ['pickup_failed', null],
      ['return_to_origin', '2026-12-11'],
    ]) {
      test([locale, name, status].join(' '), async ({ page, context }) => {
        const scopeId = randomUUID();
        const shipment = { id: randomUUID(), tracking_number: 'MX-1001', status, promised_delivery_date: date };
        const sibling = { id: randomUUID(), tracking_number: 'MX-1002', status: 'delivered' };
        const fixture = await startFixture({
          sender_user: { scopeId: randomUUID(), shipment: sibling },
          sender_user_other: { scopeId, shipment },
        });
        const account = fixture.session('sender_user', 'journey', undefined, scopeId);
        try {
          await context.route('**/*', route =>
            allowedOrigins.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
          await context.addCookies([{
            url: baseURL, name: 'sb-' + loopback.split('.')[0] + '-auth-token',
            value: 'base64-' + Buffer.from(JSON.stringify(account.session)).toString('base64url'),
          }]);
          await page.goto(listPath, { waitUntil: 'domcontentloaded' });
          const html = page.locator('html');
          const direction = locale === 'ar' ? 'rtl' : 'ltr';
          await expect(html).toHaveAttribute('lang', locale);
          await expect(html).toHaveAttribute('dir', direction);
          await expect(html).toHaveAttribute('data-theme', use.colorScheme);

          // A phone shows each shipment as one link. A wider screen shows a table, and a row opens its details first.
          const phone = use.viewport.width < 768;
          const list = page.getByTestId('portal-resource-table');
          await expect(list).toHaveAttribute('data-state', 'ready');
          const row = phone ? list.getByRole('listitem') : list.locator('tbody').getByRole('row');
          await expect(row).toHaveCount(1);
          await expect(row).toHaveCSS('direction', direction);
          const tracking = row.locator('bdi[data-evidence-mask="record-id"]');
          await expect(tracking).toBeVisible();
          await expect(tracking).toHaveText(shipment.tracking_number);
          expect((await page.content()).includes(sibling.tracking_number)).toBe(false);
          await expect(row.getByText(statusWords[status], { exact: true })).toBeVisible();
          if (date) {
            // Arabic keeps Western digits and the Gregorian calendar.
            const formatted = new Intl.DateTimeFormat(locale === 'ar' ? 'ar-SA-u-ca-gregory-nu-latn' : locale, {
              weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
            }).format(new Date(date));
            await expect(row.getByText(formatted, { exact: true })).toBeVisible();
          }
          const href = listPath + '?id=' + shipment.id;
          if (phone) {
            await expect(row.getByRole('link')).toHaveAttribute('href', href);
          } else {
            await row.getByRole('button', { name: shipment.tracking_number, exact: true }).click();
            const panel = page.getByTestId('portal-resource-table-panel');
            await expect(panel.getByRole('link', { name: copy.open, exact: true }))
              .toHaveAttribute('href', href + '&open=' + shipment.id);
            await list.getByRole('button', { name: shipment.tracking_number, exact: true }).click();
            await expect(panel).toHaveCount(0);
          }

          await row.scrollIntoViewIfNeeded();
          await expect(row).toBeInViewport({ ratio: 1 });
          const masks = page.locator('[data-evidence-mask]');
          await expect(page.locator('[data-evidence-mask="context-identity"]')).not.toHaveCount(0);
          await assertMasksUncovered(masks);
          await page.screenshot({
            path: join(output, ['portal', locale, name, status].join('-') + '.png'),
            animations: 'disabled', mask: [masks], maskColor: '#777777', style: 'nextjs-portal { display: none }',
          });
        } finally {
          account.dispose();
          await fixture.close();
        }
      });
    }
  });
}
