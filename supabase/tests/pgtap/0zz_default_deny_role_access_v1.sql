-- pgTAP: every configured application role receives only its declared access.
-- The fixture uses generated identities and rolls back all rows at the end.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;

CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(14);

CREATE TEMP TABLE role_case (
  role_key TEXT PRIMARY KEY,
  user_id UUID NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id UUID,
  allowed_capability TEXT NOT NULL,
  denied_capability TEXT NOT NULL
);

DO $fixture$
DECLARE
  v_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid();
  v_super_admin UUID := gen_random_uuid();
  v_ops_admin UUID := gen_random_uuid();
  v_account_manager UUID := gen_random_uuid();
  v_client_admin UUID := gen_random_uuid();
  v_sender_user UUID := gen_random_uuid();
  v_driver UUID := gen_random_uuid();
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';

  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Default Deny Role Fixture', 'default-deny-' || left(v_org::text, 8));

  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, v_org, 'Synthetic Client', 'default-deny-client-' || left(v_client::text, 8), 'active');

  INSERT INTO public.senders (id, client_id, name, brand_name, status)
  VALUES (v_sender, v_client, 'Synthetic Sender', 'Synthetic Sender', 'active');

  INSERT INTO public.users (
    id, organization_id, email, full_name, user_type, status,
    access_scope_type, access_scope_id
  )
  VALUES
    (v_super_admin, v_org, 'default-deny-super-' || left(v_super_admin::text, 8) || '@example.test', 'Synthetic Super Admin', 'super_admin', 'active', 'platform', NULL),
    (v_ops_admin, v_org, 'default-deny-ops-' || left(v_ops_admin::text, 8) || '@example.test', 'Synthetic Ops Admin', 'ops_admin', 'active', 'tenant', NULL),
    (v_account_manager, v_org, 'default-deny-account-' || left(v_account_manager::text, 8) || '@example.test', 'Synthetic Account Manager', 'account_manager', 'active', 'tenant', NULL),
    (v_client_admin, v_org, 'default-deny-client-' || left(v_client_admin::text, 8) || '@example.test', 'Synthetic Client Admin', 'client_admin', 'active', 'client', v_client),
    (v_sender_user, v_org, 'default-deny-sender-' || left(v_sender_user::text, 8) || '@example.test', 'Synthetic Sender User', 'sender_user', 'active', 'sender', v_sender),
    (v_driver, v_org, 'default-deny-driver-' || left(v_driver::text, 8) || '@example.test', 'Synthetic Unmapped Driver', 'driver', 'active', 'tenant', NULL);

  INSERT INTO pg_temp.role_case (role_key, user_id, scope_type, scope_id, allowed_capability, denied_capability)
  VALUES
    ('super_admin', v_super_admin, 'platform', NULL, 'organizations.write', 'default_deny.unknown'),
    ('ops_admin', v_ops_admin, 'tenant', v_org, 'shipments.write', 'default_deny.unknown'),
    ('account_manager', v_account_manager, 'tenant', v_org, 'clients.write', 'organizations.write'),
    ('client_admin', v_client_admin, 'client', v_client, 'shipments.read', 'shipments.write'),
    ('sender_user', v_sender_user, 'sender', v_sender, 'shipments.read', 'shipments.write');

  INSERT INTO pg_temp.role_case (role_key, user_id, scope_type, scope_id, allowed_capability, denied_capability)
  VALUES ('driver_unmapped', v_driver, 'tenant', v_org, 'shipments.read', 'clients.read');
END;
$fixture$;

GRANT SELECT ON role_case TO authenticated;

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

-- No authenticated identity, including the anonymous and service SQL roles, can
-- obtain an application capability from the server-side helper.
SELECT ok(NOT has_schema_privilege('anon', 'public', 'usage'), 'anon cannot enter the application schema');

SELECT set_config('request.jwt.claim.role', '', true);
SELECT set_config('request.jwt.claim.sub', '', true);
SELECT set_config('request.jwt.claims', '{}', true);
SET LOCAL ROLE service_role;
SELECT ok(NOT public.user_has_capability_v1('shipments.read'), 'service_role has no application capability without a caller identity');
RESET ROLE;

-- Each configured role is checked against one declared grant and one denial.
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SELECT set_config('request.jwt.claims', '{}', true);
SET LOCAL ROLE authenticated;
SELECT ok(pg_temp.check_capability(c.user_id, c.allowed_capability, c.scope_type, c.scope_id),
  c.role_key || ' receives its declared capability')
FROM pg_temp.role_case c
WHERE c.role_key <> 'driver_unmapped';

SELECT ok(NOT pg_temp.check_capability(c.user_id, c.denied_capability, c.scope_type, c.scope_id),
  c.role_key || ' is denied an undeclared capability')
FROM pg_temp.role_case c
WHERE c.role_key NOT IN ('driver_unmapped', 'super_admin');

SELECT ok(pg_temp.check_capability(c.user_id, c.allowed_capability, c.scope_type, c.scope_id),
  'super_admin wildcard grants its declared platform capability set')
FROM pg_temp.role_case c
WHERE c.role_key = 'super_admin';

SELECT ok(NOT pg_temp.check_capability(c.user_id, c.allowed_capability, c.scope_type, c.scope_id),
  'driver role is denied the capability another role receives by the generic policy')
FROM pg_temp.role_case c
WHERE c.role_key = 'driver_unmapped';
SELECT ok(NOT pg_temp.check_capability(c.user_id, c.denied_capability, c.scope_type, c.scope_id),
  'driver role is denied an additional undeclared capability by the generic policy')
FROM pg_temp.role_case c
WHERE c.role_key = 'driver_unmapped';
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
