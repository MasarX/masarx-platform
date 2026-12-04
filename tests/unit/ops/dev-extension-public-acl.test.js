const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const yaml = require('yaml');

const root = path.resolve(__dirname, '../../..');
const filter = 'scripts/deploy/dev-extension-public-acl.jq';
const options = { encoding: 'utf8', timeout: 5000, windowsHide: true };
const jqMissing = spawnSync('jq', ['--version'], options).error?.code === 'ENOENT';
if (jqMissing && process.env.CI !== undefined) {
  throw new Error('jq is required for extension ACL validation tests in CI.');
}
const testJq = jqMissing ? test.skip : test;

const report = [
  'cron.job_run_details', 'net._http_response', 'net.http_request_queue', 'net.http_request_queue_id_seq',
].map(relation_name => ({
  relation_name,
  present: true,
  anon_schema_usage: false,
  authenticated_schema_usage: true,
  public_grants: [
    { privilege: 'SELECT', grantor: 'postgres' },
    { privilege: 'SELECT', grantor: 'supabase_admin' },
    { privilege: 'SELECT', grantor: 'other' },
  ],
}));
report[0] = {
  ...report[0], present: false, anon_schema_usage: null, authenticated_schema_usage: null, public_grants: [],
};

function validate(input) {
  return spawnSync('jq', ['-sce', '-f', path.join(root, filter)], {
    ...options, input: JSON.stringify(input),
  });
}

test('the DEV workflow buffers validated output before publishing it', () => {
  const workflow = yaml.parse(readFileSync(path.join(root, '.github/workflows/dev-executor-plan-diagnostic.yml'), 'utf8'));
  const step = workflow.jobs['executor-plan'].steps.find(({ run }) => run?.includes(filter));
  expect(step.run).toContain([
    '  acl="$(jq -sce -f ' + filter + ' <<< "$acl" 2>/dev/null)" || exit 1',
    '  printf \'%s\\n\' "$acl" | tee -a "$GITHUB_STEP_SUMMARY"',
  ].join('\n'));
});

testJq('accepts the fixed grantor labels and an absent relation', () => {
  const result = validate(report);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(report);
});

testJq.each([
  ['unlisted grantor', { public_grants: [{ privilege: 'SELECT', grantor: 'fixture_role' }] }],
  ['unlisted privilege', { public_grants: [{ privilege: 'fixture_value', grantor: 'other' }] }],
  ['extra grant field', { public_grants: [{ privilege: 'SELECT', grantor: 'other', grantee: 'fixture_role' }] }],
  ['missing grant field', { public_grants: [{ privilege: 'SELECT' }] }],
  ['extra relation field', { owner: 'fixture_role' }],
  ['missing relation field', { anon_schema_usage: undefined }],
  ['unknown relation', { relation_name: 'fixture_relation' }],
  ['duplicate relation', { relation_name: report[0].relation_name }],
  ['invalid schema usage', { anon_schema_usage: 'fixture_value' }],
  ['invalid grants array', { public_grants: {} }],
])('rejects %s without emitting any report rows', (_name, override) => {
  const result = validate([report[0], { ...report[1], ...override }, ...report.slice(2)]);
  expect(result.status).toBe(4);
  expect(result.stdout).toBe('');
});
