'use strict';
// Decides which pure unit tests ci-gate runs. The change selector reports workflow, config and
// document changes as "run everything" or "nothing affected". This finds the tests that read them.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const tia = require('./workspace-tia.cjs');

// Dependencies, the toolchain and the Jest setup can change the result of any test.
const FULL_SUITE_INPUT_RE = /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|\.npmrc|\.nvmrc|\.node-version|tsconfig[^/]*\.json|(?:jest|babel)\.[^/]+)$/;
const CONFIG_ONLY_RE = /^(?:\.github\/workflows\/[^/]+\.ya?ml|\.github\/actions\/ci-workspace-dependencies\/action\.ya?ml|\.github\/ci-(?:settings|timings)\.json|config\/edge\/functions\.json|scripts\/ci-hosted\/(?:database-replay|database-selfcheck|gate-unit-tests|hosted-workflow-budget|selfcheck)\.cjs|docs\/security\/role-access-matrix\.md|DELIVERY\.md)$/;
const DOCUMENT_RE = /^docs\/|^[^/]+\.md$/;
const BROWSER_HELPER_TEST_RE = /^tests\/unit\/e2e\//;
// A source change that selects no pure unit test proves nothing, so it runs the full suite.
const isSource = file => !DOCUMENT_RE.test(file) && !isConfigOnly(file) && !file.startsWith('tests/');
const isPureUnitTest = file => tia.UNIT_TEST_RE.test(file) && !BROWSER_HELPER_TEST_RE.test(file);
const isConfigOnly = file => !FULL_SUITE_INPUT_RE.test(file) && (CONFIG_ONLY_RE.test(file) || isPureUnitTest(file));

function filesMatching(root, args) {
  try {
    return execFileSync('git', ['grep', '-l', '-z', ...args, '--', 'config', 'scripts', 'tests'], {
      cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 60000,
    }).split('\0').filter(file => /\.[cm]?[jt]sx?$/.test(file));
  } catch (error) {
    if (error.status === 1) return []; // git grep found no match.
    throw error;
  }
}

function relatedTests(file, root, graph, listers) {
  const readers = [file, ...filesMatching(root, ['-F', '-e', path.posix.basename(file)])];
  // Some tests list a directory, so they never name the changed file.
  for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) {
    if (!listers.has(dir)) {
      const literal = dir.replace(/[.+*?()[\]{}|^$\\]/g, '\\$&');
      listers.set(dir, filesMatching(root, ['-E', '--all-match', '-e', 'readdir|ls-files|globSync', '-e', `['"\`/]${literal}/?['"\`]`]));
    }
    readers.push(...listers.get(dir));
  }
  const seen = new Set(readers);
  for (const reader of seen) {
    for (const importer of graph.reverseImports.get(reader) || []) seen.add(importer);
  }
  return [...seen].filter(isPureUnitTest);
}

function selectGateUnitTests(files, { unit, tia_mode: mode, affected_unit_tests: affected = '' }, { root = process.cwd() } = {}) {
  // Toolchain and Jest configuration changes invalidate every selection mode. Fail closed before
  // attempting document or source classification.
  if (files.some(file => FULL_SUITE_INPUT_RE.test(file))) return { full: true, tests: [], unmatched: [] };
  // A full-mode source change with no affected-test list is an unsafe selector result. Force the
  // full pure suite before honoring the lane bit, so a malformed or stale selector cannot skip it.
  if (mode !== 'tia' && (files.length === 0 || files.some(isSource))) return { full: true, tests: [], unmatched: [] };
  // TIA cannot prove a source change is covered when the affected list is empty or stale. Run the
  // full pure suite for source changes in that mode instead of silently returning no tests.
  if (mode === 'tia' && files.some(isSource)) return { full: true, tests: [], unmatched: [] };
  const tests = new Set(unit === 'true' ? affected.split(',').filter(isPureUnitTest) : []);
  const unmatched = [];
  const inputs = mode === 'tia'
    ? files.filter(file => DOCUMENT_RE.test(file) || CONFIG_ONLY_RE.test(file) || isPureUnitTest(file))
    : files;
  if (inputs.length) {
    const graph = tia.buildImportGraph(root);
    if (graph.incompleteGraph) return { full: true, tests: [], unmatched: [] };
    const listers = new Map(); // directory -> files that list it
    for (const file of inputs) {
      const related = relatedTests(file, root, graph, listers).filter(test => fs.existsSync(path.join(root, test)));
      if (!related.length) unmatched.push(file);
      for (const test of related) tests.add(test);
    }
  }
  // A config/document change with no related pure test is unsafe to skip. Fail closed with the
  // full pure suite instead of returning an empty selection that silently passes the gate.
  if (unmatched.length || (!tests.size && inputs.length)) return { full: true, tests: [], unmatched };
  return { full: false, tests: [...tests].sort(), unmatched };
}

if (require.main === module) {
  const selected = Object.fromEntries(fs.readFileSync(0, 'utf8').split('\n').filter(line => line.includes('='))
    .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  const result = selectGateUnitTests(tia.gitChangedPaths(process.argv[2]), selected);
  for (const file of result.unmatched) console.error(`::notice::No pure unit test reads ${file}`);
  console.log(`unit_full=${result.full}\nunit_tests=${result.tests.join(',')}`);
}

module.exports = { selectGateUnitTests };
