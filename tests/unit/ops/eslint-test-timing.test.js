const { execFileSync } = require('node:child_process');
const path = require('node:path');

const WAIT = 'Wait for observable state';
const TIMER = 'Await the operation or observable state';
const COUNT = 'Use a retrying assertion';
const probes = [
  ['tests/ui/probe.test.tsx', 'await page.waitForTimeout(50);', WAIT],
  ['apps/example/e2e/probe.spec.ts', 'await page["waitForTimeout"](50);', WAIT],
  ['apps/example/tests/probe.test.ts', 'await waitForTimeout(50);', WAIT],
  ['tests/unit/probe.test.js', 'await new Promise(resolve => setTimeout(resolve, 10)); expect(value).toBe(1);', TIMER],
  ['tests/integration/probe.test.js', 'await sleep(10); expect(value).toBe(1);', TIMER],
  ['apps/console-v2/src/probe.test.ts', 'const settle = () => new Promise(resolve => setTimeout(resolve, 10)); await settle();', TIMER],
  ['tests/e2e/probe.spec.ts', 'expect(await locator.count()).toBe(1);', COUNT],
  ['tests/e2e/probe.spec.ts', 'const count = await locator.count(); expect(count).toBeGreaterThan(3);', COUNT],
  ['tests/e2e/probe.spec.ts', 'await other.waitFor(); expect(await locator.count()).toBe(1);', COUNT],
  ['tests/e2e/probe.spec.ts', 'await expect(locator).toHaveCount(1);', null],
  ['tests/e2e/probe.spec.ts', 'await expect(locator.nth(3)).toBeAttached();', null],
  ['tests/e2e/probe.spec.ts', 'await expect.poll(async () => await locator.count()).toBeGreaterThan(3);', null],
  ['tests/e2e/probe.spec.ts', 'await locator.first().waitFor(); const count = await locator.count(); return count;', null],
  ['tests/e2e/probe.spec.ts', [
    'await locator.first().waitFor();',
    'const count = await locator.count();',
    '// eslint-disable-next-line no-restricted-syntax -- The retrying wait proves the same collection has a row.',
    'expect(count).toBeGreaterThan(0);',
  ].join('\n'), null],
  ['tests/unit/probe.test.js', 'jest.setTimeout(1000); await jest.advanceTimersByTimeAsync(50);', null],
];

test('test timing lint rejects fixed waits and one-shot counts and accepts retrying checks', () => {
  const script = `
    import { ESLint } from 'eslint';
    const eslint = new ESLint({ overrideConfigFile: 'config/tooling/eslint.test-timing.mjs' });
    const results = [];
    for (const [filePath, code] of ${JSON.stringify(probes)}) {
      const [result] = await eslint.lintText('async function probe() {\\n' + code + '\\n}', { filePath });
      results.push(result.messages.map(({ ruleId, message }) => [ruleId, message]));
    }
    console.log(JSON.stringify(results));
  `;
  const observed = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: path.resolve(__dirname, '../../..'),
    encoding: 'utf8',
    timeout: 30000,
  }));

  expect(observed).toEqual(probes.map(([, , message]) => (
    message ? [['no-restricted-syntax', expect.stringContaining(message)]] : []
  )));
}, 35000);
