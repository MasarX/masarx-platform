BEGIN;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.tenant_user_invite_assert_role_subset_v1(
  p_actor public.users, p_organization_id UUID, p_user_type TEXT, p_role_key TEXT,
  p_role_id UUID, p_template_id UUID, p_scope_type TEXT, p_scope_id UUID, p_target_user_id UUID
) RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions, pg_temp AS $$
DECLARE
  v_scope_type TEXT := CASE WHEN p_scope_type = 'platform' THEN 'global' ELSE p_scope_type END;
  v_scope_id UUID := CASE WHEN p_scope_type = 'tenant' THEN p_organization_id ELSE p_scope_id END;
  v_target_org_id UUID := p_organization_id;
  v_target_client_id UUID;
  v_policy JSONB;
  v_role_keys TEXT[];
  v_actor_caps TEXT[];
  v_pattern TEXT;
  v_expanded TEXT[];
  v_cap TEXT;
BEGIN
  IF p_actor.access_scope_type IS DISTINCT FROM 'platform' AND (
    p_scope_type = 'platform'
    OR EXISTS (SELECT 1 FROM public.rbac_roles r WHERE r.id = p_role_id
      AND r.metadata->>'scope_type' IN ('platform', 'global'))
    OR EXISTS (SELECT 1 FROM public.rbac_role_templates t WHERE t.id = p_template_id
      AND t.metadata->>'scope_type' IN ('platform', 'global'))
    OR EXISTS (SELECT 1 FROM public.lookup_values lv
      JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
      WHERE ld.category = 'user_type' AND lv.value = p_user_type AND lv.status = 'active'
        AND lv.metadata->>'default_scope_type' = 'platform')
  ) THEN
    RAISE EXCEPTION 'tenant_user_invite:role_outside_tenant' USING ERRCODE = '42501';
  END IF;

  IF p_scope_type = 'client' THEN
    SELECT c.organization_id, c.id INTO v_target_org_id, v_target_client_id
    FROM public.clients c WHERE c.id = p_scope_id;
  ELSIF p_scope_type = 'sender' THEN
    SELECT c.organization_id, c.id INTO v_target_org_id, v_target_client_id
    FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE s.id = p_scope_id;
  ELSIF p_scope_type IS NULL OR p_scope_type NOT IN ('tenant', 'platform') OR p_scope_id IS NOT NULL THEN
    RAISE EXCEPTION 'tenant_user_invite:scope_outside_tenant' USING ERRCODE = '42501';
  END IF;

  IF v_target_org_id IS NULL OR v_target_org_id IS DISTINCT FROM p_organization_id
    OR NOT COALESCE(CASE p_actor.access_scope_type
      WHEN 'platform' THEN TRUE
      WHEN 'tenant' THEN v_target_org_id = p_actor.organization_id
      WHEN 'client' THEN v_target_org_id = p_actor.organization_id AND v_target_client_id = p_actor.access_scope_id
      WHEN 'sender' THEN v_target_org_id = p_actor.organization_id
        AND p_scope_type = 'sender' AND p_scope_id = p_actor.access_scope_id
      ELSE FALSE END, FALSE) THEN
    RAISE EXCEPTION 'tenant_user_invite:scope_outside_tenant' USING ERRCODE = '42501';
  END IF;

  SELECT policy INTO v_policy FROM public.resolve_access_control_policy_v1(v_scope_type, v_scope_id, FALSE) LIMIT 1;
  v_role_keys := public.resolve_role_keys_v1(v_policy,
    COALESCE(p_target_user_id, '00000000-0000-0000-0000-000000000000'::uuid), p_user_type);
  IF v_policy IS NULL OR COALESCE(cardinality(v_role_keys), 0) = 0 OR EXISTS (
    SELECT 1 FROM unnest(v_role_keys) k WHERE NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_policy->'roles') r WHERE r->>'key' = k)) THEN
    RAISE EXCEPTION 'tenant_user_invite:unknown_capability_role' USING ERRCODE = '42501';
  END IF;
  v_actor_caps := public.resolve_capabilities_v1(v_policy,
    public.resolve_role_keys_v1(v_policy, p_actor.id, p_actor.user_type));
  -- User types and RBAC roles can each contribute capabilities.
  FOR v_pattern IN SELECT unnest(public.resolve_capabilities_v1(v_policy, v_role_keys || ARRAY[p_role_key])) LOOP
    IF v_pattern IS NULL OR v_pattern = '' OR v_pattern = '*' THEN
      RAISE EXCEPTION 'tenant_user_invite:capability_escalation' USING ERRCODE = '42501';
    END IF;
    IF position('*' IN v_pattern) > 0 THEN
      -- A tenant wildcard needs a covering actor rule AND effective checks over its registered domain.
      IF right(v_pattern, 2) <> '.*' OR NOT EXISTS (
        SELECT 1 FROM unnest(v_actor_caps) rule WHERE public.capability_key_match(v_pattern, rule)) THEN
        RAISE EXCEPTION 'tenant_user_invite:capability_escalation' USING ERRCODE = '42501';
      END IF;
      SELECT array_agg(DISTINCT key) INTO v_expanded FROM (
        SELECT c->>'key' AS key FROM jsonb_array_elements(v_policy->'capabilities') c
        UNION SELECT d->>'capability_key' FROM jsonb_array_elements(COALESCE(v_policy->'denies', '[]')) d
      ) known WHERE key IS NOT NULL AND position('*' IN key) = 0 AND public.capability_key_match(key, v_pattern);
      IF COALESCE(cardinality(v_expanded), 0) = 0 THEN
        RAISE EXCEPTION 'tenant_user_invite:unknown_capability_domain' USING ERRCODE = '42501';
      END IF;
    ELSE
      IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_policy->'capabilities') c WHERE c->>'key' = v_pattern) THEN
        RAISE EXCEPTION 'tenant_user_invite:unknown_capability_domain' USING ERRCODE = '42501';
      END IF;
      v_expanded := ARRAY[v_pattern];
    END IF;
    FOREACH v_cap IN ARRAY v_expanded LOOP
      IF NOT COALESCE((SELECT allowed FROM public.access_eval_capability_v1(
        v_policy, v_cap, v_scope_type, v_scope_id, p_actor.id, p_actor.user_type)), FALSE) THEN
        RAISE EXCEPTION 'tenant_user_invite:capability_escalation' USING ERRCODE = '42501';
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (
    WITH requested_permissions AS (
      SELECT rp.organization_id, rp.permission_id
      FROM public.rbac_role_permissions rp
      WHERE rp.role_id = p_role_id OR rp.role_id IN (
        SELECT ura.role_id FROM public.rbac_user_role_assignments ura
        JOIN public.rbac_roles r ON r.id = ura.role_id AND r.is_active
        WHERE ura.user_id = p_target_user_id AND ura.revoked_at IS NULL
          AND ura.organization_id = p_organization_id AND r.organization_id = p_organization_id)
      UNION
      SELECT p_organization_id, tp.permission_id
      FROM public.rbac_role_template_permissions tp
      WHERE tp.role_template_id = p_template_id
    )
    SELECT 1 FROM requested_permissions rp
    JOIN public.lookup_values lv ON lv.id = rp.permission_id
    JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
    WHERE rp.organization_id IS DISTINCT FROM p_organization_id
       OR ld.category IS DISTINCT FROM 'rbac_permission'
       OR lv.status IS DISTINCT FROM 'active'
       OR (p_actor.access_scope_type IS DISTINCT FROM 'platform' AND NOT EXISTS (
         SELECT 1 FROM public.rbac_user_role_assignments ura
         JOIN public.rbac_roles r
           ON r.id = ura.role_id AND r.organization_id = ura.organization_id AND r.is_active
         JOIN public.rbac_role_permissions held
           ON held.role_id = r.id AND held.organization_id = ura.organization_id
         WHERE ura.user_id = p_actor.id AND ura.organization_id = p_organization_id
           AND ura.revoked_at IS NULL AND held.permission_id = rp.permission_id))
  ) THEN
    RAISE EXCEPTION 'tenant_user_invite:permission_escalation' USING ERRCODE = '42501';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.tenant_user_invite_assert_role_subset_v1(
  public.users, UUID, TEXT, TEXT, UUID, UUID, TEXT, UUID, UUID
) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_assert_v1(
  p_user_type TEXT, p_role_id UUID, p_scope_type TEXT, p_scope_id UUID, p_target_user_id UUID
) RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public, extensions, pg_temp AS $$
DECLARE
  v_actor public.users%ROWTYPE;
  v_role public.rbac_roles%ROWTYPE;
  v_target public.users%ROWTYPE;
  v_default_scope TEXT;
BEGIN
  -- A service credential or caller-supplied actor is never tenant delegation authority.
  IF COALESCE(auth.role(), '') <> 'authenticated' OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite:authenticated_actor_required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_actor FROM public.users WHERE id = auth.uid();
  IF v_actor.id IS NULL OR v_actor.status IS DISTINCT FROM 'active' OR v_actor.access_scope_type IS DISTINCT FROM 'tenant' THEN
    RAISE EXCEPTION 'tenant_user_invite:tenant_manager_required' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('users.manage', 'tenant', v_actor.organization_id);
  SELECT lv.metadata->>'default_scope_type' INTO v_default_scope
    FROM public.lookup_values lv JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
    WHERE ld.category = 'user_type' AND lv.value = p_user_type AND lv.status = 'active';
  IF v_default_scope IS NULL OR v_default_scope NOT IN ('tenant', 'client', 'sender')
     OR p_scope_type IS DISTINCT FROM v_default_scope THEN
    RAISE EXCEPTION 'tenant_user_invite:incompatible_user_scope' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_role FROM public.rbac_roles
    WHERE id = p_role_id AND organization_id = v_actor.organization_id AND is_active;
  IF v_role.id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite:role_outside_tenant' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_target FROM public.users WHERE id = p_target_user_id;
  IF v_target.id IS NOT NULL AND (v_target.organization_id <> v_actor.organization_id
    OR v_target.status IS DISTINCT FROM 'active' OR v_target.user_type IS DISTINCT FROM p_user_type
    OR v_target.access_scope_type IS DISTINCT FROM p_scope_type
    OR v_target.access_scope_id IS DISTINCT FROM p_scope_id) THEN
    RAISE EXCEPTION 'tenant_user_invite:existing_membership_conflict' USING ERRCODE = '42501';
  END IF;

  PERFORM public.tenant_user_invite_assert_role_subset_v1(v_actor, v_actor.organization_id,
    p_user_type, v_role.key, v_role.id, NULL, p_scope_type, p_scope_id, p_target_user_id);
  RETURN v_actor.organization_id;
END;
$$;
REVOKE ALL ON FUNCTION public.tenant_user_invite_assert_v1(TEXT, UUID, TEXT, UUID, UUID)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_apply_v1(
  p_args JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_is_service BOOLEAN := public.request_role_is_service_v1();
  v_actor_user_id UUID := COALESCE(NULLIF(p_args->>'actor_user_id', '')::uuid, auth.uid());
  v_actor public.users%ROWTYPE;
  v_actor_scope_type TEXT;
  v_actor_scope_id UUID;
  v_actor_policy JSONB;
  v_role public.rbac_roles%ROWTYPE;
  v_template public.rbac_role_templates%ROWTYPE;
  v_target_org_id UUID := NULLIF(p_args->>'organization_id', '')::uuid;
  v_email TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'email', '')), ''));
  v_full_name TEXT := NULLIF(btrim(COALESCE(p_args->>'full_name', '')), '');
  v_role_key TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'role_key', '')), ''));
  v_access_scope_type TEXT := lower(COALESCE(NULLIF(btrim(p_args->>'access_scope_type'), ''), 'tenant'));
  v_access_scope_id UUID := NULLIF(p_args->>'access_scope_id', '')::uuid;
  v_auth_user_id UUID := NULLIF(p_args->>'auth_user_id', '')::uuid;
  v_invite_email_sent BOOLEAN := COALESCE((p_args->>'invite_email_sent')::boolean, false);
  v_invite_email_requested BOOLEAN := COALESCE((p_args->>'send_invite_email_requested')::boolean, false);
  v_invite_redirect_to TEXT := NULLIF(btrim(COALESCE(p_args->>'invite_redirect_to', '')), '');
  v_preflight_only BOOLEAN := COALESCE((p_args->>'preflight_only')::boolean, false);
  v_existing public.users%ROWTYPE;
  v_target_user_id UUID;
  v_user_type TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'user_type', '')), ''));
  v_default_user_type TEXT;
  v_role_id UUID;
  v_assignment_id UUID;
  v_idempotent BOOLEAN := FALSE;
  v_status TEXT;
  v_correlation_id UUID := gen_random_uuid();
  v_decision_id UUID := gen_random_uuid();
BEGIN
  IF v_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires actor_user_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT u.* INTO v_actor FROM public.users u WHERE u.id = v_actor_user_id;
  IF v_actor.id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 actor user % not found', v_actor_user_id
      USING ERRCODE = '23503';
  END IF;

  v_target_org_id := COALESCE(v_target_org_id, v_actor.organization_id);

  IF (NOT v_is_service AND v_actor_user_id IS DISTINCT FROM auth.uid())
     OR v_actor.status IS DISTINCT FROM 'active'
     OR NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = v_actor.organization_id
       AND lower(COALESCE(o.billing_status, 'active')) <> 'suspended')
     OR (v_actor.access_scope_type IS DISTINCT FROM 'platform'
       AND v_target_org_id IS DISTINCT FROM v_actor.organization_id) THEN
    RAISE EXCEPTION 'tenant_user_invite:inviter_not_authorized' USING ERRCODE = '42501';
  END IF;

  v_actor_scope_type := CASE WHEN v_actor.access_scope_type = 'platform'
    THEN 'global' ELSE v_actor.access_scope_type END;
  v_actor_scope_id := CASE WHEN v_actor_scope_type = 'tenant'
    THEN v_actor.organization_id ELSE v_actor.access_scope_id END;
  SELECT policy INTO v_actor_policy
    FROM public.resolve_access_control_policy_v1(v_actor_scope_type, v_actor_scope_id, FALSE)
    LIMIT 1;
  IF NOT COALESCE((SELECT allowed FROM public.access_eval_capability_v1(v_actor_policy,
    'users.manage', v_actor_scope_type, v_actor_scope_id, v_actor.id, v_actor.user_type)), FALSE) THEN
    RAISE EXCEPTION 'tenant_user_invite:inviter_not_authorized' USING ERRCODE = '42501';
  END IF;

  IF v_target_org_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires organization_id'
      USING ERRCODE = '23502';
  END IF;

  IF v_email IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires email'
      USING ERRCODE = '23502';
  END IF;

  IF v_role_key IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires role_key'
      USING ERRCODE = '23502';
  END IF;

  SELECT lv.value INTO v_default_user_type
    FROM public.lookup_definitions ld
    JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
   WHERE ld.category = 'user_type'
     AND lv.status = 'active'
   ORDER BY COALESCE(lv.is_default, FALSE) DESC, COALESCE(lv.sort_order, 0), lv.value
   LIMIT 1;

  IF v_user_type IS NULL THEN
    SELECT lv.value INTO v_user_type
      FROM public.lookup_definitions ld
      JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
     WHERE ld.category = 'user_type'
       AND lv.status = 'active'
       AND lv.value = v_role_key
     LIMIT 1;

    v_user_type := COALESCE(v_user_type, v_default_user_type);
  ELSIF NOT EXISTS (
    SELECT 1
      FROM public.lookup_definitions ld
      JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
     WHERE ld.category = 'user_type'
       AND lv.status = 'active'
       AND lv.value = v_user_type
  ) THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 unsupported user_type %', v_user_type
      USING ERRCODE = '23514';
  END IF;

  IF v_user_type IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 user_type lookup has no active default'
      USING ERRCODE = '23514';
  END IF;

  IF v_access_scope_type NOT IN ('platform', 'tenant', 'client', 'sender') THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 unsupported access_scope_type %', v_access_scope_type
      USING ERRCODE = '23514';
  END IF;

  IF v_access_scope_type IN ('platform', 'tenant') THEN
    v_access_scope_id := NULL;
  ELSIF v_access_scope_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires access_scope_id for %', v_access_scope_type
      USING ERRCODE = '23502';
  END IF;

  SELECT u.* INTO v_existing
    FROM public.users u
   WHERE lower(u.email) = v_email
   LIMIT 1;

  IF v_existing.id IS NOT NULL AND v_existing.organization_id IS DISTINCT FROM v_target_org_id THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 email % already belongs to another organization', v_email
      USING ERRCODE = '23505';
  END IF;

  IF v_existing.id IS NULL AND v_auth_user_id IS NOT NULL THEN
    SELECT u.* INTO v_existing
      FROM public.users u
     WHERE u.id = v_auth_user_id
     LIMIT 1;

    IF v_existing.id IS NOT NULL AND v_existing.organization_id IS DISTINCT FROM v_target_org_id THEN
      RAISE EXCEPTION 'tenant_user_invite_apply_v1 auth user % already belongs to another organization', v_auth_user_id
        USING ERRCODE = '23505';
    END IF;
  END IF;

  SELECT t.* INTO v_template FROM public.rbac_role_templates t
  WHERE t.key = v_role_key AND t.is_active FOR UPDATE;
  SELECT r.* INTO v_role FROM public.rbac_roles r
  WHERE r.organization_id = v_target_org_id AND r.key = v_role_key FOR UPDATE;

  IF (v_role.id IS NULL AND v_template.id IS NULL) OR v_role.is_active IS FALSE THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 role_key % not found or provisionable for org %', v_role_key, v_target_org_id
      USING ERRCODE = '23503';
  END IF;

  -- Preflight and apply check the rights the invitation would confer.
  PERFORM public.tenant_user_invite_assert_role_subset_v1(v_actor, v_target_org_id,
    COALESCE(v_existing.user_type, v_user_type), v_role_key, v_role.id, v_template.id,
    COALESCE(v_existing.access_scope_type, v_access_scope_type),
    CASE WHEN v_existing.id IS NULL THEN v_access_scope_id ELSE v_existing.access_scope_id END,
    COALESCE(v_existing.id, v_auth_user_id));

  IF v_preflight_only THEN
    RETURN jsonb_build_object(
      'ok', true,
      'preflight_only', true,
      'organization_id', v_target_org_id,
      'role_key', v_role_key,
      'existing_user_id', v_existing.id
    );
  END IF;

  v_target_user_id := COALESCE(v_existing.id, v_auth_user_id);

  IF v_target_user_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires auth_user_id for a new user'
      USING ERRCODE = '23502';
  END IF;

  v_status := CASE WHEN v_invite_email_sent OR v_invite_email_requested THEN 'invited' ELSE 'active' END;
  v_full_name := COALESCE(v_full_name, v_email);

  INSERT INTO public.users (
    id,
    organization_id,
    email,
    full_name,
    user_type,
    status,
    access_scope_type,
    access_scope_id
  ) VALUES (
    v_target_user_id,
    v_target_org_id,
    v_email,
    v_full_name,
    v_user_type,
    v_status,
    v_access_scope_type,
    v_access_scope_id
  )
  ON CONFLICT (id) DO UPDATE
  SET email = EXCLUDED.email,
      full_name = COALESCE(NULLIF(public.users.full_name, ''), EXCLUDED.full_name)
  RETURNING id INTO v_target_user_id;

  IF v_template.id IS NOT NULL THEN
    PERFORM public.provision_rbac_roles_from_templates_v1(v_target_org_id, ARRAY[v_role_key], NULL);
  END IF;

  SELECT r.id INTO v_role_id
    FROM public.rbac_roles r
   WHERE r.organization_id = v_target_org_id
     AND r.key = v_role_key
   LIMIT 1;

  IF v_role_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 role_key % not found in org %', v_role_key, v_target_org_id
      USING ERRCODE = '23503';
  END IF;

  SELECT a.id INTO v_assignment_id
    FROM public.rbac_user_role_assignments a
   WHERE a.organization_id = v_target_org_id
     AND a.user_id = v_target_user_id
     AND a.role_id = v_role_id
     AND a.revoked_at IS NULL
   LIMIT 1;

  IF v_assignment_id IS NULL THEN
    INSERT INTO public.rbac_user_role_assignments (
      organization_id,
      user_id,
      role_id,
      assigned_by_user_id,
      metadata
    ) VALUES (
      v_target_org_id,
      v_target_user_id,
      v_role_id,
      v_actor_user_id,
      jsonb_strip_nulls(jsonb_build_object(
        'source', 'tenant_user_invite_apply_v1',
        'invite_email_sent', v_invite_email_sent,
        'send_invite_email_requested', v_invite_email_requested,
        'invite_redirect_to', v_invite_redirect_to
      ))
    )
    RETURNING id INTO v_assignment_id;
  ELSE
    v_idempotent := TRUE;
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system,
    correlation_id, settings_resolution_id
  ) VALUES (
    v_decision_id, v_target_org_id,
    'users.invite', 'user', v_target_user_id,
    'tenant_user_invite_apply_v1',
    CASE WHEN v_idempotent THEN 'idempotent_existing_assignment' ELSE 'invited' END,
    jsonb_strip_nulls(jsonb_build_object(
      'actor_user_id', v_actor_user_id,
      'email', v_email,
      'role_key', v_role_key,
      'user_type', v_user_type,
      'access_scope_type', v_access_scope_type,
      'access_scope_id', v_access_scope_id,
      'invite_email_sent', v_invite_email_sent,
      'send_invite_email_requested', v_invite_email_requested,
      'idempotent_no_op', v_idempotent
    )) || jsonb_build_object('invite_redirect_to', v_invite_redirect_to),
    'tenant_user_invite_apply_v1', v_correlation_id, v_decision_id
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload,
    correlation_id, status
  ) VALUES (
    v_target_org_id, 'user.invited', 'user', v_target_user_id,
    jsonb_strip_nulls(jsonb_build_object(
      'actor_user_id', v_actor_user_id,
      'email', v_email,
      'role_key', v_role_key,
      'user_type', v_user_type,
      'invite_email_sent', v_invite_email_sent,
      'send_invite_email_requested', v_invite_email_requested,
      'idempotent_no_op', v_idempotent
    )) || jsonb_build_object('invite_redirect_to', v_invite_redirect_to),
    v_correlation_id, 'pending'
  );

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', true,
    'user_id', v_target_user_id,
    'organization_id', v_target_org_id,
    'email', v_email,
    'full_name', v_full_name,
    'user_type', v_user_type,
    'role_key', v_role_key,
    'status', v_status,
    'access_scope_type', v_access_scope_type,
    'access_scope_id', v_access_scope_id,
    'rbac_user_role_assignment_id', v_assignment_id,
    'invite_email_sent', v_invite_email_sent,
    'invite_redirect_to', v_invite_redirect_to,
    'idempotent_no_op', v_idempotent,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  ));
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_user_invite_apply_v1(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_apply_v1(JSONB) TO service_role;

COMMIT;
