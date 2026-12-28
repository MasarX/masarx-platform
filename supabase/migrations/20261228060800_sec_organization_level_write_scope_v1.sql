-- An account that is limited to a client or sender changes nothing at the level of its whole organization.
--
-- Roles are given to a person, not to a level, so a client account can hold a permission such as settings.write. That
-- permission also counted when a function asked for it at organization level. The capability evaluators changed here
-- ask capability_level_in_reach_v1() too: for a client or sender account, only permissions to read (.read and
-- .download) count at organization level. Organization-only callers that omit an explicit scope keep their existing
-- behavior and require separate guards.
-- Reads stay as they are, because clients and senders inherit what their organization decides.
--
-- The three functions that change settings also accept system.write at the caller's own level, so they check the level of
-- the setting themselves with assert_settings_level_v1().
--
-- A client account that imports a file needs the permission at its own level, where it holds it.
--
-- Organization accounts, platform staff, the service role and jobs without a user are not affected, and an account
-- without a level still gets the answer no. Signatures and grants of the replaced functions do not change, so the prior
-- release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.capability_level_in_reach_v1(p_capability_key TEXT, p_scope_type TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  -- Nearly every call ends here, before the account is looked up.
  IF p_scope_type IS DISTINCT FROM 'tenant' OR p_capability_key LIKE '%.read' OR p_capability_key LIKE '%.download' THEN
    RETURN TRUE;
  END IF;
  RETURN public.request_role_is_service_v1() OR COALESCE(public.current_user_scope_type() NOT IN ('client', 'sender'), FALSE);
END;
$function$;

CREATE FUNCTION public.assert_settings_level_v1(p_caller TEXT, p_scope_type TEXT, p_scope_id UUID)
RETURNS VOID
LANGUAGE plpgsql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  IF public.current_user_scope_type() IN ('client', 'sender') AND NOT public.request_role_is_service_v1()
     AND (p_scope_type = 'tenant' OR NOT public.access_policy_scope_is_visible_to_current_user_v1(p_scope_type, p_scope_id)) THEN
    RAISE EXCEPTION '% cannot change settings above the level of the account', p_caller USING ERRCODE = '42501';
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.capability_level_in_reach_v1(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.capability_level_in_reach_v1(TEXT, TEXT) TO service_role;
REVOKE ALL ON FUNCTION public.assert_settings_level_v1(TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assert_settings_level_v1(TEXT, TEXT, UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.user_has_capability_v1(p_capability_key text, p_scope_type text DEFAULT NULL::text, p_scope_id uuid DEFAULT NULL::uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID;
  v_user_type TEXT;
  v_scope_type TEXT := lower(COALESCE(NULLIF(p_scope_type, ''), public.current_user_scope_type(), 'global'));
  v_scope_id UUID := COALESCE(p_scope_id, public.current_user_scope_id());
  v_policy JSONB;
  v_allowed BOOLEAN := FALSE;
BEGIN
  SELECT auth.uid() INTO v_user_id;
  IF v_user_id IS NULL THEN
    RETURN FALSE;
  END IF;

  IF v_scope_type = 'platform' THEN
    v_scope_type := 'global';
    v_scope_id := NULL;
  ELSIF v_scope_type = 'organization' THEN
    v_scope_type := 'tenant';
  END IF;

  IF NOT public.capability_level_in_reach_v1(p_capability_key, v_scope_type) THEN
    RETURN FALSE;
  END IF;

  SELECT user_type INTO v_user_type
    FROM public.users
   WHERE id = v_user_id;

  v_policy := public.access_decision_policy_v1(v_scope_type, v_scope_id);

  IF v_policy IS NULL THEN
    RETURN FALSE;
  END IF;

  SELECT allowed INTO v_allowed
    FROM public.access_eval_capability_v1(
      v_policy,
      p_capability_key,
      v_scope_type,
      v_scope_id,
      v_user_id,
      v_user_type
    );

  RETURN COALESCE(v_allowed, FALSE);
END;
$function$;

CREATE OR REPLACE FUNCTION public.user_has_resource_capability_v1(p_resource text, p_action text, p_scope_type text DEFAULT NULL::text, p_scope_id uuid DEFAULT NULL::uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID;
  v_user_type TEXT;
  v_scope_type TEXT := lower(COALESCE(NULLIF(p_scope_type, ''), public.current_user_scope_type(), 'global'));
  v_scope_id UUID := COALESCE(p_scope_id, public.current_user_scope_id());
  v_policy JSONB;
  v_capability TEXT;
  v_allowed BOOLEAN := FALSE;
BEGIN
  SELECT auth.uid() INTO v_user_id;
  IF v_user_id IS NULL THEN
    RETURN FALSE;
  END IF;

  IF v_scope_type = 'platform' THEN
    v_scope_type := 'global';
    v_scope_id := NULL;
  ELSIF v_scope_type = 'organization' THEN
    v_scope_type := 'tenant';
  END IF;

  SELECT user_type INTO v_user_type
    FROM public.users
   WHERE id = v_user_id;

  v_policy := public.access_decision_policy_v1(v_scope_type, v_scope_id);

  IF v_policy IS NULL THEN
    RETURN FALSE;
  END IF;

  v_capability := COALESCE(
    v_policy #>> ARRAY['resource_map', p_resource, p_action],
    p_resource || '.' || p_action
  );

  IF NOT public.capability_level_in_reach_v1(v_capability, v_scope_type) THEN
    RETURN FALSE;
  END IF;

  SELECT allowed INTO v_allowed
    FROM public.access_eval_capability_v1(
      v_policy,
      v_capability,
      v_scope_type,
      v_scope_id,
      v_user_id,
      v_user_type
    );

  RETURN COALESCE(v_allowed, FALSE);
END;
$function$;

CREATE OR REPLACE FUNCTION public.user_capability_eval_v1(p_capability_key text, p_scope_type text DEFAULT NULL::text, p_scope_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID;
  v_user_type TEXT;
  v_scope_type TEXT := lower(COALESCE(NULLIF(p_scope_type, ''), public.current_user_scope_type(), 'global'));
  v_scope_id UUID := COALESCE(p_scope_id, public.current_user_scope_id());
  v_policy JSONB;
  v_row RECORD;
  v_allowed BOOLEAN := FALSE;
  v_reason TEXT := 'no_policy';
  v_roles TEXT[] := ARRAY[]::text[];
  v_caps TEXT[] := ARRAY[]::text[];
BEGIN
  SELECT auth.uid() INTO v_user_id;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'unauthenticated');
  END IF;

  IF v_scope_type = 'platform' THEN
    v_scope_type := 'global';
    v_scope_id := NULL;
  ELSIF v_scope_type = 'organization' THEN
    v_scope_type := 'tenant';
  END IF;

  SELECT user_type INTO v_user_type
    FROM public.users
   WHERE id = v_user_id;

  SELECT * INTO v_row
    FROM public.resolve_access_control_policy_v1(v_scope_type, v_scope_id, FALSE)
    LIMIT 1;

  v_policy := v_row.policy;

  IF v_policy IS NOT NULL THEN
    SELECT allowed, reason, role_keys, capability_keys
      INTO v_allowed, v_reason, v_roles, v_caps
      FROM public.access_eval_capability_v1(
        v_policy,
        p_capability_key,
        v_scope_type,
        v_scope_id,
        v_user_id,
        v_user_type
      );
  END IF;

  IF v_allowed AND NOT public.capability_level_in_reach_v1(p_capability_key, v_scope_type) THEN
    v_allowed := FALSE;
    v_reason := 'level_out_of_reach';
  END IF;

  RETURN jsonb_build_object(
    'allowed', COALESCE(v_allowed, FALSE),
    'reason', COALESCE(v_reason, 'unknown'),
    'capability_key', p_capability_key,
    'scope_type', v_scope_type,
    'scope_id', v_scope_id,
    'role_keys', COALESCE(v_roles, ARRAY[]::text[]),
    'granted_capabilities', COALESCE(v_caps, ARRAY[]::text[]),
    'policy_source', jsonb_strip_nulls(jsonb_build_object(
      'settings_id', v_row.settings_id,
      'settings_version_id', v_row.settings_version_id,
      'policy_scope_type', v_row.scope_type,
      'policy_scope_id', v_row.scope_id,
      'scope_path', v_row.scope_path
    ))
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.tabular_import_permission_v1(p_resource_key text, p_capability text, p_organization_id uuid)
 RETURNS TABLE(capability text, scope_type text, scope_id uuid)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_create_only BOOLEAN := public.shipment_import_create_only_v1(p_resource_key);
  -- A client or sender account needs the permission at its own level.
  v_own_level BOOLEAN := NOT public.request_role_is_service_v1() AND COALESCE(public.current_user_scope_type() IN ('client', 'sender'), FALSE);
BEGIN
  IF p_capability LIKE 'support.%'
     AND NOT public.request_role_is_service_v1()
     AND public.current_user_scope_type() IN ('client', 'sender') THEN
    RAISE EXCEPTION 'tabular import: support imports are for staff' USING ERRCODE = '42501';
  END IF;
  IF p_resource_key = 'organizations'
     AND NOT public.request_role_is_service_v1()
     AND public.is_platform_user() IS NOT TRUE THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 organizations cannot be imported here: only platform staff can import it'
      USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT
    CASE WHEN v_create_only AND p_capability = 'shipments.write' THEN 'shipments.create' ELSE p_capability END,
    CASE WHEN v_own_level THEN public.current_user_scope_type() ELSE 'tenant' END,
    CASE WHEN v_own_level THEN public.current_user_scope_id() ELSE p_organization_id END;
END;
$function$;

CREATE OR REPLACE FUNCTION public.remove_settings_override_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user uuid := auth.uid();
  v_args jsonb := COALESCE(p_args, '{}'::jsonb);
  v_category text := NULLIF(btrim(v_args->>'category'), '');
  v_reason text := NULLIF(btrim(v_args->>'reason'), '');
  v_scope record;
  v_registry public.settings_category_registry%ROWTYPE;
  v_current public.settings%ROWTYPE;
  v_version_id uuid;
  v_event_id uuid;
  v_event text;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'remove_settings_override_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  IF v_category IS NULL OR NULLIF(v_args->>'scope_type', '') IS NULL THEN
    RAISE EXCEPTION 'remove_settings_override_v1 requires category and scope_type' USING ERRCODE = '22023';
  END IF;
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'settings_override_reason_required' USING ERRCODE = '22023';
  END IF;
  IF lower(v_args->>'scope_type') NOT IN ('tenant', 'organization', 'client', 'sender', 'source') THEN
    RAISE EXCEPTION 'settings_override_not_removable' USING ERRCODE = '23514';
  END IF;

  -- Refuses a scope outside the caller's organization.
  SELECT * INTO v_scope
    FROM public.resolve_settings_scope_context_v1(v_args->>'scope_type', NULLIF(v_args->>'scope_id', '')::uuid) LIMIT 1;
  PERFORM public.assert_settings_level_v1('remove_settings_override_v1', v_scope.scope_type, v_scope.scope_id);

  SELECT * INTO v_registry FROM public.settings_category_registry r WHERE r.category = v_category;
  -- Access rules and the driver app rollout are kept per organization on purpose. Taking one away would change who
  -- may do what with no second person to approve it.
  IF NOT FOUND OR v_category IN ('access_control_policy', 'mobile_shell_policy') THEN
    RAISE EXCEPTION 'settings_override_not_removable' USING ERRCODE = '23514';
  END IF;

  IF NULLIF(btrim(v_registry.request_capability), '') IS NOT NULL THEN
    PERFORM public.assert_capability_v1(v_registry.request_capability, v_scope.scope_type, v_scope.scope_id);
  ELSIF v_registry.side_effecting THEN
    IF NOT public.user_can_write() THEN
      RAISE EXCEPTION 'Capability denied: settings.write' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (public.user_has_capability_v1('settings.write', v_scope.scope_type, v_scope.scope_id)
      OR public.user_has_capability_v1('system.write', v_scope.scope_type, v_scope.scope_id)
      OR public.user_can_write()) THEN
    RAISE EXCEPTION 'Capability denied: settings.write' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(
    format('settings_versions:%s:%s:%s', v_category, v_scope.scope_type, v_scope.scope_id::text)));
  SELECT * INTO v_current FROM public.settings s
   WHERE s.category = v_category AND s.scope_type = v_scope.scope_type AND s.scope_hash = v_scope.scope_id
     FOR UPDATE;
  IF NOT FOUND THEN
    -- Nothing is kept at this level. A repeated request ends here too.
    RETURN jsonb_build_object('ok', TRUE, 'outcome', 'not_set', 'category', v_category,
      'scope_type', v_scope.scope_type, 'scope_id', v_scope.scope_id);
  END IF;
  IF NULLIF(v_args->>'expected_version_id', '') IS NOT NULL
     AND v_current.settings_version_id::text <> v_args->>'expected_version_id' THEN
    RAISE EXCEPTION 'settings_override_changed' USING ERRCODE = '40001';
  END IF;

  -- One open removal of this value is enough.
  SELECT sv.id INTO v_version_id FROM public.settings_versions sv
    JOIN public.manual_review_tasks t ON t.resource_type = 'settings_version' AND t.resource_id = sv.id
     AND t.task_type = 'settings_approval' AND t.status <> 'resolved'
   WHERE sv.category = v_category AND sv.scope_type = v_scope.scope_type AND sv.scope_hash = v_scope.scope_id
     AND sv.removes_version_id = v_current.settings_version_id AND sv.approved_at IS NULL
   LIMIT 1;
  IF v_version_id IS NOT NULL THEN
    RETURN jsonb_build_object('ok', TRUE, 'outcome', 'requested', 'already_requested', TRUE, 'category', v_category,
      'scope_type', v_scope.scope_type, 'scope_id', v_scope.scope_id, 'settings_version_id', v_version_id);
  END IF;

  v_version_id := gen_random_uuid();
  INSERT INTO public.settings_versions (
    id, category, scope_type, scope_id, scope_hash, version, value, schema_version,
    change_reason, requested_by, effective_from, removes_override, removes_version_id
  )
  SELECT v_version_id, v_category, v_scope.scope_type, v_scope.scope_id, v_scope.scope_id,
    COALESCE(max(sv.version), 0) + 1, v_current.cached_value,
    (SELECT cur.schema_version FROM public.settings_versions cur WHERE cur.id = v_current.settings_version_id),
    v_reason, v_user, now(), TRUE, v_current.settings_version_id
    FROM public.settings_versions sv
   WHERE sv.category = v_category AND sv.scope_type = v_scope.scope_type AND sv.scope_hash = v_scope.scope_id;

  IF v_registry.side_effecting THEN
    v_event := 'settings_change.requested';
  ELSE
    v_event := 'settings_change.applied';
    PERFORM public.settings_override_end_v1(v_version_id);
  END IF;

  v_event_id := public.enqueue_domain_event(
    p_organization_id := v_scope.organization_id,
    p_event_type := v_event,
    p_resource_type := 'settings_version',
    p_resource_id := v_version_id,
    p_payload := jsonb_strip_nulls(jsonb_build_object(
      'organization_id', v_scope.organization_id,
      'client_id', v_scope.client_id,
      'sender_id', v_scope.sender_id,
      'settings_version_id', v_version_id,
      'category', v_category,
      'scope_type', v_scope.scope_type,
      'scope_id', v_scope.scope_id,
      'removes_override', TRUE,
      'reason', v_reason
    ))
  );
  IF v_registry.side_effecting THEN
    -- Tells the reviewer that approving takes the value away.
    UPDATE public.tasks t
       SET metadata = COALESCE(t.metadata, '{}'::jsonb) || jsonb_build_object('removes_override', TRUE)
     WHERE t.resource_type = 'settings_version' AND t.resource_id = v_version_id;
  END IF;

  PERFORM public.log_decision(
    p_organization_id := v_scope.organization_id,
    p_decision_category := 'settings',
    p_resource_type := 'settings_version',
    p_resource_id := v_version_id,
    p_decision_point := 'remove_override',
    p_decision_outcome := CASE WHEN v_registry.side_effecting THEN 'enqueued' ELSE 'removed' END,
    p_performed_by_system := 'remove_settings_override_v1',
    p_correlation_id := v_event_id,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'category', v_category,
      'scope_type', v_scope.scope_type,
      'scope_id', v_scope.scope_id,
      'removed_version_id', v_current.settings_version_id,
      'requested_by_user_id', v_user
    )),
    p_decision_reason := v_reason
  );

  RETURN jsonb_build_object('ok', TRUE,
    'outcome', CASE WHEN v_registry.side_effecting THEN 'requested' ELSE 'removed' END,
    'category', v_category, 'scope_type', v_scope.scope_type, 'scope_id', v_scope.scope_id,
    'settings_version_id', v_version_id, 'domain_event_id', v_event_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_apply_settings_value_v1(p_category text, p_scope_type text, p_scope_id uuid, p_value jsonb, p_change_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_category TEXT := NULLIF(BTRIM(p_category), '');
  v_scope RECORD;
  v_category_row RECORD;
  v_schema_version INT;
  v_settings_id UUID;
  v_settings_version_id UUID;
  v_settings_version_number INT;
  v_domain_event_id UUID;
  v_reason TEXT := COALESCE(NULLIF(BTRIM(p_change_reason), ''), 'applied via Console V2');
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_apply_settings_value_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  IF v_category IS NULL THEN
    RAISE EXCEPTION 'ui_apply_settings_value_v1 requires category'
      USING ERRCODE = '22023';
  END IF;

  IF p_value IS NULL THEN
    RAISE EXCEPTION 'ui_apply_settings_value_v1 requires value'
      USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_scope
    FROM public.resolve_settings_scope_context_v1(p_scope_type, p_scope_id)
   LIMIT 1;
  PERFORM public.assert_settings_level_v1('ui_apply_settings_value_v1', v_scope.scope_type, v_scope.scope_id);

  SELECT *
    INTO v_category_row
    FROM public.settings_category_registry scr
   WHERE scr.category = v_category
   LIMIT 1;

  IF v_category_row.category IS NULL THEN
    RAISE EXCEPTION 'ui_apply_settings_value_v1 category % is not registered', v_category
      USING ERRCODE = '23514';
  END IF;

  IF COALESCE(v_category_row.side_effecting, FALSE) IS TRUE THEN
    RAISE EXCEPTION 'ui_apply_settings_value_v1 category % requires request approval', v_category
      USING ERRCODE = '42501';
  END IF;

  IF NULLIF(BTRIM(COALESCE(v_category_row.request_capability, '')), '') IS NOT NULL THEN
    IF NOT public.user_has_capability_v1(v_category_row.request_capability, v_scope.scope_type, v_scope.scope_id) THEN
      RAISE EXCEPTION 'ui_apply_settings_value_v1 requires capability %', v_category_row.request_capability
        USING ERRCODE = '42501';
    END IF;
  ELSIF NOT (
    public.user_has_capability_v1('settings.write', v_scope.scope_type, v_scope.scope_id)
    OR public.user_has_capability_v1('system.write', v_scope.scope_type, v_scope.scope_id)
    OR public.user_can_write()
  ) THEN
    RAISE EXCEPTION 'ui_apply_settings_value_v1 requires settings.write capability'
      USING ERRCODE = '42501';
  END IF;

  SELECT sr.version
    INTO v_schema_version
    FROM public.schema_registry sr
   WHERE sr.category = v_category
     AND sr.is_active = TRUE
   ORDER BY sr.version DESC
   LIMIT 1;

  IF v_schema_version IS NULL THEN
    RAISE EXCEPTION 'schema_registry missing active entry for category=%', v_category
      USING ERRCODE = '23514';
  END IF;

  SELECT u.settings_id, u.settings_version_id, u.settings_version_number
    INTO v_settings_id, v_settings_version_id, v_settings_version_number
    FROM public.upsert_settings_value_v1(
      v_category,
      v_scope.scope_type,
      v_scope.scope_id,
      p_value,
      v_schema_version,
      v_reason
    ) u;

  v_domain_event_id := public.enqueue_domain_event(
    p_organization_id := v_scope.organization_id,
    p_event_type := 'settings_change.applied',
    p_resource_type := 'settings_version',
    p_resource_id := v_settings_version_id,
    p_payload := jsonb_strip_nulls(jsonb_build_object(
      'organization_id', v_scope.organization_id,
      'client_id', v_scope.client_id,
      'sender_id', v_scope.sender_id,
      'settings_id', v_settings_id,
      'settings_version_id', v_settings_version_id,
      'settings_version_number', v_settings_version_number,
      'category', v_category,
      'scope_type', v_scope.scope_type,
      'scope_id', v_scope.scope_id,
      'reason', v_reason,
      'applied_by_user_id', v_user_id
    )),
    p_correlation_id := NULL
  );

  PERFORM public.log_decision(
    p_organization_id := v_scope.organization_id,
    p_decision_category := 'settings',
    p_resource_type := 'settings_version',
    p_resource_id := v_settings_version_id,
    p_decision_point := 'apply',
    p_decision_outcome := 'applied',
    p_performed_by_system := 'ui_apply_settings_value_v1',
    p_correlation_id := v_domain_event_id,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'category', v_category,
      'scope_type', v_scope.scope_type,
      'scope_id', v_scope.scope_id,
      'settings_id', v_settings_id,
      'settings_version_number', v_settings_version_number,
      'workflow_event_type', 'settings_change.applied',
      'applied_by_user_id', v_user_id
    )),
    p_decision_reason := v_reason
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'applied', TRUE,
    'category', v_category,
    'scope_type', v_scope.scope_type,
    'scope_id', v_scope.scope_id,
    'settings_id', v_settings_id,
    'settings_version_id', v_settings_version_id,
    'settings_version_number', v_settings_version_number,
    'settings_resolution_id', v_settings_version_id,
    'domain_event_id', v_domain_event_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.request_settings_change_v1(p_category text, p_scope_type text, p_scope_id uuid, p_value jsonb, p_change_reason text DEFAULT NULL::text, p_effective_from timestamp with time zone DEFAULT now())
 RETURNS TABLE(settings_version_id uuid, domain_event_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID;
  v_scope_type TEXT;
  v_scope_id UUID;
  v_scope_hash UUID;
  v_next_version INT;
  v_schema_version INT;
  v_org_id UUID;
  v_client_id UUID;
  v_sender_id UUID;
  v_request_capability TEXT;
BEGIN
  SELECT auth.uid() INTO v_user_id;
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'request_settings_change_v1 requires an authenticated user';
  END IF;

  IF p_category IS NULL OR btrim(p_category) = '' THEN
    RAISE EXCEPTION 'request_settings_change_v1 requires category';
  END IF;
  IF p_value IS NULL THEN
    RAISE EXCEPTION 'request_settings_change_v1 requires value';
  END IF;

  SELECT scope_type, scope_id, organization_id, client_id, sender_id
    INTO v_scope_type, v_scope_id, v_org_id, v_client_id, v_sender_id
    FROM public.resolve_settings_scope_context_v1(p_scope_type, p_scope_id)
    LIMIT 1;
  PERFORM public.assert_settings_level_v1('request_settings_change_v1', v_scope_type, v_scope_id);

  v_scope_hash := COALESCE(v_scope_id, '00000000-0000-0000-0000-000000000000'::uuid);

  SELECT request_capability
    INTO v_request_capability
    FROM public.settings_category_registry
   WHERE category = p_category
   LIMIT 1;

  IF v_request_capability IS NOT NULL AND btrim(v_request_capability) <> '' THEN
    IF NOT public.user_has_capability_v1(v_request_capability, v_scope_type, v_scope_id) THEN
      RAISE EXCEPTION 'request_settings_change_v1 requires capability %', v_request_capability
        USING ERRCODE = '42501';
    END IF;
  ELSIF NOT public.user_can_write() THEN
    RAISE EXCEPTION 'request_settings_change_v1 requires tenant/platform write scope';
  END IF;

  IF p_category = 'label_provider' THEN
    p_value := public.label_provider_request_value_v1(p_value, v_scope_type, v_scope_id);
  END IF;

  IF jsonb_path_exists(p_value, '$.** ? (@ == "REDACTED")') THEN
    RAISE EXCEPTION 'Settings preview markers cannot be saved; submit explicit values' USING ERRCODE = '23514';
  END IF;

  SELECT sr.version INTO v_schema_version
    FROM public.schema_registry sr
   WHERE sr.category = p_category
     AND sr.is_active = TRUE
   ORDER BY sr.version DESC
   LIMIT 1;

  IF v_schema_version IS NULL THEN
    RAISE EXCEPTION 'schema_registry missing active entry for category=%', p_category;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(format('settings_versions:%s:%s:%s', p_category, v_scope_type, v_scope_hash::text)));

  SELECT COALESCE(MAX(version), 0) + 1
    INTO v_next_version
    FROM public.settings_versions sv
   WHERE sv.category = p_category
     AND sv.scope_type = v_scope_type
     AND sv.scope_hash = v_scope_hash;

  settings_version_id := gen_random_uuid();

  INSERT INTO public.settings_versions (
    id,
    category,
    scope_type,
    scope_id,
    scope_hash,
    version,
    value,
    schema_version,
    change_reason,
    requested_by,
    approved_by,
    approved_at,
    effective_from,
    effective_until
  ) VALUES (
    settings_version_id,
    p_category,
    v_scope_type,
    v_scope_id,
    v_scope_hash,
    v_next_version,
    p_value,
    v_schema_version,
    COALESCE(p_change_reason, 'requested via request_settings_change_v1'),
    v_user_id,
    NULL,
    NULL,
    COALESCE(p_effective_from, now()),
    NULL
  );

  domain_event_id := public.enqueue_domain_event(
    p_organization_id := v_org_id,
    p_event_type := 'settings_change.requested',
    p_resource_type := 'settings_version',
    p_resource_id := settings_version_id,
    p_payload := jsonb_strip_nulls(jsonb_build_object(
      'organization_id', v_org_id,
      'client_id', v_client_id,
      'sender_id', v_sender_id,
      'settings_version_id', settings_version_id,
      'category', p_category,
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'reason', p_change_reason
    )),
    p_correlation_id := NULL
  );

  PERFORM public.log_decision(
      p_organization_id := v_org_id,
      p_decision_category := 'settings',
      p_resource_type := 'settings_version',
      p_resource_id := settings_version_id,
      p_decision_point := 'request',
      p_decision_outcome := 'enqueued',
      p_performed_by_system := 'request_settings_change_v1',
      p_correlation_id := domain_event_id,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'category', p_category,
        'scope_type', v_scope_type,
        'scope_id', v_scope_id,
        'workflow_event_type', 'settings_change.requested'
      )),
      p_decision_reason := p_change_reason
  );

  RETURN NEXT;
END;
$function$;


-- Organization-level writes must be granted at the organization or global level.
CREATE OR REPLACE FUNCTION public.user_can_write()
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT CASE
    WHEN public.current_user_scope_type() = 'platform'
      THEN public.user_has_capability_v1('system.write', 'global', NULL)
    ELSE public.user_has_capability_v1('system.write', 'tenant', public.current_user_org_id())
  END;
$function$;

CREATE OR REPLACE FUNCTION public.user_capability_eval_for_user_v1(p_target_user_id uuid, p_capability_key text, p_scope_type text DEFAULT NULL::text, p_scope_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_actor_id UUID;
  v_target RECORD;
  v_scope_type TEXT;
  v_scope_id UUID;
  v_policy JSONB;
  v_row RECORD;
  v_allowed BOOLEAN := FALSE;
  v_reason TEXT := 'no_policy';
  v_roles TEXT[] := ARRAY[]::TEXT[];
  v_caps TEXT[] := ARRAY[]::TEXT[];
BEGIN
  SELECT auth.uid() INTO v_actor_id;
  IF v_actor_id IS NULL THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'reason', 'unauthenticated',
      'capability_key', p_capability_key,
      'role_keys', ARRAY[]::TEXT[],
      'granted_capabilities', ARRAY[]::TEXT[]
    );
  END IF;

  IF p_target_user_id IS NULL THEN
    RAISE EXCEPTION 'user_capability_eval_for_user_v1 requires target_user_id'
      USING ERRCODE = '22023';
  END IF;

  IF p_capability_key IS NULL OR btrim(p_capability_key) = '' THEN
    RAISE EXCEPTION 'user_capability_eval_for_user_v1 requires capability_key'
      USING ERRCODE = '22023';
  END IF;

  SELECT u.id,
         u.organization_id,
         u.user_type,
         u.access_scope_type,
         u.access_scope_id
    INTO v_target
    FROM public.users u
   WHERE u.id = p_target_user_id
     AND (public.is_platform_user() OR public.request_role_is_service_v1()
       OR u.organization_id = public.current_user_org_id());

  IF v_target.id IS NULL THEN
    RAISE EXCEPTION 'target user not found'
      USING ERRCODE = 'P0002';
  END IF;

  v_scope_type := lower(COALESCE(NULLIF(p_scope_type, ''), NULLIF(v_target.access_scope_type, ''), 'global'));
  IF v_scope_type = 'platform' THEN
    v_scope_type := 'global';
  ELSIF v_scope_type = 'organization' THEN
    v_scope_type := 'tenant';
  END IF;

  v_scope_id := p_scope_id;
  IF v_scope_type = 'global' THEN
    v_scope_id := NULL;
  ELSIF v_scope_id IS NULL AND v_scope_type = 'tenant' THEN
    v_scope_id := v_target.organization_id;
  ELSIF v_scope_id IS NULL AND v_scope_type = COALESCE(NULLIF(v_target.access_scope_type, ''), v_scope_type) THEN
    v_scope_id := v_target.access_scope_id;
  END IF;

  IF v_scope_type = 'tenant'
     AND v_scope_id IS NOT NULL
     AND v_target.organization_id IS DISTINCT FROM v_scope_id THEN
    RAISE EXCEPTION 'target user outside requested tenant scope'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('users.read', v_scope_type, v_scope_id);
  PERFORM public.assert_capability_v1('access_policy.read', v_scope_type, v_scope_id);

  SELECT * INTO v_row
    FROM public.resolve_access_control_policy_v1(v_scope_type, v_scope_id, FALSE)
    LIMIT 1;

  v_policy := v_row.policy;

  IF v_policy IS NOT NULL THEN
    SELECT allowed, reason, role_keys, capability_keys
      INTO v_allowed, v_reason, v_roles, v_caps
      FROM public.access_eval_capability_v1(
        v_policy,
        p_capability_key,
        v_scope_type,
        v_scope_id,
        p_target_user_id,
        v_target.user_type
      );
  END IF;

  IF v_allowed
     AND v_scope_type = 'tenant'
     AND NOT (p_capability_key LIKE '%.read' OR p_capability_key LIKE '%.download')
     AND COALESCE(v_target.access_scope_type NOT IN ('platform', 'tenant'), TRUE) THEN
    v_allowed := FALSE;
    v_reason := 'level_out_of_reach';
  END IF;

  RETURN jsonb_build_object(
    'allowed', COALESCE(v_allowed, FALSE),
    'reason', COALESCE(v_reason, 'unknown'),
    'capability_key', p_capability_key,
    'scope_type', v_scope_type,
    'scope_id', v_scope_id,
    'target_user_id', p_target_user_id,
    'role_keys', COALESCE(v_roles, ARRAY[]::TEXT[]),
    'granted_capabilities', COALESCE(v_caps, ARRAY[]::TEXT[]),
    'policy_source', jsonb_strip_nulls(jsonb_build_object(
      'settings_id', v_row.settings_id,
      'settings_version_id', v_row.settings_version_id,
      'policy_scope_type', v_row.scope_type,
      'policy_scope_id', v_row.scope_id,
      'scope_path', v_row.scope_path
    ))
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.user_granted_capabilities_v1(p_capability_keys text[], p_scope_type text, p_scope_id uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_user_type TEXT;
  v_scope_type TEXT := lower(COALESCE(NULLIF(p_scope_type, ''), public.current_user_scope_type(), 'global'));
  v_scope_id UUID := COALESCE(p_scope_id, public.current_user_scope_id());
  v_policy JSONB;
BEGIN
  IF v_user_id IS NULL THEN
    RETURN ARRAY[]::text[];
  END IF;

  IF v_scope_type = 'platform' THEN
    v_scope_type := 'global';
    v_scope_id := NULL;
  ELSIF v_scope_type = 'organization' THEN
    v_scope_type := 'tenant';
  END IF;

  SELECT user_type INTO v_user_type
    FROM public.users
   WHERE id = v_user_id;

  v_policy := public.access_decision_policy_v1(v_scope_type, v_scope_id);
  IF v_policy IS NULL THEN
    RETURN ARRAY[]::text[];
  END IF;

  RETURN ARRAY(
    SELECT requested.key
      FROM unnest(p_capability_keys) AS requested(key)
     CROSS JOIN LATERAL public.access_eval_capability_v1(
       v_policy, requested.key, v_scope_type, v_scope_id, v_user_id, v_user_type
     ) AS decision
     WHERE decision.allowed
       AND public.capability_level_in_reach_v1(requested.key, v_scope_type)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.user_has_permission_v1(
  p_permission_key TEXT,
  p_organization_id UUID DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_perm TEXT := lower(NULLIF(btrim(COALESCE(p_permission_key, '')), ''));
  v_org UUID := COALESCE(p_organization_id, public.current_user_org_id());
  v_user UUID := auth.uid();

  v_claims JSONB := NULL;
  v_role TEXT := NULL;

  v_exists BOOLEAN := FALSE;
BEGIN
  BEGIN
    v_claims := current_setting('request.jwt.claims', true)::jsonb;
  EXCEPTION
    WHEN others THEN
      v_claims := NULL;
  END;
  v_role := NULLIF(btrim(COALESCE(v_claims->>'role', '')), '');

  -- service_role bypass (required for workflows/RPCs).
  IF v_role IS NOT DISTINCT FROM 'service_role' THEN
    RETURN TRUE;
  END IF;

  -- Platform users are trusted for cross-org support tooling.
  IF COALESCE(public.is_platform_user(), FALSE) IS TRUE THEN
    RETURN TRUE;
  END IF;

  IF NOT public.capability_level_in_reach_v1(v_perm, 'tenant') THEN
    RETURN FALSE;
  END IF;

  IF v_perm IS NULL OR v_user IS NULL OR v_org IS NULL THEN
    RETURN FALSE;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.rbac_user_role_assignments ura
    JOIN public.rbac_roles r ON r.id = ura.role_id
    JOIN public.rbac_role_permissions rp ON rp.role_id = r.id
    JOIN public.lookup_values lv ON lv.id = rp.permission_id
    JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
    WHERE ura.organization_id = v_org
      AND ura.user_id = v_user
      AND ura.revoked_at IS NULL
      AND r.is_active = TRUE
      AND rp.organization_id = v_org
      AND ld.category = 'rbac_permission'
      AND lv.value = v_perm
  )
  INTO v_exists;

  RETURN v_exists;
END;
$function$;

CREATE OR REPLACE FUNCTION public.request_label_reprint(p_label_id uuid, p_reprint_reason text, p_actor_id uuid DEFAULT NULL::uuid, p_requested_source text DEFAULT 'reprint'::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_label RECORD;
    v_template_snapshot JSONB;
    v_template_version INTEGER;
    v_template_id UUID;
    v_retry JSONB;
    v_max_attempts INTEGER;
    v_job_id UUID;
    v_context JSONB;
    v_workflow_run_id UUID;
    v_workflow_run_step_id UUID;
    v_created_wrapper BOOLEAN := FALSE;
    v_reprint_reason TEXT := NULLIF(btrim(COALESCE(p_reprint_reason, '')), '');
    v_source_label_version_id UUID := NULL;
    v_source_label_version_number INTEGER := NULL;
    v_claims JSONB := NULLIF(COALESCE(current_setting('request.jwt.claims', true), ''), '')::jsonb;
    v_claim_role TEXT := COALESCE(
      lower(NULLIF(btrim(COALESCE(auth.jwt() ->> 'role', '')), '')),
      lower(NULLIF(btrim(COALESCE(current_setting('request.jwt.claim.role', true), '')), '')),
      lower(NULLIF(btrim(COALESCE(v_claims ->> 'role', '')), ''))
    );
    v_sql_role TEXT := NULLIF(lower(NULLIF(btrim(COALESCE(current_setting('role', true), '')), '')), 'none');
    v_has_jwt_context BOOLEAN := v_claim_role IS NOT NULL
      OR COALESCE(v_claims, '{}'::jsonb) <> '{}'::jsonb
      OR NULLIF(btrim(COALESCE(current_setting('request.jwt.claim.sub', true), '')), '') IS NOT NULL;
    v_is_privileged BOOLEAN := CASE
      WHEN v_has_jwt_context THEN COALESCE(v_claim_role IN ('service_role'), FALSE)
      ELSE COALESCE(COALESCE(v_sql_role, lower(session_user)) IN ('service_role'), FALSE)
        OR (session_user IN ('postgres', 'supabase_admin')
          AND (v_sql_role IS NULL OR v_sql_role = lower(session_user)))
    END;
BEGIN
    SELECT
        l.*,
        s.organization_id,
        s.client_id,
        s.sender_id,
        sb.id AS matched_box_id
    INTO v_label
    FROM public.labels l
    JOIN public.shipments s ON s.id = l.shipment_id
    LEFT JOIN public.shipment_boxes sb ON sb.barcode = l.barcode
    WHERE l.id = p_label_id;

    IF NOT FOUND THEN
        RETURN public.request_label_artifact_reprint_v1(
            p_label_id, p_reprint_reason, p_actor_id, p_requested_source, v_is_privileged
        );
    END IF;

    IF NOT v_is_privileged THEN
        IF current_user_org_id() IS NULL OR current_user_org_id() <> v_label.organization_id THEN
            RAISE EXCEPTION 'Access denied for label %', p_label_id;
        END IF;
        IF NOT public.user_has_capability_v1(
             'labels.reprint',
             CASE WHEN public.current_user_scope_type() IN ('client', 'sender')
               THEN public.current_user_scope_type() ELSE 'tenant' END,
             CASE WHEN public.current_user_scope_type() IN ('client', 'sender')
               THEN public.current_user_scope_id() ELSE v_label.organization_id END
           )
           OR (CASE public.current_user_scope_type()
             WHEN 'client' THEN v_label.client_id IS DISTINCT FROM public.current_user_client_id()
             WHEN 'sender' THEN v_label.sender_id IS DISTINCT FROM public.current_user_sender_id()
             ELSE FALSE
           END) THEN
            RAISE EXCEPTION 'Access denied for label %', p_label_id USING ERRCODE = '42501';
        END IF;
        p_actor_id := auth.uid();
    END IF;

    SELECT label_version_id, version_number
    INTO v_source_label_version_id, v_source_label_version_number
    FROM public.ensure_label_active_version_v1(v_label.id, v_label.shipment_id);

    v_template_snapshot := COALESCE(v_label.metadata -> 'template', '{}'::jsonb);

    IF jsonb_typeof(v_template_snapshot) IS DISTINCT FROM 'object'
        OR v_template_snapshot = '{}'::jsonb THEN
        SELECT
            rt.template_snapshot,
            rt.template_version,
            rt.template_id,
            rt.max_attempts,
            rt.retry_backoff
        INTO v_template_snapshot,
             v_template_version,
             v_template_id,
             v_max_attempts,
             v_retry
        FROM public.resolve_label_template(
            v_label.organization_id,
            v_label.client_id,
            v_label.sender_id,
            v_label.label_type
        ) AS rt
        LIMIT 1;
    ELSE
        v_template_version := COALESCE((v_template_snapshot ->> 'template_version')::INTEGER, 1);
        v_template_id := COALESCE(v_label.layout_template_id, (v_template_snapshot ->> 'template_id')::UUID);
        v_retry := COALESCE(v_template_snapshot -> 'label_config' -> 'retry_backoff_seconds', '[]'::jsonb);
        v_max_attempts := COALESCE((v_template_snapshot -> 'label_config' ->> 'max_attempts')::INTEGER, 5);
    END IF;

    IF v_template_id IS NULL THEN
        RAISE EXCEPTION 'Template reference missing for label %', p_label_id;
    END IF;

    v_context := jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_label.organization_id,
        'client_id', v_label.client_id,
        'sender_id', v_label.sender_id,
        'shipment_id', v_label.shipment_id,
        'shipment_box_id', v_label.matched_box_id,
        'label_id', p_label_id,
        'label_type', v_label.label_type,
        'job_purpose', 'reprint',
        'requested_source', p_requested_source,
        'source_label_version_id', v_source_label_version_id
    ));

    SELECT workflow_run_id, workflow_run_step_id, created_wrapper
    INTO v_workflow_run_id, v_workflow_run_step_id, v_created_wrapper
    FROM public.ensure_label_job_workflow_context(v_context)
    LIMIT 1;

    INSERT INTO public.label_jobs (
        organization_id,
        client_id,
        shipment_id,
        shipment_box_id,
        label_id,
        label_type,
        template_id,
        template_version,
        template_snapshot,
        status,
        attempts,
        max_attempts,
        scheduled_at,
        job_purpose,
        idempotency_key,
        requested_by,
        requested_source,
        reprint_reason,
        source_label_version_id,
        renderer_hint,
        retry_state,
        workflow_run_step_id
    )
    VALUES (
        v_label.organization_id,
        v_label.client_id,
        v_label.shipment_id,
        v_label.matched_box_id,
        p_label_id,
        v_label.label_type,
        v_template_id,
        v_template_version,
        v_template_snapshot,
        'pending',
        0,
        COALESCE(v_max_attempts, 5),
        now(),
        'reprint',
        gen_random_uuid()::text,
        p_actor_id,
        p_requested_source,
        v_reprint_reason,
        v_source_label_version_id,
        v_template_snapshot -> 'label_config' ->> 'provider_hint',
        COALESCE(v_retry, '[]'::jsonb),
        v_workflow_run_step_id
    )
    RETURNING id INTO v_job_id;

    IF v_created_wrapper AND v_job_id IS NOT NULL THEN
      UPDATE public.workflow_run_steps
      SET operation_result = jsonb_strip_nulls(jsonb_build_object(
            'label_job_id', v_job_id,
            'label_type', v_label.label_type,
            'job_purpose', 'reprint',
            'source_label_version_id', v_source_label_version_id
          )),
          updated_at = now()
      WHERE id = v_workflow_run_step_id;

      UPDATE public.workflow_runs
      SET context = jsonb_strip_nulls(COALESCE(context, '{}'::jsonb) || jsonb_build_object(
            'label_job_id', v_job_id,
            'label_job_status', 'pending'
          )),
          updated_at = now()
      WHERE id = v_workflow_run_id;
    END IF;

    PERFORM public.log_decision(
        p_organization_id := v_label.organization_id,
        p_decision_category := 'label_job',
        p_resource_type := 'label_job',
        p_resource_id := v_job_id,
        p_decision_point := 'request_label_reprint',
        p_decision_outcome := 'enqueued',
        p_performed_by_system := 'workflow_engine',
        p_correlation_id := NULL,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
            'label_id', p_label_id,
            'label_type', v_label.label_type,
            'template_id', v_template_id,
            'template_version', v_template_version,
            'requested_source', p_requested_source,
            'source_label_version_id', v_source_label_version_id,
            'source_label_version_number', v_source_label_version_number
        )),
        p_decision_reason := v_reprint_reason
    );

    RETURN v_job_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.request_label_artifact_reprint_v1(p_label_id uuid, p_reprint_reason text, p_actor_id uuid, p_requested_source text, p_is_privileged boolean)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_label public.label_artifacts%ROWTYPE;
    v_template_snapshot JSONB;
    v_template_version INTEGER;
    v_template_id UUID;
    v_retry JSONB;
    v_max_attempts INTEGER;
    v_job_id UUID;
    v_context JSONB;
    v_workflow_run_id UUID;
    v_workflow_run_step_id UUID;
    v_created_wrapper BOOLEAN := FALSE;
    v_reprint_reason TEXT := NULLIF(btrim(COALESCE(p_reprint_reason, '')), '');
    v_source_job public.label_jobs%ROWTYPE;
BEGIN
    SELECT * INTO v_label
    FROM public.label_artifacts
    WHERE id = p_label_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Label % not found', p_label_id;
    END IF;

    IF p_is_privileged IS NOT TRUE THEN
        IF public.current_user_org_id() IS DISTINCT FROM v_label.organization_id THEN
            RAISE EXCEPTION 'Access denied for label %', p_label_id;
        END IF;
        -- These labels name no sender.
        IF NOT public.user_has_capability_v1(
             'labels.reprint',
             CASE WHEN public.current_user_scope_type() IN ('client', 'sender')
               THEN public.current_user_scope_type() ELSE 'tenant' END,
             CASE WHEN public.current_user_scope_type() IN ('client', 'sender')
               THEN public.current_user_scope_id() ELSE v_label.organization_id END
           )
           OR (CASE public.current_user_scope_type()
             WHEN 'client' THEN v_label.client_id IS DISTINCT FROM public.current_user_client_id()
             WHEN 'sender' THEN TRUE
             ELSE FALSE
           END) THEN
            RAISE EXCEPTION 'Access denied for label %', p_label_id USING ERRCODE = '42501';
        END IF;
        p_actor_id := auth.uid();
    END IF;

    IF v_label.source_label_job_id IS NOT NULL THEN
        SELECT *
        INTO v_source_job
        FROM public.label_jobs
        WHERE id = v_label.source_label_job_id
        LIMIT 1;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Source label job % not found for label_artifact %', v_label.source_label_job_id, p_label_id;
        END IF;

        v_template_snapshot := COALESCE(v_source_job.template_snapshot, '{}'::jsonb);
        v_template_version := v_source_job.template_version;
        v_template_id := v_source_job.template_id;
        v_retry := COALESCE(v_source_job.retry_state, '[]'::jsonb);
        v_max_attempts := v_source_job.max_attempts;
    ELSE
        v_template_snapshot := COALESCE(v_label.metadata -> 'template', '{}'::jsonb);

        IF jsonb_typeof(v_template_snapshot) IS DISTINCT FROM 'object'
            OR v_template_snapshot = '{}'::jsonb THEN
            SELECT
                rt.template_snapshot,
                rt.template_version,
                rt.template_id,
                rt.max_attempts,
                rt.retry_backoff
            INTO v_template_snapshot,
                 v_template_version,
                 v_template_id,
                 v_max_attempts,
                 v_retry
            FROM public.resolve_label_template(
                v_label.organization_id,
                v_label.client_id,
                NULL::uuid,
                v_label.label_type
            ) AS rt
            LIMIT 1;
        ELSE
            v_template_version := COALESCE((v_template_snapshot ->> 'template_version')::INTEGER, 1);
            v_template_id := COALESCE(v_label.layout_template_id, (v_template_snapshot ->> 'template_id')::UUID);
            v_retry := COALESCE(v_template_snapshot -> 'label_config' -> 'retry_backoff_seconds', '[]'::jsonb);
            v_max_attempts := COALESCE((v_template_snapshot -> 'label_config' ->> 'max_attempts')::INTEGER, 5);
        END IF;
    END IF;

    IF v_template_id IS NULL THEN
        RAISE EXCEPTION 'Template reference missing for label %', p_label_id;
    END IF;

    v_context := jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_label.organization_id,
        'client_id', v_label.client_id,
        'label_artifact_id', p_label_id,
        'target_type', v_label.target_type,
        'target_id', v_label.target_id,
        'target_box_id', v_label.target_box_id,
        'label_type', v_label.label_type,
        'job_purpose', 'reprint',
        'requested_source', p_requested_source,
        'source_label_job_id', v_label.source_label_job_id
    ));

    SELECT workflow_run_id, workflow_run_step_id, created_wrapper
    INTO v_workflow_run_id, v_workflow_run_step_id, v_created_wrapper
    FROM public.ensure_label_job_workflow_context(v_context)
    LIMIT 1;

    INSERT INTO public.label_jobs (
        organization_id,
        client_id,
        target_type,
        target_id,
        target_box_id,
        target_metadata,
        label_type,
        template_id,
        template_version,
        template_snapshot,
        status,
        attempts,
        max_attempts,
        scheduled_at,
        job_purpose,
        idempotency_key,
        requested_by,
        requested_source,
        reprint_reason,
        renderer_hint,
        retry_state,
        workflow_run_step_id
    )
    VALUES (
        v_label.organization_id,
        COALESCE(v_label.client_id, v_source_job.client_id),
        v_label.target_type,
        v_label.target_id,
        v_label.target_box_id,
        jsonb_strip_nulls(COALESCE(v_label.metadata, '{}'::jsonb) || jsonb_build_object(
            'source_label_artifact_id', p_label_id,
            'source_label_job_id', v_label.source_label_job_id,
            'reprint_reason', v_reprint_reason
        )),
        v_label.label_type,
        v_template_id,
        COALESCE(v_template_version, 1),
        v_template_snapshot,
        'pending',
        0,
        COALESCE(v_max_attempts, 5),
        now(),
        'reprint',
        gen_random_uuid()::text,
        p_actor_id,
        p_requested_source,
        v_reprint_reason,
        v_template_snapshot -> 'label_config' ->> 'provider_hint',
        COALESCE(v_retry, '[]'::jsonb),
        v_workflow_run_step_id
    )
    RETURNING id INTO v_job_id;

    IF v_created_wrapper AND v_job_id IS NOT NULL THEN
      UPDATE public.workflow_run_steps
      SET operation_result = jsonb_strip_nulls(jsonb_build_object(
            'label_job_id', v_job_id,
            'label_type', v_label.label_type,
            'job_purpose', 'reprint',
            'source_label_artifact_id', p_label_id
          )),
          updated_at = now()
      WHERE id = v_workflow_run_step_id;

      UPDATE public.workflow_runs
      SET context = jsonb_strip_nulls(COALESCE(context, '{}'::jsonb) || jsonb_build_object(
            'label_job_id', v_job_id,
            'label_job_status', 'pending',
            'source_label_artifact_id', p_label_id
          )),
          updated_at = now()
      WHERE id = v_workflow_run_id;
    END IF;

    PERFORM public.log_decision(
        p_organization_id := v_label.organization_id,
        p_decision_category := 'label_job',
        p_resource_type := 'label_job',
        p_resource_id := v_job_id,
        p_decision_point := 'request_label_reprint',
        p_decision_outcome := 'enqueued',
        p_performed_by_system := 'workflow_engine',
        p_correlation_id := NULL,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
            'label_artifact_id', p_label_id,
            'label_type', v_label.label_type,
            'template_id', v_template_id,
            'template_version', v_template_version,
            'requested_source', p_requested_source,
            'source_label_job_id', v_label.source_label_job_id,
            'target_type', v_label.target_type,
            'target_id', v_label.target_id,
            'target_box_id', v_label.target_box_id
        )),
        p_decision_reason := v_reprint_reason
    );

    RETURN v_job_id;
END;
$function$;

COMMIT;
