const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { RuleTester } = require('eslint');
const parser = require('@typescript-eslint/parser');
const rule = require('../../../apps/console-v2/eslint-rules/no-untracked-component-timeout.cjs');

const filename = 'src/TimeoutProbe.tsx';
const stateTimer = `
  import { useState } from 'react';
  export function TimeoutProbe() {
    const [ready, setReady] = useState(false);
    return <button onClick={() => setTimeout(() => setReady(true), 10)}>{String(ready)}</button>;
  }
`;

const tester = new RuleTester({ languageOptions: { parser } });
const testCase = code => ({ filename, code });
const errorCase = code => ({ ...testCase(code), errors: [{ messageId: 'untrackedTimeout' }] });

tester.run('no-untracked-component-timeout', rule, {
  valid: [
    ...['useEffect', 'useLayoutEffect', 'useInsertionEffect'].map(effect => testCase(`
      import { ${effect} } from 'react';
      function Page() {
        ${effect}(() => {
          const timer = window.setTimeout(update, 10);
          return () => window.clearTimeout(timer);
        }, []);
      }
    `)),
    testCase("import { useEffect as afterPaint } from 'react'; function Page() { afterPaint(() => setTimeout(update, 10)); }"),
    testCase("import * as R from 'react'; function usePage() { R.useLayoutEffect(() => globalThis.setTimeout(update, 10)); }"),
    testCase('function Page() { return new Promise<void>(resolve => globalThis.setTimeout(resolve, 10)); }'),
    testCase('function wait() { return window.setTimeout(update, 10); }'),
    testCase('const timer = setTimeout(update, 10);'),
    testCase('function Page(setTimeout, window) { setTimeout(); window.setTimeout(); worker.setTimeout(); }'),
  ],
  invalid: [
    errorCase(stateTimer),
    errorCase('const useReady = () => useCallback(() => setTimeout(() => setReady(true), 10), []);'),
    errorCase('function Page() { return () => window.setTimeout(update, 10); }'),
    errorCase('function useReady() { globalThis.setTimeout(update, 10); }'),
    errorCase('const Page = function render() { window["setTimeout"](update, 10); };'),
    errorCase("import { memo } from 'react'; const Page = memo(() => setTimeout(update, 10));"),
    errorCase('function Page() { useEffect(setup, [setTimeout(update, 10)]); }'),
    errorCase('function Page(useEffect) { useEffect(() => setTimeout(update, 10)); }'),
    errorCase('function Page(Promise) { return new Promise(resolve => setTimeout(resolve, 10)); }'),
  ],
});

test('the Console V2 hosted timer lint exits 1 for an untracked component state timer', () => {
  const appRoot = path.resolve(__dirname, '../../../apps/console-v2');
  const result = spawnSync('npm', [
    '--silent', 'run', 'lint:component-timeouts', '--', '--stdin', '--stdin-filename', filename, '--format', 'json',
  ], { cwd: appRoot, input: stateTimer, encoding: 'utf8' });

  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe('');
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toEqual([expect.objectContaining({
    errorCount: 1,
    messages: [expect.objectContaining({
      ruleId: 'console-v2/no-untracked-component-timeout',
      severity: 2,
      message: expect.stringContaining('useUnmountTimeouts'),
    })],
  })]);
});
