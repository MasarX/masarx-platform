const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');

test.each(['api-caller', 'label-renderer', 'ui-resource-download', 'label-designer-assets', 'user-password-reset'])(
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
