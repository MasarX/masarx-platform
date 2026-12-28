const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { spawnSync } = require('node:child_process');
const { parse } = require('yaml');
const { checkBackup } = require('../../../scripts/deploy/check-supabase-backup.cjs');
const { buildEdgeDbJwtBundle, createEdgeDbJwt } = require('../../../scripts/ops/workspace/edge-db-jwt');
const { productionConfigProblems, requireProductionPreflight } = require('../../../scripts/deploy/require-production-preflight.cjs');

const bash = process.platform === 'win32' ? resolve(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : 'bash';
const now = Date.parse('2026-01-02T12:00:00Z');
const projectRef = 'x'.repeat(20);
const token = ['generated', 'backup', 'reader'].join('-');
const backupInput = { projectRef, token, maxAgeHours: 24, now };
const backup = {
  id: 1,
  status: 'COMPLETED',
  is_physical_backup: true,
  inserted_at: '2026-01-01T12:00:00.000000+00:00',
};

test('accepts the newest completed restore point inside the freshness limit', async () => {
  const inventory = { backups: [
    { ...backup, status: 'IN_PROGRESS', inserted_at: '2026-01-02T11:59:00Z' },
    { ...backup, inserted_at: '2026-01-01T12:00:01.000000+00:00' },
    { ...backup, inserted_at: '2025-12-31T12:00:00Z' },
  ] };
  const request = jest.fn().mockResolvedValue({ ok: true, json: async () => inventory });
  await expect(checkBackup({ ...backupInput, request })).resolves.toBe('2026-01-01T12:00:01.000Z');
});

test.each([
  ['missing inventory field', {}, 'invalid backup inventory'],
  ['empty inventory', { backups: [] }, 'no fresh completed backup'],
  ['no completed backup', { backups: [{ ...backup, status: 'FAILED' }] }, 'no fresh completed backup'],
  ['stale backup', { backups: [{ ...backup, inserted_at: '2026-01-01T11:59:59Z' }] }, 'no fresh completed backup'],
  ['backup exactly at the freshness limit', { backups: [backup] }, 'no fresh completed backup'],
  ['malformed timestamp', { backups: [{ ...backup, inserted_at: '2026-02-30T00:00:00Z' }] }, 'invalid completed backup record'],
  ['future timestamp', { backups: [{ ...backup, inserted_at: '2026-01-02T12:00:01Z' }] }, 'invalid completed backup record'],
  ['non-UTC offset', { backups: [{ ...backup, inserted_at: '2026-01-01T16:00:00+03:00' }] }, 'invalid completed backup record'],
  ['missing backup ID', { backups: [{ ...backup, id: undefined }] }, 'invalid completed backup record'],
  ['non-boolean backup type', { backups: [{ ...backup, is_physical_backup: 'true' }] }, 'invalid completed backup record'],
])('fails closed on %s', async (_label, inventory, failure) => {
  const request = jest.fn().mockResolvedValue({ ok: true, json: async () => inventory });
  await expect(checkBackup({ ...backupInput, request })).rejects.toThrow(failure);
});

test('makes one read-only, target-bound inventory request and fails closed on HTTP errors', async () => {
  const request = jest.fn().mockResolvedValue({ ok: false, status: 403 });
  await expect(checkBackup({ ...backupInput, request })).rejects.toThrow('HTTP 403');
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith(`https://api.supabase.com/v1/projects/${projectRef}/database/backups`, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: expect.any(AbortSignal),
  });
  await expect(checkBackup({ ...backupInput, maxAgeHours: 0, request })).rejects.toThrow('invalid backup check configuration');
  expect(request).toHaveBeenCalledTimes(1);
});

test('fails closed on a rejected backup inventory request', async () => {
  const request = jest.fn().mockRejectedValue(new Error('unavailable'));
  await expect(checkBackup({ ...backupInput, request })).rejects.toThrow('backup inventory request failed');
});

test('fails closed on an unreadable backup inventory response', async () => {
  const json = jest.fn().mockRejectedValue(new SyntaxError('unreadable response'));
  const request = jest.fn().mockResolvedValue({ ok: true, json });
  await expect(checkBackup({ ...backupInput, request })).rejects.toThrow('invalid backup inventory');
});

const admission = { appRun: 'app-run.py', repo: 'example/platform', tag: 'v0.2.0', sha: 'a'.repeat(40) };
const success = { id: 10, head_branch: admission.tag, head_sha: admission.sha, event: 'workflow_dispatch', status: 'completed', conclusion: 'success' };
const inventoryResponse = runs => JSON.stringify([{ workflow_runs: runs }]);

test('reads the production workflow by exact SHA and returns its latest successful matching run ID', () => {
  const exec = jest.fn().mockReturnValueOnce(JSON.stringify([
    { workflow_runs: [success, { ...success, id: 20, head_branch: 'v0.3.0' }] },
    { workflow_runs: [{ ...success, id: 15 }] },
  ])).mockReturnValueOnce(JSON.stringify([{ jobs: [{ name: 'production-preflight', conclusion: 'success' }] }]));
  expect(requireProductionPreflight(admission, exec)).toBe(15);
  expect(exec).toHaveBeenCalledTimes(2);
  expect(exec.mock.calls[1][1].at(-1)).toBe(`repos/${admission.repo}/actions/runs/15/jobs?per_page=100`);
  expect(exec).toHaveBeenCalledWith('python', [
    '-I', admission.appRun, '--org', 'example', '--repo', 'platform', 'gh', 'api', '--paginate', '--slurp',
    `repos/${admission.repo}/actions/workflows/main.yml/runs?head_sha=${admission.sha}&event=workflow_dispatch&per_page=100`,
  ], expect.any(Object));
});

test.each([
  ['no run', []],
  ['a different tag', [{ ...success, head_branch: 'v0.3.0' }]],
  ['a different SHA', [{ ...success, head_sha: 'b'.repeat(40) }]],
  ['a different event', [{ ...success, event: 'push' }]],
  ['a pending approval', [success, { ...success, id: 11, status: 'waiting', conclusion: null }]],
  ['a cancelled latest run', [success, { ...success, id: 11, conclusion: 'cancelled' }]],
  ['a rejected latest run', [success, { ...success, id: 11, conclusion: 'failure' }]],
])('refuses production apply for %s', (_label, runs) => {
  const exec = jest.fn().mockReturnValue(inventoryResponse(runs));
  expect(() => requireProductionPreflight(admission, exec)).toThrow('must complete successfully');
});

test.each([
  ['no jobs', [{ jobs: [] }]],
  ['another operation on the tag', [{ jobs: [{ name: 'production-preflight', conclusion: 'skipped' }, { name: 'admit', conclusion: 'success' }] }]],
  ['only the unreviewed verification', [{ jobs: [{ name: 'production-verify', conclusion: 'success' }] }]],
  ['an invalid job inventory', {}],
])('refuses production apply when the successful run has %s', (_label, jobs) => {
  const exec = jest.fn().mockReturnValueOnce(inventoryResponse([success])).mockReturnValueOnce(JSON.stringify(jobs));
  expect(() => requireProductionPreflight(admission, exec)).toThrow('must pass the prod environment review');
});

test('refuses production apply when preflight evidence cannot be read', () => {
  const exec = jest.fn(() => { throw new Error('unavailable'); });
  expect(() => requireProductionPreflight(admission, exec)).toThrow('could not read production preflight runs');
  exec.mockReturnValue('{}');
  expect(() => requireProductionPreflight(admission, exec)).toThrow('invalid production preflight run inventory');
});

const secret = 'synthetic-jwt-secret'.repeat(2);
const otherRefs = ['d'.repeat(20), 's'.repeat(20)];
const managedUrl = ref => ['https:', '', [ref, 'supabase', 'co'].join('.')].join('/');
const site = name => ['https:', '', [name, 'masarx-synthetic', 'com'].join('.')].join('/');
const releaseEnv = {
  SUPABASE_PROJECT_REF: projectRef,
  NONPROD_SUPABASE_PROJECT_REFS: otherRefs.join(','),
  NEXT_PUBLIC_SUPABASE_URL: managedUrl(projectRef),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_synthetic',
  CONSOLE_BASE_URL: site('console'),
  CONSOLE_V2_PROD_ORIGIN: site('console-v2'),
  PORTAL_BASE_URL: site('portal'),
  FIELDOPS_BASE_URL: site('fieldops'),
  CORS_ALLOW_ORIGIN: [site('console'), site('console-v2'), site('portal')].join(','),
  LANDING_SITE_URL: site('www'),
  LANDING_TURNSTILE_SITE_KEY: '0x4AAAAAAASynthetic',
};
const releaseEdge = {
  EDGE_SUPABASE_URL: managedUrl(projectRef),
  EDGE_PUBLIC_SUPABASE_URL: managedUrl(projectRef),
  SUPABASE_ANON_KEY: 'sb_publishable_synthetic',
  SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-role-key',
  EDGE_ENVIRONMENT: 'prod', EDGE_REQUIRE_DB_JWT: '1', EDGE_ALLOW_SERVICE_ROLE_FALLBACK: '0',
  EDGE_INTERNAL_CALLER_ROLES: 'edge_api_caller_role',
  API_CALLER_GUARDED_EGRESS_PROXY_URL: site('egress'),
  API_CALLER_GUARDED_EGRESS_PROXY_USERNAME: 'fixture', API_CALLER_GUARDED_EGRESS_PROXY_PASSWORD: 'fixture',
  ...Object.fromEntries(['API_GATEWAY', 'DRIVER_SIGNUP', 'LABEL_RENDERER', 'MARKETING', 'PUBLIC_TRACKING', 'TENANT_SIGNUP']
    .map(name => [`${name}_CORS_ALLOW_ORIGINS`, site('www')])),
  CONSOLE_V2_ORIGIN: site('console-v2'), CONSOLE_WEBHOOK_TESTER_ORIGIN: site('console-v2'), PORTAL_ORIGIN: site('portal'),
  MARKETING_IP_HASH_SALT: 'fixture-salt', MARKETING_TURNSTILE_SECRET_KEY: '0x4AAAAAAASyntheticSecret',
  LABEL_RENDERER_SIGNING_KEY: 'a1'.repeat(32),
  LABEL_RENDERER_GATEWAY_JWT: createEdgeDbJwt({ secret, role: 'edge_renderer_gateway_role', nowSec: now / 1000 }),
  ...Object.fromEntries(Object.entries(buildEdgeDbJwtBundle({ secret, nowSec: now / 1000, includeMarketing: true }))
    .map(([name, value]) => [name.toUpperCase(), value])),
};

test('accepts complete production settings', () => {
  expect(productionConfigProblems(releaseEnv, releaseEdge, now)).toEqual([]);
});

test.each(Object.keys(releaseEnv))('refuses production settings without %s', name => {
  expect(productionConfigProblems({ ...releaseEnv, [name]: '' }, releaseEdge, now).join('\n')).toContain(name);
});

test.each(Object.keys(releaseEdge))('refuses function settings without %s', name => {
  const { [name]: _removed, ...edge } = releaseEdge;
  expect(productionConfigProblems(releaseEnv, edge, now).join('\n')).toContain(`Edge ${name}`);
});

test.each([
  ['a DEV project', { SUPABASE_PROJECT_REF: otherRefs[0] }, {}, 'SUPABASE_PROJECT_REF is a DEV or staging project'],
  ['a staging API address', { NEXT_PUBLIC_SUPABASE_URL: managedUrl(otherRefs[1]) }, {}, 'NEXT_PUBLIC_SUPABASE_URL points to a DEV or staging project'],
  ['only one non-production reference', { NONPROD_SUPABASE_PROJECT_REFS: otherRefs[0] }, {}, 'must list the DEV and staging'],
  ['a loopback web origin', { CORS_ALLOW_ORIGIN: `${site('console-v2')},http://localhost:3000` }, {}, 'CORS_ALLOW_ORIGIN must be an absolute HTTPS URL'],
  ['an origin with a path', { LANDING_SITE_URL: `${site('www')}/home` }, {}, 'LANDING_SITE_URL must list exact origins'],
  ['Console V2 outside the allowlist', { CORS_ALLOW_ORIGIN: site('console') }, {}, 'must include CONSOLE_V2_PROD_ORIGIN'],
  ['a Turnstile test site key', { LANDING_TURNSTILE_SITE_KEY: `1x${'0'.repeat(20)}AA` }, {}, 'LANDING_TURNSTILE_SITE_KEY must be a real'],
  ['a Turnstile test secret', {}, { MARKETING_TURNSTILE_SECRET_KEY: `1x${'0'.repeat(31)}AA` }, 'is a Cloudflare test key'],
  ['the DEV environment marker', {}, { EDGE_ENVIRONMENT: 'dev' }, 'Edge EDGE_ENVIRONMENT must be prod'],
  ['service-role fallback', {}, { EDGE_ALLOW_SERVICE_ROLE_FALLBACK: '1' }, 'Edge EDGE_ALLOW_SERVICE_ROLE_FALLBACK must be 0'],
  ['the smoke shortcut', {}, { EDGE_SMOKE_ALLOW: '1' }, 'Edge EDGE_SMOKE_ALLOW is test-only'],
  ['local QA mode', {}, { PUBLIC_EDGE_LOCAL_QA_ENABLED: '1' }, 'Edge PUBLIC_EDGE_LOCAL_QA_ENABLED is test-only'],
  ['a DEV function address', {}, { LABEL_RENDERER_INVOKE_URL: `${managedUrl(otherRefs[0])}/functions/v1/label-renderer` }, 'Edge LABEL_RENDERER_INVOKE_URL points to a DEV'],
  ['a token for another role', {}, { WEBHOOK_DB_JWT: releaseEdge.API_CALLER_DB_JWT }, 'Edge WEBHOOK_DB_JWT is not a usable edge_webhook_role token (role)'],
  ['an expired token', {}, { MARKETING_DB_JWT: createEdgeDbJwt({ secret, role: 'edge_marketing_role', nowSec: now / 1000 - 7200, ttlSec: 3600 }) }, '(expiry)'],
  ['a multi-origin Portal callback', {}, { PORTAL_ORIGIN: `${site('portal')},${site('portal-alt')}` }, 'Edge PORTAL_ORIGIN must be a single HTTPS origin'],
  ['a multi-origin Console V2 callback', {}, { CONSOLE_V2_ORIGIN: `${site('console-v2')},${site('console-alt')}` }, 'Edge CONSOLE_V2_ORIGIN must be a single HTTPS origin'],
])('refuses %s without printing any value', (_label, env, edge, expected) => {
  const settings = [{ ...releaseEnv, ...env }, { ...releaseEdge, ...edge }];
  const output = productionConfigProblems(...settings, now).join('\n');
  expect(output).toContain(expected);
  for (const value of settings.flatMap(Object.values)) if (value.length > 20) expect(output).not.toContain(value);
});

test('the config command fails closed on an unreadable function settings file', () => {
  const result = spawnSync(process.execPath, [
    resolve(__dirname, '../../../scripts/deploy/require-production-preflight.cjs'), 'config',
  ], { env: { ...process.env, ...releaseEnv, EDGE_SECRET_FILE: '/nonexistent/edge.env' }, encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe('production_config=fail EDGE_SECRET_FILE is missing or unreadable\n');
});

const runbook = readFileSync(resolve(__dirname, '../../../docs/ops/production-release.md'), 'utf8');
const commands = [...runbook.matchAll(/```bash\r?\n([\s\S]*?)\r?\n```/g)].map(([, block]) => block.split(/\r?\n/));
const providerCommand = /\$(SUPABASE|VERCEL|WRANGLER)_CLI/;
const applyBlocks = commands.filter(lines => lines.some(line => providerCommand.test(line)));

test('requires the shared exact-SHA CI check before creating the tag', () => {
  const block = commands.find(lines => lines.some(line => line.startsWith('git tag -a ')));
  expect(block).toBeDefined();
  const gate = block.indexOf('bash scripts/deploy/require-ci-gate.sh "$repo" "$RELEASE_SHA" "${app_gh[@]}" || exit 1');
  expect(gate).toBeGreaterThanOrEqual(0);
  expect(gate).toBeLessThan(block.findIndex(line => line.startsWith('git tag -a ')));
});

test('gates all production apply blocks and stops on command failure', () => {
  expect(applyBlocks).toHaveLength(3);
  for (const lines of applyBlocks) {
    expect(lines[0]).toBe('set -euo pipefail');
    expect(lines[1]).toBe('set +x');
    for (const [index, line] of lines.entries()) {
      if (line === '(') expect(lines[index + 1].trim()).toBe('set -euo pipefail');
    }
    const approval = lines.findIndex(line => line.includes('require-production-preflight.cjs'));
    const backupCheck = lines.findIndex(line => line.includes('check-supabase-backup.cjs'));
    const provider = lines.findIndex(line => providerCommand.test(line));
    expect(approval).toBeGreaterThanOrEqual(0);
    expect(lines[approval]).toContain('"$APP_RUN" "$repo" "$tag" "$RELEASE_SHA" || exit 1');
    expect(approval).toBeLessThan(backupCheck);
    expect(lines[backupCheck + 1]).toBe('node scripts/deploy/require-production-preflight.cjs config || exit 1');
    expect(backupCheck + 1).toBeLessThan(provider);
  }
});

test('checks the exact commit and a clean checkout before each apply block', () => {
  expect(applyBlocks).toHaveLength(3);
  for (const lines of applyBlocks) {
    expect(lines.slice(2, 6)).toEqual([
      'release_head=$(git rev-parse --verify HEAD)',
      '[[ "$release_head" == "$RELEASE_SHA" ]]',
      'release_status=$(git status --porcelain --untracked-files=all)',
      '[[ -z "$release_status" ]]',
    ]);
    expect(lines.findIndex(line => providerCommand.test(line))).toBeGreaterThan(5);
  }
});

test('checks credential files and reads their values before exporting them', () => {
  const scopes = applyBlocks.flatMap(lines => lines.join('\n').split(/\n\(\n/).slice(1));
  expect(scopes).toHaveLength(5);
  for (const [index, scope] of scopes.entries()) {
    const names = [
      ['SUPABASE_ACCESS_TOKEN', 'SUPABASE_DB_PASSWORD'],
      ['SUPABASE_ACCESS_TOKEN', 'SUPABASE_DB_PASSWORD'],
      ['SUPABASE_ACCESS_TOKEN'],
      ['VERCEL_TOKEN'],
      ['CLOUDFLARE_API_TOKEN'],
    ][index];
    const lines = scope.split('\n').map(line => line.trim());
    expect(lines[1]).toBe('set +x');
    expect(lines.slice(2, 5 + names.length)).toEqual([
      `[[ ${names.map(name => `-s "$${name}_FILE"`).join(' && ')} ]]`,
      ...names.map(name => `${name}=$(< "$${name}_FILE")`),
      `[[ ${names.map(name => `-n "$${name}"`).join(' && ')} ]]`,
      `export ${names.join(' ')}`,
    ]);
    expect(lines.findIndex(line => providerCommand.test(line))).toBeGreaterThan(4 + names.length);
  }
});

test('deploys the verified frozen Edge artifact to production inside the Supabase token scope', () => {
  const edgeBlocks = applyBlocks.filter(lines => lines.some(line => line.includes('deploy-frozen-edge.cjs')));
  expect(edgeBlocks).toHaveLength(1);
  const scopes = edgeBlocks[0].join('\n').split(/\n\(\n/).slice(1);
  const edgeScope = scopes.find(scope => scope.includes('deploy-frozen-edge.cjs'));
  expect(edgeScope).toBeDefined();
  expect(edgeScope.split('\n').slice(5, 10)).toEqual([
    '  export SUPABASE_ACCESS_TOKEN',
    '  node scripts/edge/deploy-frozen-edge.cjs --env prod ' + '\\',
    '    --workdir "$EDGE_FROZEN_WORKDIR" --manifest-digest "$EDGE_MANIFEST_SHA256" ' + '\\',
    '    --project-ref "$SUPABASE_PROJECT_REF" --supabase-cli "$SUPABASE_CLI"',
    ')',
  ]);
});

const workflow = parse(readFileSync(resolve(__dirname, '../../../.github/workflows/main.yml'), 'utf8'));
const { 'production-verify': verify, 'production-preflight': preflight } = workflow.jobs;

test('serializes the prod approval check behind tag verification with no apply step', () => {
  for (const job of [verify, preflight]) expect(job.if).toBe("needs.admit.outputs.lane == 'production-preflight'");
  // No other job may wait on the prod reviewer or run in prod.
  expect(Object.entries(workflow.jobs).filter(([, job]) => (job.environment?.name ?? job.environment) === 'prod').map(([id]) => id))
    .toEqual(['production-preflight']);
  expect(verify.environment).toBeUndefined();
  expect(verify.permissions).toEqual({ contents: 'read', checks: 'read', actions: 'read' });
  expect(verify.steps[1].with).toMatchObject({ ref: '${{ github.ref }}', 'persist-credentials': false });
  expect(verify.steps[2].run).toContain('refs/remotes/origin/main');
  expect(verify.steps[2].run).toContain('bash scripts/deploy/require-ci-gate.sh "$GITHUB_REPOSITORY" "$EXPECTED_SHA"');
  expect(preflight.needs).toEqual(['admit', 'production-verify']);
  expect(preflight.name).toBe('production-preflight');
  expect(preflight.permissions).toEqual({});
  expect(preflight.environment).toEqual({ name: 'prod', deployment: false });
  expect(preflight.concurrency).toEqual({ group: 'production-preflight', 'cancel-in-progress': false });
  expect(preflight.steps).toHaveLength(1);
  expect(preflight.steps[0].run).toMatch(/^printf .*\n\s+"\$GITHUB_REF_NAME" "\$EXPECTED_SHA" >> "\$GITHUB_STEP_SUMMARY"\n$/);
  expect(JSON.stringify([verify, preflight])).not.toMatch(/secrets\.|\b(?:supabase|psql|wrangler|vercel)\b/i);
});

test.each([
  ['refs/tags/v0.2.0', 'a'.repeat(40), 0],
  ['refs/tags/v0.2.0-rc.1', 'a'.repeat(40), 1],
  ['refs/heads/main', 'a'.repeat(40), 1],
  ['refs/tags/v00.2.0', 'a'.repeat(40), 1],
  ['refs/tags/v0.2.0', 'a'.repeat(39), 1],
])('enforces the pre-approval shell guard for %s (case %#)', (ref, sha, status) => {
  const result = spawnSync(bash, ['-c', verify.steps[0].run], {
    env: { ...process.env, GITHUB_REF: ref, EXPECTED_SHA: sha }, encoding: 'utf8', windowsHide: true,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(status);
});
