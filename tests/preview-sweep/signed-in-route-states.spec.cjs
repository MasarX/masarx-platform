'use strict';

const { test, expect } = require('@playwright/test');
const { existsSync } = require('node:fs');
const { mkdir, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { appOrigins, loopback, origin, ports } = require('../../scripts/ci-hosted/preview-sweep-fixture.cjs');
const { assertMasksUncovered } = require('../e2e/utils/mask-coverage.cjs');
const {
  CAPTURE_THEMES,
  CAPTURE_VIEWPORTS,
  COMMIT_SHA_RE,
  routeStateCaptures,
  writeJourneyRouteManifests,
} = require('./journey-capture-manifest.cjs');
const { startJourneyRouteFixture } = require('./journey-route-fixture.cjs');

const locale = process.env.SWEEP_LOCALE;
const output = join(process.env.RUNNER_TEMP, 'signed-in-previews');
const commit = process.env.GITHUB_SHA;
const allowedOrigins = new Set([...appOrigins, origin(ports.fixture)]);
let fixture;

test.beforeAll(async () => {
  if (!COMMIT_SHA_RE.test(commit ?? '')) {
    throw new Error('Preview captures require the checked-out GITHUB_SHA');
  }
  await mkdir(output, { recursive: true });
  fixture = await startJourneyRouteFixture();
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

// Group captures that can safely share a single authenticated browser session.
// Root-scope captures (AppGuard metadata errors) require a fresh load on their exact pathname.
function groupCaptures(entries) {
  const groups = [];
  const shared = new Map();
  for (const entry of entries) {
    if (entry.rootScope) {
      groups.push({
        role: entry.role,
        fixtureMode: entry.fixtureMode,
        listResource: entry.listResource,
        entries: [entry],
      });
      continue;
    }
    const key = `${entry.role}:${entry.fixtureMode}:${entry.listResource ?? ''}`;
    if (!shared.has(key)) {
      const group = {
        role: entry.role,
        fixtureMode: entry.fixtureMode,
        listResource: entry.listResource,
        entries: [],
      };
      shared.set(key, group);
      groups.push(group);
    }
    shared.get(key).entries.push(entry);
  }
  return groups;
}

for (const app of ['console', 'console-v2']) {
  const captureGroups = groupCaptures(routeStateCaptures(app));
  for (const theme of CAPTURE_THEMES) {
    for (const [size, viewport] of Object.entries(CAPTURE_VIEWPORTS)) {
      test(['journey-states', app, locale, theme, size].join(' '), async ({ browser }) => {
        const v2 = app === 'console-v2';
        const baseURL = origin(ports[app]);

        async function captureScreen(page, entry) {
          const root = page.locator('html');
          await expect(root).toHaveAttribute('lang', locale);
          await expect(root).toHaveAttribute('dir', locale === 'ar' ? 'rtl' : 'ltr');
          await expect(root).toHaveAttribute('data-theme', theme);
          await expect(page).toHaveURL((url) => url.pathname === entry.route);

          if (v2 && !entry.rootScope) {
            await expect(page.getByRole('main').locator('.state--loading')).toHaveCount(0);
          }

          const selector = (size === 'phone' && entry.phone) || entry.region;
          const baseScope = entry.rootScope
            ? page
            : entry.scope
              ? page.getByRole('main').locator(entry.scope)
              : page.getByRole('main');
          const container = baseScope.locator(selector).filter({ visible: true }).first();
          await expect(container).toBeVisible();

          const marker = entry.marker
            ? container.locator(entry.marker)
            : v2
              ? container.locator('h3.state__title')
              : container.locator(':scope > p:first-child');
          await marker.scrollIntoViewIfNeeded();
          await marker.evaluate((element) => {
            const { top, bottom } = element.getBoundingClientRect();
            if (top < 0 || bottom > window.innerHeight) element.scrollIntoView({ block: 'center' });
          });
          await expect(marker).toBeInViewport({ ratio: 1 });

          const masks = page.locator('[data-evidence-mask]');
          if (!v2) {
            await expect(page.locator('[data-evidence-mask="context-identity"]')).not.toHaveCount(0);
          }
          await assertMasksUncovered(masks);

          const name = [app, locale, theme, size, entry.state].join('-');
          await page.screenshot({
            path: join(output, name + '.png'),
            animations: 'disabled',
            mask: [masks],
            maskColor: '#777777',
            style: 'nextjs-portal { display: none }',
          });
          await writeFile(
            join(output, name + '.json'),
            JSON.stringify({
              image: name + '.png',
              app,
              route: new URL(page.url()).pathname,
              state: entry.state,
              role: entry.role,
              locale,
              theme,
              viewport,
              commit,
            }, null, 2) + '\n',
            { flag: 'wx' },
          );
        }

        for (const group of captureGroups) {
          const account = fixture.session(group.role, group.fixtureMode, undefined, {
            listErrorResource: group.listResource,
          });
          const context = await browser.newContext({
            baseURL,
            viewport,
            colorScheme: theme,
            reducedMotion: 'reduce',
            locale,
            deviceScaleFactor: 1,
            hasTouch: size === 'phone',
            serviceWorkers: 'block',
          });
          try {
            await context.route('**/*', (route) =>
              allowedOrigins.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
            if (!v2) {
              await context.addCookies([{
                url: baseURL,
                name: 'sb-' + loopback.split('.')[0] + '-auth-token',
                value: 'base64-' + Buffer.from(JSON.stringify(account.session)).toString('base64url'),
              }]);
            } else {
              await context.addInitScript(({ locale: activeLocale, theme: activeTheme, session }) => {
                localStorage.setItem('masarx-console-v2-auth', JSON.stringify(session));
                localStorage.setItem('console-v2.locale', activeLocale);
                localStorage.setItem('masarx-ui-theme', activeTheme);
              }, { locale, theme, session: account.session });
            }
            const page = await context.newPage();
            const heading = page.getByRole('main').getByRole('heading', { level: 1 });
            for (const [index, entry] of group.entries.entries()) {
              try {
                if (index === 0 || !v2 || entry.rootScope) {
                  await page.goto(entry.route, { waitUntil: 'domcontentloaded' });
                } else {
                  const previous = await heading.textContent();
                  await page.evaluate((path) => {
                    history.pushState(null, '', path);
                    dispatchEvent(new PopStateEvent('popstate'));
                  }, entry.route);
                  await expect(heading).not.toHaveText(previous);
                }
                if (!v2) {
                  await expect(page.getByTestId(app + '-app-shell-account-open')).toBeVisible();
                }
                await captureScreen(page, entry);
              } catch (error) {
                console.log('\nSWEEP-FAIL', app, locale, theme, size, entry.state.split('-')[0], 'marker');
                if (error instanceof Error) {
                  console.log('SWEEP-ERROR ' + error.message.replaceAll('\n', '\nSWEEP-ERROR '));
                }
                throw error;
              }
            }
          } finally {
            account.dispose();
            await context.close();
          }
        }
      });
    }
  }
}
