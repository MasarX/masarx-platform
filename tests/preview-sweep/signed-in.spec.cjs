'use strict';

const { test, expect } = require('@playwright/test');
const { existsSync } = require('node:fs');
const { mkdir, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { appOrigins, coreScreens, loopback, origin, ports, startFixture } = require('../../scripts/ci-hosted/preview-sweep-fixture.cjs');
const { assertMasksUncovered } = require('../e2e/utils/mask-coverage.cjs');
const { COMMIT_SHA_RE, writeJourneyRouteManifests } = require('./journey-capture-manifest.cjs');

const locale = process.env.SWEEP_LOCALE;
// The page must show this locale's catalog text, so an untranslated value fails once the catalog is translated.
const messages = require('../../packages/config/messages/' + locale + '.json');
const portalWords = area => require('../../apps/portal/messages/areas/' + locale + '/' + area + '.json');
// The Portal list keeps its frame and names its state; each state has one piece of text or skeleton to show.
const portalMarkers = {
  loading: list => list.getByRole('status').locator(':scope > div').first(),
  empty: list => list.getByText(portalWords('shipments').empty, { exact: true }),
  error: list => list.getByRole('alert'),
};
const output = join(process.env.RUNNER_TEMP, 'signed-in-previews');
// Each capture's record names the commit the job checked out, so Design reviews screens at one exact commit.
const commit = process.env.GITHUB_SHA;
const allowedOrigins = new Set([...appOrigins, origin(ports.fixture)]);
const viewports = {
  desktop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844 },
};
let fixture;

test.beforeAll(async () => {
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('Preview captures require the checked-out GITHUB_SHA');
  await mkdir(output, { recursive: true });
  fixture = await startFixture();
});
test.afterAll(async () => {
  try {
    await fixture?.close();
  } finally {
    if (COMMIT_SHA_RE.test(commit ?? '') && existsSync(output)) {
      writeJourneyRouteManifests(output, commit);
    }
  }
});

for (const app of ['console', 'console-v2', 'portal']) {
  for (const theme of ['light', 'dark']) {
    for (const [size, viewport] of Object.entries(viewports)) {
      test([app, locale, theme, size].join(' '), async ({ browser }) => {
        const v2 = app === 'console-v2';
        const baseURL = origin(ports[app]);
        const path = v2 ? '/operate/shipments' : '/resources/shipments';
        const reader = app === 'portal' ? 'sender_user' : 'dispatcher';
        const checkpoint = stage => console.log('\nSWEEP', app, locale, theme, size, stage);
        let activeRole;

        async function check(state, code, run) {
          try {
            return await run();
          } catch (error) {
            console.log('\nSWEEP-FAIL', app, locale, theme, size, state, code);
            if (code === 'marker' && error instanceof Error) {
              console.log('SWEEP-ERROR ' + error.message.replaceAll('\n', '\nSWEEP-ERROR '));
            }
            throw error;
          }
        }

        async function withPage(role, state, capture, route = path) {
          checkpoint('session');
          activeRole = role;
          const account = await check(state, 'new-session', () => fixture.session(role, state));
          const context = await check(state, 'new-context', () => browser.newContext({
            baseURL, viewport, colorScheme: theme, reducedMotion: 'reduce',
            locale, deviceScaleFactor: 1, hasTouch: size === 'phone', serviceWorkers: 'block',
          }));
          try {
            await check(state, 'route-guard', () => context.route('**/*', route =>
              allowedOrigins.has(new URL(route.request().url()).origin) ? route.continue() : route.abort()));
            if (!v2) {
              await check(state, 'session-cookie', () => context.addCookies([{
                url: baseURL, name: 'sb-' + loopback.split('.')[0] + '-auth-token',
                value: 'base64-' + Buffer.from(JSON.stringify(account.session)).toString('base64url'),
              }]));
            }
            if (v2) {
              await check(state, 'init-session', () => context.addInitScript(({ locale, theme, session }) => {
                localStorage.setItem('masarx-console-v2-auth', JSON.stringify(session));
                localStorage.setItem('console-v2.locale', locale);
                localStorage.setItem('masarx-ui-theme', theme);
              }, { locale, theme, session: account.session }));
            }
            const page = await check(state, 'new-page', () => context.newPage());
            if (!v2 && state === 'empty') {
              // Hydrate the signed-in shell before triggering the route's streaming loading state.
              await check(state, 'open-shell', () => page.goto('/'));
              await check(state, 'shell-theme', () => expect(page.locator('html')).toHaveAttribute('data-theme', theme));
              if (size === 'phone') {
                await check(state, 'open-mobile-menu', () => page.getByTestId(app + '-app-shell-mobile-open').click());
              }
              await check(state, 'follow-route-link', () => page.locator('nav a[href="' + path + '"]:visible').first().click());
              if (size === 'phone') await check(state, 'close-mobile-menu', () => page.keyboard.press('Escape'));
            } else {
              await check(state, 'open-route', () => page.goto(route, { waitUntil: 'domcontentloaded' }));
            }
            if (!v2) {
              await check(state, 'signed-in', () => expect(page.getByTestId(app + '-app-shell-account-open')).toBeVisible());
            }
            await capture(page, account.release);
          } finally {
            account.dispose();
            await check(state, 'close-context', () => context.close());
          }
        }

        async function assertHeaderActionsInView(page) {
          const actions = page.locator('.page-header__actions');
          const buttons = actions.locator('.btn');
          const locks = actions.locator('.cap-lock');
          await expect(buttons.first()).toBeVisible();
          await expect(locks.first()).toBeVisible();
          await page.evaluate(() => document.fonts.ready);
          const issues = await actions.evaluate(container => {
            const vw = window.innerWidth;
            const header = container.closest('.page-header');
            const headerRect = header ? header.getBoundingClientRect() : null;
            const problems = [];
            const checkNode = (label, node) => {
              const rect = node.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) {
                problems.push(`${label} has empty box (${rect.width.toFixed(1)}x${rect.height.toFixed(1)})`);
                return;
              }
              if (rect.left < -1 || rect.right > vw + 1) {
                problems.push(`${label} overflows viewport [${rect.left.toFixed(1)}, ${rect.right.toFixed(1)}] of 0..${vw}`);
              }
              if (headerRect && (rect.left < headerRect.left - 1 || rect.right > headerRect.right + 1)) {
                problems.push(
                  `${label} overflows page header [${rect.left.toFixed(1)}, ${rect.right.toFixed(1)}] ` +
                    `of [${headerRect.left.toFixed(1)}, ${headerRect.right.toFixed(1)}]`,
                );
              }
              if (getComputedStyle(node).display !== 'inline' && node.scrollWidth > node.clientWidth + 2) {
                problems.push(`${label} clips internally (scrollWidth=${node.scrollWidth} > clientWidth=${node.clientWidth})`);
              }
            };
            const buttonNodes = [...container.querySelectorAll('.btn')];
            const lockNodes = [...container.querySelectorAll('.cap-lock')];
            if (buttonNodes.length === 0) problems.push('no page-header action buttons found');
            if (lockNodes.length === 0) problems.push('no page-header capability lock notes found');
            buttonNodes.forEach((btn, i) => {
              checkNode(`button[${i}]`, btn);
              btn.querySelectorAll(':scope > span').forEach((span, j) => checkNode(`button[${i}].span[${j}]`, span));
            });
            lockNodes.forEach((lock, i) => {
              checkNode(`cap-lock[${i}]`, lock);
              lock.querySelectorAll(':scope > span').forEach((span, j) => checkNode(`cap-lock[${i}].span[${j}]`, span));
            });
            return problems;
          });
          expect(
            issues,
            'Every Console V2 page header action and lock note must fit inside the phone viewport',
          ).toEqual([]);
        }

        async function screenshot(page, state, container, marker = container.locator(
          v2 ? 'h3.state__title' : ':scope > p:first-child',
        )) {
          checkpoint(state);
          await check(state, 'marker', () => expect(container).toBeVisible());
          await check(state, 'marker-in-view', async () => {
            await marker.scrollIntoViewIfNeeded();
            // A half-visible marker is scrolled only to the viewport edge, where a fraction of a pixel can stay outside.
            await marker.evaluate(element => {
              const { top, bottom } = element.getBoundingClientRect();
              if (top < 0 || bottom > window.innerHeight) element.scrollIntoView({ block: 'center' });
            });
            const [vw, vh, x, y, width, height, ratio] = await container.evaluate(element => new Promise(resolve => {
              const observer = new IntersectionObserver(([entry]) => {
                observer.disconnect();
                const { x, y, width, height } = entry.boundingClientRect;
                resolve([window.innerWidth, window.innerHeight, x, y, width, height, entry.intersectionRatio]);
              });
              observer.observe(element);
            }));
            console.log('\nSWEEP-GEOM', app, locale, theme, size, state, vw, vh,
              ...[x, y, width, height].map(value => value.toFixed(3)), ratio.toFixed(9));
            await expect(marker).toBeInViewport({ ratio: 1 });
            if (v2 && size === 'phone' && (state === 'loading' || state === 'empty')) {
              await assertHeaderActionsInView(page);
            }
          });
          const root = page.locator('html');
          await check(state, 'language', () => expect(root).toHaveAttribute('lang', locale));
          await check(state, 'direction', () => expect(root).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr'));
          await check(state, 'theme', () => expect(root).toHaveAttribute('data-theme', theme));
          const masks = page.locator('[data-evidence-mask]');
          await check(state, 'mask-covered', async () => {
            // Console V2 has no shared-shell identity mask; the other apps must mask the signed-in identity.
            if (!v2) await expect(page.locator('[data-evidence-mask="context-identity"]')).not.toHaveCount(0);
            await assertMasksUncovered(masks);
          });
          const name = [app, locale, theme, size, state].join('-');
          await check(state, 'screenshot', () => page.screenshot({
            path: join(output, name + '.png'),
            animations: 'disabled',
            mask: [masks],
            maskColor: '#777777',
            style: 'nextjs-portal { display: none }',
          }));
          await check(state, 'record', () => writeFile(join(output, name + '.json'), JSON.stringify({
            image: name + '.png', app, route: new URL(page.url()).pathname, state, role: activeRole,
            locale, theme, viewport, commit,
          }, null, 2) + '\n', { flag: 'wx' }));
        }

        const portalList = async (page, state) => {
          const list = page.getByRole('main').getByTestId('portal-resource-ready')
            .locator('[data-testid="portal-resource-table"][data-state="' + state + '"]');
          await screenshot(page, state, list, portalMarkers[state](list));
        };
        await withPage(reader, 'empty', async (page, release) => {
          if (app === 'portal') {
            await portalList(page, 'loading');
            release();
            return portalList(page, 'empty');
          }
          const main = page.getByRole('main');
          const loading = v2 ? main.locator('.state--loading') : main.getByTestId('route-loading-page');
          await screenshot(page, 'loading', loading, v2 ? undefined : loading.getByTestId('loading-state-header'));
          release();
          if (v2) {
            await screenshot(page, 'empty', main.locator('.state--empty'));
          } else {
            const emptyMessage = messages.ui.resourcePage.table.empty;
            const empty = main.getByTestId(app + '-resource-ready').locator('[role="status"][data-state="empty"]').filter({
              hasText: emptyMessage,
            });
            await screenshot(page, 'empty', empty, empty.getByText(emptyMessage, { exact: true }));
          }
        });
        await withPage(reader, 'error', page => app === 'portal' ? portalList(page, 'error') : screenshot(page, 'error',
          page.getByTestId(v2 ? 'app-guard-metadata-error' : app + '-resource-error')));
        await withPage('finance_viewer', 'denied', page => screenshot(page, 'denied',
          v2 ? page.getByRole('main').locator('.state--denied') : page.getByTestId(app + '-resource-blocked'),
          app === 'portal' ? page.getByText(portalWords('shipment').problem.denied, { exact: true }) : undefined));
        if (!v2) {
          // The Next.js Console and Portal home dashboards, loaded from the fixture's dashboard reads.
          await withPage(reader, 'dashboard', async (page, release) => {
            release();
            // Section can reset a native details toggle made before hydration.
            await check('dashboard', 'shell-theme', () => expect(page.locator('html')).toHaveAttribute('data-theme', theme));
            const ready = page.getByTestId(app + '-dashboard-ready');
            // Reveal the identity masks so their boxes can be checked before capture.
            await check('dashboard', 'marker', async () => {
              await ready.getByTestId(app + '-dashboard-account-details-summary').click();
              await expect(ready.locator('[data-evidence-mask="dashboard-identity"]').first()).toBeVisible();
            });
            return screenshot(page, 'dashboard', ready, ready.getByRole('heading', { level: 1 }));
          }, '/');
        }
        // Core screens beyond Shipments and the home dashboard, each in the state its sweep role reaches.
        // Screens for one role share a session and page, so each later screen loads from a warm cache.
        for (const role of new Set(coreScreens[app].map(entry => entry.role))) {
          const screens = coreScreens[app].filter(entry => entry.role === role);
          await withPage(role, screens[0].screen, async (page, release) => {
            release();
            const pageMain = page.getByRole('main');
            const heading = pageMain.getByRole('heading', { level: 1 });
            for (const [index, { screen, path: route, region, phone, scope, marker }] of screens.entries()) {
              if (index && v2) {
                // Console V2 is a single-page app: follow its history like an in-app link, then wait for the new title.
                const previous = await heading.textContent();
                await check(screen, 'open-route', async () => {
                  await page.evaluate(path => {
                    history.pushState(null, '', path);
                    dispatchEvent(new PopStateEvent('popstate'));
                  }, route);
                  await expect(heading).not.toHaveText(previous);
                });
              } else if (index) {
                await check(screen, 'open-route', () => page.goto(route, { waitUntil: 'domcontentloaded' }));
              }
              await check(screen, 'shell-theme', () => expect(page.locator('html')).toHaveAttribute('data-theme', theme));
              await check(screen, 'open-route', () => expect(page).toHaveURL(url => url.pathname === route));
              if (v2) {
                // Console V2 widgets load in parallel, so a lower region can settle first. Wait for every widget, and
                // on Home the work-count strip that renders nothing while loading, so the first region stays first.
                await check(screen, 'marker', async () => {
                  await expect(pageMain.locator('.state--loading')).toHaveCount(0);
                  if (screen === 'home') {
                    await expect(pageMain.locator('[data-testid="dashboard-work-counts"], [data-testid="dashboard-work-view-only"]'))
                      .toBeVisible();
                  }
                });
              }
              const selector = (size === 'phone' && phone) || region;
              const main = scope ? pageMain.locator(scope) : pageMain;
              // Some layouts keep a hidden copy of a region; capture the first visible one.
              const container = main.locator(selector).filter({ visible: true }).first();
              if (marker) {
                // A ready wrapper can contain an error or fallback. Bring the actual empty result into view.
                await screenshot(page, screen, container, container.locator(marker));
                continue;
              }
              await screenshot(page, screen, container, selector.startsWith('.state--') ? undefined : heading);
            }
          }, screens[0].path);
        }
        checkpoint('complete');
      });
    }
  }
}
