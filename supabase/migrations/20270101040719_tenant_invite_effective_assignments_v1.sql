-- Keep the invitation paths on the same effective, unscoped grants as permission checks.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- Match the lock in rbac_grant_role_v1. Only an empty unique slot permits an insert.
-- A scheduled, expired or node-scoped grant must never become an indefinite tenant grant.
CREATE FUNCTION public.tenant_user_invite_existing_assignment_v1(p_org UUID, p_user UUID, p_role UUID)
RETURNS UUID LANGUAGE plpgsql STRICT SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE v_id UUID;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user::text || ':' || p_role::text, 0));
  SELECT id INTO v_id FROM public.rbac_user_role_assignments
   WHERE organization_id = p_org AND user_id = p_user AND role_id = p_role AND revoked_at IS NULL
   FOR UPDATE;
  IF v_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.rbac_effective_assignments_v1 a
    WHERE a.organization_id = p_org AND a.user_id = p_user AND a.role_id = p_role
  ) THEN
    RAISE EXCEPTION 'tenant_user_invite:assignment_unavailable' USING ERRCODE = '42501';
  END IF;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.tenant_user_invite_existing_assignment_v1(UUID, UUID, UUID)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_assert_role_subset_v1(p_actor public.users, p_organization_id uuid, p_user_type text, p_role_key text, p_role_id uuid, p_template_id uuid, p_scope_type text, p_scope_id uuid, p_target_user_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope_type TEXT := CASE WHEN p_scope_type = 'platform' THEN 'global' ELSE p_scope_type END;
  v_scope_id UUID := CASE WHEN p_scope_type = 'tenant' THEN p_organization_id ELSE p_scope_id END;
  v_target_org_id UUID := p_organization_id;
  v_target_client_id UUID;
  v_policy JSONB;
  v_own_policy JSONB;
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
  -- What an operator took away from a client also counts when the new person works for one of its senders.
  IF p_actor.access_scope_type IN ('client', 'sender') THEN
    SELECT policy INTO v_own_policy
      FROM public.resolve_access_control_policy_v1(p_actor.access_scope_type, p_actor.access_scope_id, FALSE) LIMIT 1;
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
      -- The runtime evaluator resolves individual grants without a registry entry.
      v_expanded := ARRAY[v_pattern];
    END IF;
    FOREACH v_cap IN ARRAY v_expanded LOOP
      -- Self-service rights that work only for a client or sender account are not held by the staff who invite
      -- that account. The scope check above has already confined the account to a client the inviter may reach.
      -- A client or sender account can hold them, so such an inviter needs each one like any other right.
      CONTINUE WHEN p_actor.access_scope_type IN ('platform', 'tenant') AND (
        (p_scope_type IN ('client', 'sender') AND v_cap IN ('shipments.create', 'customer_shipment_changes.request',
          'pickups.request', 'client_statements.read', 'client_invoices.read'))
        OR (p_scope_type = 'client' AND v_cap IN ('client_team.manage', 'client_updates.manage', 'client_api_keys.manage')));
      IF NOT COALESCE((SELECT allowed FROM public.access_eval_capability_v1(
        v_policy, v_cap, v_scope_type, v_scope_id, p_actor.id, p_actor.user_type)), FALSE)
        OR (p_actor.access_scope_type IN ('client', 'sender') AND NOT COALESCE((SELECT allowed
          FROM public.access_eval_capability_v1(v_own_policy, v_cap, p_actor.access_scope_type, p_actor.access_scope_id,
            p_actor.id, p_actor.user_type)), FALSE)) THEN
        RAISE EXCEPTION 'tenant_user_invite:capability_escalation' USING ERRCODE = '42501';
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (
    WITH requested_permissions AS (
      SELECT rp.organization_id, rp.permission_id
      FROM public.rbac_role_permissions rp
      WHERE rp.role_id = p_role_id OR rp.role_id IN (
        SELECT ura.role_id FROM public.rbac_effective_assignments_v1 ura
        JOIN public.rbac_roles r ON r.id = ura.role_id AND r.is_active
        WHERE ura.user_id = p_target_user_id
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
         SELECT 1 FROM public.rbac_effective_assignments_v1 ura
         JOIN public.rbac_roles r
           ON r.id = ura.role_id AND r.organization_id = ura.organization_id AND r.is_active
         JOIN public.rbac_role_permissions held
           ON held.role_id = r.id AND held.organization_id = ura.organization_id
         WHERE ura.user_id = p_actor.id AND ura.organization_id = p_organization_id
           AND held.permission_id = rp.permission_id))
  ) THEN
    RAISE EXCEPTION 'tenant_user_invite:permission_escalation' USING ERRCODE = '42501';
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_user_invite_assert_role_subset_v1(public.users, UUID, TEXT, TEXT, UUID, UUID, TEXT, UUID, UUID)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_prepare_v1(p_request_id UUID, p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE
  v_row public.tenant_user_invite_requests%ROWTYPE;
  v_existing public.users%ROWTYPE;
  v_email TEXT := lower(btrim(p_args->>'email'));
  v_name TEXT := btrim(p_args->>'full_name');
  v_type TEXT := p_args->>'user_type';
  v_role UUID := NULLIF(p_args->>'role_id', '')::uuid;
  v_scope TEXT := p_args->>'access_scope_type';
  v_scope_id UUID := NULLIF(p_args->>'access_scope_id', '')::uuid;
  v_action TEXT := COALESCE(p_args->>'action', 'invite');
  v_auth_id UUID;
  v_org UUID;
BEGIN
  IF COALESCE(auth.role(), '') <> 'authenticated' OR auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.users WHERE id = auth.uid() AND status = 'active' AND access_scope_type = 'tenant') THEN
    RAISE EXCEPTION 'tenant_user_invite:tenant_manager_required' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('users.manage', 'tenant', public.current_user_org_id());
  IF p_request_id IS NULL OR v_action NOT IN ('invite', 'resend') OR p_args->>'send_email' = 'false'
     OR p_args->>'scope_node_id' IS NOT NULL THEN
    RAISE EXCEPTION 'tenant_user_invite:invalid_request' USING ERRCODE = '22023';
  END IF;
  IF v_action = 'resend' THEN
    SELECT * INTO v_existing FROM public.users WHERE id = NULLIF(p_args->>'target_user_id', '')::uuid
      AND organization_id = public.current_user_org_id();
    IF v_existing.id IS NULL THEN
      RAISE EXCEPTION 'tenant_user_invite:target_unavailable' USING ERRCODE = '42501';
    END IF;
    v_email := lower(v_existing.email); v_name := v_existing.full_name; v_type := v_existing.user_type;
    v_scope := v_existing.access_scope_type; v_scope_id := v_existing.access_scope_id;
    SELECT ura.role_id INTO v_role FROM public.rbac_effective_assignments_v1 ura
      JOIN public.rbac_user_role_assignments raw USING (organization_id, user_id, role_id)
      JOIN public.rbac_roles r ON r.id = ura.role_id AND r.is_active AND r.organization_id = v_existing.organization_id
      WHERE ura.user_id = v_existing.id AND ura.organization_id = v_existing.organization_id AND raw.revoked_at IS NULL
      ORDER BY raw.assigned_at, raw.id LIMIT 1;
  END IF;
  IF v_email IS NULL OR length(v_email) > 320 OR v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
     OR COALESCE(length(v_name), 0) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'tenant_user_invite:invalid_input' USING ERRCODE = '22023';
  END IF;
  -- Serialize the email boundary without holding a transaction across the provider call.
  PERFORM pg_advisory_xact_lock(hashtextextended('tenant_user_invite:' || v_email, 0));
  SELECT id INTO v_auth_id FROM auth.users WHERE lower(email) = v_email;
  v_org := public.tenant_user_invite_assert_v1(v_type, v_role, v_scope, v_scope_id, NULL);
  SELECT * INTO v_row FROM public.tenant_user_invite_requests WHERE id = p_request_id FOR UPDATE;
  IF v_row.id IS NOT NULL THEN
    IF v_row.actor_user_id IS DISTINCT FROM auth.uid() OR v_row.organization_id <> v_org
       OR (v_row.action, v_row.email, v_row.full_name, v_row.user_type, v_row.role_id,
           v_row.access_scope_type, v_row.access_scope_id)
          IS DISTINCT FROM (v_action, v_email, v_name, v_type, v_role, v_scope, v_scope_id) THEN
      RAISE EXCEPTION 'tenant_user_invite:request_conflict' USING ERRCODE = '42501';
    END IF;
  ELSE
    -- One unresolved provider operation per email, even with different request IDs.
    IF EXISTS (SELECT 1 FROM public.tenant_user_invite_requests WHERE email = v_email AND organization_id = v_org
      AND provider_state IN ('ready', 'unknown') AND id <> p_request_id) THEN
      RAISE EXCEPTION 'tenant_user_invite:provider_outcome_pending' USING ERRCODE = '55000';
    END IF;
    INSERT INTO public.tenant_user_invite_requests(id, organization_id, actor_user_id, action,
      email, full_name, user_type, role_id, access_scope_type, access_scope_id, auth_user_id, provider_state)
    VALUES (p_request_id, v_org, auth.uid(), v_action, v_email, v_name, v_type, v_role, v_scope,
      v_scope_id, v_auth_id, 'ready')
    RETURNING * INTO v_row;
  END IF;
  RETURN public.tenant_user_invite_receipt_v1(v_row);
END;
$$;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_dispatch_v1(p_request_id UUID)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE v_row public.tenant_user_invite_requests%ROWTYPE; v_dispatch BOOLEAN := FALSE;
BEGIN
  SELECT * INTO v_row FROM public.tenant_user_invite_requests WHERE id = p_request_id FOR UPDATE;
  IF v_row.id IS NULL OR v_row.actor_user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'tenant_user_invite:request_unavailable' USING ERRCODE = '42501';
  END IF;
  PERFORM public.tenant_user_invite_assert_v1(v_row.user_type, v_row.role_id,
    v_row.access_scope_type, v_row.access_scope_id, NULL);
  IF v_row.provider_state = 'ready' THEN
    IF v_row.action = 'resend' AND NOT EXISTS (
      SELECT 1 FROM public.rbac_effective_assignments_v1 a
      JOIN public.users u ON u.id = a.user_id AND u.organization_id = a.organization_id
      WHERE a.organization_id = v_row.organization_id AND a.role_id = v_row.role_id
        AND lower(u.email) = v_row.email AND u.user_type = v_row.user_type
        AND u.access_scope_type = v_row.access_scope_type AND u.access_scope_id IS NOT DISTINCT FROM v_row.access_scope_id
        AND (v_row.auth_user_id IS NULL OR u.id = v_row.auth_user_id)
    ) THEN
      RAISE EXCEPTION 'tenant_user_invite:resend_membership_changed' USING ERRCODE = '42501';
    END IF;
    UPDATE public.tenant_user_invite_requests SET provider_state = 'unknown', dispatched_at = now(), updated_at = now()
      WHERE id = p_request_id RETURNING * INTO v_row;
    v_dispatch := TRUE;
  END IF;
  RETURN public.tenant_user_invite_receipt_v1(v_row) || jsonb_build_object(
    'email', v_row.email, 'full_name', v_row.full_name, 'should_dispatch', v_dispatch);
END;
$$;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_finalize_v1(p_request_id UUID)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE v_row public.tenant_user_invite_requests%ROWTYPE; v_auth_id UUID; v_org UUID;
BEGIN
  SELECT * INTO v_row FROM public.tenant_user_invite_requests WHERE id = p_request_id FOR UPDATE;
  IF v_row.id IS NULL OR v_row.actor_user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'tenant_user_invite:request_unavailable' USING ERRCODE = '42501';
  END IF;
  v_org := public.tenant_user_invite_assert_v1(v_row.user_type, v_row.role_id,
    v_row.access_scope_type, v_row.access_scope_id, NULL);
  IF v_org <> v_row.organization_id THEN
    RAISE EXCEPTION 'tenant_user_invite:organization_changed' USING ERRCODE = '42501';
  END IF;
  IF v_row.membership_state = 'pending' AND v_row.mailbox_accepted_at IS NOT NULL
     AND v_row.provider_state IN ('accepted', 'unknown') THEN
    SELECT id INTO v_auth_id FROM auth.users WHERE lower(email) = v_row.email FOR UPDATE;
    IF v_auth_id IS NULL OR (SELECT count(*) FROM auth.users WHERE lower(email) = v_row.email) <> 1
       OR v_auth_id IS DISTINCT FROM v_row.auth_user_id THEN
      RAISE EXCEPTION 'tenant_user_invite:identity_conflict' USING ERRCODE = '42501';
    END IF;
    PERFORM public.tenant_user_invite_assert_v1(v_row.user_type, v_row.role_id,
      v_row.access_scope_type, v_row.access_scope_id, v_auth_id);
    IF v_row.auth_created_by_invite THEN
      IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = v_auth_id
        AND encode(extensions.digest(COALESCE(encrypted_password, ''), 'sha256'), 'hex') = v_row.password_fingerprint) THEN
        RAISE EXCEPTION 'tenant_user_invite:accepted_credentials_changed' USING ERRCODE = '42501';
      END IF;
    ELSIF NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_auth_id AND organization_id = v_org
      AND lower(email) = v_row.email AND status = 'active') THEN
      RAISE EXCEPTION 'tenant_user_invite:existing_membership_changed' USING ERRCODE = '42501';
    END IF;
    IF v_row.action = 'invite' THEN
      INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
        VALUES(v_auth_id, v_org, v_row.email, v_row.full_name, v_row.user_type, 'active', v_row.access_scope_type, v_row.access_scope_id)
        ON CONFLICT (id) DO NOTHING;
      PERFORM public.tenant_user_invite_assert_v1(v_row.user_type, v_row.role_id,
        v_row.access_scope_type, v_row.access_scope_id, v_auth_id);
      IF public.tenant_user_invite_existing_assignment_v1(v_org, v_auth_id, v_row.role_id) IS NULL THEN
        INSERT INTO public.rbac_user_role_assignments(organization_id, user_id, role_id, assigned_by_user_id, metadata)
          VALUES(v_org, v_auth_id, v_row.role_id, auth.uid(), jsonb_build_object('tenant_user_invite_request_id', p_request_id));
      END IF;
    ELSE
      IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_auth_id AND organization_id = v_org)
         OR NOT EXISTS (SELECT 1 FROM public.rbac_effective_assignments_v1 WHERE user_id = v_auth_id
           AND role_id = v_row.role_id AND organization_id = v_org) THEN
        RAISE EXCEPTION 'tenant_user_invite:resend_membership_changed' USING ERRCODE = '42501';
      END IF;
    END IF;
    UPDATE public.tenant_user_invite_requests SET membership_state = 'applied', updated_at = now()
      WHERE id = p_request_id RETURNING * INTO v_row;
  END IF;
  RETURN public.tenant_user_invite_receipt_v1(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.tenant_user_invite_prepare_v1(UUID, JSONB),
  public.tenant_user_invite_dispatch_v1(UUID), public.tenant_user_invite_finalize_v1(UUID) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_prepare_v1(UUID, JSONB),
  public.tenant_user_invite_dispatch_v1(UUID), public.tenant_user_invite_finalize_v1(UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_resend_assert_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_is_service BOOLEAN := public.request_role_is_service_v1();
  v_actor_user_id UUID := CASE
    WHEN public.request_role_is_service_v1() THEN COALESCE(NULLIF(p_args->>'actor_user_id', '')::uuid, auth.uid())
    ELSE auth.uid()
  END;
  v_target_org_id UUID := NULLIF(p_args->>'organization_id', '')::uuid;
  v_target_user_id UUID := NULLIF(p_args->>'target_user_id', '')::uuid;
  v_email TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'email', '')), ''));
  v_actor_org_id UUID;
  v_target_org UUID;
  v_target_email TEXT;
  v_target_status TEXT;
  v_role_key TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'role_key', '')), ''));
  v_status_is_invited BOOLEAN := FALSE;
  v_has_active_assignment BOOLEAN := FALSE;
BEGIN
  IF v_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 requires actor_user_id'
      USING ERRCODE = '23502';
  END IF;

  IF v_target_user_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 requires target_user_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT u.organization_id INTO v_actor_org_id
    FROM public.users u
   WHERE u.id = v_actor_user_id;

  IF v_actor_org_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 actor user % not found', v_actor_user_id
      USING ERRCODE = '23503';
  END IF;

  IF NOT v_is_service THEN
    PERFORM public.assert_capability_v1('users.manage');
  END IF;

  SELECT u.organization_id, lower(u.email), u.status
    INTO v_target_org, v_target_email, v_target_status
    FROM public.users u
   WHERE u.id = v_target_user_id;

  IF v_target_org IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 target user % not found', v_target_user_id
      USING ERRCODE = '23503';
  END IF;

  v_target_org_id := COALESCE(v_target_org_id, v_actor_org_id);

  IF v_target_org IS DISTINCT FROM v_target_org_id
     OR (v_actor_org_id IS NOT NULL AND v_target_org_id <> v_actor_org_id AND NOT public.is_platform_user()) THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 target user % outside tenant scope', v_target_user_id
      USING ERRCODE = '42501';
  END IF;

  -- A client-scoped inviter reaches only people of the own client.
  IF EXISTS (
    SELECT 1 FROM public.users actor JOIN public.users target ON target.id = v_target_user_id
     WHERE actor.id = v_actor_user_id AND actor.access_scope_type IN ('client', 'sender')
       AND public.client_team_member_client_v1(target.access_scope_type, target.access_scope_id)
           IS DISTINCT FROM public.client_team_member_client_v1(actor.access_scope_type, actor.access_scope_id)
  ) THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 target user % outside client scope', v_target_user_id
      USING ERRCODE = '42501';
  END IF;

  IF v_email IS NOT NULL AND v_email <> v_target_email THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 email does not match target user'
      USING ERRCODE = '23514';
  END IF;

  IF v_role_key IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 requires role_key'
      USING ERRCODE = '23502';
  END IF;

  SELECT COALESCE((lv.metadata->>'is_invited')::boolean, FALSE)
    INTO v_status_is_invited
    FROM public.lookup_definitions ld
    JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
   WHERE ld.category = 'user_status'
     AND lv.value = v_target_status
   LIMIT 1;

  IF NOT COALESCE(v_status_is_invited, FALSE) THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 target user % is not invited', v_target_user_id
      USING ERRCODE = '23514';
  END IF;

  IF p_args->>'scope_node_id' IS NOT NULL THEN
    RAISE EXCEPTION 'tenant_user_invite:scope_outside_tenant' USING ERRCODE = '42501';
  END IF;
  SELECT EXISTS (
    SELECT 1
      FROM public.rbac_effective_assignments_v1 a
      JOIN public.rbac_roles r ON r.id = a.role_id
     WHERE a.organization_id = v_target_org
       AND a.user_id = v_target_user_id
       AND r.organization_id = v_target_org AND r.is_active
       AND r.key = v_role_key
  ) INTO v_has_active_assignment;

  IF NOT COALESCE(v_has_active_assignment, FALSE) THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 role_key % is not actively assigned to target user %', v_role_key, v_target_user_id
      USING ERRCODE = '23514';
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'actor_user_id', v_actor_user_id,
    'target_user_id', v_target_user_id,
    'organization_id', v_target_org,
    'email', v_target_email,
    'role_key', v_role_key,
    'status', v_target_status
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_user_invite_resend_assert_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_resend_assert_v1(JSONB) TO authenticated, service_role;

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

  IF p_args->>'scope_node_id' IS NOT NULL THEN
    RAISE EXCEPTION 'tenant_user_invite:scope_outside_tenant' USING ERRCODE = '42501';
  END IF;
  IF v_preflight_only THEN
    PERFORM public.tenant_user_invite_existing_assignment_v1(v_target_org_id, v_existing.id, v_role.id);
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
     AND r.key = v_role_key AND r.is_active
   LIMIT 1;

  IF v_role_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 role_key % not found in org %', v_role_key, v_target_org_id
      USING ERRCODE = '23503';
  END IF;

  v_assignment_id := public.tenant_user_invite_existing_assignment_v1(v_target_org_id, v_target_user_id, v_role_id);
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
