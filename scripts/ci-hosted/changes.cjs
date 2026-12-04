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
function select(files, event = 'pull_request') {
  if (!files || event !== 'pull_request') return state(true);
  const affected = state(false);
  for (const file of files) {
    if (sharedInputs.some(pattern => pattern.test(file))) return state(true);
    if (file.startsWith('apps/')) affected.typecheck = affected.unit = affected.ui = true;
    else if (file.startsWith('tests/speed-e2e/')) continue;
    else if (/^tests\/unit\/app-[^/]+\.test\.tsx$/.test(file) || file.startsWith('tests/ui/')) {
      affected.unit = affected.ui = true;
    } else if (file.startsWith('tests/preview-sweep/')) affected.ui = true;
    else if (/^(?:supabase|tests\/(?:unit|landing-e2e|fieldops-e2e|e2e\/fieldops-e2e-detox)|docs)\//.test(file) || /^[^/]+\.md$/i.test(file)
      || /^scripts\/frontend\/(?:design-speed-budgets\.cjs|(?:build|serve)-landing\.js)$/.test(file)
      || /^scripts\/qa\/verify-dev-edge-(?:startup|smoke)\.cjs$/.test(file)
      || file === 'playwright.landing.config.ts'
      || file === 'playwright.fieldops.config.ts') affected.unit = true;
    else return state(true);
  }
  return affected;
}

function changedPaths(base, read = execFileSync) {
  if (!/^[a-f0-9]{40}$/.test(base || '')) throw new Error('Invalid change-selection base');
  const raw = read('git', ['diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--'], {
    maxBuffer: 4 * 1024 * 1024, timeout: 30000,
  });
  return decodePaths(raw);
}

function decodePaths(raw) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
  if (text && !text.endsWith('\0')) throw new Error('Incomplete changed path list');
  return text ? text.slice(0, -1).split('\0') : [];
}

function selectFromDiff(base, event, read = execFileSync) {
  let files;
  let plan;
  let verified;
  try {
    files = changedPaths(base, read);
    plan = select(files, event);
    if (Object.values(plan).every(Boolean)) return plan;

    // Confirm any skipped work against the complete commit-tree diff.
    verified = decodePaths(read('git', [
      'diff-tree', '--no-commit-id', '--no-renames', '--name-only', '-r', '-z', base, 'HEAD', '--',
    ], { maxBuffer: 4 * 1024 * 1024, timeout: 30000 }));
  } catch {
    console.error('Changed paths unavailable; running all light checks.');
    return state(true);
  }
  const selectedPaths = new Set(files);
  if (selectedPaths.size !== verified.length || verified.some(file => !selectedPaths.has(file))) {
    throw new Error('Affected selection does not cover the complete commit-tree diff');
  }
  return plan;
}

if (require.main === module) {
  try {
    for (const [gate, enabled] of Object.entries(selectFromDiff(process.argv[2], process.env.GITHUB_EVENT_NAME))) {
      console.log(`${gate}=${enabled}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
module.exports = { changedPaths, select, selectFromDiff };
