-- Harden server-side authorization, scope, ownership, and idempotency on the
-- four FieldOps pre-shift, vehicle evidence, cleaning, and departure writers:
--   1. public.submit_fieldops_vehicle_photos_v1
--   2. public.record_fieldops_cleaning_check_v1
--   3. public.pass_fieldops_pre_shift_gate_v1
--   4. public.ui_confirm_route_run_departure_v1 (+ SECURITY INVOKER api wrapper)
--
-- Preserves all function signatures, parameter names/defaults, and return shapes
-- for rollback compatibility while enforcing deny-by-default RBAC permissions,
-- tenant/claim consistency, shift/route/artifact ownership, and actor+request
-- bound idempotency.

BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

-------------------------------------------------------------------------------
-- Private helper: verify caller owns a canonical fieldops-evidence storage key
-------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.fieldops_actor_owns_evidence_path_v1(
  p_organization_id UUID,
  p_actor_user_id UUID,
  p_storage_path TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT p_organization_id IS NOT NULL
    AND p_actor_user_id IS NOT NULL
    AND p_storage_path IS NOT NULL
    AND public.is_organization_storage_key_v1(p_organization_id, p_storage_path)
    AND EXISTS (
      SELECT 1
        FROM public.artifacts a
       WHERE a.organization_id = p_organization_id
         AND a.storage_bucket = 'fieldops-evidence'
         AND a.storage_key = p_storage_path
         AND a.created_by_user_id = p_actor_user_id
    )
    AND NOT EXISTS (
      SELECT 1
        FROM storage.objects o
       WHERE o.bucket_id = 'fieldops-evidence'
         AND o.name = p_storage_path
         AND o.owner IS DISTINCT FROM p_actor_user_id
    );
$function$;

COMMENT ON FUNCTION public.fieldops_actor_owns_evidence_path_v1(UUID, UUID, TEXT) IS
  'Internal SECURITY INVOKER helper verifying a canonical fieldops-evidence storage key is registered to the caller in the current organization and not owned by another user in storage.objects.';

REVOKE ALL ON FUNCTION public.fieldops_actor_owns_evidence_path_v1(UUID, UUID, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_actor_owns_evidence_path_v1(UUID, UUID, TEXT)
  TO postgres;

-------------------------------------------------------------------------------
-- 1) public.submit_fieldops_vehicle_photos_v1
-------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.submit_fieldops_vehicle_photos_v1(
  p_angle_paths JSONB,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_claims JSONB := NULL;
  v_paths JSONB := COALESCE(p_angle_paths, '{}'::jsonb);
  v_policy JSONB := '{}'::jsonb;
  v_required_angles TEXT[] := ARRAY[]::TEXT[];
  v_missing_angles TEXT[] := ARRAY[]::TEXT[];
  v_replay RECORD;
  v_existing_photo_set_id UUID;
  v_existing_paths JSONB;
  v_decision_id UUID;
  v_photo_set_id UUID := gen_random_uuid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_vehicle_photos_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR COALESCE(public.current_user_scope_id(), v_org) IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'submit_fieldops_vehicle_photos_v1 requires organization context'
      USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_claims := NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb;
  EXCEPTION WHEN others THEN
    v_claims := NULL;
  END;

  IF v_claims ? 'organization_id'
     AND (
       jsonb_typeof(v_claims->'organization_id') IS DISTINCT FROM 'string'
       OR lower(v_claims->>'organization_id') IS DISTINCT FROM v_org::text
     ) THEN
    RAISE EXCEPTION 'submit_fieldops_vehicle_photos_v1 organization claim mismatch'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_permission_v1('tasks.complete', v_org)
     OR NOT public.user_has_permission_v1('routes.read', v_org) THEN
    RAISE EXCEPTION 'submit_fieldops_vehicle_photos_v1 requires tasks.complete and routes.read permissions'
      USING ERRCODE = '42501';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_vehicle_photos_v1 requires idempotency_key'
      USING ERRCODE = '22023';
  END IF;

  SELECT public.resolve_settings('mobile_pre_shift_gate_policy', 'tenant', v_org)
    INTO v_policy;
  IF v_policy IS NULL THEN
    SELECT public.resolve_settings('mobile_pre_shift_gate_policy', 'global', NULL)
      INTO v_policy;
  END IF;
  v_policy := COALESCE(v_policy, '{}'::jsonb);

  IF NOT (v_policy ? 'vehicle_photo_angles')
     OR jsonb_typeof(v_policy->'vehicle_photo_angles') <> 'array' THEN
    RAISE EXCEPTION 'submit_fieldops_vehicle_photos_v1 requires row-driven vehicle_photo_angles policy'
      USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(array_agg(angle_key), ARRAY[]::TEXT[])
    INTO v_required_angles
    FROM jsonb_array_elements_text(v_policy->'vehicle_photo_angles') AS angle_key
   WHERE btrim(angle_key) <> '';

  IF cardinality(v_required_angles) = 0 THEN
    RAISE EXCEPTION 'submit_fieldops_vehicle_photos_v1 requires at least one configured vehicle photo angle'
      USING ERRCODE = '22023';
  END IF;

  IF jsonb_typeof(v_paths) <> 'object' THEN
    RAISE EXCEPTION 'submit_fieldops_vehicle_photos_v1 requires angle_paths object'
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM jsonb_each(v_paths) AS entry(angle_key, angle_value)
     WHERE btrim(entry.angle_key) = ''
        OR jsonb_typeof(entry.angle_value) IS DISTINCT FROM 'string'
        OR NULLIF(btrim(entry.angle_value #>> '{}'), '') IS NULL
  ) THEN
    RAISE EXCEPTION 'submit_fieldops_vehicle_photos_v1 requires non-empty string angle paths'
      USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(array_agg(angle_key), ARRAY[]::TEXT[])
    INTO v_missing_angles
    FROM unnest(v_required_angles) AS angle_key
   WHERE btrim(COALESCE(v_paths->>angle_key, '')) = '';

  IF cardinality(v_missing_angles) > 0 THEN
    RAISE EXCEPTION 'submit_fieldops_vehicle_photos_v1 missing configured angle paths: %', array_to_string(v_missing_angles, ',')
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM jsonb_each_text(v_paths) AS entry(angle_key, angle_path)
     WHERE NOT public.fieldops_actor_owns_evidence_path_v1(v_org, v_user_id, entry.angle_path)
  ) THEN
    RAISE EXCEPTION 'submit_fieldops_vehicle_photos_v1 requires caller-owned evidence artifacts'
      USING ERRCODE = '42501';
  END IF;

  -- Serialize caller writes so concurrent retries on the same key cannot race.
  PERFORM 1
    FROM public.users u
   WHERE u.id = v_user_id
     AND u.organization_id = v_org
     FOR UPDATE;

  SELECT dl.id,
         dl.decision_inputs->>'actor_user_id' AS actor_user_id,
         dl.decision_inputs->'angle_paths' AS angle_paths
    INTO v_replay
    FROM public.decision_log dl
   WHERE dl.organization_id = v_org
     AND dl.decision_category = 'fieldops_vehicle_photos'
     AND dl.correlation_id = p_idempotency_key
   ORDER BY dl.timestamp DESC
   LIMIT 1;

  IF FOUND THEN
    IF v_replay.actor_user_id IS DISTINCT FROM v_user_id::text
       OR v_replay.angle_paths IS DISTINCT FROM v_paths THEN
      RAISE EXCEPTION 'submit_fieldops_vehicle_photos_v1 idempotency_key conflict'
        USING ERRCODE = '23505';
    END IF;

    SELECT p.id, p.angle_paths
      INTO v_existing_photo_set_id, v_existing_paths
      FROM public.fieldops_v2_vehicle_photos p
     WHERE p.organization_id = v_org
       AND p.user_id = v_user_id
       AND p.decision_log_id = v_replay.id
     LIMIT 1;

    RETURN jsonb_build_object(
      'decision_log_id', v_replay.id,
      'ok', TRUE,
      'state', 'replayed',
      'photo_set_id', v_existing_photo_set_id,
      'angle_paths', COALESCE(v_existing_paths, v_paths),
      'required_angles', to_jsonb(v_required_angles),
      'photo_count', cardinality(v_required_angles)
    );
  END IF;

  v_decision_id := public.log_decision(
    p_organization_id     := v_org,
    p_decision_category   := 'fieldops_vehicle_photos',
    p_resource_type       := 'fieldops_v2_vehicle_photos',
    p_resource_id         := v_photo_set_id,
    p_decision_point      := 'submit_vehicle_photos',
    p_decision_outcome    := 'submitted',
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id      := p_idempotency_key,
    p_decision_inputs     := jsonb_build_object(
                               'angle_paths', v_paths,
                               'required_angles', to_jsonb(v_required_angles),
                               'actor_user_id', v_user_id
                             ),
    p_decision_reason     := NULL,
    p_settings_resolution_id := NULL
  );

  INSERT INTO public.fieldops_v2_vehicle_photos (
    id, organization_id, user_id, angle_paths, status, decision_log_id, metadata
  ) VALUES (
    v_photo_set_id, v_org, v_user_id, v_paths, 'submitted', v_decision_id,
    jsonb_build_object(
      'correlation_id', p_idempotency_key,
      'required_angles', to_jsonb(v_required_angles)
    )
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', 'submitted',
    'photo_set_id', v_photo_set_id,
    'angle_paths', v_paths,
    'required_angles', to_jsonb(v_required_angles),
    'photo_count', cardinality(v_required_angles)
  );
END;
$$;

COMMENT ON FUNCTION public.submit_fieldops_vehicle_photos_v1(JSONB, UUID) IS
  'Mobile V2 vehicle photo write. Enforces tenant scope, tasks.complete + routes.read RBAC permissions, caller-owned fieldops-evidence artifacts for row-driven vehicle_photo_angles, and actor+payload bound idempotency on p_idempotency_key.';

REVOKE ALL ON FUNCTION public.submit_fieldops_vehicle_photos_v1(JSONB, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_vehicle_photos_v1(JSONB, UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION api.submit_fieldops_vehicle_photos_v1(JSONB, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.submit_fieldops_vehicle_photos_v1(JSONB, UUID) TO authenticated, service_role;

-------------------------------------------------------------------------------
-- 2) public.record_fieldops_cleaning_check_v1
-------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_fieldops_cleaning_check_v1(
  p_checked_ids TEXT[],
  p_photo_path TEXT,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_claims JSONB := NULL;
  v_path TEXT := NULLIF(btrim(COALESCE(p_photo_path, '')), '');
  v_replay RECORD;
  v_decision_id UUID;
  v_check_id UUID := gen_random_uuid();
  v_count INT;
  v_policy JSONB := '{}'::jsonb;
  v_required_ids TEXT[] := ARRAY[]::TEXT[];
  v_missing_ids TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'record_fieldops_cleaning_check_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR COALESCE(public.current_user_scope_id(), v_org) IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'record_fieldops_cleaning_check_v1 requires organization context'
      USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_claims := NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb;
  EXCEPTION WHEN others THEN
    v_claims := NULL;
  END;

  IF v_claims ? 'organization_id'
     AND (
       jsonb_typeof(v_claims->'organization_id') IS DISTINCT FROM 'string'
       OR lower(v_claims->>'organization_id') IS DISTINCT FROM v_org::text
     ) THEN
    RAISE EXCEPTION 'record_fieldops_cleaning_check_v1 organization claim mismatch'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_permission_v1('tasks.complete', v_org)
     OR NOT public.user_has_permission_v1('routes.read', v_org) THEN
    RAISE EXCEPTION 'record_fieldops_cleaning_check_v1 requires tasks.complete and routes.read permissions'
      USING ERRCODE = '42501';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'record_fieldops_cleaning_check_v1 requires idempotency_key'
      USING ERRCODE = '22023';
  END IF;
  IF p_checked_ids IS NULL THEN
    RAISE EXCEPTION 'record_fieldops_cleaning_check_v1 requires checked_ids'
      USING ERRCODE = '22023';
  END IF;
  v_count := COALESCE(array_length(p_checked_ids, 1), 0);
  IF v_count < 1 THEN
    RAISE EXCEPTION 'record_fieldops_cleaning_check_v1: checked_ids must contain at least 1 item'
      USING ERRCODE = '22023';
  END IF;
  IF v_path IS NULL THEN
    RAISE EXCEPTION 'record_fieldops_cleaning_check_v1 requires photo_path'
      USING ERRCODE = '22023';
  END IF;

  SELECT public.resolve_settings('mobile_pre_shift_gate_policy', 'tenant', v_org)
    INTO v_policy;
  IF v_policy IS NULL THEN
    SELECT public.resolve_settings('mobile_pre_shift_gate_policy', 'global', NULL)
      INTO v_policy;
  END IF;
  v_policy := COALESCE(v_policy, '{}'::jsonb);

  IF v_policy ? 'cleaning_items'
     AND jsonb_typeof(v_policy->'cleaning_items') = 'array' THEN
    SELECT COALESCE(array_agg(item_id), ARRAY[]::TEXT[])
      INTO v_required_ids
      FROM (
        SELECT btrim(
                 CASE jsonb_typeof(item.value)
                   WHEN 'object' THEN COALESCE(item.value->>'id', '')
                   ELSE COALESCE(item.value #>> '{}', '')
                 END
               ) AS item_id
          FROM jsonb_array_elements(v_policy->'cleaning_items') AS item(value)
      ) normalized
     WHERE item_id <> '';
  END IF;

  IF cardinality(v_required_ids) = 0 THEN
    RAISE EXCEPTION 'record_fieldops_cleaning_check_v1 requires row-driven cleaning_items policy'
      USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(array_agg(item_id), ARRAY[]::TEXT[])
    INTO v_missing_ids
    FROM unnest(v_required_ids) AS item_id
   WHERE NOT (item_id = ANY(p_checked_ids));

  IF cardinality(v_missing_ids) > 0 THEN
    RAISE EXCEPTION 'record_fieldops_cleaning_check_v1 missing configured cleaning items: %', array_to_string(v_missing_ids, ',')
      USING ERRCODE = '22023';
  END IF;

  IF NOT public.fieldops_actor_owns_evidence_path_v1(v_org, v_user_id, v_path) THEN
    RAISE EXCEPTION 'record_fieldops_cleaning_check_v1 requires caller-owned evidence artifact'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
    FROM public.users u
   WHERE u.id = v_user_id
     AND u.organization_id = v_org
     FOR UPDATE;

  SELECT dl.id,
         dl.decision_inputs->>'actor_user_id' AS actor_user_id,
         dl.decision_inputs->>'photo_path' AS photo_path,
         dl.decision_inputs->'checked_ids' AS checked_ids
    INTO v_replay
    FROM public.decision_log dl
   WHERE dl.organization_id = v_org
     AND dl.decision_category = 'fieldops_cleaning_check'
     AND dl.correlation_id = p_idempotency_key
   ORDER BY dl.timestamp DESC
   LIMIT 1;

  IF FOUND THEN
    IF v_replay.actor_user_id IS DISTINCT FROM v_user_id::text
       OR v_replay.photo_path IS DISTINCT FROM v_path
       OR v_replay.checked_ids IS DISTINCT FROM to_jsonb(p_checked_ids) THEN
      RAISE EXCEPTION 'record_fieldops_cleaning_check_v1 idempotency_key conflict'
        USING ERRCODE = '23505';
    END IF;

    RETURN jsonb_build_object(
      'decision_log_id', v_replay.id,
      'ok', TRUE,
      'state', 'replayed',
      'item_count', v_count
    );
  END IF;

  v_decision_id := public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'fieldops_cleaning_check',
    p_resource_type := 'fieldops_v2_cleaning_check',
    p_resource_id := v_check_id,
    p_decision_point := 'record_cleaning',
    p_decision_outcome := 'attested',
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id := p_idempotency_key,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'checked_ids', to_jsonb(p_checked_ids),
      'item_count', v_count,
      'photo_path', v_path,
      'actor_user_id', v_user_id,
      'required_cleaning_items', to_jsonb(v_required_ids)
    )),
    p_decision_reason := NULL,
    p_settings_resolution_id := NULL
  );

  INSERT INTO public.fieldops_v2_cleaning_checks (
    id, organization_id, user_id, checked_item_ids, photo_storage_path,
    decision_log_id, metadata
  ) VALUES (
    v_check_id, v_org, v_user_id, p_checked_ids, v_path, v_decision_id,
    jsonb_build_object('correlation_id', p_idempotency_key, 'required_cleaning_items', to_jsonb(v_required_ids))
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', 'attested',
    'check_id', v_check_id,
    'item_count', v_count
  );
END;
$$;

COMMENT ON FUNCTION public.record_fieldops_cleaning_check_v1(TEXT[], TEXT, UUID) IS
  'Mobile V2 daily cleaning attestation write. Enforces tenant scope, tasks.complete + routes.read RBAC permissions, row-driven cleaning_items, caller-owned fieldops-evidence photo artifact, and actor+payload bound idempotency on p_idempotency_key.';

REVOKE ALL ON FUNCTION public.record_fieldops_cleaning_check_v1(TEXT[], TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_fieldops_cleaning_check_v1(TEXT[], TEXT, UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION api.record_fieldops_cleaning_check_v1(TEXT[], TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.record_fieldops_cleaning_check_v1(TEXT[], TEXT, UUID) TO authenticated, service_role;

-------------------------------------------------------------------------------
-- 3) public.pass_fieldops_pre_shift_gate_v1
-------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.pass_fieldops_pre_shift_gate_v1(
  p_shift_id TEXT,
  p_health_ok BOOLEAN,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_claims JSONB := NULL;
  v_shift TEXT := NULLIF(btrim(COALESCE(p_shift_id, '')), '');
  v_shift_uuid UUID := NULL;
  v_shift_owned BOOLEAN := FALSE;
  v_replay RECORD;
  v_decision_id UUID;
  v_pass_id UUID := gen_random_uuid();
  v_readback JSONB;
  v_requirements JSONB;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'pass_fieldops_pre_shift_gate_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR COALESCE(public.current_user_scope_id(), v_org) IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'pass_fieldops_pre_shift_gate_v1 requires organization context'
      USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_claims := NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb;
  EXCEPTION WHEN others THEN
    v_claims := NULL;
  END;

  IF v_claims ? 'organization_id'
     AND (
       jsonb_typeof(v_claims->'organization_id') IS DISTINCT FROM 'string'
       OR lower(v_claims->>'organization_id') IS DISTINCT FROM v_org::text
     ) THEN
    RAISE EXCEPTION 'pass_fieldops_pre_shift_gate_v1 organization claim mismatch'
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_permission_v1('tasks.complete', v_org)
     OR NOT public.user_has_permission_v1('routes.read', v_org) THEN
    RAISE EXCEPTION 'pass_fieldops_pre_shift_gate_v1 requires tasks.complete and routes.read permissions'
      USING ERRCODE = '42501';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'pass_fieldops_pre_shift_gate_v1 requires idempotency_key'
      USING ERRCODE = '22023';
  END IF;
  IF v_shift IS NULL THEN
    RAISE EXCEPTION 'pass_fieldops_pre_shift_gate_v1 requires shift_id'
      USING ERRCODE = '22023';
  END IF;
  IF p_health_ok IS NULL THEN
    RAISE EXCEPTION 'pass_fieldops_pre_shift_gate_v1 requires health_ok'
      USING ERRCODE = '22023';
  END IF;

  BEGIN
    v_shift_uuid := v_shift::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    v_shift_uuid := NULL;
  END;

  IF v_shift_uuid IS NOT NULL THEN
    SELECT (
      EXISTS (
        SELECT 1
          FROM public.route_runs rr
         WHERE rr.id = v_shift_uuid
           AND rr.organization_id = v_org
           AND lower(COALESCE(rr.status, '')) NOT IN ('completed', 'canceled')
           AND (
             rr.driver_user_id = v_user_id
             OR (
               rr.driver_user_id IS NULL
               AND EXISTS (
                 SELECT 1
                   FROM public.route_run_assignments rra
                  WHERE rra.organization_id = v_org
                    AND rra.route_run_id = rr.id
                    AND rra.driver_user_id = v_user_id
                    AND rra.assignment_status IN ('assigned', 'acknowledged', 'accepted')
               )
             )
           )
      )
      OR EXISTS (
        SELECT 1
          FROM public.ops_sessions os
         WHERE os.id = v_shift_uuid
           AND os.organization_id = v_org
           AND os.actor_user_id = v_user_id
           AND os.session_type = 'driver_shift'
           AND os.closed_at IS NULL
           AND lower(COALESCE(os.status, '')) NOT IN ('closed', 'canceled', 'completed')
      )
    )
    INTO v_shift_owned;
  END IF;

  IF v_shift_owned IS NOT TRUE THEN
    RAISE EXCEPTION 'pass_fieldops_pre_shift_gate_v1 requires an assigned route or open driver shift for the caller'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
    FROM public.users u
   WHERE u.id = v_user_id
     AND u.organization_id = v_org
     FOR UPDATE;

  SELECT dl.id,
         dl.decision_inputs->>'actor_user_id' AS actor_user_id,
         dl.decision_inputs->>'shift_id' AS shift_id,
         (dl.decision_inputs->>'health_ok')::boolean AS health_ok
    INTO v_replay
    FROM public.decision_log dl
   WHERE dl.organization_id = v_org
     AND dl.decision_category = 'fieldops_pre_shift_gate'
     AND dl.correlation_id = p_idempotency_key
   ORDER BY dl.timestamp DESC
   LIMIT 1;

  IF FOUND THEN
    IF v_replay.actor_user_id IS DISTINCT FROM v_user_id::text
       OR v_replay.shift_id IS DISTINCT FROM v_shift
       OR v_replay.health_ok IS DISTINCT FROM p_health_ok THEN
      RAISE EXCEPTION 'pass_fieldops_pre_shift_gate_v1 idempotency_key conflict'
        USING ERRCODE = '23505';
    END IF;

    RETURN jsonb_build_object(
      'decision_log_id', v_replay.id,
      'ok', TRUE,
      'state', 'replayed',
      'shift_id', v_shift
    );
  END IF;

  IF p_health_ok THEN
    v_readback := public.resolve_fieldops_onboarding_readback_v1(
      'driver',
      jsonb_build_object('shift_id', v_shift)
    );
    v_requirements := COALESCE(v_readback->'requirements', '{}'::jsonb);
    IF COALESCE((v_requirements->>'docs_complete')::BOOLEAN, FALSE) IS NOT TRUE
       OR COALESCE((v_requirements->>'vehicle_submitted')::BOOLEAN, FALSE) IS NOT TRUE
       OR COALESCE((v_requirements->>'vehicle_photos_submitted')::BOOLEAN, FALSE) IS NOT TRUE
       OR COALESCE((v_requirements->>'cleaning_attested')::BOOLEAN, FALSE) IS NOT TRUE THEN
      RAISE EXCEPTION 'pass_fieldops_pre_shift_gate_v1 requires completed Mobile V2 onboarding and cleaning readiness before clearance'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  v_decision_id := public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'fieldops_pre_shift_gate',
    p_resource_type := 'fieldops_v2_pre_shift_pass',
    p_resource_id := v_pass_id,
    p_decision_point := 'pass_pre_shift',
    p_decision_outcome := CASE WHEN p_health_ok THEN 'cleared' ELSE 'blocked_health' END,
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id := p_idempotency_key,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'shift_id', v_shift,
      'health_ok', p_health_ok,
      'actor_user_id', v_user_id,
      'readiness_requirements', v_requirements
    )),
    p_decision_reason := NULL,
    p_settings_resolution_id := NULL
  );

  INSERT INTO public.fieldops_v2_pre_shift_passes (
    id, organization_id, user_id, shift_id, health_ok, decision_log_id, metadata
  ) VALUES (
    v_pass_id, v_org, v_user_id, v_shift, p_health_ok, v_decision_id,
    jsonb_build_object('correlation_id', p_idempotency_key)
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', CASE WHEN p_health_ok THEN 'cleared' ELSE 'blocked' END,
    'pass_id', v_pass_id,
    'shift_id', v_shift,
    'health_ok', p_health_ok
  );
END;
$$;

COMMENT ON FUNCTION public.pass_fieldops_pre_shift_gate_v1(TEXT, BOOLEAN, UUID) IS
  'Mobile V2 pre-shift gate write. Enforces tenant scope, tasks.complete + routes.read RBAC permissions, caller-assigned route or open driver shift ownership, and actor+payload bound idempotency. Health failures remain auditable as blocked_health, and health-ok clearance is fail-closed until onboarding, vehicle photos, and cleaning readiness are backend-confirmed.';

REVOKE ALL ON FUNCTION public.pass_fieldops_pre_shift_gate_v1(TEXT, BOOLEAN, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pass_fieldops_pre_shift_gate_v1(TEXT, BOOLEAN, UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION api.pass_fieldops_pre_shift_gate_v1(TEXT, BOOLEAN, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.pass_fieldops_pre_shift_gate_v1(TEXT, BOOLEAN, UUID) TO authenticated, service_role;

-------------------------------------------------------------------------------
-- 4) public.ui_confirm_route_run_departure_v1 & api wrapper
-------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.ui_confirm_route_run_departure_v1(
  p_input JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
SET row_security = on
AS $function$
DECLARE
  v_actor_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_is_platform BOOLEAN := COALESCE(public.is_platform_user(), FALSE);
  v_claims JSONB := NULL;
  v_input JSONB := COALESCE(p_input, '{}'::jsonb);
  v_route_run_id UUID := NULL;
  v_ops_session_id UUID := NULL;
  v_route_run public.route_runs%ROWTYPE;
  v_has_routes_write BOOLEAN := FALSE;
  v_has_routes_read BOOLEAN := FALSE;
BEGIN
  IF jsonb_typeof(v_input) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'ui_confirm_route_run_departure_v1 requires object input'
      USING ERRCODE = '22023';
  END IF;

  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'ui_confirm_route_run_departure_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_claims := NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb;
  EXCEPTION WHEN others THEN
    v_claims := NULL;
  END;

  IF NOT v_is_platform THEN
    IF v_org_id IS NULL
       OR v_scope_type IS DISTINCT FROM 'tenant'
       OR COALESCE(v_scope_id, v_org_id) IS DISTINCT FROM v_org_id THEN
      RAISE EXCEPTION 'ui_confirm_route_run_departure_v1 requires tenant organization context'
        USING ERRCODE = '42501';
    END IF;

    IF v_claims ? 'organization_id'
       AND (
         jsonb_typeof(v_claims->'organization_id') IS DISTINCT FROM 'string'
         OR lower(v_claims->>'organization_id') IS DISTINCT FROM v_org_id::text
       ) THEN
      RAISE EXCEPTION 'ui_confirm_route_run_departure_v1 organization claim mismatch'
        USING ERRCODE = '42501';
    END IF;

    IF NOT public.user_has_permission_v1('tasks.complete', v_org_id) THEN
      RAISE EXCEPTION 'ui_confirm_route_run_departure_v1 requires tasks.complete permission'
        USING ERRCODE = '42501';
    END IF;

    v_has_routes_write := public.user_has_permission_v1('routes.write', v_org_id);
    v_has_routes_read := public.user_has_permission_v1('routes.read', v_org_id);

    IF NOT v_has_routes_write AND NOT v_has_routes_read THEN
      RAISE EXCEPTION 'ui_confirm_route_run_departure_v1 requires routes.write or routes.read permission'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  BEGIN
    v_route_run_id := NULLIF(btrim(COALESCE(v_input->>'route_run_id', '')), '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'ui_confirm_route_run_departure_v1 invalid route_run_id'
      USING ERRCODE = '22P02';
  END;

  IF v_route_run_id IS NULL THEN
    RAISE EXCEPTION 'ui_confirm_route_run_departure_v1 requires route_run_id'
      USING ERRCODE = '23514';
  END IF;

  BEGIN
    v_ops_session_id := NULLIF(btrim(COALESCE(v_input->>'ops_session_id', '')), '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'ui_confirm_route_run_departure_v1 invalid ops_session_id'
      USING ERRCODE = '22P02';
  END;

  SELECT *
    INTO v_route_run
    FROM public.route_runs rr
   WHERE rr.id = v_route_run_id
     AND (v_is_platform OR rr.organization_id = v_org_id)
   LIMIT 1;

  IF v_route_run.id IS NULL THEN
    IF v_is_platform THEN
      RAISE EXCEPTION 'ui_confirm_route_run_departure_v1 route_run % not found', v_route_run_id
        USING ERRCODE = '23503';
    END IF;
    RAISE EXCEPTION 'ui_confirm_route_run_departure_v1 route_run % is not accessible', v_route_run_id
      USING ERRCODE = '42501';
  END IF;

  IF v_is_platform THEN
    IF NOT public.user_has_permission_v1('tasks.complete', v_route_run.organization_id) THEN
      RAISE EXCEPTION 'ui_confirm_route_run_departure_v1 requires tasks.complete permission'
        USING ERRCODE = '42501';
    END IF;
    v_has_routes_write := public.user_has_permission_v1('routes.write', v_route_run.organization_id);
    v_has_routes_read := public.user_has_permission_v1('routes.read', v_route_run.organization_id);
  END IF;

  IF NOT v_has_routes_write THEN
    IF NOT v_has_routes_read
       OR v_route_run.driver_user_id IS NULL
       OR v_route_run.driver_user_id IS DISTINCT FROM v_actor_id THEN
      RAISE EXCEPTION 'ui_confirm_route_run_departure_v1 requires assigned route ownership or routes.write permission'
        USING ERRCODE = '42501';
    END IF;

    IF v_ops_session_id IS NOT NULL THEN
      PERFORM 1
        FROM public.ops_sessions os
       WHERE os.id = v_ops_session_id
         AND os.organization_id = v_route_run.organization_id
         AND os.actor_user_id = v_actor_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'ui_confirm_route_run_departure_v1 ops_session % is not owned by the caller', v_ops_session_id
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  PERFORM 1
    FROM public.ui_route_run_visible_v1(v_route_run_id, 'read');

  RETURN public.confirm_route_run_departure_v1(v_input);
END;
$function$;

COMMENT ON FUNCTION public.ui_confirm_route_run_departure_v1(JSONB)
  IS 'Authenticated UI wrapper for canonical route departure confirmation. Enforces RBAC tasks.complete plus either routes.write or assigned driver ownership with routes.read, tenant/claim scope, ops_session ownership, route visibility, and scan-out readiness.';

REVOKE ALL ON FUNCTION public.ui_confirm_route_run_departure_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_confirm_route_run_departure_v1(JSONB) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.ui_confirm_route_run_departure_v1(
  p_input JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.ui_confirm_route_run_departure_v1($1);
$function$;

REVOKE ALL ON FUNCTION api.ui_confirm_route_run_departure_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.ui_confirm_route_run_departure_v1(JSONB) TO authenticated, service_role;

COMMIT;
