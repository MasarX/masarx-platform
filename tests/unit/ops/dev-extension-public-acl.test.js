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
for (const relation of report.slice(1)) {
  Object.assign(relation, { present: false, anon_schema_usage: null, authenticated_schema_usage: null, public_grants: [] });
}
const retiredNetRoutine = { routine_name: 'fixture_invoker', prosecdef: false, anon_execute: true, authenticated_execute: true };

const catalog = {
  schemas: [
    {
      schema_name: 'cron',
      owner: 'supabase_admin',
      migration_role_is_owner: false,
      migration_role_is_owner_member: true,
      migration_role_usage_grant_option: true,
      usage_grants: [
        {
          grantee: 'PUBLIC', grantor: 'postgres', is_grantable: false,
          migration_role_is_grantor_member: false, migration_role_can_set_grantor: false,
        },
        {
          grantee: 'other', grantor: 'supabase_admin', is_grantable: true,
          migration_role_is_grantor_member: true, migration_role_can_set_grantor: false,
        },
      ],
    },
    {
      schema_name: 'net',
      owner: null,
      migration_role_is_owner: null,
      migration_role_is_owner_member: null,
      migration_role_usage_grant_option: null,
      usage_grants: [],
    },
  ],
  extensions: [
    { extension_name: 'pg_cron', version: '1.6.4' },
    { extension_name: 'pg_net', version: null },
  ],
  net_routines: [],
};

function validate(input) {
  return spawnSync('jq', ['-sce', '-f', path.join(root, filter)], {
    ...options, input: JSON.stringify(input),
  });
}

test('the DEV workflow buffers validated output before publishing it', () => {
  const workflow = yaml.parse(readFileSync(path.join(root, '.github/workflows/dev-executor-plan-diagnostic.yml'), 'utf8'));
  const step = workflow.jobs['executor-plan'].steps.find(({ run }) => run?.includes(filter));
  expect(step.run).toContain('BEGIN READ ONLY;');
  expect(step.run).toContain('-f scripts/deploy/dev-extension-public-acl.sql');
  expect(step.run).toContain([
    '  acl="$(jq -sce -f ' + filter + ' <<< "$acl" 2>/dev/null)" || exit 1',
    '  printf \'%s\\n\' "$acl" | tee -a "$GITHUB_STEP_SUMMARY"',
  ].join('\n'));
});

testJq('emits the original relation array followed by the validated catalog details', () => {
  const result = validate({ relations: report, ...catalog });
  expect(result.status).toBe(0);
  expect(result.stdout.trimEnd().split('\n').map(line => JSON.parse(line))).toEqual([report, catalog]);
});

testJq.each([
  ['unlisted grantor', { public_grants: [{ privilege: 'SELECT', grantor: 'fixture_role' }] }],
  ['unlisted privilege', { public_grants: [{ privilege: 'fixture_value', grantor: 'other' }] }],
  ['extra grant field', { public_grants: [{ privilege: 'SELECT', grantor: 'other', grantee: 'fixture_role' }] }],
  ['missing grant field', { public_grants: [{ privilege: 'SELECT' }] }],
  ['extra relation field', { owner: 'fixture_role' }],
  ['missing relation field', { anon_schema_usage: undefined }],
  ['unknown relation', { relation_name: 'fixture_relation' }],
  ['duplicate relation', { relation_name: report[1].relation_name }],
  ['invalid schema usage', { anon_schema_usage: 'fixture_value' }],
  ['invalid grants array', { public_grants: {} }],
])('rejects %s without emitting any report rows', (_name, override) => {
  const relations = [{ ...report[0], ...override }, ...report.slice(1)];
  const result = validate({ relations, ...catalog });
  expect(result.status).toBe(4);
  expect(result.stdout).toBe('');
});

testJq.each([
  ['unexpected catalog field', input => { input.extra = 'fixture_value'; }],
  ['duplicate schema', input => { input.schemas[1].schema_name = 'cron'; }],
  ['unlisted schema owner', input => { input.schemas[0].owner = 'fixture_role'; }],
  ['non-null flag on an absent schema', input => { input.schemas[1].migration_role_is_owner = false; }],
  ['non-boolean membership flag', input => { input.schemas[0].migration_role_is_owner_member = 'true'; }],
  ['unlisted schema grantee', input => { input.schemas[0].usage_grants[0].grantee = 'fixture_role'; }],
  ['unlisted schema grantor', input => { input.schemas[0].usage_grants[0].grantor = 'fixture_role'; }],
  ['non-boolean grant option', input => { input.schemas[0].usage_grants[0].is_grantable = 'true'; }],
  ['missing grantor membership flag', input => { delete input.schemas[0].usage_grants[0].migration_role_is_grantor_member; }],
  ['non-boolean grantor membership flag', input => { input.schemas[0].usage_grants[0].migration_role_is_grantor_member = 'false'; }],
  ['missing grantor role selection flag', input => { delete input.schemas[0].usage_grants[0].migration_role_can_set_grantor; }],
  ['non-boolean grantor role selection flag', input => { input.schemas[0].usage_grants[0].migration_role_can_set_grantor = 'false'; }],
  ['duplicate extension', input => { input.extensions[1].extension_name = 'pg_cron'; }],
  ['invalid extension version', input => { input.extensions[0].version = '1.6.4\n'; }],
  ['installed pg_net extension', input => { input.extensions[1].version = '0.19.5'; }],
  ['remaining net schema', input => { input.schemas[1] = { ...input.schemas[0], schema_name: 'net' }; }],
  ['remaining net relation', input => { input.relations[1] = { ...input.relations[0], relation_name: report[1].relation_name }; }],
  ['remaining net routine', input => { input.net_routines = [retiredNetRoutine]; }],
  ['invalid routine name', input => { input.net_routines = [{ ...retiredNetRoutine, routine_name: 'fixture_invoker\n' }]; }],
  ['non-boolean security mode', input => { input.net_routines = [{ ...retiredNetRoutine, prosecdef: 'false' }]; }],
  ['non-boolean EXECUTE flag', input => { input.net_routines = [{ ...retiredNetRoutine, anon_execute: 0 }]; }],
  ['extra routine field', input => { input.net_routines = [{ ...retiredNetRoutine, definition: 'fixture_value' }]; }],
])('rejects %s without emitting either report line', (_name, invalidate) => {
  const input = structuredClone({ relations: report, ...catalog });
  invalidate(input);
  const result = validate(input);
  expect(result.status).toBe(4);
  expect(result.stdout).toBe('');
});
