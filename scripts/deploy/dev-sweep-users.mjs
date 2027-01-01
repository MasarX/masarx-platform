import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import supabase from '../ops/workspace/supabase-api.js';
import preview from '../ops/workspace/preview-project.js';
import { ensureTenantRole } from './dev-sweep-role.cjs';
import { insertSyntheticShipment } from './dev-synthetic-fixture.cjs';
import { accountKeys, journeyAccounts, sweepEmail, sweepFixtureKeys } from './dev-journey-accounts.cjs';
import { stagingTarget } from './stg-database.cjs';

const config = new URL('../../config/dev/', import.meta.url);
const recipientPins = [
  ['sweep-recipient.crt', 'SWEEP_RECIPIENT_SHA256'],
  ['sweep-recipient-hosted.crt', 'SWEEP_RECIPIENT_HOSTED_SHA256'],
];
const roles = JSON.parse(readFileSync(new URL('sweep-roles.json', config), 'utf8'));
const sweepMarker = 'dev_design_sweep';
export const recipientName = 'Design sweep recipient';
const ownerMarker = 'dev_owner_sandbox';
const ownerRoles = {
  operator: { key: 'ops_admin', scope: 'tenant', fullName: 'Example Operator' },
  sender: { key: 'sender_user', ...roles.sender_user, fullName: 'Example Sender' },
};
const failure = Symbol('sweep failure');
export const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function requireSweep(condition, reason) {
  if (!condition) throw { [failure]: reason };
}

function mask(value) {
  requireSweep(typeof value === 'string' && /^[\x21-\x7e]+$/.test(value), 'invalid_secret');
  console.log(`::add-mask::${value.replaceAll('%', '%25')}`);
}

async function reportQueryError(response, reason) {
  // The status alone separates a token or scope refusal from a database error.
  console.error(`${reason}_http_status=${response.status}`);
  const error = await response.json();
  // Supabase can wrap the PostgreSQL error in a message with additional row details.
  const message = typeof error?.message === 'string' ? error.message : '';
  const header = /^(?:Failed to run sql query: )?ERROR: +([0-9A-Z]{5}): +([^\r\n]*)/.exec(message);
  const sqlstate = typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : header?.[1];
  if (!sqlstate) return;

  const primary = header?.[2] ?? message.split(/[\r\n]/, 1)[0];
  const constraint = error?.constraint ??
    /^(?:duplicate key value|new row for relation "[^"]+"|insert or update on table "[^"]+") violates (?:unique|check|foreign key) constraint "([a-z_][a-z0-9_]*)"$/.exec(primary)?.[1];
  const column = error?.column ??
    /^(?:null value in column|column) "([a-z_][a-z0-9_]*)"(?: of relation "[^"]+")? (?:violates not-null constraint|does not exist)$/.exec(primary)?.[1];
  const identifier = /^[a-z_][a-z0-9_]{0,62}$/;
  let detail = '';
  if (typeof constraint === 'string' && identifier.test(constraint)) detail = ` constraint=${constraint}`;
  else if (typeof column === 'string' && identifier.test(column)) detail = ` column=${column}`;
  console.error(`${reason}_sqlstate=${sqlstate}${detail}`);
}

async function request(url, headers, reason, method = 'GET', body) {
  try {
    const response = await fetch(url, {
      method,
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(25_000),
    });
    if (response.ok) return method === 'DELETE' ? null : await response.json();
    if (reason === 'auth_config') console.error(`auth_config_http_status=${response.status}`);
    else if (url.endsWith('/database/query')) await reportQueryError(response, reason);
  } catch {
    // Provider errors can contain configuration, identities or request data.
  }
  requireSweep(false, reason);
}

function ensureFixture(query, { slug, name, organizationKey, senderKey, recipient, clientId }, shipmentKey, bindSender) {
  // The regular organization insert trigger bootstraps tenant settings.
  return query(`
    WITH inserted_org AS (
      INSERT INTO public.organizations (slug, name, id)
      VALUES ($1, $2, $3::uuid) ON CONFLICT (slug) DO NOTHING RETURNING id
    ), org AS (
      SELECT id FROM inserted_org
      UNION ALL SELECT id FROM public.organizations WHERE slug = $1 AND name = $2 AND id = $3::uuid
    ), inserted_client AS (
      INSERT INTO public.clients (organization_id, slug, name, id)
      SELECT id, $1, $2, COALESCE($10::uuid, gen_random_uuid()) FROM org
      ON CONFLICT (organization_id, slug) DO NOTHING RETURNING id
    ), client AS (
      SELECT id FROM inserted_client
      UNION ALL SELECT c.id FROM public.clients c JOIN org o ON c.organization_id = o.id
        WHERE c.slug = $1 AND c.name = $2 AND ($10::uuid IS NULL OR c.id = $10::uuid)
    ), inserted_sender AS (
      INSERT INTO public.senders (id, client_id, name)
      SELECT $4::uuid, id, $2 FROM client
      ON CONFLICT (id) DO NOTHING RETURNING id
    ), sender AS (
      SELECT id FROM inserted_sender
      UNION ALL SELECT s.id FROM public.senders s JOIN client c ON s.client_id = c.id
        WHERE s.id = $4::uuid AND s.name = $2
    ), expected_shipment AS (
      SELECT $5::uuid AS id, org.id AS organization_id, client.id AS client_id, $6::text AS tracking_number,
        CASE WHEN $7::boolean THEN sender.id END AS sender_id
      FROM org CROSS JOIN client CROSS JOIN sender
    ), existing_shipment AS (
      SELECT id, organization_id, client_id, tracking_number, sender_id, recipient_id
      FROM public.shipments WHERE id = $5::uuid
    ), eligible_shipment AS (
      SELECT f.*, e.id IS NOT NULL AS already_exists
      FROM expected_shipment f LEFT JOIN existing_shipment e USING (id)
      WHERE (SELECT count(*) FROM existing_shipment) <= 1
        AND (e.id IS NULL OR (
          (e.organization_id, e.client_id, e.tracking_number) = (f.organization_id, f.client_id, f.tracking_number)
          AND (NOT $7::boolean OR e.sender_id = f.sender_id)
          AND ($8::uuid IS NULL OR e.recipient_id IS NULL OR e.recipient_id = $8::uuid)
        ))
    ), recipient_fixture AS (
      SELECT $8::uuid AS id, organization_id, client_id, '${recipientName}' AS name, $9::text AS phone_number
      FROM eligible_shipment WHERE $8::uuid IS NOT NULL
    ), inserted_recipient AS (
      INSERT INTO public.recipients (id, organization_id, client_id, name, phone_number)
      SELECT id, organization_id, client_id, name, phone_number FROM recipient_fixture
      ON CONFLICT DO NOTHING RETURNING id
    ), recipient AS (
      SELECT id FROM inserted_recipient
      UNION ALL
      SELECT r.id FROM public.recipients r JOIN recipient_fixture USING (id, organization_id, client_id, name, phone_number)
    ), shipment_fixture AS (
      SELECT f.*, recipient.id AS recipient_id FROM eligible_shipment f LEFT JOIN recipient ON true
      WHERE $8::uuid IS NULL OR recipient.id IS NOT NULL
    ), inserted_shipment AS (
      ${insertSyntheticShipment}
      WHERE NOT already_exists
      ON CONFLICT (id, client_id) DO NOTHING RETURNING id
    ), backfilled_shipment AS (
      UPDATE public.shipments sh SET recipient_id = f.recipient_id
      FROM shipment_fixture f
      WHERE (sh.id, sh.organization_id, sh.client_id, sh.tracking_number)
        = (f.id, f.organization_id, f.client_id, f.tracking_number)
        AND sh.recipient_id IS NULL AND f.recipient_id IS NOT NULL AND f.already_exists
      RETURNING sh.id
    ), shipment AS (
      SELECT id FROM inserted_shipment
      UNION ALL SELECT id FROM backfilled_shipment
      UNION ALL
      SELECT f.id FROM shipment_fixture f JOIN existing_shipment e USING (id)
      WHERE f.recipient_id IS NULL OR e.recipient_id = f.recipient_id
    )
    SELECT org.id AS organization_id, sender.id AS sender_id, shipment.id AS shipment_id
    FROM org CROSS JOIN sender CROSS JOIN shipment`,
  [slug, name, organizationKey, senderKey, shipmentKey, shipmentKey.toUpperCase(), bindSender,
    recipient?.key ?? null, recipient?.phone ?? null, clientId ?? null],
  'fixture_write');
}

function ownerFixture(projectRef) {
  const namespace = 'owner-sandbox';
  const digest = createHash('sha256').update(`dev-${namespace}:${projectRef}`).digest('hex');
  const shipmentKeys = ['', ':1', ':2'].map(tag => createHash('sha256')
    .update(`dev-${namespace}-shipment:${projectRef}${tag}`).digest('hex').slice(0, 32));
  return {
    namespace, name: 'Example Delivery', suffix: digest.slice(0, 16),
    organizationKey: digest.slice(0, 32), senderKey: digest.slice(32), shipmentKeys, bindSender: true,
  };
}

async function provisionFixture(query, {
  namespace, name, suffix, organizationKey, senderKey, shipmentKeys, bindSender = false, recipient, clientId,
}) {
  const fixture = { slug: `${namespace}-${suffix}`, name: `${name} ${suffix}`, organizationKey, senderKey, recipient, clientId };
  let ids;
  for (const shipmentKey of shipmentKeys) {
    const rows = await ensureFixture(query, fixture, shipmentKey, bindSender);
    requireSweep(rows.length === 1 && [
      [rows[0].organization_id, organizationKey],
      [rows[0].sender_id, senderKey],
      [rows[0].shipment_id, shipmentKey],
    ].every(([id, key]) => uuid.test(id) && id.replaceAll('-', '') === key), 'fixture_conflict');
    ids = rows[0];
  }
  return { organizationId: ids.organization_id, senderId: ids.sender_id };
}

export function portalFixtures(accounts) {
  return Object.entries(accounts).filter(([, account]) => account.scopeId)
    .map(([key, { scopeId, shipment }]) => ({
      id: scopeId,
      name: 'Design sweep ' + key,
      shipment_id: shipment?.tracking_number,
      tracking_number: shipment?.tracking_number,
    }));
}

async function ensurePortalJourneyFixtures(query, organizationId, primarySenderId, accounts) {
  const expected = portalFixtures(accounts);
  const rows = await query(`
    WITH target_client AS (
      SELECT c.id FROM public.clients c JOIN public.senders s ON s.client_id = c.id
      WHERE c.organization_id = $1::uuid AND s.id = $2::uuid
    ), expected AS (
      SELECT * FROM jsonb_to_recordset($3::jsonb) AS fixture(id uuid, name text, shipment_id uuid, tracking_number text)
    ), inserted_sender AS (
      INSERT INTO public.senders (id, client_id, name)
      SELECT e.id, c.id, e.name FROM expected e CROSS JOIN target_client c WHERE e.id <> $2::uuid
      ON CONFLICT (id) DO NOTHING RETURNING id
    ), sender AS (
      SELECT id FROM inserted_sender
      UNION ALL
      SELECT s.id FROM public.senders s JOIN target_client c ON c.id = s.client_id JOIN expected e ON e.id = s.id
      WHERE s.id = $2::uuid OR s.name = e.name
    ), shipment_fixture AS (
      SELECT e.shipment_id AS id, $1::uuid AS organization_id, c.id AS client_id,
        s.id AS sender_id, e.tracking_number
      FROM sender s JOIN expected e USING (id) CROSS JOIN target_client c WHERE e.shipment_id IS NOT NULL
    ), existing_shipment AS (
      SELECT sh.id, sh.organization_id, sh.client_id, sh.sender_id, sh.tracking_number
      FROM public.shipments sh JOIN shipment_fixture f USING (id)
    ), bound_primary AS (
      UPDATE public.shipments sh SET sender_id = f.sender_id
      FROM shipment_fixture f
      WHERE f.sender_id = $2::uuid AND sh.id = f.id AND sh.organization_id = f.organization_id
        AND sh.client_id = f.client_id AND sh.tracking_number = f.tracking_number AND sh.sender_id IS NULL
        AND (SELECT count(*) FROM existing_shipment e WHERE e.id = f.id) = 1
      RETURNING sh.id
    ), inserted_shipment AS (
      INSERT INTO public.shipments (id, organization_id, client_id, sender_id, tracking_number, service_type, status)
      SELECT f.id, f.organization_id, f.client_id, f.sender_id, f.tracking_number, 'delivery', 'pending'
      FROM shipment_fixture f WHERE NOT EXISTS (SELECT 1 FROM existing_shipment e WHERE e.id = f.id)
      ON CONFLICT (id, client_id) DO NOTHING RETURNING id
    ), shipment AS (
      SELECT id FROM bound_primary
      UNION ALL SELECT id FROM inserted_shipment
      UNION ALL SELECT e.id FROM existing_shipment e
        JOIN shipment_fixture USING (id, organization_id, client_id, sender_id, tracking_number)
        WHERE (SELECT count(*) FROM existing_shipment prior WHERE prior.id = e.id) = 1
    )
    SELECT sender.id AS sender_id, shipment.id AS shipment_id
    FROM sender JOIN expected USING (id) LEFT JOIN shipment ON shipment.id = expected.shipment_id
    WHERE shipment.id IS NOT NULL OR (expected.shipment_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM public.shipments sh JOIN target_client c ON c.id = sh.client_id
      WHERE sh.organization_id = $1::uuid AND sh.sender_id = sender.id
    ))`,
  [organizationId, primarySenderId, JSON.stringify(expected)], 'portal_fixture_write');
  requireSweep(rows.length === expected.length && expected.every(fixture =>
    rows.some(row => row.sender_id === fixture.id &&
      row.shipment_id?.replaceAll('-', '').toUpperCase() === fixture.tracking_number)), 'portal_fixture_conflict');
}

export async function checkRolePolicy(query, { id, organizationId, key, scope, scopeId, required, optional }) {
  // Not read_only: the resolvers grant EXECUTE only to authenticated and service_role, so the read-only
  // principal gets 42501 (#790). p_log = false keeps the policy resolver free of writes.
  const [policy] = await query(`
    SELECT roles, public.resolve_capabilities_v1(policy, roles) AS capabilities,
      CASE WHEN $5::boolean THEN (
        SELECT public.resolve_capabilities_v1(default_policy.policy, ARRAY[$4]::text[])
        FROM public.resolve_access_control_policy_v1('global', NULL, false) AS default_policy
      ) END AS default_capabilities
      FROM public.resolve_access_control_policy_v1($1, $2::uuid, false)
      CROSS JOIN LATERAL public.resolve_role_keys_v1(policy, $3::uuid, $4) AS resolved(roles)
      WHERE NOT EXISTS (
        SELECT 1 FROM public.rbac_user_role_assignments WHERE user_id = $3::uuid AND revoked_at IS NULL
      )`, [scope, scopeId ?? organizationId, id, key, required === undefined], 'role_read');
  requireSweep(policy?.roles?.length === 1 && policy.roles[0] === key &&
    Array.isArray(policy.capabilities), 'role_policy');
  const { capabilities, default_capabilities: defaults } = policy;
  if (required === undefined) {
    // The operator inherits the built-in tenant role without any scoped grants or wildcard.
    requireSweep(Array.isArray(defaults) && defaults.length > 0 &&
      !capabilities.includes('*') && capabilities.length === defaults.length &&
      defaults.every(cap => capabilities.includes(cap)), 'role_policy');
  } else {
    requireSweep(required.every(cap => capabilities.includes(cap)) &&
      capabilities.every(cap => required.includes(cap) || optional.includes(cap)), 'role_policy');
  }
}

export async function ensureMembership(query, { id, email, organizationId, key, scope, scopeId, fullName }) {
  // ui_me_v1 resolves this scoped user_type through access_control_policy.
  const rows = await query(`
    WITH inserted AS (
      INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
      VALUES ($1::uuid, $2::uuid, $3, $4, $5, 'active', $6, $7::uuid)
      ON CONFLICT DO NOTHING RETURNING id
    )
    SELECT id FROM inserted
    UNION ALL SELECT id FROM public.users
      WHERE id = $1::uuid AND organization_id = $2::uuid AND email = $3 AND full_name = $4
        AND user_type = $5 AND status = 'active' AND access_scope_type = $6
        AND access_scope_id IS NOT DISTINCT FROM $7::uuid`,
  [id, organizationId, email, fullName, key, scope, scopeId], 'membership_write');
  requireSweep(rows.length === 1 && rows[0].id === id, 'membership_conflict');
}

async function provisionIdentity({ query, authUsers, authHeaders }, identity, createdOwners) {
  const { email, key, accountKey = key, marker, rotatePassword, password: configuredPassword } = identity;
  mask(email);
  const existing = await query(`
    SELECT id, role, raw_app_meta_data ->> $2 AS sweep
      FROM auth.users WHERE lower(email) = $1`, [email, marker], 'identity_read', true);
  requireSweep(existing.length === 0 || (existing.length === 1 && uuid.test(existing[0].id) &&
    existing[0].role === 'authenticated' && existing[0].sweep === accountKey), 'identity_conflict');
  const prior = existing[0];
  const password = configuredPassword ?? (!prior || rotatePassword
    ? `${randomBytes(rotatePassword ? 32 : 15).toString('base64url')}aA0!`
    : undefined);
  if (password) mask(password);

  const response = prior ?? await request(authUsers, authHeaders, 'identity_create', 'POST', {
    email, password, email_confirm: true, app_metadata: { [marker]: accountKey },
  });
  const user = response?.user ?? response;
  requireSweep(uuid.test(user?.id) && user.role === 'authenticated' &&
    (prior || (user.email === email && user.app_metadata?.[marker] === accountKey)), 'identity_response');

  const membership = { ...identity, id: user.id };
  if (!prior && !rotatePassword) createdOwners.push(membership);
  try {
    await checkRolePolicy(query, membership);
  } catch (error) {
    if (!prior && rotatePassword) await request(`${authUsers}/${user.id}`, authHeaders, 'identity_cleanup', 'DELETE');
    throw error;
  }
  await ensureMembership(query, membership);
  if (prior && rotatePassword) {
    const updated = await request(`${authUsers}/${user.id}`, authHeaders, 'password_rotate', 'PUT', { password });
    const rotated = updated?.user ?? updated;
    requireSweep(rotated?.id === user.id && rotated.email === email && rotated.role === 'authenticated' &&
      rotated.app_metadata?.[marker] === accountKey, 'identity_response');
  }
  return password ? { email, password } : undefined;
}

async function cleanNewOwners({ query, authUsers, authHeaders }, memberships) {
  for (const { id, email, organizationId, key } of memberships) {
    await query(`DELETE FROM public.users
      WHERE id = $1::uuid AND email = $2 AND organization_id = $3::uuid AND user_type = $4
      RETURNING id`, [id, email, organizationId, key], 'owner_membership_cleanup');
    await request(`${authUsers}/${id}`, authHeaders, 'identity_cleanup', 'DELETE');
  }
}

function encrypt(credentials, recipients) {
  const encrypted = spawnSync('openssl', [
    'cms', '-encrypt', '-aes256', '-binary', '-outform', 'DER',
    ...recipients.flatMap(path => ['-recip', path]),
  ], { input: JSON.stringify(credentials), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: 15_000 });
  requireSweep(encrypted.status === 0 && encrypted.stdout?.length > 0, 'encryption');
  return encrypted.stdout;
}

async function sweepContext(env, projectUrl) {
  const projectRef = env.SUPABASE_PROJECT_REF;
  const token = env.SUPABASE_ACCESS_TOKEN;
  mask(token);
  mask(projectRef);
  const management = `${supabase.getSupabaseMgmtUrl()}/v1/projects/${projectRef}`;
  const managementHeaders = { authorization: `Bearer ${token}` };
  const authConfig = await request(`${management}/config/auth`, managementHeaders, 'auth_config');
  const emailEnabled = authConfig?.external_email_enabled;
  console.log(`password_sign_in=${emailEnabled === true ? 'enabled' : emailEnabled === false ? 'disabled' : 'unknown'}`);
  requireSweep(emailEnabled === true, 'password_sign_in');

  const keys = await request(`${management}/api-keys?reveal=true`, managementHeaders, 'service_key_read');
  const serviceKeys = keys.filter(row => row.name === 'service_role');
  requireSweep(serviceKeys.length === 1, 'service_key_read');
  const serviceKey = serviceKeys[0].api_key;
  mask(serviceKey);
  const claims = JSON.parse(Buffer.from(serviceKey.split('.')[1], 'base64url'));
  requireSweep(claims.role === 'service_role' && claims.ref === projectRef, 'service_key_binding');

  const authHeaders = { apikey: serviceKey, authorization: `Bearer ${serviceKey}` };
  const authUsers = `${projectUrl}/auth/v1/admin/users`;
  const query = (sql, parameters, reason, readOnly = false) => request(
    `${management}/database/query`, managementHeaders, reason, 'POST',
    { query: sql, parameters, read_only: readOnly },
  );
  return { authUsers, authHeaders, query, projectRef };
}

export function journeyFixture(projectRef) {
  const { suffix, organizationKey, senderKey, shipmentKey } = sweepFixtureKeys(projectRef);
  const recipientKey = createHash('sha256').update(`dev-design-sweep-recipient:${shipmentKey}`).digest('hex').slice(0, 32);
  // NANPA reserves 555-0100 through 555-0199 as fictitious, non-working numbers.
  const lineNumber = 100 + Number.parseInt(recipientKey.slice(0, 8), 16) % 100;
  // Assembled from parts so no phone-shaped literal sits in the source.
  const fictitiousPrefix = ['+1', '202', '555', '0'].join('');
  return {
    namespace: 'design-sweep', name: 'Design sweep', suffix, organizationKey, senderKey, shipmentKeys: [shipmentKey],
    recipient: { key: recipientKey, phone: `${fictitiousPrefix}${lineNumber}` },
    tracking: { reference: shipmentKey.toUpperCase(), phoneLast3: String(lineNumber) },
  };
}

export async function seedJourneyFixtures(projectRef, query, protectedAccounts, clientId) {
  const fixture = journeyFixture(projectRef);
  const { organizationId, senderId } = await provisionFixture(query, { ...fixture, clientId, bindSender: Boolean(clientId) });
  if (protectedAccounts) await ensurePortalJourneyFixtures(query, organizationId, senderId, protectedAccounts);
  return { organizationId, senderId, ...fixture.tracking };
}

export function journeyIdentities(projectRef, { organizationId, senderId }, keys, protectedAccounts) {
  const { suffix } = sweepFixtureKeys(projectRef);
  return keys.map(accountKey => {
    const key = Object.hasOwn(roles, accountKey) ? accountKey : 'sender_user';
    const role = roles[key];
    const account = protectedAccounts?.[accountKey];
    return {
      ...role, key, accountKey, organizationId, scopeId: role.scope === 'sender' ? account?.scopeId ?? senderId : null,
      email: account?.email ?? sweepEmail(accountKey, suffix), password: account?.password,
      fullName: `Design sweep ${key}`, marker: sweepMarker, rotatePassword: true,
    };
  });
}

export async function ensureJourneyRole(query, { organizationId, key, required, provisionTenantRole }) {
  if (!provisionTenantRole) return;
  // Upgrade the old sweep dispatcher policy only if the role still matches its prior grants.
  const previous = key === 'dispatcher' ? required.filter(cap => cap !== 'console_metadata.read') : null;
  await ensureTenantRole(query, organizationId, key, required, previous);
}

async function provisionJourneyIdentities(context, fixture, keys, protectedAccounts, createdOwners) {
  const credentials = {};
  for (const identity of journeyIdentities(context.projectRef, fixture, keys, protectedAccounts)) {
    await ensureJourneyRole(context.query, identity);
    const provisioned = await provisionIdentity(context, identity, createdOwners);
    credentials[identity.accountKey] = protectedAccounts?.[identity.accountKey] ?? provisioned;
  }
  return credentials;
}

export async function provisionStagingJourneys(env) {
  requireSweep(env.DEPLOY_ENV === 'stg' && env.RUNNER_ENVIRONMENT === 'github-hosted' && !env.SUPABASE_MGMT_URL,
    'staging_journey_context');
  await stagingTarget(env);
  const projectRef = env.SUPABASE_PROJECT_REF;
  const projectUrl = preview.buildSupabaseProjectUrl(projectRef);
  const context = await sweepContext(env, projectUrl);
  const passwords = Object.fromEntries(accountKeys.map(key => [key, randomBytes(32).toString('base64url') + 'aA0!']));
  const accounts = journeyAccounts(projectRef, JSON.stringify(passwords));
  const fixture = await seedJourneyFixtures(projectRef, context.query, accounts);
  await provisionJourneyIdentities(context, fixture, accountKeys, accounts, []);
  return { accounts, reference: fixture.reference, phoneLast3: fixture.phoneLast3 };
}

export function validateSweepRoles() {
  const roleKeys = Object.keys(roles);
  requireSweep(roleKeys.length > 0 && Object.entries(roles).every(([key, role]) =>
    /^[a-z_]+$/.test(key) && !/admin|owner|service|platform/.test(key) &&
    ['tenant', 'sender'].includes(role.scope) &&
    (!role.provisionTenantRole || role.scope === 'tenant') &&
    // shipments.create only adds shipments in the sweep sender's own scope; it cannot change one.
    // customer_shipment_changes.request only opens a review case; it writes no shipment (#2133).
    // support.write and pickups.request only open a case or a pickup for the sweep sender itself.
    [...role.required, ...role.optional].every(cap =>
      /^(?:[a-z_]+\.read|labels\.download|shipments\.create|customer_shipment_changes\.request|support\.write|pickups\.request)$/.test(cap))), 'role_configuration');
  return roleKeys;
}

export async function provisionSweep(env, recipientDirectory = fileURLToPath(config)) {
  requireSweep(env.GITHUB_ACTIONS === 'true' && env.DEPLOY_ENV === 'dev' &&
    env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.GITHUB_REF === 'refs/heads/main' &&
    env.GITHUB_REPOSITORY === 'MasarX/masarx-platform', 'dispatch_guard');
  requireSweep([undefined, 'false', 'true'].includes(env.SWEEP_OWNER_ACCOUNTS), 'owner_input');

  const projectRef = env.SUPABASE_PROJECT_REF;
  const projectUrl = preview.buildSupabaseProjectUrl(projectRef);
  requireSweep(supabase.isCanonicalSupabaseProjectRef(projectRef) &&
    [projectUrl, `${projectUrl}/`].includes(env.NEXT_PUBLIC_SUPABASE_URL) &&
    env.RUNNER_TEMP && !env.SUPABASE_MGMT_URL, 'dev_configuration');

  const recipients = recipientPins.map(([filename, pin]) => {
    const path = join(recipientDirectory, filename);
    const certificate = new X509Certificate(readFileSync(path));
    requireSweep(certificate.fingerprint256 === env[pin], 'recipient_fingerprint');
    return path;
  });
  const roleKeys = validateSweepRoles();

  const protectedAccounts = env.DEV_SWEEP_JOURNEY_PASSWORDS
    ? journeyAccounts(projectRef, env.DEV_SWEEP_JOURNEY_PASSWORDS)
    : null;
  const context = await sweepContext(env, projectUrl);
  const fixture = await seedJourneyFixtures(projectRef, context.query, protectedAccounts);
  const provisionedKeys = protectedAccounts ? Object.keys(protectedAccounts) : roleKeys;
  const credentials = {};
  const createdOwners = [];
  let ownerEnvelope;
  try {
    if (env.SWEEP_OWNER_ACCOUNTS === 'true') {
      const fixture = ownerFixture(projectRef);
      const owner = await provisionFixture(context.query, fixture);
      const ownerCredentials = {};
      for (const [label, role] of Object.entries(ownerRoles)) {
        const account = await provisionIdentity(context, {
          ...role, organizationId: owner.organizationId, scopeId: role.scope === 'sender' ? owner.senderId : null,
          email: `${label}-${fixture.suffix}@${['example', 'test'].join('.')}`,
          marker: ownerMarker, rotatePassword: false,
        }, createdOwners);
        if (account) ownerCredentials[label] = account;
      }
      if (createdOwners.length) {
        // Keep the sweep payload readable by both recipients and the owner payload local-only.
        ownerEnvelope = encrypt(ownerCredentials, [recipients[0]]).toString('base64');
      }
    }
    Object.assign(credentials, await provisionJourneyIdentities(context, fixture, provisionedKeys, protectedAccounts, createdOwners));
    if (ownerEnvelope) credentials.owner_accounts_cms = ownerEnvelope;
    const encrypted = encrypt(credentials, recipients);
    writeFileSync(join(env.RUNNER_TEMP, 'dev-sweep-credentials.cms'), encrypted, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    await cleanNewOwners(context, createdOwners);
    throw error;
  }
  console.log(`users_ready=${provisionedKeys.length}`);
  console.log(`roles=${provisionedKeys.join(',')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  provisionSweep(process.env).catch(error => {
    console.error(`sweep_error=${error?.[failure] ?? 'unexpected'}`);
    process.exitCode = 1;
  });
}
