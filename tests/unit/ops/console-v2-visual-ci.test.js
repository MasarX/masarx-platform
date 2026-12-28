'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const yaml = require('yaml');
const { selectConsoleV2Visual, selectWithTia } = require('../../../scripts/ci-hosted/changes.cjs');
const { visualDockerArgs, visualImage } = require('../../../scripts/ci-hosted/tasks.cjs');

const root = path.resolve(__dirname, '../../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const workflow = yaml.parse(read('.github/workflows/public-ci.yml'));
const compare = workflow.jobs['console-v2-visual'];
const regenerate = workflow.jobs['visual-baselines'];
const workspace = 'apps/console-v2';
const snapshotDir = workspace + '/tests/visual/core-screens.spec.ts-snapshots';
const uploadArtifact = 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9';

function coreScreens() {
  const source = read(workspace + '/tests/a11y/core-screens.ts');
  const list = source.slice(source.indexOf('export const CORE_SCREENS'), source.indexOf('];'));
  return [...list.matchAll(/\['([^']+)', '([^']+)'\]/g)].map(([, name]) => name);
}

test('pins the visual runner image to the lockfile Playwright version by digest', () => {
  const lock = JSON.parse(read('package-lock.json'));
  const version = lock.packages['node_modules/@playwright/test'].version;
  expect(visualImage).toMatch(new RegExp(`^mcr\\.microsoft\\.com/playwright:v${version.replaceAll('.', '\\.')}-noble@sha256:[a-f0-9]{64}$`));
});

test('runs the workspace visual scripts in the pinned image and resolves a linked install', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'visual-docker-')));
  try {
    const checkout = path.join(dir, 'checkout');
    const sharedCheckout = path.join(dir, 'shared');
    const shared = path.join(sharedCheckout, 'node_modules');
    fs.mkdirSync(path.join(checkout, 'node_modules'), { recursive: true });
    fs.mkdirSync(shared, { recursive: true });
    const env = { CI: 'true', PLAYWRIGHT_JSON_OUTPUT_NAME: '/report.json', UNRELATED_TOKEN: 'never-forwarded' };
    const head = ['run', '--rm', '--init', '--ipc=host', '--user', '1001:127',
      '--env', 'HOME=/tmp', '--env', 'CI', '--env', 'PLAYWRIGHT_JSON_OUTPUT_NAME', '--volume', `${checkout}:${checkout}`];
    const tail = ['--workdir', checkout, visualImage, 'npm', '--prefix', workspace, 'run', 'test:visual', '--', '--retries=0'];
    const args = () => visualDockerArgs('test:visual', ['--retries=0'], { cwd: checkout, env, uid: 1001, gid: 127 });
    // CI installs inside the checkout, so the checkout mount is the only one.
    expect(args()).toEqual([...head, ...tail]);
    expect(args().join(' ')).not.toContain('never-forwarded');
    // A linked worktree also sees the shared checkout read-only and its install writable.
    fs.rmSync(path.join(checkout, 'node_modules'), { recursive: true });
    fs.symlinkSync(shared, path.join(checkout, 'node_modules'));
    expect(args()).toEqual([...head,
      '--volume', `${sharedCheckout}:${sharedCheckout}:ro`, '--volume', `${shared}:${shared}`, ...tail]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Hosted nightly runs add scripts/ci/nightly-browser-reporter.cjs, which appends each outcome to this file.
function nightlyVisualArgs(checkout, extra = {}) {
  const env = {
    CI: 'true', NIGHTLY_BROWSER_SUITE: 'Console V2 visual',
    PLAYWRIGHT_JSON_OUTPUT_NAME: path.join(checkout, 'ci-reports/console-v2-visual.json'),
    NIGHTLY_OUTCOMES_FILE: path.join(checkout, 'ci-reports/nightly-extended/outcomes.jsonl'), ...extra,
  };
  return visualDockerArgs('test:visual', [], { cwd: checkout, env, uid: 1001, gid: 127 });
}
// The environment the container process sees: the image's HOME override plus each forwarded host value.
function containerEnv(args, hostEnv) {
  const env = {};
  args.forEach((arg, index) => {
    if (arg !== '--env') return;
    const [name, ...value] = args[index + 1].split('=');
    env[name] = value.length ? value.join('=') : hostEnv[name];
  });
  return env;
}
function runReporter(env) {
  const reporter = path.join(root, 'scripts/ci/nightly-browser-reporter.cjs');
  const spec = path.join(root, workspace, 'tests/visual/core-screens.spec.ts');
  const script = `
    const Reporter = require(${JSON.stringify(reporter)});
    const file = { type: 'file', location: { file: ${JSON.stringify(spec)} } };
    const describe = { parent: file, project: () => ({ name: 'chromium' }) };
    const test = { parent: describe, location: { file: ${JSON.stringify(spec)}, line: 1, column: 1 },
      expectedStatus: 'passed', outcome: () => 'expected',
      titlePath: () => ['', 'chromium', 'core-screens.spec.ts', 'light en 1440', 'Dashboard'] };
    const reporter = new Reporter();
    reporter.onBegin({}, { allTests: () => [test] });
    reporter.onTestEnd(test, { status: 'passed', steps: [], attachments: [] });
    reporter.onEnd();
  `;
  return spawnSync(process.execPath, ['-e', script], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
}

test('forwards the nightly outcomes file into the visual container only when the nightly run sets it', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'visual-nightly-')));
  try {
    fs.mkdirSync(path.join(dir, 'node_modules'));
    const args = nightlyVisualArgs(dir);
    const forwarded = args.flatMap((arg, index) => arg === '--env' ? [args[index + 1]] : []);
    expect(forwarded).toEqual(['HOME=/tmp', 'CI', 'PLAYWRIGHT_JSON_OUTPUT_NAME', 'NIGHTLY_BROWSER_SUITE', 'NIGHTLY_OUTCOMES_FILE']);
    // The checkout mounts at its host path and is the workdir, so host paths under it resolve in the container.
    expect(args).toEqual(expect.arrayContaining(['--volume', `${dir}:${dir}`, '--workdir', dir]));
    expect(nightlyVisualArgs(dir, { NIGHTLY_OUTCOMES_FILE: undefined })).not.toContain('NIGHTLY_OUTCOMES_FILE');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lets the nightly browser reporter record a visual outcome with the forwarded environment', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'visual-reporter-')));
  try {
    fs.mkdirSync(path.join(dir, 'node_modules'));
    const outcomes = path.join(dir, 'ci-reports/nightly-extended/outcomes.jsonl');
    fs.mkdirSync(path.dirname(outcomes), { recursive: true });
    const hostEnv = { CI: 'true', NIGHTLY_BROWSER_SUITE: 'Console V2 visual', NIGHTLY_OUTCOMES_FILE: outcomes };
    const forwarded = containerEnv(nightlyVisualArgs(dir, hostEnv), hostEnv);
    expect(forwarded.NIGHTLY_OUTCOMES_FILE).toBe(outcomes);

    const result = runReporter(forwarded);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    const rows = fs.readFileSync(outcomes, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows).toEqual([expect.objectContaining({
      suite: 'Console V2 visual', spec: `${workspace}/tests/visual/core-screens.spec.ts`,
      test: 'light en 1440 › Dashboard', project: 'chromium', status: 'passed', outcome: 'expected', phase: null,
    })]);

    // Without the forwarded file every test end throws, so Playwright fails a run whose screenshots all match.
    const { NIGHTLY_OUTCOMES_FILE: _omitted, ...withoutOutcomes } = forwarded;
    const failed = runReporter(withoutOutcomes);
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toMatch(/TypeError/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('compares strictly: no retries, updates, focus, tolerance or remote fonts', () => {
  const config = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { default: config } = await import('./${workspace}/playwright.visual.config.ts');
    console.log(JSON.stringify(config));
  `], { cwd: root, encoding: 'utf8', timeout: 10000 }));
  const hosted = require('../../../scripts/ci-hosted/playwright.console-hosted.cjs');
  expect(config).toMatchObject({
    forbidOnly: true, retries: 0, updateSnapshots: 'none', workers: 2,
    testDir: './tests/visual', outputDir: './test-results/visual',
    snapshotPathTemplate: '{testDir}/{testFilePath}-snapshots/{arg}{ext}',
    expect: { toHaveScreenshot: { animations: 'disabled', caret: 'hide' } },
  });
  expect(Object.keys(config.expect.toHaveScreenshot).sort()).toEqual(['animations', 'caret']);
  // The hosted seed server and egress guard come unchanged from the shared Console config.
  expect(config.webServer).toEqual(JSON.parse(JSON.stringify(hosted.webServer)));
  expect(config.use).toMatchObject({ ...hosted.use, deviceScaleFactor: 1, reducedMotion: 'reduce', timezoneId: 'UTC' });
  const scripts = JSON.parse(read(workspace + '/package.json')).scripts;
  expect(scripts['test:visual']).toBe('playwright test --config=playwright.visual.config.ts');
  expect(scripts['test:visual:update']).toBe(scripts['test:visual'] + ' --update-snapshots');

  const spec = read(workspace + '/tests/visual/core-screens.spec.ts');
  expect(spec).not.toMatch(/\.(?:only|skip|fixme|fail)\(|test\.slow|maxDiff|threshold/);
  expect(spec).toContain("import { CORE_SCREENS, openScreen } from '../a11y/core-screens';");
  expect(spec).toContain('await page.clock.setFixedTime(new Date(decision_log[0].timestamp));');
});

test('commits one baseline per core screen, locale, theme and viewport within the artifact budget', () => {
  const sizes = { 1440: [1440, 900], 390: [390, 844] };
  const expected = [];
  for (const locale of ['en', 'ar']) for (const theme of ['light', 'dark']) for (const width of Object.keys(sizes)) {
    for (const name of coreScreens()) {
      expected.push(`${theme}-${locale}-${width}--${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.png`);
    }
  }
  const files = fs.readdirSync(path.join(root, snapshotDir)).sort();
  expect(files).toEqual(expected.sort());
  let bytes = 0;
  for (const file of files) {
    const png = fs.readFileSync(path.join(root, snapshotDir, file));
    bytes += png.length;
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    const [width, height] = sizes[file.split('--')[0].split('-')[2]];
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([width, height]);
  }
  expect(bytes).toBeLessThan(64 * 1024 * 1024);
});

test('selects the comparison for Console V2, shared package and global CI inputs only', () => {
  for (const file of [
    'apps/console-v2/src/modules/operate/dispatch.tsx', 'apps/console-v2/playwright.visual.config.ts',
    'packages/ui/src/styles.css', 'packages/config/public-assets.json', 'package-lock.json',
    'scripts/ci-hosted/playwright.console-hosted.cjs', '.github/workflows/public-ci.yml',
  ]) expect([file, selectConsoleV2Visual([file])]).toEqual([file, true]);
  for (const file of ['apps/portal/app/page.tsx', 'supabase/migrations/1_x.sql', 'docs/guides/TESTING_GUIDE.md', 'DESIGN.md']) {
    expect([file, selectConsoleV2Visual([file])]).toEqual([file, false]);
  }
  expect(selectConsoleV2Visual(undefined)).toBe(true);
  for (const event of ['merge_group', 'schedule', 'workflow_dispatch']) expect(selectConsoleV2Visual(['DESIGN.md'], event)).toBe(true);
  expect(selectWithTia(['DESIGN.md'], 'pull_request', { computeTia: false }).console_v2_visual).toBe(false);
});

test('runs the selected comparison after e2e and blocks ci-gate on a mismatch', () => {
  expect(compare.needs).toEqual(['append-only', 'e2e']);
  expect(compare.if).toBe("${{ !inputs.regenerate_visual_baselines && inputs.suites != 'pgtap' && !cancelled() && needs.append-only.result == 'success' && "
    + "(github.event_name != 'pull_request' || needs.append-only.outputs.console_v2_visual != 'false') }}");
  expect(compare['runs-on']).toBe('ubuntu-24.04');
  expect(compare['continue-on-error']).toBeUndefined();
  const run = compare.steps.find(step => step.run === 'node scripts/ci-hosted/tasks.cjs visual-compare');
  expect(run).toMatchObject({ id: 'compare' });
  expect(run.if).toBeUndefined();
  expect(run['continue-on-error']).toBeUndefined();
  expect(run['timeout-minutes']).toBeLessThan(compare['timeout-minutes']);
  for (const step of compare.steps) expect(step.run ?? '').not.toMatch(/\|\| *(?:true|:)|update-snapshots|--retries/);
  expect(workflow.jobs['append-only'].outputs.console_v2_visual).toBe('${{ steps.changes.outputs.console_v2_visual }}');
  expect(workflow.jobs['ci-gate'].needs).toContain('console-v2-visual');
  const upload = compare.steps.at(-2);
  expect(compare.steps.indexOf(upload)).toBeGreaterThan(compare.steps.indexOf(run));
  expect(upload).toMatchObject({
    if: "${{ failure() && steps.compare.outcome == 'failure' }}",
    with: {
      name: 'console-v2-visual-diff-${{ github.run_id }}-${{ github.run_attempt }}',
      path: workspace + '/test-results/visual/**/*.png',
      'retention-days': 7,
      'include-hidden-files': false,
    },
  });
  expect(upload.uses.split(' ')[0]).toBe(uploadArtifact);
});

test('regenerates candidates for Design review only on manual main dispatches', () => {
  expect(regenerate.if).toBe("github.event_name == 'workflow_dispatch' && inputs.regenerate_visual_baselines && inputs.suites != 'pgtap' && github.ref == 'refs/heads/main' && github.event.repository.fork == false");
  const run = regenerate.steps.findIndex(step => step.run === 'node scripts/ci-hosted/tasks.cjs visual');
  const upload = regenerate.steps.findIndex(step => step.name === 'Upload visual-baselines');
  expect(run).toBeGreaterThan(-1);
  expect(upload).toBeGreaterThan(run);
  expect(regenerate.steps[upload]).toMatchObject({
    if: 'success()',
    uses: uploadArtifact,
    with: { path: workspace + '/tests/visual/**/*-snapshots/*.png', 'if-no-files-found': 'error', 'retention-days': 1 },
  });
});

test('treats a base selector without the visual gate as selecting the comparison', () => {
  const selectorOutput = 'unit=false\\nui=false\\ntypecheck=false\\nconsole_v2_vitest=false\\ndatabase=false\\n';
  const stubs = [
    "git() { case \"$1\" in rev-parse) echo " + 'a'.repeat(40) + " ;; ls-tree) printf '100644 blob x\\tf\\n' ;; show) echo stub ;; esac; }",
    'node() { printf "$SELECTOR_OUT"; }',
  ].join('\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-selector-'));
  try {
    const changes = workflow.jobs['append-only'].steps.find(step => step.id === 'changes').run;
    const select = extra => {
      const output = path.join(dir, 'output');
      fs.writeFileSync(output, '');
      const result = spawnSync('bash', ['-eo', 'pipefail', '-c', stubs + '\n' + changes], {
        encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: dir, GITHUB_OUTPUT: output, SELECTOR_OUT: selectorOutput + extra },
      });
      return { status: result.status, output: fs.readFileSync(output, 'utf8') };
    };
    expect(select('')).toEqual({
      status: 0,
      output: selectorOutput.replace('database=false\\n', 'console_v2_visual=true\\ndatabase=false\\n').replaceAll('\\n', '\n'),
    });
    expect(select('console_v2_visual=false\\n').output).toContain('console_v2_visual=false\n');
    expect(select('console_v2_visual=false\\nconsole_v2_visual=true\\n').status).not.toBe(0);

    fs.mkdirSync(path.join(dir, 'parents.git'));
    const recompute = workflow.jobs['ci-gate'].steps.find(step => step.name === 'Recompute required jobs from the protected selector').run;
    const replay = selector => spawnSync('bash', ['-eo', 'pipefail', '-c', stubs + '\n' + recompute], {
      encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: dir, GITHUB_WORKSPACE: dir, SELECTOR_OUT: selectorOutput, SELECTOR: JSON.stringify(selector) },
    }).status;
    const selected = { unit: 'false', ui: 'false', typecheck: 'false', console_v2_vitest: 'false', database: 'false' };
    expect(replay({ ...selected, console_v2_visual: 'true' })).toBe(0);
    expect(replay({ ...selected, console_v2_visual: 'false' })).toBe(1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
