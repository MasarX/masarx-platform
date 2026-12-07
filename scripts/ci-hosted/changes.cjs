'use strict';
const { execFileSync } = require('node:child_process');

const gates = ['typecheck', 'unit', 'ui'];
const state = value => Object.fromEntries(gates.map(gate => [gate, value]));
const sharedInputs = [
  /^tests\/integration\//,
  /^(?:\.github|scripts\/ci-hosted|config|packages)\/|(?:^|\/)\.yarn\//,
  /(?:^|\/)(?:[^/]*manifest[^/]*\.(?:jsonc?|ya?ml|toml|xml)|(?:package|project|deno|composer)\.jsonc?|[^/]+\.webmanifest)$/i,
  /(?:^|\/)(?:[^/]+\.lock(?:\.[^/]+)?|(?:[^/]+-)?lock\.[^/]+|bun\.lockb|npm-shrinkwrap\.json|pnpm-workspace\.ya?ml)$/i,
  /(?:^|\/)(?:\.npmrc|\.yarnrc(?:\.[^/]+)?|\.pnpmfile\.[^/]+|\.gitattributes|cargo\.toml|pyproject\.toml|requirements[^/]*\.txt|gemfile|go\.(?:mod|sum))$/i,
];
// These inputs under docs are also read by suites in the UI job.
const uiTestInputs = new Set([
  'docs/product/ux/wcag22-conformance.json', // Ui Jest conformance checks
  'docs/marketing/landing-v2/app.css', // Console V2 Vitest locale-direction checks
  'tests/landing-e2e/conformance-report.ts', // Ui Jest conformance helper
]);

function select(files, event = 'pull_request') {
  if (!files || event !== 'pull_request') return state(true);
  const affected = state(false);
  for (const file of files) {
    if (sharedInputs.some(pattern => pattern.test(file))) return state(true);
    // App and shared packages import types and code directly from Edge functions.
    if (/^(?:apps|supabase\/functions)\//.test(file)) return state(true);
    else if (file === 'tests/fixtures/builders/webhook.js') continue;
    else if (file.startsWith('tests/speed-e2e/')) continue;
    else if (uiTestInputs.has(file) || /^tests\/unit\/app-[^/]+\.test\.tsx$/.test(file)
      || file.startsWith('tests/ui/') || file.startsWith('supabase/')) {
      affected.unit = affected.ui = true;
    } else if (file.startsWith('tests/preview-sweep/')) affected.ui = true;
    else if (/^(?:tests\/(?:unit|landing-e2e|fieldops-e2e|e2e\/fieldops-e2e-detox|load)|docs)\//.test(file) || /^[^/]+\.md$/i.test(file)
      || /^scripts\/frontend\/(?:design-speed-budgets\.cjs|(?:build|serve)-landing\.js)$/.test(file)
      || /^scripts\/qa\/verify-dev-edge-(?:startup|smoke)\.cjs$/.test(file)
      || file === 'playwright.landing.config.ts'
      || file === 'playwright.fieldops.config.ts') affected.unit = true;
    else return state(true);
  }
  return affected;
}

function selectConsoleV2Vitest(files, event = 'pull_request') {
  if (!files || event !== 'pull_request') return true;
  // Keep the exclusion limited to the path classes in the measured FieldOps diff.
  const isolatedPaths = [
    /^apps\/fieldops\/src\/.+\.tsx?$/,
    /^tests\/unit\/fieldops\/[^/]+\.test\.tsx?$/,
    /^DESIGN\.md$/,
  ];
  return files.some(file => sharedInputs.some(pattern => pattern.test(file))
    || !isolatedPaths.some(pattern => pattern.test(file)));
}

function changedPaths(base, read = execFileSync) {
  if (!/^[a-f0-9]{40}$/.test(base || '')) throw new Error('Invalid change-selection base');
  const raw = read('git', ['diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--'], {
    maxBuffer: 4 * 1024 * 1024, timeout: 30000,
  });
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
  if (text && !text.endsWith('\0')) throw new Error('Incomplete changed path list');
  return text ? text.slice(0, -1).split('\0') : [];
}

if (require.main === module) {
  let files;
  try { files = changedPaths(process.argv[2]); }
  catch { console.error('Changed paths unavailable; running all light checks.'); }
  const event = process.env.GITHUB_EVENT_NAME;
  const selected = { ...select(files, event), console_v2_vitest: selectConsoleV2Vitest(files, event) };
  for (const [gate, enabled] of Object.entries(selected)) {
    console.log(`${gate}=${enabled}`);
  }
}
module.exports = { changedPaths, select, selectConsoleV2Vitest };
