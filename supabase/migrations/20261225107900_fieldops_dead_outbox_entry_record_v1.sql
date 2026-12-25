-- FieldOps drop requests are backed by a rejection from the canonical RPC.
BEGIN;
SET LOCAL lock_timeout = '30s';

CREATE TABLE public.fieldops_outbox_rejections (
  id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  organization_id UUID NOT NULL,
  actor_id UUID NOT NULL,
  device_id UUID NOT NULL,
  session_id UUID NOT NULL,
  entry_hash BYTEA NOT NULL,
  action_kind TEXT NOT NULL,
  failure_reason TEXT NOT NULL,
  error_code TEXT NOT NULL,
  shipment_id UUID,
  route_run_id UUID NOT NULL,
  queued_at TIMESTAMPTZ NOT NULL,
  failed_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  discard_accepted_at TIMESTAMPTZ,
  PRIMARY KEY (organization_id, actor_id, device_id, entry_hash),
  CHECK (isfinite(queued_at) AND isfinite(failed_at) AND queued_at <= failed_at),
  CHECK (discard_accepted_at IS NULL OR discard_accepted_at >= failed_at)
);
ALTER TABLE public.fieldops_outbox_rejections ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.fieldops_outbox_rejections FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY fieldops_outbox_rejections_internal ON public.fieldops_outbox_rejections
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
INSERT INTO public.table_contracts (
  table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes
)
VALUES (
  'public', 'fieldops_outbox_rejections', FALSE, FALSE, FALSE,
  'Server refusals of FieldOps outbox entries and their accepted discards. Rows expire after 30 days.'
);

CREATE INDEX fieldops_outbox_rejections_expiry_idx ON public.fieldops_outbox_rejections (expires_at);
CREATE INDEX fieldops_outbox_rejections_shipment_idx
  ON public.fieldops_outbox_rejections (organization_id, shipment_id)
  WHERE discard_accepted_at IS NOT NULL AND shipment_id IS NOT NULL;
CREATE INDEX fieldops_outbox_rejections_run_idx
  ON public.fieldops_outbox_rejections (organization_id, route_run_id)
  WHERE discard_accepted_at IS NOT NULL AND shipment_id IS NULL;

-- This identifiable operational log uses the audit log's 30-day active window,
-- with no partition archive. The privacy schedule governs backup expiry.
SELECT cron.schedule(
  'fieldops_outbox_rejections_purge_hourly',
  '27 * * * *',
  'DELETE FROM public.fieldops_outbox_rejections WHERE expires_at <= statement_timestamp()'
);

CREATE FUNCTION public.fieldops_outbox_device_eligible_v1(p_device_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, pg_temp
AS $function$
  SELECT public.current_user_scope_type() = 'tenant' AND EXISTS (
    SELECT 1
    FROM public.user_devices d
    JOIN public.users u
      ON u.id = d.user_id AND u.organization_id = d.organization_id AND u.status = 'active'
    JOIN public.rbac_user_role_assignments a
      ON a.organization_id = d.organization_id AND a.user_id = d.user_id AND a.revoked_at IS NULL
    JOIN public.rbac_roles r ON r.id = a.role_id AND r.organization_id = a.organization_id AND r.is_active
    WHERE d.id = p_device_id
      AND d.organization_id = public.current_user_org_id()
      AND d.user_id = auth.uid()
      AND d.revoked_at IS NULL
      AND (d.active_role_id IS NULL OR d.active_role_id = r.id)
      AND lower(COALESCE(NULLIF(r.metadata->>'mobile_v2_role', ''), r.key)) IN ('driver', 'rider')
      AND (NOT (auth.jwt() ? 'organization_id') OR lower(auth.jwt()->>'organization_id') = d.organization_id::TEXT)
  );
$function$;
REVOKE ALL ON FUNCTION public.fieldops_outbox_device_eligible_v1(UUID)
  FROM PUBLIC, anon, authenticated, service_role;

-- The fixed dispatch list calls the same API functions as ordinary FieldOps sync.
-- Only the server can save a rejection, after the command's subtransaction rolls back.
CREATE FUNCTION public.execute_fieldops_outbox_entry_v1(
  p_device_id UUID, p_entry_id TEXT, p_queued_at TIMESTAMPTZ, p_rpc TEXT, p_args JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_actor UUID := auth.uid();
  v_session UUID := NULLIF(auth.jwt()->>'session_id', '')::UUID;
  v_hash BYTEA;
  v_previous public.fieldops_outbox_rejections%ROWTYPE;
  v_input JSONB;
  v_kind TEXT;
  v_run UUID;
  v_stop UUID;
  v_shipment UUID;
  v_task UUID;
  v_command TEXT;
  v_resource RECORD;
  v_result JSONB;
  v_code TEXT;
  v_message TEXT;
  v_context TEXT;
  v_reason TEXT;
  v_failed_at TIMESTAMPTZ;
BEGIN
  IF v_session IS NULL OR NOT COALESCE(public.fieldops_outbox_device_eligible_v1(p_device_id), FALSE) THEN
    -- The client can still use the original RPC and its own eligibility rules.
    RETURN jsonb_build_object('state', 'untracked');
  END IF;
  IF p_entry_id IS NULL OR length(p_entry_id) NOT BETWEEN 1 AND 512
     -- A device clock can run slightly ahead of the server.
     OR p_queued_at IS NULL OR NOT isfinite(p_queued_at) OR p_queued_at > statement_timestamp() + INTERVAL '15 minutes'
     OR jsonb_typeof(p_args) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid FieldOps outbox attempt metadata' USING ERRCODE = '22023';
  END IF;
  -- A route departure reuses its entry ID after a clear. The queue time identifies this enqueue.
  v_hash := digest(concat_ws('|', p_entry_id, extract(epoch FROM p_queued_at)::TEXT), 'sha256');
  PERFORM pg_advisory_xact_lock(hashtextextended(concat_ws(':', v_org, v_actor, p_device_id, encode(v_hash, 'hex')), 0));
  SELECT * INTO v_previous FROM public.fieldops_outbox_rejections
  WHERE organization_id = v_org AND actor_id = v_actor AND device_id = p_device_id AND entry_hash = v_hash;
  IF FOUND THEN
    IF v_previous.session_id <> v_session OR v_previous.expires_at <= statement_timestamp() THEN
      RAISE EXCEPTION 'FieldOps outbox rejection is unavailable for this session' USING ERRCODE = '42501';
    END IF;
    RETURN jsonb_build_object('state', 'rejected', 'error', jsonb_build_object('code', v_previous.error_code));
  END IF;

  CASE p_rpc
    WHEN 'submit_fieldops_proof_v1' THEN
      IF p_args - ARRAY['p_stop_id', 'p_outcome', 'p_evidence', 'p_idempotency_key'] <> '{}'::jsonb THEN
        RETURN jsonb_build_object('state', 'untracked');
      END IF;
      v_kind := 'delivery_proof';
      v_stop := (p_args->>'p_stop_id')::UUID;
    WHEN 'record_scan_event_v1' THEN
      IF p_args - 'p_scan' <> '{}'::jsonb THEN
        RETURN jsonb_build_object('state', 'untracked');
      END IF;
      v_input := p_args->'p_scan';
      IF (v_input->>'device_id')::UUID IS DISTINCT FROM p_device_id THEN
        RETURN jsonb_build_object('state', 'untracked');
      END IF;
      v_kind := 'parcel_scan';
      v_stop := (v_input->>'route_stop_id')::UUID;
      v_run := (v_input->>'route_run_id')::UUID;
      v_shipment := (v_input->>'shipment_id')::UUID;
    WHEN 'ui_confirm_route_run_departure_v1', 'ui_record_route_load_action_v1' THEN
      IF p_args - 'p_input' <> '{}'::jsonb THEN
        RETURN jsonb_build_object('state', 'untracked');
      END IF;
      v_input := p_args->'p_input';
      v_kind := CASE p_rpc WHEN 'ui_confirm_route_run_departure_v1' THEN 'route_departure' ELSE 'route_load' END;
      v_run := (v_input->>'route_run_id')::UUID;
      v_stop := (v_input->>'route_stop_id')::UUID;
      v_task := (v_input->>'task_id')::UUID;
    WHEN 'ui_execute_command_v1', 'ui_report_route_stop_incident_v1' THEN
      IF p_args - ARRAY['p_action_key', 'p_resource_key', 'p_selection_ids', 'p_selection_id',
                        'p_selection_count', 'p_params'] <> '{}'::jsonb
         OR p_args->>'p_resource_key' IS DISTINCT FROM 'tasks'
         OR (p_args->'p_selection_ids' IS NOT NULL AND p_args->'p_selection_ids' <> 'null'::jsonb
           AND p_args->'p_selection_ids' <> jsonb_build_array(p_args->>'p_selection_id'))
         OR COALESCE((p_args->>'p_selection_count')::INTEGER, 1) <> 1 THEN
        RETURN jsonb_build_object('state', 'untracked');
      END IF;
      v_task := (p_args->>'p_selection_id')::UUID;
      v_command := p_args->>'p_action_key';
      v_kind := CASE
        WHEN p_rpc = 'ui_report_route_stop_incident_v1' AND v_command = 'tasks.report_incident' THEN 'stop_incident'
        WHEN p_rpc = 'ui_execute_command_v1' AND v_command = 'tasks.complete' THEN 'task_completion'
        WHEN p_rpc = 'ui_execute_command_v1' AND v_command = 'tasks.exception' THEN 'task_exception'
      END;
      IF v_task IS NULL OR v_kind IS NULL THEN
        RETURN jsonb_build_object('state', 'untracked');
      END IF;
    ELSE
      RAISE EXCEPTION 'Unsupported FieldOps outbox action' USING ERRCODE = '22023';
  END CASE;

  IF v_task IS NOT NULL THEN
    SELECT resource_id INTO v_resource FROM public.tasks
    WHERE id = v_task AND organization_id = v_org AND resource_type = 'route_stop'
      AND (assigned_to IS NULL OR assigned_to = v_actor);
    IF NOT FOUND OR (v_stop IS NOT NULL AND v_stop IS DISTINCT FROM v_resource.resource_id) THEN
      RETURN jsonb_build_object('state', 'untracked');
    END IF;
    v_stop := v_resource.resource_id;
  END IF;

  IF v_stop IS NOT NULL OR v_shipment IS NOT NULL THEN
    SELECT rs.route_run_id, rs.shipment_id INTO v_resource
    FROM public.route_stops rs
    JOIN public.route_runs rr ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
    WHERE rs.organization_id = v_org AND rr.driver_user_id = v_actor
      AND (v_stop IS NULL OR rs.id = v_stop)
      AND (v_run IS NULL OR rs.route_run_id = v_run)
      AND (v_shipment IS NULL OR rs.shipment_id = v_shipment)
    ORDER BY rs.created_at DESC, rs.id DESC LIMIT 1;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('state', 'untracked');
    END IF;
    v_run := v_resource.route_run_id;
    v_shipment := v_resource.shipment_id;
  ELSIF v_run IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.route_runs rr
    WHERE rr.id = v_run AND rr.organization_id = v_org AND rr.driver_user_id = v_actor
  ) THEN
    RETURN jsonb_build_object('state', 'untracked');
  END IF;

  BEGIN
    CASE p_rpc
      WHEN 'submit_fieldops_proof_v1' THEN
        v_result := api.submit_fieldops_proof_v1(v_stop, p_args->>'p_outcome',
          COALESCE(p_args->'p_evidence', '{}'::jsonb), (p_args->>'p_idempotency_key')::UUID);
      WHEN 'record_scan_event_v1' THEN
        -- Return the row set as PostgREST does.
        SELECT jsonb_agg(to_jsonb(scan)) INTO v_result FROM api.record_scan_event_v1(v_input) scan;
      WHEN 'ui_confirm_route_run_departure_v1' THEN
        v_result := api.ui_confirm_route_run_departure_v1(v_input);
      WHEN 'ui_record_route_load_action_v1' THEN
        v_result := api.ui_record_route_load_action_v1(v_input);
      WHEN 'ui_report_route_stop_incident_v1' THEN
        v_result := api.ui_report_route_stop_incident_v1(v_command, 'tasks', ARRAY[v_task::TEXT],
          v_task::TEXT, 1, COALESCE(p_args->'p_params', '{}'::jsonb));
      ELSE
        v_result := api.ui_execute_command_v1(v_command, 'tasks', ARRAY[v_task::TEXT],
          v_task::TEXT, 1, COALESCE(p_args->'p_params', '{}'::jsonb));
    END CASE;
    IF v_result->'ok' = 'false'::jsonb THEN
      -- Roll back writes in a command that returned a rejection as data.
      RAISE EXCEPTION 'FieldOps action rejected' USING ERRCODE = 'ZX001';
    END IF;
    RETURN jsonb_build_object('state', 'accepted', 'result', v_result);
  EXCEPTION
    WHEN data_exception OR integrity_constraint_violation OR insufficient_privilege OR raise_exception OR SQLSTATE 'ZX001' THEN
      GET STACKED DIAGNOSTICS v_context = PG_EXCEPTION_CONTEXT;
      v_failed_at := clock_timestamp();
      v_code := CASE WHEN SQLSTATE = 'ZX001' THEN 'command_rejected' ELSE SQLSTATE END;
      -- A refusal is raised by a command. Errors from the database engine are processing failures.
      v_reason := CASE
        WHEN split_part(COALESCE(v_context, ''), E'\n', 1) !~ ' at RAISE$' THEN 'processing_error'
        WHEN v_code = '42501' THEN 'permission'
        WHEN v_code = '23505' THEN 'conflict'
        ELSE 'rejected'
      END;
      v_message := CASE WHEN SQLSTATE = 'ZX001' THEN v_result #>> '{error,message}' ELSE SQLERRM END;
  END;

  INSERT INTO public.fieldops_outbox_rejections
    (organization_id, actor_id, device_id, session_id, entry_hash, action_kind, failure_reason,
     error_code, shipment_id, route_run_id, queued_at, failed_at, expires_at)
  VALUES (v_org, v_actor, p_device_id, v_session, v_hash, v_kind,
    v_reason, v_code, v_shipment, v_run, LEAST(p_queued_at, v_failed_at), v_failed_at, v_failed_at + INTERVAL '30 days');
  RETURN jsonb_build_object('state', 'rejected', 'error', jsonb_build_object('code', v_code, 'message', v_message));
END;
$function$;
REVOKE ALL ON FUNCTION public.execute_fieldops_outbox_entry_v1(UUID, TEXT, TIMESTAMPTZ, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.execute_fieldops_outbox_entry_v1(UUID, TEXT, TIMESTAMPTZ, TEXT, JSONB)
  TO authenticated;

CREATE FUNCTION api.execute_fieldops_outbox_entry_v1(
  p_device_id UUID, p_entry_id TEXT, p_queued_at TIMESTAMPTZ, p_rpc TEXT, p_args JSONB
)
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, pg_temp
AS $function$
  SELECT public.execute_fieldops_outbox_entry_v1(p_device_id, p_entry_id, p_queued_at, p_rpc, p_args);
$function$;
REVOKE ALL ON FUNCTION api.execute_fieldops_outbox_entry_v1(UUID, TEXT, TIMESTAMPTZ, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.execute_fieldops_outbox_entry_v1(UUID, TEXT, TIMESTAMPTZ, TEXT, JSONB)
  TO authenticated;

CREATE FUNCTION public.record_fieldops_dead_outbox_entry_v1(p_entry JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_actor UUID := auth.uid();
  v_session UUID := NULLIF(auth.jwt()->>'session_id', '')::UUID;
  v_device UUID;
  v_report_id UUID;
BEGIN
  IF jsonb_typeof(p_entry) IS DISTINCT FROM 'object'
     OR p_entry - ARRAY['device_id', 'entry_id', 'queued_at'] <> '{}'::jsonb
     OR jsonb_typeof(p_entry->'device_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_entry->'entry_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_entry->'queued_at') IS DISTINCT FROM 'string'
     OR length(p_entry->>'entry_id') NOT BETWEEN 1 AND 512 THEN
    RAISE EXCEPTION 'Dead outbox report requires a device, an entry identity and its queue time' USING ERRCODE = '22023';
  END IF;
  v_device := (p_entry->>'device_id')::UUID;
  IF v_session IS NULL OR NOT COALESCE(public.fieldops_outbox_device_eligible_v1(v_device), FALSE) THEN
    RAISE EXCEPTION 'Dead outbox report requires an active FieldOps device and role' USING ERRCODE = '42501';
  END IF;

  -- Lock the original server rejection by identity alone. Route and task assignment may have changed.
  SELECT id INTO v_report_id
  FROM public.fieldops_outbox_rejections
  WHERE organization_id = v_org AND actor_id = v_actor AND device_id = v_device AND session_id = v_session
    AND entry_hash = digest(concat_ws('|', p_entry->>'entry_id',
      extract(epoch FROM (p_entry->>'queued_at')::TIMESTAMPTZ)::TEXT), 'sha256')
    AND expires_at > statement_timestamp()
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No matching server rejection for this device entry' USING ERRCODE = '42501';
  END IF;

  UPDATE public.fieldops_outbox_rejections SET discard_accepted_at = clock_timestamp()
  WHERE id = v_report_id AND discard_accepted_at IS NULL;
  RETURN jsonb_build_object('status', 'accepted', 'report_id', v_report_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.record_fieldops_dead_outbox_entry_v1(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_fieldops_dead_outbox_entry_v1(JSONB) TO authenticated;

CREATE FUNCTION api.record_fieldops_dead_outbox_entry_v1(p_entry JSONB)
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, pg_temp
AS $function$
  SELECT public.record_fieldops_dead_outbox_entry_v1(p_entry);
$function$;
REVOKE ALL ON FUNCTION api.record_fieldops_dead_outbox_entry_v1(JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.record_fieldops_dead_outbox_entry_v1(JSONB) TO authenticated;

CREATE OR REPLACE FUNCTION public.ui_get_shipment_timeline_v1(
  p_shipment_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
SET row_security = on
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_can_read_shipments BOOLEAN := FALSE;
  v_can_read_executor_timeline BOOLEAN := FALSE;
  v_can_read_audit_log BOOLEAN := FALSE;
  v_can_read_requests BOOLEAN := FALSE;
  v_shipment public.shipments%ROWTYPE;
  v_correlation_ids UUID[] := ARRAY[]::uuid[];
  v_events JSONB := '[]'::jsonb;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'ui_get_shipment_timeline_v1 requires authenticated user';
  END IF;
  IF p_shipment_id IS NULL THEN
    RAISE EXCEPTION 'ui_get_shipment_timeline_v1 requires shipment_id';
  END IF;

  IF v_scope_type = 'tenant' AND v_scope_id IS NULL THEN
    v_scope_id := public.current_user_org_id();
  END IF;

  v_can_read_shipments := public.user_has_capability_v1('shipments.read', v_scope_type, v_scope_id);
  IF COALESCE(v_can_read_shipments, FALSE) IS DISTINCT FROM TRUE THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.route_stops_visible_v1 rs
      WHERE rs.shipment_id = p_shipment_id
    )
      INTO v_can_read_executor_timeline;
  END IF;

  IF COALESCE(v_can_read_shipments, FALSE) IS DISTINCT FROM TRUE
     AND COALESCE(v_can_read_executor_timeline, FALSE) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'Capability denied: shipments.read' USING ERRCODE = '42501';
  END IF;

  v_can_read_audit_log := public.user_has_capability_v1('audit_log.read', v_scope_type, v_scope_id);
  v_can_read_requests := public.user_has_capability_v1('requests.read', v_scope_type, v_scope_id);

  SELECT s.*
    INTO v_shipment
    FROM public.shipments s
   WHERE s.id = p_shipment_id
     AND (
       public.is_platform_user()
       OR (
         COALESCE(v_can_read_shipments, FALSE) IS TRUE
         AND (
           (
             public.current_user_scope_type() = 'tenant'
             AND s.organization_id = public.current_user_org_id()
           )
           OR (
             public.current_user_scope_type() = 'client'
             AND s.client_id = public.current_user_client_id()
           )
           OR (
             public.current_user_scope_type() = 'sender'
             AND s.sender_id = public.current_user_sender_id()
           )
         )
       )
       OR (
         COALESCE(v_can_read_executor_timeline, FALSE) IS TRUE
         AND EXISTS (
           SELECT 1
           FROM public.route_stops_visible_v1 rs
           WHERE rs.shipment_id = s.id
         )
       )
     )
   LIMIT 1;

  IF v_shipment.id IS NULL THEN
    RAISE EXCEPTION 'Shipment % not found or inaccessible', p_shipment_id;
  END IF;

  SELECT COALESCE(array_agg(DISTINCT wr.triggered_by_request_id), ARRAY[]::uuid[])
    INTO v_correlation_ids
    FROM public.workflow_runs wr
   WHERE wr.triggered_by_request_id IS NOT NULL
     AND (
       wr.context->>'shipment_id' = v_shipment.id::text
       OR wr.context->'shipment'->>'id' = v_shipment.id::text
       OR wr.context->'transformed_payload'->>'shipment_id' = v_shipment.id::text
     );

  SELECT COALESCE(jsonb_agg(to_jsonb(timeline_row) ORDER BY timeline_row.event_time DESC), '[]'::jsonb)
    INTO v_events
    FROM (
      SELECT
        sa.id AS event_id,
        'shipment_action'::text AS event_source,
        sa.action_type AS event_type,
        COALESCE(
          public.shipment_timeline_public_text_v1(sa.canonical_status),
          public.shipment_timeline_public_text_v1(sa.investigation_status),
          public.shipment_timeline_public_text_v1(sa.action_category)
        ) AS status,
        sa.timestamp AS event_time,
        NULL::uuid AS correlation_id,
        public.shipment_timeline_operator_summary_v1(
          'shipment_action',
          COALESCE(
            NULLIF(sa.delivery_attempt_reason, ''),
            NULLIF(sa.dispatch_exception_reason, ''),
            NULLIF(sa.notes, ''),
            NULLIF(sa.resolution, ''),
            NULLIF(sa.root_cause, ''),
            NULLIF(sa.canonical_status, ''),
            NULLIF(sa.action_category, '')
          ),
          NULL,
          NULL,
          sa.action_type
        ) AS summary,
        COALESCE(sa.performed_by_system, sa.performed_by_user_id::text) AS actor,
        jsonb_strip_nulls(jsonb_build_object(
          'action_category', public.shipment_timeline_public_text_v1(sa.action_category),
          'canonical_status', public.shipment_timeline_public_text_v1(sa.canonical_status),
          'location_type', sa.location_type,
          'requires_investigation', sa.requires_investigation,
          'investigation_status', public.shipment_timeline_public_text_v1(sa.investigation_status),
          'root_cause', public.shipment_timeline_public_text_v1(sa.root_cause),
          'resolution', public.shipment_timeline_public_text_v1(sa.resolution),
          'notes', public.shipment_timeline_public_text_v1(sa.notes),
          'policy_gap', CASE
            WHEN public.shipment_timeline_policy_gap_v1(sa.canonical_status)
              OR public.shipment_timeline_policy_gap_v1(sa.action_category)
              OR public.shipment_timeline_policy_gap_v1(sa.notes)
              OR public.shipment_timeline_policy_gap_v1(sa.root_cause)
              OR public.shipment_timeline_policy_gap_v1(sa.resolution)
            THEN TRUE
            ELSE NULL
          END,
          'delivery_attempt_outcome', sa.delivery_attempt_outcome,
          'delivery_attempt_reason', sa.delivery_attempt_reason,
          'dispatch_exception_reason', sa.dispatch_exception_reason,
          'delivery_attempt_ndr_action', sa.delivery_attempt_ndr_action,
          'delivery_attempt_count', sa.delivery_attempt_count,
          'delivery_attempt_eligible', sa.delivery_attempt_eligible,
          'delivery_attempted_at', sa.delivery_attempted_at,
          'route_stop_outcome', sa.route_stop_outcome
        )) AS metadata
      FROM public.shipment_actions sa
      WHERE sa.shipment_id = v_shipment.id

      UNION ALL

      SELECT
        dl.id AS event_id,
        'decision_log'::text AS event_source,
        dl.decision_category AS event_type,
        dl.decision_outcome AS status,
        dl.timestamp AS event_time,
        dl.correlation_id,
        public.shipment_timeline_operator_summary_v1(
          'decision_log',
          COALESCE(
            NULLIF(dl.decision_reason, ''),
            NULLIF(dl.decision_point, ''),
            NULLIF(dl.decision_category, '')
          ),
          NULL,
          NULL,
          dl.decision_category
        ) AS summary,
        dl.performed_by_system AS actor,
        jsonb_strip_nulls(jsonb_build_object(
          'decision_point', public.shipment_timeline_public_text_v1(dl.decision_point),
          'decision_reason', public.shipment_timeline_public_text_v1(dl.decision_reason),
          'policy_gap', CASE
            WHEN public.shipment_timeline_policy_gap_v1(dl.decision_point)
              OR public.shipment_timeline_policy_gap_v1(dl.decision_reason)
            THEN TRUE
            ELSE NULL
          END,
          'settings_resolution_id', dl.settings_resolution_id
        )) AS metadata
      FROM public.decision_log dl
      WHERE v_can_read_audit_log
        AND dl.organization_id = v_shipment.organization_id
        AND (
          (
            dl.resource_type = 'shipment'
            AND dl.resource_id = v_shipment.id
          )
          OR dl.correlation_id = ANY(v_correlation_ids)
        )

      UNION ALL

      SELECT
        rejection.id,
        'fieldops_outbox'::TEXT,
        'fieldops_outbox_discard_accepted'::TEXT,
        'discard_requested'::TEXT,
        rejection.discard_accepted_at,
        NULL::UUID,
        format('%s (%s). Queued on device %s UTC. Rejected by server %s UTC.',
          replace(rejection.action_kind, '_', ' '), rejection.failure_reason,
          to_char(rejection.queued_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'),
          to_char(rejection.failed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
        'fieldops_mobile'::TEXT,
        jsonb_build_object(
          'action_kind', rejection.action_kind,
          'failure_reason', rejection.failure_reason,
          'device_queued_at', rejection.queued_at,
          'server_rejected_at', rejection.failed_at
        )
      FROM public.fieldops_outbox_rejections rejection
      WHERE v_can_read_audit_log
        AND rejection.organization_id = v_shipment.organization_id
        AND rejection.discard_accepted_at IS NOT NULL
        AND rejection.expires_at > statement_timestamp()
        AND (
          rejection.shipment_id = v_shipment.id
          OR (rejection.shipment_id IS NULL AND EXISTS (
            SELECT 1 FROM public.route_stops rs
            WHERE rs.organization_id = v_shipment.organization_id AND rs.shipment_id = v_shipment.id
              AND rs.route_run_id = rejection.route_run_id
          ))
        )

      UNION ALL

      SELECT
        de.id AS event_id,
        'domain_event'::text AS event_source,
        de.event_type,
        de.status,
        de.created_at AS event_time,
        de.correlation_id,
        public.shipment_timeline_operator_summary_v1(
          'domain_event',
          COALESCE(NULLIF(de.error_reason, ''), NULLIF(de.event_type, '')),
          NULL,
          NULL,
          de.event_type
        ) AS summary,
        NULL::text AS actor,
        jsonb_strip_nulls(jsonb_build_object(
          'workflow_run_id', de.workflow_run_id,
          'processed_at', de.processed_at,
          'error_reason', public.shipment_timeline_public_text_v1(de.error_reason),
          'policy_gap', CASE
            WHEN public.shipment_timeline_policy_gap_v1(de.error_reason) THEN TRUE
            ELSE NULL
          END
        )) AS metadata
      FROM public.domain_events de
      WHERE v_can_read_requests
        AND de.organization_id = v_shipment.organization_id
        AND de.resource_type = 'shipment'
        AND de.resource_id = v_shipment.id

      UNION ALL

      SELECT
        oc.id AS event_id,
        'outbound_communication'::text AS event_source,
        oc.call_type AS event_type,
        oc.status,
        COALESCE(oc.completed_at, oc.created_at) AS event_time,
        oc.correlation_id,
        public.shipment_timeline_operator_summary_v1(
          'outbound_communication',
          NULL,
          oc.error_message,
          oc.response_status_code,
          oc.call_type
        ) AS summary,
        oc.target_type AS actor,
        jsonb_strip_nulls(jsonb_build_object(
          'target_type', oc.target_type,
          'method', oc.method,
          'response_status_code', oc.response_status_code,
          'latency_ms', oc.latency_ms,
          'error_class', public.shipment_timeline_provider_error_class_v1(oc.error_message),
          'error_summary', public.shipment_timeline_operator_summary_v1(
            'outbound_communication',
            NULL,
            oc.error_message,
            oc.response_status_code,
            oc.call_type
          ),
          'completed_at', oc.completed_at
        )) AS metadata
      FROM public.outbound_calls oc
      WHERE oc.shipment_id = v_shipment.id
        AND oc.call_type IN (
          'client_webhook',
          'comms_sms',
          'comms_whatsapp',
          'comms_email',
          'comms_voice'
        )
    ) AS timeline_row;

  RETURN jsonb_build_object(
    'shipment_id', v_shipment.id,
    'timeline_events', v_events
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.ui_get_shipment_timeline_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_get_shipment_timeline_v1(UUID) TO authenticated, service_role;

COMMIT;
