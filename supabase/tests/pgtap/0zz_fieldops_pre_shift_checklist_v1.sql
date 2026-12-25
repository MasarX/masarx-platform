-- pgTAP: pass_fieldops_pre_shift_gate_v2 records the vehicle and safety checks a
-- driver ticked, and keeps the access rules of v1.

SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(19);

CREATE OR REPLACE FUNCTION pg_temp.test_fieldops_pre_shift_checklist_v1()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $function$
DECLARE
  v_org UUID := gen_random_uuid();
  v_branch UUID := gen_random_uuid();
  v_driver UUID := gen_random_uuid();
  v_other UUID := gen_random_uuid();
  v_roleless UUID := gen_random_uuid();
  v_ops UUID := gen_random_uuid();
  v_shift UUID := gen_random_uuid();
  v_front TEXT := v_org::text || '/vehicle-photos/front.jpg';
  v_clean TEXT := v_org::text || '/cleaning/clean.jpg';
  v_key UUID := gen_random_uuid();
  v_policy JSONB := jsonb_build_object(
    'version', 1,
    'photo_cadence_hours', 168,
    'cleaning_cadence_hours', 24,
    'health_attestation', TRUE,
    'required_documents', jsonb_build_array('national_id', 'driving_licence', 'vehicle_registration', 'vehicle_photos'),
    'vehicle_photo_angles', jsonb_build_array('front'),
    'cleaning_items', jsonb_build_array(jsonb_build_object('id', 'cabin', 'label', 'Cabin')),
    'checklist_items', jsonb_build_array(
      jsonb_build_object('id', 'fuel', 'label', 'Fuel'),
      jsonb_build_object('id', 'tires', 'label', 'Tires')
    )
  );
  v_version_id UUID := gen_random_uuid();
  v_resp JSONB;
  v_pass public.fieldops_v2_pre_shift_passes%ROWTYPE;
  v_count BIGINT;
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';

  -- 1
  RETURN NEXT ok(
    has_function_privilege('authenticated', 'public.pass_fieldops_pre_shift_gate_v2(text,boolean,text[],uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.pass_fieldops_pre_shift_gate_v2(text,boolean,text[],uuid)', 'EXECUTE'),
    'public v2 grants authenticated and revokes anon'
  );
  -- 2
  RETURN NEXT ok(
    has_function_privilege('authenticated', 'api.pass_fieldops_pre_shift_gate_v2(text,boolean,text[],uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.pass_fieldops_pre_shift_gate_v2(text,boolean,text[],uuid)', 'EXECUTE')
    AND (SELECT p.prosecdef IS FALSE FROM pg_proc p
          WHERE p.oid = 'api.pass_fieldops_pre_shift_gate_v2(text,boolean,text[],uuid)'::regprocedure),
    'api v2 is SECURITY INVOKER, grants authenticated and revokes anon'
  );
  -- 3
  RETURN NEXT ok(
    NOT EXISTS (
      SELECT 1
        FROM public.settings s
        JOIN public.settings_versions sv ON sv.id = s.settings_version_id
       WHERE s.category = 'mobile_pre_shift_gate_policy'
         AND NOT sv.value ? 'checklist_items'
    ),
    'every current pre-shift policy lists its checklist items'
  );

  INSERT INTO storage.buckets (id, name, public)
  VALUES ('fieldops-evidence', 'fieldops-evidence', FALSE)
  ON CONFLICT DO NOTHING;

  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Pre-shift Checklist Org', 'psc-' || left(v_org::text, 8));
  INSERT INTO public.branches (id, organization_id, code, name, branch_type, timezone, is_active)
  VALUES (v_branch, v_org, 'psc-' || left(v_branch::text, 6), 'Warehouse', 'warehouse', 'Asia/Riyadh', TRUE);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  VALUES
    (v_driver,   v_org, 'psc-d-' || left(v_driver::text, 8)   || '@e.test', 'Driver',       'driver',    'active', 'tenant', NULL),
    (v_other,    v_org, 'psc-o-' || left(v_other::text, 8)    || '@e.test', 'Other Driver', 'driver',    'active', 'tenant', NULL),
    (v_roleless, v_org, 'psc-r-' || left(v_roleless::text, 8) || '@e.test', 'Roleless',     'driver',    'active', 'tenant', NULL),
    (v_ops,      v_org, 'psc-a-' || left(v_ops::text, 8)      || '@e.test', 'Ops',          'ops_admin', 'active', 'tenant', NULL);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['driver', 'ops_admin'], v_ops);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT v_org, a.user_id, r.id, v_ops
    FROM (VALUES (v_driver, 'driver'), (v_other, 'driver'), (v_ops, 'ops_admin')) AS a(user_id, role_key)
    JOIN public.rbac_roles r ON r.organization_id = v_org AND r.key = a.role_key;

  UPDATE public.settings_versions
     SET effective_until = GREATEST(now(), effective_from + interval '1 millisecond')
   WHERE category = 'mobile_pre_shift_gate_policy'
     AND scope_type = 'tenant'
     AND scope_hash = v_org
     AND effective_until IS NULL;
  INSERT INTO public.settings_versions (
    id, category, scope_type, scope_id, scope_hash, version, value, schema_version,
    change_reason, approved_at, effective_from, effective_until
  ) VALUES (
    v_version_id, 'mobile_pre_shift_gate_policy', 'tenant', v_org, v_org, 1,
    v_policy, 1, 'pgTAP pre-shift checklist policy', now(), now(), NULL
  );
  INSERT INTO public.settings (
    category, scope_type, scope_id, scope_hash, settings_version_id, cached_value, last_updated
  ) VALUES (
    'mobile_pre_shift_gate_policy', 'tenant', v_org, v_org, v_version_id, v_policy, now()
  )
  ON CONFLICT (category, scope_type, scope_hash) DO UPDATE
    SET settings_version_id = EXCLUDED.settings_version_id,
        cached_value = EXCLUDED.cached_value,
        last_updated = EXCLUDED.last_updated;

  INSERT INTO public.ops_sessions (id, organization_id, session_type, status, branch_id, actor_user_id)
  VALUES (v_shift, v_org, 'driver_shift', 'open', v_branch, v_driver);
  INSERT INTO public.artifacts (
    organization_id, storage_bucket, storage_key, mime_type, size_bytes, created_by_user_id, source_system
  ) VALUES
    (v_org, 'fieldops-evidence', v_front, 'image/jpeg', 1024, v_driver, 'fieldops_mobile_v2'),
    (v_org, 'fieldops-evidence', v_clean, 'image/jpeg', 1024, v_driver, 'fieldops_mobile_v2');

  -- Identity documents need the caller's own registered photo (20261225102500).
  INSERT INTO public.artifacts (
    organization_id, storage_bucket, storage_key, mime_type, size_bytes, created_by_user_id, source_system, metadata
  )
  SELECT v_org, 'fieldops-evidence', doc.path, 'image/jpeg', 1024, v_driver, 'fieldops_mobile_v2',
         jsonb_build_object('artifact_kind', 'identity') || doc.kind
    FROM (VALUES
      (v_org || '/kyc/id.jpg', '{"doc_key":"idDoc"}'::jsonb),
      (v_org || '/kyc/lic.jpg', '{"doc_key":"licenseDoc"}'::jsonb),
      (v_org || '/kyc/ist.jpg', '{"document_type":"istimara"}'::jsonb)
    ) AS doc(path, kind);
  INSERT INTO storage.objects (bucket_id, name, owner)
  SELECT 'fieldops-evidence', v_org || '/kyc/' || file_name, v_driver
    FROM unnest(ARRAY['id.jpg', 'lic.jpg', 'ist.jpg']) AS file_name;

  -- Signed out, no role, and someone else's shift.
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claim.sub', '', TRUE);
  PERFORM set_config('request.jwt.claims', '{}', TRUE);
  -- 4
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v2(%L, TRUE, ARRAY['fuel','tires'], gen_random_uuid()) $q$, v_shift::text),
    '42501', NULL, 'signed-out caller denied'
  );
  PERFORM set_config('request.jwt.claim.sub', v_roleless::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_roleless::text, 'role', 'authenticated')::text, TRUE);
  -- 5
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v2(%L, TRUE, ARRAY['fuel','tires'], gen_random_uuid()) $q$, v_shift::text),
    '42501', NULL, 'roleless user denied'
  );
  PERFORM set_config('request.jwt.claim.sub', v_other::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_other::text, 'role', 'authenticated')::text, TRUE);
  -- 6
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v2(%L, TRUE, ARRAY['fuel','tires'], gen_random_uuid()) $q$, v_shift::text),
    '42501', NULL, 'another driver denied on this shift'
  );

  PERFORM set_config('request.jwt.claim.sub', v_driver::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver::text, 'role', 'authenticated')::text, TRUE);
  -- 7
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v2(%L, TRUE, ARRAY['fuel','tires'], gen_random_uuid()) $q$, v_shift::text),
    '22023', NULL, 'ticks alone do not clear the gate without onboarding readiness'
  );

  PERFORM public.submit_fieldops_kyc_doc_v1('idDoc', v_org || '/kyc/id.jpg', gen_random_uuid());
  PERFORM public.submit_fieldops_kyc_doc_v1('licenseDoc', v_org || '/kyc/lic.jpg', gen_random_uuid());
  PERFORM public.submit_fieldops_kyc_vehicle_v1('KSA-1234', 'VIN12345678', '2026', 'Hiace', v_org || '/kyc/ist.jpg', gen_random_uuid());
  PERFORM api.submit_fieldops_vehicle_photos_v1(jsonb_build_object('front', v_front), gen_random_uuid());
  PERFORM api.record_fieldops_cleaning_check_v1(ARRAY['cabin'], v_clean, gen_random_uuid());

  -- 8
  RETURN NEXT ok(
    public.resolve_fieldops_onboarding_readback_v1('driver', '{}'::jsonb)->'policy'->'checklist_items' = v_policy->'checklist_items',
    'the onboarding readback hands the app the policy checklist'
  );
  -- 9
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v2(%L, TRUE, ARRAY['fuel'], %L::uuid) $q$, v_shift::text, v_key::text),
    '22023', NULL, 'an unticked check blocks clearance'
  );
  -- 10
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v2(%L, TRUE, NULL, %L::uuid) $q$, v_shift::text, v_key::text),
    '22023', NULL, 'missing ticks block clearance'
  );
  -- 11
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v2(%L, TRUE, ARRAY['fuel','tires','made_up'], %L::uuid) $q$, v_shift::text, v_key::text),
    '22023', NULL, 'a check outside the policy is refused'
  );
  -- 12
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v2(%L, NULL, ARRAY['fuel','tires'], %L::uuid) $q$, v_shift::text, v_key::text),
    '22023', NULL, 'the health answer is required while the policy asks for it'
  );

  EXECUTE 'SET LOCAL ROLE postgres';
  SELECT count(*) INTO v_count FROM public.fieldops_v2_pre_shift_passes WHERE organization_id = v_org;
  EXECUTE 'SET LOCAL ROLE authenticated';
  -- 13
  RETURN NEXT is(v_count, 0::BIGINT, 'a refused attempt leaves no pass behind');

  -- The refused attempts above used the same key, so it is still free here.
  v_resp := api.pass_fieldops_pre_shift_gate_v2(v_shift::text, TRUE, ARRAY['tires', 'fuel'], v_key);
  EXECUTE 'SET LOCAL ROLE postgres';
  SELECT * INTO v_pass FROM public.fieldops_v2_pre_shift_passes WHERE id = (v_resp->>'pass_id')::uuid;
  EXECUTE 'SET LOCAL ROLE authenticated';
  -- 14
  RETURN NEXT ok(
    v_resp->>'state' = 'cleared'
    AND v_resp->'checked_item_ids' = '["fuel","tires"]'::jsonb
    AND v_pass.health_ok
    AND v_pass.health_attested
    AND v_pass.checked_item_ids = ARRAY['fuel', 'tires']
    AND v_pass.checklist_items = v_policy->'checklist_items',
    'clearance stores the ticks and the policy items they answered'
  );
  -- 15
  v_resp := api.pass_fieldops_pre_shift_gate_v2(v_shift::text, TRUE, ARRAY['fuel', 'tires'], v_key);
  RETURN NEXT ok(
    v_resp->>'state' = 'replayed' AND (v_resp->>'pass_id')::uuid = v_pass.id,
    'the same answer with the same key replays'
  );
  -- 16
  RETURN NEXT throws_ok(
    format($q$ SELECT api.pass_fieldops_pre_shift_gate_v2(%L, TRUE, ARRAY['fuel'], %L::uuid) $q$, v_shift::text, v_key::text),
    '23505', NULL, 'different ticks on a used key conflict'
  );
  -- 17
  v_resp := api.pass_fieldops_pre_shift_gate_v2(v_shift::text, FALSE, ARRAY['fuel'], gen_random_uuid());
  RETURN NEXT ok(
    v_resp->>'state' = 'blocked' AND v_resp->'checked_item_ids' = '["fuel"]'::jsonb,
    'an unfit driver is recorded as blocked with the ticks made so far'
  );
  -- 18: the previous app release still clears through v1, and reads as "not asked".
  v_resp := api.pass_fieldops_pre_shift_gate_v1(v_shift::text, TRUE, gen_random_uuid());
  EXECUTE 'SET LOCAL ROLE postgres';
  SELECT * INTO v_pass FROM public.fieldops_v2_pre_shift_passes WHERE id = (v_resp->>'pass_id')::uuid;
  RETURN NEXT ok(
    v_resp->>'state' = 'cleared'
    AND v_pass.checked_item_ids IS NULL
    AND v_pass.checklist_items IS NULL
    AND v_pass.health_attested IS NULL,
    'v1 is unchanged and records no ticks'
  );

  UPDATE public.settings_versions
     SET value = (value - 'checklist_items') || jsonb_build_object('health_attestation', FALSE)
   WHERE id = v_version_id;
  UPDATE public.settings
     SET cached_value = (cached_value - 'checklist_items') || jsonb_build_object('health_attestation', FALSE)
   WHERE settings_version_id = v_version_id;
  EXECUTE 'SET LOCAL ROLE authenticated';
  v_resp := api.pass_fieldops_pre_shift_gate_v2(v_shift::text, NULL, NULL, gen_random_uuid());
  EXECUTE 'SET LOCAL ROLE postgres';
  SELECT * INTO v_pass FROM public.fieldops_v2_pre_shift_passes WHERE id = (v_resp->>'pass_id')::uuid;
  -- 19
  RETURN NEXT ok(
    v_resp->>'state' = 'cleared' AND v_pass.health_ok AND v_pass.health_attested IS NULL
    AND v_pass.checked_item_ids = ARRAY[]::TEXT[],
    'a policy without checks or attestation clears without inventing an answer'
  );

  RETURN;
END;
$function$;

SELECT * FROM pg_temp.test_fieldops_pre_shift_checklist_v1();

SELECT * FROM finish();

ROLLBACK;
