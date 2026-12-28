-- Only the organization itself and platform staff hand out roles and permissions and decide about requests for them.
--
-- These functions asked whether the caller holds the permission, but not for which level. An account that is limited to a
-- client or sender can hold such a permission for its own client, so assert_organization_level_v1() now asks for the level
-- as well. Four more rules come with it: nobody approves their own permission request; a review task is resolved at
-- organization level; finishing the queue task of a settings or access change needs the same review permission as deciding
-- about the change directly; and the person named as the giver of a role belongs to the
-- organization.
--
-- Organization accounts, platform staff and the service role keep their access. Signatures and grants of the replaced
-- functions do not change, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.assert_organization_level_v1(p_caller TEXT)
RETURNS VOID
LANGUAGE plpgsql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  IF NOT public.request_role_is_service_v1()
     AND COALESCE(public.current_user_scope_type() IN ('tenant', 'platform'), FALSE) IS FALSE THEN
    RAISE EXCEPTION '% requires an account of the organization', p_caller USING ERRCODE = '42501';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.assert_organization_level_v1(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_organization_level_v1(TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.rbac_create_role_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_decision_id UUID := gen_random_uuid();
  v_target_org UUID;
  v_key TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'key', '')), ''));
  v_name TEXT := NULLIF(btrim(COALESCE(p_args->>'name', '')), '');
  v_description TEXT := NULLIF(btrim(COALESCE(p_args->>'description', '')), '');
  v_is_active BOOLEAN := COALESCE((p_args->>'is_active')::boolean, TRUE);
  v_metadata JSONB := COALESCE(p_args->'metadata', '{}'::jsonb);
  v_role_id UUID;
  v_existing_id UUID;
  v_action TEXT;
  v_idempotent BOOLEAN := FALSE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'rbac_create_role_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('access_policy.approve');
  PERFORM public.assert_organization_level_v1('rbac_create_role_v1');

  IF v_key IS NULL THEN
    RAISE EXCEPTION 'rbac_create_role_v1 requires key'
      USING ERRCODE = '23502';
  END IF;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'rbac_create_role_v1 requires name'
      USING ERRCODE = '23502';
  END IF;

  v_target_org := COALESCE(NULLIF(p_args->>'organization_id', '')::uuid, v_org_id);
  IF v_target_org IS NULL THEN
    RAISE EXCEPTION 'rbac_create_role_v1 cannot resolve target organization'
      USING ERRCODE = '23502';
  END IF;
  IF v_org_id IS NOT NULL
     AND v_target_org <> v_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'rbac_create_role_v1 organization_id outside tenant scope'
      USING ERRCODE = '42501';
  END IF;

  -- Idempotent path: if a role with this (org, key) already exists, return it.
  SELECT id INTO v_existing_id
    FROM public.rbac_roles
   WHERE organization_id = v_target_org
     AND key = v_key
   LIMIT 1;

  IF v_existing_id IS NOT NULL THEN
    v_role_id := v_existing_id;
    v_action := 'noop';
    v_idempotent := TRUE;
  ELSE
    INSERT INTO public.rbac_roles (
      organization_id, key, name, description, is_active, metadata
    ) VALUES (
      v_target_org, v_key, v_name, v_description, v_is_active, v_metadata
    )
    RETURNING id INTO v_role_id;
    v_action := 'created';
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_target_org,
    'access_policy.rbac_create_role', 'rbac_role', v_role_id,
    'rbac_create_role_v1', v_action,
    jsonb_strip_nulls(jsonb_build_object(
      'key', v_key,
      'name', v_name,
      'description', v_description,
      'is_active', v_is_active,
      'idempotent_no_op', v_idempotent
    )),
    'rbac_create_role_v1', v_correlation_id::uuid
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_target_org, 'rbac_role.' || v_action, 'rbac_role', v_role_id,
    jsonb_strip_nulls(jsonb_build_object(
      'key', v_key,
      'name', v_name,
      'is_active', v_is_active,
      'idempotent_no_op', v_idempotent
    )),
    v_correlation_id::uuid, 'pending'
  );

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', true,
    'rbac_role_id', v_role_id,
    'action', v_action,
    'idempotent_no_op', v_idempotent,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  ));
END;
$function$;

CREATE OR REPLACE FUNCTION public.rbac_update_role_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_decision_id UUID := gen_random_uuid();
  v_role_id UUID := NULLIF(p_args->>'role_id', '')::uuid;
  v_name TEXT := NULLIF(btrim(COALESCE(p_args->>'name', '')), '');
  v_description TEXT := CASE WHEN p_args ? 'description'
                              THEN NULLIF(btrim(COALESCE(p_args->>'description', '')), '')
                              ELSE NULL END;
  v_description_present BOOLEAN := (p_args ? 'description');
  v_is_active_present BOOLEAN := (p_args ? 'is_active');
  v_is_active BOOLEAN := COALESCE((p_args->>'is_active')::boolean, TRUE);
  v_metadata_present BOOLEAN := (p_args ? 'metadata');
  v_metadata JSONB := COALESCE(p_args->'metadata', '{}'::jsonb);
  v_before public.rbac_roles%ROWTYPE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'rbac_update_role_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('access_policy.approve');
  PERFORM public.assert_organization_level_v1('rbac_update_role_v1');

  IF v_role_id IS NULL THEN
    RAISE EXCEPTION 'rbac_update_role_v1 requires role_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_before FROM public.rbac_roles WHERE id = v_role_id FOR UPDATE;
  IF v_before.id IS NULL THEN
    RAISE EXCEPTION 'rbac_update_role_v1 role % not found', v_role_id
      USING ERRCODE = '23503';
  END IF;
  IF v_org_id IS NOT NULL
     AND v_before.organization_id <> v_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'rbac_update_role_v1 role % outside tenant scope', v_role_id
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.rbac_roles
     SET name = COALESCE(v_name, name),
         description = CASE WHEN v_description_present THEN v_description ELSE description END,
         is_active = CASE WHEN v_is_active_present THEN v_is_active ELSE is_active END,
         metadata = CASE WHEN v_metadata_present THEN v_metadata ELSE metadata END,
         updated_at = now()
   WHERE id = v_role_id;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_before.organization_id,
    'access_policy.rbac_update_role', 'rbac_role', v_role_id,
    'rbac_update_role_v1', 'updated',
    jsonb_strip_nulls(jsonb_build_object(
      'name', v_name,
      'description', CASE WHEN v_description_present THEN to_jsonb(v_description) ELSE NULL END,
      'is_active', CASE WHEN v_is_active_present THEN to_jsonb(v_is_active) ELSE NULL END,
      'metadata_changed', v_metadata_present
    )),
    'rbac_update_role_v1', v_correlation_id::uuid
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_before.organization_id, 'rbac_role.updated', 'rbac_role', v_role_id,
    jsonb_strip_nulls(jsonb_build_object(
      'name', v_name,
      'is_active', CASE WHEN v_is_active_present THEN to_jsonb(v_is_active) ELSE NULL END
    )),
    v_correlation_id::uuid, 'pending'
  );

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', true,
    'rbac_role_id', v_role_id,
    'action', 'updated',
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  ));
END;
$function$;

CREATE OR REPLACE FUNCTION public.rbac_delete_role_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_decision_id UUID := gen_random_uuid();
  v_role_id UUID := NULLIF(p_args->>'role_id', '')::uuid;
  v_before public.rbac_roles%ROWTYPE;
  v_assignments_revoked INTEGER := 0;
  v_action TEXT;
  v_idempotent BOOLEAN := FALSE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'rbac_delete_role_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('access_policy.approve');
  PERFORM public.assert_organization_level_v1('rbac_delete_role_v1');

  IF v_role_id IS NULL THEN
    RAISE EXCEPTION 'rbac_delete_role_v1 requires role_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_before FROM public.rbac_roles WHERE id = v_role_id FOR UPDATE;
  IF v_before.id IS NULL THEN
    RAISE EXCEPTION 'rbac_delete_role_v1 role % not found', v_role_id
      USING ERRCODE = '23503';
  END IF;
  IF v_org_id IS NOT NULL
     AND v_before.organization_id <> v_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'rbac_delete_role_v1 role % outside tenant scope', v_role_id
      USING ERRCODE = '42501';
  END IF;

  IF v_before.is_active = FALSE THEN
    v_action := 'noop';
    v_idempotent := TRUE;
  ELSE
    UPDATE public.rbac_roles
       SET is_active = FALSE,
           updated_at = now()
     WHERE id = v_role_id;

    -- Atomically revoke all active assignments referencing this role.
    WITH revoked AS (
      UPDATE public.rbac_user_role_assignments
         SET revoked_at = now(),
             revoked_by_user_id = v_user_id,
             updated_at = now()
       WHERE role_id = v_role_id
         AND revoked_at IS NULL
       RETURNING id
    )
    SELECT count(*) INTO v_assignments_revoked FROM revoked;

    v_action := 'deleted';
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_before.organization_id,
    'access_policy.rbac_delete_role', 'rbac_role', v_role_id,
    'rbac_delete_role_v1', v_action,
    jsonb_strip_nulls(jsonb_build_object(
      'role_key', v_before.key,
      'assignments_revoked', v_assignments_revoked,
      'idempotent_no_op', v_idempotent
    )),
    'rbac_delete_role_v1', v_correlation_id::uuid
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_before.organization_id, 'rbac_role.' || v_action, 'rbac_role', v_role_id,
    jsonb_strip_nulls(jsonb_build_object(
      'role_key', v_before.key,
      'assignments_revoked', v_assignments_revoked,
      'idempotent_no_op', v_idempotent
    )),
    v_correlation_id::uuid, 'pending'
  );

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', true,
    'rbac_role_id', v_role_id,
    'action', v_action,
    'idempotent_no_op', v_idempotent,
    'assignments_revoked', v_assignments_revoked,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  ));
END;
$function$;

CREATE OR REPLACE FUNCTION public.rbac_grant_role_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_decision_id UUID := gen_random_uuid();
  v_target_org UUID;
  v_grant_user UUID := NULLIF(p_args->>'user_id', '')::uuid;
  v_role_id UUID := NULLIF(p_args->>'role_id', '')::uuid;
  v_assignment_id UUID;
  v_existing_id UUID;
  v_action TEXT;
  v_idempotent BOOLEAN := FALSE;
  v_user_org UUID;
  v_role_org UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'rbac_grant_role_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('access_policy.approve');
  PERFORM public.assert_organization_level_v1('rbac_grant_role_v1');

  IF v_grant_user IS NULL THEN
    RAISE EXCEPTION 'rbac_grant_role_v1 requires user_id'
      USING ERRCODE = '23502';
  END IF;
  IF v_role_id IS NULL THEN
    RAISE EXCEPTION 'rbac_grant_role_v1 requires role_id'
      USING ERRCODE = '23502';
  END IF;

  v_target_org := COALESCE(NULLIF(p_args->>'organization_id', '')::uuid, v_org_id);
  IF v_target_org IS NULL THEN
    RAISE EXCEPTION 'rbac_grant_role_v1 cannot resolve target organization'
      USING ERRCODE = '23502';
  END IF;
  IF v_org_id IS NOT NULL
     AND v_target_org <> v_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'rbac_grant_role_v1 organization_id outside tenant scope'
      USING ERRCODE = '42501';
  END IF;

  -- Pre-flight org consistency (also enforced by trigger; surfaces clearer error).
  SELECT u.organization_id INTO v_user_org FROM public.users u WHERE u.id = v_grant_user;
  SELECT r.organization_id INTO v_role_org FROM public.rbac_roles r WHERE r.id = v_role_id;
  IF v_user_org IS DISTINCT FROM v_target_org THEN
    RAISE EXCEPTION 'rbac_grant_role_v1 user % not found', v_grant_user
      USING ERRCODE = '23503';
  END IF;
  IF v_role_org IS DISTINCT FROM v_target_org THEN
    RAISE EXCEPTION 'rbac_grant_role_v1 role % not found', v_role_id
      USING ERRCODE = '23503';
  END IF;
  -- Idempotent path: active assignment already exists?
  SELECT id INTO v_existing_id
    FROM public.rbac_user_role_assignments
   WHERE organization_id = v_target_org
     AND user_id = v_grant_user
     AND role_id = v_role_id
     AND revoked_at IS NULL
   LIMIT 1;

  IF v_existing_id IS NOT NULL THEN
    v_assignment_id := v_existing_id;
    v_action := 'noop';
    v_idempotent := TRUE;
  ELSE
    INSERT INTO public.rbac_user_role_assignments (
      organization_id, user_id, role_id, assigned_by_user_id
    ) VALUES (
      v_target_org, v_grant_user, v_role_id, v_user_id
    )
    RETURNING id INTO v_assignment_id;
    v_action := 'granted';
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_target_org,
    'access_policy.rbac_grant_role', 'rbac_user_role_assignment', v_assignment_id,
    'rbac_grant_role_v1', v_action,
    jsonb_strip_nulls(jsonb_build_object(
      'user_id', v_grant_user,
      'role_id', v_role_id,
      'idempotent_no_op', v_idempotent
    )),
    'rbac_grant_role_v1', v_correlation_id::uuid
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_target_org, 'rbac_user_role_assignment.' || v_action, 'rbac_user_role_assignment', v_assignment_id,
    jsonb_strip_nulls(jsonb_build_object(
      'user_id', v_grant_user,
      'role_id', v_role_id,
      'idempotent_no_op', v_idempotent
    )),
    v_correlation_id::uuid, 'pending'
  );

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', true,
    'rbac_user_role_assignment_id', v_assignment_id,
    'action', v_action,
    'idempotent_no_op', v_idempotent,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  ));
END;
$function$;

CREATE OR REPLACE FUNCTION public.rbac_revoke_role_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_decision_id UUID := gen_random_uuid();
  v_assignment_id UUID := NULLIF(p_args->>'assignment_id', '')::uuid;
  v_target_user UUID := NULLIF(p_args->>'user_id', '')::uuid;
  v_role_id UUID := NULLIF(p_args->>'role_id', '')::uuid;
  v_target_org UUID;
  v_reason TEXT := NULLIF(btrim(COALESCE(p_args->>'reason', '')), '');
  v_before public.rbac_user_role_assignments%ROWTYPE;
  v_action TEXT;
  v_idempotent BOOLEAN := FALSE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'rbac_revoke_role_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('access_policy.approve');
  PERFORM public.assert_organization_level_v1('rbac_revoke_role_v1');

  -- Resolve assignment row.
  IF v_assignment_id IS NOT NULL THEN
    SELECT * INTO v_before
      FROM public.rbac_user_role_assignments
     WHERE id = v_assignment_id
     FOR UPDATE;
    IF v_before.id IS NULL THEN
      RAISE EXCEPTION 'rbac_revoke_role_v1 assignment % not found', v_assignment_id
        USING ERRCODE = '23503';
    END IF;
  ELSE
    IF v_target_user IS NULL OR v_role_id IS NULL THEN
      RAISE EXCEPTION 'rbac_revoke_role_v1 requires assignment_id or (user_id + role_id)'
        USING ERRCODE = '23502';
    END IF;
    v_target_org := COALESCE(NULLIF(p_args->>'organization_id', '')::uuid, v_org_id);
    IF v_target_org IS NULL THEN
      RAISE EXCEPTION 'rbac_revoke_role_v1 cannot resolve target organization'
        USING ERRCODE = '23502';
    END IF;
    SELECT * INTO v_before
      FROM public.rbac_user_role_assignments
     WHERE organization_id = v_target_org
       AND user_id = v_target_user
       AND role_id = v_role_id
       AND revoked_at IS NULL
     ORDER BY assigned_at DESC
     LIMIT 1
     FOR UPDATE;
    IF v_before.id IS NULL THEN
      -- No active assignment = idempotent no-op (already revoked).
      RETURN jsonb_strip_nulls(jsonb_build_object(
        'ok', true,
        'rbac_user_role_assignment_id', NULL,
        'action', 'noop',
        'idempotent_no_op', true,
        'correlation_id', v_correlation_id,
        'settings_resolution_id', v_decision_id
      ));
    END IF;
    v_assignment_id := v_before.id;
  END IF;

  -- Tenant scope guard.
  IF v_org_id IS NOT NULL
     AND v_before.organization_id <> v_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'rbac_revoke_role_v1 assignment % outside tenant scope', v_assignment_id
      USING ERRCODE = '42501';
  END IF;

  IF v_before.revoked_at IS NOT NULL THEN
    v_action := 'noop';
    v_idempotent := TRUE;
  ELSE
    UPDATE public.rbac_user_role_assignments
       SET revoked_at = now(),
           revoked_by_user_id = v_user_id,
           metadata = CASE WHEN v_reason IS NOT NULL
                           THEN COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('revoke_reason', v_reason)
                           ELSE metadata END,
           updated_at = now()
     WHERE id = v_assignment_id;
    v_action := 'revoked';
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_before.organization_id,
    'access_policy.rbac_revoke_role', 'rbac_user_role_assignment', v_assignment_id,
    'rbac_revoke_role_v1', v_action,
    jsonb_strip_nulls(jsonb_build_object(
      'user_id', v_before.user_id,
      'role_id', v_before.role_id,
      'reason', v_reason,
      'idempotent_no_op', v_idempotent
    )),
    'rbac_revoke_role_v1', v_correlation_id::uuid
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_before.organization_id, 'rbac_user_role_assignment.' || v_action,
    'rbac_user_role_assignment', v_assignment_id,
    jsonb_strip_nulls(jsonb_build_object(
      'user_id', v_before.user_id,
      'role_id', v_before.role_id,
      'reason', v_reason,
      'idempotent_no_op', v_idempotent
    )),
    v_correlation_id::uuid, 'pending'
  );

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', true,
    'rbac_user_role_assignment_id', v_assignment_id,
    'action', v_action,
    'idempotent_no_op', v_idempotent,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  ));
END;
$function$;

CREATE OR REPLACE FUNCTION public.grant_user_role_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_correlation_id UUID := gen_random_uuid();
  v_decision_id UUID := gen_random_uuid();
  v_target_user UUID := NULLIF(p_args->>'target_user_id', '')::uuid;
  v_role_key TEXT := NULLIF(btrim(COALESCE(p_args->>'role_key', '')), '');
  v_reason TEXT := NULLIF(btrim(COALESCE(p_args->>'reason', '')), '');
  v_target_org UUID;
  v_user_org UUID;
  v_role_id UUID;
  v_role_org UUID;
  v_assignment_id UUID;
  v_existing_id UUID;
  v_action TEXT;
  v_idempotent BOOLEAN := FALSE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'grant_user_role_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('users.manage');
  PERFORM public.assert_organization_level_v1('grant_user_role_v1');

  IF v_target_user IS NULL THEN
    RAISE EXCEPTION 'grant_user_role_v1 requires target_user_id'
      USING ERRCODE = '23502';
  END IF;
  IF v_role_key IS NULL THEN
    RAISE EXCEPTION 'grant_user_role_v1 requires role_key'
      USING ERRCODE = '23502';
  END IF;

  SELECT u.organization_id INTO v_user_org
    FROM public.users u
   WHERE u.id = v_target_user;
  IF v_user_org IS NULL THEN
    RAISE EXCEPTION 'grant_user_role_v1 target user % not found', v_target_user
      USING ERRCODE = '23503';
  END IF;

  v_target_org := COALESCE(NULLIF(p_args->>'organization_id', '')::uuid, v_user_org);
  IF v_org_id IS NOT NULL
     AND v_target_org <> v_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'grant_user_role_v1 target user % outside tenant scope', v_target_user
      USING ERRCODE = '42501';
  END IF;
  IF v_user_org <> v_target_org THEN
    RAISE EXCEPTION 'grant_user_role_v1 organization mismatch (user %, target %)',
      v_user_org, v_target_org
      USING ERRCODE = '23514';
  END IF;

  SELECT r.id, r.organization_id INTO v_role_id, v_role_org
    FROM public.rbac_roles r
   WHERE r.organization_id = v_target_org
     AND r.key = v_role_key
   LIMIT 1;
  IF v_role_id IS NULL THEN
    RAISE EXCEPTION 'grant_user_role_v1 role_key % not found in org %', v_role_key, v_target_org
      USING ERRCODE = '23503';
  END IF;
  IF v_role_org <> v_target_org THEN
    RAISE EXCEPTION 'grant_user_role_v1 role/org mismatch'
      USING ERRCODE = '23514';
  END IF;

  SELECT id INTO v_existing_id
    FROM public.rbac_user_role_assignments
   WHERE organization_id = v_target_org
     AND user_id = v_target_user
     AND role_id = v_role_id
     AND revoked_at IS NULL
   LIMIT 1;

  IF v_existing_id IS NOT NULL THEN
    v_assignment_id := v_existing_id;
    v_action := 'noop';
    v_idempotent := TRUE;
  ELSE
    INSERT INTO public.rbac_user_role_assignments (
      organization_id, user_id, role_id, assigned_by_user_id, metadata
    ) VALUES (
      v_target_org, v_target_user, v_role_id, v_user_id,
      CASE WHEN v_reason IS NOT NULL
           THEN jsonb_build_object('grant_reason', v_reason)
           ELSE '{}'::jsonb END
    )
    RETURNING id INTO v_assignment_id;
    v_action := 'granted';
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_target_org,
    'users.grant_role', 'rbac_user_role_assignment', v_assignment_id,
    'grant_user_role_v1', v_action,
    jsonb_strip_nulls(jsonb_build_object(
      'target_user_id', v_target_user,
      'role_id', v_role_id,
      'role_key', v_role_key,
      'reason', v_reason,
      'idempotent_no_op', v_idempotent
    )),
    'grant_user_role_v1', v_correlation_id
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_target_org, 'users.role_' || v_action, 'rbac_user_role_assignment', v_assignment_id,
    jsonb_strip_nulls(jsonb_build_object(
      'target_user_id', v_target_user,
      'role_id', v_role_id,
      'role_key', v_role_key,
      'reason', v_reason,
      'idempotent_no_op', v_idempotent
    )),
    v_correlation_id, 'pending'
  );

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', true,
    'rbac_user_role_assignment_id', v_assignment_id,
    'action', v_action,
    'idempotent_no_op', v_idempotent,
    'target_user_id', v_target_user,
    'role_id', v_role_id,
    'role_key', v_role_key,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  ));
END;
$function$;

CREATE OR REPLACE FUNCTION public.revoke_user_role_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_correlation_id UUID := gen_random_uuid();
  v_decision_id UUID := gen_random_uuid();
  v_target_user UUID := NULLIF(p_args->>'target_user_id', '')::uuid;
  v_role_key TEXT := NULLIF(btrim(COALESCE(p_args->>'role_key', '')), '');
  v_reason TEXT := NULLIF(btrim(COALESCE(p_args->>'reason', '')), '');
  v_target_org UUID;
  v_user_org UUID;
  v_role_id UUID;
  v_role_org UUID;
  v_before public.rbac_user_role_assignments%ROWTYPE;
  v_action TEXT;
  v_idempotent BOOLEAN := FALSE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'revoke_user_role_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('users.manage');
  PERFORM public.assert_organization_level_v1('revoke_user_role_v1');

  IF v_target_user IS NULL THEN
    RAISE EXCEPTION 'revoke_user_role_v1 requires target_user_id'
      USING ERRCODE = '23502';
  END IF;
  IF v_role_key IS NULL THEN
    RAISE EXCEPTION 'revoke_user_role_v1 requires role_key'
      USING ERRCODE = '23502';
  END IF;

  SELECT u.organization_id INTO v_user_org
    FROM public.users u
   WHERE u.id = v_target_user;
  IF v_user_org IS NULL
     OR (NOT COALESCE(public.is_platform_user(), FALSE) AND v_user_org IS DISTINCT FROM v_org_id) THEN
    RAISE EXCEPTION 'revoke_user_role_v1 target user % not found', v_target_user
      USING ERRCODE = '23503';
  END IF;

  v_target_org := COALESCE(NULLIF(p_args->>'organization_id', '')::uuid, v_user_org);
  IF v_org_id IS NOT NULL
     AND v_target_org <> v_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'revoke_user_role_v1 target user % outside tenant scope', v_target_user
      USING ERRCODE = '42501';
  END IF;
  IF v_user_org <> v_target_org THEN
    RAISE EXCEPTION 'revoke_user_role_v1 target user % not found', v_target_user
      USING ERRCODE = '23503';
  END IF;

  SELECT r.id, r.organization_id INTO v_role_id, v_role_org
    FROM public.rbac_roles r
   WHERE r.organization_id = v_target_org
     AND r.key = v_role_key
   LIMIT 1;
  IF v_role_id IS NULL THEN
    INSERT INTO public.decision_log (
      id, organization_id, decision_category, resource_type, resource_id,
      decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
    ) VALUES (
      v_decision_id, v_target_org,
      'users.revoke_role', 'user', v_target_user,
      'revoke_user_role_v1', 'noop',
      jsonb_strip_nulls(jsonb_build_object(
        'target_user_id', v_target_user,
        'role_key', v_role_key,
        'reason', v_reason,
        'idempotent_no_op', true,
        'noop_reason', 'role_key_not_found'
      )),
      'revoke_user_role_v1', v_correlation_id
    );
    RETURN jsonb_strip_nulls(jsonb_build_object(
      'ok', true,
      'rbac_user_role_assignment_id', NULL,
      'action', 'noop',
      'idempotent_no_op', true,
      'target_user_id', v_target_user,
      'role_key', v_role_key,
      'correlation_id', v_correlation_id,
      'settings_resolution_id', v_decision_id
    ));
  END IF;
  IF v_role_org <> v_target_org THEN
    RAISE EXCEPTION 'revoke_user_role_v1 role/org mismatch'
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_before
    FROM public.rbac_user_role_assignments
   WHERE organization_id = v_target_org
     AND user_id = v_target_user
     AND role_id = v_role_id
     AND revoked_at IS NULL
   ORDER BY assigned_at DESC
   LIMIT 1
   FOR UPDATE;

  IF v_before.id IS NULL THEN
    v_action := 'noop';
    v_idempotent := TRUE;
  ELSE
    UPDATE public.rbac_user_role_assignments
       SET revoked_at = now(),
           revoked_by_user_id = v_user_id,
           metadata = CASE WHEN v_reason IS NOT NULL
                           THEN COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('revoke_reason', v_reason)
                           ELSE metadata END,
           updated_at = now()
     WHERE id = v_before.id;
    v_action := 'revoked';
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_target_org,
    'users.revoke_role',
    CASE WHEN v_before.id IS NULL THEN 'user' ELSE 'rbac_user_role_assignment' END,
    COALESCE(v_before.id, v_target_user),
    'revoke_user_role_v1', v_action,
    jsonb_strip_nulls(jsonb_build_object(
      'target_user_id', v_target_user,
      'role_id', v_role_id,
      'role_key', v_role_key,
      'reason', v_reason,
      'idempotent_no_op', v_idempotent
    )),
    'revoke_user_role_v1', v_correlation_id
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_target_org,
    'users.role_' || v_action,
    CASE WHEN v_before.id IS NULL THEN 'user' ELSE 'rbac_user_role_assignment' END,
    COALESCE(v_before.id, v_target_user),
    jsonb_strip_nulls(jsonb_build_object(
      'target_user_id', v_target_user,
      'role_id', v_role_id,
      'role_key', v_role_key,
      'reason', v_reason,
      'idempotent_no_op', v_idempotent
    )),
    v_correlation_id, 'pending'
  );

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', true,
    'rbac_user_role_assignment_id', v_before.id,
    'action', v_action,
    'idempotent_no_op', v_idempotent,
    'target_user_id', v_target_user,
    'role_id', v_role_id,
    'role_key', v_role_key,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  ));
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_review_capability_grant_request_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_args jsonb := COALESCE(p_args, '{}'::jsonb);
  v_actor_user_id uuid := auth.uid();
  v_actor_org_id uuid := public.current_user_org_id();
  v_is_service boolean := public.request_role_is_service_v1();
  v_request_id uuid := COALESCE(
    NULLIF(v_args->>'request_id', '')::uuid,
    NULLIF(v_args->>'capability_grant_request_id', '')::uuid
  );
  v_decision_input text := lower(NULLIF(btrim(COALESCE(v_args->>'decision', v_args->>'status')), ''));
  v_decision text;
  v_notes text := NULLIF(btrim(COALESCE(v_args->>'decision_notes', v_args->>'notes', '')), '');
  v_request public.capability_grant_requests%ROWTYPE;
  v_target_org_id uuid;
  v_permission_id uuid;
  v_permission_label text;
  v_role_key text;
  v_role_name text;
  v_role_id uuid;
  v_role_permission_id uuid;
  v_assignment_id uuid;
  v_create_role_result jsonb;
  v_grant_role_result jsonb;
  v_correlation_id uuid := gen_random_uuid();
  v_decision_log_id uuid := gen_random_uuid();
  v_metadata_patch jsonb;
  v_readback jsonb;
BEGIN
  IF v_actor_user_id IS NULL AND NOT v_is_service THEN
    RAISE EXCEPTION 'ui_review_capability_grant_request_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('access_policy.approve');
  PERFORM public.assert_organization_level_v1('ui_review_capability_grant_request_v1');

  IF v_request_id IS NULL THEN
    RAISE EXCEPTION 'ui_review_capability_grant_request_v1 requires request_id'
      USING ERRCODE = '23502';
  END IF;

  IF v_decision_input IN ('approve', 'approved') THEN
    v_decision := 'approved';
  ELSIF v_decision_input IN ('deny', 'denied', 'reject', 'rejected') THEN
    v_decision := 'denied';
  ELSE
    RAISE EXCEPTION 'ui_review_capability_grant_request_v1 invalid decision %', COALESCE(v_decision_input, '<null>')
      USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_request
    FROM public.capability_grant_requests
   WHERE id = v_request_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ui_review_capability_grant_request_v1 request % not found', v_request_id
      USING ERRCODE = 'P0002';
  END IF;

  IF NOT v_is_service
     AND v_actor_org_id IS NOT NULL
     AND v_request.organization_id <> v_actor_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'ui_review_capability_grant_request_v1 request outside tenant scope'
      USING ERRCODE = '42501';
  END IF;

  IF v_decision = 'approved' AND NOT v_is_service AND v_actor_user_id IN (v_request.requested_by, v_request.target_user_id) THEN
    RAISE EXCEPTION 'ui_review_capability_grant_request_v1 cannot approve your own request'
      USING ERRCODE = '42501';
  END IF;

  IF v_request.status <> 'pending' THEN
    RAISE EXCEPTION 'ui_review_capability_grant_request_v1 request % is already %', v_request_id, v_request.status
      USING ERRCODE = '22023';
  END IF;

  IF v_decision = 'approved' THEN
    IF v_request.target_user_id IS NULL THEN
      RAISE EXCEPTION 'ui_review_capability_grant_request_v1 approved request requires target_user_id'
        USING ERRCODE = '23502';
    END IF;

    SELECT u.organization_id
      INTO v_target_org_id
      FROM public.users u
     WHERE u.id = v_request.target_user_id;

    IF v_target_org_id IS NULL THEN
      RAISE EXCEPTION 'ui_review_capability_grant_request_v1 target user % not found', v_request.target_user_id
        USING ERRCODE = '23503';
    END IF;

    IF v_target_org_id <> v_request.organization_id THEN
      RAISE EXCEPTION 'ui_review_capability_grant_request_v1 target user is outside request organization'
        USING ERRCODE = '42501';
    END IF;

    SELECT lv.id, lv.label
      INTO v_permission_id, v_permission_label
      FROM public.lookup_values lv
      JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
     WHERE ld.category = 'rbac_permission'
       AND lv.value = v_request.capability_key
       AND COALESCE(lv.status, 'active') = 'active'
     LIMIT 1;

    IF v_permission_id IS NULL THEN
      RAISE EXCEPTION 'ui_review_capability_grant_request_v1 capability % is not an active RBAC permission', v_request.capability_key
        USING ERRCODE = '23503';
    END IF;

    v_role_key := left(
      'access_request_' || regexp_replace(
        trim(both '_' from regexp_replace(lower(v_request.capability_key), '[^a-z0-9]+', '_', 'g')),
        '_{2,}',
        '_',
        'g'
      ),
      120
    );
    v_role_name := COALESCE(v_permission_label, initcap(replace(v_request.capability_key, '.', ' '))) || ' access request';

    v_create_role_result := public.rbac_create_role_v1(jsonb_build_object(
      'organization_id', v_request.organization_id,
      'key', v_role_key,
      'name', v_role_name,
      'description', 'Auto-created from approved capability grant requests.',
      'is_active', true,
      'metadata', jsonb_build_object(
        'source', 'ui_review_capability_grant_request_v1',
        'capability_key', v_request.capability_key,
        'last_request_id', v_request.id
      )
    ));
    v_role_id := NULLIF(v_create_role_result->>'rbac_role_id', '')::uuid;

    IF v_role_id IS NULL THEN
      RAISE EXCEPTION 'ui_review_capability_grant_request_v1 could not resolve RBAC role for request %', v_request.id
        USING ERRCODE = 'P0002';
    END IF;

    UPDATE public.rbac_roles
       SET is_active = true,
           name = v_role_name,
           metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
             'source', 'ui_review_capability_grant_request_v1',
             'capability_key', v_request.capability_key,
             'last_request_id', v_request.id
           ),
           updated_at = now()
     WHERE id = v_role_id;

    INSERT INTO public.rbac_role_permissions (
      organization_id, role_id, permission_id, granted_by_user_id, metadata
    ) VALUES (
      v_request.organization_id,
      v_role_id,
      v_permission_id,
      v_actor_user_id,
      jsonb_build_object(
        'source', 'ui_review_capability_grant_request_v1',
        'request_id', v_request.id
      )
    )
    ON CONFLICT (role_id, permission_id) DO UPDATE
      SET granted_by_user_id = COALESCE(public.rbac_role_permissions.granted_by_user_id, EXCLUDED.granted_by_user_id),
          metadata = public.rbac_role_permissions.metadata || EXCLUDED.metadata,
          updated_at = now()
    RETURNING id INTO v_role_permission_id;

    v_grant_role_result := public.rbac_grant_role_v1(jsonb_build_object(
      'organization_id', v_request.organization_id,
      'user_id', v_request.target_user_id,
      'role_id', v_role_id
    ));
    v_assignment_id := NULLIF(v_grant_role_result->>'rbac_user_role_assignment_id', '')::uuid;

    IF v_assignment_id IS NULL THEN
      RAISE EXCEPTION 'ui_review_capability_grant_request_v1 could not resolve RBAC assignment for request %', v_request.id
        USING ERRCODE = 'P0002';
    END IF;

    UPDATE public.rbac_user_role_assignments
       SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
             'source', 'ui_review_capability_grant_request_v1',
             'request_id', v_request.id,
             'capability_key', v_request.capability_key
           ),
           updated_at = now()
     WHERE id = v_assignment_id;
  END IF;

  v_metadata_patch := jsonb_strip_nulls(jsonb_build_object(
    'reviewed_via', 'ui_review_capability_grant_request_v1',
    'reviewed_at', now(),
    'review_decision', v_decision,
    'review_correlation_id', v_correlation_id,
    'previous_decision_log_id', v_request.decision_log_id,
    'approved_role_id', v_role_id,
    'approved_permission_id', v_permission_id,
    'approved_role_permission_id', v_role_permission_id,
    'approved_assignment_id', v_assignment_id
  ));

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, decision_reason,
    performed_by_system, correlation_id
  ) VALUES (
    v_decision_log_id,
    v_request.organization_id,
    'access_policy.request_review',
    'capability_grant_request',
    v_request.id,
    'ui_review_capability_grant_request_v1',
    CASE WHEN v_decision = 'denied' THEN 'rejected' ELSE v_decision END,
    jsonb_strip_nulls(jsonb_build_object(
      'capability_key', v_request.capability_key,
      'scope_type', v_request.scope_type,
      'scope_id', v_request.scope_id,
      'target_user_id', v_request.target_user_id,
      'rbac_role_id', v_role_id,
      'rbac_role_permission_id', v_role_permission_id,
      'rbac_user_role_assignment_id', v_assignment_id
    )),
    v_notes,
    'ui_review_capability_grant_request_v1',
    v_correlation_id
  );

  UPDATE public.capability_grant_requests
     SET status = v_decision,
         decided_by = v_actor_user_id,
         decided_at = now(),
         decision_notes = v_notes,
         correlation_id = v_correlation_id::text,
         decision_log_id = v_decision_log_id,
         settings_resolution_id = v_decision_log_id,
         metadata = COALESCE(metadata, '{}'::jsonb) || v_metadata_patch,
         updated_at = now()
   WHERE id = v_request.id;

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_request.organization_id,
    CASE WHEN v_decision = 'approved'
      THEN 'capability_grant_request.approved'
      ELSE 'capability_grant_request.denied'
    END,
    'capability_grant_request',
    v_request.id,
    jsonb_strip_nulls(jsonb_build_object(
      'capability_key', v_request.capability_key,
      'target_user_id', v_request.target_user_id,
      'rbac_role_id', v_role_id,
      'rbac_role_permission_id', v_role_permission_id,
      'rbac_user_role_assignment_id', v_assignment_id,
      'decision_notes', v_notes
    )),
    v_correlation_id,
    'completed'
  );

  SELECT to_jsonb(row)
    INTO v_readback
    FROM public.v_capability_grant_request_directory row
   WHERE row.id = v_request.id;

  RETURN jsonb_build_object(
    'ok', true,
    'capability_grant_request_id', v_request.id,
    'status', v_decision,
    'decision', v_decision,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_log_id,
    'decision_log_id', v_decision_log_id,
    'rbac_role_id', v_role_id,
    'rbac_role_permission_id', v_role_permission_id,
    'rbac_user_role_assignment_id', v_assignment_id,
    'request_readback', v_readback
  );
END;
$function$;

CREATE OR REPLACE FUNCTION api.provision_rbac_roles_from_templates_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_args jsonb := COALESCE(p_args, '{}'::jsonb);
  v_actor_user_id uuid := auth.uid();
  v_actor_org_id uuid := public.current_user_org_id();
  v_target_org_id uuid;
  v_template_keys text[];
  v_granted_by_user_id uuid;
  v_roles jsonb := '[]'::jsonb;
  v_first_role_id uuid;
BEGIN
  IF v_actor_user_id IS NULL AND NOT public.request_role_is_service_v1() THEN
    RAISE EXCEPTION 'provision_rbac_roles_from_templates_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('access_policy.approve');
  PERFORM public.assert_organization_level_v1('provision_rbac_roles_from_templates_v1');

  v_target_org_id := COALESCE(NULLIF(v_args->>'organization_id', '')::uuid, v_actor_org_id);
  IF v_target_org_id IS NULL THEN
    RAISE EXCEPTION 'provision_rbac_roles_from_templates_v1 cannot resolve target organization'
      USING ERRCODE = '23502';
  END IF;

  IF v_actor_org_id IS NOT NULL
     AND v_target_org_id <> v_actor_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'provision_rbac_roles_from_templates_v1 organization_id outside tenant scope'
      USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(v_args->'template_keys') = 'array' THEN
    SELECT array_agg(template_key ORDER BY template_key)
      INTO v_template_keys
      FROM (
        SELECT DISTINCT NULLIF(btrim(value), '') AS template_key
          FROM jsonb_array_elements_text(v_args->'template_keys') AS t(value)
      ) s
     WHERE template_key IS NOT NULL;
  ELSIF NULLIF(btrim(COALESCE(v_args->>'template_key', '')), '') IS NOT NULL THEN
    v_template_keys := ARRAY[NULLIF(btrim(v_args->>'template_key'), '')];
  ELSE
    v_template_keys := NULL;
  END IF;

  v_granted_by_user_id := COALESCE(
    NULLIF(v_args->>'granted_by_user_id', '')::uuid,
    NULLIF(v_args->>'actor_user_id', '')::uuid,
    v_actor_user_id
  );

  IF v_granted_by_user_id IS DISTINCT FROM v_actor_user_id AND NOT public.is_platform_user() AND NOT EXISTS (
    SELECT 1 FROM public.users u WHERE u.id = v_granted_by_user_id AND u.organization_id = v_target_org_id
  ) THEN
    RAISE EXCEPTION 'provision_rbac_roles_from_templates_v1 granted_by_user_id not found'
      USING ERRCODE = '23503';
  END IF;

  WITH provisioned AS (
    SELECT p.template_key, p.role_id, p.created
      FROM public.provision_rbac_roles_from_templates_v1(
        v_target_org_id,
        v_template_keys,
        v_granted_by_user_id
      ) AS p
  )
  SELECT
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'template_key', p.template_key,
          'role_id', p.role_id,
          'created', p.created
        )
        ORDER BY p.template_key
      ),
      '[]'::jsonb
    ),
    (
      SELECT p_first.role_id
        FROM provisioned p_first
       ORDER BY p_first.template_key
       LIMIT 1
    )
    INTO v_roles, v_first_role_id
    FROM provisioned p;

  RETURN jsonb_build_object(
    'ok', true,
    'rbac_role_id', v_first_role_id,
    'rbac_roles', v_roles,
    'organization_id', v_target_org_id,
    'template_keys', COALESCE(to_jsonb(v_template_keys), 'null'::jsonb),
    'correlation_id', gen_random_uuid()
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.resolve_manual_review_task_v1(p_task_id uuid, p_resolution_outcome text, p_resolution_notes text DEFAULT NULL::text)
 RETURNS manual_review_tasks
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID;
  v_task public.manual_review_tasks%ROWTYPE;
  v_outcome TEXT := lower(COALESCE(NULLIF(p_resolution_outcome, ''), ''));
BEGIN
  SELECT auth.uid() INTO v_user_id;
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_manual_review_task_v1 requires an authenticated user';
  END IF;
  IF NOT public.user_has_resource_capability_v1('manual_review_tasks','write') THEN
    RAISE EXCEPTION 'resolve_manual_review_task_v1 requires manual_review.resolve capability';
  END IF;
  PERFORM public.assert_organization_level_v1('resolve_manual_review_task_v1');
  IF v_outcome NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'Unsupported resolution_outcome % (expected approved|rejected)', p_resolution_outcome
      USING ERRCODE = '23514';
  END IF;

  SELECT *
    INTO v_task
    FROM public.manual_review_tasks mrt
   WHERE mrt.id = p_task_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'manual_review_task not found: %', p_task_id;
  END IF;

  IF NOT public.is_platform_user() AND v_task.organization_id <> public.current_user_org_id() THEN
    RAISE EXCEPTION 'manual_review_task % is outside current tenant scope', p_task_id
      USING ERRCODE = '42501';
  END IF;

  IF v_task.status = 'resolved' THEN
    RETURN v_task;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.settings_versions sv
     WHERE sv.requested_by = v_user_id
       AND (
         (v_task.resource_type = 'settings_version' AND sv.id = v_task.resource_id)
         OR (
           v_task.task_type = 'settings_approval'
           AND (v_task.resource_type IS DISTINCT FROM 'settings_version' OR v_task.resource_id IS NULL)
           AND EXISTS (
             SELECT 1
               FROM public.workflow_runs wr
              WHERE wr.id::text = v_task.metadata->>'workflow_run_id'
                AND wr.context->>'resource_id' = sv.id::text
                AND public.resolve_workflow_context_org_id(wr.context, wr.workflow_template_id) = v_task.organization_id
           )
         )
       )
  ) OR EXISTS (
    SELECT 1
      FROM public.zone_override_requests zor
     WHERE zor.organization_id = v_task.organization_id
       AND zor.requested_by = v_user_id
       AND (
         zor.manual_review_task_id = v_task.id
         OR (v_task.resource_type = 'zone_override_request' AND zor.id = v_task.resource_id)
       )
  ) THEN
    RAISE EXCEPTION 'resolve_manual_review_task_v1 cannot resolve your own request'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.manual_review_tasks
     SET status = 'resolved',
         resolution_outcome = v_outcome,
         resolution_notes = p_resolution_notes,
         resolved_by = v_user_id,
         resolved_at = now(),
         updated_at = now()
   WHERE id = p_task_id
   RETURNING * INTO v_task;

  PERFORM public.log_decision(
      p_organization_id := v_task.organization_id,
      p_decision_category := 'manual_review',
      p_resource_type := 'manual_review_task',
      p_resource_id := p_task_id,
      p_decision_point := 'resolve_task',
      p_decision_outcome := v_outcome,
      p_performed_by_system := 'resolve_manual_review_task_v1',
      p_correlation_id := NULL,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'task_type', v_task.task_type,
        'resource_type', v_task.resource_type,
        'resource_id', v_task.resource_id
      )),
      p_decision_reason := p_resolution_notes
  );

  RETURN v_task;
END;
$function$;

CREATE OR REPLACE FUNCTION public.settings_approval_operator_task_resolve_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_task_type_key TEXT;
  v_manual_review_task_id UUID;
  v_outcome TEXT;
  v_user_id UUID;
  v_review public.manual_review_tasks%ROWTYPE;
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RETURN NEW;
  END IF;

  IF COALESCE(NEW.status, '') IS NOT DISTINCT FROM COALESCE(OLD.status, '') THEN
    RETURN NEW;
  END IF;

  SELECT tt.key
    INTO v_task_type_key
    FROM public.task_types tt
   WHERE tt.id = NEW.task_type_id;

  IF v_task_type_key IS DISTINCT FROM 'settings_approval' THEN
    RETURN NEW;
  END IF;

  BEGIN
    v_manual_review_task_id := NULLIF(NEW.metadata->>'manual_review_task_id', '')::uuid;
  EXCEPTION
    WHEN others THEN
      v_manual_review_task_id := NULL;
  END;

  IF v_manual_review_task_id IS NULL THEN
    RETURN NEW;
  END IF;

  v_outcome := CASE
    WHEN lower(NEW.status) IN ('completed', 'approved') THEN 'approved'
    WHEN lower(NEW.status) IN ('rejected', 'canceled', 'cancelled') THEN 'rejected'
    ELSE NULL
  END;

  IF v_outcome IS NULL THEN
    RETURN NEW;
  END IF;

  -- The task names its review, but only the review itself says which task was made for it.
  SELECT *
    INTO v_review
    FROM public.manual_review_tasks mrt
   WHERE mrt.id = v_manual_review_task_id
     AND mrt.organization_id = NEW.organization_id
     AND mrt.task_type = 'settings_approval'
     AND mrt.metadata->>'operator_task_id' = NEW.id::text
   FOR UPDATE;

  IF NOT FOUND OR v_review.status = 'resolved' THEN
    RETURN NEW;
  END IF;

  SELECT auth.uid() INTO v_user_id;

  -- Finishing the task decides about the change, so it needs what the direct decision needs. A job without a person can
  -- close an open change, but not approve it.
  IF v_user_id IS NOT NULL THEN
    PERFORM public.assert_organization_level_v1('settings_approval_operator_task_resolve_v1');
    IF NOT public.is_platform_user() AND v_review.organization_id IS DISTINCT FROM public.current_user_org_id() THEN
      RAISE EXCEPTION 'settings_approval_operator_task_resolve_v1 review is outside the organization of the account' USING ERRCODE = '42501';
    END IF;
    IF NOT public.user_has_resource_capability_v1('manual_review_tasks', 'write') THEN
      RAISE EXCEPTION 'settings_approval_operator_task_resolve_v1 requires manual_review.resolve capability' USING ERRCODE = '42501';
    END IF;
  ELSIF v_outcome = 'approved' THEN
    RAISE EXCEPTION 'settings_approval_operator_task_resolve_v1 needs a person who approves' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.settings_versions sv
     WHERE sv.requested_by = v_user_id
       AND (
         (v_review.resource_type = 'settings_version' AND sv.id = v_review.resource_id)
         OR (
           v_review.task_type = 'settings_approval'
           AND (v_review.resource_type IS DISTINCT FROM 'settings_version' OR v_review.resource_id IS NULL)
           AND EXISTS (
             SELECT 1
               FROM public.workflow_runs wr
              WHERE wr.id::text = v_review.metadata->>'workflow_run_id'
                AND wr.context->>'resource_id' = sv.id::text
                AND public.resolve_workflow_context_org_id(wr.context, wr.workflow_template_id) = v_review.organization_id
           )
         )
       )
  ) THEN
    RAISE EXCEPTION 'settings_approval_operator_task_resolve_v1 cannot resolve your own request'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.manual_review_tasks
     SET status = 'resolved',
         resolution_outcome = v_outcome,
         resolution_notes = COALESCE(NULLIF(NEW.status_reason, ''), 'Resolved from operator Review Queue task'),
         resolved_by = v_user_id,
         resolved_at = now(),
         metadata = jsonb_strip_nulls(COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
           'operator_task_id', NEW.id,
           'operator_task_status', NEW.status
         )),
         updated_at = now()
   WHERE id = v_manual_review_task_id;

  PERFORM public.log_decision(
    p_organization_id := v_review.organization_id,
    p_decision_category := 'manual_review',
    p_resource_type := 'manual_review_task',
    p_resource_id := v_manual_review_task_id,
    p_decision_point := 'resolve_task',
    p_decision_outcome := v_outcome,
    p_performed_by_system := 'settings_approval_operator_task_resolve_v1',
    p_correlation_id := NULL,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'operator_task_id', NEW.id,
      'operator_task_status', NEW.status,
      'task_type', 'settings_approval',
      'resource_type', v_review.resource_type,
      'resource_id', v_review.resource_id
    )),
    p_decision_reason := COALESCE(NULLIF(NEW.status_reason, ''), 'Resolved from operator Review Queue task')
  );

  RETURN NEW;
END;
$function$;

COMMIT;
