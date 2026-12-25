'use strict';

const { test, expect } = require('@playwright/test');
const { appOrigins, loopback, origin, ports, startFixture } = require('../../scripts/ci-hosted/preview-sweep-fixture.cjs');
const { assertMasksUncovered } = require('../e2e/utils/mask-coverage.cjs');

const locale = process.env.SWEEP_LOCALE;
const consoleCopy = require('../../packages/config/messages/' + locale + '.json').ui.appShell.userMenu;
const portalCopy = require('../../apps/portal/messages/areas/' + locale + '/frame.json').account;
const allowedOrigins = new Set([...appOrigins, origin(ports.fixture)]);
const viewports = {
  desktop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844 },
};
let fixture;

test.beforeAll(async () => {
  fixture = await startFixture();
});
test.afterAll(async () => fixture?.close());

async function openShell(browser, app, theme, size, account) {
  const baseURL = origin(ports[app]);
  const context = await browser.newContext({
    baseURL, viewport: viewports[size], colorScheme: theme, reducedMotion: 'reduce',
    locale, deviceScaleFactor: 1, hasTouch: size === 'phone', serviceWorkers: 'block',
  });
  await context.route('**/*', route =>
    allowedOrigins.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  await context.addCookies([{
    url: baseURL, name: 'sb-' + loopback.split('.')[0] + '-auth-token',
    value: 'base64-' + Buffer.from(JSON.stringify(account.session)).toString('base64url'),
  }]);
  const page = await context.newPage();
  await page.goto('/resources/shipments', { waitUntil: 'domcontentloaded' });
  const root = page.locator('html');
  await expect(root).toHaveAttribute('lang', locale);
  await expect(root).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
  await expect(root).toHaveAttribute('data-theme', theme);
  return { context, page };
}

for (const app of ['console', 'portal']) {
  const role = app === 'portal' ? 'sender_user' : 'dispatcher';
  const portal = app === 'portal';
  const copy = portal ? portalCopy : consoleCopy;
  // The Portal keeps the account button in its top bar, as an initial.
  const accountButton = page => page.getByRole(portal ? 'banner' : 'main').getByTestId(app + '-app-shell-account-open');

  test(['user menu without email', app, locale].join(' '), async ({ browser }) => {
    const account = fixture.session(role, 'empty', null);
    account.release();
    let context;
    try {
      let page;
      ({ context, page } = await openShell(browser, app, 'light', 'phone', account));
      // No email: the trigger shows the menu title and never the user id.
      const trigger = accountButton(page);
      await expect(trigger).toHaveAccessibleName(copy.title);
      await expect(trigger).toHaveText(portal ? '' : copy.title);
      await expect(trigger.locator('[data-evidence-mask]')).toHaveCount(0);
      expect(await trigger.getAttribute('aria-label')).not.toContain(account.session.user.id);
    } finally {
      account.dispose();
      await context?.close();
    }
  });

  for (const theme of ['light', 'dark']) {
    for (const [size, viewport] of Object.entries(viewports)) {
      test(['user menu', app, locale, theme, size].join(' '), async ({ browser }) => {
        const account = fixture.session(role, 'empty');
        account.release();
        let context;
        try {
          let page;
          ({ context, page } = await openShell(browser, app, theme, size, account));

          // The page, not the access details, is the first block after the toolbar.
          const main = page.getByRole('main');
          const trigger = accountButton(page);
          await expect(trigger).toBeVisible();
          const { email } = account.session.user;
          await expect(trigger).toHaveAccessibleName(copy.open.replace('{user}', email));
          const identity = trigger.locator('[data-evidence-mask="context-identity"]');
          await expect(identity).toHaveText(portal ? email[0] : email);
          await assertMasksUncovered(identity);
          await expect(page.locator('[data-testid^="ui-context-strip-"]')).toHaveCount(0);
          const firstBlock = main.locator(':scope > div').last().locator(':scope > *').first();
          await expect(firstBlock).toBeVisible();
          await expect(firstBlock.locator('[data-evidence-mask]')).toHaveCount(0);
          // At desktop the page scroll area reaches the window bottom, so no content is clipped above it.
          if (size === 'desktop') {
            const scrollArea = await main.locator(':scope > div').last().boundingBox();
            expect(scrollArea.y + scrollArea.height).toBeGreaterThanOrEqual(viewport.height - 1);
          }

          // Keyboard only: reach the menu, open it, find the access details, close it.
          for (let step = 0; step < 40 && !(await trigger.evaluate(element => element === document.activeElement)); step += 1) {
            await page.keyboard.press('Tab');
          }
          await expect(trigger).toBeFocused();
          await page.keyboard.press('Enter');
          const menu = page.getByRole('dialog', { name: copy.title });
          await expect(menu).toBeVisible();
          await expect(menu.getByTestId('ui-context-strip-signed-in')).toBeVisible();
          await expect(menu.getByTestId('ui-context-strip-org')).toBeVisible();
          await expect(menu.getByTestId('ui-context-strip-scope')).toBeVisible();
          await expect(menu.getByTestId('ui-context-strip-sign-out')).toBeVisible();
          await expect(menu.getByRole('button', { name: copy.close })).toBeVisible();
          // The menu opens from the inline end: the right edge in English, the left edge in Arabic.
          const box = await menu.boundingBox();
          if (locale === 'ar') expect(box.x).toBeLessThanOrEqual(1);
          else expect(box.x + box.width).toBeGreaterThanOrEqual(viewport.width - 1);
          await page.keyboard.press('Escape');
          await expect(menu).toBeHidden();
          await expect(trigger).toBeFocused();
        } finally {
          account.dispose();
          await context?.close();
        }
      });
    }
  }
}
