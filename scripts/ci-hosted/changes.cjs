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
]);

function select(files, event = 'pull_request') {
  if (!files || event !== 'pull_request') return state(true);
  const affected = state(false);
  for (const file of files) {
    if (sharedInputs.some(pattern => pattern.test(file))) return state(true);
    // App and shared packages import types and code directly from Edge functions.
    if (/^(?:apps|supabase\/functions)\//.test(file)) return state(true);
    else if (file.startsWith('tests/speed-e2e/')) continue;
    else if (uiTestInputs.has(file) || /^tests\/unit\/app-[^/]+\.test\.tsx$/.test(file)
      || file.startsWith('tests/ui/') || file.startsWith('supabase/')) {
      affected.unit = affected.ui = true;
    } else if (file.startsWith('tests/preview-sweep/')) affected.ui = true;
    else if (/^(?:tests\/(?:unit|landing-e2e|fieldops-e2e|e2e\/fieldops-e2e-detox)|docs)\//.test(file) || /^[^/]+\.md$/i.test(file)
      || /^scripts\/frontend\/(?:design-speed-budgets\.cjs|(?:build|serve)-landing\.js)$/.test(file)
      || /^scripts\/qa\/verify-dev-edge-(?:startup|smoke)\.cjs$/.test(file)
      || file === 'playwright.landing.config.ts'
      || file === 'playwright.fieldops.config.ts') affected.unit = true;
    else return state(true);
  }
  return affected;
}

function selectCodeql(files, event = 'pull_request') {
  if (!files || event !== 'pull_request' || files.some(file =>
    /^(?:\.github\/(?:codeql\/|workflows\/codeql\.yml$)|scripts\/ci-hosted\/changes\.cjs$)/.test(file))) {
    return { codeql_javascript: true, codeql_actions: true };
  }
  const actionYaml = /^(?:\.github\/workflows\/[^/]+\.ya?ml)$|(?:^|\/)action\.ya?ml$/i;
  const javascript = files.some(file => !actionYaml.test(file) && !/\.(?:md|txt|sql)$/i.test(file));
  const actions = files.some(file => file.startsWith('.github/') || actionYaml.test(file));
  // Code scanning merge protection expects a real CodeQL result even on a non-code PR.
  return { codeql_javascript: javascript, codeql_actions: actions || !javascript };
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
  const selected = { ...select(files, event), ...selectCodeql(files, event) };
  for (const [gate, enabled] of Object.entries(selected)) {
    console.log(`${gate}=${enabled}`);
  }
}
module.exports = { changedPaths, select, selectCodeql };
