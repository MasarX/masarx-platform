import tseslint from 'typescript-eslint';
import noUntrackedComponentTimeout from './eslint-rules/no-untracked-component-timeout.cjs';

export default [
  { ignores: ['src/routeTree.gen.ts', 'src/lib/seed-raw'] },
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: { parser: tseslint.parser },
    plugins: {
      'console-v2': { rules: { 'no-untracked-component-timeout': noUntrackedComponentTimeout } },
    },
    rules: { 'console-v2/no-untracked-component-timeout': 'error' },
  },
];
