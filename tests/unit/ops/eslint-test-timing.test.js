const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { nativeViolations, timingCandidate } = require('../../../config/lint/test-timing.cjs');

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

const indirect = 'timing/no-indirect-wait';
const direct = 'no-restricted-syntax';
const timingCases = [
  ['timer alias with a neutral name', 'const arm = setTimeout; new Promise(r => arm(r, 100));', TIMER, indirect],
  ['timer alias named delay', 'const delay = setTimeout; new Promise(r => delay(r, 100));', TIMER, direct],
  ['global promise wrapper', 'new Promise(r => globalThis.setTimeout(r, 10));', TIMER, direct],
  ['window promise wrapper', 'new Promise(r => window.setTimeout(r, 10));', TIMER, direct],
  ['named timer import', 'import { setTimeout as nap } from "timers/promises"; await nap(20);', TIMER, indirect],
  ['namespace timer import', 'import * as clock from "node:timers/promises"; await clock.setTimeout(20);', TIMER, indirect],
  ['destructured require', 'const { setTimeout: nap } = require("node:timers/promises"); await nap(10);', TIMER, indirect],
  ['dynamic timer import', 'const clock = await import("timers/promises"); await clock.setTimeout(20);', TIMER, indirect],
  ['scheduler wait', 'await scheduler.wait(15);', TIMER, direct],
  ['renamed scheduler', 'import { scheduler as clock } from "node:timers/promises"; await clock.wait(50);', TIMER, indirect],
  ['blocking Atomics wait', 'Atomics.wait(view, 0, 0, 100);', TIMER, direct],
  ['wrapped helper', 'const arm = window.setTimeout; function settleUI() { return new Promise(r => arm(r, 10)); } await settleUI();', TIMER, indirect],
  ['helper namespace', 'await helpers.sleep(25);', TIMER, indirect],
  ['numeric wait', 'await wait(25);', TIMER, direct],
  ['bound Playwright method', 'const nap = page.waitForTimeout.bind(page); await nap(10);', WAIT, indirect],
  ['explicit browser receiver', 'page.waitForTimeout.call(page, 10);', WAIT, indirect],
  ['destructured Playwright method', 'const { waitForTimeout: nap } = page; await nap(10);', WAIT, indirect],
  ['chained browser alias', 'const first = page["waitForTimeout"]; const second = first; await second(1);', WAIT, indirect],
  ['suppressed Playwright call', '// eslint-disable-next-line no-restricted-syntax -- Wait for capture.\nawait page.waitForTimeout(1);', WAIT, direct],
  ['inline unicode-escaped rule off', '/* eslint "no-restricted-synta\\u0078": "off" */\nawait page.waitForTimeout(1000);', WAIT, direct],
  ['inline rule off after single-quote regex', "const r = /'/; /* eslint no-restricted-syntax: off */ const s = '';\nawait page.waitForTimeout(1000);", WAIT, direct],
  ['inline indirect rule off after backtick regex', 'const r = /`/; /* eslint timing/no-indirect-wait: 0 */\nconst s = `x`;\nconst nap = page.waitForTimeout.bind(page); await nap(1000);', WAIT, indirect],
  ['inline rule reconfigured to unrelated selector', '/* eslint no-restricted-syntax: ["error", "WithStatement"] */\nawait page.waitForTimeout(1000);', WAIT, direct],
  ['inline rule downgraded to warn', '/* eslint no-restricted-syntax: "warn" */\nawait page.waitForTimeout(1000);', WAIT, direct],
  ['inline rule downgraded to 1 on timer', '/* eslint no-restricted-syntax: 1 */\nawait new Promise(r => setTimeout(r, 100));', TIMER, direct],
  ['inline indirect rule downgraded to warn', '/* eslint timing/no-indirect-wait: "warn" */\nconst nap = page.waitForTimeout.bind(page); await nap(1000);', WAIT, indirect],
  ['inline indirect rule downgraded to 1 on timer alias', '/* eslint timing/no-indirect-wait: 1 */\nconst arm = setTimeout; new Promise(r => arm(r, 100));', TIMER, indirect],
  ['inline indirect rule off on timer alias', '/* eslint timing/no-indirect-wait: "off" */\nconst arm = setTimeout; new Promise(r => arm(r, 100));', TIMER, indirect],
  ['unreasoned alias suppression', 'const arm = setTimeout;\n// eslint-disable-next-line timing/no-indirect-wait\narm(resolve, 5);', REASON, indirect],
  ['diagnostic deadline', 'const arm = setTimeout;\n// eslint-disable-next-line timing/no-indirect-wait -- Bound hierarchy diagnostic capture.\narm(() => reject(Error("deadline")), 100);'],
  ['controlled clocks', 'jest.advanceTimersByTime(100); vi.advanceTimersByTime(100);'],
  ['observable polling', 'await expect.poll(readStatus, { timeout: 500 }).toBe("ready");'],
  ['condition wait', 'await waitFor(() => expect(readStatus()).toBe("ready"), { timeout: 500 });'],
  ['runner deadlines', 'jest.setTimeout(500); test.setTimeout(500);'],
  ['shadowed alias', 'const arm = setTimeout; function run(arm) { arm(1); }'],
  ['non-sleep timer import', 'import { setImmediate as flush } from "node:timers/promises"; await flush();'],
];

let observed;
beforeAll(() => {
  const inputs = [
    ...probes.map(([file, code]) => [file, `async function probe() {\n${code}\n}`]),
    ...timingCases.map(([, code]) => ['tests/fieldops-e2e/helpers/probe.ts', code]),
  ];
  const script = `
    import { createTimingLinters, requireTimingReasons, timingLintOptions } from './config/lint/eslint-test-timing.mjs';
    const { normal, strict } = createTimingLinters(process.cwd());
    const results = [];
    for (const [filePath, code] of ${JSON.stringify(inputs)}) {
      const [normalResult, strictResult] = await Promise.all([
        normal.lintText(code, { filePath }),
        strict.lintText(code, { filePath }),
      ]);
      const [result] = requireTimingReasons(normalResult, strictResult);
      results.push({
        errorCount: result.errorCount,
        messages: result.messages.map(({ ruleId, message, severity }) => [ruleId, message, severity]),
      });
    }
    console.log(JSON.stringify(results));
  `;
  observed = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: path.resolve(__dirname, '../../..'),
    encoding: 'utf8',
    timeout: 30000,
  }));
}, 35000);

test('test timing lint rejects fixed waits and one-shot counts and accepts retrying checks', () => {
  expect(observed.slice(0, probes.length)).toEqual(probes.map(([, , message]) => ({
    errorCount: message ? 1 : 0,
    messages: message ? [['no-restricted-syntax', expect.stringContaining(message), 2]] : [],
  })));
});

test.each(timingCases.map(([label, code, message, rule], index) => ({ label, code, message, rule, index })))(
  'test timing lint handles $label',
  ({ code, message, rule, index }) => {
    if (message) expect(timingCandidate(code)).toBe(true);
    expect(observed[probes.length + index]).toEqual({
      errorCount: message ? 1 : 0,
      messages: message ? [[rule, expect.stringContaining(message), 2]] : [],
    });
  },
);

test('requireTimingReasons matches strict results by filePath and fails closed when missing', () => {
  const script = `
    import { requireTimingReasons } from './config/lint/eslint-test-timing.mjs';
    const normal = [
      { filePath: '/a.ts', messages: [], suppressedMessages: [], errorCount: 0, warningCount: 0 },
      { filePath: '/b.ts', messages: [], suppressedMessages: [], errorCount: 0, warningCount: 0 },
    ];
    const strictReordered = [
      { filePath: '/b.ts', messages: [{ ruleId: 'no-restricted-syntax', line: 1, column: 1, severity: 2, message: 'Wait for observable state' }] },
      { filePath: '/a.ts', messages: [] },
    ];
    const paired = requireTimingReasons(normal, strictReordered);
    let missingError = '';
    try {
      requireTimingReasons([{ filePath: '/c.ts', messages: [], suppressedMessages: [], errorCount: 0, warningCount: 0 }], []);
    } catch (err) {
      missingError = err.message;
    }
    console.log(JSON.stringify({ a: paired[0].errorCount, b: paired[1].errorCount, missingError }));
  `;
  const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: path.resolve(__dirname, '../../..'),
    encoding: 'utf8',
    timeout: 15000,
  }));
  expect(result).toEqual({
    a: 0,
    b: 1,
    missingError: 'Missing strict timing lint result for /c.ts',
  });
});

test('cached timing lint keeps normal and strict ESLint caches isolated', () => {
  const script = `
    import { timingLintOptions } from './config/lint/eslint-test-timing.mjs';
    const normal = timingLintOptions(process.cwd(), { cache: true });
    const strict = timingLintOptions(process.cwd(), { cache: true, strict: true });
    console.log(JSON.stringify({
      normalCache: normal.cacheLocation,
      strictCache: strict.cacheLocation,
      strictInlineConfig: strict.allowInlineConfig,
    }));
  `;
  const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: path.resolve(__dirname, '../../..'),
    encoding: 'utf8',
    timeout: 15000,
  }));
  expect(result).toEqual({
    normalCache: expect.stringContaining('.cache/eslint-test-timing-normal'),
    strictCache: expect.stringContaining('.cache/eslint-test-timing-strict'),
    strictInlineConfig: false,
  });
  expect(result.normalCache).not.toBe(result.strictCache);
});

test.each([
  'sleep 1', '/bin/sleep 2', '/usr/bin/sleep 2', 'command sleep 1',
  'timeout -k 1 5 sleep 1', 'if true; then timeout --foreground 2 command sleep 1; fi',
  'command timeout -v --foreground 2 timeout 3 /bin/sleep "$delay"',
  ...[';', '&', '|', '(', '{'].map((separator) => 'true' + separator + 'sleep 1'),
  ...['then', 'do', 'else', 'elif', 'if', 'while', 'exec'].map((keyword) => keyword + ' sleep 1'),
])('detects shell sleep in %s', (source) => {
  expect(nativeViolations('probe.sh', source)).toEqual([expect.stringContaining('probe.sh:1:')]);
});

test.each([
  'sleep() { :; }', 'sleep () { :; }', 'echo sleep 1', 'command sleep', 'timeout sleep 1',
  'echo "command sleep 1" # sleep 2', 'gift sleep 1',
  '# observable-polling -- Check service readiness.\ncommand sleep 1',
  '# diagnostic-deadline -- Bound trace capture.\ntimeout 5 sleep 1',
])('allows shell source without an unexplained sleep in %s', (source) => {
  expect(nativeViolations('probe.sh', source)).toEqual([]);
});

test('scans ambiguous timeout prefixes without reporting sleep', () => {
  const source = 'timeout\t' + '-!\tcommand\ttimeout\t'.repeat(500);
  // Also exercise the scanner past the file-level sleep prefilter.
  const plain = nativeViolations('probe.sh', source);
  const scanned = nativeViolations('probe.sh', source + '\n# sleep');
  expect(plain).toEqual([]);
  expect(scanned).toEqual([]);
});
