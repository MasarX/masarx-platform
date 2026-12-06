'use strict';

const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { specs } = require('../ci-hosted/signed-in-journeys.cjs');

const root = resolve(__dirname, '../..');
const sweepConfig = 'scripts/ci-hosted/preview-sweep.config.cjs';
const configs = {
  'console-v2': 'scripts/ci-hosted/playwright.console-seed.config.cjs',
  console: sweepConfig,
  portal: sweepConfig,
  landing: 'scripts/ci-hosted/playwright.landing.config.cjs',
  fieldops: 'playwright.fieldops.config.ts',
};
const usage = `Usage: npm run verify:app -- --app <${Object.keys(configs).join('|')}> [--out <path>] [--dry-run] [Playwright args]`;
const runnerOption = /^(?:-c|-h|-x.|--(?:config|reporter|add-reporter|test-list|list|ui(?:-host|-port)?|help)(?:=|$))/;

function resolvePlan(argv, env = {}) {
  const options = {};
  let index = 0;
  while (index < argv.length) {
    const flag = argv[index];
    if (flag === '--dry-run') {
      options[flag] = true;
      index += 1;
    } else if (flag === '--app' || flag === '--out') {
      const value = argv[index + 1];
      if (!value || value.startsWith('-')) throw new Error(`${flag} requires a value.`);
      options[flag] = value;
      index += 2;
    } else {
      if (flag === '--') index += 1;
      break;
    }
  }

  const app = options['--app'];
  if (!Object.hasOwn(configs, app)) throw new Error('Choose a valid app with --app.');
  const passthrough = argv.slice(index);
  if (passthrough.some(arg => runnerOption.test(arg))) {
    throw new Error('The launcher selects the config, test list and reporter and runs in non-interactive mode.');
  }

  const config = configs[app];
  const outputFile = resolve(root, options['--out'] ?? `test-results/verification/${app}.json`);
  const childEnv = { ...env, PLAYWRIGHT_JSON_OUTPUT_FILE: outputFile };
  const sweepSpecs = config === sweepConfig ? specs.filter(spec => spec.startsWith(`${app}-`)) : [];
  if (config === sweepConfig) {
    if (!sweepSpecs.length) throw new Error('No signed-in specs are registered for this app.');
    Object.assign(childEnv, {
      SWEEP_LOCALE: env.SWEEP_LOCALE ?? 'en',
      SWEEP_CONSOLE_JOURNEYS: '1',
      SWEEP_PORTAL_JOURNEYS: '0',
      SWEEP_PORTAL_DETAIL: '0',
    });
  }
  if (app === 'fieldops') {
    Object.assign(childEnv, { FIELDOPS_HOSTED_JOURNEY: '1', SHIPMENT_HOSTED_JOURNEY: '0' });
  }

  return { app, config, outputFile, childEnv, sweepSpecs, passthrough, dryRun: Boolean(options['--dry-run']) };
}

function run(argv, { env = process.env, spawn = spawnSync } = {}) {
  let plan;
  try {
    plan = resolvePlan(argv, env);
  } catch (error) {
    console.error(`${error.message}\n${usage}`);
    return 2;
  }
  if (plan.dryRun) {
    console.log(`${plan.app} uses ${plan.config} with the JSON reporter.`);
    return 0;
  }

  const { childEnv, config, outputFile, passthrough, sweepSpecs } = plan;
  const args = ['node_modules/@playwright/test/cli.js', 'test', '--config', config, '--reporter=json'];
  let scratch;
  let status = 0;
  let failure = 'Console and Portal verification requires the hosted full CI runner and RUNNER_TEMP.';
  try {
    if (sweepSpecs.length) {
      if (!env.RUNNER_TEMP) throw new Error();
      failure = 'Unable to prepare temporary signed-in sweep files in RUNNER_TEMP.';
      // The sweep fixture creates its credentials exclusively, so each run needs a fresh directory.
      scratch = mkdtempSync(join(env.RUNNER_TEMP, 'verify-app-'));
      childEnv.RUNNER_TEMP = scratch;
      const testList = join(scratch, 'specs.txt');
      writeFileSync(testList, sweepSpecs.join('\n') + '\n');
      args.push('--test-list', testList);
    }

    failure = 'Unable to prepare the requested JSON result path.';
    mkdirSync(dirname(outputFile), { recursive: true });
    rmSync(outputFile, { force: true });

    failure = 'Unable to run Playwright. Check the locked workspace installation and runner setup.';
    // Test output can contain signed-in fixture details. Keep it in the restricted report.
    const result = spawn(process.execPath, [...args, ...passthrough], {
      cwd: root, env: childEnv, shell: false, stdio: 'ignore',
    });
    status = result.status ?? 1;
    if (result.error || result.signal) throw new Error();

    failure = 'Playwright did not write a valid JSON result. Check the app’s runner and fixture setup.';
    if (!Array.isArray(JSON.parse(readFileSync(outputFile, 'utf8'))?.suites)) throw new Error();
    if (status !== 0) console.error(`Playwright exited with status ${status}. See the JSON result.`);
  } catch {
    console.error(failure);
    status ||= 1;
  } finally {
    if (scratch) {
      try {
        rmSync(scratch, { recursive: true, force: true });
      } catch {
        console.error('Unable to clean up temporary signed-in sweep files.');
        status ||= 1;
      }
    }
  }
  return status;
}

if (require.main === module) process.exitCode = run(process.argv.slice(2));

module.exports = { resolvePlan, run };
