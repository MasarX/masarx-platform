const { readFileSync, readdirSync } = require('node:fs');
const { resolve } = require('node:path');

const functionsRoot = resolve(__dirname, '../../../supabase/functions');

function edgeSourceFiles(directory = functionsRoot) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '_vendor') return [];
      return edgeSourceFiles(file);
    }
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [file] : [];
  });
}

test('routes every Edge source log through the shared structured logger', () => {
  for (const entrypoint of edgeSourceFiles()) {
    if (entrypoint.endsWith('/_shared/mod.mjs')) continue;
    const source = readFileSync(entrypoint, 'utf8');
    expect(source).not.toMatch(/\bconsole\s*\./);
  }
});

test.each(['api-caller', 'label-renderer', 'ui-resource-download', 'label-designer-assets', 'user-password-reset', 'tenant-signup-intake', 'marketing-lead-intake'])(
  'routes %s entry-point logs through the shared logger',
  (name) => {
    const entrypoint = resolve(__dirname, '../../../supabase/functions', name, 'index.ts');
    const source = readFileSync(entrypoint, 'utf8');

    expect(source).not.toMatch(/\bconsole\s*\./);
    expect(source).toMatch(/\blogStructured\s*\(/);
  },
);

test.each(['ui-resource-download', 'label-designer-assets', 'marketing-lead-intake', 'user-password-reset'])(
  'propagates correlation and trace context in %s',
  (name) => {
    const entrypoint = resolve(__dirname, '../../../supabase/functions', name, 'index.ts');
    const source = readFileSync(entrypoint, 'utf8');

    expect(source).toMatch(/\bresolveCorrelationId\s*\(/);
    expect(source).toMatch(/\bresolveTraceContext\s*\(/);
    expect(source).toContain('x-correlation-id');
    expect(source).toContain('traceparent');
  },
);

test.each(['tenant-signup-intake', 'marketing-lead-intake', 'api-caller'])(
  'propagates request, correlation, and trace context in %s',
  (name) => {
    const entrypoint = resolve(functionsRoot, name, 'index.ts');
    const source = readFileSync(entrypoint, 'utf8');

    expect(source).toMatch(/\bresolveCorrelationId\s*\(/);
    expect(source).toMatch(/\bresolveTraceContext\s*\(/);
    expect(source).toContain('request_id:');
    expect(source).toContain('correlation_id:');
    expect(source).toContain('trace_id:');
  },
);
