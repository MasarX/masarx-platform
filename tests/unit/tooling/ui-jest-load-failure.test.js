const { spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const root = resolve(__dirname, '../../..');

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

    const result = spawnSync(process.execPath, [
      join(root, 'node_modules', 'jest', 'bin', 'jest.js'),
      '--config', 'config/tooling/jest.config.ui.js',
      '--roots', fixture,
      '--runInBand',
      '--runTestsByPath', suitePath,
    ], {
      cwd: root,
      env: { ...process.env, RUNNER_TEMP: fixture, UI_JEST_PROGRESS: '0' },
      encoding: 'utf8',
      timeout: 15000,
      killSignal: 'SIGKILL',
    });

    if (result.error) throw result.error;
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(suiteName);
    expect(result.stderr).toContain(loadError);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}, 20000);
