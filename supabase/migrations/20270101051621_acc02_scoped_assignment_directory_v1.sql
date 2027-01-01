-- ACC-02: exact role readback through the two existing Console directories.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT pg_advisory_xact_lock(hashtext('20270101051621_acc02_scoped_assignment_directory_v1'));

-- A Users reader need not administer memberships. An invisible membership
-- must never be mistaken for a pre-enrollment account. Bind this predicate
-- by OID in the invoker views, without granting schema or table access.
CREATE SCHEMA role_directory_private;
REVOKE ALL ON SCHEMA role_directory_private FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;

CREATE FUNCTION role_directory_private.target_eligible_v1(
  p_org uuid, p_user uuid, p_node uuid, p_revoked boolean
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $eligible$
  SELECT public.organization_access_open_v1(p_org)
    AND (p_node IS NULL OR EXISTS (
      SELECT FROM public.hierarchy_nodes n
       WHERE n.id = p_node AND n.organization_id = p_org AND n.is_active AND n.node_type <> 'platform'
    ))
    AND EXISTS (
      SELECT FROM public.users u
       WHERE u.id = p_user AND u.organization_id = p_org
         AND (u.access_scope_type <> 'platform' OR public.is_platform_user()
              OR current_setting('role') IN ('postgres', 'service_role')
              OR (current_setting('role') = 'none' AND session_user = 'postgres'))
         -- A revoke remains verifiable after the target loses access.
         AND (p_revoked OR (u.status = 'active' AND (
           public.organization_membership_is_active_v1(u.id, p_org)
           OR (p_node IS NULL AND NOT EXISTS (
             SELECT FROM public.organization_memberships m
              WHERE m.user_id = u.id AND m.organization_id = p_org
           ))
         )))
    );
$eligible$;
REVOKE ALL ON FUNCTION role_directory_private.target_eligible_v1(uuid, uuid, uuid, boolean)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION role_directory_private.target_eligible_v1(uuid, uuid, uuid, boolean)
  TO authenticated, service_role, ui_rpc_executor;

-- The write RPCs retain home-tenant authority before enrollment. Require
-- BOTH the corresponding write authority and the directory's own read
-- capability. A support session or a lapsed membership is never a fallback.
CREATE FUNCTION role_directory_private.pre_enrollment_home_v1(p_users boolean)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $home$
  SELECT actor.organization_id
    FROM public.users actor
   WHERE actor.id = auth.uid() AND actor.status = 'active' AND actor.access_scope_type = 'tenant'
     AND current_setting('role') = 'authenticated' AND NOT public.request_role_is_service_v1()
     AND actor.organization_id = public.current_user_org_id()
     AND actor.organization_id = public.current_user_scope_id()
     AND public.organization_access_open_v1(actor.organization_id)
     AND NOT EXISTS (
       SELECT FROM public.organization_memberships m
        WHERE m.organization_id = actor.organization_id AND m.user_id = actor.id
     )
     AND CASE WHEN p_users THEN
       public.user_has_capability_v1('users.read') AND public.user_has_capability_v1('users.manage')
     ELSE
       public.user_has_capability_v1('access_policy.read') AND public.user_has_capability_v1('access_policy.approve')
     END;
$home$;
REVOKE ALL ON FUNCTION role_directory_private.pre_enrollment_home_v1(boolean)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION role_directory_private.pre_enrollment_home_v1(boolean) TO postgres;

-- No raw row, actor IDs, metadata or scoped evidence crosses this boundary.
-- The two callers bind the directory at view creation, never from a request.
CREATE FUNCTION role_directory_private.pre_enrollment_roles_v1(p_users boolean)
RETURNS TABLE(id uuid, organization_id uuid, user_id uuid, role_id uuid, assigned_at timestamptz,
              revoked_at timestamptz, effective_from timestamptz, effective_to timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $roles$
  SELECT a.id, a.organization_id, a.user_id, a.role_id, a.assigned_at, a.revoked_at, a.effective_from, a.effective_to
    FROM public.rbac_user_role_assignments a
   WHERE a.organization_id = (SELECT role_directory_private.pre_enrollment_home_v1(p_users))
     AND a.scope_node_id IS NULL AND (NOT p_users OR a.revoked_at IS NULL)
     AND role_directory_private.target_eligible_v1(a.organization_id, a.user_id, NULL, a.revoked_at IS NOT NULL);
$roles$;
REVOKE ALL ON FUNCTION role_directory_private.pre_enrollment_roles_v1(boolean)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION role_directory_private.pre_enrollment_roles_v1(boolean)
  TO authenticated, service_role, ui_rpc_executor;

-- CREATE OR REPLACE retains the original column positions, ownership and ACLs.
-- The assignment policy enforces the reader's membership and hierarchy path.
-- Join the visible role in the same organization before exposing any evidence.
CREATE OR REPLACE VIEW public.v_user_directory WITH (security_invoker = true) AS
SELECT u.id, u.organization_id, u.email, u.full_name, u.user_type, u.status,
       u.access_scope_type, u.access_scope_id, u.created_at, u.last_login_at,
       o.name AS organization_label, o.slug AS organization_slug,
       CASE WHEN u.access_scope_type IS NULL THEN NULL ELSE initcap(u.access_scope_type) END AS access_scope_label,
       roles.active_role_count,
       COALESCE(roles.active_role_keys, ARRAY[]::text[]) AS active_role_keys,
       u.access_scope_type = 'platform' AS is_platform_user,
       u.access_scope_type = 'tenant' AS is_tenant_user,
       u.access_scope_type = 'client' AS is_client_user,
       u.access_scope_type = 'sender' AS is_sender_user,
       COALESCE(roles.active_role_assignments, '[]'::jsonb) AS active_role_assignments
  FROM public.users u
  LEFT JOIN public.organizations o ON o.id = u.organization_id
  CROSS JOIN LATERAL (
    SELECT count(*)::int AS active_role_count,
           array_agg(DISTINCT r.key ORDER BY r.key) AS active_role_keys,
           jsonb_agg(jsonb_build_object('id', a.id, 'role_key', r.key, 'scope_node_id', a.scope_node_id)
                     ORDER BY r.key, a.scope_node_id NULLS FIRST, a.id) AS active_role_assignments
      FROM (
        SELECT id, organization_id, user_id, role_id, scope_node_id, revoked_at, effective_from, effective_to
          FROM public.rbac_user_role_assignments
        UNION ALL
        SELECT id, organization_id, user_id, role_id, NULL::uuid, revoked_at, effective_from, effective_to
          FROM role_directory_private.pre_enrollment_roles_v1(true)
      ) a
      JOIN public.rbac_roles r ON r.id = a.role_id AND r.organization_id = a.organization_id AND r.is_active
     WHERE a.organization_id = u.organization_id AND a.user_id = u.id
       AND (current_user IN ('postgres', 'service_role') OR current_setting('role') = 'service_role'
            OR (SELECT public.user_has_capability_v1('users.read')))
       AND a.revoked_at IS NULL AND a.effective_from <= now()
       AND (a.effective_to IS NULL OR a.effective_to > now())
       AND role_directory_private.target_eligible_v1(a.organization_id, a.user_id, a.scope_node_id, false)
  ) roles;

CREATE OR REPLACE VIEW public.v_rbac_user_role_assignment_directory WITH (security_invoker = true) AS
SELECT a.id, a.organization_id, a.user_id, u.email AS user_email, u.full_name AS user_full_name,
       a.role_id, r.key AS role_key, r.name AS role_name, a.assigned_by_user_id,
       assigned_by.email AS assigned_by_email, a.assigned_at, a.revoked_by_user_id,
       revoked_by.email AS revoked_by_email, a.revoked_at, a.metadata, a.created_at, a.updated_at,
       a.scope_node_id, a.effective_from, a.effective_to
  FROM (
    SELECT id, organization_id, user_id, role_id, assigned_by_user_id, assigned_at, revoked_by_user_id,
           revoked_at, metadata, created_at, updated_at, scope_node_id, effective_from, effective_to
      FROM public.rbac_user_role_assignments
    UNION ALL
    SELECT id, organization_id, user_id, role_id, NULL::uuid, assigned_at, NULL::uuid,
           revoked_at, NULL::jsonb, NULL::timestamptz, NULL::timestamptz, NULL::uuid, effective_from, effective_to
      FROM role_directory_private.pre_enrollment_roles_v1(false)
  ) a
  JOIN public.rbac_roles r ON r.id = a.role_id AND r.organization_id = a.organization_id
  LEFT JOIN public.users u ON u.id = a.user_id AND u.organization_id = a.organization_id
  LEFT JOIN public.users assigned_by ON assigned_by.id = a.assigned_by_user_id
  LEFT JOIN public.users revoked_by ON revoked_by.id = a.revoked_by_user_id
 WHERE (current_user IN ('postgres', 'service_role') OR current_setting('role') = 'service_role'
        OR (SELECT public.user_has_capability_v1('access_policy.read')))
   AND (a.revoked_at IS NOT NULL OR (r.is_active AND a.effective_from <= now()
        AND (a.effective_to IS NULL OR a.effective_to > now())))
   AND role_directory_private.target_eligible_v1(a.organization_id, a.user_id, a.scope_node_id, a.revoked_at IS NOT NULL);

CREATE OR REPLACE FUNCTION public.ui_list_user_security_actions_v1(
  p_target_user_id UUID,
  p_limit INTEGER DEFAULT 10
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_target_org UUID;
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 10), 1), 50);
  v_rows JSONB := '[]'::jsonb;
  v_total BIGINT := 0;
BEGIN
  IF p_target_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_list_user_security_actions_v1 requires target user id'
      USING ERRCODE = '23502';
  END IF;

  IF v_scope_type = 'tenant' AND v_scope_id IS NULL THEN
    v_scope_id := public.current_user_org_id();
  END IF;

  SELECT u.organization_id
    INTO v_target_org
    FROM public.users u
   WHERE u.id = p_target_user_id;

  IF v_target_org IS NULL THEN
    RAISE EXCEPTION 'ui_list_user_security_actions_v1 user % not found', p_target_user_id
      USING ERRCODE = '23503';
  END IF;

  PERFORM public.assert_capability_v1('users.read', v_scope_type, v_scope_id);

  IF NOT public.is_platform_user()
     AND COALESCE(v_scope_id, public.current_user_org_id()) IS DISTINCT FROM v_target_org THEN
    RAISE EXCEPTION 'ui_list_user_security_actions_v1 target user % outside tenant scope', p_target_user_id
      USING ERRCODE = '42501';
  END IF;

  WITH decision_scope AS (
    SELECT dl.*
      FROM public.decision_log dl
     WHERE dl.organization_id = v_target_org
       AND dl.decision_point IN (
         'grant_user_role_v1',
         'revoke_user_role_v1',
         'revoke_session_v1',
         'suspend_user_v1',
         'reactivate_user_v1',
         'force_password_reset_v1',
         'tenant_user_invite_apply_v1',
         'tenant_user_invite_accept_v1'
       )
       AND (
         (dl.resource_type = 'user' AND dl.resource_id = p_target_user_id)
         OR dl.decision_inputs->>'target_user_id' = p_target_user_id::text
         OR dl.decision_inputs->>'user_id' = p_target_user_id::text
       )
       -- Console also reads the decision after a role mutation. This
       -- definer runs outside assignment RLS, so bind scoped decisions to
       -- their exact target, role and visible node before counting or paging.
       AND (
         dl.decision_point NOT IN ('grant_user_role_v1', 'revoke_user_role_v1')
         OR (dl.decision_inputs->>'scope_node_id' IS NULL AND (
           public.is_platform_user() OR public.rbac_assignment_visible_v1(v_target_org, NULL)
           OR v_target_org = (SELECT role_directory_private.pre_enrollment_home_v1(true))
         ))
         OR EXISTS (
           SELECT FROM public.hierarchy_nodes n
           LEFT JOIN public.rbac_roles r ON r.organization_id = n.organization_id
             AND r.key = dl.decision_inputs->>'role_key'
           WHERE n.organization_id = v_target_org
             AND n.id = CASE WHEN pg_input_is_valid(dl.decision_inputs->>'scope_node_id', 'uuid')
                             THEN (dl.decision_inputs->>'scope_node_id')::uuid END
             AND (public.is_platform_user() OR public.rbac_assignment_visible_v1(v_target_org, n.id))
             AND role_directory_private.target_eligible_v1(v_target_org, p_target_user_id, n.id,
                   dl.resource_type = 'rbac_user_role_assignment')
             AND (
               (dl.resource_type = 'rbac_user_role_assignment'
                AND r.id::text = dl.decision_inputs->>'role_id' AND EXISTS (
                 SELECT FROM public.rbac_user_role_assignments a
                  WHERE a.id = dl.resource_id AND a.organization_id = v_target_org
                    AND a.user_id = p_target_user_id AND a.role_id = r.id AND a.scope_node_id = n.id
               ))
               -- Revoking an absent role records a user decision without
               -- an assignment ID. It still belongs to the requested node.
               OR (dl.resource_type = 'user' AND dl.resource_id = p_target_user_id
                 AND dl.decision_point = 'revoke_user_role_v1' AND dl.decision_outcome = 'noop'
                 AND dl.decision_category = 'users.revoke_role' AND dl.performed_by_system = dl.decision_point
                 AND dl.correlation_id IS NOT NULL AND dl.decision_reason IS NULL AND dl.settings_resolution_id IS NULL
                 -- Compare the complete writer payload. Only a trimmed, nonempty
                 -- string can round-trip as a key or an optional reason.
                 AND dl.decision_inputs->>'role_key' <> ''
                 AND dl.decision_inputs = jsonb_build_object(
                   'target_user_id', p_target_user_id, 'scope_node_id', n.id, 'idempotent_no_op', true,
                   'role_key', btrim(dl.decision_inputs->>'role_key')
                 ) || jsonb_strip_nulls(jsonb_build_object('reason', NULLIF(btrim(dl.decision_inputs->>'reason'), '')))
                   || CASE
                     WHEN r.id IS NOT NULL AND dl.decision_inputs ? 'role_id'
                       THEN jsonb_build_object('role_id', r.id)
                     -- A later insert can share the receipt's transaction timestamp.
                     -- Only a role already present before it contradicts a missing key.
                     WHEN r.id IS NULL OR r.created_at >= dl.timestamp
                       THEN jsonb_build_object('noop_reason', 'role_key_not_found')
                   END)
             )
         )
       )
  ), row_data AS (
      SELECT
        dl.id,
        dl.organization_id,
        dl.timestamp,
        dl.decision_category,
        dl.decision_point,
        dl.decision_outcome,
        dl.decision_reason,
        dl.decision_inputs,
        dl.resource_type,
        dl.resource_id,
        dl.correlation_id,
        dl.settings_resolution_id,
        dl.performed_by_system,
        dl.decision_inputs->>'password_reset_intent_id' AS password_reset_intent_id,
        dl.decision_inputs->>'role_key' AS role_key,
        dl.decision_inputs->>'session_id' AS session_id,
        dl.decision_inputs->>'reason' AS action_reason,
        COALESCE(dl.decision_inputs->>'email', dl.decision_inputs->>'invite_email') AS invite_email,
        dl.decision_inputs->>'invite_email_sent' AS invite_email_sent,
        dl.decision_inputs->>'send_invite_email_requested' AS send_invite_email_requested,
        dl.decision_inputs->>'invite_redirect_to' AS invite_redirect_to,
        dl.decision_inputs->>'accepted_from_status' AS accepted_from_status,
        dl.decision_inputs->>'accepted_to_status' AS accepted_to_status
      FROM decision_scope dl
      ORDER BY dl.timestamp DESC
      LIMIT v_limit
  )
  SELECT (SELECT count(*) FROM decision_scope),
         COALESCE(jsonb_agg(to_jsonb(row_data) ORDER BY row_data.timestamp DESC), '[]'::jsonb)
    INTO v_total, v_rows FROM row_data;

  RETURN jsonb_build_object(
    'rows', v_rows,
    'total', v_total,
    'limit', v_limit,
    'offset', 0,
    'page', 0,
    'page_size', v_limit
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_list_user_security_actions_v1(uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_list_user_security_actions_v1(uuid, integer) TO authenticated, service_role;

-- ui_rpc_registry_v1 takes the security boundary and select list from the
-- canonical root even for tenant overrides. Preserve every existing field.
DO $registry$
DECLARE
  setting record;
  resources jsonb;
  additions constant jsonb := '{
    "user_directory": ["active_role_assignments"],
    "rbac_user_role_assignments": ["scope_node_id", "effective_from", "effective_to"]
  }';
BEGIN
  SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version INTO STRICT setting
    FROM public.settings s JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     AND sv.category = s.category AND sv.scope_hash = s.scope_hash AND sv.value = s.cached_value
   WHERE s.category = 'ui_read_registry' AND s.scope_type = public.get_root_scope_type_key_v1()
     AND s.scope_id IS NULL AND sv.approved_at IS NOT NULL AND sv.effective_until IS NULL
   FOR UPDATE OF s, sv;

  SELECT jsonb_agg(CASE WHEN additions ? (r->>'key') THEN
           jsonb_set(r, '{select}', (r->'select') || (additions->(r->>'key')))
         ELSE r END ORDER BY ord) INTO STRICT resources
    FROM jsonb_array_elements(setting.value->'resources') WITH ORDINALITY entries(r, ord)
  HAVING count(*) FILTER (WHERE additions ? (r->>'key')) = 2
     AND count(*) FILTER (WHERE additions ? (r->>'key') AND jsonb_typeof(r->'select') = 'array'
           AND NOT r ? 'read_relation' AND r#>>'{scope_columns,tenant}' = 'organization_id') = 2
     AND count(*) FILTER (WHERE r->>'key' = 'user_directory' AND r->>'relation' = 'public.v_user_directory'
           AND r->>'capability_read' = 'users.read') = 1
     AND count(*) FILTER (WHERE r->>'key' = 'rbac_user_role_assignments'
           AND r->>'relation' = 'public.v_rbac_user_role_assignment_directory'
           AND r->>'capability_read' = 'access_policy.read') = 1;

  PERFORM public.upsert_settings_value_v1('ui_read_registry', setting.scope_type, setting.scope_id,
    jsonb_set(setting.value, '{resources}', resources),
    'migration:20270101051621_acc02_scoped_assignment_directory_v1.sql', setting.schema_version,
    'Expose exact active Users roles and scoped RBAC grant windows');
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
END;
$registry$;

-- Extend the sealed executor plan by exactly the two OID-bound helpers. No
-- authority to name the schema or read memberships, nodes or lifecycle rows.
DO $receipt$
DECLARE
  prior_seal text;
  digest text;
  prior_after jsonb;
  live_plan jsonb;
  added constant jsonb := jsonb_build_array(jsonb_build_object(
    'object_kind', 'function', 'privilege', 'EXECUTE', 'column_name', NULL,
    'object_id', 'role_directory_private.target_eligible_v1(uuid,uuid,uuid,boolean)'::regprocedure::oid),
    jsonb_build_object('object_kind', 'function', 'privilege', 'EXECUTE', 'column_name', NULL,
    'object_id', 'role_directory_private.pre_enrollment_roles_v1(boolean)'::regprocedure::oid));
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid = 'public.marketplace_review_readback_state_v1'::regclass)
      IS DISTINCT FROM current_user::regrole::oid THEN
    RAISE EXCEPTION 'Executor receipt owner mismatch' USING ERRCODE = '42501';
  END IF;
  prior_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  IF digest IS NULL OR prior_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || digest THEN
    RAISE EXCEPTION 'Executor receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT prior_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
    INTO live_plan FROM public.ui_rpc_executor_privilege_plan_v1() p;
  IF live_plan IS DISTINCT FROM (
    SELECT jsonb_agg(e ORDER BY e->>'object_kind', (e->>'object_id')::oid, e->>'privilege', e->>'column_name')
      FROM jsonb_array_elements(prior_after || added) e
  ) THEN
    RAISE EXCEPTION 'Unexpected role directory executor plan delta';
  END IF;
  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
    VALUES ('role_directory_extension_v1', jsonb_build_object('predecessor_seal', prior_seal, 'added', added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(e ORDER BY e->>'object_kind', (e->>'object_id')::oid, e->>'privilege', e->>'column_name')
      FROM jsonb_array_elements(value || added) e
  ) WHERE key IN ('plan_before', 'plan_after');
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
                 'marketplace_review_readback_state_v1:sha256:' || digest);
END;
$receipt$;
COMMIT;
