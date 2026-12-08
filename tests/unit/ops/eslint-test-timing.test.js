const { execFileSync } = require('node:child_process');
const path = require('node:path');

const WAIT = 'Wait for observable state';
const TIMER = 'Await the operation or observable state';
const COUNT = 'Use a retrying assertion';
const REASON = 'Give a specific reason';
const JEST_RETRY = 'Jest tests run once';
const PLAYWRIGHT_RETRY = 'Playwright tests run once';
const fakeSocketTimer = [
  'jest.useFakeTimers();',
  'try {',
  '  socket.setTimeout = (delay) => {',
  '    setTimeout(() => socket.emit("timeout"), delay);',
  '    return socket;',
  '  };',
  '  jest.advanceTimersByTime(50);',
  '} finally {',
  '  jest.useRealTimers();',
  '}',
].join('\n');

const probes = [
  ['tests/ui/probe.test.tsx', 'await page.waitForTimeout(50);', WAIT],
  ['apps/example/e2e/probe.spec.ts', 'await page["waitForTimeout"](50);', WAIT],
  ['apps/example/tests/probe.test.ts', 'await waitForTimeout(50);', WAIT],
  ['tests/unit/probe.test.js', 'await new Promise(resolve => setTimeout(resolve, 10)); expect(value).toBe(1);', TIMER],
  ['tests/integration/probe.test.js', 'await sleep(10); expect(value).toBe(1);', TIMER],
  ['tests/unit/probe.test.js', 'await delay(25);', TIMER],
  ['tests/unit/probe.test.js', '// eslint-disable-next-line no-restricted-syntax\nawait delay(25);', REASON],
  ['tests/unit/probe.test.js', '// eslint-disable-next-line no-restricted-syntax -- Intentional.\nawait delay(25);', REASON],
  ['tests/integration/probe.test.js', [
    'const deadline = Date.now() + 1000;',
    'let blocked = false;',
    'while (!blocked && Date.now() < deadline) {',
    '  blocked = await readLockState();',
    '  // eslint-disable-next-line no-restricted-syntax -- Pace the poll until the lock is observed or the deadline expires.',
    '  if (!blocked) await delay(25);',
    '}',
  ].join('\n'), null],
  ['tests/integration/probe.test.js', 'while (!await readLockState()) await delay(25);', TIMER],
  ['tests/unit/probe.test.js', [
    'const setTimeout = socket.setTimeout.bind(socket);',
    'await connectRecorded;',
    '// eslint-disable-next-line no-restricted-syntax -- Arm the socket response deadline after CONNECT is recorded.',
    'setTimeout(timeoutMs);',
  ].join('\n'), null],
  ['tests/unit/probe.test.js', fakeSocketTimer, null],
  ['tests/unit/probe.test.js', fakeSocketTimer.replace('jest.advanceTimersByTime(50);', ''), TIMER],
  ['tests/unit/probe.test.js', fakeSocketTimer.replace('jest.useFakeTimers();', ''), TIMER],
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
  ['tests/unit/probe.test.js', 'jest["retryTimes"](2);', JEST_RETRY],
  ['tests/e2e/probe.spec.ts', 'test.describe.configure({ retries: 1 });', PLAYWRIGHT_RETRY],
  ['tests/e2e/probe.spec.ts', 'test.describe.configure({ retries: 0, mode: "parallel" });', null],
];

test('test timing lint rejects fixed waits and one-shot counts and accepts retrying checks', () => {
  const script = `
    import { ESLint } from 'eslint';
    import { requireTimingReasons } from './config/lint/eslint-test-timing.mjs';
    const eslint = new ESLint({ overrideConfigFile: 'config/lint/eslint-test-timing.mjs' });
    const results = [];
    for (const [filePath, code] of ${JSON.stringify(probes)}) {
      const [result] = requireTimingReasons(await eslint.lintText('async function probe() {\\n' + code + '\\n}', { filePath }));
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
