-- A tenant account changes and reads only its own organization's records. Several commands looked a record up by its
-- id alone, stored another organization's id, or printed the other organization's id in the error. Another
-- organization's record now gets the same answer as a record that does not exist.
--
-- Lookup values have no owner when every organization uses them. Only platform accounts change those. An organization
-- reads the shared values and its own. A service level value is one row shared by every organization that offers that
-- level (see ensure_service_level_lookup_value_v1), so those organizations keep reading it.
--
-- Platform accounts keep the access they have. No column, signature or grant of an existing function changes, so the
-- prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- Alert rules: the lookup is limited to the caller's organization.
CREATE OR REPLACE FUNCTION public.delete_alert_rule_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_resource_id UUID := NULLIF(p_args->>'alert_rule_id', '')::uuid;
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_decision_id UUID := gen_random_uuid();
  v_rule public.alert_rules%ROWTYPE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'delete_alert_rule_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('alerts.write');

  IF v_resource_id IS NULL THEN
    RAISE EXCEPTION 'delete_alert_rule_v1 requires alert_rule_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_rule
    FROM public.alert_rules
   WHERE id = v_resource_id
     AND (public.is_platform_user() OR organization_id = public.current_user_org_id())
   FOR UPDATE;

  IF v_rule.id IS NULL THEN
    RAISE EXCEPTION 'delete_alert_rule_v1 alert rule % not found', v_resource_id
      USING ERRCODE = '23503';
  END IF;

  -- Idempotent soft-delete
  IF v_rule.deleted_at IS NULL THEN
    UPDATE public.alert_rules
       SET deleted_at = now(),
           deleted_by = v_user_id,
           enabled = FALSE,
           updated_by = v_user_id,
           updated_at = now()
     WHERE id = v_resource_id;

    INSERT INTO public.decision_log (
      id, organization_id, decision_category, resource_type, resource_id,
      decision_point, decision_outcome, performed_by_system, correlation_id
    ) VALUES (
      v_decision_id, v_rule.organization_id, 'alerts.delete', 'alert_rule', v_resource_id,
      'delete_alert_rule_v1', 'deleted', 'delete_alert_rule_v1', v_correlation_id::uuid
    );

    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      v_rule.organization_id, 'alert_rule.deleted', 'alert_rule', v_resource_id,
      '{}'::jsonb, v_correlation_id::uuid, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'alert_rule_id', v_resource_id,
    'deleted_at', COALESCE(v_rule.deleted_at, now()),
    'idempotent', v_rule.deleted_at IS NOT NULL,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.delete_alert_rule_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_alert_rule_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.pause_alert_rule_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_resource_id UUID := NULLIF(p_args->>'alert_rule_id', '')::uuid;
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_decision_id UUID := gen_random_uuid();
  v_rule public.alert_rules%ROWTYPE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'pause_alert_rule_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('alerts.write');

  IF v_resource_id IS NULL THEN
    RAISE EXCEPTION 'pause_alert_rule_v1 requires alert_rule_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_rule
    FROM public.alert_rules
   WHERE id = v_resource_id
     AND (public.is_platform_user() OR organization_id = public.current_user_org_id())
     AND deleted_at IS NULL
   FOR UPDATE;

  IF v_rule.id IS NULL THEN
    RAISE EXCEPTION 'pause_alert_rule_v1 alert rule % not found', v_resource_id
      USING ERRCODE = '23503';
  END IF;

  -- Idempotent: only mutate when changing
  IF v_rule.enabled THEN
    UPDATE public.alert_rules
       SET enabled = FALSE,
           updated_by = v_user_id,
           updated_at = now()
     WHERE id = v_resource_id;

    INSERT INTO public.decision_log (
      id, organization_id, decision_category, resource_type, resource_id,
      decision_point, decision_outcome, performed_by_system, correlation_id
    ) VALUES (
      v_decision_id, v_rule.organization_id, 'alerts.pause', 'alert_rule', v_resource_id,
      'pause_alert_rule_v1', 'paused', 'pause_alert_rule_v1', v_correlation_id::uuid
    );

    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      v_rule.organization_id, 'alert_rule.paused', 'alert_rule', v_resource_id,
      '{}'::jsonb, v_correlation_id::uuid, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'alert_rule_id', v_resource_id,
    'enabled', false,
    'idempotent', NOT v_rule.enabled,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.pause_alert_rule_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pause_alert_rule_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.resume_alert_rule_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_resource_id UUID := NULLIF(p_args->>'alert_rule_id', '')::uuid;
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_decision_id UUID := gen_random_uuid();
  v_rule public.alert_rules%ROWTYPE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resume_alert_rule_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('alerts.write');

  IF v_resource_id IS NULL THEN
    RAISE EXCEPTION 'resume_alert_rule_v1 requires alert_rule_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_rule
    FROM public.alert_rules
   WHERE id = v_resource_id
     AND (public.is_platform_user() OR organization_id = public.current_user_org_id())
     AND deleted_at IS NULL
   FOR UPDATE;

  IF v_rule.id IS NULL THEN
    RAISE EXCEPTION 'resume_alert_rule_v1 alert rule % not found', v_resource_id
      USING ERRCODE = '23503';
  END IF;

  IF NOT v_rule.enabled THEN
    UPDATE public.alert_rules
       SET enabled = TRUE,
           updated_by = v_user_id,
           updated_at = now()
     WHERE id = v_resource_id;

    INSERT INTO public.decision_log (
      id, organization_id, decision_category, resource_type, resource_id,
      decision_point, decision_outcome, performed_by_system, correlation_id
    ) VALUES (
      v_decision_id, v_rule.organization_id, 'alerts.resume', 'alert_rule', v_resource_id,
      'resume_alert_rule_v1', 'resumed', 'resume_alert_rule_v1', v_correlation_id::uuid
    );

    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      v_rule.organization_id, 'alert_rule.resumed', 'alert_rule', v_resource_id,
      '{}'::jsonb, v_correlation_id::uuid, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'alert_rule_id', v_resource_id,
    'enabled', true,
    'idempotent', v_rule.enabled,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.resume_alert_rule_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resume_alert_rule_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.test_alert_rule_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_logic JSONB := COALESCE(p_args->'trigger_conditions', NULL);
  v_payload JSONB := COALESCE(p_args->'sample_payload', '{}'::jsonb);
  v_eval JSONB;
  v_rule_id UUID := NULLIF(p_args->>'alert_rule_id', '')::uuid;
  v_rule public.alert_rules%ROWTYPE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'test_alert_rule_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('alerts.read');

  -- If alert_rule_id provided, hydrate trigger_conditions from canonical row
  IF v_rule_id IS NOT NULL THEN
    SELECT * INTO v_rule
      FROM public.alert_rules
     WHERE id = v_rule_id
       AND (public.is_platform_user() OR organization_id = public.current_user_org_id())
       AND deleted_at IS NULL;

    IF v_rule.id IS NULL THEN
      RAISE EXCEPTION 'test_alert_rule_v1 alert_rule_id % not found', v_rule_id
        USING ERRCODE = '23503';
    END IF;

    v_logic := v_rule.trigger_conditions;
  END IF;

  IF v_logic IS NULL OR jsonb_typeof(v_logic) <> 'object' THEN
    RAISE EXCEPTION 'test_alert_rule_v1 requires trigger_conditions object or alert_rule_id'
      USING ERRCODE = '22023';
  END IF;

  v_eval := public.evaluate_alert_jsonlogic_v1(v_logic, v_payload);

  RETURN jsonb_build_object(
    'ok', true,
    'pass', COALESCE((v_eval->>'pass')::boolean, FALSE),
    'why', v_eval->>'why',
    'evaluation', v_eval,
    'correlation_id', v_correlation_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.test_alert_rule_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.test_alert_rule_v1(jsonb) TO anon, authenticated, service_role;

-- Coverage windows: the window being changed must belong to a branch of the caller's organization.
CREATE OR REPLACE FUNCTION public.branch_coverage_window_upsert_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_correlation_id UUID := gen_random_uuid();
  v_decision_log_id UUID;
  v_window_id UUID;
  v_branch_id UUID;
  v_zone_id UUID;
  v_effective_from TIMESTAMPTZ := NULLIF(p_args->>'effective_from', '')::timestamptz;
  v_effective_to TIMESTAMPTZ := NULLIF(p_args->>'effective_to', '')::timestamptz;
  v_priority INT := NULLIF(p_args->>'priority', '')::int;
  v_reason TEXT := NULLIF(btrim(COALESCE(p_args->>'reason', '')), '');
  v_metadata JSONB := COALESCE(p_args->'metadata', NULL);
  v_existing public.branch_coverage_windows%ROWTYPE;
  v_branch public.branches%ROWTYPE;
  v_action TEXT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'branch_coverage_window_upsert_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  v_window_id := NULLIF(p_args->>'coverage_window_id', '')::uuid;
  v_branch_id := NULLIF(p_args->>'branch_id', '')::uuid;
  v_zone_id := NULLIF(p_args->>'zone_id', '')::uuid;

  IF v_window_id IS NOT NULL THEN
    -- UPDATE path
    SELECT w.* INTO v_existing
      FROM public.branch_coverage_windows w
      JOIN public.branches b ON b.id = w.branch_id
     WHERE w.id = v_window_id
       AND (public.is_platform_user() OR b.organization_id = public.current_user_org_id())
       FOR UPDATE OF w;
    IF v_existing.id IS NULL THEN
      RAISE EXCEPTION 'branch_coverage_window_upsert_v1 coverage_window % not found', v_window_id USING ERRCODE = '23503';
    END IF;
    v_branch_id := COALESCE(v_branch_id, v_existing.branch_id);
    v_zone_id := COALESCE(v_zone_id, v_existing.zone_id);
  ELSE
    -- CREATE path requires branch_id + zone_id
    IF v_branch_id IS NULL OR v_zone_id IS NULL THEN
      RAISE EXCEPTION 'branch_coverage_window_upsert_v1 requires branch_id and zone_id for create' USING ERRCODE = '23502';
    END IF;
  END IF;

  SELECT * INTO v_branch FROM public.branches WHERE id = v_branch_id;
  IF v_branch.id IS NULL THEN
    RAISE EXCEPTION 'branch_coverage_window_upsert_v1 branch % not found', v_branch_id USING ERRCODE = '23503';
  END IF;

  PERFORM public.assert_capability_v1('branches.write', 'tenant', v_branch.organization_id);

  IF NOT public.is_platform_user() AND v_branch.organization_id <> public.current_user_org_id() THEN
    RAISE EXCEPTION 'branch_coverage_window_upsert_v1 branch % outside tenant scope', v_branch_id USING ERRCODE = '42501';
  END IF;

  IF v_window_id IS NULL THEN
    -- CREATE
    v_effective_from := COALESCE(v_effective_from, now());
    INSERT INTO public.branch_coverage_windows (
      branch_id, zone_id, effective_from, effective_to, priority, reason, metadata
    ) VALUES (
      v_branch_id, v_zone_id, v_effective_from, v_effective_to, COALESCE(v_priority, 0), v_reason, v_metadata
    ) RETURNING id INTO v_window_id;
    v_action := 'created';
  ELSE
    -- UPDATE (partial)
    UPDATE public.branch_coverage_windows
       SET effective_from = COALESCE(v_effective_from, effective_from),
           effective_to = CASE WHEN p_args ? 'effective_to' THEN v_effective_to ELSE effective_to END,
           priority = COALESCE(v_priority, priority),
           reason = COALESCE(v_reason, reason),
           metadata = COALESCE(metadata, '{}'::jsonb) || COALESCE(v_metadata, '{}'::jsonb),
           updated_at = now()
     WHERE id = v_window_id;
    v_action := 'updated';
  END IF;

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, correlation_id, payload, status
  ) VALUES (
    v_branch.organization_id, 'branch_coverage_window.' || v_action, 'branch_coverage_window', v_window_id, v_correlation_id,
    jsonb_strip_nulls(jsonb_build_object(
      'branch_id', v_branch_id,
      'zone_id', v_zone_id,
      'effective_from', to_jsonb(v_effective_from),
      'effective_to', to_jsonb(v_effective_to),
      'priority', to_jsonb(v_priority),
      'reason', v_reason
    )),
    'pending'
  );

  v_decision_log_id := public.log_decision(
    p_organization_id := v_branch.organization_id,
    p_decision_category := 'branches.coverage_window_upsert',
    p_resource_type := 'branch_coverage_window',
    p_resource_id := v_window_id,
    p_decision_point := 'branch_coverage_window_upsert_v1',
    p_decision_outcome := v_action,
    p_performed_by_system := 'branch_coverage_window_upsert_v1',
    p_correlation_id := v_correlation_id,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'coverage_window_id', v_window_id,
      'branch_id', v_branch_id,
      'zone_id', v_zone_id,
      'effective_from', to_jsonb(v_effective_from),
      'effective_to', to_jsonb(v_effective_to),
      'priority', to_jsonb(v_priority),
      'reason', v_reason
    ))
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'branch_coverage_window_id', v_window_id,
    'action', v_action,
    'already_processed', FALSE,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_log_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.branch_coverage_window_upsert_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.branch_coverage_window_upsert_v1(jsonb) TO authenticated, service_role;

-- Lookup values: one write rule for update, promote and archive. A value the caller cannot read answers as missing.
CREATE OR REPLACE FUNCTION public.assert_lookup_value_write_v1(p_value public.lookup_values, p_lookup_value_id uuid, p_caller text)
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_users JSONB := p_value.metadata->'service_levels_by_organization';
BEGIN
  IF p_value.id IS NOT NULL THEN
    IF public.is_platform_user() THEN
      RETURN;
    END IF;
    IF jsonb_typeof(v_users) IS DISTINCT FROM 'object' THEN
      v_users := '{}'::jsonb;
    END IF;
    IF p_value.organization_id = v_org_id AND (v_users - v_org_id::text) = '{}'::jsonb THEN
      RETURN;
    END IF;
    IF p_value.organization_id IS NULL OR p_value.organization_id = v_org_id OR v_users ? v_org_id::text THEN
      RAISE EXCEPTION '% lookup_value % is shared by every organization; only platform users can change it',
        p_caller, p_lookup_value_id
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RAISE EXCEPTION '% lookup_value % not found', p_caller, p_lookup_value_id
    USING ERRCODE = '23503';
END;
$function$;
REVOKE ALL ON FUNCTION public.assert_lookup_value_write_v1(public.lookup_values, uuid, text) FROM PUBLIC, anon, authenticated, service_role;

-- The list of organizations behind a shared service level is not for the other organizations.
CREATE OR REPLACE FUNCTION public.lookup_value_metadata_for_org_v1(p_metadata jsonb, p_organization_id uuid, p_all_organizations boolean)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT CASE
    WHEN p_all_organizations IS TRUE OR (p_metadata ? 'service_levels_by_organization') IS NOT TRUE THEN p_metadata
    ELSE jsonb_set(p_metadata, '{service_levels_by_organization}',
      CASE WHEN (p_metadata->'service_levels_by_organization') ? p_organization_id::text
        THEN jsonb_build_object(p_organization_id, p_metadata->'service_levels_by_organization'->p_organization_id::text)
        ELSE '{}'::jsonb
      END)
  END;
$function$;
REVOKE ALL ON FUNCTION public.lookup_value_metadata_for_org_v1(jsonb, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lookup_value_metadata_for_org_v1(jsonb, uuid, boolean) TO authenticated, service_role, ui_rpc_executor;

-- The organizations behind a shared service level are written by the server only, so an edit keeps them as they are.
CREATE OR REPLACE FUNCTION public.lookup_value_update_v1(p_args jsonb)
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
  v_resource_id UUID := NULLIF(p_args->>'lookup_value_id', '')::uuid;
  v_before public.lookup_values%ROWTYPE;
  v_before_jsonb JSONB;
  v_after JSONB;
  v_next_revision INT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'lookup_value_update_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('lookups.write');

  IF v_resource_id IS NULL THEN
    RAISE EXCEPTION 'lookup_value_update_v1 requires lookup_value_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_before FROM public.lookup_values WHERE id = v_resource_id FOR UPDATE;
  PERFORM public.assert_lookup_value_write_v1(v_before, v_resource_id, 'lookup_value_update_v1');

  v_before_jsonb := to_jsonb(v_before);

  UPDATE public.lookup_values
     SET label = COALESCE(NULLIF(btrim(p_args->>'label'), ''), label),
         description = COALESCE(p_args->>'description', description),
         sort_order = COALESCE((p_args->>'sort_order')::int, sort_order),
         is_default = COALESCE((p_args->>'is_default')::boolean, is_default),
         metadata = CASE
           WHEN jsonb_typeof(p_args->'metadata') = 'object' THEN ((p_args->'metadata') - 'service_levels_by_organization')
             || CASE WHEN metadata ? 'service_levels_by_organization'
                  THEN jsonb_build_object('service_levels_by_organization', metadata->'service_levels_by_organization')
                  ELSE '{}'::jsonb END
           ELSE COALESCE(p_args->'metadata', metadata)
         END,
         updated_at = now()
   WHERE id = v_resource_id
   RETURNING to_jsonb(lookup_values.*) INTO v_after;

  SELECT COALESCE(MAX(revision), 0) + 1
    INTO v_next_revision
    FROM public.lookup_value_revisions WHERE lookup_value_id = v_resource_id;

  INSERT INTO public.lookup_value_revisions (
    lookup_value_id, organization_id, revision, action,
    before_value, after_value, changed_by, correlation_id, decision_log_id
  ) VALUES (
    v_resource_id, v_before.organization_id, v_next_revision, 'update',
    v_before_jsonb, v_after, v_user_id, v_correlation_id, v_decision_id
  );

  -- decision_log.organization_id is NOT NULL; skip the audit write only when
  -- the lookup is global/system-scoped (no tenant). Capability gate above
  -- ensures only authorized callers reach this branch.
  IF COALESCE(v_before.organization_id, v_org_id) IS NOT NULL THEN
    INSERT INTO public.decision_log (
      id, organization_id, decision_category, resource_type, resource_id,
      decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
    ) VALUES (
      v_decision_id, COALESCE(v_before.organization_id, v_org_id),
      'lookup_values.update', 'lookup_value', v_resource_id,
      'lookup_value_update_v1', 'updated', p_args,
      'lookup_value_update_v1', v_correlation_id::uuid
    );
  END IF;

  IF v_before.organization_id IS NOT NULL THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      v_before.organization_id, 'lookup_value.updated', 'lookup_value', v_resource_id,
      jsonb_build_object('revision', v_next_revision),
      v_correlation_id::uuid, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'lookup_value_id', v_resource_id,
    'revision', v_next_revision,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.lookup_value_update_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lookup_value_update_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.lookup_value_promote_v1(p_args jsonb)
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
  v_resource_id UUID := NULLIF(p_args->>'lookup_value_id', '')::uuid;
  v_before public.lookup_values%ROWTYPE;
  v_next_revision INT;
  v_already_active BOOLEAN := FALSE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'lookup_value_promote_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('lookups.write');

  IF v_resource_id IS NULL THEN
    RAISE EXCEPTION 'lookup_value_promote_v1 requires lookup_value_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_before FROM public.lookup_values WHERE id = v_resource_id FOR UPDATE;
  PERFORM public.assert_lookup_value_write_v1(v_before, v_resource_id, 'lookup_value_promote_v1');

  IF v_before.status = 'archived' THEN
    RAISE EXCEPTION 'lookup_value_promote_v1 cannot promote archived lookup_value %', v_resource_id
      USING ERRCODE = '23514';
  END IF;

  v_already_active := (v_before.status = 'active' AND v_before.published_at IS NOT NULL);

  IF NOT v_already_active THEN
    UPDATE public.lookup_values
       SET status = 'active',
           published_at = COALESCE(published_at, now()),
           published_by = COALESCE(published_by, v_user_id),
           updated_at = now()
     WHERE id = v_resource_id;
  END IF;

  SELECT COALESCE(MAX(revision), 0) + 1
    INTO v_next_revision
    FROM public.lookup_value_revisions WHERE lookup_value_id = v_resource_id;

  INSERT INTO public.lookup_value_revisions (
    lookup_value_id, organization_id, revision, action,
    before_value, after_value, changed_by, correlation_id, decision_log_id
  ) VALUES (
    v_resource_id, v_before.organization_id, v_next_revision, 'promote',
    to_jsonb(v_before),
    jsonb_build_object('status', 'active', 'idempotent_no_op', v_already_active),
    v_user_id, v_correlation_id, v_decision_id
  );

  -- decision_log.organization_id is NOT NULL; skip the audit write only when
  -- the lookup is global/system-scoped (no tenant).
  IF COALESCE(v_before.organization_id, v_org_id) IS NOT NULL THEN
    INSERT INTO public.decision_log (
      id, organization_id, decision_category, resource_type, resource_id,
      decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
    ) VALUES (
      v_decision_id, COALESCE(v_before.organization_id, v_org_id),
      'lookup_values.promote', 'lookup_value', v_resource_id,
      'lookup_value_promote_v1',
      CASE WHEN v_already_active THEN 'no_op' ELSE 'promoted' END,
      jsonb_build_object('previous_status', v_before.status),
      'lookup_value_promote_v1', v_correlation_id::uuid
    );
  END IF;

  IF v_before.organization_id IS NOT NULL AND NOT v_already_active THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      v_before.organization_id, 'lookup_value.promoted', 'lookup_value', v_resource_id,
      jsonb_build_object('revision', v_next_revision),
      v_correlation_id::uuid, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'lookup_value_id', v_resource_id,
    'revision', v_next_revision,
    'idempotent_no_op', v_already_active,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.lookup_value_promote_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lookup_value_promote_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.lookup_value_archive_v1(p_args jsonb)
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
  v_resource_id UUID := NULLIF(p_args->>'lookup_value_id', '')::uuid;
  v_reason TEXT := NULLIF(btrim(COALESCE(p_args->>'reason', '')), '');
  v_before public.lookup_values%ROWTYPE;
  v_next_revision INT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'lookup_value_archive_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('lookups.write');

  IF v_resource_id IS NULL THEN
    RAISE EXCEPTION 'lookup_value_archive_v1 requires lookup_value_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_before FROM public.lookup_values WHERE id = v_resource_id FOR UPDATE;
  PERFORM public.assert_lookup_value_write_v1(v_before, v_resource_id, 'lookup_value_archive_v1');

  UPDATE public.lookup_values
     SET status = 'archived',
         archived_at = now(),
         archived_by = v_user_id,
         retired_at = COALESCE(retired_at, now()),
         metadata = COALESCE(metadata, '{}'::jsonb)
                  || jsonb_build_object('archived_reason', v_reason),
         updated_at = now()
   WHERE id = v_resource_id;

  SELECT COALESCE(MAX(revision), 0) + 1
    INTO v_next_revision
    FROM public.lookup_value_revisions WHERE lookup_value_id = v_resource_id;

  INSERT INTO public.lookup_value_revisions (
    lookup_value_id, organization_id, revision, action,
    before_value, after_value, changed_by, correlation_id, decision_log_id
  ) VALUES (
    v_resource_id, v_before.organization_id, v_next_revision, 'archive',
    to_jsonb(v_before),
    jsonb_build_object('status', 'archived', 'reason', v_reason),
    v_user_id, v_correlation_id, v_decision_id
  );

  -- decision_log.organization_id is NOT NULL; skip the audit write only when
  -- the lookup is global/system-scoped (no tenant).
  IF COALESCE(v_before.organization_id, v_org_id) IS NOT NULL THEN
    INSERT INTO public.decision_log (
      id, organization_id, decision_category, resource_type, resource_id,
      decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
    ) VALUES (
      v_decision_id, COALESCE(v_before.organization_id, v_org_id),
      'lookup_values.archive', 'lookup_value', v_resource_id,
      'lookup_value_archive_v1', 'archived',
      jsonb_strip_nulls(jsonb_build_object('reason', v_reason)),
      'lookup_value_archive_v1', v_correlation_id::uuid
    );
  END IF;

  IF v_before.organization_id IS NOT NULL THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      v_before.organization_id, 'lookup_value.archived', 'lookup_value', v_resource_id,
      jsonb_build_object('revision', v_next_revision),
      v_correlation_id::uuid, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'lookup_value_id', v_resource_id,
    'revision', v_next_revision,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.lookup_value_archive_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lookup_value_archive_v1(jsonb) TO anon, authenticated, service_role;

-- A value that a platform account adds to a shared definition is shared; it no longer belongs to the platform's own
-- organization, where the other organizations could not read it any more.
CREATE OR REPLACE FUNCTION public.lookup_value_create_v1(p_args jsonb)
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
  v_resource_id UUID;
  v_lookup_definition_id UUID := NULLIF(p_args->>'lookup_definition_id', '')::uuid;
  v_value TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'value', '')), ''));
  v_label TEXT := NULLIF(btrim(COALESCE(p_args->>'label', '')), '');
  v_description TEXT := NULLIF(btrim(COALESCE(p_args->>'description', '')), '');
  v_sort_order INTEGER := NULLIF(p_args->>'sort_order', '')::int;
  v_metadata JSONB := COALESCE(p_args->'metadata', '{}'::jsonb);
  v_status TEXT := COALESCE(NULLIF(btrim(p_args->>'status'), ''), 'draft');
  v_def_org UUID;
  v_def_scope TEXT;
  v_def_mutable BOOLEAN;
  v_is_platform BOOLEAN := COALESCE(public.is_platform_user(), FALSE);
  v_value_org UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'lookup_value_create_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('lookups.write');

  IF v_lookup_definition_id IS NULL OR v_value IS NULL OR v_label IS NULL THEN
    RAISE EXCEPTION 'lookup_value_create_v1 requires lookup_definition_id, value, label'
      USING ERRCODE = '23502';
  END IF;
  IF v_status NOT IN ('draft', 'active', 'archived') THEN
    RAISE EXCEPTION 'lookup_value_create_v1 invalid status %', v_status
      USING ERRCODE = '22023';
  END IF;

  SELECT organization_id, scope_type, is_mutable
    INTO v_def_org, v_def_scope, v_def_mutable
    FROM public.lookup_definitions WHERE id = v_lookup_definition_id;
  IF v_def_scope IS NULL
     OR (NOT v_is_platform AND v_def_org IS NOT NULL AND v_def_org IS DISTINCT FROM v_org_id) THEN
    RAISE EXCEPTION 'lookup_value_create_v1 lookup_definition % not found', v_lookup_definition_id
      USING ERRCODE = '23503';
  END IF;
  v_value_org := CASE WHEN v_is_platform THEN v_def_org ELSE COALESCE(v_def_org, v_org_id) END;

  IF v_def_mutable IS FALSE AND NOT v_is_platform THEN
    RAISE EXCEPTION 'lookup_value_create_v1 lookup_definition % is_mutable=false; only platform users can extend',
                    v_lookup_definition_id
      USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(v_metadata) = 'object' THEN
    v_metadata := v_metadata - 'service_levels_by_organization';
  END IF;

  INSERT INTO public.lookup_values (
    lookup_definition_id, value, label, description, sort_order, status, metadata,
    organization_id, created_by
  ) VALUES (
    v_lookup_definition_id, v_value, v_label, v_description, v_sort_order, v_status, v_metadata,
    v_value_org, v_user_id
  )
  RETURNING id INTO v_resource_id;

  -- Append revision row (action=create, revision=1)
  INSERT INTO public.lookup_value_revisions (
    lookup_value_id, organization_id, revision, action,
    after_value, changed_by, correlation_id, decision_log_id
  ) VALUES (
    v_resource_id, v_value_org, 1, 'create',
    p_args, v_user_id, v_correlation_id, v_decision_id
  );

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, COALESCE(v_def_org, v_org_id, '00000000-0000-0000-0000-000000000000'::uuid),
    'lookup_values.create', 'lookup_value', v_resource_id,
    'lookup_value_create_v1', 'created',
    jsonb_strip_nulls(jsonb_build_object('lookup_definition_id', v_lookup_definition_id, 'value', v_value, 'status', v_status)),
    'lookup_value_create_v1', v_correlation_id::uuid
  );

  IF v_def_org IS NOT NULL OR v_org_id IS NOT NULL THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      COALESCE(v_def_org, v_org_id), 'lookup_value.created', 'lookup_value', v_resource_id,
      jsonb_build_object('value', v_value, 'status', v_status),
      v_correlation_id::uuid, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'lookup_value_id', v_resource_id,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.lookup_value_create_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lookup_value_create_v1(jsonb) TO anon, authenticated, service_role;

-- Values that platform accounts added to shared definitions before this migration stay readable by every organization.
UPDATE public.lookup_values lv
   SET organization_id = NULL
  FROM public.lookup_definitions ld, public.users u
 WHERE ld.id = lv.lookup_definition_id
   AND ld.organization_id IS NULL
   AND u.id = lv.created_by
   AND u.access_scope_type = 'platform'
   AND lv.organization_id IS NOT NULL
   AND lv.metadata->>'source' IS DISTINCT FROM 'service_levels';

ALTER POLICY lookup_values_select ON public.lookup_values
USING (
  (SELECT public.user_has_resource_capability_v1('lookup_values', 'read'))
  AND (
    organization_id IS NULL
    OR organization_id = (SELECT public.current_user_org_id())
    OR (SELECT public.is_platform_user())
    OR (metadata->'service_levels_by_organization') ? (SELECT public.current_user_org_id())::text
  )
);
ALTER POLICY lookup_definitions_select ON public.lookup_definitions
USING (
  (SELECT public.user_has_resource_capability_v1('lookup_definitions', 'read'))
  AND (
    organization_id IS NULL
    OR organization_id = (SELECT public.current_user_org_id())
    OR (SELECT public.is_platform_user())
  )
);

ALTER POLICY lookup_values_insert ON public.lookup_values
WITH CHECK (
  (SELECT public.user_has_resource_capability_v1('lookup_values', 'write') AND public.user_can_write())
  AND ((SELECT public.is_platform_user()) OR organization_id = (SELECT public.current_user_org_id()))
);
ALTER POLICY lookup_values_update ON public.lookup_values
USING (
  (SELECT public.user_has_resource_capability_v1('lookup_values', 'write') AND public.user_can_write())
  AND ((SELECT public.is_platform_user()) OR organization_id = (SELECT public.current_user_org_id()))
)
WITH CHECK (
  (SELECT public.user_has_resource_capability_v1('lookup_values', 'write') AND public.user_can_write())
  AND ((SELECT public.is_platform_user()) OR organization_id = (SELECT public.current_user_org_id()))
);
ALTER POLICY lookup_values_delete ON public.lookup_values
USING (
  (SELECT public.user_has_resource_capability_v1('lookup_values', 'write') AND public.user_can_write())
  AND ((SELECT public.is_platform_user()) OR organization_id = (SELECT public.current_user_org_id()))
);

ALTER POLICY lookup_definitions_insert ON public.lookup_definitions
WITH CHECK (
  (SELECT public.user_has_resource_capability_v1('lookup_definitions', 'write') AND public.user_can_write())
  AND ((SELECT public.is_platform_user()) OR organization_id = (SELECT public.current_user_org_id()))
);
ALTER POLICY lookup_definitions_update ON public.lookup_definitions
USING (
  (SELECT public.user_has_resource_capability_v1('lookup_definitions', 'write') AND public.user_can_write())
  AND ((SELECT public.is_platform_user()) OR organization_id = (SELECT public.current_user_org_id()))
)
WITH CHECK (
  (SELECT public.user_has_resource_capability_v1('lookup_definitions', 'write') AND public.user_can_write())
  AND ((SELECT public.is_platform_user()) OR organization_id = (SELECT public.current_user_org_id()))
);
ALTER POLICY lookup_definitions_delete ON public.lookup_definitions
USING (
  (SELECT public.user_has_resource_capability_v1('lookup_definitions', 'write') AND public.user_can_write())
  AND ((SELECT public.is_platform_user()) OR organization_id = (SELECT public.current_user_org_id()))
);

CREATE OR REPLACE VIEW public.lookup_values_console_v1
WITH (security_invoker = true) AS
SELECT lv.id,
  lv.lookup_definition_id,
  ld.category,
  lv.value,
  lv.label,
  lv.description,
  lv.sort_order,
  lv.is_default,
  lv.status,
  lv.effective_from,
  lv.effective_until,
  CASE WHEN lv.metadata ? 'service_levels_by_organization'
    THEN public.lookup_value_metadata_for_org_v1(lv.metadata, (SELECT public.current_user_org_id()),
      (SELECT public.is_platform_user() OR public.request_role_is_service_v1()))
    ELSE lv.metadata
  END AS metadata,
  lv.metadata->>'tone' AS tone,
  lv.created_at,
  lv.updated_at
FROM public.lookup_values lv
JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id;

-- These three lists run with the owner's rights, so the policies above do not reach them.
CREATE OR REPLACE FUNCTION public.list_lookup_values_v1(p_category text)
 RETURNS TABLE(value text, label text, description text, sort_order integer, is_default boolean, metadata jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_category TEXT := lower(NULLIF(btrim(COALESCE(p_category, '')), ''));
  v_org UUID := public.current_user_org_id();
  v_all_organizations BOOLEAN := COALESCE(public.is_platform_user(), FALSE);
  v_has_lookup_read BOOLEAN := FALSE;
  v_has_registry_lookup_access BOOLEAN := FALSE;
BEGIN
  IF v_category IS NULL THEN
    RAISE EXCEPTION 'list_lookup_values_v1 requires category' USING ERRCODE = '23514';
  END IF;

  BEGIN
    v_has_lookup_read := public.user_has_resource_capability_v1('lookup_values', 'read');
  EXCEPTION
    WHEN others THEN
      v_has_lookup_read := FALSE;
  END;

  IF NOT v_has_lookup_read THEN
    IF v_org IS NOT NULL THEN
      -- Without this boundary the planner checks permissions on every command
      -- before expanding its fields, even for categories with no matching field.
      WITH matching_capabilities AS MATERIALIZED (
        SELECT DISTINCT COALESCE(NULLIF(cmd->>'capability', ''), NULLIF(cmd->>'key', '')) AS capability
          FROM public.settings s,
               LATERAL jsonb_array_elements(COALESCE(s.cached_value->'commands', '[]'::jsonb)) AS cmd,
               LATERAL jsonb_array_elements(COALESCE(cmd->'execution'->'input_schema'->'fields', '[]'::jsonb)) AS field
         WHERE s.category = 'ui_command_registry'
           AND s.scope_type = 'global'
           AND s.scope_id IS NULL
           AND field->>'type' = 'lookup'
           AND lower(COALESCE(field->>'lookup_category', '')) = v_category
      )
      SELECT EXISTS (
        SELECT 1
          FROM matching_capabilities
         WHERE public.user_has_permission_v1(capability, v_org)
            OR public.user_has_capability_v1(
                 capability, public.current_user_scope_type(), COALESCE(public.current_user_scope_id(), v_org))
      )
        INTO v_has_registry_lookup_access;
    END IF;

    IF NOT v_has_registry_lookup_access THEN
      RAISE EXCEPTION 'list_lookup_values_v1 category not allowed for current role' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN QUERY
  SELECT
    lv.value,
    lv.label,
    lv.description,
    lv.sort_order,
    lv.is_default,
    COALESCE(CASE WHEN lv.metadata ? 'service_levels_by_organization'
      THEN public.lookup_value_metadata_for_org_v1(lv.metadata, v_org, v_all_organizations)
      ELSE lv.metadata END, '{}'::jsonb) AS metadata
  FROM public.lookup_definitions ld
  JOIN public.lookup_values lv
    ON lv.lookup_definition_id = ld.id
  WHERE ld.category = v_category
    AND (lv.organization_id IS NULL OR lv.organization_id = v_org OR v_all_organizations
      OR (lv.metadata->'service_levels_by_organization') ? v_org::text)
    AND lv.status = 'active'
    AND (lv.effective_from IS NULL OR lv.effective_from <= now())
    AND (lv.effective_until IS NULL OR lv.effective_until > now())
  ORDER BY lv.sort_order NULLS LAST, lv.label, lv.value;
END;
$function$;
REVOKE ALL ON FUNCTION public.list_lookup_values_v1(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_lookup_values_v1(text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.list_lookup_values_catalog_json_v1(p_include_inactive boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_all_organizations BOOLEAN := COALESCE(public.is_platform_user(), FALSE);
  v_has_lookup_read BOOLEAN := FALSE;
  v_has_console_metadata BOOLEAN := FALSE;
  v_catalog JSONB := '{}'::jsonb;
BEGIN
  BEGIN
    v_has_lookup_read := public.user_has_resource_capability_v1('lookup_values', 'read');
  EXCEPTION
    WHEN others THEN
      v_has_lookup_read := FALSE;
  END;

  BEGIN
    v_has_console_metadata := public.user_has_capability_v1('console_metadata.read');
  EXCEPTION
    WHEN others THEN
      v_has_console_metadata := FALSE;
  END;

  IF NOT (v_has_lookup_read OR v_has_console_metadata) THEN
    RAISE EXCEPTION 'list_lookup_values_catalog_json_v1 requires lookup_values read or console_metadata.read capability'
      USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(jsonb_object_agg(category, rows ORDER BY category), '{}'::jsonb)
  INTO v_catalog
  FROM (
    SELECT
      category,
      jsonb_agg(
        jsonb_build_object(
          'category', category,
          'value', value,
          'label', label,
          'description', description,
          'sort_order', sort_order,
          'is_default', is_default,
          'metadata', metadata
        )
        ORDER BY sort_order NULLS LAST, label, value
      ) AS rows
    FROM (
      SELECT
        ld.category,
        lv.value,
        lv.label,
        lv.description,
        lv.sort_order,
        lv.is_default,
        COALESCE(CASE WHEN lv.metadata ? 'service_levels_by_organization'
      THEN public.lookup_value_metadata_for_org_v1(lv.metadata, v_org, v_all_organizations)
      ELSE lv.metadata END, '{}'::jsonb) AS metadata
      FROM public.lookup_definitions ld
      JOIN public.lookup_values lv
        ON lv.lookup_definition_id = ld.id
      WHERE (p_include_inactive IS TRUE OR lv.status = 'active')
        AND (lv.organization_id IS NULL OR lv.organization_id = v_org OR v_all_organizations
          OR (lv.metadata->'service_levels_by_organization') ? v_org::text)
        AND (p_include_inactive IS TRUE OR lv.effective_from IS NULL OR lv.effective_from <= now())
        AND (p_include_inactive IS TRUE OR lv.effective_until IS NULL OR lv.effective_until > now())
    ) catalog_rows
    GROUP BY category
  ) grouped;

  RETURN v_catalog;
END;
$function$;
REVOKE ALL ON FUNCTION public.list_lookup_values_catalog_json_v1(boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_lookup_values_catalog_json_v1(boolean) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.list_lookup_values_catalog_v1(p_include_inactive boolean DEFAULT false)
 RETURNS TABLE(category text, value text, label text, description text, sort_order integer, is_default boolean, metadata jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_all_organizations BOOLEAN := COALESCE(public.is_platform_user(), FALSE);
  v_has_lookup_read BOOLEAN := FALSE;
  v_has_console_metadata BOOLEAN := FALSE;
BEGIN
  BEGIN
    v_has_lookup_read := public.user_has_resource_capability_v1('lookup_values', 'read');
  EXCEPTION
    WHEN others THEN
      v_has_lookup_read := FALSE;
  END;

  BEGIN
    v_has_console_metadata := public.user_has_capability_v1('console_metadata.read');
  EXCEPTION
    WHEN others THEN
      v_has_console_metadata := FALSE;
  END;

  IF NOT (v_has_lookup_read OR v_has_console_metadata) THEN
    RAISE EXCEPTION 'list_lookup_values_catalog_v1 requires lookup_values read or console_metadata.read capability'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    ld.category,
    lv.value,
    lv.label,
    lv.description,
    lv.sort_order,
    lv.is_default,
    COALESCE(CASE WHEN lv.metadata ? 'service_levels_by_organization'
      THEN public.lookup_value_metadata_for_org_v1(lv.metadata, v_org, v_all_organizations)
      ELSE lv.metadata END, '{}'::jsonb) AS metadata
  FROM public.lookup_definitions ld
  JOIN public.lookup_values lv
    ON lv.lookup_definition_id = ld.id
  WHERE (p_include_inactive IS TRUE OR lv.status = 'active')
    AND (lv.organization_id IS NULL OR lv.organization_id = v_org OR v_all_organizations
      OR (lv.metadata->'service_levels_by_organization') ? v_org::text)
    AND (p_include_inactive IS TRUE OR lv.effective_from IS NULL OR lv.effective_from <= now())
    AND (p_include_inactive IS TRUE OR lv.effective_until IS NULL OR lv.effective_until > now())
  ORDER BY ld.category, lv.sort_order NULLS LAST, lv.label, lv.value;
END;
$function$;
REVOKE ALL ON FUNCTION public.list_lookup_values_catalog_v1(boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_lookup_values_catalog_v1(boolean) TO authenticated, service_role;

-- Access evaluation: whatever the scope type, the person evaluated is in the caller's organization.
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
REVOKE ALL ON FUNCTION public.user_capability_eval_for_user_v1(uuid,text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.user_capability_eval_for_user_v1(uuid,text,text,uuid) TO anon, authenticated, service_role;

-- Marketplace reputation: the same capability and rows as marketplace_reputation_snapshots_read_policy.
CREATE OR REPLACE FUNCTION public.marketplace_reputation_snapshot_v1(p_participant_profile_id uuid DEFAULT NULL::uuid, p_organization_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_profile_id UUID := p_participant_profile_id;
  v_org_id UUID := COALESCE(p_organization_id, public.current_user_org_id());
  v_snapshot public.marketplace_reputation_snapshots%ROWTYPE;
  v_own_org_id UUID := public.current_user_org_id();
  v_is_service BOOLEAN := public.request_role_is_service_v1();
  v_reads_all BOOLEAN;
BEGIN
  IF NOT v_is_service AND NOT public.user_has_resource_capability_v1('marketplace_reputation_snapshots', 'read') THEN
    RAISE EXCEPTION 'marketplace_reputation_snapshot_v1 requires marketplace_reputation_snapshots.read'
      USING ERRCODE = '42501';
  END IF;
  v_reads_all := v_is_service
    OR COALESCE(public.is_platform_user(), FALSE)
    OR COALESCE(public.marketplace_current_org_has_approved_participant_v1(), FALSE);

  IF v_profile_id IS NULL THEN
    SELECT p.id
      INTO v_profile_id
      FROM public.marketplace_participant_profiles p
     WHERE p.organization_id = v_org_id
       AND (v_reads_all OR p.organization_id = v_own_org_id)
     LIMIT 1;
  END IF;

  SELECT *
    INTO v_snapshot
    FROM public.marketplace_reputation_snapshots s
   WHERE s.participant_profile_id = v_profile_id
     AND (v_reads_all OR s.organization_id = v_own_org_id)
   LIMIT 1;

  RETURN jsonb_build_object(
    'participant_profile_id', v_profile_id,
    'organization_id', v_snapshot.organization_id,
    'score', v_snapshot.score,
    'event_count', v_snapshot.event_count,
    'completion_rate', v_snapshot.completion_rate,
    'cancellation_rate', v_snapshot.cancellation_rate,
    'dispute_rate', v_snapshot.dispute_rate,
    'document_freshness', v_snapshot.document_freshness,
    'feedback_score', v_snapshot.feedback_score,
    'snapshot', v_snapshot.snapshot
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_reputation_snapshot_v1(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketplace_reputation_snapshot_v1(uuid,uuid) TO anon, authenticated, service_role;

-- Marketplace pricing: an average over few offers gives away a supplier's price, so it needs at least five offers from
-- three suppliers. Offers without an amount do not count towards that.
CREATE OR REPLACE FUNCTION public.marketplace_pricing_suggestion_v1(p_request_kind_key text, p_request_details jsonb DEFAULT '{}'::jsonb, p_terms jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_kind_key TEXT := lower(btrim(COALESCE(p_request_kind_key, '')));
  v_avg_total NUMERIC(18,2) := NULL;
  v_offer_count INTEGER := 0;
  v_supplier_count INTEGER := 0;
BEGIN
  IF NOT public.request_role_is_service_v1()
     AND NOT public.user_has_resource_capability_v1('marketplace_offers', 'read') THEN
    RAISE EXCEPTION 'marketplace_pricing_suggestion_v1 requires marketplace_offers.read'
      USING ERRCODE = '42501';
  END IF;

  SELECT
    AVG(NULLIF(o.pricing->>'total_amount', '')::numeric),
    COUNT(*),
    COUNT(DISTINCT o.supplier_organization_id)
    INTO v_avg_total, v_offer_count, v_supplier_count
    FROM public.marketplace_offers o
    JOIN public.marketplace_requests r
      ON r.id = o.request_id
   WHERE r.request_kind_key = v_kind_key
     AND o.status IN ('accepted', 'submitted', 'countered')
     AND o.created_at >= (now() - interval '90 days')
     AND NULLIF(o.pricing->>'total_amount', '') IS NOT NULL;

  IF v_offer_count < 5 OR v_supplier_count < 3 THEN
    v_avg_total := NULL;
    v_offer_count := 0;
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'advisory_only', TRUE,
    'request_kind_key', v_kind_key,
    'observations', jsonb_build_object(
      'offer_count', COALESCE(v_offer_count, 0),
      'average_total_amount', v_avg_total
    ),
    'request_details', COALESCE(p_request_details, '{}'::jsonb),
    'terms', COALESCE(p_terms, '{}'::jsonb)
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_pricing_suggestion_v1(text,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketplace_pricing_suggestion_v1(text,jsonb,jsonb) TO anon, authenticated, service_role;

-- Marketplace application status: the applicant or an organization account, not every client and sender of it.
CREATE OR REPLACE FUNCTION public.marketplace_application_status_v1(p_request_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_req public.marketplace_participant_requests%ROWTYPE;
  v_state TEXT := 'pending_review';
BEGIN
  SELECT *
    INTO v_req
    FROM public.marketplace_participant_requests r
   WHERE r.id = p_request_id
   LIMIT 1;


  IF current_setting('role', true) IS DISTINCT FROM 'service_role'
     AND (v_req.requested_by_user_id = auth.uid()) IS NOT TRUE
     AND (public.current_user_scope_type() = 'tenant'
       AND public.current_user_org_id() = v_req.requested_organization_id) IS NOT TRUE THEN
    PERFORM public.marketplace_assert_reviewer_v1();
  END IF;

  IF v_req.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_not_found'));
  END IF;

  IF v_req.status = 'approved' THEN
    v_state := CASE
      WHEN COALESCE(v_req.last_error_code, '') = 'reverification_required' THEN 'reverification_required'
      ELSE 'approved'
    END;
  ELSIF v_req.status = 'rejected' THEN
    v_state := 'rejected';
  ELSE
    v_state := 'pending_review';
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'id', v_req.id,
    'status', v_req.status,
    'application_state', v_state,
    'participant_type_key', v_req.requested_participant_type_key,
    'review_decision', v_req.review_decision,
    'reviewed_at', v_req.reviewed_at,
    'invite_email_sent_at', v_req.invite_email_sent_at
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_application_status_v1(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketplace_application_status_v1(uuid) TO anon, authenticated, service_role;

-- References stored on a client or sender must be records of the same organization.
CREATE OR REPLACE FUNCTION public.client_create_v1(p_args jsonb)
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
  v_resource_id UUID;
  v_name TEXT := NULLIF(btrim(COALESCE(p_args->>'name', '')), '');
  v_slug TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'slug', '')), ''));
  v_sla_tier TEXT := NULLIF(btrim(COALESCE(p_args->>'sla_tier', 'standard')), '');
  v_account_manager_id UUID := NULLIF(p_args->>'account_manager_id', '')::uuid;
  v_contract_start DATE := NULLIF(p_args->>'contract_start_date', '')::date;
  v_contract_end DATE := NULLIF(p_args->>'contract_end_date', '')::date;
  v_metadata JSONB := COALESCE(p_args->'settings_override', NULL);
  v_target_org UUID := COALESCE(NULLIF(p_args->>'organization_id', '')::uuid, v_org_id);
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'client_create_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('clients.write');

  IF v_name IS NULL THEN
    RAISE EXCEPTION 'client_create_v1 requires name'
      USING ERRCODE = '23502';
  END IF;
  IF v_slug IS NULL THEN
    RAISE EXCEPTION 'client_create_v1 requires slug'
      USING ERRCODE = '23502';
  END IF;
  IF v_target_org IS NULL THEN
    RAISE EXCEPTION 'client_create_v1 requires organization_id (caller has no scope)'
      USING ERRCODE = '23502';
  END IF;

  -- Tenant guard: non-platform users may only create within their org
  IF v_org_id IS NOT NULL
     AND v_target_org <> v_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'client_create_v1 organization % outside tenant scope', v_target_org
      USING ERRCODE = '42501';
  END IF;

  IF v_account_manager_id IS NOT NULL
     AND NOT COALESCE(public.is_platform_user(), FALSE)
     AND NOT EXISTS (
       SELECT 1 FROM public.users u WHERE u.id = v_account_manager_id AND u.organization_id = v_target_org
     ) THEN
    RAISE EXCEPTION 'client_create_v1 account_manager_id % not found', v_account_manager_id
      USING ERRCODE = '23503';
  END IF;

  INSERT INTO public.clients (
    organization_id, name, slug, sla_tier, account_manager_id,
    contract_start_date, contract_end_date, status, settings_override
  ) VALUES (
    v_target_org, v_name, v_slug, v_sla_tier, v_account_manager_id,
    v_contract_start, v_contract_end, 'active', v_metadata
  ) RETURNING id INTO v_resource_id;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_target_org, 'clients.create', 'client', v_resource_id,
    'client_create_v1', 'created',
    jsonb_strip_nulls(jsonb_build_object(
      'name', v_name,
      'slug', v_slug,
      'sla_tier', v_sla_tier,
      'account_manager_id', v_account_manager_id,
      'contract_start_date', v_contract_start,
      'contract_end_date', v_contract_end
    )),
    'client_create_v1', v_correlation_id::uuid
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_target_org, 'client.created', 'client', v_resource_id,
    jsonb_strip_nulls(jsonb_build_object(
      'name', v_name,
      'slug', v_slug,
      'sla_tier', v_sla_tier
    )),
    v_correlation_id::uuid, 'pending'
  );

  RETURN jsonb_build_object(
    'ok', true,
    'client_id', v_resource_id,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.client_create_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.client_create_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.client_update_v1(p_args jsonb)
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
  v_resource_id UUID := NULLIF(p_args->>'client_id', '')::uuid;
  v_before public.clients%ROWTYPE;
  v_changed JSONB := '{}'::jsonb;
  v_no_op BOOLEAN := TRUE;
  v_account_manager_id UUID := NULLIF(p_args->>'account_manager_id', '')::uuid;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'client_update_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('clients.write');

  IF v_resource_id IS NULL THEN
    RAISE EXCEPTION 'client_update_v1 requires client_id'
      USING ERRCODE = '23502';
  END IF;

  IF p_args ? 'status' THEN
    RAISE EXCEPTION 'client_update_v1 cannot mutate status — use client_suspend_v1 / client_reactivate_v1'
      USING ERRCODE = '42P01';
  END IF;

  SELECT * INTO v_before FROM public.clients WHERE id = v_resource_id FOR UPDATE;
  IF v_before.id IS NULL THEN
    RAISE EXCEPTION 'client_update_v1 client % not found', v_resource_id
      USING ERRCODE = '23503';
  END IF;
  IF v_org_id IS NOT NULL
     AND v_before.organization_id <> v_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'client_update_v1 client % outside tenant scope', v_resource_id
      USING ERRCODE = '42501';
  END IF;

  IF v_account_manager_id IS NOT NULL
     AND v_account_manager_id IS DISTINCT FROM v_before.account_manager_id
     AND NOT COALESCE(public.is_platform_user(), FALSE)
     AND NOT EXISTS (
       SELECT 1 FROM public.users u WHERE u.id = v_account_manager_id AND u.organization_id = v_before.organization_id
     ) THEN
    RAISE EXCEPTION 'client_update_v1 account_manager_id % not found', v_account_manager_id
      USING ERRCODE = '23503';
  END IF;

  -- Apply allowed editable fields. Each branch records the change in v_changed
  -- so we can write a precise decision_log + domain_event payload.
  IF p_args ? 'name' THEN
    UPDATE public.clients SET name = btrim(p_args->>'name'), updated_at = now()
      WHERE id = v_resource_id;
    v_changed := v_changed || jsonb_build_object('name', p_args->>'name');
    v_no_op := FALSE;
  END IF;
  IF p_args ? 'sla_tier' THEN
    UPDATE public.clients SET sla_tier = p_args->>'sla_tier', updated_at = now()
      WHERE id = v_resource_id;
    v_changed := v_changed || jsonb_build_object('sla_tier', p_args->>'sla_tier');
    v_no_op := FALSE;
  END IF;
  IF p_args ? 'account_manager_id' THEN
    UPDATE public.clients SET
      account_manager_id = NULLIF(p_args->>'account_manager_id', '')::uuid,
      updated_at = now()
      WHERE id = v_resource_id;
    v_changed := v_changed || jsonb_build_object('account_manager_id', p_args->>'account_manager_id');
    v_no_op := FALSE;
  END IF;
  IF p_args ? 'contract_start_date' THEN
    UPDATE public.clients SET
      contract_start_date = NULLIF(p_args->>'contract_start_date', '')::date,
      updated_at = now()
      WHERE id = v_resource_id;
    v_changed := v_changed || jsonb_build_object('contract_start_date', p_args->>'contract_start_date');
    v_no_op := FALSE;
  END IF;
  IF p_args ? 'contract_end_date' THEN
    UPDATE public.clients SET
      contract_end_date = NULLIF(p_args->>'contract_end_date', '')::date,
      updated_at = now()
      WHERE id = v_resource_id;
    v_changed := v_changed || jsonb_build_object('contract_end_date', p_args->>'contract_end_date');
    v_no_op := FALSE;
  END IF;
  IF p_args ? 'billing_settings' THEN
    UPDATE public.clients SET billing_settings = p_args->'billing_settings', updated_at = now()
      WHERE id = v_resource_id;
    v_changed := v_changed || jsonb_build_object('billing_settings', p_args->'billing_settings');
    v_no_op := FALSE;
  END IF;
  IF p_args ? 'settings_override' THEN
    UPDATE public.clients SET settings_override = p_args->'settings_override', updated_at = now()
      WHERE id = v_resource_id;
    v_changed := v_changed || jsonb_build_object('settings_override', p_args->'settings_override');
    v_no_op := FALSE;
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_before.organization_id, 'clients.update', 'client', v_resource_id,
    'client_update_v1', CASE WHEN v_no_op THEN 'no_op' ELSE 'updated' END,
    v_changed, 'client_update_v1', v_correlation_id::uuid
  );

  IF NOT v_no_op THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      v_before.organization_id, 'client.updated', 'client', v_resource_id,
      v_changed, v_correlation_id::uuid, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'client_id', v_resource_id,
    'idempotent_no_op', v_no_op,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.client_update_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.client_update_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sender_update_v1(p_args jsonb)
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
  v_resource_id UUID := NULLIF(p_args->>'sender_id', '')::uuid;
  v_before public.senders%ROWTYPE;
  v_client_org UUID;
  v_changed JSONB := '{}'::jsonb;
  v_no_op BOOLEAN := TRUE;
  v_warehouse_address_id UUID := NULLIF(p_args->>'warehouse_address_id', '')::uuid;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'sender_update_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('senders.write');

  IF v_resource_id IS NULL THEN
    RAISE EXCEPTION 'sender_update_v1 requires sender_id'
      USING ERRCODE = '23502';
  END IF;

  IF p_args ? 'status' THEN
    RAISE EXCEPTION 'sender_update_v1 cannot mutate status — use sender_suspend_v1 / sender_reactivate_v1'
      USING ERRCODE = '42P01';
  END IF;

  SELECT * INTO v_before FROM public.senders WHERE id = v_resource_id FOR UPDATE;
  IF v_before.id IS NULL THEN
    RAISE EXCEPTION 'sender_update_v1 sender % not found', v_resource_id
      USING ERRCODE = '23503';
  END IF;

  SELECT organization_id INTO v_client_org FROM public.clients WHERE id = v_before.client_id;
  IF v_org_id IS NOT NULL
     AND v_client_org <> v_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'sender_update_v1 sender % outside tenant scope', v_resource_id
      USING ERRCODE = '42501';
  END IF;

  IF v_warehouse_address_id IS NOT NULL
     AND v_warehouse_address_id IS DISTINCT FROM v_before.warehouse_address_id
     AND NOT COALESCE(public.is_platform_user(), FALSE)
     AND NOT EXISTS (
       SELECT 1 FROM public.addresses a WHERE a.id = v_warehouse_address_id AND a.organization_id = v_client_org
     ) THEN
    RAISE EXCEPTION 'sender_update_v1 warehouse_address_id % not found', v_warehouse_address_id
      USING ERRCODE = '23503';
  END IF;

  IF p_args ? 'name' THEN
    UPDATE public.senders SET name = btrim(p_args->>'name'), updated_at = now()
      WHERE id = v_resource_id;
    v_changed := v_changed || jsonb_build_object('name', p_args->>'name');
    v_no_op := FALSE;
  END IF;
  IF p_args ? 'brand_name' THEN
    UPDATE public.senders SET brand_name = NULLIF(btrim(p_args->>'brand_name'), ''), updated_at = now()
      WHERE id = v_resource_id;
    v_changed := v_changed || jsonb_build_object('brand_name', p_args->>'brand_name');
    v_no_op := FALSE;
  END IF;
  IF p_args ? 'auto_recreate' THEN
    UPDATE public.senders SET auto_recreate = (p_args->>'auto_recreate')::boolean, updated_at = now()
      WHERE id = v_resource_id;
    v_changed := v_changed || jsonb_build_object('auto_recreate', p_args->>'auto_recreate');
    v_no_op := FALSE;
  END IF;
  IF p_args ? 'warehouse_address_id' THEN
    UPDATE public.senders SET
      warehouse_address_id = NULLIF(p_args->>'warehouse_address_id', '')::uuid,
      updated_at = now()
      WHERE id = v_resource_id;
    v_changed := v_changed || jsonb_build_object('warehouse_address_id', p_args->>'warehouse_address_id');
    v_no_op := FALSE;
  END IF;
  IF p_args ? 'settings_override' THEN
    UPDATE public.senders SET settings_override = p_args->'settings_override', updated_at = now()
      WHERE id = v_resource_id;
    v_changed := v_changed || jsonb_build_object('settings_override', p_args->'settings_override');
    v_no_op := FALSE;
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_client_org, 'senders.update', 'sender', v_resource_id,
    'sender_update_v1', CASE WHEN v_no_op THEN 'no_op' ELSE 'updated' END,
    v_changed, 'sender_update_v1', v_correlation_id::uuid
  );

  IF NOT v_no_op THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      v_client_org, 'sender.updated', 'sender', v_resource_id,
      v_changed, v_correlation_id::uuid, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'sender_id', v_resource_id,
    'idempotent_no_op', v_no_op,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.sender_update_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sender_update_v1(jsonb) TO anon, authenticated, service_role;

-- Bank matching: a bank line that is not ingested yet is still accepted; one of another organization is not. An
-- invoice or settlement batch must exist in the caller's organization.
CREATE OR REPLACE FUNCTION public.bank_recon_match_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_resource_id UUID := gen_random_uuid();
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_decision_id UUID := gen_random_uuid();
  v_bank_event_id UUID;
  v_bank_event_at TIMESTAMPTZ;
  v_resource_type TEXT;
  v_target_resource_id UUID;
  v_matched_amount NUMERIC;
  v_currency TEXT;
  v_match_reason TEXT;
  v_metadata JSONB := COALESCE(p_args->'metadata', '{}'::jsonb);
  v_existing_id UUID;
  v_payload JSONB;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'bank_recon_match_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('finance.write');

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'bank_recon_match_v1 requires resolved organization scope'
      USING ERRCODE = '42501';
  END IF;

  BEGIN v_bank_event_id := NULLIF(p_args->>'bank_statement_event_id', '')::UUID;
  EXCEPTION WHEN others THEN v_bank_event_id := NULL; END;
  IF v_bank_event_id IS NULL THEN
    RAISE EXCEPTION 'bank_recon_match_v1 requires bank_statement_event_id'
      USING ERRCODE = '23502';
  END IF;

  BEGIN v_bank_event_at := NULLIF(p_args->>'bank_statement_occurred_at', '')::TIMESTAMPTZ;
  EXCEPTION WHEN others THEN v_bank_event_at := NULL; END;
  IF v_bank_event_at IS NULL THEN
    RAISE EXCEPTION 'bank_recon_match_v1 requires bank_statement_occurred_at'
      USING ERRCODE = '23502';
  END IF;

  v_resource_type := lower(NULLIF(btrim(COALESCE(p_args->>'resource_type', '')), ''));
  IF v_resource_type IS NULL THEN
    RAISE EXCEPTION 'bank_recon_match_v1 requires resource_type'
      USING ERRCODE = '23502';
  END IF;

  BEGIN v_target_resource_id := NULLIF(p_args->>'resource_id', '')::UUID;
  EXCEPTION WHEN others THEN v_target_resource_id := NULL; END;
  IF v_target_resource_id IS NULL THEN
    RAISE EXCEPTION 'bank_recon_match_v1 requires resource_id'
      USING ERRCODE = '23502';
  END IF;

  v_matched_amount := NULLIF(p_args->>'matched_amount', '')::NUMERIC;
  IF v_matched_amount IS NULL OR v_matched_amount <= 0 THEN
    RAISE EXCEPTION 'bank_recon_match_v1 requires positive matched_amount'
      USING ERRCODE = '22023';
  END IF;

  v_currency := lower(NULLIF(btrim(COALESCE(p_args->>'currency', '')), ''));
  IF v_currency IS NULL THEN
    RAISE EXCEPTION 'bank_recon_match_v1 requires currency'
      USING ERRCODE = '23502';
  END IF;

  v_match_reason := NULLIF(btrim(COALESCE(p_args->>'match_reason', '')), '');

  IF jsonb_typeof(v_metadata) IS DISTINCT FROM 'object' THEN
    v_metadata := '{}'::jsonb;
  END IF;

  -- Validate finance_event exists and belongs to this org (when accessible).
  PERFORM 1
    FROM public.finance_events fe
   WHERE fe.id = v_bank_event_id
     AND fe.organization_id = v_org_id
     AND fe.occurred_at = v_bank_event_at
   LIMIT 1;
  IF NOT FOUND THEN
    -- Soft-fail to allow ingestion-lag scenarios; log and continue. The unique index
    -- on bank_recon_matches will still enforce no duplicate active pairs.
    IF EXISTS (
      SELECT 1 FROM public.finance_events fe
       WHERE fe.id = v_bank_event_id AND fe.organization_id IS DISTINCT FROM v_org_id
    ) THEN
      RAISE EXCEPTION 'bank_recon_match_v1 bank_statement_event_id % not found', v_bank_event_id
        USING ERRCODE = '23503';
    END IF;
  END IF;

  IF (v_resource_type = 'billing_invoice' AND NOT EXISTS (
        SELECT 1 FROM public.billing_invoices bi
         WHERE bi.id = v_target_resource_id AND bi.organization_id = v_org_id))
     OR (v_resource_type = 'settlement_batch' AND NOT EXISTS (
        SELECT 1 FROM public.settlement_batches sb
         WHERE sb.id = v_target_resource_id AND sb.organization_id = v_org_id)) THEN
    RAISE EXCEPTION 'bank_recon_match_v1 resource_id % not found', v_target_resource_id
      USING ERRCODE = '23503';
  END IF;

  -- Idempotency: short-circuit when an active match already exists for the pair.
  SELECT id INTO v_existing_id
    FROM public.bank_recon_matches
   WHERE organization_id = v_org_id
     AND bank_statement_event_id = v_bank_event_id
     AND resource_type = v_resource_type
     AND resource_id = v_target_resource_id
     AND status = 'matched'
   LIMIT 1;
  IF v_existing_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'bank_recon_match_id', v_existing_id,
      'correlation_id', v_correlation_id,
      'settings_resolution_id', v_decision_id,
      'already_processed', TRUE
    );
  END IF;

  INSERT INTO public.bank_recon_matches (
    id, organization_id,
    bank_statement_event_id, bank_statement_occurred_at,
    resource_type, resource_id,
    matched_amount, currency,
    status, match_reason,
    matched_by, matched_at,
    metadata
  ) VALUES (
    v_resource_id, v_org_id,
    v_bank_event_id, v_bank_event_at,
    v_resource_type, v_target_resource_id,
    v_matched_amount, v_currency,
    'matched', v_match_reason,
    v_user_id, now(),
    v_metadata
  );

  v_payload := jsonb_strip_nulls(jsonb_build_object(
    'bank_statement_event_id', v_bank_event_id,
    'bank_statement_occurred_at', v_bank_event_at,
    'resource_type', v_resource_type,
    'resource_id', v_target_resource_id,
    'matched_amount', v_matched_amount,
    'currency', v_currency,
    'match_reason', v_match_reason
  ));

  -- Append decision_log entry.
  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_org_id, 'bank_recon.match', 'bank_recon_match', v_resource_id,
    'bank_recon_match_v1', 'matched',
    v_payload,
    'bank_recon_match_v1', v_correlation_id::uuid
  );

  -- Append domain event (engine-first ledger).
  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_org_id, 'bank_recon.matched', 'bank_recon_match', v_resource_id,
    v_payload,
    v_correlation_id::uuid, 'pending'
  );

  RETURN jsonb_build_object(
    'ok', true,
    'bank_recon_match_id', v_resource_id,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.bank_recon_match_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.bank_recon_match_v1(jsonb) TO anon, authenticated, service_role;

-- A match of another organization on the same line id does not count.
CREATE OR REPLACE FUNCTION public.compute_bank_account_balance_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_bank_account_id UUID;
  v_correlation_id TEXT := encode(gen_random_bytes(8), 'hex');
  v_decision_id UUID := gen_random_uuid();
  v_account public.bank_accounts%ROWTYPE;
  v_balance NUMERIC := 0;
  v_open_items INT := 0;
  v_last_match_at TIMESTAMPTZ := NULL;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'compute_bank_account_balance_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('finance.read');

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'compute_bank_account_balance_v1 requires resolved organization scope'
      USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_bank_account_id := NULLIF(p_args->>'bank_account_id', '')::UUID;
  EXCEPTION WHEN others THEN
    v_bank_account_id := NULL;
  END;
  IF v_bank_account_id IS NULL THEN
    RAISE EXCEPTION 'compute_bank_account_balance_v1 requires bank_account_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_account
    FROM public.bank_accounts
   WHERE id = v_bank_account_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'compute_bank_account_balance_v1 bank_account_id % not found', v_bank_account_id
      USING ERRCODE = 'P0002';
  END IF;

  IF NOT public.is_platform_user() AND v_account.organization_id <> v_org_id THEN
    RAISE EXCEPTION 'compute_bank_account_balance_v1 cannot read accounts in other organizations'
      USING ERRCODE = '42501';
  END IF;

  SELECT
    COALESCE(SUM(CASE WHEN fe.direction = 'in'  THEN fe.amount ELSE 0 END), 0)
    - COALESCE(SUM(CASE WHEN fe.direction = 'out' THEN fe.amount ELSE 0 END), 0)
    INTO v_balance
    FROM public.finance_events fe
   WHERE fe.organization_id = v_account.organization_id
     AND fe.account_type IN ('bank_account', 'bank')
     AND fe.account_id = v_bank_account_id;

  SELECT COUNT(*)
    INTO v_open_items
    FROM public.finance_events fe
   WHERE fe.organization_id = v_account.organization_id
     AND fe.account_type IN ('bank_account', 'bank')
     AND fe.account_id = v_bank_account_id
     AND fe.event_type = 'bank_statement'
     AND NOT EXISTS (
       SELECT 1
         FROM public.bank_recon_matches m
        WHERE m.bank_statement_event_id = fe.id
          AND m.organization_id = fe.organization_id
          AND m.status = 'matched'
     );

  SELECT MAX(m.updated_at)
    INTO v_last_match_at
    FROM public.bank_recon_matches m
    JOIN public.finance_events fe
      ON fe.id = m.bank_statement_event_id
     AND fe.organization_id = m.organization_id
   WHERE fe.organization_id = v_account.organization_id
     AND fe.account_type IN ('bank_account', 'bank')
     AND fe.account_id = v_bank_account_id
     AND m.status = 'matched';

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', TRUE,
    'bank_account_id', v_bank_account_id,
    'organization_id', v_account.organization_id,
    'currency', v_account.currency,
    'balance', v_balance,
    'last_match_at', v_last_match_at,
    'open_items', v_open_items,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  ));
END;
$function$;
REVOKE ALL ON FUNCTION public.compute_bank_account_balance_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.compute_bank_account_balance_v1(jsonb) TO anon, authenticated, service_role;

-- Access requests: the person and the scope are in the caller's organization.
CREATE OR REPLACE FUNCTION public.request_capability_grant_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_target_user UUID := NULLIF(p_args->>'target_user_id', '')::uuid;
  v_capability_key TEXT := NULLIF(btrim(p_args->>'capability_key'), '');
  v_scope_type TEXT := COALESCE(NULLIF(btrim(p_args->>'scope_type'), ''), 'tenant');
  v_scope_id UUID := NULLIF(p_args->>'scope_id', '')::uuid;
  v_reason TEXT := NULLIF(btrim(p_args->>'reason'), '');
  v_duration_hours INTEGER := NULLIF(p_args->>'duration_hours', '')::integer;
  v_correlation_id_uuid UUID := gen_random_uuid();
  v_correlation_id TEXT := v_correlation_id_uuid::text;
  v_decision_id UUID := gen_random_uuid();
  v_request_id UUID := gen_random_uuid();
  v_existing_id UUID;
  v_readback JSONB;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'request_capability_grant_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('access_policy.request');

  IF v_capability_key IS NULL THEN
    RAISE EXCEPTION 'request_capability_grant_v1 requires capability_key'
      USING ERRCODE = '23502';
  END IF;

  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'request_capability_grant_v1 requires reason for audit trail'
      USING ERRCODE = '23502';
  END IF;

  IF v_scope_type NOT IN ('global','platform','tenant','client','sender','source') THEN
    RAISE EXCEPTION 'request_capability_grant_v1 invalid scope_type %', v_scope_type
      USING ERRCODE = '22023';
  END IF;

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'request_capability_grant_v1 requires resolved organization scope'
      USING ERRCODE = '42501';
  END IF;

  IF NOT COALESCE(public.is_platform_user(), FALSE) THEN
    IF v_target_user IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.users u WHERE u.id = v_target_user AND u.organization_id = v_org_id
    ) THEN
      RAISE EXCEPTION 'request_capability_grant_v1 target_user_id % not found', v_target_user
        USING ERRCODE = '23503';
    END IF;
    IF v_scope_id IS NOT NULL
       AND v_scope_type IN ('tenant', 'client', 'sender', 'source')
       AND NOT public.integration_plugin_scope_belongs_org_v1(v_scope_type, v_scope_id, v_org_id) THEN
      RAISE EXCEPTION 'request_capability_grant_v1 scope_id % not found', v_scope_id
        USING ERRCODE = '23503';
    END IF;
  END IF;

  SELECT id INTO v_existing_id
    FROM public.capability_grant_requests
   WHERE organization_id = v_org_id
     AND COALESCE(target_user_id, requested_by) = COALESCE(v_target_user, v_user_id)
     AND capability_key = v_capability_key
     AND scope_type = v_scope_type
     AND COALESCE(scope_id, '00000000-0000-0000-0000-000000000000'::uuid)
         = COALESCE(v_scope_id, '00000000-0000-0000-0000-000000000000'::uuid)
     AND status = 'pending'
   ORDER BY created_at DESC
   LIMIT 1;

  IF v_existing_id IS NOT NULL THEN
    SELECT jsonb_strip_nulls(jsonb_build_object(
      'id', r.id,
      'organization_id', r.organization_id,
      'requested_by', r.requested_by,
      'target_user_id', r.target_user_id,
      'capability_key', r.capability_key,
      'scope_type', r.scope_type,
      'scope_id', r.scope_id,
      'reason', r.reason,
      'duration_hours', NULLIF(r.metadata->>'duration_hours', '')::integer,
      'status', r.status,
      'correlation_id', r.correlation_id,
      'decision_log_id', r.decision_log_id,
      'created_at', r.created_at
    ))
      INTO v_readback
      FROM public.capability_grant_requests r
     WHERE r.id = v_existing_id;

    RETURN jsonb_build_object(
      'ok', true,
      'capability_grant_request_id', v_existing_id,
      'idempotent', true,
      'status', v_readback->>'status',
      'correlation_id', v_readback->>'correlation_id',
      'settings_resolution_id', v_readback->>'decision_log_id',
      'request_readback', v_readback
    );
  END IF;

  INSERT INTO public.capability_grant_requests (
    id, organization_id, requested_by, target_user_id,
    capability_key, scope_type, scope_id, reason, status,
    correlation_id, decision_log_id, settings_resolution_id, metadata
  ) VALUES (
    v_request_id, v_org_id, v_user_id, COALESCE(v_target_user, v_user_id),
    v_capability_key, v_scope_type, v_scope_id, v_reason, 'pending',
    v_correlation_id, v_decision_id, NULL,
    jsonb_strip_nulls(jsonb_build_object(
      'requested_via', 'request_capability_grant_v1',
      'requested_at', now(),
      'duration_hours', v_duration_hours
    ))
  );

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, decision_reason,
    performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_org_id, 'access_policy.request',
    'capability_grant_request', v_request_id,
    'request_capability_grant_v1', 'pending',
    jsonb_strip_nulls(jsonb_build_object(
      'capability_key', v_capability_key,
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'target_user_id', v_target_user,
      'duration_hours', v_duration_hours
    )),
    v_reason, 'request_capability_grant_v1', v_correlation_id_uuid
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_org_id, 'capability_grant_request.created',
    'capability_grant_request', v_request_id,
    jsonb_strip_nulls(jsonb_build_object(
      'capability_key', v_capability_key,
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'target_user_id', v_target_user,
      'duration_hours', v_duration_hours
    )),
    v_correlation_id_uuid, 'pending'
  );

  SELECT jsonb_strip_nulls(jsonb_build_object(
    'id', r.id,
    'organization_id', r.organization_id,
    'requested_by', r.requested_by,
    'target_user_id', r.target_user_id,
    'capability_key', r.capability_key,
    'scope_type', r.scope_type,
    'scope_id', r.scope_id,
    'reason', r.reason,
    'duration_hours', NULLIF(r.metadata->>'duration_hours', '')::integer,
    'status', r.status,
    'correlation_id', r.correlation_id,
    'decision_log_id', r.decision_log_id,
    'created_at', r.created_at
  ))
    INTO v_readback
    FROM public.capability_grant_requests r
   WHERE r.id = v_request_id;

  RETURN jsonb_build_object(
    'ok', true,
    'capability_grant_request_id', v_request_id,
    'idempotent', false,
    'status', v_readback->>'status',
    'correlation_id', v_readback->>'correlation_id',
    'settings_resolution_id', v_decision_id,
    'request_readback', v_readback
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.request_capability_grant_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.request_capability_grant_v1(jsonb) TO anon, authenticated, service_role;

-- Errors that printed another organization's id, or told its records from missing ones.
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
REVOKE ALL ON FUNCTION public.rbac_grant_role_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rbac_grant_role_v1(jsonb) TO anon, authenticated, service_role;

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
REVOKE ALL ON FUNCTION public.revoke_user_role_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.revoke_user_role_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.transition_ops_session_v1(p_input jsonb)
 RETURNS TABLE(ops_session_id uuid, updated boolean, status text, closed_at timestamp with time zone, session_version integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_org UUID := public.current_user_org_id();
  v_in JSONB := COALESCE(p_input, '{}'::jsonb);

  v_session_id UUID := NULL;
  v_to_status TEXT := NULL;
  v_idempotency TEXT := NULL;
  v_effective_at TIMESTAMPTZ := NULL;
  v_set_closed BOOLEAN := FALSE;
  v_actor_system TEXT := NULL;
  v_payload JSONB := '{}'::jsonb;

  v_before public.ops_sessions%ROWTYPE;
  v_new_version INT := NULL;
  v_event_id UUID := NULL;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'transition_ops_session_v1 requires an authenticated user';
  END IF;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'transition_ops_session_v1 could not resolve organization_id';
  END IF;

  IF NOT public.is_platform_user()
    AND public.current_user_scope_type() IS DISTINCT FROM 'tenant'
  THEN
    RAISE EXCEPTION 'transition_ops_session_v1 requires tenant scope' USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_permission_v1('tasks.complete', v_org) THEN
    RAISE EXCEPTION 'transition_ops_session_v1 requires tasks.complete permission' USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(v_in) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'transition_ops_session_v1 expects JSON object input' USING ERRCODE = '23514';
  END IF;

  BEGIN v_session_id := NULLIF(btrim(COALESCE(v_in->>'ops_session_id', v_in->>'session_id', '')), '')::uuid; EXCEPTION WHEN others THEN v_session_id := NULL; END;
  v_to_status := lower(NULLIF(btrim(COALESCE(v_in->>'to_status', '')), ''));
  v_idempotency := NULLIF(btrim(COALESCE(v_in->>'idempotency_key', '')), '');
  v_actor_system := NULLIF(btrim(COALESCE(v_in->>'actor_system', '')), '');
  v_payload := COALESCE(v_in->'payload', '{}'::jsonb);
  IF jsonb_typeof(v_payload) IS DISTINCT FROM 'object' THEN v_payload := '{}'::jsonb; END IF;

  BEGIN v_effective_at := NULLIF(btrim(COALESCE(v_in->>'effective_at', '')), '')::timestamptz; EXCEPTION WHEN others THEN v_effective_at := NULL; END;
  v_effective_at := COALESCE(v_effective_at, now());

  BEGIN v_set_closed := COALESCE((v_in->>'set_closed_at')::boolean, FALSE); EXCEPTION WHEN others THEN v_set_closed := FALSE; END;

  IF v_session_id IS NULL THEN
    RAISE EXCEPTION 'transition_ops_session_v1 requires ops_session_id' USING ERRCODE = '23514';
  END IF;
  IF v_to_status IS NULL THEN
    RAISE EXCEPTION 'transition_ops_session_v1 requires to_status' USING ERRCODE = '23514';
  END IF;
  IF v_idempotency IS NULL THEN
    RAISE EXCEPTION 'transition_ops_session_v1 requires idempotency_key' USING ERRCODE = '23514';
  END IF;

  -- Validate status via lookup (dynamic; no hardcoded enum).
  PERFORM 1
  FROM public.lookup_definitions ld
  JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
  WHERE ld.category = 'ops_session_status'
    AND lv.value = v_to_status
  LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'transition_ops_session_v1 invalid to_status: %', v_to_status USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_before
  FROM public.ops_sessions s
  WHERE s.id = v_session_id
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND OR v_before.organization_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'transition_ops_session_v1 ops_session not found: %', v_session_id USING ERRCODE = '23503';
  END IF;

  IF NOT public.is_platform_user() AND v_before.actor_user_id IS DISTINCT FROM v_user THEN
    RAISE EXCEPTION 'transition_ops_session_v1: actor_user mismatch (session actor %, current user %)', v_before.actor_user_id, v_user
      USING ERRCODE = '42501';
  END IF;

  -- Idempotency: replay existing event (no-op).
  PERFORM 1
  FROM public.ops_session_events e
  WHERE e.ops_session_id = v_session_id
    AND e.idempotency_key = v_idempotency
  LIMIT 1;
  IF FOUND THEN
    ops_session_id := v_before.id;
    status := v_before.status;
    closed_at := v_before.closed_at;
    session_version := v_before.version;
    updated := FALSE;
    RETURN NEXT;
    RETURN;
  END IF;

  v_new_version := v_before.version + 1;

  UPDATE public.ops_sessions s
     SET status = v_to_status,
         closed_at = CASE WHEN v_set_closed IS TRUE THEN COALESCE(s.closed_at, v_effective_at) ELSE s.closed_at END,
         version = v_new_version,
         updated_at = now()
   WHERE s.id = v_session_id;

  INSERT INTO public.ops_session_events (
    ops_session_id,
    organization_id,
    event_type,
    from_status,
    to_status,
    actor_user_id,
    actor_system,
    payload,
    idempotency_key,
    session_version,
    decision_log_id,
    settings_resolution_id,
    created_at
  )
  VALUES (
    v_session_id,
    v_org,
    'status_transition',
    v_before.status,
    v_to_status,
    v_user,
    COALESCE(v_actor_system, 'transition_ops_session_v1'),
    jsonb_strip_nulls(jsonb_build_object(
      'effective_at', v_effective_at,
      'set_closed_at', v_set_closed,
      'payload', v_payload
    )),
    v_idempotency,
    v_new_version,
    NULL,
    NULL,
    now()
  )
  RETURNING id INTO v_event_id;

  ops_session_id := v_session_id;
  status := v_to_status;
  closed_at := (SELECT s.closed_at FROM public.ops_sessions s WHERE s.id = v_session_id);
  session_version := v_new_version;
  updated := TRUE;

  PERFORM public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'ops',
    p_resource_type := 'ops_session',
    p_resource_id := v_session_id,
    p_decision_point := 'transition',
    p_decision_outcome := 'applied',
    p_performed_by_system := 'transition_ops_session_v1',
    p_correlation_id := public.current_correlation_id(),
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'ops_session_id', v_session_id,
      'from_status', v_before.status,
      'to_status', v_to_status,
      'effective_at', v_effective_at,
      'set_closed_at', v_set_closed,
      'idempotency_key', v_idempotency,
      'event_id', v_event_id
    )),
    p_decision_reason := NULL,
    p_settings_resolution_id := NULL
  );

  RETURN NEXT;
END;
$function$;
REVOKE ALL ON FUNCTION public.transition_ops_session_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transition_ops_session_v1(jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.plugin_set_binding_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_decision_id UUID := gen_random_uuid();
  v_version_id UUID;
  v_enabled BOOLEAN;
  v_scope_type TEXT;
  v_scope_id UUID;
  v_changed INTEGER;
  v_plugin public.integration_plugins%ROWTYPE;
  v_version public.integration_plugin_versions%ROWTYPE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'plugin_set_binding_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  BEGIN v_version_id := NULLIF(p_args->>'plugin_version_id', '')::UUID;
  EXCEPTION WHEN others THEN v_version_id := NULL; END;

  IF v_version_id IS NULL THEN
    RAISE EXCEPTION 'plugin_set_binding_v1 requires plugin_version_id'
      USING ERRCODE = '23502';
  END IF;

  IF (p_args->'enabled') IS NULL THEN
    RAISE EXCEPTION 'plugin_set_binding_v1 requires enabled boolean'
      USING ERRCODE = '23502';
  END IF;

  v_enabled := COALESCE((p_args->>'enabled')::BOOLEAN, NULL);
  IF v_enabled IS NULL THEN
    RAISE EXCEPTION 'plugin_set_binding_v1 enabled must be boolean'
      USING ERRCODE = '22023';
  END IF;

  v_scope_type := lower(NULLIF(btrim(COALESCE(p_args->>'scope_type', '')), ''));
  BEGIN v_scope_id := NULLIF(p_args->>'scope_id', '')::UUID;
  EXCEPTION WHEN others THEN v_scope_id := NULL; END;

  -- Resolve plugin for tenant isolation + capability check.
  SELECT * INTO v_version
    FROM public.integration_plugin_versions
   WHERE id = v_version_id
   LIMIT 1;
  IF v_version.id IS NULL THEN
    RAISE EXCEPTION 'plugin_set_binding_v1 plugin_version_id % not found', v_version_id
      USING ERRCODE = '23503';
  END IF;

  SELECT * INTO v_plugin
    FROM public.integration_plugins
   WHERE id = v_version.plugin_id
   LIMIT 1;
  IF v_plugin.id IS NULL THEN
    RAISE EXCEPTION 'plugin_set_binding_v1 plugin % not found', v_version.plugin_id
      USING ERRCODE = '23503';
  END IF;

  IF public.request_role_is_service_v1() IS NOT TRUE
     AND public.is_platform_user() IS NOT TRUE
     AND public.current_user_org_id() IS DISTINCT FROM v_plugin.organization_id THEN
    RAISE EXCEPTION 'plugin_set_binding_v1 plugin_version_id % not found', v_version_id
      USING ERRCODE = '23503';
  END IF;

  PERFORM public.assert_capability_v1('integration_plugins.activate', 'tenant', v_plugin.organization_id);

  -- Toggle bindings + linked runtime rows.
  v_changed := public.integration_plugin_set_binding_runtime_enabled_v1(
    v_version_id, v_enabled, v_scope_type, v_scope_id
  );

  -- Audit ledger.
  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_plugin.organization_id, 'integration_plugin.set_binding',
    'integration_plugin_version', v_version_id,
    'plugin_set_binding_v1',
    CASE WHEN v_enabled THEN 'binding_enabled' ELSE 'binding_disabled' END,
    jsonb_strip_nulls(jsonb_build_object(
      'plugin_id', v_plugin.id,
      'plugin_version_id', v_version_id,
      'enabled', v_enabled,
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'changed_count', v_changed
    )),
    'plugin_set_binding_v1',
    v_correlation_id::uuid
  );

  -- Domain event.
  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_plugin.organization_id,
    CASE WHEN v_enabled THEN 'integration_plugin.binding_enabled' ELSE 'integration_plugin.binding_disabled' END,
    'integration_plugin_version', v_version_id,
    jsonb_strip_nulls(jsonb_build_object(
      'plugin_id', v_plugin.id,
      'enabled', v_enabled,
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'changed_count', v_changed
    )),
    v_correlation_id::uuid, 'pending'
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'plugin_id', v_plugin.id,
    'plugin_version_id', v_version_id,
    'enabled', v_enabled,
    'changed_count', v_changed,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.plugin_set_binding_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.plugin_set_binding_v1(jsonb) TO anon, authenticated, service_role;

-- create_billing_invoice_v1 and create_support_case_v1 leave the client and sender check to these triggers.
CREATE OR REPLACE FUNCTION public.billing_invoices_enforce_org_match_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_client_org UUID;
  v_sender_org UUID;
  v_user_org UUID;
BEGIN
  IF NEW.organization_id IS NULL THEN
    RAISE EXCEPTION 'billing_invoices: organization_id is required' USING ERRCODE = '23502';
  END IF;

  SELECT c.organization_id INTO v_client_org
  FROM public.clients c
  WHERE c.id = NEW.client_id;

  IF v_client_org IS DISTINCT FROM NEW.organization_id THEN
    RAISE EXCEPTION 'billing_invoices: client % not found', NEW.client_id USING ERRCODE = '23503';
  END IF;


  IF NEW.sender_id IS NOT NULL THEN
    SELECT c.organization_id
      INTO v_sender_org
      FROM public.senders s
      JOIN public.clients c ON c.id = s.client_id
     WHERE s.id = NEW.sender_id;

    IF v_sender_org IS DISTINCT FROM NEW.organization_id THEN
      RAISE EXCEPTION 'billing_invoices: sender % not found', NEW.sender_id USING ERRCODE = '23503';
    END IF;

  END IF;

  IF NEW.created_by_user_id IS NOT NULL THEN
    SELECT u.organization_id INTO v_user_org
    FROM public.users u
    WHERE u.id = NEW.created_by_user_id;

    IF v_user_org IS NULL THEN
      RAISE EXCEPTION 'billing_invoices: user % not found', NEW.created_by_user_id USING ERRCODE = '23503';
    END IF;

    IF v_user_org IS DISTINCT FROM NEW.organization_id THEN
      RAISE EXCEPTION 'billing_invoices: organization mismatch (invoice org %, user org %)', NEW.organization_id, v_user_org
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.billing_invoices_enforce_org_match_v1() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.billing_invoices_enforce_org_match_v1() TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.support_cases_enforce_org_match_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_client_org UUID;
  v_sender_org UUID;
  v_user_org UUID;
BEGIN
  IF NEW.organization_id IS NULL THEN
    RAISE EXCEPTION 'support_cases: organization_id is required' USING ERRCODE = '23502';
  END IF;

  IF NEW.client_id IS NOT NULL THEN
    SELECT c.organization_id INTO v_client_org
    FROM public.clients c
    WHERE c.id = NEW.client_id;

    IF v_client_org IS DISTINCT FROM NEW.organization_id THEN
      RAISE EXCEPTION 'support_cases: client % not found', NEW.client_id USING ERRCODE = '23503';
    END IF;

  END IF;

  IF NEW.sender_id IS NOT NULL THEN
    SELECT c.organization_id
      INTO v_sender_org
      FROM public.senders s
      JOIN public.clients c ON c.id = s.client_id
     WHERE s.id = NEW.sender_id;

    IF v_sender_org IS DISTINCT FROM NEW.organization_id THEN
      RAISE EXCEPTION 'support_cases: sender % not found', NEW.sender_id USING ERRCODE = '23503';
    END IF;

  END IF;

  IF NEW.assigned_to IS NOT NULL THEN
    SELECT u.organization_id INTO v_user_org
    FROM public.users u
    WHERE u.id = NEW.assigned_to;

    IF v_user_org IS NULL THEN
      RAISE EXCEPTION 'support_cases: user % not found', NEW.assigned_to USING ERRCODE = '23503';
    END IF;

    IF v_user_org IS DISTINCT FROM NEW.organization_id THEN
      RAISE EXCEPTION 'support_cases: organization mismatch (case org %, user org %)', NEW.organization_id, v_user_org
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.support_cases_enforce_org_match_v1() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.support_cases_enforce_org_match_v1() TO anon, authenticated, service_role;

COMMIT;
