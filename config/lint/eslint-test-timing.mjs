import tseslint from 'typescript-eslint';

const expectCall = 'CallExpression:matches([callee.name="expect"], [callee.object.name="expect"][callee.property.name="soft"])';
const awaitCount = 'AwaitExpression:matches([argument.callee.property.name="count"][argument.callee.computed=false], [argument.callee.property.value="count"][argument.callee.computed=true])';

export default [{
  files: ['**/*.{js,jsx,cjs,mjs,ts,tsx,cts,mts}'],
  languageOptions: { parser: tseslint.parser, parserOptions: { ecmaFeatures: { jsx: true } } },
  // Recognize existing TypeScript directives without enabling application lint rules here.
  plugins: { '@typescript-eslint': tseslint.plugin },
  linterOptions: { reportUnusedDisableDirectives: 'off' },
  rules: {
    'no-restricted-syntax': [
      'error',
      {
        selector: 'CallExpression:matches([callee.name="waitForTimeout"], [callee.property.name="waitForTimeout"], [callee.property.value="waitForTimeout"])',
        message: 'Wait for observable state with a retrying locator assertion, expect.poll, or an awaited event.',
      },
      {
        selector: [
          'CallExpression[callee.name=/^(setTimeout|sleep(Ms|For|UntilNextRun)?|delay(Ms|For)?|pause(Ms|For)?)$/]',
          'CallExpression[callee.object.name=/^(globalThis|global|window|timers)$/]:matches([callee.property.name="setTimeout"], [callee.property.value="setTimeout"])',
          'AwaitExpression > CallExpression[callee.name="settle"][arguments.0.type="Literal"]',
        ].join(', '),
        message: 'Await the operation or observable state. Use a controlled clock when elapsed time is part of the assertion.',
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
