const { randomBytes, randomUUID } = require('node:crypto');
const { accountKeys, journeyAccounts, sweepFixtureKeys } = require('../../../scripts/deploy/dev-journey-accounts.cjs');

class MockClient {
  connectionParameters = { query_timeout: 25000 };
  getTransactionStatus() { return 'I'; }
}
jest.mock('pg', () => ({ Client: MockClient }));

let seed, seal, lock, verify;
beforeAll(async () => {
  ({ seedDevSlotJourneys: seed, verifyDevSlotFieldOps: verify } = await import('../../../scripts/deploy/dev-slot-journeys.mjs'));
  ({ seal, LOCK: lock } = await import('../../../config/ops/images/dev-runtime/profile.mjs'));
});

function fixture() {
  const target = { environment: 'dev', synthetic: true, slotId: randomUUID(),
    release: randomBytes(20).toString('hex'), systemIdentifier: '123456789' };
  const passwords = JSON.stringify(Object.fromEntries(accountKeys.map(k => [k, randomBytes(24).toString('hex')])));
  const ledger = [{ version: '1', file: 'migration.sql', digest: 'synthetic' }];
  const receipt = { slot_id: target.slotId, system_identifier: target.systemIdentifier, live: target.systemIdentifier,
    current_commit: target.release, in_progress: null, inventory: seal(ledger), migration_count: 1 };
  const calls = [];
  const db = new MockClient();
  const state = { db, target, passwords, calls, receipt, history: [{ version: '1' }], locked: true };
  db.query = async (sql, params) => {
    calls.push(sql);
    if (state.fail && sql.includes(state.fail)) throw new Error(passwords);
    if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked: state.locked && params[0] === lock }] };
    if (sql.includes('pg_catalog.pg_control_system()')) return { rows: [receipt] };
    if (sql.includes('migration_ledger')) return { rows: ledger };
    if (sql.includes('schema_migrations')) return { rows: state.history };
    if (sql.includes('organization_access_open_v1')) return { rows: [{ allowed: true }] };
    if (state.collision && sql.includes('FROM ' + state.collision)) return { rows: [{ id: randomUUID() }] };
    if (sql.includes('INSERT INTO public.organizations')) throw new Error(passwords);
    return { rows: [] };
  };
  return state;
}

test.each([
  { environment: 'stg' }, { environment: 'prod' }, { synthetic: false }, { synthetic: 'true' },
  { owner: true }, { authUrl: 'other' }, { slotId: 'invalid' }, { release: '' }, { systemIdentifier: 123456789 },
])('invalid target %j cannot start a transaction', async override => {
  const { db, target, passwords, calls } = fixture();
  await expect(seed(db, { ...target, ...override }, passwords)).rejects.toThrow(/configuration/);
  expect(calls).toHaveLength(0);
});

test('rejects pool dispatch, nested transactions, missing and reused journey passwords', async () => {
  const { db, target, passwords, calls } = fixture();
  await expect(seed({ query: db.query }, target, passwords)).rejects.toThrow(/configuration/);
  await expect(seed(db, target, '{}')).rejects.toThrow(/configuration/);
  const values = JSON.parse(passwords);
  values.sender_user = values.dispatcher;
  await expect(seed(db, target, JSON.stringify(values))).rejects.toThrow(/configuration/);
  db.getTransactionStatus = () => 'T';
  await expect(seed(db, target, passwords)).rejects.toThrow(/configuration/);
  expect(calls).toHaveLength(0);
});

test.each([
  { slot_id: randomUUID() }, { current_commit: randomBytes(20).toString('hex') },
  { system_identifier: '999' }, { live: '999' }, { in_progress: randomBytes(20).toString('hex') },
  { migration_count: 0 }, { inventory: 'unsealed' },
])('release mismatch %j refuses all writes', async override => {
  const { db, target, passwords, calls, receipt } = fixture();
  Object.assign(receipt, override);
  await expect(seed(db, target, passwords)).rejects.toThrow(/enrollment/);
  expect(calls.at(-1)).toBe('ROLLBACK');
  expect(calls.join(' ')).not.toMatch(/public\.organizations|INSERT|UPDATE|DELETE/);
});

test.each([{ locked: false }, { history: [] }, { history: [{ version: '2' }] }])('requires migration exclusion and exact live history %j', async override => {
  const { db, target, passwords, calls } = Object.assign(fixture(), override);
  await expect(seed(db, target, passwords)).rejects.toThrow(/enrollment/);
  expect(calls.at(-1)).toBe('ROLLBACK');
  expect(calls.join(' ')).not.toContain('public.organizations');
});

test.each(['public.organizations', 'public.clients', 'public.senders', 'public.recipients',
  'public.shipments', 'public.users', 'public.rbac_user_role_assignments', 'auth.users', 'auth.identities'])(
  '%s collision refuses the entire seed before inserts', async collision => {
    const { db, target, passwords, calls } = Object.assign(fixture(), { collision });
    await expect(seed(db, target, passwords)).rejects.toThrow(/ownership/);
    expect(calls.at(-1)).toBe('ROLLBACK');
    expect(calls.join(' ')).not.toMatch(/INSERT INTO|UPDATE public|DELETE FROM|upsert_settings/);
  },
);

test.each([undefined, 'ROLLBACK'])('never exposes driver, password or cleanup details (failure %s)', async fail => {
  const { db, target, passwords, calls } = Object.assign(fixture(), { fail });
  const spies = ['log', 'warn', 'error'].map(method => jest.spyOn(console, method).mockImplementation(() => {}));
  const fetch = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected transport'));
  try {
    await expect(seed(db, target, passwords)).rejects.toThrow(/^Synthetic DEV journey seed refused at fixtures$/);
    expect(calls.at(-1)).toBe('ROLLBACK');
    expect(fetch).not.toHaveBeenCalled();
    expect(spies.every(spy => spy.mock.calls.length === 0)).toBe(true);
  } finally {
    for (const spy of [...spies, fetch]) spy.mockRestore();
  }
});

test('slot-scoped client ID is stable and distinct from the tenant, senders and other slots', () => {
  const { target: { slotId }, passwords } = fixture();
  const { organizationId, clientId } = sweepFixtureKeys(slotId);
  expect(clientId).toMatch(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  expect(sweepFixtureKeys(slotId).clientId).toBe(clientId);
  expect([organizationId, sweepFixtureKeys(randomUUID()).clientId,
    ...Object.values(journeyAccounts(slotId, passwords)).map(a => a.scopeId)]).not.toContain(clientId);
});

function store() {
  const { db, target, passwords, calls, receipt } = fixture();
  const { organizationId, clientId, shipmentKey } = sweepFixtureKeys(target.slotId);
  const { formatUuid } = require('../../../scripts/deploy/dev-journey-accounts.cjs');
  const roles = require('../../../config/dev/sweep-roles.json');
  const accounts = journeyAccounts(target.slotId, passwords);
  const secretValues = Object.values(JSON.parse(passwords));
  const rows = { organizations: [], clients: [], senders: [], recipients: [], shipments: [], users: [] };
  const auth = [], links = [];
  const query = db.query;
  let writes = 0;
  let exposed = false;
  // The billing migration adds read access to existing finance viewers.
  let financeGrants = ['saas_billing.read'];
  db.query = async (sql, params = []) => {
    exposed ||= secretValues.some(p => sql.includes(p) || JSON.stringify(params).includes(p));
    if (/^\s*(?:BEGIN|SET |ROLLBACK|COMMIT)/.test(sql) || /pg_try_advisory|pg_control_system|migration_ledger|schema_migrations|organization_access_open/.test(sql)) {
      return query(sql, params);
    }
    if (sql.includes('INSERT INTO public.organizations')) {
      const [slug, name, org, sender, primary, tracking_number, bind, recipient, phone_number, client_id] = params;
      const organization_id = formatUuid(org);
      const sender_id = formatUuid(sender);
      const id = formatUuid(primary);
      const recipient_id = formatUuid(recipient);
      if (!rows.organizations.length) {
        rows.organizations.push({ id: organization_id, slug, name, billing_status: 'active' });
        rows.clients.push({ id: client_id, organization_id, slug, name, status: 'active' });
        rows.senders.push({ id: sender_id, client_id, name, status: 'active' });
        rows.recipients.push({ id: recipient_id, organization_id, client_id, name: 'Design sweep recipient', phone_number });
        rows.shipments.push({ id, tracking_number, organization_id, client_id, sender_id: bind ? sender_id : null,
          recipient_id, service_type: 'delivery', status: 'pending' });
      }
      return { rows: [{ organization_id, sender_id, shipment_id: id }] };
    }
    if (sql.includes('INSERT INTO public.senders')) {
      const [organization_id, primary, json] = params;
      return { rows: JSON.parse(json).map(({ id, name, tracking_number }) => {
        const shipment_id = tracking_number && formatUuid(tracking_number.toLowerCase());
        if (id !== primary && !rows.senders.some(s => s.id === id)) {
          rows.senders.push({ id, name, client_id: clientId, status: 'active' });
          if (shipment_id) rows.shipments.push({ id: shipment_id, tracking_number, sender_id: id, organization_id,
            client_id: clientId, recipient_id: null, service_type: 'delivery', status: 'pending' });
        }
        return { sender_id: id, shipment_id };
      }) };
    }
    if (sql.includes('upsert_settings_value_v1')) return { rows: [] };
    if (sql.includes('resolve_role_keys_v1')) {
      const key = params[3];
      if (key === 'driver') return { rows: [{ roles: [key], capabilities: ['tasks.read'], default_capabilities: ['tasks.read'] }] };
      const capabilities = key === 'finance_viewer' ? [...roles[key].required, ...financeGrants] : roles[key].required;
      return { rows: [{ roles: [key], capabilities }] };
    }
    if (sql.includes('INSERT INTO auth.users')) {
      const [id, email, encrypted_password, raw_app_meta_data] = params;
      auth.push({ id, email, encrypted_password, raw_app_meta_data, valid: true });
      writes++;
    } else if (sql.includes('INSERT INTO auth.identities')) {
      const [id, email] = params;
      links.push({ user_id: id, email, sub: id, provider_id: id, provider: 'email' });
    } else if (sql.includes('INSERT INTO public.users')) {
      const [id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id] = params;
      rows.users.push({ id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id, status: 'active' });
      return { rows: [{ id }] };
    } else if (sql.includes('FROM auth.users')) return { rows: auth };
    else if (sql.includes('FROM auth.identities')) return { rows: links };
    return { rows: rows[/FROM public\.(\w+)/.exec(sql)?.[1]] ?? [] };
  };
  return { db, target, passwords, calls, receipt, organizationId, clientId, shipmentKey, accounts, rows, auth, links,
    get writes() { return writes; }, get exposed() { return exposed; }, set financeGrants(value) { financeGrants = value; } };
}

test('all journey accounts share one scoped transaction and repeat without changing Auth or leaking passwords', async () => {
  const state = store();
  const { db, target, passwords, calls, organizationId, clientId, shipmentKey, accounts, rows, auth } = state;
  const result = await seed(db, target, passwords);
  expect(result).toEqual({ organizationId, clientId, senderId: accounts.sender_user.scopeId,
    reference: shipmentKey.toUpperCase(), phoneLast3: rows.recipients[0].phone_number.slice(-3) });
  expect(rows.shipments.map(s => s.sender_id)).toEqual([accounts.sender_user.scopeId, accounts.sender_user_other.scopeId]);
  expect(rows.users.map(u => [u.access_scope_type, u.access_scope_id])).toEqual(Object.values(accounts)
    .map(account => [account.scopeId ? 'sender' : 'tenant', account.scopeId ?? null]));
  state.financeGrants = [];
  expect(await seed(db, target, passwords)).toEqual(result);
  expect(state.writes).toBe(accountKeys.length);
  expect(calls.filter(sql => sql === 'COMMIT')).toHaveLength(2);
  expect(state.exposed).toBe(false);

  for (const denied of ['saas_billing.write', '*']) {
    state.financeGrants = ['saas_billing.read', denied];
    await expect(seed(db, target, passwords)).rejects.toThrow(/ownership/);
    expect(calls.at(-1)).toBe('ROLLBACK');
  }
  state.financeGrants = ['saas_billing.read'];
  const changed = { ...JSON.parse(passwords), finance_viewer: randomBytes(24).toString('hex') };
  await expect(seed(db, target, JSON.stringify(changed))).rejects.toThrow(/ownership/);
  rows.users[0].access_scope_type = 'platform';
  await expect(seed(db, target, passwords)).rejects.toThrow(/ownership/);
  rows.users[0].access_scope_type = 'tenant';
  auth[0].raw_app_meta_data = {};
  await expect(seed(db, target, passwords)).rejects.toThrow(/ownership/);
  expect(state.writes).toBe(accountKeys.length);
  expect(calls.at(-1)).toBe('ROLLBACK');
});

function inputsFor({ target, passwords }) {
  const encode = v => Buffer.from(JSON.stringify(v)).toString('base64url');
  const key = [encode({ alg: 'HS256' }), encode({ role: 'anon', exp: 4102444800 }), randomBytes(32).toString('base64url')].join('.');
  const hosts = Object.fromEntries(['console', 'console-v2', 'kong', 'landing', 'portal'].map(k => [k, k + '.example.test']));
  const profile = JSON.stringify({ anon_key: key, hosts }, null, 2) + '\n';
  const manifest = { kind: 'dev-runtime', schema_version: 1, repository: 'MasarX/masarx-platform', ref: 'refs/heads/main',
    commit: target.release, public_config_sha256: 'sha256:' + require('node:crypto').createHash('sha256').update(profile).digest('hex') };
  return { passwords, manifest, profile, attemptId: randomUUID(), driverPasswords: [0, 1].map(() => randomBytes(24).toString('hex')) };
}

test.each(['stg', 'prod', 'shared', 'wrong release', 'wrong profile', 'reused password', 'sweep login', 'unknown run', 'unbounded I/O', 'override'])(
  'FieldOps rejects %s before acquiring the database lock', async mode => {
    const state = fixture();
    const inputs = inputsFor(state);
    if (['stg', 'prod'].includes(mode)) state.target.environment = mode;
    if (mode === 'shared') state.target.synthetic = false;
    if (mode === 'wrong release') inputs.manifest.commit = randomBytes(20).toString('hex');
    if (mode === 'wrong profile') inputs.profile = inputs.profile.replace('kong.example', 'other.example');
    if (mode === 'reused password') inputs.driverPasswords[0] = inputs.driverPasswords[1];
    if (mode === 'sweep login') inputs.driverPasswords[0] = JSON.parse(state.passwords).dispatcher;
    if (mode === 'unknown run') inputs.attemptId = '';
    if (mode === 'unbounded I/O') state.db.connectionParameters.query_timeout = 0;
    if (mode === 'override') inputs.gateway = 'https://other.example.test';
    await expect(verify(state.db, state.target, inputs)).rejects.toThrow(/configuration$/);
    expect(state.calls).toHaveLength(0);
  },
);

test.each(['empty', 'wrong slot', 'wrong system', 'busy'])('FieldOps rejects a %s enrollment before writes or sign-in', async mode => {
  const state = fixture();
  const { db, target, calls, receipt } = state;
  const query = db.query;
  const transport = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('unexpected transport'));
  if (mode === 'wrong slot') receipt.slot_id = randomUUID();
  if (mode === 'wrong system') receipt.live = '789';
  db.query = async (sql, params) => {
    if (sql.includes('pg_catalog.pg_try_advisory_lock')) return { rows: [{ locked: mode !== 'busy' }] };
    if (sql.includes('pg_advisory_unlock')) return { rows: [{ released: true }] };
    return query(sql, params);
  };
  try {
    await expect(verify(db, target, inputsFor(state))).rejects.toThrow(mode === 'busy' ? /lock$/ : /fixture$/);
    expect(transport).not.toHaveBeenCalled();
    expect(calls.join(' ')).not.toMatch(/INSERT INTO|DELETE FROM|UPDATE public/);
  } finally {
    transport.mockRestore();
  }
});

function fieldStore(state) {
  const { db, rows, auth, links } = state;
  const query = db.query;
  const run = [], stop = [];
  const digest = randomBytes(32).toString('hex');
  const data = { run, stop, digest, deletes: [], exact: true };
  db.query = async (sql, params = []) => {
    if (sql.includes('pg_catalog.pg_try_advisory_lock')) return { rows: [{ locked: params[0] === lock }] };
    if (sql.includes('pg_advisory_unlock')) return { rows: [{ released: params[0] === lock }] };
    if (sql.includes('to_jsonb(s)')) return { rows: [{ digest: data.digest }] };
    if (sql.includes('pg_stat_xact_user_tables')) return { rows: [{ exact: data.exact }] };
    if (sql.includes('FROM auth.sessions')) return { rows: links.filter(x => params[0].includes(x.user_id)) };
    if (sql.startsWith('INSERT INTO public.route_runs')) {
      const [id, organization_id, driver_user_id, metadata] = params;
      run.push({ id, organization_id, driver_user_id, metadata, status: 'planned', pristine: true });
    }
    if (sql.startsWith('INSERT INTO public.route_stops')) {
      const [id, organization_id, route_run_id, client_id, shipment_id, metadata] = params;
      stop.push({ id, organization_id, route_run_id, client_id, shipment_id, metadata, stop_kind: 'delivery', sequence_order: 1, pristine: true });
    }
    if (sql.startsWith('DELETE FROM')) {
      const table = sql.split(' ')[2];
      data.deletes.push(table);
      const source = { 'public.route_runs': run, 'public.route_stops': stop, 'public.users': rows.users, 'auth.users': auth }[table];
      const ids = [params[0]].flat();
      const removed = source.filter(row => ids.includes(row.id));
      for (const row of removed) {
        source.splice(source.indexOf(row), 1);
        if (table === 'auth.users') links.splice(links.findIndex(x => x.user_id === row.id), 1);
      }
      return { rows: removed };
    }
    if (sql.includes('FROM public.route_runs')) return { rows: run };
    if (sql.includes('FROM public.route_stops')) return { rows: stop };
    return query(sql, params);
  };
  return data;
}

function driverGateway(state, data) {
  const { auth, organizationId } = state;
  const sessions = new Map();
  return jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const endpoint = new URL(url).pathname.split('/').at(-1);
    const [run] = data.run, [stop] = data.stop;
    const { client_id, shipment_id, route_run_id } = stop;
    const meta = { client_id, shipment_id, route_run_id, driver_user_id: run.driver_user_id };
    const body = JSON.parse(init.body);
    if (endpoint === 'token') {
      const user = auth.find(u => u.email === body.email);
      const access_token = randomBytes(20).toString('hex');
      sessions.set(access_token, user.id);
      return Response.json({ access_token, refresh_token: randomUUID(), expires_in: 3600,
        user: { id: user.id, email: user.email, app_metadata: user.raw_app_meta_data } });
    }
    const id = sessions.get(new Headers(init.headers).get('authorization').slice(7));
    const assigned = id === run.driver_user_id;
    if (endpoint === 'ui_me_v1') return Response.json({ user: { id: data.fault === 'swapped' ? run.driver_user_id : id,
      user_type: 'driver' }, org: { id: organizationId },
      capabilities: ['tasks.read'], access_scope: { scope_type: 'tenant', scope_id: null } });
    const code = state.shipmentKey.toUpperCase();
    if (endpoint === 'resolve_fieldops_tasks_v2') {
      if (data.fault === 'oversized') return Response.json('x'.repeat(262145));
      if (data.fault === 'empty') return Response.json([]);
      if (data.fault === 'wrong client') meta.client_id = randomUUID();
      return Response.json(assigned || data.fault === 'leak' ? [{ task_id: 'stop:' + stop.id, code, meta }] : []);
    }
    if (endpoint !== 'resolve_fieldops_stop_detail_v1' || body.p_stop_id !== stop.id) throw new Error('Unexpected RPC');
    if (assigned || data.fault === 'detail leak') return Response.json({ trackingCode: code, meta });
    if (data.fault === 'network') throw new Error(state.passwords);
    if (data.fault === 'drift') data.digest = randomBytes(32).toString('hex');
    if (data.fault === 'policy drift') state.financeGrants = ['saas_billing.write'];
    if (data.fault === 'forbidden') return Response.json({ code: '42501', message: 'permission denied' }, { status: 403 });
    return Response.json({ code: '42501', message: `resolve_fieldops_stop_detail_v1: stop ${stop.id} is not assigned to caller` },
      { status: 403 });
  });
}

// The existing seed test exercises real bcrypt. Keep repeated API failure cases in memory and fast.
async function withDrivers(proof) {
  const state = store();
  const data = fieldStore(state);
  const transport = driverGateway(state, data);
  const { default: bcrypt } = await import('bcryptjs');
  const fakeHash = value => '$2b$10$' + require('node:crypto').createHash('sha256').update(value).digest('hex');
  const hash = jest.spyOn(bcrypt, 'hash').mockImplementation(async v => fakeHash(v));
  const compare = jest.spyOn(bcrypt, 'compare').mockImplementation(async (v, h) => h === fakeHash(v));
  try {
    const initial = await seed(state.db, state.target, state.passwords);
    await proof(state, data, transport, initial);
  } finally {
    for (const spy of [hash, compare, transport]) spy.mockRestore();
  }
}

test.each(['release', 'gateway', 'permissions'])('interrupted FieldOps refuses changed %s before sign-in or removal', mode =>
  withDrivers(async (state, data, transport) => {
    const { db, target, receipt } = state;
    const inputs = inputsFor(state);
    data.fault = 'drift';
    await expect(verify(db, target, inputs)).rejects.toThrow(/cleanup$/);
    data.digest = data.run[0].metadata.shipment;
    data.fault = null;
    transport.mockClear();
    const retry = { ...inputs, manifest: { ...inputs.manifest } };
    if (mode === 'release') {
      receipt.current_commit = randomBytes(20).toString('hex');
      retry.manifest.commit = receipt.current_commit;
    }
    if (mode === 'gateway') {
      retry.profile = inputs.profile.replace('kong.example', 'other.example');
      retry.manifest.public_config_sha256 = 'sha256:' + require('node:crypto').createHash('sha256').update(retry.profile).digest('hex');
    }
    if (mode === 'permissions') state.financeGrants = ['*'];
    await expect(verify(db, { ...target, release: receipt.current_commit }, retry)).rejects.toThrow(/fixture$/);
    expect(transport).not.toHaveBeenCalled();
    expect(data.deletes).toHaveLength(0);
    receipt.current_commit = target.release;
    state.financeGrants = ['saas_billing.read'];
    await expect(verify(db, target, { ...inputs, profile: JSON.stringify(JSON.parse(inputs.profile)) }))
      .resolves.toMatchObject({ cleaned: true });
  }));

test('FieldOps rejects disallowed finance grants before provisioning', () =>
  withDrivers(async (state, data, transport) => {
    state.financeGrants = ['saas_billing.read', 'saas_billing.write'];
    await expect(verify(state.db, state.target, inputsFor(state))).rejects.toThrow(/fixture$/);
    expect(state.writes).toBe(accountKeys.length);
    expect(transport).not.toHaveBeenCalled();
    expect(data.deletes).toHaveLength(0);
  }));

test('FieldOps commits exact cleanup but refuses success on policy drift during HTTP', () =>
  withDrivers(async (state, data, transport) => {
    const before = JSON.stringify(state.rows);
    data.fault = 'policy drift';
    await expect(verify(state.db, state.target, inputsFor(state))).rejects.toThrow(/cleanup$/);
    expect(transport).toHaveBeenCalledTimes(8);
    expect(data.deletes).toEqual(['public.route_stops', 'public.route_runs', 'public.users', 'auth.users']);
    expect(state.calls.filter(sql => sql === 'COMMIT')).toHaveLength(3);
    expect(JSON.stringify(state.rows) === before).toBe(true);
  }));

test('FieldOps checks both sessions, rejects false denials and resumes only its own interrupted attempt', () =>
  withDrivers(async (state, data, transport, initial) => {
    const { db, target, passwords, calls } = state;
    const before = JSON.stringify(state.rows);
    data.run.push({ id: randomUUID(), driver_user_id: randomUUID() });
    await expect(verify(db, target, inputsFor(state))).rejects.toThrow(/fixture$/);
    expect(data.run).toHaveLength(1);
    expect(state.writes).toBe(accountKeys.length);
    expect(transport).not.toHaveBeenCalled();
    data.run.pop();
    for (const [fault, stage] of [['empty', 'assigned'], ['wrong client', 'assigned'], ['oversized', 'assigned'],
      ['swapped', 'unrelated'], ['leak', 'unrelated'], ['detail leak', 'unrelated'], ['forbidden', 'unrelated'], ['network', 'unrelated'], [null, null]]) {
      const inputs = inputsFor(state);
      data.fault = fault;
      transport.mockClear();
      const result = verify(db, target, inputs);
      if (fault) await expect(result).rejects.toThrow(new RegExp('^Synthetic DEV FieldOps proof refused at ' + stage + '$'));
      else {
        await expect(result).resolves.toEqual({ assigned: true, unrelatedDenied: true, cleaned: true });
        expect(transport).toHaveBeenCalledTimes(8);
        for (const [url, options] of transport.mock.calls) {
          expect(new URL(url).origin).toBe('https://kong.example.test');
          expect(options.redirect).toBe('error');
          expect(options.signal).toBeDefined();
        }
      }
      expect(data.deletes.splice(0)).toEqual(['public.route_stops', 'public.route_runs', 'public.users', 'auth.users']);
      expect(JSON.stringify(state.rows) === before).toBe(true);
    }
    const resume = inputsFor(state);
    data.fault = 'drift';
    await expect(verify(db, target, resume)).rejects.toThrow(/cleanup$/);
    expect(calls.at(-1)).toBe('ROLLBACK');
    expect(data.deletes).toHaveLength(0);
    const writes = state.writes;
    data.fault = null;
    transport.mockClear();
    await expect(verify(db, target, inputsFor(state))).rejects.toThrow(/fixture$/);
    await expect(verify(db, target, resume)).rejects.toThrow(/fixture$/);
    expect(transport).not.toHaveBeenCalled();
    expect(data.deletes).toHaveLength(0);
    data.digest = data.run[0].metadata.shipment;
    data.stop[0].pristine = false;
    await expect(verify(db, target, resume)).rejects.toThrow(/fixture$/);
    expect(data.deletes).toHaveLength(0);
    data.stop[0].pristine = true;
    await expect(verify(db, target, resume)).resolves.toMatchObject({ cleaned: true });
    expect(state.writes).toBe(writes);
    expect(await seed(db, target, passwords)).toEqual(initial);
    data.exact = false;
    await expect(verify(db, target, inputsFor(state))).rejects.toThrow(/cleanup$/);
    expect(calls.at(-1)).toBe('ROLLBACK');
  }));
