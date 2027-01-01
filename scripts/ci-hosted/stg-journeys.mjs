import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, request as playwrightRequest } from '@playwright/test';
import { isPreviewOrigin } from './dev-e2e-previews.cjs';
import { readServedSha, runPublishedJourneys } from './dev-journeys.cjs';
import { provisionStagingJourneys } from '../deploy/dev-sweep-users.mjs';

function requireValue(value, reason) {
  if (!value) throw new Error(reason);
}

const markerOptions = { maxRedirects: 0, timeout: 10_000, headers: { 'cache-control': 'no-store' } };

export async function withVerifiedPreviews(env, origins, output, checkPreviews, newContext = () => playwrightRequest.newContext()) {
  requireValue(origins.length === 2 && origins[0] !== origins[1] && origins.every(isPreviewOrigin), 'candidate preview binding');
  const contexts = new Map();
  async function markerRequest(url) {
    const context = contexts.get(url.origin);
    requireValue(context && !url.username && !url.password, 'preview marker origin');
    const response = await context.get(url.href, markerOptions);
    return { status: response.status(), text: () => response.text() };
  }

  const cookies = [];
  const previews = [
    [env.CONSOLE_BUILD_MARKER, env.STG_CONSOLE_HEALTH_BYPASS],
    [env.PORTAL_BUILD_MARKER, env.STG_PORTAL_HEALTH_BYPASS],
  ];
  try {
    for (const [index, origin] of origins.entries()) {
      const [marker, bypass] = previews[index];
      const context = await newContext();
      contexts.set(origin, context);
      const expectedSha = env.CI_EXPECTED_SHA || env.EXPECTED_SHA || env.GITHUB_SHA;
      await readServedSha(origin, marker, env.GITHUB_RUN_ID, expectedSha, async url => {
        if (bypass) {
          // Vercel sets the bypass cookie on a redirect. Keep the secret on this first request.
          const response = await context.get(url.href, {
            ...markerOptions,
            headers: { ...markerOptions.headers, 'x-vercel-protection-bypass': bypass, 'x-vercel-set-bypass-cookie': 'true' },
          });
          const { location } = response.headers();
          const redirect = location && URL.parse(location, url);
          requireValue([301, 302, 303, 307, 308].includes(response.status()) &&
            redirect?.origin === origin && !redirect.username && !redirect.password, 'preview protection redirect');

          const { hostname } = url;
          const state = await context.storageState();
          requireValue(state.cookies.length && state.cookies.every(cookie =>
            cookie.secure && cookie.domain.replace(/^\./, '') === hostname), 'preview protection cookie binding');
          // Narrow browser cookies to the exact preview host.
          cookies.push(...state.cookies.map(cookie => ({ ...cookie, domain: hostname })));
        }
        // Read the original marker with the stored cookie and redirects disabled.
        return markerRequest(url);
      });
    }
    writeFileSync(output, JSON.stringify({ cookies, origins: [] }), { flag: 'wx', mode: 0o600 });
    return await checkPreviews(markerRequest);
  } finally {
    await Promise.all([...contexts.values()].map(context => context.dispose()));
  }
}

export async function checkTracking(origin, projectOrigin, { reference, phoneLast3 }, browserEnv,
  launch = options => chromium.launch(options)) {
  const browser = await launch({ env: browserEnv });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block', acceptDownloads: false });
    const edgePath = '/functions/v1/public-shipment-tracking/';
    await page.route(url => url.pathname.startsWith(edgePath), async route => {
      const url = new URL(route.request().url());
      if (url.origin !== projectOrigin || url.username || url.password) return route.abort();
      // A continued POST can follow a 307 outside Playwright's route interception.
      try {
        const response = await route.fetch({ maxRedirects: 0, timeout: 15_000 });
        if (response.status() >= 300 && response.status() < 400) return await route.abort();
        await route.fulfill({ response });
      } catch {
        await route.abort().catch(() => {});
      }
    });
    const tracking = new URL('/track/', origin);
    const loaded = await page.goto(tracking.href, { waitUntil: 'domcontentloaded' });
    requireValue(loaded?.ok() && new URL(page.url()).origin === origin, 'published tracking page');

    async function submit(action, form, field, value) {
      requireValue(new URL(page.url()).origin === origin, 'published tracking form');
      await page.locator(form).locator('[name="' + field + '"]').fill(value);
      await page.waitForFunction(() => Boolean(document.querySelector('input[name="cf-turnstile-response"]')?.value),
        undefined, { timeout: 15_000 });
      const [response] = await Promise.all([
        page.waitForResponse(result => {
          const url = new URL(result.url());
          return url.origin === projectOrigin && url.pathname === edgePath + action && result.request().method() === 'POST';
        }, { timeout: 15_000 }),
        page.locator(form).locator('button[type="submit"]').click(),
      ]);
      requireValue(response.ok() && (await response.json()).ok === true, 'published tracking ' + action);
    }

    await submit('lookup', '[data-track-lookup-form]', 'reference', reference);
    await submit('verify', '[data-track-verify-form]', 'phone_last3', phoneLast3);
    await page.waitForFunction(expected => {
      const result = document.querySelector('[data-track-stage="results"]:not([hidden])');
      return result?.querySelector('[data-track-shipment-tracking]')?.textContent?.trim() === expected;
    }, reference, { timeout: 15_000 });
  } finally {
    await browser.close();
  }
}

async function run(env) {
  const origins = [env.CONSOLE_PREVIEW_ORIGIN, env.PORTAL_PREVIEW_ORIGIN];
  const landing = env.LANDING_URL;
  requireValue(/^https:\/\/stg\.[a-z0-9-]+\.pages\.dev$/.test(landing ?? ''), 'candidate Landing binding');
  const browserEnv = { ...env };
  for (const key of ['SUPABASE_ACCESS_TOKEN', 'STG_CONSOLE_HEALTH_BYPASS', 'STG_PORTAL_HEALTH_BYPASS']) delete browserEnv[key];
  const projectOrigin = env.NEXT_PUBLIC_SUPABASE_URL.replace(/\/$/, '');
  browserEnv.E2E_EXPECTED_AUTH_ORIGIN = projectOrigin;

  const directory = mkdtempSync(join(env.RUNNER_TEMP, 'stg-preview-'));
  try {
    const previewStorage = join(directory, 'provider-cookies.json');
    await withVerifiedPreviews(env, origins, previewStorage, async markerRequest => {
      const fixture = await provisionStagingJourneys(env);
      const results = [];
      try {
        const passed = await runPublishedJourneys(browserEnv, origins, fixture.accounts, { markerRequest, previewStorage });
        results.push(['Signed-in Console and Portal journeys', passed]);
      } catch {
        results.push(['Signed-in Console and Portal journeys', false]);
      }
      try {
        await checkTracking(landing, projectOrigin, fixture, browserEnv);
        results.push(['Public tracking lookup and verification', true]);
      } catch {
        results.push(['Public tracking lookup and verification', false]);
      }
      for (const [name, passed] of results) {
        appendFileSync(env.GITHUB_STEP_SUMMARY, name + ': ' + (passed ? 'PASS' : 'FAIL') + '\n');
      }
      requireValue(results.every(([, passed]) => passed), 'release candidate journeys');
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.env).catch(() => {
    console.error('::error::Staging release candidate journeys could not be verified.');
    process.exitCode = 1;
  });
}
