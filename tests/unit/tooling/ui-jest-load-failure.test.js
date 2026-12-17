const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, relative, resolve, sep } = require('node:path');

const root = resolve(__dirname, '../../..');

function runUiJest(fixture, suitePath, progress, ...args) {
  const result = spawnSync(process.execPath, [
    join(root, 'node_modules', 'jest', 'bin', 'jest.js'),
    '--config', join(root, 'config/tooling/jest.config.ui.js'),
    '--roots', fixture,
    '--runInBand', ...args,
    '--runTestsByPath', suitePath,
  ], {
    cwd: fixture,
    env: { ...process.env, JEST_CACHE_DIR: join(fixture, 'cache'), UI_JEST_PROGRESS: progress },
    encoding: 'utf8',
    timeout: 15000,
    killSignal: 'SIGKILL',
  });
  if (result.error) throw result.error;
  return result;
}

test('Jest discovery drops UI progress without changing the execution environment', () => {
  const env = Object.freeze({ UI_JEST_PROGRESS: '1', JEST_SHARD: '1/2' });
  const spawn = jest.spyOn(require('node:child_process'), 'spawnSync').mockReturnValue({ status: 0, stdout: '{}' });
  try {
    jest.isolateModules(() => {
      require('../../../scripts/ci-hosted/jest.cjs').discoverJest('test:ui', 'ui', env);
    });
    expect(spawn.mock.calls[0][2].env).toStrictEqual({ JEST_SHARD: '1/2' });
  } finally {
    spawn.mockRestore();
  }
});

test('Ui Jest records only execution when the base guard enables progress during discovery', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'ui-jest-progress-'));
  const suite = join(fixture, 'tests', 'ui', 'progress.test.ts');
  const progress = join(fixture, 'ci-reports', 'ui-progress.jsonl');
  function run(...args) {
    const result = runUiJest(fixture, suite, '1', '--json', ...args);
    if (result.status !== 0) throw new Error(result.stderr);
    return JSON.parse(result.stdout);
  }
  try {
    mkdirSync(join(fixture, 'tests', 'ui'), { recursive: true });
    writeFileSync(suite, "test('executes', () => expect(true).toBe(true));\n");
    const discovery = run('--testRunner=' + join(root, 'scripts/ci-hosted/jest-discovery.cjs'));
    expect(discovery.numPendingTests).toBe(1);
    expect(existsSync(progress)).toBe(false);
    expect(run().numPassedTests).toBe(1);
    const file = relative(root, suite).split(sep).join('/');
    expect(readFileSync(progress, 'utf8').trim().split('\n').map(JSON.parse)).toEqual([
      { file, status: 'started' }, { file, status: 'finished' },
    ]);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('Ui Jest exits and names a suite that throws while loading with live message listeners', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'ui-jest-load-failure-'));
  try {
    const suiteDirectory = join(fixture, 'tests', 'ui');
    const suiteName = 'load-failure.test.ts';
    const suitePath = join(suiteDirectory, suiteName);
    const loadError = 'Intentional UI suite load failure';
    mkdirSync(suiteDirectory, { recursive: true });
    writeFileSync(suitePath, [
      'const { port1, port2 } = new MessageChannel();',
      'port1.onmessage = () => {};',
      'port2.addEventListener("message", () => {});',
      `throw new Error(${JSON.stringify(loadError)});`,
    ].join('\n'));

    const result = runUiJest(fixture, suitePath, '0');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(suiteName);
    expect(result.stderr).toContain(loadError);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}, 20000);
