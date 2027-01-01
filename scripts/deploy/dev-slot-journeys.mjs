import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import { createClient } from '@supabase/supabase-js';
import { COMMIT, LOCK, REPOSITORY, readProfile, seal, sha256 } from '../../config/ops/images/dev-runtime/profile.mjs';
import { accountKeys, formatUuid, isSweepPassword, journeyAccounts, sweepFixtureKeys } from './dev-journey-accounts.cjs';
import { transaction } from './dev-synthetic-fixture.cjs';
import {
  checkRolePolicy, ensureJourneyRole, ensureMembership, journeyFixture, journeyIdentities,
  portalFixtures, recipientName, seedJourneyFixtures, uuid, validateSweepRoles,
} from './dev-sweep-users.mjs';

function requireMatch(condition) {
  if (!condition) throw new Error('Synthetic fixture mismatch');
}

async function verifyRelease(query, { slotId, systemIdentifier, release }) {
  const [lock] = await query('SELECT pg_try_advisory_xact_lock($1) AS locked', [LOCK]);
  requireMatch(lock?.locked === true);
  const rows = await query(`
    SELECT i.slot_id, i.system_identifier, pg.system_identifier::text AS live,
      s.current_commit, s.in_progress, r.inventory, r.migration_count
    FROM masarx_dev_slot.identity i CROSS JOIN masarx_dev_slot.state s
      JOIN masarx_dev_slot.releases r ON r.commit_sha = s.current_commit
      CROSS JOIN pg_catalog.pg_control_system() pg
    WHERE current_database() = 'postgres' AND current_user = 'supabase_admin'
      AND session_user = current_user AND current_setting('server_version_num') LIKE '17____'
      AND NOT EXISTS (SELECT FROM masarx_dev_slot.cron_pause)
      AND pg_catalog.to_regclass('auth.sessions') IS NOT NULL
    FOR SHARE OF i, s, r`);
  const [row] = rows;
  requireMatch(rows.length === 1 && row.slot_id === slotId && row.system_identifier === systemIdentifier
    && row.live === systemIdentifier && row.current_commit === release && row.in_progress === null);
  const ledger = await query('SELECT version, file, digest FROM masarx_dev_slot.migration_ledger ORDER BY ordinal');
  const history = await query('SELECT version FROM supabase_migrations.schema_migrations ORDER BY version COLLATE "C"');
  requireMatch(ledger.length > 0 && ledger.length === row.migration_count && row.inventory === seal(ledger)
    && history.length === ledger.length && history.every(({ version }, i) => version === ledger[i].version));
}

function expectedRows(slotId, accounts) {
  const { organizationId, clientId, senderKey } = sweepFixtureKeys(slotId);
  const { namespace, name, suffix, recipient, tracking } = journeyFixture(slotId);
  const tenant = { slug: `${namespace}-${suffix}`, name: `${name} ${suffix}` };
  const senderId = formatUuid(senderKey);
  const owner = { organization_id: organizationId, client_id: clientId };
  const senders = portalFixtures(accounts);
  const identities = journeyIdentities(slotId, { organizationId, senderId }, accountKeys, accounts).map(identity => ({
    ...identity,
    id: formatUuid(createHash('sha256').update(`dev-design-sweep-user:${slotId}:${identity.accountKey}`).digest('hex').slice(0, 32)),
    metadata: { provider: 'email', providers: ['email'], [identity.marker]: identity.accountKey },
  }));
  return {
    organizationId, clientId, identities, receipt: { organizationId, clientId, senderId, ...tracking },
    organizations: [{ id: organizationId, ...tenant, billing_status: 'active' }],
    clients: [{ id: clientId, organization_id: organizationId, ...tenant, status: 'active' }],
    senders: senders.map(s => ({ id: s.id, client_id: clientId, name: s.id === senderId ? tenant.name : s.name, status: 'active' })),
    recipients: [{ id: formatUuid(recipient.key), ...owner, name: recipientName, phone_number: recipient.phone }],
    shipments: senders.filter(s => s.shipment_id).map(s => ({
      id: formatUuid(s.shipment_id.toLowerCase()), ...owner, tracking_number: s.tracking_number, sender_id: s.id,
      recipient_id: s.id === senderId ? formatUuid(recipient.key) : null, service_type: 'delivery', status: 'pending',
    })),
    users: identities.map(membership),
  };
}

// Compare every matching row before the first insert and again before commit. A matching slug,
// email or tracking number alone never authorizes adoption. Missing fixture rows can be recreated.
async function inspect(query, expected, complete) {
  const { organizationId, clientId, identities, organizations, clients, senders, shipments, recipients, users } = expected;
  const ids = rows => rows.map(row => row.id);
  let needsSeed = false;
  async function match(rows, sql, parameters) {
    const actual = await query(`${sql} LIMIT ${rows.length + 1} FOR UPDATE`, parameters);
    const remaining = new Map(rows.map(row => [row.id, row]));
    for (const row of actual) {
      requireMatch(isDeepStrictEqual(row, remaining.get(row.id)));
      remaining.delete(row.id);
    }
    requireMatch(!complete || remaining.size === 0);
    needsSeed ||= remaining.size > 0;
    return remaining;
  }
  await match(organizations, `SELECT id, slug, name, billing_status FROM public.organizations
    WHERE id = $1 OR slug = $2`, [organizationId, organizations[0].slug]);
  const [access] = await query('SELECT public.organization_access_open_v1($1::uuid) AS allowed', [organizationId]);
  requireMatch(access?.allowed === true);
  await match(clients, `SELECT id, organization_id, slug, name, status FROM public.clients
    WHERE id = $1 OR organization_id = $2`, [clientId, organizationId]);
  await match(senders, `SELECT id, client_id, name, status FROM public.senders
    WHERE id = ANY($1::uuid[]) OR client_id = $2`, [ids(senders), clientId]);
  await match(recipients, `SELECT id, organization_id, client_id, name, phone_number FROM public.recipients
    WHERE id = $1 OR organization_id = $2 OR client_id = $3`, [recipients[0].id, organizationId, clientId]);
  await match(shipments, `SELECT id, organization_id, client_id, sender_id, recipient_id, tracking_number, service_type, status
    FROM public.shipments WHERE id = ANY($1::uuid[]) OR upper(tracking_number) = ANY($2::text[])
      OR organization_id = $3 OR client_id = $4 OR sender_id = ANY($5::uuid[]) OR recipient_id = $6`,
  [ids(shipments), shipments.map(s => s.tracking_number), organizationId, clientId, ids(senders), recipients[0].id]);
  const keys = [ids(users), users.map(u => u.email)];
  const missing = await match(users, `SELECT id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id
    FROM public.users WHERE id = ANY($1::uuid[]) OR lower(email) = ANY($2::text[]) OR organization_id = $3`,
  [...keys, organizationId]);
  requireMatch(!(await query(`SELECT 1 FROM public.rbac_user_role_assignments
    WHERE user_id = ANY($1::uuid[]) AND revoked_at IS NULL LIMIT 1`, [keys[0]])).length);

  const existing = identities.filter(u => !missing.has(u.id));
  const auth = await query(`SELECT id, email, raw_app_meta_data, encrypted_password,
      role = 'authenticated' AND aud = role AND is_super_admin IS NOT TRUE AND NOT is_anonymous
      AND NOT is_sso_user AND deleted_at IS NULL AND banned_until IS NULL AND email_confirmed_at IS NOT NULL
      AND phone IS NULL AND coalesce(email_change, '') = '' AS valid
    FROM auth.users WHERE id = ANY($1::uuid[]) OR lower(email) = ANY($2::text[])
      OR lower(email_change) = ANY($2::text[]) LIMIT ${users.length + 1} FOR UPDATE`, keys);
  requireMatch(auth.length === existing.length);
  for (const user of existing) {
    const found = auth.find(row => row.id === user.id);
    requireMatch(found?.valid === true && found.email === user.email && isDeepStrictEqual(found.raw_app_meta_data, user.metadata)
      && /^\$2[ab]\$10\$/.test(found.encrypted_password));
    if (complete) requireMatch(found.encrypted_password === user.hash);
    else {
      requireMatch(await bcrypt.compare(user.password, found.encrypted_password));
      user.hash = found.encrypted_password;
    }
  }
  const links = await query(`SELECT user_id, provider, provider_id, identity_data->>'sub' AS sub, identity_data->>'email' AS email
    FROM auth.identities WHERE user_id = ANY($1::uuid[]) OR lower(identity_data->>'email') = ANY($2::text[])
      OR (provider = 'email' AND provider_id = ANY($3::text[])) LIMIT ${users.length + 1} FOR UPDATE`, [...keys, keys[0]]);
  requireMatch(links.length === existing.length && existing.every(u => links.some(link =>
    link.user_id === u.id && link.provider === 'email' && link.provider_id === u.id && link.sub === u.id && link.email === u.email)));
  return { missing, needsSeed };
}

// GoTrue email users and provider links live in the same transaction as the tenant. No second
// transport or Auth admin token. Existing passwords, sessions and identities are never rewritten.
async function createLogin(query, { id, email, metadata, password }) {
  const hash = await bcrypt.hash(password, 10);
  await query(`INSERT INTO auth.users (instance_id, id, aud, role, email, email_confirmed_at, encrypted_password,
    raw_app_meta_data, raw_user_meta_data, created_at, updated_at, confirmation_token, recovery_token,
    email_change, email_change_token_new, email_change_token_current, phone_change, phone_change_token, reauthentication_token)
    VALUES (repeat('0', 32)::uuid, $1, 'authenticated', 'authenticated', $2, now(), $3,
      $4::jsonb, '{}'::jsonb, now(), now(), '', '', '', '', '', '', '', '')`, [id, email, hash, metadata]);
  await query(`INSERT INTO auth.identities (provider_id, user_id, provider, identity_data, created_at, updated_at)
    VALUES ($1::text, $1::text::uuid, 'email',
      jsonb_build_object('sub', $1::text, 'email', $2::text, 'email_verified', true), now(), now())`, [id, email]);
  return hash;
}

function membership(u) {
  return {
    id: u.id, organization_id: u.organizationId, email: u.email, full_name: u.fullName, user_type: u.key,
    status: 'active', access_scope_type: u.scope, access_scope_id: u.scopeId,
  };
}

function configuration(db, target, passwords) {
  const { slotId, systemIdentifier, release } = target;
  requireMatch(Object.keys(target).sort().join(',') === 'environment,release,slotId,synthetic,systemIdentifier'
    && target.environment === 'dev' && target.synthetic === true && typeof slotId === 'string' && uuid.test(slotId)
    && /[1-8]/.test(slotId[14]) && /[89ab]/.test(slotId[19])
    && typeof systemIdentifier === 'string' && /^[1-9]\d{0,19}$/.test(systemIdentifier)
    && typeof release === 'string' && COMMIT.test(release) && typeof passwords === 'string'
    && db instanceof pg.Client && db.getTransactionStatus() === 'I');
  validateSweepRoles();
  const accounts = journeyAccounts(slotId, passwords);
  const expected = expectedRows(slotId, accounts);
  return { slotId, systemIdentifier, release, accounts, expected };
}

async function slotQuery(db) {
  const query = async (sql, params) => (await db.query(sql, params)).rows;
  await query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
  await query('SET LOCAL search_path = pg_catalog, public, extensions');
  await query('SET LOCAL log_parameter_max_length = 0');
  await query('SET LOCAL log_parameter_max_length_on_error = 0');
  return query;
}

async function checkExistingPolicies(query, identities, missing) {
  for (const identity of identities) {
    if (!missing?.has(identity.id)) await checkRolePolicy(query, identity);
  }
}

export async function seedDevSlotJourneys(db, target, passwords) {
  let stage = 'configuration';
  try {
    const { slotId, systemIdentifier, release, accounts, expected } = configuration(db, target, passwords);
    stage = 'transaction';
    return await transaction(db, async () => {
      const query = await slotQuery(db);
      stage = 'enrollment';
      await verifyRelease(query, { slotId, systemIdentifier, release });
      stage = 'ownership';
      const { missing, needsSeed } = await inspect(query, expected, false);
      // Refuse an overprivileged or stale existing account before provisioning any missing rows.
      await checkExistingPolicies(query, expected.identities, missing);
      if (!needsSeed) {
        stage = 'commit';
        return expected.receipt;
      }
      stage = 'fixtures';
      await seedJourneyFixtures(slotId, query, accounts, expected.clientId);
      for (const identity of expected.identities) {
        stage = 'policy';
        if (missing.has(identity.id)) await ensureJourneyRole(query, identity);
        await checkRolePolicy(query, identity);
        if (!missing.has(identity.id)) continue;
        stage = 'login';
        identity.hash = await createLogin(query, identity);
        stage = 'membership';
        await ensureMembership(query, identity);
      }
      stage = 'readback';
      await inspect(query, expected, true);
      stage = 'commit';
      return expected.receipt;
    });
  } catch {
    // Driver errors can include the failed row, password hash, parameters or connection details.
    throw new Error(`Synthetic DEV journey seed refused at ${stage}`);
  }
}

// Bind the committed route to the attempt and verified destination without storing credentials.
function fieldOpsFixture(slot, { attemptId, driverPasswords, profile, manifest }) {
  const { slotId, release, expected } = slot;
  const { organizationId, clientId } = expected;
  requireMatch(typeof profile === 'string');
  const gateway = readProfile(profile);
  const profileDigest = sha256(gateway.bytes);
  requireMatch(manifest.kind === 'dev-runtime' && manifest.schema_version === 1
    && manifest.repository === REPOSITORY && manifest.ref === 'refs/heads/main'
    && manifest.commit === release && manifest.public_config_sha256 === profileDigest
    && typeof attemptId === 'string' && uuid.test(attemptId) && attemptId[14] === '4' && /[89ab]/.test(attemptId[19])
    && Array.isArray(driverPasswords) && driverPasswords.length === 2 && isSweepPassword(driverPasswords[0])
    && isSweepPassword(driverPasswords[1])
    && new Set([...driverPasswords, ...expected.identities.map(u => u.password)]).size === expected.identities.length + 2);
  const idFor = name => formatUuid(createHash('sha256')
    .update(`dev-fieldops:${slotId}:${attemptId}:${name}`).digest('hex').slice(0, 32));
  const drivers = driverPasswords.map((password, index) => {
    const id = idFor('driver-' + index);
    return {
      id, organizationId, key: 'driver', scope: 'tenant', scopeId: null, password,
      email: `driver-${id}@example.invalid`, fullName: 'Synthetic driver ' + index,
      metadata: { provider: 'email', providers: ['email'], dev_fieldops: attemptId },
    };
  });
  const active = { ...expected, users: [...expected.users, ...drivers.map(membership)],
    identities: [...expected.identities, ...drivers] };
  const shipment = expected.shipments.find(row => row.sender_id === expected.receipt.senderId);
  return { gateway, drivers, active, organizationId, clientId, shipmentId: shipment.id,
    marker: { dev_fieldops: attemptId, release, public_config_sha256: profileDigest },
    tracking: shipment.tracking_number, runId: attemptId, stopId: idFor('stop') };
}

// Compare the complete shipment row before and after assignment and cleanup, including
// trigger-maintained columns. Persist its fingerprint on the run for crash recovery.
async function verifyRoute(query, fixture, present) {
  const { organizationId, clientId, shipmentId, runId, stopId, drivers } = fixture;
  const [shipment] = await query(`SELECT encode(sha256(convert_to(to_jsonb(s)::text, 'UTF8')), 'hex') AS digest
    FROM public.shipments s WHERE organization_id = $1 AND client_id = $2 AND id = $3 FOR UPDATE`,
  [organizationId, clientId, shipmentId]);
  requireMatch(/^[a-f0-9]{64}$/.test(shipment?.digest));
  fixture.marker.shipment ??= shipment.digest;
  requireMatch(fixture.marker.shipment === shipment.digest);
  const runs = await query(`SELECT id, organization_id, driver_user_id, status, metadata,
      created_at = updated_at AND ROW(branch_id, vehicle_id, route_plan_id, idempotency_key, idempotency_hash,
        planned_date, planned_start_at, planned_end_at, started_at, ended_at) IS NULL AS pristine
    FROM public.route_runs WHERE organization_id = $1 OR id = $2 OR driver_user_id = ANY($3::uuid[])
    LIMIT 2 FOR UPDATE`, [organizationId, runId, drivers.map(d => d.id)]);
  const stops = await query(`SELECT id, organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order, metadata,
      created_at = updated_at AND ROW(planned_window_start_at, planned_window_end_at) IS NULL AS pristine
    FROM public.route_stops WHERE organization_id = $1 OR id = $2 OR route_run_id = $3 OR client_id = $4
    LIMIT 2 FOR UPDATE`, [organizationId, stopId, runId, clientId]);
  requireMatch(isDeepStrictEqual(runs, present ? [{ id: runId, organization_id: organizationId,
    driver_user_id: drivers[0].id, status: 'planned', metadata: fixture.marker, pristine: true }] : []));
  requireMatch(isDeepStrictEqual(stops, present ? [{ id: stopId, organization_id: organizationId,
    route_run_id: runId, client_id: clientId, shipment_id: shipmentId, stop_kind: 'delivery',
    sequence_order: 1, metadata: fixture.marker, pristine: true }] : []));
}

async function prepareFieldOps(query, expected, fixture) {
  const { active, drivers, organizationId, clientId, shipmentId, runId, stopId } = fixture;
  const { missing, needsSeed } = await inspect(query, active, false);
  await checkExistingPolicies(query, expected.identities);
  if (needsSeed) {
    requireMatch(missing.size === 2 && drivers.every(d => missing.has(d.id)));
    await inspect(query, expected, true);
    await verifyRoute(query, fixture, false);
    for (const driver of drivers) {
      driver.hash = await createLogin(query, driver);
      await ensureMembership(query, driver);
    }
    await query(`INSERT INTO public.route_runs (id, organization_id, driver_user_id, status, metadata)
      VALUES ($1,$2,$3,'planned',$4)`, [runId, organizationId, drivers[0].id, fixture.marker]);
    await query(`INSERT INTO public.route_stops
      (id, organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order, metadata)
      VALUES ($1,$2,$3,$4,$5,'delivery',1,$6)`, [stopId, organizationId, runId, clientId, shipmentId, fixture.marker]);
  }
  await inspect(query, active, true);
  await checkExistingPolicies(query, drivers);
  await verifyRoute(query, fixture, true);
}

async function removeFieldOps(query, expected, fixture) {
  const { active, drivers, organizationId, clientId, shipmentId, runId, stopId, marker } = fixture;
  const ids = drivers.map(d => d.id);
  await inspect(query, active, true);
  await verifyRoute(query, fixture, true);
  const remove = async (sql, args, count) => requireMatch((await query(sql + ' RETURNING id', args)).length === count);
  await remove(`DELETE FROM public.route_stops WHERE id = $1 AND organization_id = $2 AND route_run_id = $3
    AND client_id = $4 AND shipment_id = $5 AND metadata = $6`, [stopId, organizationId, runId, clientId, shipmentId, marker], 1);
  await remove(`DELETE FROM public.route_runs WHERE id = $1 AND organization_id = $2 AND driver_user_id = $3
    AND metadata = $4`, [runId, organizationId, drivers[0].id, marker], 1);
  await remove(`DELETE FROM public.users WHERE id = ANY($1::uuid[]) AND organization_id = $2
    AND user_type = 'driver' AND access_scope_type = 'tenant' AND access_scope_id IS NULL`, [ids, organizationId], 2);
  await remove(`DELETE FROM auth.users WHERE id = ANY($1::uuid[]) AND raw_app_meta_data = $2`, [ids, drivers[0].metadata], 2);
  requireMatch(!(await query(`SELECT 1 FROM auth.identities WHERE user_id = ANY($1::uuid[])
    UNION ALL SELECT 1 FROM auth.sessions WHERE user_id = ANY($1::uuid[]) LIMIT 1`, [ids])).length);
  // A new FK cascade or SET NULL must not silently change another application row.
  const [effects] = await query(`SELECT current_setting('track_counts') = 'on'
    AND sum(n_tup_del) = 4 AND sum(n_tup_upd) = 0 AS exact
    FROM pg_catalog.pg_stat_xact_user_tables WHERE schemaname = 'public'`);
  requireMatch(effects?.exact === true);
  await verifyRoute(query, fixture, false);
  await inspect(query, expected, true);
}

async function gatewayFetch(input, init) {
  try {
    const response = await fetch(input, { ...init, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000) });
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      requireMatch(size <= 256 * 1024);
      chunks.push(chunk);
    }
    return new Response(Buffer.concat(chunks), { status: response.status, headers: { 'content-type': 'application/json' } });
  } catch {
    // Never hand the Auth SDK a network error containing a private origin or response.
    return Response.json({ message: 'Gateway unavailable' }, { status: 502 });
  }
}

async function proveDriver(fixture, driver) {
  const { gateway, organizationId, clientId, shipmentId, runId, stopId, tracking } = fixture;
  const assigned = driver === fixture.drivers[0];
  const client = createClient(gateway.origins.kong, gateway.key, {
    auth: { persistSession: false, detectSessionInUrl: false, autoRefreshToken: false },
    global: { fetch: gatewayFetch },
  });
  const login = await client.auth.signInWithPassword({ email: driver.email, password: driver.password });
  requireMatch(!login.error && login.data.session?.access_token && login.data.user?.id === driver.id
    && login.data.user.email === driver.email && login.data.user.app_metadata?.dev_fieldops === runId);
  const api = client.schema('api');
  const { data: me, error } = await api.rpc('ui_me_v1');
  requireMatch(!error && me?.user?.id === driver.id && me.user.user_type === 'driver' && me.org?.id === organizationId
    && me.access_scope?.scope_type === 'tenant' && me.access_scope.scope_id === null && me.support_session == null
    && Array.isArray(me.capabilities) && me.capabilities.includes('tasks.read') && !me.capabilities.includes('*'));
  const role = { p_active_role: 'driver', p_context: {} };
  const tasks = await api.rpc('resolve_fieldops_tasks_v2', role);
  requireMatch(!tasks.error && tasks.status === 200 && Array.isArray(tasks.data) && tasks.data.length === (assigned ? 1 : 0));
  const matches = meta => meta?.route_run_id === runId && meta.shipment_id === shipmentId && meta.client_id === clientId;
  if (assigned) {
    const [task] = tasks.data;
    requireMatch(task.task_id === 'stop:' + stopId && task.code === tracking && matches(task.meta));
  }
  const detail = await api.rpc('resolve_fieldops_stop_detail_v1', { ...role, p_stop_id: stopId });
  if (assigned) {
    requireMatch(!detail.error && detail.status === 200 && detail.data?.trackingCode === tracking
      && matches(detail.data.meta) && detail.data.meta.driver_user_id === driver.id);
  } else {
    requireMatch(detail.status === 403 && detail.data === null && detail.error?.code === '42501'
      && detail.error.message === `resolve_fieldops_stop_detail_v1: stop ${stopId} is not assigned to caller`);
  }
}

export async function verifyDevSlotFieldOps(db, target, inputs) {
  let stage = 'configuration';
  try {
    const slot = configuration(db, target, inputs.passwords);
    const timeout = db.connectionParameters.query_timeout;
    requireMatch(Number.isSafeInteger(timeout) && timeout > 0
      && Object.keys(inputs).sort().join(',') === 'attemptId,driverPasswords,manifest,passwords,profile');
    const fixture = fieldOpsFixture(slot, inputs);
    const apply = work => transaction(db, async () => {
      const query = await slotQuery(db);
      await query("SET LOCAL TIME ZONE 'UTC'");
      await verifyRelease(query, slot);
      await work(query, slot.expected, fixture);
    });
    // Keep the migration/seed fence across both commits and the separate HTTP connections.
    stage = 'lock';
    const lock = await db.query('SELECT pg_catalog.pg_try_advisory_lock($1) AS locked', [LOCK]);
    requireMatch(lock.rows[0]?.locked === true);
    try {
      stage = 'fixture';
      await apply(prepareFieldOps);
      try {
        stage = 'assigned';
        await proveDriver(fixture, fixture.drivers[0]);
        stage = 'unrelated';
        await proveDriver(fixture, fixture.drivers[1]);
      } finally {
        const previous = stage;
        stage = 'cleanup';
        await apply(removeFieldOps);
        // Commit exact removal first so a policy refusal cannot restore the temporary logins.
        await apply((query, expected) => checkExistingPolicies(query, expected.identities));
        stage = previous;
      }
    } finally {
      const previous = stage;
      stage = 'unlock';
      const unlock = await db.query('SELECT pg_catalog.pg_advisory_unlock($1) AS released', [LOCK]);
      requireMatch(unlock.rows[0]?.released === true);
      stage = previous;
    }
    return { assigned: true, unrelatedDenied: true, cleaned: true };
  } catch {
    throw new Error(`Synthetic DEV FieldOps proof refused at ${stage}`);
  }
}
