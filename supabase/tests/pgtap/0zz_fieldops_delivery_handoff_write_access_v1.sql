-- Role, route/warehouse scope, artifact ownership, and idempotency coverage for
-- release_fieldops_hub_pickup_v1, verify_fieldops_otp_v1,
-- submit_fieldops_proof_v1, and submit_fieldops_reassign_v1.
BEGIN;
SET search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(50);

CREATE FUNCTION pg_temp.act_as(p_user UUID, p_org UUID)
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', p_user, 'role', 'authenticated', 'organization_id', p_org)::text,
    true
  );
END;
$$;

CREATE FUNCTION pg_temp.clear_auth()
RETURNS VOID
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
END;
$$;

-- ===========================================================================
-- 1) Privileges and private helper posture (4 assertions)
-- ===========================================================================
SELECT ok(
  NOT has_function_privilege('anon', 'public.release_fieldops_hub_pickup_v1(uuid,text,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'api.release_fieldops_hub_pickup_v1(uuid,text,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.verify_fieldops_otp_v1(text,text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.submit_fieldops_proof_v1(uuid,text,jsonb,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'api.submit_fieldops_proof_v1(uuid,text,jsonb,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.submit_fieldops_reassign_v1(uuid,uuid,text,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'api.submit_fieldops_reassign_v1(uuid,uuid,text,uuid)', 'EXECUTE'),
  'anon has no EXECUTE on any of the four FieldOps writers or their api wrappers'
);

SELECT ok(
  has_function_privilege('authenticated', 'public.release_fieldops_hub_pickup_v1(uuid,text,uuid)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.release_fieldops_hub_pickup_v1(uuid,text,uuid)', 'EXECUTE')
  -- The app signs in through submit_fieldops_auth_otp_v1. Direct access would allow code guesses without a decision record.
  AND NOT has_function_privilege('authenticated', 'public.verify_fieldops_otp_v1(text,text)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.verify_fieldops_otp_v1(text,text)', 'EXECUTE')
  AND has_function_privilege('authenticated', 'public.submit_fieldops_proof_v1(uuid,text,jsonb,uuid)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.submit_fieldops_proof_v1(uuid,text,jsonb,uuid)', 'EXECUTE')
  AND has_function_privilege('authenticated', 'public.submit_fieldops_reassign_v1(uuid,uuid,text,uuid)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.submit_fieldops_reassign_v1(uuid,uuid,text,uuid)', 'EXECUTE'),
  'service_role has EXECUTE on all four functions; authenticated reaches the code verifier only through the sign-in wrapper'
);

SELECT ok(
  (
    SELECT NOT p.prosecdef
    FROM pg_proc p
    WHERE p.oid = 'public.fieldops_proof_artifact_owned_v1(uuid,uuid,uuid,uuid)'::regprocedure
  )
  AND (
    SELECT NOT p.prosecdef
    FROM pg_proc p
    WHERE p.oid = 'public.fieldops_proof_contactless_signature_v1(uuid,uuid,uuid,uuid)'::regprocedure
  ),
  'fieldops proof artifact helpers are SECURITY INVOKER'
);

SELECT ok(
  NOT has_function_privilege('anon', 'public.fieldops_proof_artifact_owned_v1(uuid,uuid,uuid,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.fieldops_proof_artifact_owned_v1(uuid,uuid,uuid,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.fieldops_proof_artifact_owned_v1(uuid,uuid,uuid,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.fieldops_proof_contactless_signature_v1(uuid,uuid,uuid,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.fieldops_proof_contactless_signature_v1(uuid,uuid,uuid,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.fieldops_proof_contactless_signature_v1(uuid,uuid,uuid,uuid)', 'EXECUTE'),
  'fieldops proof artifact helpers are revoked from anon, authenticated, and service_role'
);

-- ===========================================================================
-- 2) Behavioral access, scope, ownership, and idempotency checks (46 assertions)
-- ===========================================================================
CREATE FUNCTION pg_temp.test_fieldops_delivery_handoff_write_access_v1()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $test$
DECLARE
  org_a UUID := gen_random_uuid();
  org_b UUID := gen_random_uuid();
  client_a UUID := gen_random_uuid();
  client_b UUID := gen_random_uuid();
  sender_a UUID := gen_random_uuid();
  sender_b UUID := gen_random_uuid();
  branch_a UUID := gen_random_uuid();
  branch_b UUID := gen_random_uuid();

  driver_a1 UUID := gen_random_uuid();
  driver_a2 UUID := gen_random_uuid();
  driver_a_inactive UUID := gen_random_uuid();
  driver_a_inactive_profile UUID := gen_random_uuid();
  no_perm_driver_a UUID := gen_random_uuid();
  loader_a_assigned UUID := gen_random_uuid();
  loader_a_unassigned UUID := gen_random_uuid();
  dispatcher_a UUID := gen_random_uuid();
  driver_b UUID := gen_random_uuid();

  run_a1 UUID := gen_random_uuid();
  run_a1_refused UUID := gen_random_uuid();
  run_a2 UUID := gen_random_uuid();
  run_no_perm UUID := gen_random_uuid();
  run_b UUID := gen_random_uuid();

  ship_a1 UUID := gen_random_uuid();
  ship_a1_second UUID := gen_random_uuid();
  ship_a1_contactless UUID := gen_random_uuid();
  ship_a1_refused UUID := gen_random_uuid();
  ship_a2 UUID := gen_random_uuid();
  ship_no_perm UUID := gen_random_uuid();
  ship_b UUID := gen_random_uuid();

  stop_a1 UUID := gen_random_uuid();
  stop_a1_second UUID := gen_random_uuid();
  stop_a1_contactless UUID := gen_random_uuid();
  stop_a1_refused UUID := gen_random_uuid();
  stop_a2 UUID := gen_random_uuid();
  stop_no_perm UUID := gen_random_uuid();
  stop_b UUID := gen_random_uuid();

  task_type_a UUID := gen_random_uuid();
  task_a1 UUID := gen_random_uuid();
  task_a1_second UUID := gen_random_uuid();
  task_a1_contactless UUID := gen_random_uuid();
  task_a1_refused UUID := gen_random_uuid();
  task_a2 UUID := gen_random_uuid();
  task_no_perm UUID := gen_random_uuid();

  art_a1_photo UUID := gen_random_uuid();
  art_a1_sig UUID := gen_random_uuid();
  art_a1_other_stop_photo UUID := gen_random_uuid();
  art_a2_for_stop_a1_photo UUID := gen_random_uuid();
  art_a2_for_stop_a1_sig UUID := gen_random_uuid();
  art_a1_spoofed_contactless_photo UUID := gen_random_uuid();
  art_a1_contactless_stop_photo UUID := gen_random_uuid();
  art_contactless_a1 UUID := gen_random_uuid();
  art_contactless_a2 UUID := gen_random_uuid();

  v_idem_proof UUID := gen_random_uuid();
  v_idem_contactless UUID := gen_random_uuid();
  v_idem_reassign UUID := gen_random_uuid();
  v_idem_reassign_refused UUID := gen_random_uuid();
  v_queue_a UUID := gen_random_uuid();
  v_resp JSONB;
  v_resp2 JSONB;
  v_otp_ok BOOLEAN;
  v_policy_version_id UUID;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES
    (org_a, 'FieldOps access A', 'pgt-fo-acc-a-' || left(org_a::text, 8)),
    (org_b, 'FieldOps access B', 'pgt-fo-acc-b-' || left(org_b::text, 8));
  PERFORM set_config('app.organization_onboarding_source', '', true);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type) VALUES
    (driver_a1, org_a, driver_a1 || '@example.test', 'Driver A1', 'fieldops_money_driver', 'active', 'tenant'),
    (driver_a2, org_a, driver_a2 || '@example.test', 'Driver A2', 'driver', 'active', 'tenant'),
    (driver_a_inactive, org_a, driver_a_inactive || '@example.test', 'Driver Inactive', 'driver', 'suspended', 'tenant'),
    (driver_a_inactive_profile, org_a, driver_a_inactive_profile || '@example.test', 'Driver Inactive Profile', 'driver', 'active', 'tenant'),
    (no_perm_driver_a, org_a, no_perm_driver_a || '@example.test', 'No Perm Driver', 'driver', 'active', 'tenant'),
    (loader_a_assigned, org_a, loader_a_assigned || '@example.test', 'Loader Assigned', 'driver', 'active', 'tenant'),
    (loader_a_unassigned, org_a, loader_a_unassigned || '@example.test', 'Loader Unassigned', 'driver', 'active', 'tenant'),
    (dispatcher_a, org_a, dispatcher_a || '@example.test', 'Dispatcher A', 'ops_admin', 'active', 'tenant'),
    (driver_b, org_b, driver_b || '@example.test', 'Driver B', 'driver', 'active', 'tenant');

  INSERT INTO public.driver_profiles (organization_id, user_id, status) VALUES
    (org_a, driver_a1, 'active'),
    (org_a, driver_a2, 'active'),
    (org_a, driver_a_inactive, 'active'),
    (org_a, driver_a_inactive_profile, 'inactive'),
    (org_a, no_perm_driver_a, 'active'),
    (org_b, driver_b, 'active');

  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (client_a, org_a, 'Client A', 'pgt-fo-ca-' || left(client_a::text, 8), 'active'),
    (client_b, org_b, 'Client B', 'pgt-fo-cb-' || left(client_b::text, 8), 'active');

  INSERT INTO public.senders (id, client_id, name, brand_name, auto_provisioned, status) VALUES
    (sender_a, client_a, 'Sender A', 'Sender A', TRUE, 'active'),
    (sender_b, client_b, 'Sender B', 'Sender B', TRUE, 'active');

  PERFORM public.bootstrap_tenant_onboarding_v1(org_a, 'pgtap:fieldops-delivery-handoff-a');
  PERFORM public.bootstrap_tenant_onboarding_v1(org_b, 'pgtap:fieldops-delivery-handoff-b');

  PERFORM public.provision_rbac_roles_from_templates_v1(
    org_a, ARRAY['driver', 'warehouse_operator', 'fleet_manager'], driver_a1
  );
  PERFORM public.provision_rbac_roles_from_templates_v1(
    org_b, ARRAY['driver'], driver_b
  );

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT org_a, u.uid, r.id, driver_a1
  FROM (VALUES
    (driver_a1, 'driver'),
    (driver_a2, 'driver'),
    (loader_a_assigned, 'warehouse_operator'),
    (loader_a_unassigned, 'warehouse_operator'),
    (dispatcher_a, 'fleet_manager'),
    (no_perm_driver_a, 'fleet_manager')
  ) AS u(uid, role_key)
  JOIN public.rbac_roles r
    ON r.organization_id = org_a
   AND r.key = u.role_key
  ON CONFLICT DO NOTHING;

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT org_b, driver_b, r.id, driver_b
  FROM public.rbac_roles r
  WHERE r.organization_id = org_b AND r.key = 'driver'
  ON CONFLICT DO NOTHING;

  INSERT INTO public.branches (id, organization_id, name, code, branch_type, timezone, is_active) VALUES
    (branch_a, org_a, 'Warehouse A', 'pgt-wa-' || left(branch_a::text, 8), 'primary', 'Asia/Riyadh', TRUE),
    (branch_b, org_b, 'Warehouse B', 'pgt-wb-' || left(branch_b::text, 8), 'primary', 'Asia/Riyadh', TRUE);

  INSERT INTO public.branch_memberships (branch_id, user_id, role_key, is_active, effective_from)
  VALUES (branch_a, loader_a_assigned, 'warehouse_operator', TRUE, now())
  ON CONFLICT DO NOTHING;

  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date, planned_start_at) VALUES
    (run_a1, org_a, branch_a, driver_a1, 'in_progress', CURRENT_DATE, now()),
    (run_a1_refused, org_a, branch_a, driver_a1, 'in_progress', CURRENT_DATE, now()),
    (run_a2, org_a, branch_a, driver_a2, 'in_progress', CURRENT_DATE, now()),
    (run_no_perm, org_a, branch_a, no_perm_driver_a, 'in_progress', CURRENT_DATE, now()),
    (run_b, org_b, branch_b, driver_b, 'in_progress', CURRENT_DATE, now());

  -- Seed active assignments for assigned runs and a valid refused assignment
  -- for run_a1_refused where driver_a1 remains named on route_runs.
  INSERT INTO public.route_run_assignments (
    organization_id, route_run_id, driver_user_id, assignment_mode, assignment_status,
    assigned_at, responded_by_user_id, refused_at, refusal_reason
  ) VALUES
    (org_a, run_a1, driver_a1, 'internal_driver', 'assigned', now(), NULL, NULL, NULL),
    (org_a, run_a1_refused, driver_a1, 'internal_driver', 'refused', now(), driver_a1, now(), 'Vehicle unavailable'),
    (org_a, run_a2, driver_a2, 'internal_driver', 'assigned', now(), NULL, NULL, NULL),
    (org_a, run_no_perm, no_perm_driver_a, 'internal_driver', 'assigned', now(), NULL, NULL, NULL),
    (org_b, run_b, driver_b, 'internal_driver', 'assigned', now(), NULL, NULL, NULL);

  INSERT INTO public.shipments (
    id, organization_id, client_id, sender_id, service_type, tracking_number,
    box_count, priority_score, status, status_updated_at
  ) VALUES
    (ship_a1, org_a, client_a, sender_a, 'delivery', 'FOA1-' || left(ship_a1::text, 8), 1, 50, 'pending', now()),
    (ship_a1_second, org_a, client_a, sender_a, 'delivery', 'FOA1S-' || left(ship_a1_second::text, 8), 1, 50, 'pending', now()),
    (ship_a1_contactless, org_a, client_a, sender_a, 'delivery', 'FOA1C-' || left(ship_a1_contactless::text, 8), 1, 50, 'pending', now()),
    (ship_a1_refused, org_a, client_a, sender_a, 'delivery', 'FOA1R-' || left(ship_a1_refused::text, 8), 1, 50, 'pending', now()),
    (ship_a2, org_a, client_a, sender_a, 'delivery', 'FOA2-' || left(ship_a2::text, 8), 1, 50, 'pending', now()),
    (ship_no_perm, org_a, client_a, sender_a, 'delivery', 'FONP-' || left(ship_no_perm::text, 8), 1, 50, 'pending', now()),
    (ship_b, org_b, client_b, sender_b, 'delivery', 'FOB1-' || left(ship_b::text, 8), 1, 50, 'pending', now());

  INSERT INTO public.route_stops (
    id, organization_id, route_run_id, client_id, shipment_id, stop_kind,
    sequence_order, planned_window_start_at, metadata
  ) VALUES
    (stop_a1, org_a, run_a1, client_a, ship_a1, 'delivery', 1, now(), '{"status":"open"}'::jsonb),
    (stop_a1_second, org_a, run_a1, client_a, ship_a1_second, 'delivery', 2, now(), '{"status":"open"}'::jsonb),
    (stop_a1_contactless, org_a, run_a1, client_a, ship_a1_contactless, 'delivery', 3, now(), '{"status":"open"}'::jsonb),
    (stop_a1_refused, org_a, run_a1_refused, client_a, ship_a1_refused, 'delivery', 1, now(), '{"status":"open"}'::jsonb),
    (stop_a2, org_a, run_a2, client_a, ship_a2, 'delivery', 1, now(), '{"status":"open"}'::jsonb),
    (stop_no_perm, org_a, run_no_perm, client_a, ship_no_perm, 'delivery', 1, now(), '{"status":"open"}'::jsonb),
    (stop_b, org_b, run_b, client_b, ship_b, 'delivery', 1, now(), '{"status":"open"}'::jsonb);

  INSERT INTO public.task_types (id, organization_id, key, name, default_priority, default_queue_key, enabled, metadata)
  VALUES (task_type_a, org_a, 'route_stop_execute', 'Route Stop Execute', 50, 'default', TRUE, '{}'::jsonb)
  ON CONFLICT (organization_id, key) DO UPDATE SET name = EXCLUDED.name
  RETURNING id INTO task_type_a;

  INSERT INTO public.tasks (
    id, organization_id, client_id, sender_id, task_type_id, resource_type, resource_id,
    status, priority, queue_key, assigned_to, assigned_at, idempotency_key, metadata
  ) VALUES
    (task_a1, org_a, client_a, sender_a, task_type_a, 'route_stop', stop_a1,
     'open', 50, 'default', driver_a1, now(), 'pgt-dh-a1-' || stop_a1, jsonb_build_object('route_run_id', run_a1)),
    (task_a1_second, org_a, client_a, sender_a, task_type_a, 'route_stop', stop_a1_second,
     'open', 50, 'default', driver_a1, now(), 'pgt-dh-a1s-' || stop_a1_second, jsonb_build_object('route_run_id', run_a1)),
    (task_a1_contactless, org_a, client_a, sender_a, task_type_a, 'route_stop', stop_a1_contactless,
     'open', 50, 'default', driver_a1, now(), 'pgt-dh-a1c-' || stop_a1_contactless, jsonb_build_object('route_run_id', run_a1)),
    (task_a1_refused, org_a, client_a, sender_a, task_type_a, 'route_stop', stop_a1_refused,
     'open', 50, 'default', driver_a1, now(), 'pgt-dh-a1r-' || stop_a1_refused, jsonb_build_object('route_run_id', run_a1_refused)),
    (task_a2, org_a, client_a, sender_a, task_type_a, 'route_stop', stop_a2,
     'open', 50, 'default', driver_a2, now(), 'pgt-dh-a2-' || stop_a2, jsonb_build_object('route_run_id', run_a2)),
    (task_no_perm, org_a, client_a, sender_a, task_type_a, 'route_stop', stop_no_perm,
     'open', 50, 'default', no_perm_driver_a, now(), 'pgt-dh-np-' || stop_no_perm, jsonb_build_object('route_run_id', run_no_perm));

  INSERT INTO public.artifacts (
    id, organization_id, storage_bucket, storage_key, mime_type, size_bytes,
    created_by_user_id, source_system, metadata
  ) VALUES
    (art_a1_photo, org_a, 'fieldops-evidence', org_a || '/pod/' || art_a1_photo || '.jpg', 'image/jpeg', 128,
     driver_a1, 'fieldops_mobile_v2', jsonb_build_object('artifact_kind', 'photo', 'route_stop_id', stop_a1)),
    (art_a1_sig, org_a, 'fieldops-evidence', org_a || '/pod/' || art_a1_sig || '.png', 'image/png', 128,
     driver_a1, 'fieldops_mobile_v2', jsonb_build_object('artifact_kind', 'signature', 'route_stop_id', stop_a1)),
    (art_a1_other_stop_photo, org_a, 'fieldops-evidence', org_a || '/pod/' || art_a1_other_stop_photo || '.jpg', 'image/jpeg', 128,
     driver_a1, 'fieldops_mobile_v2', jsonb_build_object('artifact_kind', 'photo', 'route_stop_id', stop_a1_second)),
    (art_a2_for_stop_a1_photo, org_a, 'fieldops-evidence', org_a || '/pod/' || art_a2_for_stop_a1_photo || '.jpg', 'image/jpeg', 128,
     driver_a2, 'fieldops_mobile_v2', jsonb_build_object('artifact_kind', 'photo', 'route_stop_id', stop_a1)),
    (art_a2_for_stop_a1_sig, org_a, 'fieldops-evidence', org_a || '/pod/' || art_a2_for_stop_a1_sig || '.png', 'image/png', 128,
     driver_a2, 'fieldops_mobile_v2', jsonb_build_object('artifact_kind', 'signature', 'route_stop_id', stop_a1)),
    (art_a1_spoofed_contactless_photo, org_a, 'fieldops-evidence', org_a || '/pod/' || art_a1_spoofed_contactless_photo || '.jpg', 'image/jpeg', 128,
     driver_a1, 'contactless_pod', jsonb_build_object('artifact_kind', 'photo', 'route_stop_id', stop_a1_contactless)),
    (art_a1_contactless_stop_photo, org_a, 'fieldops-evidence', org_a || '/pod/' || art_a1_contactless_stop_photo || '.jpg', 'image/jpeg', 128,
     driver_a1, 'fieldops_mobile_v2', jsonb_build_object('artifact_kind', 'photo', 'route_stop_id', stop_a1_contactless)),
    (art_contactless_a1, org_a, 'fieldops-evidence', org_a || '/' || task_a1_contactless || '/customer-signature-1.png', 'image/png', 128,
     NULL, 'contactless_pod', jsonb_build_object('file_name', 'customer-signature.png')),
    (art_contactless_a2, org_a, 'fieldops-evidence', org_a || '/' || task_a2 || '/customer-signature-2.png', 'image/png', 128,
     NULL, 'contactless_pod', jsonb_build_object('file_name', 'customer-signature.png'));

  INSERT INTO public.contactless_pod_submissions (
    token_digest, organization_id, task_id, issued_by, expires_at, submitted_at, signature_artifact_id
  ) VALUES
    (extensions.digest(gen_random_uuid()::text, 'sha256'), org_a, task_a1_contactless, driver_a1,
     now() + interval '15 minutes', now(), art_contactless_a1),
    (extensions.digest(gen_random_uuid()::text, 'sha256'), org_a, task_a2, driver_a2,
     now() + interval '15 minutes', now(), art_contactless_a2);

  -- Onboarding gives each tenant its own fail-closed copy of the policy. Replace
  -- only org_a's copy with a test code.
  UPDATE public.settings_versions
     SET effective_until = GREATEST(clock_timestamp(), effective_from + interval '1 millisecond')
   WHERE category = 'mobile_auth_policy' AND scope_type = 'tenant' AND scope_id = org_a AND effective_until IS NULL;
  INSERT INTO public.settings_versions (
    category, scope_type, scope_id, scope_hash, version, value, approved_at, effective_from
  ) VALUES (
    'mobile_auth_policy', 'tenant', org_a, org_a,
    (SELECT COALESCE(max(sv.version), 0) + 1 FROM public.settings_versions sv
      WHERE sv.category = 'mobile_auth_policy' AND sv.scope_type = 'tenant' AND sv.scope_id = org_a),
    jsonb_build_object('provider', 'test', 'test_otp', '741852', 'edge_fn_name', NULL),
    now(), now()
  ) RETURNING id INTO v_policy_version_id;
  INSERT INTO public.settings (
    category, scope_type, scope_id, scope_hash, settings_version_id, cached_value, last_updated
  )
  SELECT sv.category, sv.scope_type, sv.scope_id, sv.scope_hash, sv.id, sv.value, now()
  FROM public.settings_versions sv
  WHERE sv.id = v_policy_version_id
  ON CONFLICT (category, scope_type, scope_hash) DO UPDATE
    SET settings_version_id = EXCLUDED.settings_version_id,
        cached_value = EXCLUDED.cached_value,
        last_updated = EXCLUDED.last_updated;

  -- =========================================================================
  -- A) release_fieldops_hub_pickup_v1 (7 assertions)
  -- =========================================================================
  PERFORM pg_temp.clear_auth();
  RETURN NEXT throws_ok(
    format('SELECT public.release_fieldops_hub_pickup_v1(%L::uuid, %L, %L::uuid)', v_queue_a, '123456', gen_random_uuid()),
    '42501', 'release_fieldops_hub_pickup_v1 requires authenticated user',
    'hub pickup release denies unauthenticated caller'
  );

  PERFORM pg_temp.act_as(dispatcher_a, org_a);
  RETURN NEXT throws_ok(
    format('SELECT public.release_fieldops_hub_pickup_v1(%L::uuid, %L, %L::uuid)', v_queue_a, '123456', gen_random_uuid()),
    '42501', 'release_fieldops_hub_pickup_v1 requires tasks.complete permission',
    'hub pickup release denies role without tasks.complete'
  );

  PERFORM pg_temp.act_as(driver_a1, org_a);
  RETURN NEXT throws_ok(
    format('SELECT public.release_fieldops_hub_pickup_v1(%L::uuid, %L, %L::uuid)', v_queue_a, '123456', gen_random_uuid()),
    '42501', 'release_fieldops_hub_pickup_v1 requires an active warehouse assignment',
    'hub pickup release denies driver without warehouse counter assignment'
  );

  PERFORM pg_temp.act_as(loader_a_unassigned, org_a);
  RETURN NEXT throws_ok(
    format('SELECT public.release_fieldops_hub_pickup_v1(%L::uuid, %L, %L::uuid)', v_queue_a, '123456', gen_random_uuid()),
    '42501', 'release_fieldops_hub_pickup_v1 requires an active warehouse assignment',
    'hub pickup release denies warehouse operator without active branch membership'
  );

  PERFORM pg_temp.act_as(loader_a_assigned, org_b);
  RETURN NEXT throws_ok(
    format('SELECT public.release_fieldops_hub_pickup_v1(%L::uuid, %L, %L::uuid)', v_queue_a, '123456', gen_random_uuid()),
    '42501', 'release_fieldops_hub_pickup_v1 requires organization context',
    'hub pickup release denies mismatched JWT organization claim'
  );

  PERFORM pg_temp.act_as(loader_a_assigned, org_a);
  RETURN NEXT throws_ok(
    format('SELECT public.release_fieldops_hub_pickup_v1(%L::uuid, %L, %L::uuid)', v_queue_a, '123456', gen_random_uuid()),
    '28000', 'release_fieldops_hub_pickup_v1: invalid otp',
    'authorized warehouse operator passes access gates and reaches fail-closed OTP refusal'
  );

  RETURN NEXT is(
    (SELECT count(*) FROM public.decision_log
     WHERE organization_id IN (org_a, org_b) AND decision_category = 'fieldops_hub_pickup_release'),
    0::bigint,
    'refused hub pickup attempts write no decision_log rows'
  );

  -- =========================================================================
  -- B) verify_fieldops_otp_v1 (8 assertions)
  -- =========================================================================
  PERFORM pg_temp.clear_auth();
  RETURN NEXT throws_ok(
    'SELECT public.verify_fieldops_otp_v1(''DRV-100'', ''741852'')',
    '42501', 'verify_fieldops_otp_v1 requires authenticated user',
    'verify_fieldops_otp_v1 denies unauthenticated caller'
  );

  PERFORM pg_temp.act_as(dispatcher_a, org_a);
  RETURN NEXT throws_ok(
    'SELECT public.verify_fieldops_otp_v1(''DRV-100'', ''741852'')',
    '42501', 'verify_fieldops_otp_v1 requires tasks.complete permission',
    'verify_fieldops_otp_v1 denies caller without tasks.complete'
  );

  PERFORM pg_temp.act_as(driver_a1, org_b);
  RETURN NEXT throws_ok(
    'SELECT public.verify_fieldops_otp_v1(''DRV-100'', ''741852'')',
    '42501', 'verify_fieldops_otp_v1 requires organization context',
    'verify_fieldops_otp_v1 denies mismatched JWT organization claim'
  );

  PERFORM pg_temp.act_as(driver_a1, org_a);
  RETURN NEXT is(
    public.verify_fieldops_otp_v1('DRV-100', '741852'),
    TRUE,
    'verify_fieldops_otp_v1 accepts matching tenant test_otp for authorized driver'
  );

  RETURN NEXT is(
    public.verify_fieldops_otp_v1('   ', '741852'),
    FALSE,
    'verify_fieldops_otp_v1 rejects blank employee_id'
  );

  PERFORM pg_temp.act_as(loader_a_assigned, org_a);
  RETURN NEXT is(
    public.verify_fieldops_otp_v1('LDR-100', '741852'),
    TRUE,
    'verify_fieldops_otp_v1 accepts matching tenant test_otp for authorized warehouse operator'
  );

  PERFORM pg_temp.act_as(driver_b, org_b);
  RETURN NEXT is(
    public.verify_fieldops_otp_v1('DRV-200', '741852'),
    FALSE,
    'verify_fieldops_otp_v1 isolates tenant OTP policy across organizations'
  );

  -- Switch org_a policy to edge_fn and verify authenticated caller cannot spoof GUC.
  UPDATE public.settings_versions
     SET effective_until = GREATEST(clock_timestamp(), effective_from + interval '1 millisecond')
   WHERE category = 'mobile_auth_policy' AND scope_type = 'tenant' AND scope_id = org_a AND effective_until IS NULL;
  INSERT INTO public.settings_versions (
    category, scope_type, scope_id, scope_hash, version, value, approved_at, effective_from
  ) VALUES (
    'mobile_auth_policy', 'tenant', org_a, org_a,
    (SELECT max(sv.version) + 1 FROM public.settings_versions sv
      WHERE sv.category = 'mobile_auth_policy' AND sv.scope_type = 'tenant' AND sv.scope_id = org_a),
    jsonb_build_object('provider', 'edge_fn', 'test_otp', NULL, 'edge_fn_name', 'fieldops-otp-verifier'),
    now(), now()
  ) RETURNING id INTO v_policy_version_id;
  UPDATE public.settings s
     SET settings_version_id = sv.id, cached_value = sv.value, last_updated = now()
    FROM public.settings_versions sv
   WHERE sv.id = v_policy_version_id
     AND s.category = 'mobile_auth_policy' AND s.scope_type = 'tenant' AND s.scope_id = org_a;

  PERFORM pg_temp.act_as(driver_a1, org_a);
  PERFORM set_config('app.fieldops_otp_verified', 'true', true);
  v_otp_ok := public.verify_fieldops_otp_v1('DRV-100', '741852');
  PERFORM set_config('app.fieldops_otp_verified', '', true);
  RETURN NEXT is(
    v_otp_ok,
    FALSE,
    'verify_fieldops_otp_v1 rejects spoofed app.fieldops_otp_verified GUC from authenticated role'
  );

  -- =========================================================================
  -- C) submit_fieldops_proof_v1 (16 assertions)
  -- =========================================================================
  PERFORM pg_temp.clear_auth();
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_proof_v1(%L::uuid, %L, %L::jsonb, %L::uuid)',
           stop_a1, 'delivered', '{}'::jsonb, gen_random_uuid()),
    '42501', 'submit_fieldops_proof_v1 requires authenticated user',
    'submit_fieldops_proof_v1 denies unauthenticated caller'
  );

  PERFORM pg_temp.act_as(no_perm_driver_a, org_a);
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_proof_v1(%L::uuid, %L, %L::jsonb, %L::uuid)',
           stop_no_perm, 'failed', jsonb_build_object('status_reason', 'no_answer')::text, gen_random_uuid()),
    '42501', 'submit_fieldops_proof_v1 requires tasks.complete permission',
    'submit_fieldops_proof_v1 denies assigned driver without tasks.complete permission'
  );

  PERFORM pg_temp.act_as(driver_a2, org_a);
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_proof_v1(%L::uuid, %L, %L::jsonb, %L::uuid)',
           stop_a1, 'failed', jsonb_build_object('status_reason', 'no_answer')::text, gen_random_uuid()),
    '42501', format('submit_fieldops_proof_v1: stop %s is not assigned to current Mobile V2 driver', stop_a1),
    'submit_fieldops_proof_v1 denies unassigned driver in same organization'
  );

  PERFORM pg_temp.act_as(driver_b, org_b);
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_proof_v1(%L::uuid, %L, %L::jsonb, %L::uuid)',
           stop_a1, 'failed', jsonb_build_object('status_reason', 'no_answer')::text, gen_random_uuid()),
    '42501', format('submit_fieldops_proof_v1: stop %s outside tenant scope', stop_a1),
    'submit_fieldops_proof_v1 denies cross-organization driver'
  );

  PERFORM pg_temp.act_as(driver_a1, org_b);
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_proof_v1(%L::uuid, %L, %L::jsonb, %L::uuid)',
           stop_a1, 'failed', jsonb_build_object('status_reason', 'no_answer')::text, gen_random_uuid()),
    '42501', 'submit_fieldops_proof_v1 requires organization context',
    'submit_fieldops_proof_v1 denies mismatched JWT organization claim'
  );

  PERFORM pg_temp.act_as(driver_a1, org_a);
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_proof_v1(%L::uuid, %L, %L::jsonb, %L::uuid)',
           stop_a1, 'delivered',
           jsonb_build_object(
             'handover_mode', 'mailroom',
             'pod_methods', 'scan+photo+sig',
             'scan_codes', jsonb_build_array('FOA1-' || left(ship_a1::text, 8) || ':1'),
             'artifact_ids', jsonb_build_array(art_a2_for_stop_a1_photo, art_a1_sig)
           )::text,
           gen_random_uuid()),
    '42501', 'submit_fieldops_proof_v1: artifact_ids must reference current-tenant registered artifacts',
    'submit_fieldops_proof_v1 rejects photo artifact uploaded by another driver in same org'
  );

  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_proof_v1(%L::uuid, %L, %L::jsonb, %L::uuid)',
           stop_a1, 'delivered',
           jsonb_build_object(
             'handover_mode', 'mailroom',
             'pod_methods', 'scan+photo+sig',
             'scan_codes', jsonb_build_array('FOA1-' || left(ship_a1::text, 8) || ':1'),
             'signature_artifact_id', art_a2_for_stop_a1_sig,
             'artifact_ids', jsonb_build_array(art_a1_photo)
           )::text,
           gen_random_uuid()),
    '23514', 'Capture the delivery signature again',
    'submit_fieldops_proof_v1 rejects signature_artifact_id uploaded by another driver'
  );

  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_proof_v1(%L::uuid, %L, %L::jsonb, %L::uuid)',
           stop_a1, 'delivered',
           jsonb_build_object(
             'handover_mode', 'mailroom',
             'pod_methods', 'scan+photo+sig',
             'scan_codes', jsonb_build_array('FOA1-' || left(ship_a1::text, 8) || ':1'),
             'artifact_ids', jsonb_build_array(art_a1_other_stop_photo, art_a1_sig)
           )::text,
           gen_random_uuid()),
    '42501', 'submit_fieldops_proof_v1: artifact_ids must reference current-tenant registered artifacts',
    'submit_fieldops_proof_v1 rejects artifact bound to another stop'
  );

  -- Happy path for assigned driver with own stop-bound artifacts + idempotent replay.
  v_resp := public.submit_fieldops_proof_v1(
    stop_a1,
    'delivered',
    jsonb_build_object(
      'handover_mode', 'mailroom',
      'pod_methods', 'scan+photo+sig',
      'scan_codes', jsonb_build_array('FOA1-' || left(ship_a1::text, 8) || ':1'),
      'signature_artifact_id', art_a1_sig,
      'artifact_ids', jsonb_build_array(art_a1_photo, art_a1_sig)
    ),
    v_idem_proof
  );
  RETURN NEXT ok(
    v_resp->>'state' = 'done' AND (v_resp->>'ok')::boolean AND (v_resp ? 'decision_log_id'),
    'submit_fieldops_proof_v1 allows assigned driver with own stop-bound artifacts'
  );

  v_resp2 := public.submit_fieldops_proof_v1(
    stop_a1,
    'delivered',
    jsonb_build_object(
      'handover_mode', 'mailroom',
      'pod_methods', 'scan+photo+sig',
      'scan_codes', jsonb_build_array('FOA1-' || left(ship_a1::text, 8) || ':1'),
      'signature_artifact_id', art_a1_sig,
      'artifact_ids', jsonb_build_array(art_a1_photo, art_a1_sig)
    ),
    v_idem_proof
  );
  RETURN NEXT ok(
    v_resp2->>'state' = 'replayed' AND v_resp2->>'decision_log_id' = v_resp->>'decision_log_id',
    'submit_fieldops_proof_v1 replays matching actor, stop, and outcome idempotently'
  );

  -- Same actor reusing key on another open stop is refused.
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_proof_v1(%L::uuid, %L, %L::jsonb, %L::uuid)',
           stop_a1_second, 'failed', jsonb_build_object('status_reason', 'no_answer')::text, v_idem_proof),
    '22023', 'submit_fieldops_proof_v1: idempotency_key does not match original request',
    'submit_fieldops_proof_v1 rejects idempotency_key reused on a different open stop'
  );

  -- Different driver reusing first driver's key on their own open stop is refused.
  PERFORM pg_temp.act_as(driver_a2, org_a);
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_proof_v1(%L::uuid, %L, %L::jsonb, %L::uuid)',
           stop_a2, 'failed', jsonb_build_object('status_reason', 'no_answer')::text, v_idem_proof),
    '42501', 'submit_fieldops_proof_v1: idempotency_key belongs to another caller',
    'submit_fieldops_proof_v1 rejects idempotency_key belonging to another driver'
  );

  -- Contactless signature issued by assigned driver for stop_a1_contactless succeeds;
  -- contactless signature issued by driver_a2 for another stop and mislabeled
  -- non-signature uploads carrying source_system='contactless_pod' are rejected.
  PERFORM pg_temp.act_as(driver_a1, org_a);
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_proof_v1(%L::uuid, %L, %L::jsonb, %L::uuid)',
           stop_a1_contactless, 'delivered',
           jsonb_build_object(
             'handover_mode', 'mailroom',
             'pod_methods', 'scan+sig',
             'scan_codes', jsonb_build_array('FOA1C-' || left(ship_a1_contactless::text, 8) || ':1'),
             'signature_artifact_id', art_contactless_a2
           )::text,
           gen_random_uuid()),
    '23514', 'Capture the delivery signature again',
    'submit_fieldops_proof_v1 rejects contactless signature issued by another driver'
  );

  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_proof_v1(%L::uuid, %L, %L::jsonb, %L::uuid)',
           stop_a1_contactless, 'delivered',
           jsonb_build_object(
             'handover_mode', 'mailroom',
             'pod_methods', 'scan+sig',
             'scan_codes', jsonb_build_array('FOA1C-' || left(ship_a1_contactless::text, 8) || ':1'),
             'signature_artifact_id', art_a1_spoofed_contactless_photo
           )::text,
           gen_random_uuid()),
    '23514', 'Capture the delivery signature again',
    'submit_fieldops_proof_v1 rejects mislabeled non-signature upload as signature_artifact_id'
  );

  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_proof_v1(%L::uuid, %L, %L::jsonb, %L::uuid)',
           stop_a1_contactless, 'delivered',
           jsonb_build_object(
             'handover_mode', 'mailroom',
             'pod_methods', 'scan+sig',
             'scan_codes', jsonb_build_array('FOA1C-' || left(ship_a1_contactless::text, 8) || ':1'),
             'artifact_ids', jsonb_build_array(art_a1_spoofed_contactless_photo)
           )::text,
           gen_random_uuid()),
    '23514', 'submit_fieldops_proof_v1: sig POD proof requires a matching current-stop artifact',
    'submit_fieldops_proof_v1 rejects mislabeled non-signature upload for sig POD method'
  );

  -- The tenant's delivery policy also requires the driver's photo at closeout.
  v_resp := public.submit_fieldops_proof_v1(
    stop_a1_contactless,
    'delivered',
    jsonb_build_object(
      'handover_mode', 'mailroom',
      'pod_methods', 'scan+sig',
      'scan_codes', jsonb_build_array('FOA1C-' || left(ship_a1_contactless::text, 8) || ':1'),
      'signature_artifact_id', art_contactless_a1,
      'artifact_ids', jsonb_build_array(art_a1_contactless_stop_photo)
    ),
    v_idem_contactless
  );
  RETURN NEXT is(
    v_resp->>'state', 'done',
    'submit_fieldops_proof_v1 accepts contactless signature issued by assigned driver for the stop'
  );

  -- =========================================================================
  -- D) submit_fieldops_reassign_v1 (15 assertions)
  -- =========================================================================
  PERFORM pg_temp.clear_auth();
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_reassign_v1(%L::uuid, %L::uuid, %L, %L::uuid)',
           stop_a1_second, driver_a2, 'Traffic delay', gen_random_uuid()),
    '42501', 'submit_fieldops_reassign_v1 requires authenticated user',
    'submit_fieldops_reassign_v1 denies unauthenticated caller'
  );

  PERFORM pg_temp.act_as(no_perm_driver_a, org_a);
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_reassign_v1(%L::uuid, %L::uuid, %L, %L::uuid)',
           stop_no_perm, driver_a2, 'Traffic delay', gen_random_uuid()),
    '42501', 'submit_fieldops_reassign_v1 requires tasks.complete permission',
    'submit_fieldops_reassign_v1 denies assigned driver without tasks.complete permission'
  );

  PERFORM pg_temp.act_as(driver_a2, org_a);
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_reassign_v1(%L::uuid, %L::uuid, %L, %L::uuid)',
           stop_a1_second, driver_a1, 'Traffic delay', gen_random_uuid()),
    '42501', format('submit_fieldops_reassign_v1 caller is not assigned to stop %s', stop_a1_second),
    'submit_fieldops_reassign_v1 denies unassigned driver in same organization'
  );

  PERFORM pg_temp.act_as(driver_a1, org_a);
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_reassign_v1(%L::uuid, %L::uuid, %L, %L::uuid)',
           stop_a1_refused, driver_a2, 'Traffic delay', v_idem_reassign_refused),
    '42501', format('submit_fieldops_reassign_v1 caller is not assigned to stop %s', stop_a1_refused),
    'submit_fieldops_reassign_v1 denies named route driver whose current assignment is refused'
  );

  RETURN NEXT is(
    (SELECT count(*) FROM public.decision_log
      WHERE organization_id = org_a
        AND decision_category = 'fieldops_reassign'
        AND resource_id = stop_a1_refused),
    0::bigint,
    'refused named route driver writes no fieldops_reassign decision_log rows'
  );

  RETURN NEXT is(
    (SELECT count(*)
       FROM public.tasks t
       JOIN public.task_types tt
         ON tt.id = t.task_type_id
        AND tt.key = 'dispatch_exception_review'
      WHERE t.organization_id = org_a
        AND t.resource_type = 'route_stop'
        AND t.resource_id = stop_a1_refused),
    0::bigint,
    'refused named route driver creates no Dispatch review task'
  );

  PERFORM pg_temp.act_as(driver_b, org_b);
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_reassign_v1(%L::uuid, %L::uuid, %L, %L::uuid)',
           stop_a1_second, driver_a2, 'Traffic delay', gen_random_uuid()),
    '23503', format('submit_fieldops_reassign_v1 route_stop %s not found for current organization', stop_a1_second),
    'submit_fieldops_reassign_v1 denies cross-organization stop access'
  );

  PERFORM pg_temp.act_as(driver_a1, org_b);
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_reassign_v1(%L::uuid, %L::uuid, %L, %L::uuid)',
           stop_a1_second, driver_a2, 'Traffic delay', gen_random_uuid()),
    '42501', 'submit_fieldops_reassign_v1 requires organization context',
    'submit_fieldops_reassign_v1 denies mismatched JWT organization claim'
  );

  PERFORM pg_temp.act_as(driver_a1, org_a);
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_reassign_v1(%L::uuid, %L::uuid, %L, %L::uuid)',
           stop_a1_second, driver_b, 'Traffic delay', gen_random_uuid()),
    '23503', format('submit_fieldops_reassign_v1 target driver %s is not in current organization', driver_b),
    'submit_fieldops_reassign_v1 denies cross-organization target driver'
  );

  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_reassign_v1(%L::uuid, %L::uuid, %L, %L::uuid)',
           stop_a1_second, driver_a_inactive, 'Traffic delay', gen_random_uuid()),
    '23503', format('submit_fieldops_reassign_v1 target driver %s is not in current organization', driver_a_inactive),
    'submit_fieldops_reassign_v1 denies inactive target user'
  );

  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_reassign_v1(%L::uuid, %L::uuid, %L, %L::uuid)',
           stop_a1_second, dispatcher_a, 'Traffic delay', gen_random_uuid()),
    '23503', format('submit_fieldops_reassign_v1 target driver %s is not in current organization', dispatcher_a),
    'submit_fieldops_reassign_v1 denies active non-driver target user'
  );

  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_reassign_v1(%L::uuid, %L::uuid, %L, %L::uuid)',
           stop_a1_second, driver_a_inactive_profile, 'Traffic delay', gen_random_uuid()),
    '23503', format('submit_fieldops_reassign_v1 target driver %s is not in current organization', driver_a_inactive_profile),
    'submit_fieldops_reassign_v1 denies active user with inactive driver profile'
  );

  v_resp := public.submit_fieldops_reassign_v1(
    stop_a1_second, driver_a2, 'Vehicle mechanical delay', v_idem_reassign
  );
  v_resp2 := public.submit_fieldops_reassign_v1(
    stop_a1_second, driver_a2, 'Vehicle mechanical delay', v_idem_reassign
  );
  RETURN NEXT ok(
    v_resp->>'state' = 'requested'
    AND v_resp2->>'state' = 'replayed'
    AND v_resp2->>'decision_log_id' = v_resp->>'decision_log_id'
    AND v_resp2->>'dispatch_task_id' = v_resp->>'dispatch_task_id',
    'submit_fieldops_reassign_v1 allows assigned driver targeting valid active driver and replays identically'
  );

  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_reassign_v1(%L::uuid, %L::uuid, %L, %L::uuid)',
           stop_a1_second, driver_a2, 'Different reason text', v_idem_reassign),
    '22023', 'submit_fieldops_reassign_v1: idempotency_key does not match original request',
    'submit_fieldops_reassign_v1 rejects idempotency_key replayed with different reason'
  );

  PERFORM pg_temp.act_as(driver_a2, org_a);
  RETURN NEXT throws_ok(
    format('SELECT public.submit_fieldops_reassign_v1(%L::uuid, %L::uuid, %L, %L::uuid)',
           stop_a2, driver_a1, 'Vehicle mechanical delay', v_idem_reassign),
    '42501', 'submit_fieldops_reassign_v1: idempotency_key belongs to another caller',
    'submit_fieldops_reassign_v1 rejects idempotency_key belonging to another driver'
  );

  PERFORM pg_temp.clear_auth();
END;
$test$;

SELECT * FROM pg_temp.test_fieldops_delivery_handoff_write_access_v1();
SELECT * FROM finish();
ROLLBACK;
