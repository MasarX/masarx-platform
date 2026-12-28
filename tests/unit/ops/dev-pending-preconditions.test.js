const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { parse } = require('yaml');

const read = file => readFileSync(resolve(__dirname, '../../..', file), 'utf8');

test('the pending preconditions report runs read-only and prints no stored values', () => {
  const workflow = parse(read('.github/workflows/scheduled-security-health.yml'));
  const step = workflow.jobs['dev-diagnostic'].steps.find(({ run }) => run?.includes('dev-pending-preconditions.sql'));
  expect(workflow.on.workflow_dispatch.inputs.diagnostic_mode.options).toContain('pending-preconditions');
  expect(step.run).toContain([
    "read_catalog -c 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;' \\",
    "    -f scripts/deploy/dev-pending-preconditions.sql -c 'ROLLBACK;' || unreadable catalog-query",
  ].join('\n'));
  for (const file of ['dev-pending-preconditions.sql', 'webhook-receipt-delta.sql']) {
    const statements = read(`scripts/deploy/${file}`).replace(/--.*$|'(?:''|[^'])*'/gm, ' ');
    expect(statements).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|GRANT|REVOKE|TRUNCATE|COPY|CALL|DO|LOCK|COMMIT)\b/i);
  }
});
