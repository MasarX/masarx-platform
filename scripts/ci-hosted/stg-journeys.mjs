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

async function previewCookies(env, origins, bypasses, output) {
  const cookies = [];
  for (const [index, origin] of origins.entries()) {
    const bypass = bypasses.get(origin);
    if (!bypass) continue;
    const context = await playwrightRequest.newContext();
    try {
      const marker = [env.CONSOLE_BUILD_MARKER, env.PORTAL_BUILD_MARKER][index];
      await readServedSha(origin, marker, env.GITHUB_RUN_ID, env.GITHUB_SHA, async url => {
        const response = await context.get(url.href, {
          maxRedirects: 0, timeout: 10_000,
          headers: { 'x-vercel-protection-bypass': bypass, 'x-vercel-set-bypass-cookie': 'true' },
        });
        return { status: response.status(), text: () => response.text() };
      });
      const { hostname } = new URL(origin);
      const state = await context.storageState();
      requireValue(state.cookies.length && state.cookies.every(cookie =>
        cookie.secure && cookie.domain.replace(/^\./, '') === hostname), 'preview protection cookie binding');
      cookies.push(...state.cookies);
    } finally {
      await context.dispose();
    }
  }
  writeFileSync(output, JSON.stringify({ cookies, origins: [] }), { flag: 'wx', mode: 0o600 });
}

export async function checkTracking(origin, projectOrigin, { reference, phoneLast3 }, browserEnv,
  launch = options => chromium.launch(options)) {
  const browser = await launch({ env: browserEnv });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    const edgePath = '/functions/v1/public-shipment-tracking/';
    await page.route(url => url.pathname.startsWith(edgePath),
      route => new URL(route.request().url()).origin === projectOrigin ? route.continue() : route.abort());
    const tracking = new URL('/track/', origin);
    const loaded = await page.goto(tracking.href, { waitUntil: 'domcontentloaded' });
    requireValue(loaded?.ok() && new URL(page.url()).origin === origin, 'published tracking page');

    async function submit(action, form, field, value) {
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
  requireValue(origins.every(isPreviewOrigin) && new Set(origins).size === 2 &&
    /^https:\/\/stg\.[a-z0-9-]+\.pages\.dev$/.test(landing ?? ''), 'candidate publication binding');
  const bypasses = new Map(origins.map((origin, index) =>
    [origin, [env.STG_CONSOLE_HEALTH_BYPASS, env.STG_PORTAL_HEALTH_BYPASS][index]]));
  const fetchMarker = (url, options) => fetch(url, {
    ...options,
    headers: bypasses.get(url.origin) ? { 'x-vercel-protection-bypass': bypasses.get(url.origin) } : {},
  });
  const browserEnv = { ...env };
  for (const key of ['SUPABASE_ACCESS_TOKEN', 'STG_CONSOLE_HEALTH_BYPASS', 'STG_PORTAL_HEALTH_BYPASS']) delete browserEnv[key];
  const projectOrigin = env.NEXT_PUBLIC_SUPABASE_URL.replace(/\/$/, '');
  browserEnv.E2E_EXPECTED_AUTH_ORIGIN = projectOrigin;

  const directory = mkdtempSync(join(env.RUNNER_TEMP, 'stg-preview-'));
  try {
    const previewStorage = join(directory, 'provider-cookies.json');
    await previewCookies(env, origins, bypasses, previewStorage);
    const fixture = await provisionStagingJourneys(env);
    const results = [];
    try {
      const passed = await runPublishedJourneys(browserEnv, origins, fixture.accounts, { markerRequest: fetchMarker, previewStorage });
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
