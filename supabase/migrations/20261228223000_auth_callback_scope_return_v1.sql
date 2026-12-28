-- Return the target user's authoritative access_scope_type from force_password_reset_v1
-- and tenant_user_invite_apply_v1 preflight so Edge functions route client/sender callbacks
-- to Portal and tenant/platform callbacks to Console V2 without trusting caller claims.
--
-- Purely additive JSONB fields: signatures and grants remain unchanged for rollback safety.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.force_password_reset_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_correlation_id_uuid UUID := gen_random_uuid();
  v_correlation_id TEXT := v_correlation_id_uuid::text;
  v_decision_id UUID := gen_random_uuid();
  v_target_user UUID := NULLIF(p_args->>'target_user_id', '')::uuid;
  v_email TEXT;
  v_reason TEXT := NULLIF(btrim(COALESCE(p_args->>'reason', '')), '');
  v_target_org UUID;
  v_target_status TEXT;
  v_target_scope_type TEXT;
  v_recent INTEGER;
  v_hourly INTEGER;
  v_ended INTEGER;
  v_intent_id UUID;
BEGIN
  IF v_user_id IS NULL THEN RAISE EXCEPTION 'force_password_reset_v1 requires authenticated user' USING ERRCODE = '42501'; END IF;
  v_target_org := request_guard.assert_account_manager_v1('force_password_reset_v1', v_target_user);

  -- The lock makes concurrent requests for one person count each other.
  SELECT u.status, u.access_scope_type
    INTO v_target_status, v_target_scope_type
    FROM public.users u
   WHERE u.id = v_target_user
   FOR UPDATE;
  IF v_target_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'force_password_reset_v1 requires an active user' USING ERRCODE = '22023';
  END IF;
  -- The address the person signs in with. The caller cannot choose where the link goes.
  SELECT NULLIF(btrim(a.email), '') INTO v_email FROM auth.users a WHERE a.id = v_target_user;
  IF v_email IS NULL THEN RAISE EXCEPTION 'force_password_reset_v1 cannot resolve target email' USING ERRCODE = '23502'; END IF;

  SELECT count(*) FILTER (WHERE i.status <> 'failed' AND i.created_at > now() - interval '1 minute'), count(*)
    INTO v_recent, v_hourly
    FROM public.password_reset_intents i
   WHERE i.target_user_id = v_target_user AND i.created_at > now() - interval '1 hour';
  IF v_recent > 0 OR v_hourly >= 5 THEN
    RAISE EXCEPTION 'password_reset_rate_limited' USING ERRCODE = 'PT429';
  END IF;

  v_ended := request_guard.end_user_sessions_v1(v_target_user);

  INSERT INTO public.password_reset_intents (
    organization_id, target_user_id, email, reason, requested_by, status, correlation_id, decision_log_id
  ) VALUES (
    v_target_org, v_target_user, v_email, v_reason, v_user_id, 'pending', v_correlation_id_uuid::text, v_decision_id
  ) RETURNING id INTO v_intent_id;
  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_target_org,
    'users.force_password_reset', 'user', v_target_user,
    'force_password_reset_v1', 'pending',
    jsonb_strip_nulls(jsonb_build_object('target_user_id', v_target_user, 'email', v_email, 'reason', v_reason, 'password_reset_intent_id', v_intent_id, 'sessions_ended', v_ended)),
    'force_password_reset_v1', v_correlation_id_uuid
  );
  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_target_org, 'users.password_reset_requested', 'user', v_target_user,
    jsonb_strip_nulls(jsonb_build_object('password_reset_intent_id', v_intent_id, 'target_user_id', v_target_user, 'email', v_email, 'reason', v_reason)),
    v_correlation_id_uuid, 'pending'
  );
  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', true, 'password_reset_intent_id', v_intent_id, 'target_user_id', v_target_user,
    'email', v_email, 'access_scope_type', v_target_scope_type, 'status', 'pending', 'sessions_ended', v_ended,
    'correlation_id', v_correlation_id, 'settings_resolution_id', v_decision_id
  ));
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.force_password_reset_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.force_password_reset_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_apply_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_is_service BOOLEAN := public.request_role_is_service_v1();
  v_actor_user_id UUID := COALESCE(NULLIF(p_args->>'actor_user_id', '')::uuid, auth.uid());
  v_actor public.users%ROWTYPE;
  v_actor_scope_type TEXT;
  v_actor_scope_id UUID;
  v_actor_policy JSONB;
  v_client_team BOOLEAN := FALSE;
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
    v_client_team := v_actor_scope_type = 'client' AND COALESCE((SELECT allowed
      FROM public.access_eval_capability_v1(v_actor_policy, 'client_team.manage',
        v_actor_scope_type, v_actor_scope_id, v_actor.id, v_actor.user_type)), FALSE);
    IF NOT v_client_team THEN
      RAISE EXCEPTION 'tenant_user_invite:inviter_not_authorized' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- A client administrator picks one of two roles; the role decides the kind of person and the scope.
  IF v_client_team AND (v_role_key IS NULL OR v_role_key NOT IN ('client_admin', 'sender_user')
     OR COALESCE(v_user_type, v_role_key) <> v_role_key
     OR v_access_scope_type <> CASE v_role_key WHEN 'client_admin' THEN 'client' ELSE 'sender' END) THEN
    RAISE EXCEPTION 'client_team:role_not_allowed' USING ERRCODE = '42501';
  END IF;
  -- The invited person always confirms the address, so nobody can open an account for someone else.
  IF v_client_team AND NOT v_invite_email_requested THEN
    RAISE EXCEPTION 'client_team:email_required' USING ERRCODE = '23514';
  END IF;
  IF v_client_team AND v_preflight_only AND (SELECT count(*) FROM public.decision_log d
      WHERE d.organization_id = v_actor.organization_id AND d.decision_category = 'users.invite'
        AND d.decision_point = 'tenant_user_invite_apply_v1' AND d."timestamp" > now() - interval '1 hour'
        AND d.decision_inputs->>'actor_user_id' = v_actor.id::text) >= 30 THEN
    RAISE EXCEPTION 'client_team:too_many_invites' USING ERRCODE = '54000';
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

  -- The answer never tells a client administrator whether another account uses the address.
  IF v_client_team THEN
    IF v_existing.id IS NULL AND v_auth_user_id IS NOT NULL THEN
      SELECT u.* INTO v_existing FROM public.users u WHERE u.id = v_auth_user_id;
    END IF;
    IF v_existing.id IS NOT NULL THEN
      IF v_existing.organization_id IS DISTINCT FROM v_actor.organization_id
         OR v_existing.user_type NOT IN ('client_admin', 'sender_user')
         OR public.client_team_member_client_v1(v_existing.access_scope_type, v_existing.access_scope_id)
            IS DISTINCT FROM v_actor.access_scope_id THEN
        RAISE EXCEPTION 'client_team:email_unavailable' USING ERRCODE = '23505';
      END IF;
      IF v_existing.status IS DISTINCT FROM 'invited' OR v_existing.user_type <> v_role_key
         OR v_existing.access_scope_id IS DISTINCT FROM v_access_scope_id THEN
        RAISE EXCEPTION 'client_team:already_member' USING ERRCODE = '23505';
      END IF;
    END IF;
  END IF;

  IF v_existing.id IS NOT NULL AND v_existing.organization_id IS DISTINCT FROM v_target_org_id THEN
    -- Only a platform account learns that the address is in use elsewhere.
    IF v_actor.access_scope_type IS DISTINCT FROM 'platform' THEN
      RAISE EXCEPTION 'tenant_user_invite:email_unavailable' USING ERRCODE = '23505';
    END IF;
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 email % already belongs to another organization', v_email
      USING ERRCODE = '23505';
  END IF;

  IF v_existing.id IS NULL AND v_auth_user_id IS NOT NULL THEN
    SELECT u.* INTO v_existing
      FROM public.users u
     WHERE u.id = v_auth_user_id
     LIMIT 1;

    IF v_existing.id IS NOT NULL AND v_existing.organization_id IS DISTINCT FROM v_target_org_id THEN
      IF v_actor.access_scope_type IS DISTINCT FROM 'platform' THEN
        RAISE EXCEPTION 'tenant_user_invite:email_unavailable' USING ERRCODE = '23505';
      END IF;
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
      'existing_user_id', v_existing.id,
      'existing_access_scope_type', v_existing.access_scope_type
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
REVOKE ALL ON FUNCTION public.tenant_user_invite_apply_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_apply_v1(jsonb) TO service_role;

COMMIT;
