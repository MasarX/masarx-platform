const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('yaml');

test('requires both app speed checks and the browser job on full CI', () => {
  const { jobs } = parse(readFileSync(resolve(__dirname, '../../../.github/workflows/public-ci.yml'), 'utf8'));
  const gate = jobs['ci-gate'];
  expect(jobs['build-console'].needs).toBe('merge-group-migrations');
  expect(jobs['build-portal-landing'].needs).toEqual(['merge-group-migrations', 'append-only']);
  expect(jobs.e2e.needs).toBe('merge-group-migrations');
  for (const name of ['build-console', 'build-portal-landing', 'e2e']) {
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
