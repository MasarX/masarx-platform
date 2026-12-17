const { execFileSync } = require('node:child_process');
const path = require('node:path');

const unit = require('../../../config/tooling/jest.config.unit');
const integration = require('../../../config/tooling/jest.config');

test.each([
  ['unit', unit],
  ['integration', integration],
  ['UI', require('../../../config/tooling/jest.config.ui')],
  ['FieldOps UI', require('../../../config/tooling/jest.config.ui.fieldops')],
  ['Detox', require('../../e2e/fieldops-e2e-detox/jest.detox.config')],
])('%s Jest has no coverage gate', (_, config) => {
  expect(config).not.toHaveProperty('coverageThreshold');
});

test('Jest retains coverage sources and unit text and LCOV reports', () => {
  expect(unit.collectCoverageFrom).toEqual(['scripts/**/*.js', 'config/**/*.js', '!**/node_modules/**']);
  expect(integration.collectCoverageFrom).toContain('scripts/**/*.js');
  expect(unit.coverageReporters).toEqual(['text', 'lcov']);
});

test('Vitest reports source coverage without thresholds', () => {
  // Let Vite load its TypeScript config and ESM plugins outside the Jest runtime.
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { loadConfigFromFile } from 'vite';
    const { config } = await loadConfigFromFile({ command: 'serve', mode: 'test' }, 'vitest.config.ts');
    process.stdout.write(JSON.stringify(config.test.coverage));
  `], { cwd: path.resolve(__dirname, '../../../apps/console-v2'), encoding: 'utf8' });
  const coverage = JSON.parse(output);
  expect(coverage.include).toContain('src/**/*.{ts,tsx}');
  expect(coverage.reporter).toEqual(['text', 'lcov']);
  expect(coverage).not.toHaveProperty('thresholds');
});
