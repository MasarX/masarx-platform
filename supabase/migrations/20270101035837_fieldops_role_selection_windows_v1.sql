-- Role preferences do not grant access. These selectors have no hierarchy
-- node to authorize, so only the unscoped effective projection can supply roles.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE OR REPLACE FUNCTION public.auth_set_active_role_v1(p_role_key TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_caller_org UUID;
  v_normalized_role TEXT;
  v_capability_keys TEXT[];
  v_correlation_id UUID := gen_random_uuid();
  v_decision_log_id UUID;
  v_existing_role TEXT;
  v_outcome TEXT;
  v_switched_at TIMESTAMPTZ;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'auth_set_active_role_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_normalized_role := lower(btrim(COALESCE(p_role_key, '')));
  IF v_normalized_role = '' THEN
    RAISE EXCEPTION 'auth_set_active_role_v1: role_key required'
      USING ERRCODE = '22023';
  END IF;

  v_caller_org := public.current_user_org_id();
  IF v_caller_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_caller_org
     OR (auth.jwt() ? 'organization_id'
         AND (
           jsonb_typeof(auth.jwt()->'organization_id') IS DISTINCT FROM 'string'
           OR lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_caller_org::text
         )) THEN
    RAISE EXCEPTION 'auth_set_active_role_v1: caller has no organization context'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM public.rbac_effective_assignments_v1 a
      JOIN public.rbac_roles r
        ON r.id = a.role_id AND r.organization_id = a.organization_id AND r.is_active
     WHERE a.user_id = v_user_id
       AND a.organization_id = v_caller_org
       AND lower(COALESCE(NULLIF(r.metadata->>'mobile_v2_role', ''), r.key)) = v_normalized_role
  ) THEN
    PERFORM public.log_decision(
      p_organization_id := v_caller_org,
      p_decision_category := 'fieldops_role_set',
      p_resource_type := 'mobile_v2_active_role',
      p_resource_id := v_user_id,
      p_decision_point := 'auth_set_active_role_v1',
      p_decision_outcome := 'denied_role_not_assigned',
      p_performed_by_system := 'auth_set_active_role_v1',
      p_correlation_id := v_correlation_id,
      p_decision_inputs := jsonb_build_object(
        'requested_role', v_normalized_role,
        'caller_user_id', v_user_id
      ),
      p_decision_reason := 'requested role is not in caller active rbac assignments'
    );
    RAISE EXCEPTION 'auth_set_active_role_v1: role % not assigned to caller', v_normalized_role
      USING ERRCODE = '42501';
  END IF;

  SELECT role_key INTO v_existing_role
    FROM public.mobile_v2_active_role
   WHERE user_id = v_user_id AND organization_id = v_caller_org;

  BEGIN
    SELECT ARRAY_AGG(DISTINCT cap)
      INTO v_capability_keys
      FROM (
        SELECT jsonb_array_elements_text(
                 COALESCE(role_def->'capability_keys', '[]'::jsonb)
               ) AS cap
          FROM public.settings s
          JOIN public.settings_versions sv
            ON sv.id = s.settings_version_id,
               jsonb_array_elements(COALESCE(sv.value->'roles', '[]'::jsonb)) AS role_def
         WHERE s.category = 'access_control_policy'
           AND s.scope_type IN ('global', 'tenant')
           AND (s.scope_id IS NULL OR s.scope_id = v_caller_org)
           AND lower(COALESCE(NULLIF(role_def->>'mobile_v2_role', ''), role_def->>'key')) = v_normalized_role
      ) caps;
  EXCEPTION WHEN OTHERS THEN
    v_capability_keys := ARRAY[]::TEXT[];
  END;

  v_capability_keys := COALESCE(v_capability_keys, ARRAY[]::TEXT[]);

  INSERT INTO public.mobile_v2_active_role (
    user_id, organization_id, role_key, switched_at
  ) VALUES (
    v_user_id, v_caller_org, v_normalized_role, now()
  )
  ON CONFLICT (user_id) DO UPDATE
  SET organization_id = EXCLUDED.organization_id,
      role_key = EXCLUDED.role_key,
      switched_at = CASE
        WHEN public.mobile_v2_active_role.organization_id = EXCLUDED.organization_id
         AND public.mobile_v2_active_role.role_key = EXCLUDED.role_key
          THEN public.mobile_v2_active_role.switched_at
        ELSE EXCLUDED.switched_at
      END
  RETURNING switched_at INTO v_switched_at;

  IF v_existing_role IS NULL THEN
    v_outcome := 'role_set';
  ELSIF v_existing_role = v_normalized_role THEN
    v_outcome := 'role_unchanged';
  ELSE
    v_outcome := 'role_switched';
  END IF;

  v_decision_log_id := public.log_decision(
    p_organization_id := v_caller_org,
    p_decision_category := 'fieldops_role_set',
    p_resource_type := 'mobile_v2_active_role',
    p_resource_id := v_user_id,
    p_decision_point := 'auth_set_active_role_v1',
    p_decision_outcome := v_outcome,
    p_performed_by_system := 'auth_set_active_role_v1',
    p_correlation_id := v_correlation_id,
    p_decision_inputs := jsonb_build_object(
      'previous_role', v_existing_role,
      'requested_role', v_normalized_role,
      'capability_count', COALESCE(array_length(v_capability_keys, 1), 0)
    ),
    p_decision_reason := 'mobile-v2 drawer role switch'
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'active_role', v_normalized_role,
    'previous_role', v_existing_role,
    'organization_id', v_caller_org,
    'capability_keys', to_jsonb(v_capability_keys),
    'switched_at', v_switched_at,
    'correlation_id', v_correlation_id,
    'decision_log_id', v_decision_log_id,
    'outcome', v_outcome
  );
END;
$$;

REVOKE ALL ON FUNCTION public.auth_set_active_role_v1(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_set_active_role_v1(TEXT) FROM anon;
GRANT EXECUTE ON FUNCTION public.auth_set_active_role_v1(TEXT) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.auth_get_active_role_v1()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_caller_org UUID := public.current_user_org_id();
  v_active_role TEXT;
  v_organization_id UUID;
  v_switched_at TIMESTAMPTZ;
  v_assigned_roles TEXT[];
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'auth_get_active_role_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  IF v_caller_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_caller_org
     OR (auth.jwt() ? 'organization_id'
         AND (
           jsonb_typeof(auth.jwt()->'organization_id') IS DISTINCT FROM 'string'
           OR lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_caller_org::text
         )) THEN
    RAISE EXCEPTION 'auth_get_active_role_v1 requires authenticated tenant context'
      USING ERRCODE = '42501';
  END IF;

  -- A saved custom key may be valid even though the drawer lists only mobile
  -- personas. Match the preference against all held keys in the same snapshot.
  WITH held AS (
    SELECT DISTINCT lower(COALESCE(NULLIF(r.metadata->>'mobile_v2_role', ''), r.key)) AS persona
      FROM public.rbac_effective_assignments_v1 a
      JOIN public.rbac_roles r
        ON r.id = a.role_id AND r.organization_id = a.organization_id AND r.is_active
     WHERE a.user_id = v_user_id AND a.organization_id = v_caller_org
  )
  SELECT saved.role_key, saved.organization_id, saved.switched_at, mobile.assigned_roles
    INTO v_active_role, v_organization_id, v_switched_at, v_assigned_roles
    FROM (
      SELECT array_agg(persona ORDER BY persona) AS assigned_roles
        FROM held WHERE persona IN ('driver', 'loader', 'rider', 'supervisor')
    ) mobile
    LEFT JOIN public.mobile_v2_active_role saved
      ON saved.user_id = v_user_id AND saved.organization_id = v_caller_org
     AND saved.role_key IN (SELECT persona FROM held);

  RETURN jsonb_build_object(
    'active_role', v_active_role,
    'organization_id', v_organization_id,
    'switched_at', v_switched_at,
    'assigned_roles', to_jsonb(COALESCE(v_assigned_roles, ARRAY[]::TEXT[]))
  );
END;
$$;

REVOKE ALL ON FUNCTION public.auth_get_active_role_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.auth_get_active_role_v1() FROM anon;
GRANT EXECUTE ON FUNCTION public.auth_get_active_role_v1() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.submit_fieldops_role_set_v1(
  p_role_id TEXT,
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
  v_role TEXT := lower(NULLIF(btrim(COALESCE(p_role_id, '')), ''));
  v_existing UUID;
  v_existing_inputs JSONB;
  v_decision_id UUID;
  v_role_row_id UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_role_set_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (auth.jwt() ? 'organization_id'
         AND (
           jsonb_typeof(auth.jwt()->'organization_id') IS DISTINCT FROM 'string'
           OR lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::text
         )) THEN
    RAISE EXCEPTION 'submit_fieldops_role_set_v1 requires organization context'
      USING ERRCODE = '42501';
  END IF;

  IF NOT (
    public.user_has_permission_v1('tasks.read', v_org) IS TRUE
    OR public.user_has_permission_v1('fieldops_approvals.decide', v_org) IS TRUE
  ) THEN
    RAISE EXCEPTION 'submit_fieldops_role_set_v1 requires FieldOps role permission'
      USING ERRCODE = '42501';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_role_set_v1 requires idempotency_key'
      USING ERRCODE = '22023';
  END IF;
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_role_set_v1 requires role_id'
      USING ERRCODE = '22023';
  END IF;

  -- Caller may only activate a role actively assigned to them in their own org.
  IF NOT EXISTS (
    SELECT 1
      FROM public.rbac_effective_assignments_v1 ura
      JOIN public.rbac_roles r
        ON r.id = ura.role_id
       AND r.organization_id = ura.organization_id
       AND r.is_active = TRUE
     WHERE ura.organization_id = v_org
       AND ura.user_id = v_user_id
       AND (
         lower(r.key) = v_role
         OR lower(NULLIF(btrim(r.metadata->>'mobile_v2_role'), '')) = v_role
         OR r.id::text = v_role
       )
  ) THEN
    RAISE EXCEPTION 'submit_fieldops_role_set_v1 role is not eligible'
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended(v_org::text || ':fieldops_role_set:' || p_idempotency_key::text, 0)
  );
  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_role_set', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    SELECT dl.decision_inputs
      INTO v_existing_inputs
      FROM public.decision_log dl
     WHERE dl.organization_id = v_org
       AND dl.id = v_existing;

    IF v_existing_inputs IS NULL
       OR v_existing_inputs->>'actor_user_id' IS DISTINCT FROM v_user_id::text THEN
      RAISE EXCEPTION 'submit_fieldops_role_set_v1 idempotency actor mismatch'
        USING ERRCODE = '42501';
    END IF;

    IF lower(COALESCE(v_existing_inputs->>'role_id', '')) IS DISTINCT FROM v_role THEN
      RAISE EXCEPTION 'submit_fieldops_role_set_v1 idempotency conflict'
        USING ERRCODE = '22023';
    END IF;

    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'role_id', v_role
    );
  END IF;

  UPDATE public.fieldops_user_roles
     SET is_active = FALSE,
         updated_at = now()
   WHERE organization_id = v_org
     AND user_id = v_user_id
     AND is_active = TRUE
     AND role_id <> v_role;

  INSERT INTO public.fieldops_user_roles (organization_id, user_id, role_id, is_active, metadata)
  VALUES (
    v_org,
    v_user_id,
    v_role,
    TRUE,
    jsonb_build_object('correlation_id', p_idempotency_key)
  )
  ON CONFLICT (organization_id, user_id, role_id) DO UPDATE
    SET is_active = TRUE,
        updated_at = now(),
        metadata = jsonb_set(
                     COALESCE(public.fieldops_user_roles.metadata, '{}'::jsonb),
                     '{correlation_id}',
                     to_jsonb(p_idempotency_key::text),
                     TRUE
                   )
  RETURNING id INTO v_role_row_id;

  v_decision_id := public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'fieldops_role_set',
    p_resource_type := 'fieldops_user_role',
    p_resource_id := v_role_row_id,
    p_decision_point := 'set_active_role',
    p_decision_outcome := v_role,
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id := p_idempotency_key,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
                           'role_id', v_role,
                           'actor_user_id', v_user_id
                         )),
    p_decision_reason := NULL,
    p_settings_resolution_id := NULL
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', 'active',
    'role_id', v_role,
    'role_row_id', v_role_row_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.submit_fieldops_role_set_v1(TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_role_set_v1(TEXT, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_get_fieldops_active_role_v1(p_device_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_organization_id UUID := public.current_user_org_id();
  v_active_role_id UUID;
  v_selected_role_key TEXT;
  v_eligible_roles JSONB := '[]'::jsonb;
  v_eligible_count INTEGER := 0;
BEGIN
  IF v_user_id IS NULL
     OR v_organization_id IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_organization_id
     OR (auth.jwt() ? 'organization_id'
         AND (
           jsonb_typeof(auth.jwt()->'organization_id') IS DISTINCT FROM 'string'
           OR lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_organization_id::text
         )) THEN
    RAISE EXCEPTION 'ui_get_fieldops_active_role_v1 requires authenticated tenant context'
      USING ERRCODE = '42501';
  END IF;
  SELECT d.active_role_id INTO v_active_role_id
    FROM public.user_devices d
   WHERE d.id = p_device_id
     AND d.organization_id = v_organization_id
     AND d.user_id = v_user_id
     AND d.revoked_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ui_get_fieldops_active_role_v1 device is not active and owned'
      USING ERRCODE = '42501';
  END IF;

  WITH eligible AS (
    SELECT DISTINCT r.id, r.key, r.name,
      COALESCE((
        SELECT jsonb_agg(bm.branch_id ORDER BY bm.branch_id)
          FROM public.branch_memberships bm
          JOIN public.branches b
            ON b.id = bm.branch_id
           AND b.organization_id = v_organization_id
           AND b.is_active
         WHERE bm.user_id = v_user_id
           AND bm.role_key = r.key
           AND bm.is_active
           AND bm.effective_from <= now()
           AND (bm.effective_to IS NULL OR bm.effective_to > now())
      ), '[]'::jsonb) AS branch_ids
      FROM public.rbac_effective_assignments_v1 a
      JOIN public.rbac_roles r
        ON r.id = a.role_id
       AND r.organization_id = a.organization_id
       AND r.is_active
     WHERE a.organization_id = v_organization_id
       AND a.user_id = v_user_id
  )
  SELECT count(*)::integer,
    COALESCE(jsonb_agg(jsonb_build_object(
      'role_id', id, 'role_key', key, 'label', name, 'branch_ids', branch_ids
    ) ORDER BY key), '[]'::jsonb),
    max(key) FILTER (WHERE id = v_active_role_id)
    INTO v_eligible_count, v_eligible_roles, v_selected_role_key
    FROM eligible;

  RETURN jsonb_build_object(
    'version', 1,
    'device_id', p_device_id,
    'selected_role_id', CASE WHEN v_selected_role_key IS NULL THEN NULL ELSE v_active_role_id END,
    'selected_role', v_selected_role_key,
    'selection_state', CASE
      WHEN v_selected_role_key IS NOT NULL THEN 'selected'
      WHEN v_eligible_count = 1 THEN 'single_eligible'
      ELSE 'absent'
    END,
    'eligible_roles', v_eligible_roles
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.ui_get_fieldops_active_role_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_get_fieldops_active_role_v1(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.ui_set_fieldops_active_role_v1(p_device_id UUID, p_role_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_organization_id UUID := public.current_user_org_id();
BEGIN
  IF v_user_id IS NULL
     OR v_organization_id IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_organization_id
     OR (auth.jwt() ? 'organization_id'
         AND (
           jsonb_typeof(auth.jwt()->'organization_id') IS DISTINCT FROM 'string'
           OR lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_organization_id::text
         )) THEN
    RAISE EXCEPTION 'ui_set_fieldops_active_role_v1 requires authenticated tenant context'
      USING ERRCODE = '42501';
  END IF;

  IF NOT (
    public.user_has_permission_v1('tasks.read', v_organization_id) IS TRUE
    OR public.user_has_permission_v1('fieldops_approvals.decide', v_organization_id) IS TRUE
  ) THEN
    RAISE EXCEPTION 'ui_set_fieldops_active_role_v1 requires FieldOps role permission'
      USING ERRCODE = '42501';
  END IF;

  PERFORM 1
    FROM public.user_devices d
   WHERE d.id = p_device_id
     AND d.organization_id = v_organization_id
     AND d.user_id = v_user_id
     AND d.revoked_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ui_set_fieldops_active_role_v1 device is not active and owned'
      USING ERRCODE = '42501';
  END IF;

  IF p_role_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
      FROM public.rbac_effective_assignments_v1 a
      JOIN public.rbac_roles r
        ON r.id = a.role_id
       AND r.organization_id = a.organization_id
       AND r.is_active
     WHERE a.organization_id = v_organization_id
       AND a.user_id = v_user_id
       AND a.role_id = p_role_id
  ) THEN
    RAISE EXCEPTION 'ui_set_fieldops_active_role_v1 role is not eligible'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.user_devices
     SET active_role_id = p_role_id,
         updated_at = now()
   WHERE id = p_device_id
     AND organization_id = v_organization_id
     AND user_id = v_user_id
     AND revoked_at IS NULL;

  RETURN public.ui_get_fieldops_active_role_v1(p_device_id);
END;
$function$;

REVOKE ALL ON FUNCTION public.ui_set_fieldops_active_role_v1(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_set_fieldops_active_role_v1(UUID, UUID) TO authenticated, service_role;

COMMIT;
