-- ACC-02 role mutations. Requires the ACC-04 windows and ACC-02 hierarchy guards.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT pg_advisory_xact_lock(hashtext('20270101042216_acc02_scoped_role_writes_v1'));

-- The sweep and inline renewal use the same locked rows and correlated audit.
CREATE OR REPLACE FUNCTION public.rbac_expire_locked_assignments_v1(p_ids UUID[], p_now TIMESTAMPTZ)
RETURNS UUID[] LANGUAGE sql SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  WITH revoked AS (
    UPDATE public.rbac_user_role_assignments ura
       SET revoked_at = p_now,
           metadata = COALESCE(ura.metadata, '{}'::jsonb) || jsonb_build_object(
             'revocation_reason', 'effective_window_expired',
             'expired_at', p_now
           ),
           updated_at = p_now
     WHERE ura.id = ANY(p_ids) AND ura.revoked_at IS NULL AND ura.effective_to <= p_now
     RETURNING ura.id, ura.organization_id, ura.user_id, ura.role_id, ura.scope_node_id
  ), audit_rows AS MATERIALIZED (
    SELECT id, organization_id, gen_random_uuid() AS correlation_id,
           jsonb_build_object('user_id', user_id, 'role_id', role_id,
                              'scope_node_id', scope_node_id, 'reason', 'effective_window_expired',
                              'expired_at', p_now) AS details
      FROM revoked
  ), decisions AS (
    INSERT INTO public.decision_log (
      id, organization_id, decision_category, resource_type, resource_id,
      decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
    )
    SELECT gen_random_uuid(), organization_id, 'access_policy.rbac_revoke_role',
           'rbac_user_role_assignment', id, 'expire_rbac_user_role_assignments_v1',
           'revoked', details, 'expire_rbac_user_role_assignments_v1', correlation_id
      FROM audit_rows
  ), events AS (
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    )
    SELECT organization_id, 'rbac_user_role_assignment.expired',
           'rbac_user_role_assignment', id, details, correlation_id, 'pending'
      FROM audit_rows
  )
  SELECT COALESCE(array_agg(id ORDER BY id), '{}'::uuid[]) FROM audit_rows;
$function$;
REVOKE ALL ON FUNCTION public.rbac_expire_locked_assignments_v1(UUID[], TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rbac_expire_locked_assignments_v1(UUID[], TIMESTAMPTZ) TO postgres;

-- Only the four gated entry points below choose the operation and correlation.
-- Keep one critical section for ID/key grants, revokes, retries and JIT renewal.
CREATE FUNCTION public.rbac_mutate_assignment_v1(p_rpc text, p_args jsonb, p_correlation_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_by_key CONSTANT boolean := p_rpc IN ('grant_user_role_v1', 'revoke_user_role_v1');
  v_grant CONSTANT boolean := p_rpc IN ('rbac_grant_role_v1', 'grant_user_role_v1');
  v_actor uuid := auth.uid();
  v_home uuid := public.current_user_org_id();
  v_platform boolean := COALESCE(public.is_platform_user(), FALSE);
  v_org uuid := (p_args->>'organization_id')::uuid;
  v_user uuid := (p_args->>CASE WHEN v_by_key THEN 'target_user_id' ELSE 'user_id' END)::uuid;
  v_role uuid := (p_args->>'role_id')::uuid;
  v_key text := NULLIF(btrim(p_args->>'role_key'), '');
  v_requested uuid := (p_args->>'assignment_id')::uuid;
  v_node uuid;
  v_denial text;
  v_end timestamptz;
  v_reason text := NULLIF(btrim(p_args->>'reason'), '');
  v_row public.rbac_user_role_assignments%ROWTYPE;
  v_open boolean;
  v_action text := 'noop';
  v_decision uuid := gen_random_uuid();
  v_category text;
  v_resource text;
  v_details jsonb;
BEGIN
  IF v_actor IS NULL OR v_home IS NULL OR (public.support_session_for_user_v1(v_actor)).allow_changes IS FALSE THEN
    RAISE EXCEPTION 'role mutation requires an active caller' USING ERRCODE = '42501';
  END IF;
  -- Reject aliases and unknown selectors rather than treating a misspelled
  -- scope, window or assignment precondition as an unrestricted operation.
  IF jsonb_typeof(p_args) IS DISTINCT FROM 'object'
     OR p_args - ARRAY['organization_id','scope_node_id','reason','assignment_id','effective_to']
               - (CASE WHEN v_by_key THEN ARRAY['target_user_id','role_key'] ELSE ARRAY['user_id','role_id'] END) <> '{}'
     OR (v_grant AND v_requested IS NOT NULL)
     OR (v_by_key AND jsonb_typeof(p_args->'role_key') <> 'string')
     OR (p_args->>'reason' IS NOT NULL AND jsonb_typeof(p_args->'reason') <> 'string') THEN
    RAISE EXCEPTION 'invalid role mutation arguments' USING ERRCODE = '22023';
  END IF;
  IF p_args->>'scope_node_id' IS NOT NULL THEN
    IF jsonb_typeof(p_args->'scope_node_id') <> 'string'
       OR p_args->>'scope_node_id' !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'scope_node_id must be a UUID or null' USING ERRCODE = '22023';
    END IF;
    v_node := (p_args->>'scope_node_id')::uuid;
  END IF;
  IF p_args->>'effective_to' IS NOT NULL THEN
    IF NOT v_grant OR v_node IS NULL OR p_args->>'effective_to' !~*
       '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$' THEN
      RAISE EXCEPTION 'effective_to requires a scoped grant and an ISO timestamp with zone' USING ERRCODE = '22023';
    END IF;
    v_end := (p_args->>'effective_to')::timestamptz;
    IF v_end <= now() THEN
      RAISE EXCEPTION 'effective_to must be in the future' USING ERRCODE = '22023';
    END IF;
  END IF;

  IF v_by_key AND (v_user IS NULL OR v_key IS NULL) THEN
    RAISE EXCEPTION '% requires target_user_id and role_key', p_rpc USING ERRCODE = '23502';
  END IF;
  -- Discover the lock key without locking the assignment first. Recheck every
  -- identity field on the locked row below, including assignment-only retries.
  IF v_requested IS NOT NULL THEN
    -- Neither an omitted node nor a reachable sibling may probe a hidden ID.
    -- Check both scopes before deriving any selector-dependent error or lock.
    SELECT a.* INTO v_row FROM public.rbac_user_role_assignments a
      JOIN public.users u ON u.id = a.user_id AND u.organization_id = a.organization_id
      JOIN public.rbac_roles r ON r.id = a.role_id AND r.organization_id = a.organization_id
     WHERE a.id = v_requested AND (v_platform OR a.organization_id = v_home)
       AND (v_platform OR u.access_scope_type <> 'platform')
       AND (NOT v_by_key OR r.key = v_key)
       AND (v_org IS NULL OR a.organization_id = v_org)
       AND (v_user IS NULL OR a.user_id = v_user)
       AND (v_role IS NULL OR a.role_id = v_role)
       AND public.organization_access_open_v1(a.organization_id)
       AND (v_platform OR (
         public.rbac_assignment_visible_v1(a.organization_id, v_node)
         AND (a.scope_node_id IS NOT DISTINCT FROM v_node
              OR public.rbac_assignment_visible_v1(a.organization_id, a.scope_node_id))
       ) OR (v_node IS NULL AND a.scope_node_id IS NULL AND NOT EXISTS (
         SELECT FROM public.organization_memberships m
          WHERE m.organization_id = a.organization_id AND m.user_id = v_actor
       )));
    IF NOT FOUND THEN
      RAISE EXCEPTION 'role assignment not found' USING ERRCODE = '23503';
    END IF;
    v_org := v_row.organization_id;
    v_user := v_row.user_id;
    v_role := v_row.role_id;
  END IF;
  IF v_user IS NULL OR (NOT v_by_key AND v_role IS NULL) THEN
    RAISE EXCEPTION '% requires user_id and role_id', p_rpc USING ERRCODE = '23502';
  END IF;

  -- SCIM takes FOR UPDATE on the target user before touching the same slot.
  -- Keep foreign and missing users indistinguishable, including key revokes.
  SELECT u.organization_id INTO v_org FROM public.users u
   WHERE u.id = v_user AND (v_platform OR (u.organization_id = v_home AND u.access_scope_type <> 'platform'))
     AND u.organization_id = COALESCE(v_org, CASE WHEN v_by_key THEN u.organization_id ELSE v_home END)
     AND (NOT v_grant OR u.status = 'active')
   FOR SHARE;
  IF NOT FOUND OR v_org IS NULL THEN
    RAISE EXCEPTION 'role target not found' USING ERRCODE = '23503';
  END IF;
  SELECT r.id INTO v_role FROM public.rbac_roles r
   WHERE r.organization_id = v_org AND (NOT v_grant OR r.is_active)
     AND (v_role IS NULL OR r.id = v_role) AND (NOT v_by_key OR r.key = v_key)
   FOR SHARE;
  IF NOT FOUND AND (v_grant OR NOT v_by_key OR v_requested IS NOT NULL) THEN
    RAISE EXCEPTION 'role not found' USING ERRCODE = '23503';
  END IF;

  IF v_role IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(v_user::text || ':' || v_role::text, 0));
    SELECT a.* INTO v_row FROM public.rbac_user_role_assignments a
     WHERE a.organization_id = v_org AND a.user_id = v_user AND a.role_id = v_role
       AND a.revoked_at IS NULL FOR UPDATE;
    IF v_requested IS NOT NULL AND NOT FOUND THEN
      SELECT a.* INTO v_row FROM public.rbac_user_role_assignments a
       WHERE a.id = v_requested AND a.organization_id = v_org
         AND a.user_id = v_user AND a.role_id = v_role FOR UPDATE;
    END IF;
  END IF;

  -- Hold lifecycle rows through audit. Legacy home accounts without a membership
  -- retain unscoped access. An existing but lapsed membership is never a fallback.
  PERFORM 1 FROM public.organizations WHERE id = v_org FOR SHARE;
  PERFORM 1 FROM public.organization_lifecycle WHERE organization_id = v_org FOR SHARE;
  PERFORM 1 FROM public.organization_memberships
   WHERE organization_id = v_org AND user_id IN (v_actor, v_user) ORDER BY user_id FOR SHARE;
  IF public.organization_access_open_v1(v_org) IS NOT TRUE
     OR EXISTS (
       SELECT FROM public.organization_memberships m
        WHERE m.organization_id = v_org AND ((NOT v_platform AND m.user_id = v_actor)
          OR (v_grant AND m.user_id = v_user))
          AND NOT public.organization_membership_is_active_v1(m.user_id, v_org)
     ) THEN
    v_denial := 'role mutation requires active tenant access';
  ELSIF v_node IS NOT NULL THEN
    IF v_grant AND NOT v_platform AND NOT public.organization_membership_is_active_v1(v_actor, v_org) THEN
      RAISE EXCEPTION '% requires an unscoped assignment', p_rpc USING ERRCODE = '42501';
    END IF;
    PERFORM 1 FROM public.hierarchy_nodes n WHERE n.id = v_node
      AND n.organization_id = v_org AND n.node_type <> 'platform' AND n.is_active FOR SHARE;
    IF NOT FOUND OR (v_grant AND NOT public.organization_membership_is_active_v1(v_user, v_org)) THEN
      v_denial := 'role scope is unavailable';
    ELSIF NOT v_platform THEN
      -- Pin the actor's path against a concurrent hierarchy rebuild or
      -- deactivation, then authorize with the same predicate as assignment RLS.
      PERFORM 1 FROM public.hierarchy_closure c JOIN public.hierarchy_nodes u ON u.id = c.descendant_node_id
       WHERE c.ancestor_node_id = v_node AND u.organization_id = v_org
         AND u.source_table = 'users' AND u.source_id = v_actor AND u.is_active FOR SHARE;
      IF NOT FOUND OR public.rbac_assignment_visible_v1(v_org, v_node) IS NOT TRUE THEN
        v_denial := 'role scope is unavailable';
      END IF;
    END IF;
  END IF;

  -- After a lock wait, conceal inaccessible rows before conflicts, expiry and
  -- audit. An explicit ID must still fail, while a tuple sees an empty slot.
  IF NOT v_grant AND NOT v_platform AND v_row.scope_node_id IS NOT NULL
     AND v_row.scope_node_id IS DISTINCT FROM v_node
     AND public.rbac_assignment_visible_v1(v_org, v_row.scope_node_id) IS NOT TRUE THEN
    v_row := NULL;
  END IF;
  IF v_requested IS NOT NULL THEN
    IF v_denial IS NOT NULL OR v_row.id IS NULL THEN
      RAISE EXCEPTION 'role assignment not found' USING ERRCODE = '23503';
    END IF;
    IF v_row.id <> v_requested THEN
      -- A replacement holds the slot. Recheck visibility of the retired ID too.
      IF NOT EXISTS (
        SELECT FROM public.rbac_user_role_assignments a
         WHERE a.id = v_requested AND a.organization_id = v_org
           AND a.user_id = v_user AND a.role_id = v_role
           AND (v_platform OR a.scope_node_id IS NULL OR public.rbac_assignment_visible_v1(v_org, a.scope_node_id))
      ) THEN
        RAISE EXCEPTION 'role assignment not found' USING ERRCODE = '23503';
      END IF;
      RAISE EXCEPTION 'role assignment no longer matches' USING ERRCODE = '42501';
    END IF;
  ELSIF v_denial IS NOT NULL THEN
    RAISE EXCEPTION USING MESSAGE = v_denial, ERRCODE = '42501';
  END IF;
  IF v_row.id IS NOT NULL AND v_row.scope_node_id IS DISTINCT FROM v_node THEN
    IF v_grant AND (v_node IS NULL OR v_row.scope_node_id IS NULL) THEN
      RAISE EXCEPTION '% requires an unscoped assignment', p_rpc USING ERRCODE = '42501';
    END IF;
    RAISE EXCEPTION 'role assignment belongs to another scope' USING ERRCODE = '42501';
  END IF;

  v_open := v_row.id IS NOT NULL AND v_row.revoked_at IS NULL;
  IF v_open AND v_row.effective_to <= now() THEN
    PERFORM public.rbac_expire_locked_assignments_v1(ARRAY[v_row.id], now());
    v_open := FALSE;
  END IF;
  IF v_grant THEN
    IF NOT v_open THEN
      INSERT INTO public.rbac_user_role_assignments
        (organization_id, user_id, role_id, scope_node_id, assigned_by_user_id, effective_to, metadata)
      VALUES (v_org, v_user, v_role, v_node, v_actor, v_end,
              jsonb_strip_nulls(jsonb_build_object('grant_reason', v_reason)))
      RETURNING * INTO v_row;
      v_action := 'granted';
    ELSIF v_row.effective_from > now() OR (p_args ? 'effective_to' AND v_row.effective_to IS DISTINCT FROM v_end) THEN
      RAISE EXCEPTION 'role assignment has a conflicting access window' USING ERRCODE = '23505';
    END IF;
  ELSIF v_open THEN
    UPDATE public.rbac_user_role_assignments
       SET revoked_at = now(), revoked_by_user_id = v_actor, updated_at = now(),
           metadata = metadata || jsonb_strip_nulls(jsonb_build_object('revoke_reason', v_reason))
     WHERE id = v_row.id;
    v_action := 'revoked';
  END IF;

  v_category := CASE p_rpc
    WHEN 'rbac_grant_role_v1' THEN 'access_policy.rbac_grant_role'
    WHEN 'rbac_revoke_role_v1' THEN 'access_policy.rbac_revoke_role'
    WHEN 'grant_user_role_v1' THEN 'users.grant_role'
    WHEN 'revoke_user_role_v1' THEN 'users.revoke_role'
  END;
  v_resource := CASE WHEN v_row.id IS NULL THEN 'user' ELSE 'rbac_user_role_assignment' END;
  v_details := jsonb_strip_nulls(jsonb_build_object(
    CASE WHEN v_by_key THEN 'target_user_id' ELSE 'user_id' END, v_user,
    'role_id', v_role, 'role_key', v_key, 'reason', v_reason,
    'noop_reason', CASE WHEN v_role IS NULL THEN 'role_key_not_found' END,
    'effective_from', v_row.effective_from, 'effective_to', v_row.effective_to,
    'idempotent_no_op', v_action = 'noop'
  )) || jsonb_build_object('scope_node_id', v_node);
  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision, v_org, v_category, v_resource, COALESCE(v_row.id, v_user),
    p_rpc, v_action, v_details, p_rpc, p_correlation_id
  );
  IF v_role IS NOT NULL THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      v_org, CASE WHEN v_by_key THEN 'users.role_' ELSE 'rbac_user_role_assignment.' END || v_action,
      v_resource, COALESCE(v_row.id, v_user), v_details, p_correlation_id, 'pending'
    );
  END IF;
  RETURN (v_details - 'reason' - 'noop_reason') || jsonb_build_object(
    'ok', true, 'action', v_action, 'rbac_user_role_assignment_id', v_row.id,
    'correlation_id', p_correlation_id, 'settings_resolution_id', v_decision
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.rbac_mutate_assignment_v1(text, jsonb, uuid)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.rbac_mutate_assignment_v1(text, jsonb, uuid) TO postgres;

-- The existing api.* wrappers pass p_args through unchanged. Preserve each
-- public entry point's owner, capability and organization-level check.
CREATE OR REPLACE FUNCTION public.rbac_grant_role_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_correlation_id UUID := gen_random_uuid();
BEGIN
  PERFORM 1 FROM public.users WHERE id = auth.uid() FOR SHARE;
  PERFORM public.assert_capability_v1('access_policy.approve');
  PERFORM public.assert_organization_level_v1('rbac_grant_role_v1');
  RETURN public.rbac_mutate_assignment_v1('rbac_grant_role_v1', p_args, v_correlation_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.rbac_grant_role_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rbac_grant_role_v1(jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.rbac_revoke_role_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_correlation_id UUID := gen_random_uuid();
BEGIN
  PERFORM 1 FROM public.users WHERE id = auth.uid() FOR SHARE;
  PERFORM public.assert_capability_v1('access_policy.approve');
  PERFORM public.assert_organization_level_v1('rbac_revoke_role_v1');
  RETURN public.rbac_mutate_assignment_v1('rbac_revoke_role_v1', p_args, v_correlation_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.rbac_revoke_role_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rbac_revoke_role_v1(jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.grant_user_role_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_correlation_id UUID := gen_random_uuid();
BEGIN
  PERFORM 1 FROM public.users WHERE id = auth.uid() FOR SHARE;
  PERFORM public.assert_capability_v1('users.manage');
  PERFORM public.assert_organization_level_v1('grant_user_role_v1');
  RETURN public.rbac_mutate_assignment_v1('grant_user_role_v1', p_args, v_correlation_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.grant_user_role_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.grant_user_role_v1(jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.revoke_user_role_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_correlation_id UUID := gen_random_uuid();
BEGIN
  PERFORM 1 FROM public.users WHERE id = auth.uid() FOR SHARE;
  PERFORM public.assert_capability_v1('users.manage');
  PERFORM public.assert_organization_level_v1('revoke_user_role_v1');
  RETURN public.rbac_mutate_assignment_v1('revoke_user_role_v1', p_args, v_correlation_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.revoke_user_role_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.revoke_user_role_v1(jsonb) TO authenticated, service_role;

-- A second required PostgREST argument makes a scoped write fail on older
-- servers before they can dispatch to a jsonb-only RPC that ignores scope.
-- Delegate to the existing entry points so privileges and audit stay identical.
CREATE FUNCTION api.rbac_grant_role_v1(p_args jsonb, p_scope_node_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  IF p_scope_node_id IS NULL OR lower(p_args->>'scope_node_id') IS DISTINCT FROM p_scope_node_id::text THEN
    RAISE EXCEPTION 'scope_node_id must match p_scope_node_id' USING ERRCODE = '22023';
  END IF;
  RETURN api.rbac_grant_role_v1(p_args);
END;
$function$;
REVOKE ALL ON FUNCTION api.rbac_grant_role_v1(jsonb, uuid) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION api.rbac_grant_role_v1(jsonb, uuid) TO authenticated, service_role;

CREATE FUNCTION api.rbac_revoke_role_v1(p_args jsonb, p_scope_node_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  IF p_scope_node_id IS NULL OR lower(p_args->>'scope_node_id') IS DISTINCT FROM p_scope_node_id::text THEN
    RAISE EXCEPTION 'scope_node_id must match p_scope_node_id' USING ERRCODE = '22023';
  END IF;
  RETURN api.rbac_revoke_role_v1(p_args);
END;
$function$;
REVOKE ALL ON FUNCTION api.rbac_revoke_role_v1(jsonb, uuid) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION api.rbac_revoke_role_v1(jsonb, uuid) TO authenticated, service_role;

CREATE FUNCTION api.grant_user_role_v1(p_args jsonb, p_scope_node_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  IF p_scope_node_id IS NULL OR lower(p_args->>'scope_node_id') IS DISTINCT FROM p_scope_node_id::text THEN
    RAISE EXCEPTION 'scope_node_id must match p_scope_node_id' USING ERRCODE = '22023';
  END IF;
  RETURN api.grant_user_role_v1(p_args);
END;
$function$;
REVOKE ALL ON FUNCTION api.grant_user_role_v1(jsonb, uuid) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION api.grant_user_role_v1(jsonb, uuid) TO authenticated, service_role;

CREATE FUNCTION api.revoke_user_role_v1(p_args jsonb, p_scope_node_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  IF p_scope_node_id IS NULL OR lower(p_args->>'scope_node_id') IS DISTINCT FROM p_scope_node_id::text THEN
    RAISE EXCEPTION 'scope_node_id must match p_scope_node_id' USING ERRCODE = '22023';
  END IF;
  RETURN api.revoke_user_role_v1(p_args);
END;
$function$;
REVOKE ALL ON FUNCTION api.revoke_user_role_v1(jsonb, uuid) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION api.revoke_user_role_v1(jsonb, uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.rbac_grant_role_v1(jsonb) IS
  'access_policy.approve: grant user_id + role_id in the exact scope_node_id (omitted/null for tenant). A scoped grant may set effective_to. Revoke first to change scope.';
COMMENT ON FUNCTION public.rbac_revoke_role_v1(jsonb) IS
  'access_policy.approve: revoke assignment_id or user_id + role_id. All supplied selectors and scope_node_id (omitted/null for tenant) must match.';
COMMENT ON FUNCTION public.grant_user_role_v1(jsonb) IS
  'users.manage: grant target_user_id + role_key in the exact scope_node_id (omitted/null for tenant). A scoped grant may set effective_to.';
COMMENT ON FUNCTION public.revoke_user_role_v1(jsonb) IS
  'users.manage: revoke target_user_id + role_key in the exact scope_node_id (omitted/null for tenant), optionally bound by assignment_id.';

COMMIT;
