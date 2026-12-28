-- pgTAP: capability grants and RLS deny boundaries for configured application roles.
-- The fixture uses generated identities and rolls back all rows at the end.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;

CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(46);

CREATE TEMP TABLE fixture_ids (
  label TEXT PRIMARY KEY,
  id UUID NOT NULL
);

CREATE TEMP TABLE role_case (
  role_key TEXT PRIMARY KEY,
  user_id UUID NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id UUID,
  allowed_capability TEXT NOT NULL,
  denied_capability TEXT NOT NULL,
  is_mapped BOOLEAN NOT NULL
);

DO $fixture$
DECLARE
  v_org_a UUID := gen_random_uuid();
  v_org_b UUID := gen_random_uuid();
  v_client_a UUID := gen_random_uuid();
  v_client_a2 UUID := gen_random_uuid();
  v_client_b UUID := gen_random_uuid();
  v_sender_a UUID := gen_random_uuid();
  v_sender_a2 UUID := gen_random_uuid();
  v_sender_a3 UUID := gen_random_uuid();
  v_sender_b UUID := gen_random_uuid();
  v_super_admin UUID := gen_random_uuid();
  v_ops_admin UUID := gen_random_uuid();
  v_ops_admin_b UUID := gen_random_uuid();
  v_account_manager UUID := gen_random_uuid();
  v_client_admin UUID := gen_random_uuid();
  v_sender_user UUID := gen_random_uuid();
  v_driver UUID := gen_random_uuid();
  v_dispatcher UUID := gen_random_uuid();
  v_fleet_manager UUID := gen_random_uuid();
  v_billing_viewer UUID := gen_random_uuid();
  v_finance_viewer UUID := gen_random_uuid();
  v_inactive_ops UUID := gen_random_uuid();
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';

  INSERT INTO public.organizations (id, name, slug)
  VALUES
    (v_org_a, 'Default Deny Role Fixture A', 'default-deny-a-' || left(v_org_a::text, 8)),
    (v_org_b, 'Default Deny Role Fixture B', 'default-deny-b-' || left(v_org_b::text, 8));

  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES
    (v_client_a, v_org_a, 'Synthetic Client A', 'default-deny-client-a-' || left(v_client_a::text, 8), 'active'),
    (v_client_a2, v_org_a, 'Synthetic Client A2', 'default-deny-client-a2-' || left(v_client_a2::text, 8), 'active'),
    (v_client_b, v_org_b, 'Synthetic Client B', 'default-deny-client-b-' || left(v_client_b::text, 8), 'active');

  INSERT INTO public.senders (id, client_id, name, brand_name, status)
  VALUES
    (v_sender_a, v_client_a, 'Synthetic Sender A', 'Synthetic Sender A', 'active'),
    (v_sender_a2, v_client_a, 'Synthetic Sender A2', 'Synthetic Sender A2', 'active'),
    (v_sender_a3, v_client_a2, 'Synthetic Sender A3', 'Synthetic Sender A3', 'active'),
    (v_sender_b, v_client_b, 'Synthetic Sender B', 'Synthetic Sender B', 'active');

  INSERT INTO public.users (
    id, organization_id, email, full_name, user_type, status,
    access_scope_type, access_scope_id
  )
  VALUES
    (v_super_admin, v_org_a, 'default-deny-super-' || left(v_super_admin::text, 8) || '@example.test', 'Synthetic Super Admin', 'super_admin', 'active', 'platform', NULL),
    (v_ops_admin, v_org_a, 'default-deny-ops-' || left(v_ops_admin::text, 8) || '@example.test', 'Synthetic Ops Admin', 'ops_admin', 'active', 'tenant', NULL),
    (v_ops_admin_b, v_org_b, 'default-deny-ops-b-' || left(v_ops_admin_b::text, 8) || '@example.test', 'Synthetic Ops Admin B', 'ops_admin', 'active', 'tenant', NULL),
    (v_account_manager, v_org_a, 'default-deny-account-' || left(v_account_manager::text, 8) || '@example.test', 'Synthetic Account Manager', 'account_manager', 'active', 'tenant', NULL),
    (v_client_admin, v_org_a, 'default-deny-client-' || left(v_client_admin::text, 8) || '@example.test', 'Synthetic Client Admin', 'client_admin', 'active', 'client', v_client_a),
    (v_sender_user, v_org_a, 'default-deny-sender-' || left(v_sender_user::text, 8) || '@example.test', 'Synthetic Sender User', 'sender_user', 'active', 'sender', v_sender_a),
    (v_driver, v_org_a, 'default-deny-driver-' || left(v_driver::text, 8) || '@example.test', 'Synthetic Driver', 'driver', 'active', 'tenant', NULL),
    (v_dispatcher, v_org_a, 'default-deny-dispatcher-' || left(v_dispatcher::text, 8) || '@example.test', 'Synthetic Dispatcher', 'dispatcher', 'active', 'tenant', NULL),
    (v_fleet_manager, v_org_a, 'default-deny-fleet-' || left(v_fleet_manager::text, 8) || '@example.test', 'Synthetic Fleet Manager', 'fleet_manager', 'active', 'tenant', NULL),
    (v_billing_viewer, v_org_a, 'default-deny-billing-' || left(v_billing_viewer::text, 8) || '@example.test', 'Synthetic Billing Viewer', 'billing_viewer', 'active', 'tenant', NULL),
    (v_finance_viewer, v_org_a, 'default-deny-finance-' || left(v_finance_viewer::text, 8) || '@example.test', 'Synthetic Finance Viewer', 'finance_viewer', 'active', 'tenant', NULL),
    (v_inactive_ops, v_org_a, 'default-deny-inactive-' || left(v_inactive_ops::text, 8) || '@example.test', 'Synthetic Inactive Ops Admin', 'ops_admin', 'suspended', 'tenant', NULL);

  INSERT INTO public.shipments (
    id, organization_id, client_id, sender_id, service_type, tracking_number, status
  )
  VALUES
    (gen_random_uuid(), v_org_a, v_client_a, v_sender_a, 'delivery', 'DDRA' || left(v_sender_a::text, 8), 'created'),
    (gen_random_uuid(), v_org_a, v_client_a, v_sender_a2, 'delivery', 'DDRA2' || left(v_sender_a2::text, 8), 'created'),
    (gen_random_uuid(), v_org_a, v_client_a2, v_sender_a3, 'delivery', 'DDRA3' || left(v_sender_a3::text, 8), 'created'),
    (gen_random_uuid(), v_org_b, v_client_b, v_sender_b, 'delivery', 'DDRB' || left(v_sender_b::text, 8), 'created');

  INSERT INTO pg_temp.fixture_ids (label, id)
  VALUES
    ('org_a', v_org_a), ('org_b', v_org_b),
    ('client_a', v_client_a), ('client_a2', v_client_a2), ('client_b', v_client_b),
    ('sender_a', v_sender_a), ('sender_a2', v_sender_a2), ('sender_a3', v_sender_a3), ('sender_b', v_sender_b),
    ('super_admin', v_super_admin), ('ops_admin', v_ops_admin), ('ops_admin_b', v_ops_admin_b),
    ('account_manager', v_account_manager), ('client_admin', v_client_admin), ('sender_user', v_sender_user),
    ('driver', v_driver), ('dispatcher', v_dispatcher), ('fleet_manager', v_fleet_manager),
    ('billing_viewer', v_billing_viewer), ('finance_viewer', v_finance_viewer), ('inactive_ops', v_inactive_ops);

  INSERT INTO pg_temp.role_case (
    role_key, user_id, scope_type, scope_id, allowed_capability, denied_capability, is_mapped
  )
  VALUES
    ('super_admin', v_super_admin, 'platform', NULL, 'organizations.write', 'default_deny.unknown', TRUE),
    ('ops_admin', v_ops_admin, 'tenant', v_org_a, 'shipments.write', 'default_deny.unknown', TRUE),
    ('account_manager', v_account_manager, 'tenant', v_org_a, 'clients.write', 'organizations.write', TRUE),
    ('client_admin', v_client_admin, 'client', v_client_a, 'shipments.read', 'shipments.write', TRUE),
    ('sender_user', v_sender_user, 'sender', v_sender_a, 'shipments.read', 'shipments.write', TRUE),
    ('driver', v_driver, 'tenant', v_org_a, 'tasks.read', 'shipments.read', TRUE),
    ('dispatcher', v_dispatcher, 'tenant', v_org_a, 'tasks.read', 'shipments.read', FALSE),
    ('fleet_manager', v_fleet_manager, 'tenant', v_org_a, 'fleet.read', 'shipments.write', TRUE),
    ('billing_viewer', v_billing_viewer, 'tenant', v_org_a, 'billing.read', 'billing.write', TRUE),
    ('finance_viewer', v_finance_viewer, 'tenant', v_org_a, 'finance.read', 'finance.write', TRUE);
END;
$fixture$;

GRANT SELECT ON fixture_ids, role_case TO authenticated;

CREATE FUNCTION pg_temp.act(p_user_id UUID)
RETURNS VOID
LANGUAGE plpgsql
AS $act$
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', p_user_id::text, true);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', p_user_id, 'role', 'authenticated')::text,
    true
  );
END;
$act$;

CREATE FUNCTION pg_temp.clear_identity()
RETURNS VOID
LANGUAGE plpgsql
AS $clear$
BEGIN
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{}', true);
END;
$clear$;

CREATE FUNCTION pg_temp.check_capability(
  p_user_id UUID,
  p_capability TEXT,
  p_scope_type TEXT,
  p_scope_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $check$
BEGIN
  PERFORM pg_temp.act(p_user_id);
  RETURN public.user_has_capability_v1(p_capability, p_scope_type, p_scope_id);
END;
$check$;

-- Anonymous, service, and authenticated sessions without an identity fail closed.
SELECT ok(NOT has_schema_privilege('anon', 'public', 'usage'), 'anon cannot enter the application schema');

SELECT pg_temp.clear_identity();
SET LOCAL ROLE service_role;
SELECT ok(NOT public.user_has_capability_v1('shipments.read'), 'service_role has no application capability without a caller identity');
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT ok(NOT public.user_has_capability_v1('shipments.read'), 'authenticated has no capability without a caller identity');
SELECT is((SELECT count(*) FROM public.shipments), 0::bigint, 'authenticated without an identity sees no rows through shipment RLS');
RESET ROLE;

SELECT ok((
  SELECT count(*)
  FROM public.lookup_values lv
  JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
  WHERE ld.category = 'user_type'
    AND lv.value IN ('dispatcher', 'fleet_manager', 'billing_viewer', 'finance_viewer')
    AND lv.status = 'active'
) = 4, 'dispatcher and all configured finance/fleet roles are active lookup values');

-- Capability assertions must run as the application role. Running these as
-- postgres would bypass the real authenticated execution boundary.
SET LOCAL ROLE authenticated;

-- Every mapped configured role receives one declared capability and each role
-- except super_admin is denied a capability it does not declare.
SELECT ok(pg_temp.check_capability(c.user_id, c.allowed_capability, c.scope_type, c.scope_id),
  c.role_key || ' receives its declared capability')
FROM pg_temp.role_case c
WHERE c.is_mapped;

SELECT ok(NOT pg_temp.check_capability(c.user_id, c.denied_capability, c.scope_type, c.scope_id),
  c.role_key || ' is denied an undeclared capability')
FROM pg_temp.role_case c
WHERE c.is_mapped AND c.role_key <> 'super_admin';

SELECT ok(
  NOT pg_temp.check_capability(
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'super_admin'),
    '',
    'platform',
    NULL
  ),
  'super_admin fails closed for a blank capability at the platform boundary'
);

SELECT ok(
  NOT pg_temp.check_capability(c.user_id, c.allowed_capability, c.scope_type, c.scope_id)
  AND NOT pg_temp.check_capability(c.user_id, c.denied_capability, c.scope_type, c.scope_id),
  'dispatcher is lookup-valid but has no access-control policy mapping'
)
FROM pg_temp.role_case c
WHERE c.role_key = 'dispatcher';

-- Capability resolution applies the same organization, client, sender, and
-- hierarchy boundaries as the RLS policies below.
SELECT ok(
  NOT pg_temp.check_capability(
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'ops_admin'),
    'shipments.read',
    'tenant',
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'org_b')
  ),
  'tenant ops_admin cannot resolve a capability in another organization'
);

SELECT ok(
  NOT pg_temp.check_capability(
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'ops_admin'),
    'shipments.read',
    'platform',
    NULL
  ),
  'tenant ops_admin cannot request a capability at the platform scope'
);

SELECT ok(
  NOT pg_temp.check_capability(
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'client_admin'),
    'shipments.read',
    'client',
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'client_a2')
  ),
  'client_admin cannot resolve a capability for a sibling client'
);

SELECT ok(
  NOT pg_temp.check_capability(
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'client_admin'),
    'shipments.read',
    'client',
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'client_b')
  ),
  'client_admin cannot resolve a capability for a client in another organization'
);

SELECT ok(
  NOT pg_temp.check_capability(
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'sender_user'),
    'shipments.read',
    'sender',
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'sender_a2')
  ),
  'sender_user cannot resolve a capability for a sibling sender'
);

SELECT ok(
  NOT pg_temp.check_capability(
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'sender_user'),
    'shipments.read',
    'sender',
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'sender_b')
  ),
  'sender_user cannot resolve a capability for a sender in another organization'
);

SELECT ok(
  pg_temp.check_capability(
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'client_admin'),
    'shipments.create',
    'client',
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'client_a')
  )
  AND NOT pg_temp.check_capability(
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'client_admin'),
    'shipments.create',
    'tenant',
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'org_a')
  ),
  'client_admin''s create capability is allowed at client scope and denied at tenant scope'
);

SELECT ok(
  NOT pg_temp.check_capability(
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'sender_user'),
    'shipments.read',
    'client',
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'client_a')
  ),
  'sender_user cannot request a capability at its parent client scope'
);

SELECT ok(
  pg_temp.check_capability(
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'sender_user'),
    'shipments.create',
    'sender',
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'sender_a')
  )
  AND NOT pg_temp.check_capability(
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'sender_user'),
    'shipments.create',
    'tenant',
    (SELECT id FROM pg_temp.fixture_ids WHERE label = 'org_a')
  ),
  'sender_user''s create capability is allowed at sender scope and denied at tenant scope'
);

RESET ROLE;

-- RLS enforces organization, client, and sender boundaries for real rows.
SELECT pg_temp.act((SELECT id FROM pg_temp.fixture_ids WHERE label = 'ops_admin'));
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*) FROM public.shipments WHERE organization_id = (SELECT id FROM pg_temp.fixture_ids WHERE label = 'org_a')), 3::bigint,
  'tenant ops_admin sees all shipments in its organization');
SELECT is((SELECT count(*) FROM public.shipments WHERE organization_id = (SELECT id FROM pg_temp.fixture_ids WHERE label = 'org_b')), 0::bigint,
  'tenant ops_admin cannot read another organization''s shipments');
RESET ROLE;

SELECT pg_temp.act((SELECT id FROM pg_temp.fixture_ids WHERE label = 'client_admin'));
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*) FROM public.shipments WHERE client_id = (SELECT id FROM pg_temp.fixture_ids WHERE label = 'client_a')), 2::bigint,
  'client_admin sees its own client shipments');
SELECT is((SELECT count(*) FROM public.shipments WHERE client_id = (SELECT id FROM pg_temp.fixture_ids WHERE label = 'client_a2')), 0::bigint,
  'client_admin cannot read a sibling client''s shipments');
SELECT is((SELECT count(*) FROM public.shipments WHERE organization_id = (SELECT id FROM pg_temp.fixture_ids WHERE label = 'org_a')), 2::bigint,
  'client_admin cannot use an upward tenant scope to read all organization shipments');
SELECT is((SELECT count(*) FROM public.shipments WHERE organization_id = (SELECT id FROM pg_temp.fixture_ids WHERE label = 'org_b')), 0::bigint,
  'client_admin cannot read another organization''s shipments');
RESET ROLE;

SELECT pg_temp.act((SELECT id FROM pg_temp.fixture_ids WHERE label = 'sender_user'));
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*) FROM public.shipments WHERE sender_id = (SELECT id FROM pg_temp.fixture_ids WHERE label = 'sender_a')), 1::bigint,
  'sender_user sees its own sender shipments');
SELECT is((SELECT count(*) FROM public.shipments WHERE sender_id = (SELECT id FROM pg_temp.fixture_ids WHERE label = 'sender_a2')), 0::bigint,
  'sender_user cannot read a sibling sender''s shipments');
SELECT is((SELECT count(*) FROM public.shipments WHERE organization_id = (SELECT id FROM pg_temp.fixture_ids WHERE label = 'org_a')), 1::bigint,
  'sender_user cannot use an upward client or tenant scope to read more shipments');
SELECT is((SELECT count(*) FROM public.shipments WHERE organization_id = (SELECT id FROM pg_temp.fixture_ids WHERE label = 'org_b')), 0::bigint,
  'sender_user cannot read another organization''s shipments');
RESET ROLE;

SELECT pg_temp.act((SELECT id FROM pg_temp.fixture_ids WHERE label = 'dispatcher'));
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*) FROM public.shipments WHERE organization_id = (SELECT id FROM pg_temp.fixture_ids WHERE label = 'org_a')), 0::bigint,
  'unmapped dispatcher is denied by the shipment RLS capability boundary');
RESET ROLE;

SELECT pg_temp.act((SELECT id FROM pg_temp.fixture_ids WHERE label = 'inactive_ops'));
SET LOCAL ROLE authenticated;
SELECT ok(NOT public.user_has_capability_v1('shipments.read', 'tenant', (SELECT id FROM pg_temp.fixture_ids WHERE label = 'org_a')),
  'inactive user is denied capabilities even when its user_type is mapped');
SELECT is((SELECT count(*) FROM public.shipments), 0::bigint,
  'inactive user is denied rows by the RLS identity boundary');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
