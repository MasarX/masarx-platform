'use strict';

const plugin = require('./eslint-plugin-fieldops');
const buildFieldopsLintConfig = require('./eslint.fieldops.js');
const tseslint = require('typescript-eslint');

module.exports = [
  {
    files: ['apps/fieldops/**/*.{ts,tsx}'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { ecmaVersion: 2022, sourceType: 'module', ecmaFeatures: { jsx: true } },
    },
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: {
      '@typescript-eslint/no-var-requires': 'off',
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  ...buildFieldopsLintConfig({ plugin }),
];
