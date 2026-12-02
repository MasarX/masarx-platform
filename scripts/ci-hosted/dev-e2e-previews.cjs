'use strict';

const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { readServedSha } = require('./dev-journeys.cjs');

const anonymousSpecs = { console: 'console-public-auth.spec.ts', portal: 'portal-public-auth.spec.ts' };
const expectedCasesPerSpec = 5;
const markerOptions = { maxRedirects: 0, timeout: 10_000, headers: { 'cache-control': 'no-store' } };

function isPreviewOrigin(value) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  // The deploy CLI returns the generated project-hash-scope URL on stdout.
  // Stable aliases and custom domains are ineligible for the report.
  return url.protocol === 'https:' && url.origin === value && !url.port &&
    /^(?=[a-z0-9-]{1,63}\.)[a-z0-9][a-z0-9-]*-[a-z0-9]{9}-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.vercel\.app$/.test(url.hostname);
}

function validateAnonymousReport(report) {
  const expected = Object.values(anonymousSpecs);
  if (!['passed', 'failed', 'timedout', 'interrupted'].includes(report?.status) ||
      Object.keys(report).length !== 3 || !Array.isArray(report.specs) ||
      report.specs.length !== expected.length) throw new Error('Invalid anonymous report');

  const rows = expected.map(spec => report.specs.find(row => row?.spec === spec));
  for (const row of rows) {
    if (!row || Object.keys(row).length !== 5 || ![row.passed, row.failed].every(
      value => Number.isInteger(value) && value >= 0 && value <= expectedCasesPerSpec) ||
      row.skipped !== 0 || row.incomplete !== 0 || row.passed + row.failed !== expectedCasesPerSpec) {
      throw new Error('Incomplete anonymous spec execution');
    }
  }
  const failed = rows.filter(row => row.failed).map(row => row.spec);
  if (!Array.isArray(report.failedSpecs) || report.failedSpecs.length !== failed.length ||
      failed.some((spec, index) => report.failedSpecs[index] !== spec) ||
      (report.status === 'passed' && failed.length)) throw new Error('Invalid anonymous report status');
}

async function checkPreviews(mode, env, newContext = options => require('@playwright/test').request.newContext(options)) {
  const previews = [
    [env.CONSOLE_BASE_URL, env.CONSOLE_BUILD_MARKER, env.DEV_CONSOLE_HEALTH_BYPASS],
    [env.PORTAL_BASE_URL, env.PORTAL_BUILD_MARKER, env.DEV_PORTAL_HEALTH_BYPASS],
  ];
  const origins = previews.map(([origin]) => origin);
  if (!origins.every(isPreviewOrigin) || origins[0] === origins[1]) throw new Error('Invalid DEV preview origins');
  if (mode === 'prepare' && previews.some(([, , bypass]) => !bypass)) throw new Error('DEV preview access not configured');

  const statePath = join(env.RUNNER_TEMP, 'dev-e2e-preview-state.json');
  const saved = mode === 'verify' ? JSON.parse(readFileSync(statePath, 'utf8')).cookies : [];
  const cookies = [];
  for (const [origin, marker, bypass] of previews) {
    const { hostname } = new URL(origin);
    const context = await newContext({ storageState: {
      cookies: saved.filter(cookie => cookie.secure && cookie.domain === hostname), origins: [],
    } });
    try {
      await readServedSha(origin, marker, env.GITHUB_RUN_ID, env.GITHUB_SHA, async url => {
        if (mode === 'prepare') {
          const response = await context.get(url.href, {
            ...markerOptions,
            headers: { ...markerOptions.headers, 'x-vercel-protection-bypass': bypass, 'x-vercel-set-bypass-cookie': 'true' },
          });
          const { location } = response.headers();
          const target = location && URL.parse(location, url);
          if (![301, 302, 303, 307, 308].includes(response.status()) ||
              target?.origin !== origin || target.username || target.password) throw new Error('Invalid DEV preview access redirect');

          const state = await context.storageState();
          if (!state.cookies.length || !state.cookies.every(cookie =>
            cookie.secure && cookie.domain.replace(/^\./, '') === hostname)) throw new Error('Invalid DEV preview access cookie');
          cookies.push(...state.cookies.map(cookie => ({ ...cookie, domain: hostname })));
        }
        const response = await context.get(url.href, markerOptions);
        return { status: response.status(), text: () => response.text() };
      });
    } finally {
      await context.dispose();
    }
  }
  if (mode === 'prepare') {
    writeFileSync(statePath, JSON.stringify({ cookies, origins: [] }), { flag: 'wx', mode: 0o600 });
  } else {
    validateAnonymousReport(JSON.parse(readFileSync(join(env.RUNNER_TEMP, 'dev-e2e-report.json'), 'utf8')));
    appendFileSync(env.GITHUB_STEP_SUMMARY, readFileSync(join(env.RUNNER_TEMP, 'dev-e2e-summary.md'), 'utf8'));
  }
}

if (require.main === module) {
  if (process.argv[2] === 'capture') {
    const origin = readFileSync(0, 'utf8');
    if (isPreviewOrigin(origin)) appendFileSync(process.env.GITHUB_OUTPUT, `preview_origin=${origin}\n`);
  } else {
    const mode = process.argv[2];
    if (mode !== 'prepare' && mode !== 'verify') process.exitCode = 1;
    else checkPreviews(mode, process.env).catch(() => {
      console.error(mode === 'prepare' ? 'DEV preview binding failed.' : 'DEV preview or anonymous evidence verification failed.');
      process.exitCode = 1;
    });
  }
}

module.exports = { isPreviewOrigin, anonymousSpecs, checkPreviews, validateAnonymousReport };
