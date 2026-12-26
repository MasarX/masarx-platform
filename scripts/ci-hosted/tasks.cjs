'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { run: checked, retry } = require('./process.cjs');
const { listPlaywrightReport, runPlaywright } = require('./playwright-terminal.cjs');

const root = process.cwd();
const appSpeedConfig = 'scripts/ci-hosted/playwright.app-speed.config.cjs';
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
function npmScript(name, prefix) {
  const manifest = prefix ? read(`${prefix}/package.json`) : read('package.json');
  if (!manifest.scripts?.[name]) throw new Error(`Missing script ${prefix || '.'}:${name}`);
  run('npm', [...(prefix ? ['--prefix', prefix] : []), 'run', name]);
}
// Console V2 visual baselines render in the Playwright image for the lockfile version, pinned by digest,
// so local, PR, nightly and regeneration runs share one Chromium build, system libraries and font set.
const visualImage = 'mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e4815b5ff11cda4a541946976a4d75be8ad3aa034198628327e1e251067d79e';
const visualWorkspace = 'apps/console-v2';
const visualSnapshots = `${visualWorkspace}/tests/visual/**/*-snapshots/*.png`;
function visualPreflight() {
  const config = `${visualWorkspace}/playwright.visual.config.ts`;
  if (!exists(config)) throw new Error(`Visual prerequisite missing: ${config}`);
  if (!fs.globSync(`${visualWorkspace}/tests/visual/**/*.spec.ts`, { cwd: root }).length) {
    throw new Error(`No Console V2 visual specs under ${visualWorkspace}/tests/visual`);
  }
}
function visualDockerArgs(script, args, { cwd = root, env = process.env, uid = process.getuid?.(), gid = process.getgid?.() } = {}) {
  // A linked worktree may point node_modules at another checkout's install, whose workspace packages
  // link back into that checkout. Mount that checkout read-only at its own path so the links resolve.
  // node_modules stays writable because Vite bundles its config into node_modules/.vite-temp.
  const modules = fs.realpathSync(path.join(cwd, 'node_modules'));
  const shared = path.dirname(modules) === fs.realpathSync(cwd) ? []
    : ['--volume', `${path.dirname(modules)}:${path.dirname(modules)}:ro`, '--volume', `${modules}:${modules}`];
  // The checkout mounts at its host path, so the nightly report and outcome paths under it resolve unchanged.
  const forwarded = ['CI', 'PLAYWRIGHT_JSON_OUTPUT_NAME', 'NIGHTLY_BROWSER_SUITE', 'NIGHTLY_OUTCOMES_FILE']
    .filter(name => env[name] !== undefined);
  return ['run', '--rm', '--init', '--ipc=host',
    ...(uid === undefined ? [] : ['--user', `${uid}:${gid}`]),
    '--env', 'HOME=/tmp', ...forwarded.flatMap(name => ['--env', name]),
    '--volume', `${cwd}:${cwd}`, ...shared, '--workdir', cwd,
    visualImage, 'npm', '--prefix', visualWorkspace, 'run', script, '--', ...args];
}
async function visualRun(script, args) {
  await checked('docker', ['pull', '--quiet', visualImage], { timeout: 300_000 });
  // The config's own seed server and egress guard run inside the container. Keep its default network so
  // Chromium reports online; with only loopback the screens would render their offline state.
  run('docker', visualDockerArgs(script, args));
}
function appSpeed(app) {
  process.env.SPEED_APP = app;
  return runPlaywright(appSpeedConfig);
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
function npmNetworkFailure(error) {
  if (error.failure?.timeout || error.failure?.signal) return false;
  const codes = [...(error.failure?.output || '').matchAll(/^npm (?:error|ERR!) code (\S+)\s*$/gm)];
  if (codes.length !== 1) return false;
  const code = codes[0][1];
  return /^(?:ECONNRESET|ETIMEDOUT|EIDLETIMEOUT|EAI_AGAIN|E5\d\d)$/.test(code) && code;
}
async function install(checked, cachedWorkspace = false, {
  currentNpmVersion = installedNpmVersion, cwd = root, wait, deployTools = false,
} = {}) {
  const policy = { retryable: npmNetworkFailure };
  const manager = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')).packageManager;
  if (!/^npm@\d+\.\d+\.\d+$/.test(manager || '')) throw new Error('Exact npm packageManager required');
  if (`npm@${currentNpmVersion() || ''}` !== manager) {
    await retry('npm version installation', () => checked('npm', ['install', '--global', manager, '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=0']), wait, policy);
  }
  if (deployTools) {
    return retry('deploy tools', () => checked('npm', ['ci', '--prefix', 'tooling/apps/deploy', '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=0']), wait, policy);
  }
  if (cachedWorkspace) {
    if (!fs.existsSync(path.join(cwd, 'node_modules/.package-lock.json'))) throw new Error('Restored npm workspace is incomplete');
    return;
  }
  // Bump the ci-workspace-dependencies-v2 prefix in .github/actions/ci-workspace-dependencies/action.yml if npm ci flags change.
  return retry('npm ci', () => checked('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--fetch-retries=0']), wait, policy);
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

async function lintRegressed(eslint, result, base, strictErrors) {
  const { messages, filePath } = result;
  if (strictErrors && result.errorCount) return true;
  if (!messages.length) return false;
  if (messages.some(m => m.fatal || !m.ruleId)) return true;
  const file = path.relative(process.cwd(), filePath).split(path.sep).join('/');
  const previous = require('./console-v2-format.cjs').baseSource(base, file);
  if (previous === null) return true;
  const [before] = await eslint.lintText(previous, { filePath });
  if (!before || before.messages.some(m => m.fatal)) throw new Error(`Cannot lint base source: ${file}`);
  // A removed warning cannot offset a different rule, a different file or an error.
  const remaining = new Map();
  const key = m => `${m.severity}:${m.ruleId}`;
  for (const m of before.messages) remaining.set(key(m), (remaining.get(key(m)) || 0) + 1);
  for (const m of messages) {
    if (!remaining.get(key(m))) return true;
    remaining.set(key(m), remaining.get(key(m)) - 1);
  }
  return false;
}

async function lintSource(files, { cwd, overrideConfigFile }, { fix = false, base, strictErrors } = {}) {
  if (!files.length) return;
  const { ESLint } = require('eslint');
  const eslint = new ESLint({
    cwd: path.resolve(cwd), overrideConfigFile, fix, globInputPaths: false, warnIgnored: false,
  });
  const results = await eslint.lintFiles(files);
  if (fix) await ESLint.outputFixes(results);
  const formatter = await eslint.loadFormatter();
  const failures = [];
  if (base) {
    for (const result of results) {
      if (await lintRegressed(eslint, result, base, strictErrors)) failures.push(result);
    }
  }
  const output = await formatter.format(base ? failures : results);
  if (output) console.log(output);
  if (base ? failures.length : results.some(result => result.errorCount)) process.exitCode = 1;
}

async function lintDiff(baseRef, head, next, consoleV2) {
  const { changedFiles } = require('./console-v2-format.cjs');
  const fieldops = { ...next, roots: ['apps/fieldops'] };
  const v2Config = path.posix.join(consoleV2.cwd, consoleV2.overrideConfigFile);
  const scopes = [
    [next, sourcePattern, [next.overrideConfigFile]],
    [consoleV2, sourcePattern, [v2Config, `${consoleV2.cwd}/eslint.component-timeouts.config.js`, `${consoleV2.cwd}/eslint-rules`]],
    // The root config already composes the token plugin with the TypeScript parser.
    [fieldops, /\.tsx$/, [next.overrideConfigFile, 'config/tooling/eslint.fieldops.js', 'config/tooling/eslint-plugin-fieldops']],
  ];
  for (const [scope, pattern, inputs] of scopes) {
    if (!fs.existsSync(inputs[0])) throw new Error(`Missing ${inputs[0]}`);
    const { base, files, full } = changedFiles(baseRef, head, scope.roots, inputs);
    // Preserve Next's directory walk on config changes, including extensions enabled by the new config.
    const targets = full && scope === next ? scope.roots : files.filter(file => pattern.test(file));
    await lintSource(targets.map(file => path.resolve(file)), scope, { base, strictErrors: scope === next });
  }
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
  const { roots } = next;
  if (base && head && !app && !all && !lint && !format && !fix && !write) {
    try {
      formatter.checkDiff(base, head);
    } catch (error) {
      // Still report lint failures on mixed-app PRs.
      console.error(error.message);
      process.exitCode = 1;
    }
    return lintDiff(base, head, next, consoleV2);
  }
  if (!all || base !== undefined || head !== undefined || Boolean(lint) === Boolean(format)
    || (fix && !lint) || (write && !format)) {
    throw new Error('Expected --base <ref> --head <ref>, --lint --all [--fix] or --format --all [--write]');
  }
  if (format) {
    if (app && app !== 'console-v2') throw new Error('Only console-v2 supports --format');
    return write ? formatter.formatAll({ write }) : formatter.checkAll();
  }
  if (app !== 'console-v2') await lintSource(app ? [`apps/${app}`] : roots, next, { fix });
  if (!app || app === 'console-v2') await lintSource(consoleV2.roots.map(dir => path.resolve(dir)), consoleV2, { fix });
}

async function main() {
  const [command, subject] = process.argv.slice(2);
  if (command === 'source') return source(process.argv.slice(3));
  if (command === 'detect') return detect(subject);
  if (command === 'install') return install(checked, subject === 'cached-workspace', { deployTools: subject === 'deploy-tools' });
  if (command === 'lint') {
    npmScript('lint:ci:artifact-governance');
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
    if (measurePortal) await appSpeed('portal');
    return;
  }
  if (command === 'console-v2-speed') {
    process.env.VITE_USE_SEED = 'true';
    npmScript('build', 'apps/console-v2');
    return appSpeed('console-v2');
  }
  if (command === 'browser-install') {
    return run(process.execPath, [require.resolve('@playwright/test/cli'), 'install', '--with-deps', 'chromium']);
  }
  if (command === 'visual' || command === 'visual-compare' || command === 'visual-preflight') {
    visualPreflight();
    if (command === 'visual-preflight') return;
    const update = command === 'visual';
    await visualRun(update ? 'test:visual:update' : 'test:visual', process.argv.slice(3));
    if (!update) return;
    const snapshots = fs.globSync(visualSnapshots, { cwd: root });
    const bytes = snapshots.reduce((sum, file) => sum + fs.statSync(path.join(root, file)).size, 0);
    if (!snapshots.length || bytes > 64 * 1024 * 1024) throw new Error('Visual artifact must contain PNG baselines and stay below 64 MiB');
    return;
  }
  throw new Error('Unknown command');
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { sourceLintScopes, sourcePattern, nextApps, detect, install, appSpeedConfig, listPlaywrightReport, visualImage, visualDockerArgs };
