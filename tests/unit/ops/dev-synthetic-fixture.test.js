const { createHash, randomUUID } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

jest.mock('pg', () => ({ Client: jest.fn() }));

const { Client } = require('pg');
const { withDevFixture } = require('../../../scripts/deploy/dev-synthetic-fixture.cjs');
const { EXIT, main: runLabelProbe } = require('../../../scripts/deploy/dev-label-render-probe.cjs');

const projectRef = 'a'.repeat(20);
const env = {
  GITHUB_ACTIONS: 'true', DEPLOY_ENV: 'dev', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: 'b'.repeat(40),
  GITHUB_STEP_SUMMARY: 'summary', SUPABASE_PROJECT_REF: projectRef,
  SUPABASE_ACCESS_TOKEN: randomUUID(), SUPABASE_DB_PASSWORD: randomUUID(),
};
const token = claims => ['synthetic', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'synthetic'].join('.');
const adminUsersPath = '/auth/v1/admin/users';

const poolerHost = ['aws-0-fixture', 'pooler', 'supabase', 'com'].join('.');

function provider({ loseCreate = false, failDelete = false, host = poolerHost } = {}) {
  const userId = randomUUID();
  let user;
  let tenantCreated = false;
  let authDeleted = false;
  const db = {
    connect: jest.fn().mockResolvedValue(undefined), end: jest.fn(), on: jest.fn(),
    query: jest.fn(async (sql) => {
      if (sql.startsWith('INSERT INTO public.organizations')) tenantCreated = true;
      if (sql.includes('FOR UPDATE')) return { rowCount: tenantCreated ? 1 : 0 };
      if (sql.startsWith('SELECT id FROM auth.users')) return { rows: [{ id: userId }] };
      if (sql.startsWith('SELECT 1 FROM auth.users')) return { rowCount: authDeleted ? 0 : 1 };
      return { rows: [], rowCount: 0 };
    }),
  };
  Client.mockImplementation(() => db);
  const fetch = jest.spyOn(global, 'fetch').mockImplementation(async (url, request) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/secrets')) return Response.json([
      { name: 'EDGE_ENVIRONMENT', value: createHash('sha256').update('stg').digest('hex') },
    ]);
    if (path.endsWith('/api-keys')) return Response.json(['anon', 'service_role'].map(role =>
      ({ name: role, api_key: token({ role, ref: projectRef }) })));
    if (path.endsWith('/config/database/pooler')) {
      return Response.json([{ database_type: 'PRIMARY', db_host: host }]);
    }
    if (path.endsWith('/admin/users') && request.method === 'POST') {
      const { email, app_metadata } = JSON.parse(request.body);
      user = { id: userId, email, app_metadata, role: 'authenticated' };
      if (loseCreate) throw new Error('Synthetic lost response');
      return Response.json({ user }, { status: 201 });
    }
    if (path.endsWith('/token')) {
      return Response.json({ user, access_token: token({ role: 'authenticated', sub: userId }), refresh_token: randomUUID() });
    }
    if (path.endsWith(userId) && request.method === 'DELETE') {
      authDeleted = !failDelete;
      return new Response(null, { status: failDelete ? 503 : 204 });
    }
    throw new Error('Unexpected simulated request');
  });
  const mask = jest.spyOn(console, 'log').mockImplementation(() => {});
  const seedUser = jest.fn();
  const options = { prefix: 'dev-unit-probe', marker: 'dev_unit_probe', exit: EXIT, seedUser };
  return { db, fetch, mask, options, userId };
}

afterEach(() => {
  jest.restoreAllMocks();
  Client.mockReset();
});

const databaseStageFailures = [
  ['pooler-api', ({ fetch }) => fetch.mockResolvedValueOnce(Response.json(['anon', 'service_role'].map(role =>
    ({ name: role, api_key: token({ role, ref: projectRef }) }))))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))],
  ['pooler-config', ({ fetch }) => fetch.mockResolvedValueOnce(Response.json(['anon', 'service_role'].map(role =>
    ({ name: role, api_key: token({ role, ref: projectRef }) }))))
    .mockResolvedValueOnce(Response.json([]))],
  ['pooler-connect', ({ db }) => db.connect.mockRejectedValueOnce(new Error(randomUUID()))],
];

test.each(databaseStageFailures)('reports a database setup failure at %s before creating a fixture', async (stage, fail) => {
  const fixture = provider();
  fail(fixture);
  const use = jest.fn();
  const result = withDevFixture(env, fixture.options, use);
  if (stage === 'pooler-connect') {
    await expect(result).resolves.toMatchObject({ error: { stage, code: EXIT.database }, cleaned: false });
  } else {
    await expect(result).rejects.toMatchObject({ stage, code: EXIT.database });
  }
  expect(fixture.options.seedUser).not.toHaveBeenCalled();
  expect(use).not.toHaveBeenCalled();
});

test.each(databaseStageFailures)('prints the label probe stage %s to stderr and the job summary', async (stage, fail) => {
  const fixture = provider();
  fail(fixture);
  const dir = mkdtempSync(join(tmpdir(), 'label-probe-database-'));
  const summary = join(dir, 'summary');
  const reportError = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(runLabelProbe({ ...env, GITHUB_STEP_SUMMARY: summary })).resolves.toBe(EXIT.database);
    const lines = [
      'LABEL_PROBE_ERROR code=12',
      'LABEL_PROBE_DATABASE stage=' + stage,
    ];
    expect(reportError.mock.calls).toEqual(lines.map(line => [line]));
    expect(readFileSync(summary, 'utf8')).toBe(lines.join('\n') + '\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('creates a masked, confirmed synthetic account and verifies cleanup after successful use', async () => {
  const { db, fetch, mask, options, userId } = provider();
  const receipt = await withDevFixture(env, options, async fixture => {
    expect(options.seedUser).toHaveBeenCalledWith(db, expect.objectContaining({ email: fixture.credentials.email }), userId);
    const session = await fixture.signIn();
    expect(session.user.id).toBe(userId);
    return fixture.tracking;
  });

  expect(receipt).toEqual({ result: expect.stringMatching(/^[A-F0-9]{32}$/), error: undefined, cleanupErrors: [], cleaned: true });
  const [[, create], [signInUrl, signIn], [deleteUrl, remove]] = fetch.mock.calls.slice(2);
  const credentials = JSON.parse(signIn.body);
  expect(JSON.parse(create.body)).toEqual({
    ...credentials, email_confirm: true, app_metadata: { dev_unit_probe: credentials.email.split('@')[0] },
  });
  expect(credentials.email).toMatch(/^dev-unit-probe-.*@example\.invalid$/);
  const maskIndex = mask.mock.calls.findIndex(([line]) => line === `::add-mask::${credentials.password}`);
  expect(maskIndex).toBeGreaterThanOrEqual(0);
  expect(mask.mock.invocationCallOrder[maskIndex]).toBeLessThan(fetch.mock.invocationCallOrder[2]);
  expect(new URL(signInUrl).searchParams.get('grant_type')).toBe('password');
  expect(signIn.signal).toBeInstanceOf(AbortSignal);
  expect(new URL(deleteUrl).pathname).toBe(`${adminUsersPath}/${userId}`);
  expect(remove.method).toBe('DELETE');
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM public.organizations'), expect.any(Array));
  expect(db.query).toHaveBeenCalledWith('SELECT 1 FROM auth.users WHERE email = $1', [credentials.email]);
  expect(db.end).toHaveBeenCalledTimes(1);
});

test.each([undefined, 'fixture database close'])('reports a failed database close after successful use with stage %s', async (databaseClose) => {
  const { db, fetch, options } = provider();
  const failure = new Error(randomUUID());
  db.end.mockRejectedValue(failure);
  const use = jest.fn().mockResolvedValue('completed');
  const result = withDevFixture(env, { ...options, exit: { ...options.exit, databaseClose } }, use);

  if (databaseClose) {
    await expect(result).rejects.toMatchObject({ code: databaseClose, message: 'DEV synthetic fixture failed' });
  } else {
    await expect(result).rejects.toBe(failure);
  }
  expect(use).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls.at(-1)[1].method).toBe('DELETE');
  expect(db.end).toHaveBeenCalledTimes(1);
});

test('rejects a nonregional pooler before opening the synthetic fixture database', async () => {
  const { fetch, options } = provider({ host: poolerHost.replace('aws-0-fixture', 'nonregional') });
  const use = jest.fn();
  await expect(withDevFixture(env, options, use)).rejects.toMatchObject({ code: EXIT.database });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(Client).not.toHaveBeenCalled();
  expect(use).not.toHaveBeenCalled();
});

test('cleans up after the fixture consumer fails', async () => {
  const { db, fetch, options } = provider();
  const error = new Error('Synthetic read failed');
  const receipt = await withDevFixture(env, options, async () => { throw error; });
  expect(receipt).toMatchObject({ error, cleanupErrors: [], cleaned: true });
  expect(fetch.mock.calls.at(-1)[1].method).toBe('DELETE');
  expect(db.end).toHaveBeenCalledTimes(1);
});

test('finds and removes only the marked account after a lost create response', async () => {
  const { db, fetch, options, userId } = provider({ loseCreate: true });
  const use = jest.fn();
  const receipt = await withDevFixture(env, options, use);
  const create = JSON.parse(fetch.mock.calls[2][1].body);
  expect(receipt).toMatchObject({ error: { code: EXIT.authCreate }, cleanupErrors: [], cleaned: true });
  expect(use).not.toHaveBeenCalled();
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining('raw_app_meta_data'),
    [create.email, options.marker, create.app_metadata[options.marker]]);
  expect(new URL(fetch.mock.calls.at(-1)[0]).pathname).toBe(`${adminUsersPath}/${userId}`);
  expect(db.query.mock.calls.some(([sql]) => sql.startsWith('DELETE FROM public.'))).toBe(false);
});

test('reports fixed failure codes when the Auth account is still present after cleanup', async () => {
  const { db, options } = provider({ failDelete: true });
  const receipt = await withDevFixture(env, options, async () => 'completed');
  expect(receipt).toMatchObject({ result: 'completed', cleanupErrors: [EXIT.cleanupAuth, EXIT.cleanupVerify], cleaned: false });
  expect(db.end).toHaveBeenCalledTimes(1);
});

test('only an opted-in caller can use the synthetic fixture on a bound staging release candidate', async () => {
  const { fetch, options } = provider();
  const staging = {
    ...env,
    DEPLOY_ENV: 'stg',
    DEPLOY_TARGET_ENV: 'stg',
    GITHUB_REF: 'refs/tags/v1.2.3-rc.1',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REPOSITORY: 'fixture/repo',
    GITHUB_WORKFLOW_REF: 'fixture/repo/.github/workflows/deploy-stg.yml@refs/tags/v1.2.3-rc.1',
    GITHUB_RUN_ATTEMPT: '1',
    NEXT_PUBLIC_SUPABASE_URL: 'https://' + projectRef + '.supabase.co',
    STG_DATABASE_BINDING: createHash('sha256').update(projectRef).digest('hex'),
    STG_RELEASE_REF_PATTERN: '^refs/tags/v1[.]2[.]3-rc[.]1$',
  };
  const use = jest.fn();
  await expect(withDevFixture(staging, options, use)).rejects.toMatchObject({ code: EXIT.configuration });
  expect(fetch).not.toHaveBeenCalled();
  const driftedRef = 'c'.repeat(20);
  await expect(withDevFixture({
    ...staging, SUPABASE_PROJECT_REF: driftedRef, NEXT_PUBLIC_SUPABASE_URL: 'https://' + driftedRef + '.supabase.co',
  }, { ...options, allowStaging: true }, use)).rejects.toMatchObject({ code: EXIT.configuration });
  expect(fetch).not.toHaveBeenCalled();
  expect(Client).not.toHaveBeenCalled();
  const receipt = await withDevFixture(staging, { ...options, allowStaging: true }, use);
  expect(new URL(fetch.mock.calls[0][0]).pathname).toMatch(/\/secrets$/);
  expect(receipt).toMatchObject({ cleanupErrors: [], cleaned: true });
  expect(use).toHaveBeenCalledTimes(1);
});
