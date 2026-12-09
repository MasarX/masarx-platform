-- Record each dead FieldOps outbox entry a driver clears from the device (#2201).
-- Reuses decision_log, so the existing shipment timeline shows the record to tenant
-- operators with audit_log.read. Adds rows and functions only; no prior shape changes.
BEGIN;
SET LOCAL lock_timeout = '30s';

INSERT INTO public.lookup_definitions (category, description, owner_role, approval_policy, is_mutable)
VALUES ('fieldops_outbox_failure_reason', 'Why a FieldOps outbox entry stopped retrying before it was cleared.',
  'engineering', 'tier_1', FALSE)
ON CONFLICT (category) DO NOTHING;

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, status, metadata)
SELECT ld.id, v.value, v.label, v.description, 'active', '{}'::jsonb
FROM public.lookup_definitions ld
JOIN (VALUES
  ('fieldops_outbox_failure_reason', 'auth', 'Sign-in required', 'The server rejected the session.'),
  ('fieldops_outbox_failure_reason', 'permission', 'Not permitted', 'The server denied the action.'),
  ('fieldops_outbox_failure_reason', 'conflict', 'Conflict', 'The record changed before the action reached the server.'),
  ('fieldops_outbox_failure_reason', 'network', 'Network', 'The server could not be reached.'),
  ('fieldops_outbox_failure_reason', 'unknown', 'Other', 'The server returned another error.'),
  ('decision_category', 'fieldops_outbox_dead_cleared', 'FieldOps action dropped from device',
   'A driver cleared a FieldOps action that never reached the server.')
) AS v(category, value, label, description) ON v.category = ld.category
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

-- p_entry carries only references and codes: entry_id, kind, action_key, failure_reason,
-- queued_at, failed_at, shipment_id, route_stop_id, route_run_id and task_id. Unknown keys
-- are rejected so no action payload reaches the record.
CREATE OR REPLACE FUNCTION public.record_fieldops_dead_outbox_entry_v1(p_entry JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  c_uuid CONSTANT TEXT := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  v_actor UUID := auth.uid();
  v_org UUID := public.current_user_org_id();
  v_ref TEXT;
  v_entry_id TEXT;
  v_kind TEXT;
  v_action_key TEXT;
  v_reason TEXT;
  v_queued_at TIMESTAMPTZ;
  v_failed_at TIMESTAMPTZ;
  v_shipment UUID;
  v_stop UUID;
  v_run UUID;
  v_task UUID;
  v_task_type TEXT;
  v_task_resource UUID;
  v_stop_shipment UUID;
  v_stop_run UUID;
  v_resource_type TEXT;
  v_resource_id UUID;
  v_key UUID;
  v_decision_id UUID;
BEGIN
  -- Tenant member with an active account in the caller's own organization only.
  PERFORM public.fieldops_route_read_role_v1('driver', v_org, 'routes');

  IF jsonb_typeof(p_entry) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Dead outbox record requires an entry object' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_object_keys(p_entry) AS k(name)
    WHERE k.name NOT IN ('entry_id', 'kind', 'action_key', 'failure_reason', 'queued_at', 'failed_at',
                         'shipment_id', 'route_stop_id', 'route_run_id', 'task_id')
  ) THEN
    RAISE EXCEPTION 'Dead outbox record accepts only references and codes' USING ERRCODE = '22023';
  END IF;

  FOREACH v_ref IN ARRAY ARRAY['shipment_id', 'route_stop_id', 'route_run_id', 'task_id'] LOOP
    IF COALESCE(jsonb_typeof(p_entry->v_ref), 'null') <> 'null'
       AND (jsonb_typeof(p_entry->v_ref) <> 'string' OR p_entry->>v_ref !~ c_uuid) THEN
      RAISE EXCEPTION 'Dead outbox record % must be a UUID', v_ref USING ERRCODE = '22023';
    END IF;
  END LOOP;
  v_shipment := (p_entry->>'shipment_id')::UUID;
  v_stop := (p_entry->>'route_stop_id')::UUID;
  v_run := (p_entry->>'route_run_id')::UUID;
  v_task := (p_entry->>'task_id')::UUID;

  IF jsonb_typeof(p_entry->'entry_id') = 'string' THEN v_entry_id := p_entry->>'entry_id'; END IF;
  IF jsonb_typeof(p_entry->'kind') = 'string' THEN v_kind := p_entry->>'kind'; END IF;
  IF jsonb_typeof(p_entry->'failure_reason') = 'string' THEN v_reason := p_entry->>'failure_reason'; END IF;
  IF COALESCE(jsonb_typeof(p_entry->'action_key'), 'null') <> 'null' THEN
    IF jsonb_typeof(p_entry->'action_key') <> 'string'
       OR p_entry->>'action_key' !~ '^[a-z][a-z0-9_]{0,63}(\.[a-z][a-z0-9_]{0,63}){0,3}$' THEN
      RAISE EXCEPTION 'Dead outbox record action_key is invalid' USING ERRCODE = '22023';
    END IF;
    v_action_key := p_entry->>'action_key';
  END IF;

  IF v_entry_id IS NULL OR length(v_entry_id) NOT BETWEEN 1 AND 512 OR v_entry_id ~ '[[:cntrl:]]'
     OR v_kind IS NULL OR v_kind !~ '^[a-z][a-z0-9_-]{0,99}$' OR v_kind = 'record_fieldops_dead_outbox_entry_v1'
     OR v_reason IS NULL OR NOT EXISTS (
       SELECT 1
       FROM public.lookup_definitions ld
       JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
       WHERE ld.category = 'fieldops_outbox_failure_reason' AND lv.value = v_reason AND lv.status = 'active'
         AND lv.organization_id IS NULL
         AND (lv.effective_from IS NULL OR lv.effective_from <= now())
         AND (lv.effective_until IS NULL OR lv.effective_until > now())
     )
     OR jsonb_typeof(p_entry->'queued_at') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_entry->'failed_at') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'Dead outbox record requires entry_id, kind, failure_reason, queued_at and failed_at'
      USING ERRCODE = '22023';
  END IF;

  BEGIN
    v_queued_at := (p_entry->>'queued_at')::TIMESTAMPTZ;
    v_failed_at := (p_entry->>'failed_at')::TIMESTAMPTZ;
  EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_text_representation THEN
    RAISE EXCEPTION 'Dead outbox record times must be ISO timestamps' USING ERRCODE = '22023';
  END;

  -- Deny by default: the entry must point at work assigned to the caller in this tenant.
  IF v_task IS NOT NULL THEN
    SELECT t.resource_type, t.resource_id INTO v_task_type, v_task_resource
    FROM public.tasks t
    WHERE t.id = v_task AND t.organization_id = v_org;
    IF NOT FOUND OR v_task_type IS DISTINCT FROM 'route_stop' OR v_task_resource IS NULL
       OR (v_stop IS NOT NULL AND v_stop <> v_task_resource) THEN
      RAISE EXCEPTION 'Dead outbox record must reference work assigned to the caller' USING ERRCODE = '42501';
    END IF;
    v_stop := v_task_resource;
  END IF;

  IF v_stop IS NOT NULL THEN
    SELECT rs.shipment_id, rs.route_run_id INTO v_stop_shipment, v_stop_run
    FROM public.route_stops rs
    JOIN public.route_runs rr ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
    WHERE rs.id = v_stop AND rs.organization_id = v_org AND rr.driver_user_id = v_actor;
    IF NOT FOUND OR (v_shipment IS NOT NULL AND v_shipment IS DISTINCT FROM v_stop_shipment)
       OR (v_run IS NOT NULL AND v_run <> v_stop_run) THEN
      RAISE EXCEPTION 'Dead outbox record must reference work assigned to the caller' USING ERRCODE = '42501';
    END IF;
    v_shipment := v_stop_shipment;
    v_run := v_stop_run;
  ELSIF v_shipment IS NOT NULL THEN
    SELECT rs.id, rs.route_run_id INTO v_stop, v_stop_run
    FROM public.route_stops rs
    JOIN public.route_runs rr ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
    WHERE rs.shipment_id = v_shipment AND rs.organization_id = v_org AND rr.driver_user_id = v_actor
      AND (v_run IS NULL OR rs.route_run_id = v_run)
    ORDER BY rr.created_at DESC, rs.id
    LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Dead outbox record must reference work assigned to the caller' USING ERRCODE = '42501';
    END IF;
    v_run := v_stop_run;
  ELSIF v_run IS NOT NULL THEN
    PERFORM 1 FROM public.route_runs rr
    WHERE rr.id = v_run AND rr.organization_id = v_org AND rr.driver_user_id = v_actor;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Dead outbox record must reference work assigned to the caller' USING ERRCODE = '42501';
    END IF;
  ELSE
    RAISE EXCEPTION 'Dead outbox record must reference work assigned to the caller' USING ERRCODE = '42501';
  END IF;

  IF v_shipment IS NOT NULL THEN
    v_resource_type := 'shipment';
    v_resource_id := v_shipment;
  ELSE
    v_resource_type := 'route_run';
    v_resource_id := v_run;
  END IF;

  -- One record per caller, tenant and device entry id, also under concurrent retries.
  v_key := md5(concat_ws(':', 'fieldops_outbox_dead_cleared', v_org, v_actor, v_entry_id))::UUID;
  PERFORM pg_advisory_xact_lock(hashtextextended(v_key::TEXT, 0));

  SELECT dl.id INTO v_decision_id
  FROM public.decision_log dl
  WHERE dl.resource_type = v_resource_type AND dl.resource_id = v_resource_id
    AND dl.organization_id = v_org AND dl.decision_category = 'fieldops_outbox_dead_cleared'
    AND dl.correlation_id = v_key
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object('decision_log_id', v_decision_id, 'recorded', FALSE,
      'resource_type', v_resource_type, 'resource_id', v_resource_id);
  END IF;

  v_decision_id := public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'fieldops_outbox_dead_cleared',
    p_resource_type := v_resource_type,
    p_resource_id := v_resource_id,
    p_decision_point := 'outbox_dead_entry_cleared',
    p_decision_outcome := 'dropped',
    p_performed_by_system := 'fieldops_mobile',
    p_correlation_id := v_key,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'actor_user_id', v_actor,
      'kind', v_kind,
      'action_key', v_action_key,
      'failure_reason', v_reason,
      'queued_at', v_queued_at,
      'failed_at', v_failed_at,
      'shipment_id', v_shipment,
      'route_stop_id', v_stop,
      'route_run_id', v_run
    )),
    p_decision_reason := v_reason
  );

  RETURN jsonb_build_object('decision_log_id', v_decision_id, 'recorded', TRUE,
    'resource_type', v_resource_type, 'resource_id', v_resource_id);
END;
$function$;

REVOKE ALL ON FUNCTION public.record_fieldops_dead_outbox_entry_v1(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_fieldops_dead_outbox_entry_v1(JSONB) TO authenticated;

CREATE OR REPLACE FUNCTION api.record_fieldops_dead_outbox_entry_v1(p_entry JSONB)
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.record_fieldops_dead_outbox_entry_v1(p_entry);
$function$;

REVOKE ALL ON FUNCTION api.record_fieldops_dead_outbox_entry_v1(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.record_fieldops_dead_outbox_entry_v1(JSONB) TO authenticated;

COMMIT;
