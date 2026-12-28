'use strict';
const { execFileSync } = require('node:child_process');
const workspaceTia = require('./workspace-tia.cjs');

const gates = ['typecheck', 'unit', 'ui'];
const state = value => Object.fromEntries(gates.map(gate => [gate, value]));
// Single source of truth for global triggers lives in workspace-tia.cjs.
const sharedInputs = workspaceTia.GLOBAL_TRIGGER_PATTERNS;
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

// Console V2 visual baselines (#683): the app, its shared packages (UI, theme tokens, config) and
// every global trigger, which covers the lockfile, the hosted Playwright configs and this workflow.
function selectConsoleV2Visual(files, event = 'pull_request') {
  if (!files || event !== 'pull_request') return true;
  return files.some(file => sharedInputs.some(pattern => pattern.test(file)) || CONSOLE_V2_DIRECT_TRIGGER_RE.test(file));
}

function changedPaths(base, read = execFileSync) {
  return workspaceTia.gitChangedPaths(base, { read });
}

const CONSOLE_V2_NON_IMPORT_TRIGGER_RE = /^(?:supabase\/)|^docs\/marketing\/landing-v2\/app\.css$/;
const CONSOLE_V2_DIRECT_TRIGGER_RE = /^apps\/console-v2\//;
const DATABASE_PR_TRIGGER_RE = /^supabase\/(?:migrations|functions)\//;

function selectDatabase(files, event = 'pull_request') {
  if (!files || event !== 'pull_request') return true;
  return files.some(file => DATABASE_PR_TRIGGER_RE.test(file));
}

function selectWithTia(files, event = 'pull_request', options = {}) {
  const gatesSelected = {
    ...select(files, event),
    console_v2_vitest: selectConsoleV2Vitest(files, event),
    console_v2_visual: selectConsoleV2Visual(files, event),
    database: selectDatabase(files, event),
  };
  if (options.computeTia === false || (!gatesSelected.unit && !gatesSelected.ui)) {
    return {
      ...gatesSelected,
      tia_mode: 'full',
      affected_unit_tests: '',
      affected_ui_tests: '',
      affected_console_v2_tests: '',
    };
  }
  const impact = workspaceTia.analyzeImpact(files, { event, root: options.root || process.cwd(), graph: options.graph });
  let consoleV2Vitest = gatesSelected.console_v2_vitest;
  let affectedConsoleV2Tests = '';
  if (impact.mode === 'tia' && event === 'pull_request' && Array.isArray(files)) {
    const hasNonImportTrigger = files.some(file => CONSOLE_V2_NON_IMPORT_TRIGGER_RE.test(file));
    const hasDirectConsoleV2 = files.some(file => CONSOLE_V2_DIRECT_TRIGGER_RE.test(file))
      || impact.affectedWorkspaces.includes('apps/console-v2')
      || impact.affectedConsoleV2Tests.length > 0;
    if (!hasNonImportTrigger && !hasDirectConsoleV2) {
      consoleV2Vitest = false;
    } else {
      consoleV2Vitest = true;
      if (!hasNonImportTrigger && impact.affectedConsoleV2Tests.length > 0) {
        affectedConsoleV2Tests = impact.affectedConsoleV2Tests.join(',');
      }
    }
  }
  return {
    ...gatesSelected,
    console_v2_vitest: consoleV2Vitest,
    tia_mode: impact.mode,
    affected_unit_tests: impact.affectedUnitTests.join(','),
    affected_ui_tests: impact.affectedUiTests.join(','),
    affected_console_v2_tests: affectedConsoleV2Tests,
  };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const computeTia = argv.includes('--with-tia') || process.env.CI_COMPUTE_TIA === '1';
  const baseArg = argv.find(arg => !arg.startsWith('-'));
  let files;
  try { files = changedPaths(baseArg); }
  catch { console.error('Changed paths unavailable; running all light checks.'); }
  const event = process.env.GITHUB_EVENT_NAME;
  const selected = selectWithTia(files, event, { computeTia });
  for (const [gate, enabled] of Object.entries(selected)) {
    console.log(`${gate}=${enabled}`);
  }
}
module.exports = { changedPaths, select, selectConsoleV2Visual, selectConsoleV2Vitest, selectDatabase, selectWithTia };
