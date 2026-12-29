import { ESLint } from 'eslint';
import path from 'node:path';
import tseslint from 'typescript-eslint';
import { helperName } from './test-timing.cjs';

const expectCall = 'CallExpression:matches([callee.name="expect"], [callee.object.name="expect"][callee.property.name="soft"])';
const awaitCount = 'AwaitExpression:matches([argument.callee.property.name="count"][argument.callee.computed=false], [argument.callee.property.value="count"][argument.callee.computed=true])';

const enableFakeTimers = 'ExpressionStatement > CallExpression.expression[callee.object.name="jest"][callee.property.name="useFakeTimers"][arguments.length=0]';
const advanceFakeTimers = 'BlockStatement.block > ExpressionStatement > CallExpression.expression[callee.object.name="jest"][callee.property.name="advanceTimersByTime"]';
const restoreRealTimers = 'BlockStatement.finalizer > ExpressionStatement > CallExpression.expression[callee.object.name="jest"][callee.property.name="useRealTimers"]';
const controlledSocketTimer = [
  `ExpressionStatement:has(${enableFakeTimers}) + TryStatement:has(${advanceFakeTimers}):has(${restoreRealTimers})`,
  '> BlockStatement.block > ExpressionStatement > AssignmentExpression[left.property.name="setTimeout"]',
  '> ArrowFunctionExpression.right > BlockStatement.body > ExpressionStatement > CallExpression.expression',
].join(' ');

const waitMessage = 'Wait for observable state with a retrying locator assertion, expect.poll, or an awaited event.';
const timerMessage = 'Await the operation or observable state. Use a controlled clock when elapsed time is part of the assertion.';
const timerModule = /^(?:node:)?timers(?:\/promises)?$/;
const indirectRuleId = 'timing/no-indirect-wait';

function memberKind(object, key) {
  if (key === 'waitForTimeout' || helperName.test(key)) return key;
  if (key === 'setTimeout' && ['globalThis', 'window', 'global', 'timers'].includes(object)) return key;
  if (key === 'scheduler' && object === 'timers') return key;
  if (key === 'wait' && (object === 'scheduler' || object === 'Atomics')) return 'sleep';
}

// Follow lexical bindings to the call site so a reason belongs on the wait,
// never on an import shared by several unrelated callers.
function resolveTimingName(source, node, seen = new Set()) {
  if (!node || seen.has(node)) return;
  seen.add(node);
  const resolve = (value) => resolveTimingName(source, value, seen);
  switch (node.type) {
    case 'Identifier': {
      if (['setTimeout', 'waitForTimeout', 'window', 'globalThis', 'global', 'Atomics', 'timers', 'scheduler'].includes(node.name)
        || helperName.test(node.name)) return node.name;
      let scope = source.getScope(node);
      while (scope && !scope.set.has(node.name)) scope = scope.upper;
      const definition = scope?.set.get(node.name).defs[0];
      if (definition?.type === 'ImportBinding') {
        const { imported } = definition.node;
        if (timerModule.test(definition.parent.source.value)) return imported?.name ?? 'timers';
        if (helperName.test(imported?.name) || imported?.name === 'waitForTimeout') return imported.name;
        return;
      }
      if (definition?.type !== 'Variable') return;
      const { id, init } = definition.node;
      if (id.type === 'Identifier') return resolve(init);
      if (id.type === 'ObjectPattern') {
        const property = id.properties.find((item) => item.value?.name === node.name);
        if (property) return memberKind(resolve(init), property.key.name ?? property.key.value);
      }
      return;
    }
    case 'MemberExpression':
      if (['call', 'apply'].includes(node.property.name)) return resolve(node.object);
      return memberKind(resolve(node.object), node.computed ? node.property.value : node.property.name);
    case 'CallExpression':
      if (node.callee.name === 'require' && timerModule.test(node.arguments[0]?.value)) return 'timers';
      if (node.callee.property?.name === 'bind') return resolve(node.callee.object);
      return;
    case 'ImportExpression':
      if (timerModule.test(node.source.value)) return 'timers';
      return;
    case 'AwaitExpression':
      return resolve(node.argument);
    case 'TSAsExpression':
    case 'TSNonNullExpression':
    case 'ChainExpression':
      return resolve(node.expression);
  }
}

const indirectWait = {
  create({ sourceCode, report }) {
    return {
      CallExpression(node) {
        const { callee } = node;
        // Direct syntax is already checked below, including the controlled socket stub.
        if (callee.name === 'setTimeout' || callee.name === 'waitForTimeout' || helperName.test(callee.name)) return;
        const key = callee.computed ? callee.property?.value : callee.property?.name;
        if (key === 'waitForTimeout' || (key === 'setTimeout'
          && ['globalThis', 'global', 'window', 'timers'].includes(callee.object.name))) return;
        if (key === 'wait' && ['scheduler', 'Atomics'].includes(callee.object.name)) return;
        if (['wait', 'waitFor'].includes(callee.name) && typeof node.arguments[0]?.value === 'number') return;
        const name = resolveTimingName(sourceCode, callee);
        if (name === 'waitForTimeout') report({ node, message: waitMessage });
        if (name === 'setTimeout' || helperName.test(name)) report({ node, message: timerMessage });
      },
    };
  },
};

const placeholderReason = /^(?:intentional|false positive|lint exception|needed|required|test only|todo)[.!]?$/i;

const timingRules = new Set(['no-restricted-syntax', indirectRuleId]);
const diagnosticKey = ({ ruleId, line, column, message }) => `${ruleId}:${line}:${column}:${message}`;
const hasValidReason = (suppressions) => suppressions.every(({ justification }) => {
  const reason = justification.trim();
  return reason && !placeholderReason.test(reason);
});

export function requireTimingReasons(results, strictResults) {
  if (!Array.isArray(strictResults)) {
    throw new Error('Strict timing lint results are required.');
  }
  const strictByPath = new Map(strictResults.map((entry) => [entry.filePath, entry]));
  for (const result of results) {
    result.messages = result.messages.filter((message) => {
      if (message.severity !== 2 && timingRules.has(message.ruleId)) {
        if (result.warningCount > 0) result.warningCount--;
        return false;
      }
      return true;
    });
    const accounted = new Set(
      result.messages.filter(({ ruleId, severity }) => severity === 2 && timingRules.has(ruleId)).map(diagnosticKey),
    );
    for (const { suppressions, ...diagnostic } of result.suppressedMessages) {
      if (!timingRules.has(diagnostic.ruleId)) continue;
      if (diagnostic.message === waitMessage) {
        result.messages.push({ ...diagnostic, severity: 2 });
        result.errorCount++;
        accounted.add(diagnosticKey(diagnostic));
        continue;
      }
      if (diagnostic.severity === 2 && hasValidReason(suppressions)) {
        accounted.add(diagnosticKey(diagnostic));
        continue;
      }
      if (diagnostic.severity !== 2) continue;
      result.messages.push({
        ...diagnostic,
        severity: 2,
        message: 'Give a specific reason for this test timing exception.',
      });
      result.errorCount++;
      accounted.add(diagnosticKey(diagnostic));
    }
    const strict = strictByPath.get(result.filePath);
    if (!strict) {
      throw new Error(`Missing strict timing lint result for ${result.filePath}`);
    }
    for (const diagnostic of strict.messages) {
      if (!timingRules.has(diagnostic.ruleId)) continue;
      const key = diagnosticKey(diagnostic);
      if (accounted.has(key)) continue;
      result.messages.push({ ...diagnostic, severity: 2 });
      result.errorCount++;
      accounted.add(key);
    }
  }
  return results;
}

export function timingLintOptions(cwd, { cache = false, strict = false } = {}) {
  const cacheRoot = path.join(cwd, '.cache');
  return {
    cwd,
    overrideConfigFile: 'config/lint/eslint-test-timing.mjs',
    ...(cache ? {
      cache: true,
      cacheLocation: path.join(
        cacheRoot,
        `eslint-test-timing-${strict ? 'strict' : 'normal'}`,
      ),
      cacheStrategy: 'content',
    } : {}),
    ...(strict ? { allowInlineConfig: false } : {}),
  };
}

export function createTimingLinters(cwd, { cache = false } = {}) {
  return {
    normal: new ESLint(timingLintOptions(cwd, { cache })),
    strict: new ESLint(timingLintOptions(cwd, { cache, strict: true })),
  };
}

export async function lintTimingFiles(cwd, files, options = {}) {
  if (!files.length) return '';
  const { normal, strict } = createTimingLinters(cwd, options);
  const [normalResults, strictResults] = await Promise.all([
    normal.lintFiles(files),
    strict.lintFiles(files),
  ]);
  const results = requireTimingReasons(normalResults, strictResults);
  const formatter = await normal.loadFormatter('stylish');
  return formatter.format(results.filter(({ errorCount }) => errorCount));
}

const timingConfig = [{
  files: ['**/*.{js,jsx,cjs,mjs,ts,tsx,cts,mts}'],
  languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
  // Recognize existing TypeScript directives without enabling application lint rules here.
  plugins: {
    '@typescript-eslint': tseslint.plugin,
    timing: { rules: { 'no-indirect-wait': indirectWait } },
  },
  linterOptions: { reportUnusedDisableDirectives: 'off' },
  rules: {
    [indirectRuleId]: 'error',
    'no-restricted-syntax': [
      'error',
      {
        selector: 'CallExpression[callee.object.name="jest"]:matches([callee.property.name="retryTimes"], [callee.property.value="retryTimes"])',
        message: 'Jest tests run once. Remove the retry override.',
      },
      {
        selector: [
          'CallExpression[callee.object.property.name="describe"][callee.property.name="configure"]',
          '> ObjectExpression.arguments > Property:matches([key.name="retries"], [key.value="retries"]):not([value.raw="0"])',
        ].join(' '),
        message: 'Playwright tests run once. Remove the retry override.',
      },
      {
        selector: 'CallExpression:matches([callee.name="waitForTimeout"], [callee.property.name="waitForTimeout"], [callee.property.value="waitForTimeout"])',
        message: waitMessage,
      },
      {
        selector: [
          `CallExpression[callee.name="setTimeout"]:not(${controlledSocketTimer})`,
          `CallExpression[callee.name=/${helperName.source}/]`,
          'CallExpression[callee.name=/^(wait|waitFor)$/][arguments.0.type="Literal"][arguments.0.raw=/^[0-9]/]',
          'CallExpression[callee.object.name=/^(globalThis|global|window|timers)$/]:matches([callee.property.name="setTimeout"], [callee.property.value="setTimeout"])',
          'CallExpression[callee.object.name=/^(Atomics|scheduler)$/]:matches([callee.property.name="wait"], [callee.property.value="wait"])',
          'AwaitExpression > CallExpression[callee.name="settle"][arguments.0.type="Literal"]',
        ].join(', '),
        message: timerMessage,
      },
      {
        // Core selectors see syntax, so a snapshot after a same-locator wait needs a line-level reason.
        selector: [
          `${expectCall} > ${awaitCount}.arguments`,
          `${expectCall} > :matches(BinaryExpression, LogicalExpression, UnaryExpression).arguments ${awaitCount}`,
          `VariableDeclaration:has(VariableDeclarator > ${awaitCount}.init) + ExpressionStatement ${expectCall}`,
        ].join(', '),
        message: 'Use a retrying assertion: toHaveCount, nth(n) with toBeAttached, or expect.poll.',
      },
    ],
  },
}];

export default timingConfig;
