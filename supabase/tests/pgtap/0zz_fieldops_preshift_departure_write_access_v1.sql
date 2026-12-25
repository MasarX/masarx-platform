-- pgTAP: Server-side RBAC, tenant/claim, shift/route/artifact ownership, and
-- actor+request bound idempotency for the 4 FieldOps pre-shift & departure writers:
--   1. submit_fieldops_vehicle_photos_v1
--   2. record_fieldops_cleaning_check_v1
--   3. pass_fieldops_pre_shift_gate_v1
--   4. ui_confirm_route_run_departure_v1

SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(68);

CREATE OR REPLACE FUNCTION pg_temp.test_fieldops_preshift_departure_write_access_v1()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $function$
DECLARE
  v_org_a UUID := gen_random_uuid();
  v_org_b UUID := gen_random_uuid();
  v_branch_a UUID := gen_random_uuid();
  v_branch_b UUID := gen_random_uuid();
  v_client_a UUID := gen_random_uuid();
  v_client_b UUID := gen_random_uuid();

  v_driver_a UUID := gen_random_uuid();
  v_driver_b UUID := gen_random_uuid();
  v_loader_a UUID := gen_random_uuid();
  v_ops_a UUID := gen_random_uuid();
  v_finance_a UUID := gen_random_uuid();
  v_roleless_a UUID := gen_random_uuid();
  v_client_user_a UUID := gen_random_uuid();
  v_driver_org_b UUID := gen_random_uuid();
  v_ops_org_b UUID := gen_random_uuid();

  v_run_a UUID;
  v_run_b UUID;
  v_run_unassigned UUID;
  v_run_org_b UUID;
  v_stop_a UUID;
  v_stop_b UUID;
  v_stop_unassigned UUID;
  v_stop_org_b UUID;
  v_ship_a UUID := gen_random_uuid();
  v_ship_b UUID := gen_random_uuid();
  v_ship_unassigned UUID := gen_random_uuid();
  v_ship_org_b UUID := gen_random_uuid();
  v_shift_a UUID := gen_random_uuid();
  v_shift_b UUID := gen_random_uuid();

  v_a_id TEXT := v_org_a::text || '/kyc/a-id.jpg';
  v_a_license TEXT := v_org_a::text || '/kyc/a-lic.jpg';
  v_a_istimara TEXT := v_org_a::text || '/kyc/a-ist.jpg';
  v_a_front TEXT := v_org_a::text || '/vehicle-photos/a-front.jpg';
  v_a_rear TEXT := v_org_a::text || '/vehicle-photos/a-rear.jpg';
  v_a_rear_alt TEXT := v_org_a::text || '/vehicle-photos/a-rear-alt.jpg';
  v_a_clean TEXT := v_org_a::text || '/cleaning/a-clean.jpg';
  v_a_clean_alt TEXT := v_org_a::text || '/cleaning/a-clean-alt.jpg';
  v_a_hijack TEXT := v_org_a::text || '/cleaning/hijacked-storage.jpg';

  v_b_front TEXT := v_org_a::text || '/vehicle-photos/b-front.jpg';
  v_b_rear TEXT := v_org_a::text || '/vehicle-photos/b-rear.jpg';
  v_b_clean TEXT := v_org_a::text || '/cleaning/b-clean.jpg';

  v_org_b_front TEXT := v_org_b::text || '/vehicle-photos/orgb-front.jpg';
  v_org_b_clean TEXT := v_org_b::text || '/cleaning/orgb-clean.jpg';

  v_key_photos UUID := gen_random_uuid();
  v_key_clean UUID := gen_random_uuid();
  v_key_gate_clear UUID := gen_random_uuid();
  v_key_gate_block UUID := gen_random_uuid();

  v_resp JSONB;
  v_resp2 JSONB;
  v_route RECORD;
  v_policy_version_id UUID := gen_random_uuid();
  v_policy_value JSONB;
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';

  ----------------------------------------------------------------------------
  -- Section 1: Grants & SECURITY INVOKER posture (assertions 1..9)
  ----------------------------------------------------------------------------
  -- 1
  RETURN NEXT ok(
    has_function_privilege('authenticated', 'public.submit_fieldops_vehicle_photos_v1(jsonb,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.submit_fieldops_vehicle_photos_v1(jsonb,uuid)', 'EXECUTE'),
    'public.submit_fieldops_vehicle_photos_v1 grants authenticated and revokes anon'
  );
  -- 2
  RETURN NEXT ok(
    has_function_privilege('authenticated', 'api.submit_fieldops_vehicle_photos_v1(jsonb,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.submit_fieldops_vehicle_photos_v1(jsonb,uuid)', 'EXECUTE'),
    'api.submit_fieldops_vehicle_photos_v1 grants authenticated and revokes anon'
  );
  -- 3
  RETURN NEXT ok(
    has_function_privilege('authenticated', 'public.record_fieldops_cleaning_check_v1(text[],text,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.record_fieldops_cleaning_check_v1(text[],text,uuid)', 'EXECUTE'),
    'public.record_fieldops_cleaning_check_v1 grants authenticated and revokes anon'
  );
  -- 4
  RETURN NEXT ok(
    has_function_privilege('authenticated', 'api.record_fieldops_cleaning_check_v1(text[],text,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.record_fieldops_cleaning_check_v1(text[],text,uuid)', 'EXECUTE'),
    'api.record_fieldops_cleaning_check_v1 grants authenticated and revokes anon'
  );
  -- 5
  RETURN NEXT ok(
    has_function_privilege('authenticated', 'public.pass_fieldops_pre_shift_gate_v1(text,boolean,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.pass_fieldops_pre_shift_gate_v1(text,boolean,uuid)', 'EXECUTE'),
    'public.pass_fieldops_pre_shift_gate_v1 grants authenticated and revokes anon'
  );
  -- 6
  RETURN NEXT ok(
    has_function_privilege('authenticated', 'api.pass_fieldops_pre_shift_gate_v1(text,boolean,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.pass_fieldops_pre_shift_gate_v1(text,boolean,uuid)', 'EXECUTE'),
    'api.pass_fieldops_pre_shift_gate_v1 grants authenticated and revokes anon'
  );
  -- 7
  RETURN NEXT ok(
    has_function_privilege('authenticated', 'public.ui_confirm_route_run_departure_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.ui_confirm_route_run_departure_v1(jsonb)', 'EXECUTE'),
    'public.ui_confirm_route_run_departure_v1 grants authenticated and revokes anon'
  );
  -- 8
  RETURN NEXT ok(
    has_function_privilege('authenticated', 'api.ui_confirm_route_run_departure_v1(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.ui_confirm_route_run_departure_v1(jsonb)', 'EXECUTE')
    AND EXISTS (
      SELECT 1
        FROM pg_proc p
       WHERE p.oid = 'api.ui_confirm_route_run_departure_v1(jsonb)'::regprocedure
         AND p.prosecdef IS FALSE
    ),
    'api.ui_confirm_route_run_departure_v1 is SECURITY INVOKER with authenticated execute and anon revoked'
  );
  -- 9
  RETURN NEXT ok(
    NOT has_function_privilege('anon', 'public.fieldops_actor_owns_evidence_path_v1(uuid,uuid,text)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.fieldops_actor_owns_evidence_path_v1(uuid,uuid,text)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'public.fieldops_actor_owns_evidence_path_v1(uuid,uuid,text)', 'EXECUTE')
    AND EXISTS (
      SELECT 1
        FROM pg_proc p
       WHERE p.oid = 'public.fieldops_actor_owns_evidence_path_v1(uuid,uuid,text)'::regprocedure
         AND p.prosecdef IS FALSE
    ),
    'internal evidence ownership helper is SECURITY INVOKER and revoked from anon, authenticated, and service_role'
  );

  ----------------------------------------------------------------------------
  -- Seed fixtures (Org A + Org B, RBAC roles, routes, scan-out, artifacts)
  ----------------------------------------------------------------------------
  INSERT INTO storage.buckets (id, name, public)
  VALUES ('fieldops-evidence', 'fieldops-evidence', FALSE)
  ON CONFLICT DO NOTHING;

  INSERT INTO public.organizations (id, name, slug)
  VALUES
    (v_org_a, 'FieldOps Write Access Org A', 'fo-wa-a-' || left(v_org_a::text, 8)),
    (v_org_b, 'FieldOps Write Access Org B', 'fo-wa-b-' || left(v_org_b::text, 8));

  INSERT INTO public.branches (id, organization_id, code, name, branch_type, timezone, is_active)
  VALUES
    (v_branch_a, v_org_a, 'fowa-a-' || left(v_branch_a::text, 6), 'Warehouse A', 'warehouse', 'Asia/Riyadh', TRUE),
    (v_branch_b, v_org_b, 'fowa-b-' || left(v_branch_b::text, 6), 'Warehouse B', 'warehouse', 'Asia/Riyadh', TRUE);

  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES
    (v_client_a, v_org_a, 'Client A', 'fowa-ca-' || left(v_client_a::text, 8), 'active'),
    (v_client_b, v_org_b, 'Client B', 'fowa-cb-' || left(v_client_b::text, 8), 'active');

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  VALUES
    (v_driver_a,      v_org_a, 'fowa-da-'   || left(v_driver_a::text, 8)      || '@e.test', 'Driver A',       'driver',    'active', 'tenant', NULL),
    (v_driver_b,      v_org_a, 'fowa-db-'   || left(v_driver_b::text, 8)      || '@e.test', 'Driver B',       'driver',    'active', 'tenant', NULL),
    (v_loader_a,      v_org_a, 'fowa-la-'   || left(v_loader_a::text, 8)      || '@e.test', 'Loader A',       'driver',    'active', 'tenant', NULL),
    (v_ops_a,         v_org_a, 'fowa-oa-'   || left(v_ops_a::text, 8)         || '@e.test', 'Ops A',          'ops_admin', 'active', 'tenant', NULL),
    (v_finance_a,     v_org_a, 'fowa-fa-'   || left(v_finance_a::text, 8)     || '@e.test', 'Finance A',      'ops_admin', 'active', 'tenant', NULL),
    (v_roleless_a,    v_org_a, 'fowa-ra-'   || left(v_roleless_a::text, 8)    || '@e.test', 'Roleless A',     'driver',    'active', 'tenant', NULL),
    (v_client_user_a, v_org_a, 'fowa-cua-'  || left(v_client_user_a::text, 8) || '@e.test', 'Client User A',  'driver',    'active', 'client', v_client_a),
    (v_driver_org_b,  v_org_b, 'fowa-dob-'  || left(v_driver_org_b::text, 8)  || '@e.test', 'Driver Org B',   'driver',    'active', 'tenant', NULL),
    (v_ops_org_b,     v_org_b, 'fowa-oob-'  || left(v_ops_org_b::text, 8)     || '@e.test', 'Ops Org B',      'ops_admin', 'active', 'tenant', NULL);

  PERFORM public.provision_rbac_roles_from_templates_v1(
    v_org_a, ARRAY['driver', 'warehouse_operator', 'ops_admin', 'finance'], v_ops_a
  );
  PERFORM public.provision_rbac_roles_from_templates_v1(
    v_org_b, ARRAY['driver', 'ops_admin'], v_ops_org_b
  );

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT v_org_a, a.user_id, r.id, v_ops_a
    FROM (
      VALUES
        (v_driver_a,      'driver'),
        (v_driver_b,      'driver'),
        (v_loader_a,      'warehouse_operator'),
        (v_ops_a,         'ops_admin'),
        (v_finance_a,     'finance'),
        (v_client_user_a, 'driver')
    ) AS a(user_id, role_key)
    JOIN public.rbac_roles r
      ON r.organization_id = v_org_a
     AND r.key = a.role_key;

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT v_org_b, a.user_id, r.id, v_ops_org_b
    FROM (
      VALUES
        (v_driver_org_b, 'driver'),
        (v_ops_org_b,    'ops_admin')
    ) AS a(user_id, role_key)
    JOIN public.rbac_roles r
      ON r.organization_id = v_org_b
     AND r.key = a.role_key;

  INSERT INTO public.branch_memberships (branch_id, user_id, role_key)
  VALUES (v_branch_a, v_loader_a, 'warehouse_operator');

  -- Tenant mobile_pre_shift_gate_policy for Org A
  v_policy_value := jsonb_build_object(
    'version', 1,
    'photo_cadence_hours', 168,
    'cleaning_cadence_hours', 24,
    'health_attestation', TRUE,
    'required_documents', jsonb_build_array('national_id', 'driving_licence', 'vehicle_registration', 'vehicle_photos'),
    'vehicle_photo_angles', jsonb_build_array('front', 'rear'),
    'cleaning_items', jsonb_build_array(
      jsonb_build_object('id', 'cabin', 'label', 'Cabin'),
      jsonb_build_object('id', 'cargo', 'label', 'Cargo')
    )
  );

  UPDATE public.settings_versions
     SET effective_until = GREATEST(now(), effective_from + interval '1 millisecond')
   WHERE category = 'mobile_pre_shift_gate_policy'
     AND scope_type = 'tenant'
     AND scope_hash = v_org_a
     AND effective_until IS NULL;

  INSERT INTO public.settings_versions (
    id, category, scope_type, scope_id, scope_hash, version, value, schema_version,
    change_reason, approved_at, effective_from, effective_until
  ) VALUES (
    v_policy_version_id, 'mobile_pre_shift_gate_policy', 'tenant', v_org_a, v_org_a, 1,
    v_policy_value, 1, 'pgTAP FieldOps write access policy', now(), now(), NULL
  );

  INSERT INTO public.settings (
    category, scope_type, scope_id, scope_hash, settings_version_id, cached_value, last_updated
  ) VALUES (
    'mobile_pre_shift_gate_policy', 'tenant', v_org_a, v_org_a, v_policy_version_id, v_policy_value, now()
  )
  ON CONFLICT (category, scope_type, scope_hash) DO UPDATE
    SET settings_version_id = EXCLUDED.settings_version_id,
        cached_value = EXCLUDED.cached_value,
        last_updated = EXCLUDED.last_updated;

  -- Shipments & routes (ready for scan-out departure)
  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status)
  VALUES
    (v_ship_a,          v_org_a, v_client_a, 'FOWA-A-'  || left(v_ship_a::text, 8),          'delivery', 'pending'),
    (v_ship_b,          v_org_a, v_client_a, 'FOWA-B-'  || left(v_ship_b::text, 8),          'delivery', 'pending'),
    (v_ship_unassigned, v_org_a, v_client_a, 'FOWA-U-'  || left(v_ship_unassigned::text, 8), 'delivery', 'pending'),
    (v_ship_org_b,      v_org_b, v_client_b, 'FOWA-OB-' || left(v_ship_org_b::text, 8),      'delivery', 'pending');

  SELECT * INTO v_route
    FROM public.create_route_run_v1(jsonb_build_object(
      'organization_id', v_org_a, 'branch_id', v_branch_a,
      'stops', jsonb_build_array(jsonb_build_object('client_id', v_client_a, 'shipment_id', v_ship_a, 'stop_kind', 'delivery', 'sequence_order', 1))
    )) LIMIT 1;
  v_run_a := v_route.route_run_id;
  UPDATE public.route_runs SET driver_user_id = v_driver_a WHERE id = v_run_a;
  SELECT id INTO v_stop_a FROM public.route_stops WHERE route_run_id = v_run_a LIMIT 1;

  -- Seed stale route_run_assignments for v_driver_b on v_run_a (must not bypass driver_user_id ownership)
  INSERT INTO public.route_run_assignments (
    organization_id, route_run_id, assignment_status, assignment_mode, assignment_version,
    driver_user_id, assigned_by_user_id, assigned_at
  ) VALUES (
    v_org_a, v_run_a, 'assigned', 'internal_driver', 1, v_driver_b, v_ops_a, workflow_now()
  );

  SELECT * INTO v_route
    FROM public.create_route_run_v1(jsonb_build_object(
      'organization_id', v_org_a, 'branch_id', v_branch_a,
      'stops', jsonb_build_array(jsonb_build_object('client_id', v_client_a, 'shipment_id', v_ship_b, 'stop_kind', 'delivery', 'sequence_order', 1))
    )) LIMIT 1;
  v_run_b := v_route.route_run_id;
  UPDATE public.route_runs SET driver_user_id = v_driver_b WHERE id = v_run_b;
  SELECT id INTO v_stop_b FROM public.route_stops WHERE route_run_id = v_run_b LIMIT 1;

  SELECT * INTO v_route
    FROM public.create_route_run_v1(jsonb_build_object(
      'organization_id', v_org_a, 'branch_id', v_branch_a,
      'stops', jsonb_build_array(jsonb_build_object('client_id', v_client_a, 'shipment_id', v_ship_unassigned, 'stop_kind', 'delivery', 'sequence_order', 1))
    )) LIMIT 1;
  v_run_unassigned := v_route.route_run_id;
  SELECT id INTO v_stop_unassigned FROM public.route_stops WHERE route_run_id = v_run_unassigned LIMIT 1;

  SELECT * INTO v_route
    FROM public.create_route_run_v1(jsonb_build_object(
      'organization_id', v_org_b, 'branch_id', v_branch_b,
      'stops', jsonb_build_array(jsonb_build_object('client_id', v_client_b, 'shipment_id', v_ship_org_b, 'stop_kind', 'delivery', 'sequence_order', 1))
    )) LIMIT 1;
  v_run_org_b := v_route.route_run_id;
  UPDATE public.route_runs SET driver_user_id = v_driver_org_b WHERE id = v_run_org_b;
  SELECT id INTO v_stop_org_b FROM public.route_stops WHERE route_run_id = v_run_org_b LIMIT 1;

  -- Load scans so all routes are scan-out ready for departure confirmation
  INSERT INTO public.scan_events (
    organization_id, actor_user_id, route_run_id, route_stop_id, branch_id,
    client_id, shipment_id, scan_type, barcode, captured_at
  ) VALUES
    (v_org_a, v_driver_a,     v_run_a,          v_stop_a,          v_branch_a, v_client_a, v_ship_a,          'load', 'FOWA-LD-A',  now()),
    (v_org_a, v_driver_b,     v_run_b,          v_stop_b,          v_branch_a, v_client_a, v_ship_b,          'load', 'FOWA-LD-B',  now()),
    (v_org_a, v_ops_a,        v_run_unassigned, v_stop_unassigned, v_branch_a, v_client_a, v_ship_unassigned, 'load', 'FOWA-LD-U',  now()),
    (v_org_b, v_driver_org_b, v_run_org_b,      v_stop_org_b,      v_branch_b, v_client_b, v_ship_org_b,      'load', 'FOWA-LD-OB', now());

  -- Open driver_shift ops_sessions for Driver A and Driver B
  INSERT INTO public.ops_sessions (id, organization_id, session_type, status, branch_id, actor_user_id)
  VALUES
    (v_shift_a, v_org_a, 'driver_shift', 'open', v_branch_a, v_driver_a),
    (v_shift_b, v_org_a, 'driver_shift', 'open', v_branch_a, v_driver_b);

  -- Registered artifacts owned by each driver + one storage.objects owner mismatch fixture
  INSERT INTO public.artifacts (
    organization_id, storage_bucket, storage_key, mime_type, size_bytes, created_by_user_id, source_system
  ) VALUES
    (v_org_a, 'fieldops-evidence', v_a_front,     'image/jpeg', 1024, v_driver_a,     'fieldops_mobile_v2'),
    (v_org_a, 'fieldops-evidence', v_a_rear,      'image/jpeg', 1024, v_driver_a,     'fieldops_mobile_v2'),
    (v_org_a, 'fieldops-evidence', v_a_rear_alt,  'image/jpeg', 1024, v_driver_a,     'fieldops_mobile_v2'),
    (v_org_a, 'fieldops-evidence', v_a_clean,     'image/jpeg', 1024, v_driver_a,     'fieldops_mobile_v2'),
    (v_org_a, 'fieldops-evidence', v_a_clean_alt, 'image/jpeg', 1024, v_driver_a,     'fieldops_mobile_v2'),
    (v_org_a, 'fieldops-evidence', v_a_hijack,    'image/jpeg', 1024, v_driver_a,     'fieldops_mobile_v2'),
    (v_org_a, 'fieldops-evidence', v_b_front,     'image/jpeg', 1024, v_driver_b,     'fieldops_mobile_v2'),
    (v_org_a, 'fieldops-evidence', v_b_rear,      'image/jpeg', 1024, v_driver_b,     'fieldops_mobile_v2'),
    (v_org_a, 'fieldops-evidence', v_b_clean,     'image/jpeg', 1024, v_driver_b,     'fieldops_mobile_v2'),
    (v_org_b, 'fieldops-evidence', v_org_b_front, 'image/jpeg', 1024, v_driver_org_b, 'fieldops_mobile_v2'),
    (v_org_b, 'fieldops-evidence', v_org_b_clean, 'image/jpeg', 1024, v_driver_org_b, 'fieldops_mobile_v2');

  INSERT INTO storage.objects (bucket_id, name, owner, metadata)
  VALUES ('fieldops-evidence', v_a_hijack, v_driver_b, '{"mimetype":"image/jpeg"}'::jsonb);

  -- Driver A's onboarding writers require both registration and Storage ownership.
  WITH kyc_artifacts AS (
    INSERT INTO public.artifacts (
      organization_id, storage_bucket, storage_key, created_by_user_id, source_system, metadata
    )
    SELECT v_org_a, 'fieldops-evidence', evidence.path, v_driver_a, 'fieldops_mobile_v2', evidence.metadata
    FROM (VALUES
      (v_a_id,       '{"artifact_kind":"identity","doc_key":"idDoc"}'::jsonb),
      (v_a_license,  '{"artifact_kind":"identity","doc_key":"licenseDoc"}'::jsonb),
      (v_a_istimara, '{"artifact_kind":"identity","document_type":"istimara"}'::jsonb)
    ) AS evidence(path, metadata)
    RETURNING storage_bucket, storage_key, created_by_user_id
  )
  INSERT INTO storage.objects (bucket_id, name, owner)
  SELECT storage_bucket, storage_key, created_by_user_id FROM kyc_artifacts;

  ----------------------------------------------------------------------------
  -- Section 2: Unauthenticated / no auth.uid() denied (assertions 10..13)
  ----------------------------------------------------------------------------
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claim.sub', '', TRUE);
  PERFORM set_config('request.jwt.claim.role', 'anon', TRUE);
  PERFORM set_config('request.jwt.claims', '{}', TRUE);

  -- 10
  RETURN NEXT throws_ok(
    format($q$ SELECT api.submit_fieldops_vehicle_photos_v1(%L::jsonb, gen_random_uuid()) $q$,
      jsonb_build_object('front', v_a_front, 'rear', v_a_rear)::text),
    '42501', NULL, 'unauthenticated submit_fieldops_vehicle_photos_v1 denied'
  );
  -- 11
  RETURN NEXT throws_ok(
    format($q$ SELECT api.record_fieldops_cleaning_check_v1(ARRAY['cabin','cargo'], %L, gen_random_uuid()) $q$, v_a_clean),
    '42501', NULL, 'unauthenticated record_fieldops_cleaning_check_v1 denied'
  );
  -- 12
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v1(%L, FALSE, gen_random_uuid()) $q$, v_run_a::text),
    '42501', NULL, 'unauthenticated pass_fieldops_pre_shift_gate_v1 denied'
  );
  -- 13
  RETURN NEXT throws_ok(
    format($q$ SELECT api.ui_confirm_route_run_departure_v1(jsonb_build_object('route_run_id', %L)) $q$, v_run_a::text),
    '42501', NULL, 'unauthenticated ui_confirm_route_run_departure_v1 denied'
  );

  ----------------------------------------------------------------------------
  -- Section 3: Unauthorized roles & scopes denied (assertions 14..33)
  ----------------------------------------------------------------------------

  -- 3a) Finance user (lacks tasks.complete & routes.* despite ops_admin user_type)
  PERFORM set_config('request.jwt.claim.sub', v_finance_a::text, TRUE);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_finance_a::text, 'role', 'authenticated')::text, TRUE);

  -- 14
  RETURN NEXT throws_ok(
    format($q$ SELECT api.submit_fieldops_vehicle_photos_v1(%L::jsonb, gen_random_uuid()) $q$,
      jsonb_build_object('front', v_a_front, 'rear', v_a_rear)::text),
    '42501', NULL, 'finance role denied submit_fieldops_vehicle_photos_v1'
  );
  -- 15
  RETURN NEXT throws_ok(
    format($q$ SELECT api.record_fieldops_cleaning_check_v1(ARRAY['cabin','cargo'], %L, gen_random_uuid()) $q$, v_a_clean),
    '42501', NULL, 'finance role denied record_fieldops_cleaning_check_v1'
  );
  -- 16
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v1(%L, FALSE, gen_random_uuid()) $q$, v_run_a::text),
    '42501', NULL, 'finance role denied pass_fieldops_pre_shift_gate_v1'
  );
  -- 17
  RETURN NEXT throws_ok(
    format($q$ SELECT api.ui_confirm_route_run_departure_v1(jsonb_build_object('route_run_id', %L)) $q$, v_run_a::text),
    '42501', NULL, 'finance role denied ui_confirm_route_run_departure_v1'
  );

  -- 3b) Roleless user (user_type=driver but zero RBAC assignments)
  PERFORM set_config('request.jwt.claim.sub', v_roleless_a::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_roleless_a::text, 'role', 'authenticated')::text, TRUE);

  -- 18
  RETURN NEXT throws_ok(
    format($q$ SELECT api.submit_fieldops_vehicle_photos_v1(%L::jsonb, gen_random_uuid()) $q$,
      jsonb_build_object('front', v_a_front, 'rear', v_a_rear)::text),
    '42501', NULL, 'roleless user denied submit_fieldops_vehicle_photos_v1'
  );
  -- 19
  RETURN NEXT throws_ok(
    format($q$ SELECT api.record_fieldops_cleaning_check_v1(ARRAY['cabin','cargo'], %L, gen_random_uuid()) $q$, v_a_clean),
    '42501', NULL, 'roleless user denied record_fieldops_cleaning_check_v1'
  );
  -- 20
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v1(%L, FALSE, gen_random_uuid()) $q$, v_run_a::text),
    '42501', NULL, 'roleless user denied pass_fieldops_pre_shift_gate_v1'
  );
  -- 21
  RETURN NEXT throws_ok(
    format($q$ SELECT api.ui_confirm_route_run_departure_v1(jsonb_build_object('route_run_id', %L)) $q$, v_run_a::text),
    '42501', NULL, 'roleless user denied ui_confirm_route_run_departure_v1'
  );

  -- 3c) Warehouse loader at same warehouse (has tasks.complete + route_execution_manifest.load, lacks routes.read/write)
  PERFORM set_config('request.jwt.claim.sub', v_loader_a::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_loader_a::text, 'role', 'authenticated')::text, TRUE);

  -- 22
  RETURN NEXT throws_ok(
    format($q$ SELECT api.submit_fieldops_vehicle_photos_v1(%L::jsonb, gen_random_uuid()) $q$,
      jsonb_build_object('front', v_a_front, 'rear', v_a_rear)::text),
    '42501', NULL, 'warehouse loader denied submit_fieldops_vehicle_photos_v1'
  );
  -- 23
  RETURN NEXT throws_ok(
    format($q$ SELECT api.record_fieldops_cleaning_check_v1(ARRAY['cabin','cargo'], %L, gen_random_uuid()) $q$, v_a_clean),
    '42501', NULL, 'warehouse loader denied record_fieldops_cleaning_check_v1'
  );
  -- 24
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v1(%L, FALSE, gen_random_uuid()) $q$, v_run_a::text),
    '42501', NULL, 'warehouse loader denied pass_fieldops_pre_shift_gate_v1'
  );
  -- 25
  RETURN NEXT throws_ok(
    format($q$ SELECT api.ui_confirm_route_run_departure_v1(jsonb_build_object('route_run_id', %L)) $q$, v_run_a::text),
    '42501', NULL, 'warehouse loader denied ui_confirm_route_run_departure_v1 even at own warehouse'
  );

  -- 3d) Client-scoped user (non-tenant access_scope_type)
  PERFORM set_config('request.jwt.claim.sub', v_client_user_a::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_client_user_a::text, 'role', 'authenticated')::text, TRUE);

  -- 26
  RETURN NEXT throws_ok(
    format($q$ SELECT api.submit_fieldops_vehicle_photos_v1(%L::jsonb, gen_random_uuid()) $q$,
      jsonb_build_object('front', v_a_front, 'rear', v_a_rear)::text),
    '42501', NULL, 'client-scoped user denied submit_fieldops_vehicle_photos_v1'
  );
  -- 27
  RETURN NEXT throws_ok(
    format($q$ SELECT api.record_fieldops_cleaning_check_v1(ARRAY['cabin','cargo'], %L, gen_random_uuid()) $q$, v_a_clean),
    '42501', NULL, 'client-scoped user denied record_fieldops_cleaning_check_v1'
  );
  -- 28
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v1(%L, FALSE, gen_random_uuid()) $q$, v_run_a::text),
    '42501', NULL, 'client-scoped user denied pass_fieldops_pre_shift_gate_v1'
  );
  -- 29
  RETURN NEXT throws_ok(
    format($q$ SELECT api.ui_confirm_route_run_departure_v1(jsonb_build_object('route_run_id', %L)) $q$, v_run_a::text),
    '42501', NULL, 'client-scoped user denied ui_confirm_route_run_departure_v1'
  );

  -- 3e) Cross-org JWT organization_id claim mismatch
  PERFORM set_config('request.jwt.claim.sub', v_driver_a::text, TRUE);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_driver_a::text, 'role', 'authenticated', 'organization_id', v_org_b::text)::text,
    TRUE
  );

  -- 30
  RETURN NEXT throws_ok(
    format($q$ SELECT api.submit_fieldops_vehicle_photos_v1(%L::jsonb, gen_random_uuid()) $q$,
      jsonb_build_object('front', v_a_front, 'rear', v_a_rear)::text),
    '42501', NULL, 'JWT org claim mismatch denied submit_fieldops_vehicle_photos_v1'
  );
  -- 31
  RETURN NEXT throws_ok(
    format($q$ SELECT api.record_fieldops_cleaning_check_v1(ARRAY['cabin','cargo'], %L, gen_random_uuid()) $q$, v_a_clean),
    '42501', NULL, 'JWT org claim mismatch denied record_fieldops_cleaning_check_v1'
  );
  -- 32
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v1(%L, FALSE, gen_random_uuid()) $q$, v_run_a::text),
    '42501', NULL, 'JWT org claim mismatch denied pass_fieldops_pre_shift_gate_v1'
  );
  -- 33
  RETURN NEXT throws_ok(
    format($q$ SELECT api.ui_confirm_route_run_departure_v1(jsonb_build_object('route_run_id', %L)) $q$, v_run_a::text),
    '42501', NULL, 'JWT org claim mismatch denied ui_confirm_route_run_departure_v1'
  );

  ----------------------------------------------------------------------------
  -- Section 4: Artifact ownership & idempotency on vehicle photos & cleaning
  -- (assertions 34..49)
  ----------------------------------------------------------------------------
  PERFORM set_config('request.jwt.claim.sub', v_driver_a::text, TRUE);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_driver_a::text, 'role', 'authenticated', 'organization_id', v_org_a::text)::text,
    TRUE
  );

  -- 34: unregistered path on vehicle photos
  RETURN NEXT throws_ok(
    format($q$ SELECT api.submit_fieldops_vehicle_photos_v1(%L::jsonb, gen_random_uuid()) $q$,
      jsonb_build_object('front', v_org_a::text || '/vehicle-photos/unregistered.jpg', 'rear', v_a_rear)::text),
    '42501', NULL, 'submit_fieldops_vehicle_photos_v1 denies unregistered storage key'
  );
  -- 35: unregistered path on cleaning
  RETURN NEXT throws_ok(
    format($q$ SELECT api.record_fieldops_cleaning_check_v1(ARRAY['cabin','cargo'], %L, gen_random_uuid()) $q$,
      v_org_a::text || '/cleaning/unregistered.jpg'),
    '42501', NULL, 'record_fieldops_cleaning_check_v1 denies unregistered storage key'
  );
  -- 36: path traversal on cleaning
  RETURN NEXT throws_ok(
    format($q$ SELECT api.record_fieldops_cleaning_check_v1(ARRAY['cabin','cargo'], %L, gen_random_uuid()) $q$,
      v_org_a::text || '/../escape.jpg'),
    '42501', NULL, 'record_fieldops_cleaning_check_v1 denies path traversal key'
  );
  -- 37: other driver artifact on vehicle photos
  RETURN NEXT throws_ok(
    format($q$ SELECT api.submit_fieldops_vehicle_photos_v1(%L::jsonb, gen_random_uuid()) $q$,
      jsonb_build_object('front', v_b_front, 'rear', v_a_rear)::text),
    '42501', NULL, 'submit_fieldops_vehicle_photos_v1 denies another driver artifact'
  );
  -- 38: other driver artifact on cleaning
  RETURN NEXT throws_ok(
    format($q$ SELECT api.record_fieldops_cleaning_check_v1(ARRAY['cabin','cargo'], %L, gen_random_uuid()) $q$, v_b_clean),
    '42501', NULL, 'record_fieldops_cleaning_check_v1 denies another driver artifact'
  );
  -- 39: cross-org artifact on vehicle photos
  RETURN NEXT throws_ok(
    format($q$ SELECT api.submit_fieldops_vehicle_photos_v1(%L::jsonb, gen_random_uuid()) $q$,
      jsonb_build_object('front', v_org_b_front, 'rear', v_a_rear)::text),
    '42501', NULL, 'submit_fieldops_vehicle_photos_v1 denies cross-org artifact'
  );
  -- 40: cross-org artifact on cleaning
  RETURN NEXT throws_ok(
    format($q$ SELECT api.record_fieldops_cleaning_check_v1(ARRAY['cabin','cargo'], %L, gen_random_uuid()) $q$, v_org_b_clean),
    '42501', NULL, 'record_fieldops_cleaning_check_v1 denies cross-org artifact'
  );
  -- 41: storage.objects owner mismatch denied even with artifact row
  RETURN NEXT throws_ok(
    format($q$ SELECT api.record_fieldops_cleaning_check_v1(ARRAY['cabin','cargo'], %L, gen_random_uuid()) $q$, v_a_hijack),
    '42501', NULL, 'record_fieldops_cleaning_check_v1 denies storage object owned by another user'
  );

  -- Seed Driver A onboarding docs + vehicle so pre-shift clearance can run in Section 5
  PERFORM public.submit_fieldops_kyc_doc_v1('idDoc', v_a_id, gen_random_uuid());
  PERFORM public.submit_fieldops_kyc_doc_v1('licenseDoc', v_a_license, gen_random_uuid());
  PERFORM public.submit_fieldops_kyc_vehicle_v1('KSA-1234', 'VIN12345678', '2026', 'Hiace', v_a_istimara, gen_random_uuid());

  -- 42: Driver A happy path vehicle photos
  v_resp := api.submit_fieldops_vehicle_photos_v1(
    jsonb_build_object('front', v_a_front, 'rear', v_a_rear),
    v_key_photos
  );
  RETURN NEXT ok(
    (v_resp->>'ok')::boolean AND (v_resp->>'state') = 'submitted',
    'authorized driver submits owned vehicle photos'
  );

  -- 43: Driver A happy path cleaning check
  v_resp2 := api.record_fieldops_cleaning_check_v1(
    ARRAY['cabin', 'cargo'], v_a_clean, v_key_clean
  );
  RETURN NEXT ok(
    (v_resp2->>'ok')::boolean AND (v_resp2->>'state') = 'attested',
    'authorized driver records cleaning check with owned photo artifact'
  );

  -- 44: Exact replay vehicle photos
  RETURN NEXT ok(
    (api.submit_fieldops_vehicle_photos_v1(
      jsonb_build_object('front', v_a_front, 'rear', v_a_rear), v_key_photos
    )->>'state') = 'replayed'
    AND (api.submit_fieldops_vehicle_photos_v1(
      jsonb_build_object('front', v_a_front, 'rear', v_a_rear), v_key_photos
    )->>'decision_log_id') = (v_resp->>'decision_log_id'),
    'same driver + same key + same angle_paths replays vehicle photos'
  );

  -- 45: Exact replay cleaning check
  RETURN NEXT ok(
    (api.record_fieldops_cleaning_check_v1(
      ARRAY['cabin', 'cargo'], v_a_clean, v_key_clean
    )->>'state') = 'replayed'
    AND (api.record_fieldops_cleaning_check_v1(
      ARRAY['cabin', 'cargo'], v_a_clean, v_key_clean
    )->>'decision_log_id') = (v_resp2->>'decision_log_id'),
    'same driver + same key + same payload replays cleaning check'
  );

  -- 46: Same driver + same key + different vehicle photo payload -> 23505
  RETURN NEXT throws_ok(
    format($q$ SELECT api.submit_fieldops_vehicle_photos_v1(%L::jsonb, %L::uuid) $q$,
      jsonb_build_object('front', v_a_front, 'rear', v_a_rear_alt)::text, v_key_photos::text),
    '23505', NULL, 'submit_fieldops_vehicle_photos_v1 rejects payload mismatch on reused key'
  );

  -- 47: Same driver + same key + different cleaning photo path -> 23505
  RETURN NEXT throws_ok(
    format($q$ SELECT api.record_fieldops_cleaning_check_v1(ARRAY['cabin','cargo'], %L, %L::uuid) $q$,
      v_a_clean_alt, v_key_clean::text),
    '23505', NULL, 'record_fieldops_cleaning_check_v1 rejects payload mismatch on reused key'
  );

  -- 48 & 49: Different driver reusing Driver A idempotency keys -> 23505
  PERFORM set_config('request.jwt.claim.sub', v_driver_b::text, TRUE);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_driver_b::text, 'role', 'authenticated', 'organization_id', v_org_a::text)::text,
    TRUE
  );

  -- 48
  RETURN NEXT throws_ok(
    format($q$ SELECT api.submit_fieldops_vehicle_photos_v1(%L::jsonb, %L::uuid) $q$,
      jsonb_build_object('front', v_b_front, 'rear', v_b_rear)::text, v_key_photos::text),
    '23505', NULL, 'submit_fieldops_vehicle_photos_v1 rejects cross-actor idempotency key reuse'
  );
  -- 49
  RETURN NEXT throws_ok(
    format($q$ SELECT api.record_fieldops_cleaning_check_v1(ARRAY['cabin','cargo'], %L, %L::uuid) $q$,
      v_b_clean, v_key_clean::text),
    '23505', NULL, 'record_fieldops_cleaning_check_v1 rejects cross-actor idempotency key reuse'
  );

  ----------------------------------------------------------------------------
  -- Section 5: Shift/route ownership & idempotency on pass_fieldops_pre_shift_gate_v1
  -- (assertions 50..60)
  ----------------------------------------------------------------------------
  PERFORM set_config('request.jwt.claim.sub', v_driver_a::text, TRUE);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_driver_a::text, 'role', 'authenticated', 'organization_id', v_org_a::text)::text,
    TRUE
  );

  -- 50: non-UUID arbitrary shift_id denied
  RETURN NEXT throws_ok(
    $q$ SELECT api.pass_fieldops_pre_shift_gate_v1('ARBITRARY-SHIFT', FALSE, gen_random_uuid()) $q$,
    '42501', NULL, 'pass_fieldops_pre_shift_gate_v1 denies non-UUID arbitrary shift_id'
  );
  -- 51: unassigned route denied
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v1(%L, FALSE, gen_random_uuid()) $q$, v_run_unassigned::text),
    '42501', NULL, 'pass_fieldops_pre_shift_gate_v1 denies unassigned route'
  );
  -- 52: other driver route denied
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v1(%L, FALSE, gen_random_uuid()) $q$, v_run_b::text),
    '42501', NULL, 'pass_fieldops_pre_shift_gate_v1 denies another driver route'
  );
  -- 53: cross-org route denied
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v1(%L, FALSE, gen_random_uuid()) $q$, v_run_org_b::text),
    '42501', NULL, 'pass_fieldops_pre_shift_gate_v1 denies cross-org route'
  );

  -- 54: Driver B denied on v_run_a even with stale route_run_assignments row
  PERFORM set_config('request.jwt.claim.sub', v_driver_b::text, TRUE);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_driver_b::text, 'role', 'authenticated', 'organization_id', v_org_a::text)::text,
    TRUE
  );
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v1(%L, FALSE, gen_random_uuid()) $q$, v_run_a::text),
    '42501', NULL, 'pass_fieldops_pre_shift_gate_v1 denies other driver despite stale route_run_assignments'
  );

  -- 55: Dispatcher (ops_admin) denied on driver-assigned route
  PERFORM set_config('request.jwt.claim.sub', v_ops_a::text, TRUE);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_ops_a::text, 'role', 'authenticated', 'organization_id', v_org_a::text)::text,
    TRUE
  );
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v1(%L, FALSE, gen_random_uuid()) $q$, v_run_a::text),
    '42501', NULL, 'pass_fieldops_pre_shift_gate_v1 denies non-assigned dispatcher on driver route'
  );

  -- 56: Driver A clears own assigned route v_run_a
  PERFORM set_config('request.jwt.claim.sub', v_driver_a::text, TRUE);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_driver_a::text, 'role', 'authenticated', 'organization_id', v_org_a::text)::text,
    TRUE
  );
  v_resp := api.pass_fieldops_pre_shift_gate_v1(v_run_a::text, TRUE, v_key_gate_clear);
  RETURN NEXT ok(
    (v_resp->>'ok')::boolean AND (v_resp->>'state') = 'cleared',
    'assigned driver clears pre-shift gate for own assigned route'
  );

  -- 57: Driver A records blocked health gate on own open driver_shift ops_session
  v_resp2 := api.pass_fieldops_pre_shift_gate_v1(v_shift_a::text, FALSE, v_key_gate_block);
  RETURN NEXT ok(
    (v_resp2->>'ok')::boolean AND (v_resp2->>'state') = 'blocked',
    'driver records blocked pre-shift gate for own open driver_shift ops_session'
  );

  -- 58: Exact replay on pre-shift gate key
  RETURN NEXT ok(
    (api.pass_fieldops_pre_shift_gate_v1(v_run_a::text, TRUE, v_key_gate_clear)->>'state') = 'replayed'
    AND (api.pass_fieldops_pre_shift_gate_v1(v_run_a::text, TRUE, v_key_gate_clear)->>'decision_log_id') = (v_resp->>'decision_log_id'),
    'same driver + same key + same shift/health replays pre-shift gate'
  );

  -- 59: Reusing blocked key with health_ok=TRUE -> 23505
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v1(%L, TRUE, %L::uuid) $q$, v_shift_a::text, v_key_gate_block::text),
    '23505', NULL, 'pass_fieldops_pre_shift_gate_v1 rejects health_ok mismatch on reused key'
  );

  -- 60: Different driver reusing Driver A pre-shift key -> 23505
  PERFORM set_config('request.jwt.claim.sub', v_driver_b::text, TRUE);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_driver_b::text, 'role', 'authenticated', 'organization_id', v_org_a::text)::text,
    TRUE
  );
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v1(%L, FALSE, %L::uuid) $q$, v_run_b::text, v_key_gate_clear::text),
    '23505', NULL, 'pass_fieldops_pre_shift_gate_v1 rejects cross-actor idempotency key reuse'
  );

  ----------------------------------------------------------------------------
  -- Section 6: Route/tenant/ops_session ownership on ui_confirm_route_run_departure_v1
  -- (assertions 61..68)
  ----------------------------------------------------------------------------

  -- 61: Driver B denied on v_run_a despite stale route_run_assignments
  RETURN NEXT throws_ok(
    format($q$ SELECT api.ui_confirm_route_run_departure_v1(jsonb_build_object('route_run_id', %L)) $q$, v_run_a::text),
    '42501', NULL, 'ui_confirm_route_run_departure_v1 denies non-owning driver despite stale assignment'
  );

  -- Switch to Driver A
  PERFORM set_config('request.jwt.claim.sub', v_driver_a::text, TRUE);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_driver_a::text, 'role', 'authenticated', 'organization_id', v_org_a::text)::text,
    TRUE
  );

  -- 62: Driver A denied on unassigned route
  RETURN NEXT throws_ok(
    format($q$ SELECT api.ui_confirm_route_run_departure_v1(jsonb_build_object('route_run_id', %L)) $q$, v_run_unassigned::text),
    '42501', NULL, 'ui_confirm_route_run_departure_v1 denies driver on unassigned route'
  );

  -- 63: Driver A denied on cross-org route
  RETURN NEXT throws_ok(
    format($q$ SELECT api.ui_confirm_route_run_departure_v1(jsonb_build_object('route_run_id', %L)) $q$, v_run_org_b::text),
    '42501', NULL, 'ui_confirm_route_run_departure_v1 denies driver on cross-org route'
  );

  -- 64: Cross-org dispatcher denied on Org A route
  PERFORM set_config('request.jwt.claim.sub', v_ops_org_b::text, TRUE);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_ops_org_b::text, 'role', 'authenticated', 'organization_id', v_org_b::text)::text,
    TRUE
  );
  RETURN NEXT throws_ok(
    format($q$ SELECT api.ui_confirm_route_run_departure_v1(jsonb_build_object('route_run_id', %L)) $q$, v_run_a::text),
    '42501', NULL, 'ui_confirm_route_run_departure_v1 denies cross-org dispatcher'
  );

  -- Switch back to Driver A
  PERFORM set_config('request.jwt.claim.sub', v_driver_a::text, TRUE);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_driver_a::text, 'role', 'authenticated', 'organization_id', v_org_a::text)::text,
    TRUE
  );

  -- 65: Driver A denied passing Driver B ops_session_id
  RETURN NEXT throws_ok(
    format(
      $q$ SELECT api.ui_confirm_route_run_departure_v1(jsonb_build_object('route_run_id', %L, 'ops_session_id', %L)) $q$,
      v_run_a::text, v_shift_b::text
    ),
    '42501', NULL, 'ui_confirm_route_run_departure_v1 denies driver using another driver ops_session_id'
  );

  -- 66: Assigned Driver A confirms departure on own route with own ops_session_id
  v_resp := api.ui_confirm_route_run_departure_v1(
    jsonb_build_object('route_run_id', v_run_a, 'ops_session_id', v_shift_a)
  );
  RETURN NEXT ok(
    (v_resp->>'status') = 'in_progress'
    AND NULLIF(v_resp#>>'{route_departure,confirmed_at}', '') IS NOT NULL
    AND (v_resp#>>'{route_departure,confirmed_by_user_id}') = v_driver_a::text,
    'assigned driver confirms departure on own route via api wrapper'
  );

  -- Switch to same-org dispatcher Ops A (routes.write + tasks.complete)
  PERFORM set_config('request.jwt.claim.sub', v_ops_a::text, TRUE);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_ops_a::text, 'role', 'authenticated', 'organization_id', v_org_a::text)::text,
    TRUE
  );

  -- 67: Dispatcher confirms departure on unassigned tenant route
  v_resp := api.ui_confirm_route_run_departure_v1(
    jsonb_build_object('route_run_id', v_run_unassigned)
  );
  RETURN NEXT ok(
    (v_resp->>'status') = 'in_progress'
    AND NULLIF(v_resp#>>'{route_departure,confirmed_at}', '') IS NOT NULL,
    'same-org dispatcher with routes.write confirms departure on unassigned route'
  );

  -- 68: Dispatcher confirms departure on driver-assigned tenant route
  v_resp := api.ui_confirm_route_run_departure_v1(
    jsonb_build_object('route_run_id', v_run_b)
  );
  RETURN NEXT ok(
    (v_resp->>'status') = 'in_progress'
    AND NULLIF(v_resp#>>'{route_departure,confirmed_at}', '') IS NOT NULL,
    'same-org dispatcher with routes.write confirms departure on driver-assigned tenant route'
  );

  RETURN;
END;
$function$;

SELECT * FROM pg_temp.test_fieldops_preshift_departure_write_access_v1();

SELECT * FROM finish();

ROLLBACK;
