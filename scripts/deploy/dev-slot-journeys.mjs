import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import bcrypt from 'bcryptjs';
import pg from 'pg';
import { COMMIT, LOCK, REPOSITORY, readProfile, seal, sha256 } from '../../config/ops/images/dev-runtime/profile.mjs';
import { accountKeys, formatUuid, journeyAccounts, sweepFixtureKeys } from './dev-journey-accounts.cjs';
import { transaction } from './dev-synthetic-fixture.cjs';
import {
  checkRolePolicy, ensureJourneyRole, ensureMembership, journeyFixture, journeyIdentities,
  portalFixtures, recipientName, seedJourneyFixtures, uuid, validateSweepRoles,
} from './dev-sweep-users.mjs';

export function requireMatch(condition) {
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
    users: identities.map(u => ({
      id: u.id, organization_id: organizationId, email: u.email, full_name: u.fullName, user_type: u.key,
      status: 'active', access_scope_type: u.scope, access_scope_id: u.scopeId,
    })),
  };
}

// Compare every matching row before the first insert and again before commit. A matching slug,
// email or tracking number alone never authorizes adoption. Missing fixture rows can be recreated.
export async function inspect(query, expected, complete) {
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

export async function checkExistingPolicies(query, identities, missing) {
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

// The manifest comes from the operator's verified publication, never from the gateway.
export function proofSlot(db, target, { profile, manifest, passwords, attemptId }) {
  const slot = configuration(db, target, passwords);
  const timeout = db.connectionParameters.query_timeout;
  requireMatch(Number.isSafeInteger(timeout) && timeout > 0 && typeof profile === 'string'
    && typeof attemptId === 'string' && uuid.test(attemptId) && attemptId[14] === '4' && /[89ab]/.test(attemptId[19]));
  const gateway = readProfile(profile);
  requireMatch(manifest.kind === 'dev-runtime' && manifest.schema_version === 1
    && manifest.repository === REPOSITORY && manifest.ref === 'refs/heads/main'
    && manifest.commit === slot.release && manifest.public_config_sha256 === sha256(gateway.bytes));
  return { ...slot, gateway, attemptId };
}

// Keep the migration fence across independent commits and HTTP requests. Recheck
// enrollment inside each transaction, including recovery after a lost reply.
export async function withSlotLock(db, slot, work) {
  const lock = await db.query('SELECT pg_catalog.pg_try_advisory_lock($1) AS locked', [LOCK]);
  requireMatch(lock.rows[0]?.locked === true);
  try {
    return await work(action => transaction(db, async () => {
      const query = await slotQuery(db);
      await query("SET LOCAL TIME ZONE 'UTC'");
      await verifyRelease(query, slot);
      return action(query);
    }));
  } finally {
    const unlock = await db.query('SELECT pg_catalog.pg_advisory_unlock($1) AS released', [LOCK]);
    requireMatch(unlock.rows[0]?.released === true);
  }
}
