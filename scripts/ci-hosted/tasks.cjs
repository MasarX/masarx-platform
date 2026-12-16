'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { run: checked, retry } = require('./process.cjs');

const root = process.cwd();
const appSpeedConfig = 'scripts/ci-hosted/playwright.app-speed.config.cjs';
const browserSuites = {
  'landing-e2e': 'scripts/ci-hosted/playwright.landing.config.cjs',
  'console-a11y': 'scripts/ci-hosted/playwright.console-a11y.config.cjs',
  'console-seed': 'scripts/ci-hosted/playwright.console-seed.config.cjs',
};
const exists = file => fs.existsSync(path.join(root, file));
const read = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
const nextApps = () => !exists('apps') ? [] : fs.readdirSync('apps').filter(name => {
  const file = `apps/${name}/package.json`;
  return exists(file) && Boolean(read(file).dependencies?.next || read(file).devDependencies?.next);
});
function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit', env: process.env });
  if (result.error || result.status !== 0) throw new Error(`${command} failed`);
}
function listPlaywrightReport(config, { filters = [], cwd = root, env } = {}) {
  const cli = require.resolve('@playwright/test/cli');
  return JSON.parse(execFileSync(process.execPath, [cli, 'test', '-c', config, '--list', '--reporter=json', ...filters], {
    cwd, env, encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  }));
}
async function runLandingE2e() {
  // Leave time to report a Playwright deadline and stop its process group before Actions cancels the step.
  await checked(process.execPath, [require.resolve('@playwright/test/cli'), 'test', '-c',
    browserSuites['landing-e2e']], { timeout: 165_000 });
}
function npmScript(name, prefix) {
  const manifest = prefix ? read(`${prefix}/package.json`) : read('package.json');
  if (!manifest.scripts?.[name]) throw new Error(`Missing script ${prefix || '.'}:${name}`);
  run('npm', [...(prefix ? ['--prefix', prefix] : []), 'run', name]);
}
function appSpeed(app) {
  process.env.SPEED_APP = app;
  run(process.execPath, [require.resolve('@playwright/test/cli'), 'test',
    '-c', appSpeedConfig]);
}
function detect(subject) {
  let present;
  if (subject === 'database') present = exists('supabase/migrations');
  else if (subject === 'unit' || subject === 'ui') present = exists(`tests/${subject}`);
  else if (subject === 'lint') present = exists('apps') || exists('packages') || exists('supabase/migrations');
  else if (subject === 'typecheck') present = nextApps().length > 0 || exists('apps/fieldops/tsconfig.json');
  else if (subject === 'landing') present = exists('scripts/frontend/build-landing.js');
  else if (subject.startsWith('apps/')) present = exists(`${subject}/package.json`);
  else throw new Error('Unknown subject');
  const result = present ? 'present' : 'skipped-by-design: subject absent';
  console.log(`${subject}: ${result}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `present=${present}\n`);
}
function installedNpmVersion() {
  const result = spawnSync('npm', ['--version'], { encoding: 'utf8', env: process.env, windowsHide: true });
  return result.error || result.status !== 0 ? null : result.stdout.trim();
}
async function install(checked, cachedWorkspace = false, { currentNpmVersion = installedNpmVersion, cwd = root } = {}) {
  const manager = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')).packageManager;
  if (!/^npm@\d+\.\d+\.\d+$/.test(manager || '')) throw new Error('Exact npm packageManager required');
  if (`npm@${currentNpmVersion() || ''}` !== manager) {
    await retry('npm version installation', () => checked('npm', ['install', '--global', manager, '--ignore-scripts', '--no-audit', '--no-fund']));
  }
  if (cachedWorkspace) {
    if (!fs.existsSync(path.join(cwd, 'node_modules/.package-lock.json'))) throw new Error('Restored npm workspace is incomplete');
    return;
  }
  // Bump the ci-workspace-dependencies-v1 prefix in .github/actions/ci-workspace-dependencies/action.yml if npm ci flags change.
  return retry('npm ci', () => checked('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund']));
}

// The installer snapshots these relative paths for use across linked worktrees.
const lintApps = ['console', 'portal'];
const sourcePattern = /\.[cm]?[jt]sx?$/;
function sourceLintScopes() {
  const { sourceDir } = require('./console-v2-format.cjs');
  return {
    next: { roots: lintApps.map(name => `apps/${name}`), cwd: '.', overrideConfigFile: 'eslint.config.mjs' },
    consoleV2: { roots: [sourceDir], cwd: path.posix.dirname(sourceDir), overrideConfigFile: 'eslint.config.js' },
  };
}

async function lintSource(files, { cwd, overrideConfigFile }, fix = false) {
  if (!files.length) return;
  const { ESLint } = require('eslint');
  const eslint = new ESLint({
    cwd: path.resolve(cwd), overrideConfigFile, fix, globInputPaths: false, warnIgnored: false,
  });
  const results = await eslint.lintFiles(files);
  if (fix) await ESLint.outputFixes(results);
  const formatter = await eslint.loadFormatter();
  const output = await formatter.format(results);
  if (output) console.log(output);
  if (results.some(result => result.errorCount)) process.exitCode = 1;
}

async function source(args) {
  const { values: { base, head, app, all, lint, format, fix, write } } = require('node:util').parseArgs({
    args,
    options: {
      base: { type: 'string' }, head: { type: 'string' }, app: { type: 'string' },
      all: { type: 'boolean' }, lint: { type: 'boolean' }, format: { type: 'boolean' },
      fix: { type: 'boolean' }, write: { type: 'boolean' },
    },
  });
  if (process.env.CI === 'true' && (fix || write)) throw new Error('--fix and --write are disabled in CI');
  if (app !== undefined && ![...lintApps, 'console-v2'].includes(app)) throw new Error(`Unknown app: ${app}`);
  process.chdir(path.resolve(__dirname, '../..'));
  const formatter = require('./console-v2-format.cjs');
  const { next, consoleV2 } = sourceLintScopes();
  const { roots, overrideConfigFile: eslintConfig } = next;
  if (base && head && !app && !all && !lint && !format && !fix && !write) {
    try {
      formatter.checkDiff(base, head);
    } catch (error) {
      // Still report lint failures on mixed-app PRs.
      console.error(error.message);
      process.exitCode = 1;
    }
    const { files } = formatter.changedFiles(base, head, [...roots, eslintConfig]);
    if (!fs.existsSync(eslintConfig)) throw new Error(`Missing ${eslintConfig}`);
    return lintSource(files.includes(eslintConfig) ? roots : files.filter(file => sourcePattern.test(file)), next);
  }
  if (!all || base !== undefined || head !== undefined || Boolean(lint) === Boolean(format)
    || (fix && !lint) || (write && !format)) {
    throw new Error('Expected --base <ref> --head <ref>, --lint --all [--fix] or --format --all [--write]');
  }
  if (format) {
    if (app && app !== 'console-v2') throw new Error('Only console-v2 supports --format');
    return write ? formatter.formatAll({ write }) : formatter.checkAll();
  }
  if (app !== 'console-v2') await lintSource(app ? [`apps/${app}`] : roots, next, fix);
  if (!app || app === 'console-v2') await lintSource(consoleV2.roots.map(dir => path.resolve(dir)), consoleV2, fix);
}

async function main() {
  const [command, subject] = process.argv.slice(2);
  if (command === 'source') return source(process.argv.slice(3));
  if (command === 'detect') return detect(subject);
  if (command === 'install') return install(checked, subject === 'cached-workspace');
  if (command === 'lint') {
    for (const name of ['lint:docs:ssot', 'lint:frontend', 'lint:commands', 'lint:structure', 'lint:ingress-worker', 'lint:ci:action-pins']) {
      npmScript(name);
    }
    if (exists('apps/console-v2/package.json')) npmScript('lint:component-timeouts', 'apps/console-v2');
    if (exists('supabase/migrations')) {
      process.env.MIGRATION_FIXTURE_GUARD_MODE = 'full';
      npmScript('lint:db:fixtures');
      npmScript('lint:db:managed-grants');
    }
    return;
  }
  if (command === 'typecheck') {
    if (!subject) throw new Error('Typecheck app is required');
    if (subject === 'apps/fieldops') return npmScript('typecheck:fieldops');
    // Console V2 is a Vite app, so it has its own tsc script rather than the Next typegen path.
    if (subject === 'apps/console-v2') {
      // src/routeTree.gen.ts is gitignored and written by the Vite router plugin, so generate it before tsc.
      // The plugin options in vite.config.ts are the generator defaults, so getConfig({}) matches them.
      const appRoot = path.resolve(subject);
      const { Generator, getConfig } = require(require.resolve('@tanstack/router-generator', { paths: [appRoot] }));
      await new Generator({ config: getConfig({}, appRoot), root: appRoot }).run();
      return npmScript('typecheck', subject);
    }
    if (!nextApps().some(app => `apps/${app}` === subject)) throw new Error('Typecheck subject must be a Next app');
    for (const app of nextApps().filter(app => `apps/${app}` === subject)) {
      const dir = `apps/${app}`;
      if (!exists(`${dir}/tsconfig.json`)) throw new Error(`Missing ${dir}/tsconfig.json`);
      // Resolve each app's Next/TS installation, including nested workspace versions.
      const next = require.resolve('next/dist/bin/next', { paths: [path.resolve(dir)] });
      const tsc = require.resolve('typescript/bin/tsc', { paths: [path.resolve(dir)] });
      for (const args of [[next, 'typegen'], [tsc, '--noEmit']]) {
        const result = spawnSync(process.execPath, args, { cwd: dir, stdio: 'inherit', env: process.env });
        if (result.error || result.status !== 0) throw new Error(`Typecheck failed: ${dir}`);
      }
    }
    return;
  }
  if (command === 'build') {
    if (subject === 'landing') return npmScript('build:landing');
    if (!nextApps().some(app => `apps/${app}` === subject)) throw new Error('Build subject must be a Next app');
    const measurePortal = subject === 'apps/portal' && process.env.CI_PORTAL_SPEED === '1';
    if (measurePortal && process.env.NEXT_PUBLIC_SUPABASE_URL !== 'http://127.0.0.1:54321') {
      throw new Error('Portal speed check requires the loopback fixture');
    }
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = crypto.randomBytes(32).toString('hex');
    npmScript('build', subject);
    if (measurePortal) appSpeed('portal');
    return;
  }
  if (command === 'console-v2-speed') {
    process.env.VITE_USE_SEED = 'true';
    npmScript('build', 'apps/console-v2');
    return appSpeed('console-v2');
  }
  if (command === 'landing-e2e') return runLandingE2e();
  if (command === 'browser-install' || browserSuites[command]) {
    const args = command === 'browser-install' ? ['install', '--with-deps', 'chromium']
      : ['test', '-c', browserSuites[command]];
    return run(process.execPath, [require.resolve('@playwright/test/cli'), ...args]);
  }
  if (command === 'visual' || command === 'visual-preflight') {
    for (const file of [
      'tests/e2e/console-visual.spec.ts', 'tests/e2e/portal-visual.spec.ts',
      'tests/e2e/utils/visual.ts', 'tests/ui/visual-snapshot-locale.test.ts',
      'tests/unit/e2e/visual-navigation-readiness.test.js',
      'playwright.hosted-visual.config.ts',
    ]) if (!exists(file)) throw new Error(`Visual prerequisite missing: ${file}`);
    if (command === 'visual-preflight') return;
    // The dedicated config must own its local servers/fixtures and deny external network.
    run(process.execPath, [require.resolve('@playwright/test/cli'), 'test',
      '-c', 'playwright.hosted-visual.config.ts', '--update-snapshots', '--workers=2', '--retries=0',
      'tests/e2e/console-visual.spec.ts', 'tests/e2e/portal-visual.spec.ts']);
    const snapshots = fs.globSync('tests/e2e/**/*-snapshots/*.png');
    const bytes = snapshots.reduce((sum, file) => sum + fs.statSync(file).size, 0);
    if (!snapshots.length || bytes > 64 * 1024 * 1024) throw new Error('Visual artifact must contain PNG baselines and stay below 64 MiB');
    return;
  }
  throw new Error('Unknown command');
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { sourceLintScopes, sourcePattern, nextApps, detect, install, browserSuites, appSpeedConfig, runLandingE2e, listPlaywrightReport };
