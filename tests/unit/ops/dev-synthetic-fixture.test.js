const { createHash, randomUUID } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

jest.mock('pg', () => ({ Client: jest.fn() }));

const { Client } = require('pg');
const { devLabelFixture, sweepDevFixtures, withDevFixture } = require('../../../scripts/deploy/dev-synthetic-fixture.cjs');
const { EXIT, main: runLabelProbe } = require('../../../scripts/deploy/dev-label-render-probe.cjs');

const projectRef = 'a'.repeat(20);
const env = {
  GITHUB_ACTIONS: 'true', DEPLOY_ENV: 'dev', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: 'b'.repeat(40),
  DEV_FIXTURE_TIMEOUT_MINUTES: '3', GITHUB_STEP_SUMMARY: 'summary', SUPABASE_PROJECT_REF: projectRef,
  SUPABASE_ACCESS_TOKEN: randomUUID(), SUPABASE_DB_PASSWORD: randomUUID(),
};
const dispatcherEnv = {
  ...env,
  DEV_FIXTURE_TIMEOUT_MINUTES: '20',
  RUNNER_ENVIRONMENT: 'github-hosted',
  GITHUB_REPOSITORY: 'MasarX/masarx-platform',
  GITHUB_WORKFLOW_REF: 'MasarX/masarx-platform/.github/workflows/nightly.yml@refs/heads/main',
  GITHUB_EVENT_NAME: 'schedule',
  VITE_SUPABASE_URL: 'https://' + projectRef + '.supabase.co',
};
const token = claims => ['synthetic', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'synthetic'].join('.');
const adminUsersPath = '/auth/v1/admin/users';

const poolerHost = ['aws-0-fixture', 'pooler', 'supabase', 'com'].join('.');

function provider({ loseCreate = false, failDelete = false, host = poolerHost, target = 'dev' } = {}) {
  const userId = randomUUID();
  let user;
  let tenantCreated = false;
  let authDeleted = false;
  const db = {
    connect: jest.fn().mockResolvedValue(undefined), end: jest.fn().mockResolvedValue(undefined), on: jest.fn(),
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
    if (path.endsWith('/secrets')) return Response.json(target === null ? [] : [
      { name: 'EDGE_ENVIRONMENT', value: createHash('sha256').update(target).digest('hex') },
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

function poolerResponse(fetch, response) {
  const request = fetch.getMockImplementation();
  fetch.mockImplementation((url, options) => new URL(url).pathname.endsWith('/config/database/pooler')
    ? Promise.resolve(response) : request(url, options));
}

const databaseStageFailures = [
  ['pooler-api', ({ fetch }) => poolerResponse(fetch, new Response(null, { status: 403 }))],
  ['pooler-config', ({ fetch }) => poolerResponse(fetch, Response.json([]))],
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
  const { db, fetch, options } = provider({ target: 'stg' });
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
  expect(db.query).not.toHaveBeenCalledWith(expect.stringContaining('WITH fixture_orgs'), expect.any(Array));
});

const now = Date.parse('2026-01-01T00:00:00Z');

function markedFixture(prefix, marker, orgAge, accountAge = orgAge) {
  const tag = prefix + '-' + randomUUID();
  const email = tag + '@example.invalid';
  return {
    tag,
    tenant: orgAge === null ? null : {
      id: randomUUID(), slug: tag, name: tag, createdAt: now - orgAge * 60_000,
      clientId: randomUUID(), shipmentId: randomUUID(),
    },
    account: accountAge === null ? null : {
      id: randomUUID(), email, metadata: { [marker]: tag }, createdAt: now - accountAge * 60_000,
    },
  };
}

function sweepProvider(fixtures, { unexpectedRows = false } = {}) {
  const context = provider();
  const { db, fetch } = context;
  const query = db.query.getMockImplementation();
  const request = fetch.getMockImplementation();
  const removedTenants = [];
  const removedAccounts = [];
  const selected = [];
  db.query.mockImplementation((sql, params) => {
    if (sql.startsWith('WITH fixture_orgs')) {
      expect(sql).toContain('FROM public.organizations WHERE slug ~ $2');
      expect(sql).toContain('raw_app_meta_data->>$1::text AS tag, created_at FROM auth.users WHERE email ~ $5');
      expect(sql).toContain('statement_timestamp() - make_interval(mins => $3::integer)');
      expect(sql).toContain('FULL JOIN fixture_accounts a ON a.email = o.slug || $4::text');
      expect(sql).toContain('o.name = o.slug AND o.created_at < cutoff');
      expect(sql).toContain("a.tag = split_part(a.email, '@', 1) AND a.created_at < cutoff");
      const [marker, tagPattern, minutes, domain, emailPattern] = params;
      const cutoff = now - minutes * 60_000;
      const rows = fixtures.flatMap(({ tag, tenant, account }) => {
        const org = tenant && new RegExp(tagPattern).test(tenant.slug) ? tenant : null;
        const auth = account && new RegExp(emailPattern).test(account.email) ? account : null;
        if ((!org && !auth) || (org && (org.name !== tag || org.createdAt >= cutoff))
          || (auth && (auth.email !== tag + domain || auth.metadata[marker] !== tag || auth.createdAt >= cutoff))) return [];
        selected.push(tag);
        return [{ tag, organizationId: org?.id, userId: auth?.id, cutoff: new Date(cutoff).toISOString() }];
      });
      return { rows };
    }
    if (sql.startsWith('SELECT c.id AS "clientId"')) {
      expect(sql).toContain('o.slug = $2 AND o.name = $2 AND o.created_at < $3::timestamptz');
      expect(sql).toContain('FOR UPDATE OF o');
      const { tenant } = fixtures.find(({ tenant }) => tenant?.id === params[0]);
      return { rows: unexpectedRows ? [] : [{ clientId: tenant.clientId, shipmentId: tenant.shipmentId }] };
    }
    if (sql.startsWith('DELETE FROM public.organizations') && fixtures.some(({ tenant }) => tenant?.id === params[0])) {
      removedTenants.push(params[0]);
    }
    if (sql.startsWith('SELECT 1 FROM auth.users a WHERE')) {
      expect(sql).toContain('a.raw_app_meta_data->>$3::text = $4 AND a.created_at < $5::timestamptz');
      expect(sql).toContain('NOT EXISTS (SELECT 1 FROM public.users WHERE id = a.id OR email = a.email)');
      const [id, email, marker, tag, cutoff] = params;
      const { account, tenant } = fixtures.find(({ account }) => account?.id === id);
      return { rowCount: Number(account.email === email && account.metadata[marker] === tag
        && account.createdAt < Date.parse(cutoff) && (!tenant || removedTenants.includes(tenant.id))) };
    }
    if (sql === 'SELECT 1 FROM auth.users WHERE id = $1') {
      return { rowCount: removedAccounts.includes(params[0]) ? 0 : 1 };
    }
    if (sql.includes('FROM public.provision_rbac_roles_from_templates_v1')) {
      return { rowCount: 1 };
    }
    return query(sql, params);
  });
  fetch.mockImplementation((url, options) => {
    const path = new URL(url).pathname;
    const id = path.split('/').at(-1);
    if (options.method === 'DELETE' && fixtures.some(({ account }) => account?.id === id)) {
      removedAccounts.push(id);
      return new Response(null, { status: 204 });
    }
    if (path.endsWith('/functions/v1/label-renderer')) {
      return Response.json({ ok: true, pdf_base64: Buffer.from('%PDF-1.7').toString('base64') });
    }
    return request(url, options);
  });
  return { ...context, selected, removedTenants, removedAccounts };
}

test('the label probe sweeps only expired marker-matched fixtures before creating a new account', async () => {
  const fixture = (...ages) => markedFixture('dev-label-probe', 'dev_label_probe', ...ages);
  const stale = fixture(4);
  const authOnly = fixture(null, 4);
  const tenantOnly = fixture(4, null);
  const fresh = fixture(2);
  const atCutoff = fixture(3);
  const freshTenant = fixture(2, 4);
  const freshAccount = fixture(4, 2);
  const noAuthMarker = fixture(4);
  noAuthMarker.account.metadata = { dev_design_sweep: 'dispatcher' };
  const differentTag = fixture(4);
  differentTag.account.metadata.dev_label_probe = stale.tag;
  const noTenantMarker = fixture(4);
  noTenantMarker.tenant.name = 'Regular tenant';
  const wrongPrefix = markedFixture('regular-tenant', 'dev_label_probe', 4);
  const wrongDomain = fixture(null, 4);
  wrongDomain.account.email = wrongDomain.tag + '@example-invalid';
  const persistentSweep = markedFixture('dev-design-sweep', 'dev_design_sweep', 1000);
  const { db, fetch, mask, selected, removedTenants, removedAccounts } = sweepProvider([
    stale, authOnly, tenantOnly, fresh, atCutoff, freshTenant, freshAccount, noAuthMarker,
    differentTag, noTenantMarker, wrongPrefix, wrongDomain, persistentSweep,
  ]);
  const dir = mkdtempSync(join(tmpdir(), 'label-probe-sweep-'));
  try {
    await expect(runLabelProbe({ ...env, GITHUB_STEP_SUMMARY: join(dir, 'summary') })).resolves.toBe(0);
    expect(selected).toEqual([stale.tag, authOnly.tag, tenantOnly.tag]);
    expect(removedTenants).toEqual([stale.tenant.id, tenantOnly.tenant.id]);
    expect(removedAccounts).toEqual([stale.account.id, authOnly.account.id]);
    const beforeCreate = fetch.mock.calls.findIndex(([url, req]) =>
      new URL(url).pathname === adminUsersPath && req.method === 'POST');
    const createTime = fetch.mock.invocationCallOrder[beforeCreate];
    const staleDeletes = db.query.mock.calls.filter(([sql], index) =>
      sql.startsWith('DELETE FROM public.') && db.query.mock.invocationCallOrder[index] < createTime);
    const tables = staleDeletes.map(([sql]) => sql.split(' ')[2]);
    expect(tables.slice(0, 4)).toEqual([
      'public.label_design_drafts', 'public.shipment_boxes', 'public.shipments', 'public.users',
    ]);
    expect(tables.at(-1)).toBe('public.organizations');
    const staleAccountDelete = fetch.mock.calls.findIndex(([url]) => new URL(url).pathname.endsWith(stale.account.id));
    const staleTenantDelete = db.query.mock.calls.findIndex(([sql, params]) =>
      sql.startsWith('DELETE FROM public.organizations') && params[0] === stale.tenant.id);
    expect(db.query.mock.invocationCallOrder[staleTenantDelete]).toBeLessThan(fetch.mock.invocationCallOrder[staleAccountDelete]);
    expect(staleAccountDelete).toBeLessThan(beforeCreate);
    expect(mask.mock.calls.filter(([line]) => line.startsWith('DEV_FIXTURE_SWEEP')))
      .toEqual([['DEV_FIXTURE_SWEEP tenants=2 accounts=2 runs=0']]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scheduled Console V2 promotions clean up expired temporary dispatchers using their own job timeout', async () => {
  const { cleanupDevFixtures } = await import('../../../scripts/deploy/console-v2-dev.mjs');
  const stale = markedFixture('dev-console-v2-probe', 'dev_console_v2_probe', 21);
  const inFlight = markedFixture('dev-console-v2-probe', 'dev_console_v2_probe', 19);
  const label = markedFixture('dev-label-probe', 'dev_label_probe', 21);
  const { db, fetch, selected, removedTenants, removedAccounts } = sweepProvider([stale, inFlight, label]);
  await cleanupDevFixtures(dispatcherEnv);
  expect(selected).toEqual([stale.tag]);
  expect(removedTenants).toEqual([stale.tenant.id]);
  expect(removedAccounts).toEqual([stale.account.id]);
  expect(db.query).not.toHaveBeenCalledWith(expect.stringContaining('DELETE FROM public.label_design_drafts'), expect.any(Array));
  expect(fetch.mock.calls.every(([, req]) => req.method !== 'POST')).toBe(true);
  expect(db.end).toHaveBeenCalledTimes(1);
});

test('a manually dispatched Console V2 cleanup can run twice without issuing deletes when there are no stale fixtures', async () => {
  const { cleanupDevFixtures } = await import('../../../scripts/deploy/console-v2-dev.mjs');
  const { db, fetch, mask } = sweepProvider([]);
  const manual = { ...dispatcherEnv, GITHUB_EVENT_NAME: 'workflow_dispatch', DEV_FIXTURE_TIMEOUT_MINUTES: '360' };

  await expect(cleanupDevFixtures(manual)).resolves.toBeUndefined();
  await expect(cleanupDevFixtures(manual)).resolves.toBeUndefined();
  expect(db.connect).toHaveBeenCalledTimes(2);
  expect(db.query).toHaveBeenCalledTimes(2);
  expect(db.query.mock.calls.some(([sql]) => /\bDELETE\b/i.test(sql))).toBe(false);
  expect(fetch.mock.calls.some(([, request]) => request.method === 'DELETE')).toBe(false);
  expect(db.end).toHaveBeenCalledTimes(2);
  expect(mask.mock.calls.filter(([line]) => line.startsWith('DEV_FIXTURE_SWEEP'))).toEqual([
    ['DEV_FIXTURE_SWEEP tenants=0 accounts=0'],
    ['DEV_FIXTURE_SWEEP tenants=0 accounts=0'],
  ]);
});

test.each([
  { GITHUB_EVENT_NAME: 'pull_request' },
  { GITHUB_EVENT_NAME: 'pull_request_target' },
  { GITHUB_EVENT_NAME: 'merge_group' },
  { GITHUB_EVENT_NAME: 'push' },
  { GITHUB_REF: 'refs/heads/topic' },
  { GITHUB_REPOSITORY: 'fixture/repo' },
  { GITHUB_WORKFLOW_REF: 'MasarX/masarx-platform/.github/workflows/deploy.yml@refs/heads/main' },
  { GITHUB_WORKFLOW_REF: undefined },
  { RUNNER_ENVIRONMENT: 'fixture-runner' },
])('Console V2 refuses untrusted cleanup context %j before provider access', async overrides => {
  const { cleanupDevFixtures } = await import('../../../scripts/deploy/console-v2-dev.mjs');
  const { fetch } = provider();

  await expect(cleanupDevFixtures({ ...dispatcherEnv, ...overrides })).rejects.toThrow('DEV_DISPATCHER_UNVERIFIED');
  expect(fetch).not.toHaveBeenCalled();
  expect(Client).not.toHaveBeenCalled();
});

test('unexpected tenant rows stop the sweep before either the tenant or its Auth account is deleted', async () => {
  const stale = markedFixture('dev-label-probe', 'dev_label_probe', 4);
  const { db, fetch, removedTenants, removedAccounts } = sweepProvider([stale], { unexpectedRows: true });
  await expect(sweepDevFixtures(env, devLabelFixture, EXIT)).rejects.toMatchObject({ code: EXIT.cleanupDatabase });
  expect(db.query).toHaveBeenCalledWith('ROLLBACK');
  expect(db.query).not.toHaveBeenCalledWith(expect.stringContaining('DELETE FROM public.'), expect.any(Array));
  expect(fetch.mock.calls.some(([, req]) => req.method === 'DELETE')).toBe(false);
  expect(removedTenants).toEqual([]);
  expect(removedAccounts).toEqual([]);
});

test.each([
  { DEPLOY_ENV: 'stg' },
  { DEPLOY_ENV: 'prod' },
  { DEPLOY_TARGET_ENV: 'prod' },
  { GITHUB_REF: 'refs/heads/topic' },
  { DEV_FIXTURE_TIMEOUT_MINUTES: undefined },
  { DEV_FIXTURE_TIMEOUT_MINUTES: '0' },
  { DEV_FIXTURE_TIMEOUT_MINUTES: '361' },
  { DEV_FIXTURE_TIMEOUT_MINUTES: '1.5' },
])('rejects invalid DEV sweep configuration %j before provider access', async overrides => {
  const { fetch } = provider();
  await expect(sweepDevFixtures({ ...env, ...overrides }, devLabelFixture, EXIT))
    .rejects.toMatchObject({ code: EXIT.configuration });
  expect(fetch).not.toHaveBeenCalled();
  expect(Client).not.toHaveBeenCalled();
});

test('refuses to open a database if the resolved project independently identifies as production', async () => {
  const { fetch } = provider({ target: 'prod' });
  await expect(sweepDevFixtures(env, devLabelFixture, EXIT)).rejects.toMatchObject({ code: EXIT.configuration });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(new URL(fetch.mock.calls[0][0]).pathname).toMatch(/\/secrets$/);
  expect(Client).not.toHaveBeenCalled();
});

test.each([
  ['staging', 'stg'],
  ['missing', null],
])('refuses to open a database when the DEV marker is %s', async (_, target) => {
  const { fetch } = provider({ target });
  await expect(sweepDevFixtures(env, devLabelFixture, EXIT)).rejects.toMatchObject({ code: EXIT.configuration });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(new URL(fetch.mock.calls[0][0]).pathname).toMatch(/\/secrets$/);
  expect(Client).not.toHaveBeenCalled();
});

test.each([
  ['connect', 'pooler-connect'],
  ['query', 'stale-fixture-sweep'],
])('preserves the primary %s failure when closing the sweep database also fails', async (method, stage) => {
  const { db } = sweepProvider([]);
  db[method].mockRejectedValueOnce(new Error('Synthetic primary failure'));
  db.end.mockRejectedValueOnce(new Error('Synthetic close failure'));

  await expect(sweepDevFixtures(env, devLabelFixture, EXIT)).rejects.toMatchObject({ code: EXIT.database, stage });
  expect(db.end).toHaveBeenCalledTimes(1);
});

test('reports a database close failure after a successful sweep', async () => {
  const { db } = sweepProvider([]);
  db.end.mockRejectedValueOnce(new Error('Synthetic close failure'));

  await expect(sweepDevFixtures(env, devLabelFixture, { ...EXIT, databaseClose: 'fixture database close' }))
    .rejects.toMatchObject({ code: 'fixture database close' });
  expect(db.end).toHaveBeenCalledTimes(1);
});

test('the label probe reports its sweep failure when closing the database also fails', async () => {
  const { db } = sweepProvider([]);
  db.query.mockRejectedValueOnce(new Error('Synthetic sweep failure'));
  db.end.mockRejectedValueOnce(new Error('Synthetic close failure'));
  const reportError = jest.spyOn(console, 'error').mockImplementation(() => {});
  const dir = mkdtempSync(join(tmpdir(), 'label-probe-sweep-error-'));
  const summary = join(dir, 'summary');
  try {
    await expect(runLabelProbe({ ...env, GITHUB_STEP_SUMMARY: summary })).resolves.toBe(EXIT.database);
    const diagnostic = 'LABEL_PROBE_DATABASE stage=stale-fixture-sweep';
    expect(reportError).toHaveBeenCalledWith(diagnostic);
    expect(readFileSync(summary, 'utf8')).toContain(diagnostic);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const probeTenant = devLabelFixture.tenant;

async function runProbeWithTenant(tenant, { staleRuns = 0 } = {}) {
  const context = sweepProvider([]);
  const { db } = context;
  const query = db.query.getMockImplementation();
  const cutoff = new Date(now - 3 * 60_000).toISOString();
  db.query.mockImplementation((sql, params) => {
    if (sql.startsWith('SELECT o.id AS "organizationId"') && sql.includes('cutoff')) {
      expect(params).toEqual([probeTenant, 3]);
      return { rows: tenant ? [{ organizationId: tenant.id, cutoff }] : [] };
    }
    if (sql.startsWith('SELECT o.id AS "organizationId"')) {
      expect(params).toEqual([probeTenant]);
      return { rows: tenant ? [{ organizationId: tenant.id, clientId: tenant.clientId }] : [] };
    }
    if (tenant && sql.startsWith('SELECT 1 FROM public.organizations WHERE id = $1 AND slug = $2 FOR UPDATE')) {
      expect(params).toEqual([tenant.id, probeTenant]);
      return { rowCount: 1 };
    }
    if (sql.startsWith('DELETE FROM public.shipments') && sql.includes('created_at')) return { rowCount: staleRuns };
    return query(sql, params);
  });
  const dir = mkdtempSync(join(tmpdir(), 'label-probe-tenant-'));
  try {
    await expect(runLabelProbe({ ...env, GITHUB_STEP_SUMMARY: join(dir, 'summary') })).resolves.toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const statements = db.query.mock.calls.map(([sql, params]) => ({ sql, params }));
  return { ...context, statements, cutoff };
}

test('the label probe reuses its persistent tenant and removes only the rows of its own run', async () => {
  const tenant = { id: randomUUID(), clientId: randomUUID() };
  const { statements, userId } = await runProbeWithTenant(tenant);
  expect(statements.some(({ sql }) => /^INSERT INTO public\.(organizations|clients)\b/.test(sql))).toBe(false);
  const user = statements.find(({ sql }) => sql.startsWith('INSERT INTO public.users'));
  expect(user.params.slice(0, 2)).toEqual([userId, tenant.id]);
  const shipment = statements.find(({ sql }) => sql.includes('INSERT INTO public.shipments'));
  expect(shipment.params.slice(1, 3)).toEqual([tenant.id, tenant.clientId]);
  const deletes = statements.filter(({ sql }) => sql.startsWith('DELETE FROM public.') && !sql.includes('created_at'));
  expect(deletes.map(({ sql }) => sql.split(' ')[2])).toEqual([
    'public.label_design_drafts', 'public.shipment_boxes', 'public.shipments', 'public.users',
    'public.settings_resolution_log', 'public.decision_log',
  ]);
  for (const { sql, params } of deletes) {
    expect(sql).toMatch(/\b(organization_id|client_id) = \$\d\b/);
    expect(params.some(value => value === tenant.id || value === tenant.clientId)).toBe(true);
  }
  const verified = statements.filter(({ sql }) => sql.startsWith('SELECT 1 FROM public.'));
  expect(verified.map(({ sql }) => sql.split(' ')[3])).not.toContain('public.rbac_roles');
});

test('the label probe creates its persistent tenant once when it is missing', async () => {
  const { statements } = await runProbeWithTenant(null);
  const organization = statements.filter(({ sql }) => sql.startsWith('INSERT INTO public.organizations'));
  const client = statements.filter(({ sql }) => sql.startsWith('INSERT INTO public.clients'));
  expect(organization).toHaveLength(1);
  expect(organization[0].params[1]).toBe(probeTenant);
  expect(client).toHaveLength(1);
  expect(client[0].params.slice(1)).toEqual([organization[0].params[0], probeTenant]);
  expect(statements.some(({ sql }) => sql.startsWith('DELETE FROM public.') && sql.includes('created_at'))).toBe(false);
});

test('stale runs in the persistent tenant are removed by marker and age before their accounts', async () => {
  const tenant = { id: randomUUID(), clientId: randomUUID() };
  const { statements, mask, cutoff } = await runProbeWithTenant(tenant, { staleRuns: 2 });
  const legacySweep = statements.findIndex(({ sql }) => sql.startsWith('WITH fixture_orgs'));
  const stale = statements.slice(0, legacySweep).filter(({ sql }) => sql.startsWith('DELETE FROM public.'));
  expect(stale.map(({ sql }) => sql.split(' ')[2])).toEqual([
    'public.label_design_drafts', 'public.shipment_boxes', 'public.shipments', 'public.users',
  ]);
  for (const { sql, params } of stale) {
    expect(sql).toContain('WHERE organization_id = $1');
    expect(params.slice(0, 2)).toEqual([tenant.id, cutoff]);
    expect(sql).toMatch(/created_at (<|>=) \$2::timestamptz/);
  }
  const userFilter = stale.at(-1);
  expect(userFilter.sql).toContain('u.full_name = split_part(u.email, \'@\', 1)');
  expect(userFilter.sql).toContain('NOT EXISTS (SELECT 1 FROM auth.users a WHERE a.email = u.email AND a.created_at >= $2::timestamptz)');
  expect(new RegExp(userFilter.params[2]).test(`dev-label-probe-${randomUUID()}@example.invalid`)).toBe(true);
  expect(new RegExp(userFilter.params[2]).test('dispatcher@example.invalid')).toBe(false);
  expect(mask.mock.calls.filter(([line]) => line.startsWith('DEV_FIXTURE_SWEEP')))
    .toEqual([['DEV_FIXTURE_SWEEP tenants=0 accounts=0 runs=2']]);
});

test('a persistent tenant is refused without the DEV sweep that removes its stale runs', async () => {
  const { fetch, options } = provider();
  await expect(withDevFixture(env, { ...options, tenant: probeTenant }, jest.fn()))
    .rejects.toMatchObject({ code: EXIT.configuration });
  expect(fetch).not.toHaveBeenCalled();
});
