'use strict';
// Unit test plan for the pull request gate. Every outcome carries a reason, so a skipped suite is never silent:
//   skip      nothing that a unit test can observe changed
//   selected  the import graph proves which unit tests the change affects
//   full      source changed but the import graph could not prove a smaller safe test set
const fs = require('node:fs');
const { changedPaths, selectWithTia } = require('./changes.cjs');

// These files configure CI or document it. The gate checks them with the CI contract step and the full suite
// runs their contract tests on main. Lockfiles, tsconfig, runtime config and product scripts remain source.
const ciOnly = [
  /^\.github\//,
  /^config\/(?:ci|docs|qa)\//,
  /^scripts\/(?:ci-hosted|ops\/ci)\//,
  /^docs\/.+\.md$/,
  /^[^/]+\.md$/,
  /^(?:CODEOWNERS|LICENSE)$/,
];
const contractInputs = /^(?:\.github|config\/ci|scripts\/(?:ci-hosted|ops\/ci))\//;
// These suites build browser fixtures. The full suite owns them.
const browserFixture = /^tests\/unit\/e2e/;
const list = files => files.slice(0, 5).join(', ') + (files.length > 5 ? ` and ${files.length - 5} more` : '');

function planUnits(files, { select = selectWithTia, root = process.cwd() } = {}) {
  if (!Array.isArray(files)) {
    return { mode: 'full', tests: [], contracts: true, reason: 'The changed paths could not be read.' };
  }
  const contracts = files.some(file => contractInputs.test(file));
  const source = files.filter(file => !ciOnly.some(pattern => pattern.test(file)));
  const plan = (mode, reason, tests = []) => ({ mode, tests, contracts, reason });
  if (!source.length) return plan('skip', 'Only workflow, CI configuration or documentation files changed.');

  const contractTests = source.filter(file => /^tests\/unit\/ops\/.+\.test\.[cm]?js$/.test(file));
  const existingContractTests = contractTests.filter(file => fs.existsSync(`${root}/${file}`));
  const deletedContractTest = contractTests.length !== existingContractTests.length;
  const productSource = source.filter(file => !/^tests\/unit\/ops\/.+\.test\.[cm]?js$/.test(file));
  if (!productSource.length) {
    if (deletedContractTest) return plan('full', 'A CI contract test was deleted, so the full suite is required.');
    return plan('selected', `${existingContractTests.length} changed CI contract test file(s).`, existingContractTests);
  }

  const selection = select(productSource, 'pull_request', { root });
  if (deletedContractTest) return plan('full', 'A CI contract test was deleted, so the full suite is required.');
  if (selection.unit === false) return existingContractTests.length
    ? plan('selected', `${existingContractTests.length} changed CI contract test file(s).`, existingContractTests)
    : plan('full', `The protected selector could not prove a bounded unit impact for: ${list(productSource)}.`);
  if (selection.unit !== true || selection.tia_mode !== 'tia') {
    return plan('full', `The import graph cannot bound the effect of: ${list(productSource)}.`);
  }
  const affected = selection.affected_unit_tests.split(',').filter(Boolean);
  const tests = [...new Set([...affected.filter(file => !browserFixture.test(file)), ...existingContractTests])];
  if (tests.length) return plan('selected', `${tests.length} affected test files.`, tests);
  return plan('skip', affected.length
    ? `Only browser fixture suites are affected. The full suite runs them on main: ${list(affected)}.`
    : `No unit test imports: ${list(productSource)}. Their UI or browser tests run on main.`);
}

function main([base, listFile], env = process.env) {
  let files;
  try { files = changedPaths(base); } catch (error) { console.error(`Changed paths unavailable: ${error.message}`); }
  const plan = planUnits(files);
  fs.writeFileSync(listFile, plan.tests.map(file => file + '\n').join(''));
  fs.appendFileSync(env.GITHUB_OUTPUT, `mode=${plan.mode}\ncontracts=${plan.contracts}\n`);
  const verb = { skip: 'Skipped', selected: 'Selected', full: 'Full suite' }[plan.mode];
  fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `## Unit tests\n\n${verb}: ${plan.reason}\n`);
  console.log(`${verb}: ${plan.reason}`);
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { main, planUnits };
