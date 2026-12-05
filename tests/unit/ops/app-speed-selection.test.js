const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('yaml');

test('requires both app speed checks and the browser job on full CI', () => {
  const { jobs } = parse(readFileSync(resolve(__dirname, '../../../.github/workflows/public-ci.yml'), 'utf8'));
  const gate = jobs['ci-gate'];
  for (const name of ['build-console', 'build-portal-landing', 'e2e']) {
    expect(jobs[name].needs).toBe('merge-group-migrations');
    expect(gate.needs).toContain(name);
  }
  expect(jobs['build-console'].steps).toContainEqual(expect.objectContaining({
    run: 'node scripts/ci-hosted/tasks.cjs console-v2-speed',
  }));
  expect(jobs['build-portal-landing'].steps).toContainEqual(expect.objectContaining({
    run: 'node scripts/ci-hosted/tasks.cjs build apps/portal',
    env: { CI_PORTAL_SPEED: '1' },
  }));
});
