const { randomBytes, randomUUID } = require('node:crypto');
const { accountKeys, journeyAccounts, sweepFixtureKeys } = require('../../../scripts/deploy/dev-journey-accounts.cjs');

class MockClient {
  getTransactionStatus() { return 'I'; }
}
jest.mock('pg', () => ({ Client: MockClient }));

let seed, seal, lock;
beforeAll(async () => {
  ({ seedDevSlotJourneys: seed } = await import('../../../scripts/deploy/dev-slot-journeys.mjs'));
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

test('all journey accounts share one scoped transaction and repeat without changing Auth or leaking passwords', async () => {
  const { db, target, passwords, calls } = fixture();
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
  const result = await seed(db, target, passwords);
  expect(result).toEqual({ organizationId, clientId, senderId: accounts.sender_user.scopeId,
    reference: shipmentKey.toUpperCase(), phoneLast3: rows.recipients[0].phone_number.slice(-3) });
  expect(rows.shipments.map(s => s.sender_id)).toEqual([accounts.sender_user.scopeId, accounts.sender_user_other.scopeId]);
  expect(rows.users.map(u => [u.access_scope_type, u.access_scope_id])).toEqual(Object.values(accounts)
    .map(account => [account.scopeId ? 'sender' : 'tenant', account.scopeId ?? null]));
  financeGrants = [];
  expect(await seed(db, target, passwords)).toEqual(result);
  expect(writes).toBe(accountKeys.length);
  expect(calls.filter(sql => sql === 'COMMIT')).toHaveLength(2);
  expect(exposed).toBe(false);

  for (const denied of ['saas_billing.write', '*']) {
    financeGrants = ['saas_billing.read', denied];
    await expect(seed(db, target, passwords)).rejects.toThrow(/ownership/);
    expect(calls.at(-1)).toBe('ROLLBACK');
  }
  financeGrants = ['saas_billing.read'];
  const changed = { ...JSON.parse(passwords), finance_viewer: randomBytes(24).toString('hex') };
  await expect(seed(db, target, JSON.stringify(changed))).rejects.toThrow(/ownership/);
  rows.users[0].access_scope_type = 'platform';
  await expect(seed(db, target, passwords)).rejects.toThrow(/ownership/);
  rows.users[0].access_scope_type = 'tenant';
  auth[0].raw_app_meta_data = {};
  await expect(seed(db, target, passwords)).rejects.toThrow(/ownership/);
  expect(writes).toBe(accountKeys.length);
  expect(calls.at(-1)).toBe('ROLLBACK');
});
