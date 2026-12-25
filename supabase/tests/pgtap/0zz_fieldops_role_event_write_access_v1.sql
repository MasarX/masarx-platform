-- pgTAP coverage for server-side write authorization on FieldOps role & UI event writers:
--   1) submit_fieldops_role_set_v1(text, uuid)
--   2) ui_set_fieldops_active_role_v1(uuid, uuid)
--   3) ui_log_events_v1(jsonb, text)
-- Verifies grants, SECURITY INVOKER API wrappers, anon/unauth refusal, RBAC
-- permissions, assigned-role anti-escalation, device ownership, multi-app
-- telemetry permissions (FieldOps, Console, Portal), JWT organization_id claim
-- consistency, event scope containment, batch bounds, and actor+role idempotency.

BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(58);

-- ===========================================================================
-- A) Function execute privileges, SECURITY INVOKER wrappers, and anon refusal
-- ===========================================================================

-- 1
SELECT ok(
  has_function_privilege('authenticated', to_regprocedure('public.submit_fieldops_role_set_v1(text,uuid)'), 'EXECUTE')
  AND has_function_privilege('service_role', to_regprocedure('public.submit_fieldops_role_set_v1(text,uuid)'), 'EXECUTE')
  AND has_function_privilege('authenticated', to_regprocedure('api.submit_fieldops_role_set_v1(text,uuid)'), 'EXECUTE')
  AND has_function_privilege('service_role', to_regprocedure('api.submit_fieldops_role_set_v1(text,uuid)'), 'EXECUTE')
  AND has_function_privilege('authenticated', to_regprocedure('public.ui_set_fieldops_active_role_v1(uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('service_role', to_regprocedure('public.ui_set_fieldops_active_role_v1(uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('authenticated', to_regprocedure('api.ui_set_fieldops_active_role_v1(uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('service_role', to_regprocedure('api.ui_set_fieldops_active_role_v1(uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('authenticated', to_regprocedure('public.ui_log_events_v1(jsonb,text)'), 'EXECUTE')
  AND has_function_privilege('service_role', to_regprocedure('public.ui_log_events_v1(jsonb,text)'), 'EXECUTE')
  AND has_function_privilege('authenticated', to_regprocedure('api.ui_log_events_v1(jsonb,text)'), 'EXECUTE')
  AND has_function_privilege('service_role', to_regprocedure('api.ui_log_events_v1(jsonb,text)'), 'EXECUTE'),
  'authenticated and service_role can execute all three FieldOps role/event writers and API wrappers'
);

-- 2
SELECT ok(
  NOT has_function_privilege('anon', to_regprocedure('public.submit_fieldops_role_set_v1(text,uuid)'), 'EXECUTE')
  AND NOT has_function_privilege('anon', to_regprocedure('api.submit_fieldops_role_set_v1(text,uuid)'), 'EXECUTE')
  AND NOT has_function_privilege('anon', to_regprocedure('public.ui_set_fieldops_active_role_v1(uuid,uuid)'), 'EXECUTE')
  AND NOT has_function_privilege('anon', to_regprocedure('api.ui_set_fieldops_active_role_v1(uuid,uuid)'), 'EXECUTE')
  AND NOT has_function_privilege('anon', to_regprocedure('public.ui_log_events_v1(jsonb,text)'), 'EXECUTE')
  AND NOT has_function_privilege('anon', to_regprocedure('api.ui_log_events_v1(jsonb,text)'), 'EXECUTE'),
  'anon cannot execute any FieldOps role/event writer or API wrapper'
);

-- 3
SELECT is(
  (SELECT count(*)
     FROM pg_proc p
    WHERE p.oid IN (
      to_regprocedure('public.submit_fieldops_role_set_v1(text,uuid)'),
      to_regprocedure('api.submit_fieldops_role_set_v1(text,uuid)'),
      to_regprocedure('public.ui_set_fieldops_active_role_v1(uuid,uuid)'),
      to_regprocedure('api.ui_set_fieldops_active_role_v1(uuid,uuid)'),
      to_regprocedure('public.ui_log_events_v1(jsonb,text)'),
      to_regprocedure('api.ui_log_events_v1(jsonb,text)')
    )
      AND p.proacl IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) acl WHERE acl.grantee = 0)),
  6::bigint,
  'all six FieldOps role/event functions revoke PUBLIC EXECUTE'
);

-- 4
SELECT is(
  (SELECT count(*)
     FROM pg_proc p
    WHERE p.oid IN (
      to_regprocedure('api.submit_fieldops_role_set_v1(text,uuid)'),
      to_regprocedure('api.ui_set_fieldops_active_role_v1(uuid,uuid)'),
      to_regprocedure('api.ui_log_events_v1(jsonb,text)')
    )
      AND NOT p.prosecdef),
  3::bigint,
  'all three api.* wrappers remain SECURITY INVOKER'
);

SET LOCAL ROLE anon;
-- 5
SELECT throws_ok(
  'SELECT api.submit_fieldops_role_set_v1(''driver'', gen_random_uuid())',
  '42501', NULL, 'anon is denied execution of api.submit_fieldops_role_set_v1'
);
-- 6
SELECT throws_ok(
  'SELECT api.ui_set_fieldops_active_role_v1(gen_random_uuid(), gen_random_uuid())',
  '42501', NULL, 'anon is denied execution of api.ui_set_fieldops_active_role_v1'
);
-- 7
SELECT throws_ok(
  'SELECT api.ui_log_events_v1(''[{"type":"mobile_boot"}]''::jsonb, ''mobile'')',
  '42501', NULL, 'anon is denied execution of api.ui_log_events_v1'
);
RESET ROLE;

-- ===========================================================================
-- B-D) Authenticated access, scope, escalation, ownership, and replay matrix
-- ===========================================================================

CREATE FUNCTION pg_temp.run_role_event_write_access_checks()
RETURNS SETOF text
LANGUAGE plpgsql
AS $$
DECLARE
  v_org_a UUID := gen_random_uuid();
  v_org_b UUID := gen_random_uuid();
  v_client_a UUID := gen_random_uuid();
  v_client_b UUID := gen_random_uuid();
  v_sender_a UUID := gen_random_uuid();
  v_sender_b UUID := gen_random_uuid();
  v_branch_a UUID := gen_random_uuid();

  v_driver_1 UUID := gen_random_uuid();
  v_driver_2 UUID := gen_random_uuid();
  v_loader UUID := gen_random_uuid();
  v_supervisor UUID := gen_random_uuid();
  v_ops_admin UUID := gen_random_uuid();
  v_finance UUID := gen_random_uuid();
  v_roleless UUID := gen_random_uuid();
  v_suspended UUID := gen_random_uuid();
  v_client_user UUID := gen_random_uuid();
  v_sender_user UUID := gen_random_uuid();
  v_portal_unauth UUID := gen_random_uuid();
  v_platform_admin UUID := gen_random_uuid();
  v_org_b_driver UUID := gen_random_uuid();

  v_role_driver_a UUID;
  v_role_loader_a UUID;
  v_role_supervisor_a UUID;
  v_role_ops_admin_a UUID;
  v_role_finance_a UUID;
  v_role_driver_b UUID;

  v_dev_driver_1 UUID := gen_random_uuid();
  v_dev_driver_2 UUID := gen_random_uuid();
  v_dev_supervisor UUID := gen_random_uuid();
  v_dev_finance UUID := gen_random_uuid();
  v_dev_roleless UUID := gen_random_uuid();
  v_dev_client UUID := gen_random_uuid();
  v_dev_org_b UUID := gen_random_uuid();

  v_k_driver_1 UUID := gen_random_uuid();
  v_k_loader_1 UUID := gen_random_uuid();
  v_k_supervisor UUID := gen_random_uuid();

  v_resp JSONB;
  v_resp2 JSONB;
  v_inserted INTEGER;
  v_large_events JSONB;
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';

  INSERT INTO public.organizations (id, name, slug)
  VALUES
    (v_org_a, 'Role Event Access Org A', 'role-evt-a-' || left(v_org_a::text, 8)),
    (v_org_b, 'Role Event Access Org B', 'role-evt-b-' || left(v_org_b::text, 8));

  INSERT INTO public.clients (id, organization_id, name, slug)
  VALUES
    (v_client_a, v_org_a, 'Client A', 'role-evt-ca-' || left(v_client_a::text, 8)),
    (v_client_b, v_org_b, 'Client B', 'role-evt-cb-' || left(v_client_b::text, 8));

  INSERT INTO public.senders (id, client_id, name, status)
  VALUES
    (v_sender_a, v_client_a, 'Sender A', 'active'),
    (v_sender_b, v_client_b, 'Sender B', 'active');

  INSERT INTO public.branches (id, organization_id, code, name, branch_type, timezone, is_active)
  VALUES
    (v_branch_a, v_org_a, 're-a-' || left(v_branch_a::text, 8), 'Branch A', 'warehouse', 'UTC', TRUE);

  INSERT INTO public.users (
    id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id
  )
  VALUES
    (v_driver_1,       v_org_a, 're-d1-'  || left(v_driver_1::text, 8)       || '@example.invalid', 'Driver 1',            'driver',         'active',    'tenant',   NULL),
    (v_driver_2,       v_org_a, 're-d2-'  || left(v_driver_2::text, 8)       || '@example.invalid', 'Driver 2',            'driver',         'active',    'tenant',   NULL),
    (v_loader,         v_org_a, 're-ld-'  || left(v_loader::text, 8)         || '@example.invalid', 'Loader',              'driver',         'active',    'tenant',   NULL),
    (v_supervisor,     v_org_a, 're-sv-'  || left(v_supervisor::text, 8)     || '@example.invalid', 'Supervisor',          'driver',         'active',    'tenant',   NULL),
    (v_ops_admin,      v_org_a, 're-op-'  || left(v_ops_admin::text, 8)      || '@example.invalid', 'Ops Admin',           'ops_admin',      'active',    'tenant',   NULL),
    (v_finance,        v_org_a, 're-fn-'  || left(v_finance::text, 8)        || '@example.invalid', 'Finance User',        'ops_admin',      'active',    'tenant',   NULL),
    (v_roleless,       v_org_a, 're-rl-'  || left(v_roleless::text, 8)       || '@example.invalid', 'Roleless User',       'ops_admin',      'active',    'tenant',   NULL),
    (v_suspended,      v_org_a, 're-su-'  || left(v_suspended::text, 8)      || '@example.invalid', 'Suspended Driver',    'driver',         'suspended', 'tenant',   NULL),
    (v_client_user,    v_org_a, 're-ca-'  || left(v_client_user::text, 8)    || '@example.invalid', 'Client Admin',        'client_admin',   'active',    'client',   v_client_a),
    (v_sender_user,    v_org_a, 're-sn-'  || left(v_sender_user::text, 8)    || '@example.invalid', 'Sender User',         'sender_user',    'active',    'sender',   v_sender_a),
    (v_portal_unauth,  v_org_a, 're-pu-'  || left(v_portal_unauth::text, 8)  || '@example.invalid', 'Portal No Shipments', 'finance_viewer', 'active',    'client',   v_client_a),
    (v_platform_admin, v_org_a, 're-pa-'  || left(v_platform_admin::text, 8) || '@example.invalid', 'Platform Admin',      'super_admin',    'active',    'platform', NULL),
    (v_org_b_driver,   v_org_b, 're-db-'  || left(v_org_b_driver::text, 8)   || '@example.invalid', 'Org B Driver',        'driver',         'active',    'tenant',   NULL);

  PERFORM public.provision_rbac_roles_from_templates_v1(
    v_org_a, ARRAY['driver', 'warehouse_operator', 'supervisor', 'ops_admin', 'finance'], NULL
  );
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org_b, ARRAY['driver'], NULL);

  SELECT id INTO STRICT v_role_driver_a FROM public.rbac_roles WHERE organization_id = v_org_a AND key = 'driver';
  SELECT id INTO STRICT v_role_loader_a FROM public.rbac_roles WHERE organization_id = v_org_a AND key = 'warehouse_operator';
  SELECT id INTO STRICT v_role_supervisor_a FROM public.rbac_roles WHERE organization_id = v_org_a AND key = 'supervisor';
  SELECT id INTO STRICT v_role_ops_admin_a FROM public.rbac_roles WHERE organization_id = v_org_a AND key = 'ops_admin';
  SELECT id INTO STRICT v_role_finance_a FROM public.rbac_roles WHERE organization_id = v_org_a AND key = 'finance';
  SELECT id INTO STRICT v_role_driver_b FROM public.rbac_roles WHERE organization_id = v_org_b AND key = 'driver';

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  VALUES
    (v_org_a, v_driver_1,     v_role_driver_a),
    (v_org_a, v_driver_1,     v_role_loader_a),
    (v_org_a, v_driver_2,     v_role_driver_a),
    (v_org_a, v_loader,       v_role_loader_a),
    (v_org_a, v_supervisor,   v_role_supervisor_a),
    (v_org_a, v_ops_admin,    v_role_ops_admin_a),
    (v_org_a, v_finance,      v_role_finance_a),
    (v_org_a, v_suspended,    v_role_driver_a),
    (v_org_b, v_org_b_driver, v_role_driver_b);

  INSERT INTO public.user_devices (id, organization_id, user_id, device_platform, device_identifier_sha256)
  VALUES
    (v_dev_driver_1,   v_org_a, v_driver_1,     'android', 're-dev-d1-' || left(v_dev_driver_1::text, 8)),
    (v_dev_driver_2,   v_org_a, v_driver_2,     'android', 're-dev-d2-' || left(v_dev_driver_2::text, 8)),
    (v_dev_supervisor, v_org_a, v_supervisor,   'android', 're-dev-sv-' || left(v_dev_supervisor::text, 8)),
    (v_dev_finance,    v_org_a, v_finance,      'android', 're-dev-fn-' || left(v_dev_finance::text, 8)),
    (v_dev_roleless,   v_org_a, v_roleless,     'android', 're-dev-rl-' || left(v_dev_roleless::text, 8)),
    (v_dev_client,     v_org_a, v_client_user,  'android', 're-dev-cl-' || left(v_dev_client::text, 8)),
    (v_dev_org_b,      v_org_b, v_org_b_driver, 'android', 're-dev-ob-' || left(v_dev_org_b::text, 8));

  -- =========================================================================
  -- B) submit_fieldops_role_set_v1
  -- =========================================================================

  -- 8: unauthenticated
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{}', true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_role_set_v1(%L, %L::uuid)', 'driver', gen_random_uuid()),
    '42501', NULL, 'submit_fieldops_role_set_v1 rejects unauthenticated caller'
  );

  -- 9: roleless tenant user
  PERFORM set_config('request.jwt.claim.sub', v_roleless::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_roleless, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_role_set_v1(%L, %L::uuid)', 'driver', gen_random_uuid()),
    '42501', NULL, 'submit_fieldops_role_set_v1 denies roleless tenant user'
  );

  -- 10: non-FieldOps tenant role (finance)
  PERFORM set_config('request.jwt.claim.sub', v_finance::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_finance, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_role_set_v1(%L, %L::uuid)', 'finance', gen_random_uuid()),
    '42501', NULL, 'submit_fieldops_role_set_v1 denies non-FieldOps finance role'
  );

  -- 11: client-scoped Portal user
  PERFORM set_config('request.jwt.claim.sub', v_client_user::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_client_user, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_role_set_v1(%L, %L::uuid)', 'driver', gen_random_uuid()),
    '42501', NULL, 'submit_fieldops_role_set_v1 denies client-scoped Portal user'
  );

  -- 12: suspended driver
  PERFORM set_config('request.jwt.claim.sub', v_suspended::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_suspended, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_role_set_v1(%L, %L::uuid)', 'driver', gen_random_uuid()),
    '42501', NULL, 'submit_fieldops_role_set_v1 denies suspended user'
  );

  -- 13: JWT organization_id claim mismatch
  PERFORM set_config('request.jwt.claim.sub', v_driver_1::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver_1, 'role', 'authenticated', 'organization_id', v_org_b)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_role_set_v1(%L, %L::uuid)', 'driver', gen_random_uuid()),
    '42501', NULL, 'submit_fieldops_role_set_v1 denies JWT organization_id claim mismatch'
  );

  -- 14: non-string JWT organization_id claim
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver_1, 'role', 'authenticated', 'organization_id', 12345)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_role_set_v1(%L, %L::uuid)', 'driver', gen_random_uuid()),
    '42501', NULL, 'submit_fieldops_role_set_v1 denies non-string JWT organization_id claim'
  );

  -- 15: privilege escalation to unassigned supervisor role
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver_1, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_role_set_v1(%L, %L::uuid)', 'supervisor', gen_random_uuid()),
    '42501', NULL, 'submit_fieldops_role_set_v1 blocks escalation to unassigned supervisor role'
  );

  -- 16: cross-org role UUID
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_role_set_v1(%L, %L::uuid)', v_role_driver_b::text, gen_random_uuid()),
    '42501', NULL, 'submit_fieldops_role_set_v1 blocks cross-organization role UUID'
  );

  -- 17: authorized driver happy path
  v_resp := api.submit_fieldops_role_set_v1('driver', v_k_driver_1);
  RETURN NEXT ok(
    (v_resp->>'ok')::boolean IS TRUE
      AND v_resp->>'state' = 'active'
      AND v_resp->>'role_id' = 'driver',
    'submit_fieldops_role_set_v1 allows assigned driver role'
  );

  -- 18: idempotent replay for same actor and role
  v_resp2 := api.submit_fieldops_role_set_v1('driver', v_k_driver_1);
  RETURN NEXT ok(
    v_resp2->>'state' = 'replayed'
      AND v_resp2->>'decision_log_id' = v_resp->>'decision_log_id',
    'submit_fieldops_role_set_v1 replays same actor and role idempotently'
  );

  -- 19: idempotency key hijacking by another driver in same org
  PERFORM set_config('request.jwt.claim.sub', v_driver_2::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver_2, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_role_set_v1(%L, %L::uuid)', 'driver', v_k_driver_1),
    '42501', NULL, 'submit_fieldops_role_set_v1 rejects idempotency replay by different actor'
  );

  -- 20: idempotency conflict when same actor reuses key with different assigned role
  PERFORM set_config('request.jwt.claim.sub', v_driver_1::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver_1, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_role_set_v1(%L, %L::uuid)', 'loader', v_k_driver_1),
    '22023', NULL, 'submit_fieldops_role_set_v1 rejects idempotency key reuse with different role'
  );

  -- 21: switching to assigned warehouse_operator via mobile_v2_role alias 'loader'
  v_resp := api.submit_fieldops_role_set_v1('loader', v_k_loader_1);
  RETURN NEXT ok(
    (v_resp->>'ok')::boolean IS TRUE
      AND v_resp->>'state' = 'active'
      AND v_resp->>'role_id' = 'loader',
    'submit_fieldops_role_set_v1 allows assigned warehouse_operator via loader alias'
  );

  -- 22: supervisor holding only fieldops_approvals.decide succeeds
  PERFORM set_config('request.jwt.claim.sub', v_supervisor::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_supervisor, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  v_resp := api.submit_fieldops_role_set_v1('supervisor', v_k_supervisor);
  RETURN NEXT ok(
    (v_resp->>'ok')::boolean IS TRUE
      AND v_resp->>'state' = 'active'
      AND v_resp->>'role_id' = 'supervisor',
    'submit_fieldops_role_set_v1 allows assigned supervisor with fieldops_approvals.decide'
  );

  -- 23: revoked role assignment is denied immediately
  EXECUTE 'SET LOCAL ROLE postgres';
  UPDATE public.rbac_user_role_assignments
     SET revoked_at = now()
   WHERE organization_id = v_org_a
     AND user_id = v_driver_1
     AND role_id = v_role_loader_a;
  PERFORM set_config('request.jwt.claim.sub', v_driver_1::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver_1, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  EXECUTE 'SET LOCAL ROLE authenticated';
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_role_set_v1(%L, %L::uuid)', 'loader', gen_random_uuid()),
    '42501', NULL, 'submit_fieldops_role_set_v1 denies revoked role assignment'
  );

  -- =========================================================================
  -- C) ui_set_fieldops_active_role_v1
  -- =========================================================================

  -- 24: unauthenticated
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{}', true);
  RETURN NEXT throws_ok(
    format('SELECT api.ui_set_fieldops_active_role_v1(%L::uuid, %L::uuid)', v_dev_driver_1, v_role_driver_a),
    '42501', NULL, 'ui_set_fieldops_active_role_v1 rejects unauthenticated caller'
  );

  -- 25: roleless tenant user with own device
  PERFORM set_config('request.jwt.claim.sub', v_roleless::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_roleless, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.ui_set_fieldops_active_role_v1(%L::uuid, NULL)', v_dev_roleless),
    '42501', NULL, 'ui_set_fieldops_active_role_v1 denies roleless tenant user even when clearing'
  );

  -- 26: non-FieldOps finance role with own device
  PERFORM set_config('request.jwt.claim.sub', v_finance::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_finance, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.ui_set_fieldops_active_role_v1(%L::uuid, %L::uuid)', v_dev_finance, v_role_finance_a),
    '42501', NULL, 'ui_set_fieldops_active_role_v1 denies non-FieldOps finance role'
  );

  -- 27: client-scoped Portal user with own device
  PERFORM set_config('request.jwt.claim.sub', v_client_user::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_client_user, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.ui_set_fieldops_active_role_v1(%L::uuid, NULL)', v_dev_client),
    '42501', NULL, 'ui_set_fieldops_active_role_v1 denies client-scoped Portal user'
  );

  -- 28: JWT organization_id claim mismatch
  PERFORM set_config('request.jwt.claim.sub', v_driver_1::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver_1, 'role', 'authenticated', 'organization_id', v_org_b)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.ui_set_fieldops_active_role_v1(%L::uuid, %L::uuid)', v_dev_driver_1, v_role_driver_a),
    '42501', NULL, 'ui_set_fieldops_active_role_v1 denies JWT organization_id claim mismatch'
  );

  -- 29: another driver's device in same org
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver_1, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.ui_set_fieldops_active_role_v1(%L::uuid, %L::uuid)', v_dev_driver_2, v_role_driver_a),
    '42501', 'ui_set_fieldops_active_role_v1 device is not active and owned',
    'ui_set_fieldops_active_role_v1 denies another driver device in same org'
  );

  -- 30: cross-org device
  RETURN NEXT throws_ok(
    format('SELECT api.ui_set_fieldops_active_role_v1(%L::uuid, %L::uuid)', v_dev_org_b, v_role_driver_a),
    '42501', 'ui_set_fieldops_active_role_v1 device is not active and owned',
    'ui_set_fieldops_active_role_v1 denies cross-organization device'
  );

  -- 31: unassigned supervisor role UUID
  RETURN NEXT throws_ok(
    format('SELECT api.ui_set_fieldops_active_role_v1(%L::uuid, %L::uuid)', v_dev_driver_1, v_role_supervisor_a),
    '42501', 'ui_set_fieldops_active_role_v1 role is not eligible',
    'ui_set_fieldops_active_role_v1 blocks escalation to unassigned supervisor role'
  );

  -- 32: cross-org driver role UUID
  RETURN NEXT throws_ok(
    format('SELECT api.ui_set_fieldops_active_role_v1(%L::uuid, %L::uuid)', v_dev_driver_1, v_role_driver_b),
    '42501', 'ui_set_fieldops_active_role_v1 role is not eligible',
    'ui_set_fieldops_active_role_v1 blocks cross-organization role UUID'
  );

  -- 33: revoked loader role UUID
  RETURN NEXT throws_ok(
    format('SELECT api.ui_set_fieldops_active_role_v1(%L::uuid, %L::uuid)', v_dev_driver_1, v_role_loader_a),
    '42501', 'ui_set_fieldops_active_role_v1 role is not eligible',
    'ui_set_fieldops_active_role_v1 denies revoked role assignment'
  );

  -- 34: authorized driver sets assigned role on owned device
  v_resp := api.ui_set_fieldops_active_role_v1(v_dev_driver_1, v_role_driver_a);
  RETURN NEXT ok(
    v_resp->>'selection_state' = 'selected'
      AND (v_resp->>'selected_role_id')::uuid = v_role_driver_a,
    'ui_set_fieldops_active_role_v1 selects assigned driver role on owned device'
  );

  -- 35: authorized driver clears role preference on owned device
  v_resp := api.ui_set_fieldops_active_role_v1(v_dev_driver_1, NULL);
  RETURN NEXT ok(
    v_resp->>'selected_role_id' IS NULL,
    'ui_set_fieldops_active_role_v1 clears role preference on owned device'
  );

  -- 36: authorized supervisor sets assigned supervisor role on owned device
  PERFORM set_config('request.jwt.claim.sub', v_supervisor::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_supervisor, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  v_resp := api.ui_set_fieldops_active_role_v1(v_dev_supervisor, v_role_supervisor_a);
  RETURN NEXT ok(
    v_resp->>'selection_state' = 'selected'
      AND (v_resp->>'selected_role_id')::uuid = v_role_supervisor_a,
    'ui_set_fieldops_active_role_v1 allows assigned supervisor with fieldops_approvals.decide'
  );

  -- =========================================================================
  -- D) ui_log_events_v1
  -- =========================================================================

  -- 37: unauthenticated
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{}', true);
  RETURN NEXT throws_ok(
    'SELECT api.ui_log_events_v1(''[{"type":"mobile_boot"}]''::jsonb, ''mobile'')',
    '42501', NULL, 'ui_log_events_v1 rejects unauthenticated caller'
  );

  -- 38: roleless tenant user denied on mobile
  PERFORM set_config('request.jwt.claim.sub', v_roleless::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_roleless, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    'SELECT api.ui_log_events_v1(''[{"type":"mobile_boot"}]''::jsonb, ''mobile'')',
    '42501', NULL, 'ui_log_events_v1 denies roleless tenant user on mobile'
  );

  -- 39: roleless tenant user denied on console
  RETURN NEXT throws_ok(
    'SELECT api.ui_log_events_v1(''[{"type":"ui.click"}]''::jsonb, ''console'')',
    '42501', NULL, 'ui_log_events_v1 denies roleless tenant user on console'
  );

  -- 40: roleless tenant user denied on portal
  RETURN NEXT throws_ok(
    'SELECT api.ui_log_events_v1(''[{"type":"ui.click"}]''::jsonb, ''portal'')',
    '42501', NULL, 'ui_log_events_v1 denies roleless tenant user on portal'
  );

  -- 41: suspended driver denied
  PERFORM set_config('request.jwt.claim.sub', v_suspended::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_suspended, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    'SELECT api.ui_log_events_v1(''[{"type":"mobile_boot"}]''::jsonb, ''mobile'')',
    '42501', NULL, 'ui_log_events_v1 denies suspended driver'
  );

  -- 42: JWT organization_id claim mismatch denied
  PERFORM set_config('request.jwt.claim.sub', v_driver_1::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver_1, 'role', 'authenticated', 'organization_id', v_org_b)::text, true);
  RETURN NEXT throws_ok(
    'SELECT api.ui_log_events_v1(''[{"type":"mobile_boot"}]''::jsonb, ''mobile'')',
    '42501', NULL, 'ui_log_events_v1 denies JWT organization_id claim mismatch'
  );

  -- 43: finance role denied on mobile
  PERFORM set_config('request.jwt.claim.sub', v_finance::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_finance, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    'SELECT api.ui_log_events_v1(''[{"type":"mobile_boot"}]''::jsonb, ''mobile'')',
    '42501', NULL, 'ui_log_events_v1 denies non-FieldOps finance role on mobile'
  );

  -- 44: finance role allowed on console
  v_inserted := api.ui_log_events_v1('[{"type":"finance.view"}]'::jsonb, 'console');
  RETURN NEXT is(v_inserted, 1, 'ui_log_events_v1 allows finance role telemetry on console');

  -- 45: authorized driver allowed on mobile
  PERFORM set_config('request.jwt.claim.sub', v_driver_1::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver_1, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  v_inserted := api.ui_log_events_v1(
    jsonb_build_array(jsonb_build_object('event_type', 'mobile_boot', 'metadata', jsonb_build_object('scopeType', 'branch', 'scopeId', v_branch_a))),
    'mobile'
  );
  RETURN NEXT is(v_inserted, 1, 'ui_log_events_v1 allows authorized driver telemetry on mobile with own-org branch scope');

  -- 46: authorized loader allowed on mobile
  PERFORM set_config('request.jwt.claim.sub', v_loader::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_loader, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  v_inserted := api.ui_log_events_v1('[{"event_type":"mobile_loader_scan"}]'::jsonb, 'mobile');
  RETURN NEXT is(v_inserted, 1, 'ui_log_events_v1 allows authorized warehouse_operator loader telemetry on mobile');

  -- 47: authorized supervisor allowed on mobile
  PERFORM set_config('request.jwt.claim.sub', v_supervisor::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_supervisor, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  v_inserted := api.ui_log_events_v1('[{"event_type":"mobile_supervisor_view"}]'::jsonb, 'mobile');
  RETURN NEXT is(v_inserted, 1, 'ui_log_events_v1 allows authorized supervisor telemetry on mobile');

  -- 48: authorized ops_admin allowed on console-v2 and portal
  PERFORM set_config('request.jwt.claim.sub', v_ops_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_ops_admin, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  v_inserted := api.ui_log_events_v1('[{"type":"console.nav"}]'::jsonb, 'console-v2')
              + api.ui_log_events_v1('[{"type":"portal.nav"}]'::jsonb, 'portal');
  RETURN NEXT is(v_inserted, 2, 'ui_log_events_v1 allows authorized ops_admin telemetry on console-v2 and portal');

  -- 49: Portal client_admin allowed on portal with own client scope
  PERFORM set_config('request.jwt.claim.sub', v_client_user::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_client_user, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  v_inserted := api.ui_log_events_v1(
    jsonb_build_array(jsonb_build_object('type', 'portal.click', 'meta', jsonb_build_object('scopeType', 'client', 'scopeId', v_client_a))),
    'portal'
  );
  RETURN NEXT is(v_inserted, 1, 'ui_log_events_v1 allows Portal client_admin telemetry on portal');

  -- 50: Portal sender_user allowed on portal with own sender scope
  PERFORM set_config('request.jwt.claim.sub', v_sender_user::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_sender_user, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  v_inserted := api.ui_log_events_v1(
    jsonb_build_array(jsonb_build_object('type', 'portal.click', 'meta', jsonb_build_object('scopeType', 'sender', 'scopeId', v_sender_a))),
    'portal'
  );
  RETURN NEXT is(v_inserted, 1, 'ui_log_events_v1 allows Portal sender_user telemetry on portal');

  -- 51: Portal client_admin denied on mobile
  PERFORM set_config('request.jwt.claim.sub', v_client_user::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_client_user, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    'SELECT api.ui_log_events_v1(''[{"type":"mobile_boot"}]''::jsonb, ''mobile'')',
    '42501', NULL, 'ui_log_events_v1 denies Portal client_admin on mobile'
  );

  -- 52: Portal client_admin denied on console
  RETURN NEXT throws_ok(
    'SELECT api.ui_log_events_v1(''[{"type":"ui.click"}]''::jsonb, ''console'')',
    '42501', NULL, 'ui_log_events_v1 denies Portal client_admin on console'
  );

  -- 53: Portal unmapped/unauthorized client user denied on portal
  PERFORM set_config('request.jwt.claim.sub', v_portal_unauth::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_portal_unauth, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    'SELECT api.ui_log_events_v1(''[{"type":"portal.click"}]''::jsonb, ''portal'')',
    '42501', NULL, 'ui_log_events_v1 denies Portal user without shipments.read capability or RBAC permission'
  );

  -- 54: Platform super_admin allowed on console and portal
  PERFORM set_config('request.jwt.claim.sub', v_platform_admin::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_platform_admin, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  v_inserted := api.ui_log_events_v1('[{"type":"platform.audit"}]'::jsonb, 'console')
              + api.ui_log_events_v1('[{"type":"platform.portal"}]'::jsonb, 'portal');
  RETURN NEXT is(v_inserted, 2, 'ui_log_events_v1 allows platform super_admin telemetry on console and portal');

  -- 55: tenant driver cannot inject cross-org scopeId in event metadata
  PERFORM set_config('request.jwt.claim.sub', v_driver_1::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver_1, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format(
      'SELECT api.ui_log_events_v1(%L::jsonb, ''mobile'')',
      jsonb_build_array(jsonb_build_object('type', 'mobile_boot', 'meta', jsonb_build_object('scopeType', 'tenant', 'scopeId', v_org_b)))::text
    ),
    '42501', NULL, 'ui_log_events_v1 blocks cross-organization scopeId injection by tenant user'
  );

  -- 56: Portal client_admin cannot escalate event metadata to tenant scope or another client
  PERFORM set_config('request.jwt.claim.sub', v_client_user::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_client_user, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format(
      'SELECT api.ui_log_events_v1(%L::jsonb, ''portal'')',
      jsonb_build_array(jsonb_build_object('type', 'portal.click', 'meta', jsonb_build_object('scopeType', 'client', 'scopeId', v_client_b)))::text
    ),
    '42501', NULL, 'ui_log_events_v1 blocks cross-client scopeId injection by Portal client_admin'
  );

  -- 57: invalid p_app rejected with 22023
  PERFORM set_config('request.jwt.claim.sub', v_driver_1::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver_1, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    'SELECT api.ui_log_events_v1(''[{"type":"mobile_boot"}]''::jsonb, ''unknown_app'')',
    '22023', NULL, 'ui_log_events_v1 rejects unrecognized app identifier'
  );

  -- 58: batch exceeding 200 events rejected with 22023
  SELECT jsonb_agg(jsonb_build_object('type', 'mobile_boot'))
    INTO v_large_events
    FROM generate_series(1, 201);
  RETURN NEXT throws_ok(
    format('SELECT api.ui_log_events_v1(%L::jsonb, ''mobile'')', v_large_events::text),
    '22023', NULL, 'ui_log_events_v1 rejects batches larger than 200 events'
  );

  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN;
END;
$$;

SELECT * FROM pg_temp.run_role_event_write_access_checks();
SELECT * FROM finish();
ROLLBACK;
