-- Load scans are real loads only while a route is still planned (#2186).
-- Post-departure corrections use ui_record_route_load_action_v1 (mark_missing or report_discrepancy with a reason).
-- Single and batch writes use the same authorized scope and lock order.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- Resolve the scope without taking row or receipt locks. Batch writes use the same scope
-- as the writer when collecting their lock keys.
CREATE FUNCTION public.scan_event_write_scope_v1(p_scan JSONB)
RETURNS TABLE (
  org_id UUID,
  receipt_key TEXT,
  lock_key BIGINT,
  scan_type TEXT,
  route_id UUID,
  stop_id UUID,
  branch_id UUID,
  warehouse_load BOOLEAN
)
LANGUAGE plpgsql
STABLE
SET search_path TO public, extensions, pg_temp
AS $scope$
DECLARE
  v_home_org UUID := public.current_user_org_id();
  v_platform BOOLEAN := COALESCE(public.is_platform_user(), FALSE);
  v_requested_org UUID;
  v_route RECORD;
  v_dispatch BOOLEAN;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'record_scan_event_v1 requires an authenticated user';
  END IF;
  IF jsonb_typeof(p_scan) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'record_scan_event_v1 expects JSON object input' USING ERRCODE = '23514';
  END IF;

  BEGIN
    v_requested_org := NULLIF(btrim(p_scan->>'organization_id'), '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'record_scan_event_v1 invalid organization_id' USING ERRCODE = '22P02';
  END;

  IF NOT v_platform AND public.current_user_scope_type() IS DISTINCT FROM 'tenant' THEN
    RAISE EXCEPTION 'record_scan_event_v1 requires tenant scope' USING ERRCODE = '42501';
  END IF;
  IF NOT v_platform AND v_requested_org IS NOT NULL AND v_requested_org IS DISTINCT FROM v_home_org THEN
    RAISE EXCEPTION 'record_scan_event_v1 organization_id is outside caller tenant' USING ERRCODE = '42501';
  END IF;
  org_id := CASE WHEN v_platform THEN COALESCE(v_requested_org, v_home_org) ELSE v_home_org END;
  IF org_id IS NULL THEN
    RAISE EXCEPTION 'record_scan_event_v1 could not resolve organization_id';
  END IF;
  IF v_requested_org IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = org_id) THEN
    RAISE EXCEPTION 'record_scan_event_v1 organization_id not found' USING ERRCODE = '23503';
  END IF;

  receipt_key := NULLIF(btrim(p_scan->>'idempotency_key'), '');
  IF receipt_key IS NULL THEN
    RAISE EXCEPTION 'record_scan_event_v1 requires idempotency_key' USING ERRCODE = '23514';
  END IF;
  scan_type := lower(NULLIF(btrim(p_scan->>'scan_type'), ''));
  IF scan_type = 'load' THEN
    BEGIN
      route_id := NULLIF(p_scan->>'route_run_id', '')::uuid;
      stop_id := NULLIF(p_scan->>'route_stop_id', '')::uuid;
      branch_id := NULLIF(p_scan->>'branch_id', '')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'Route load scan requires valid route, stop and branch identifiers' USING ERRCODE = '22P02';
    END;
  END IF;

  warehouse_load := FALSE;
  IF scan_type = 'load' AND (route_id IS NOT NULL OR stop_id IS NOT NULL) THEN
    v_dispatch := v_platform OR COALESCE(public.user_has_resource_capability_v1('routes', 'write', 'tenant', org_id), FALSE);
    SELECT rr.id, rr.branch_id, rr.driver_user_id INTO v_route
    FROM public.route_runs rr
    WHERE rr.organization_id = org_id
      AND rr.id = CASE WHEN stop_id IS NULL THEN route_id ELSE (
        SELECT rs.route_run_id
        FROM public.route_stops rs
        WHERE rs.id = stop_id AND rs.organization_id = org_id
          AND (route_id IS NULL OR rs.route_run_id = route_id)
      ) END;

    IF NOT FOUND THEN
      IF v_platform THEN
        RAISE EXCEPTION 'record_scan_event_v1: route is not in the selected organization' USING ERRCODE = '23514';
      END IF;
      RAISE EXCEPTION 'Route load scan requires an active warehouse assignment' USING ERRCODE = '42501';
    END IF;
    IF NOT v_dispatch AND NOT COALESCE(public.route_run_actor_can_read_v1(org_id, v_route.id, v_route.driver_user_id), FALSE) THEN
      IF stop_id IS NULL OR v_route.branch_id IS NULL
         OR NOT COALESCE(public.user_has_permission_v1('tasks.complete', org_id), FALSE)
         OR NOT EXISTS (
           SELECT 1 FROM public.warehouse_route_manifest_visible_v1(v_route.id, 'route_execution_manifest.load') route
           WHERE route.branch_id = v_route.branch_id
         ) THEN
        RAISE EXCEPTION 'Route load scan requires an active warehouse assignment' USING ERRCODE = '42501';
      END IF;
      warehouse_load := TRUE;
    END IF;

    IF branch_id IS NOT NULL AND v_route.branch_id IS NOT NULL AND branch_id IS DISTINCT FROM v_route.branch_id THEN
      RAISE EXCEPTION 'record_scan_event_v1: branch_id mismatch vs route_run' USING ERRCODE = '23514';
    END IF;
    route_id := v_route.id;
    IF warehouse_load OR stop_id IS NULL THEN
      branch_id := COALESCE(v_route.branch_id, branch_id);
    END IF;
  END IF;
  lock_key := pg_catalog.hashtextextended('record_scan_event_v1:' || org_id::text || ':' || receipt_key, 0);
  RETURN NEXT;
END;
$scope$;
REVOKE ALL ON FUNCTION public.scan_event_write_scope_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.record_scan_event_v1(
  p_scan JSONB
)
RETURNS TABLE (
  scan_event_id UUID,
  created BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_in JSONB := COALESCE(p_scan, '{}'::jsonb);
  v_org UUID := NULL;
  v_id UUID := gen_random_uuid();
  v_created BOOLEAN := TRUE;

  v_device_id UUID := NULL;
  v_run_id UUID := NULL;
  v_stop_id UUID := NULL;
  v_ops_session_id UUID := NULL;
  v_branch_id UUID := NULL;
  v_client_id UUID := NULL;
  v_shipment_id UUID := NULL;
  v_sender_id UUID := NULL;
  v_artifact_id UUID := NULL;
  v_handling_unit_id UUID := NULL;
  v_handling_unit_code TEXT := NULL;
  v_transfer_id UUID := NULL;
  v_transfer_code TEXT := NULL;

  v_idempotency TEXT;
  v_meta JSONB := '{}'::jsonb;
  v_store_meta JSONB := '{}'::jsonb;

  v_scan_type TEXT := NULL;
  v_barcode TEXT := NULL;
  v_checkpoint_key TEXT := NULL;
  v_checkpoint_sequence INT := NULL;
  v_previous_checkpoint_sequence INT := NULL;
  v_correction_of_scan_event_id UUID := NULL;
  v_correction_reason TEXT := NULL;
  v_correction_approval_task_id UUID := NULL;

  v_lat DOUBLE PRECISION := NULL;
  v_lng DOUBLE PRECISION := NULL;
  v_accuracy INT := NULL;
  v_captured_at TIMESTAMPTZ := NULL;

  v_policy_ctx JSONB;
  v_ingest RECORD;
  v_scan_policy RECORD;
  v_require_device BOOLEAN := NULL;
  v_max_payload INT := NULL;
  v_allowed JSONB := NULL;

  v_scan_policy_value JSONB := '{}'::jsonb;
  v_warehouse_checkpoint_policy JSONB := '{}'::jsonb;
  v_correction_policy JSONB := '{}'::jsonb;
  v_bulk_policy JSONB := '{}'::jsonb;
  v_policy_settings_resolution_id UUID := NULL;

  v_chain_scope TEXT := NULL;
  v_original_scan_type TEXT := NULL;
  v_approval_task_type_key TEXT := NULL;
  v_approval_task RECORD;
  v_decision_id UUID := NULL;
  v_decision_outcome TEXT := 'accepted';
  v_scope RECORD;
  v_existing_scan RECORD;
  v_ops_session_org UUID := NULL;
  v_ops_session_branch_id UUID := NULL;
  v_load_box_id UUID;
BEGIN
  SELECT * INTO STRICT v_scope FROM public.scan_event_write_scope_v1(v_in);
  v_org := v_scope.org_id;
  v_idempotency := v_scope.receipt_key;
  v_scan_type := v_scope.scan_type;

  IF v_scan_type = 'load' THEN
    v_run_id := v_scope.route_id;
    v_stop_id := v_scope.stop_id;
    v_branch_id := v_scope.branch_id;
  ELSE
    BEGIN v_run_id := NULLIF(v_in->>'route_run_id', '')::uuid; EXCEPTION WHEN invalid_text_representation THEN v_run_id := NULL; END;
    BEGIN v_stop_id := NULLIF(v_in->>'route_stop_id', '')::uuid; EXCEPTION WHEN invalid_text_representation THEN v_stop_id := NULL; END;
    BEGIN v_branch_id := NULLIF(v_in->>'branch_id', '')::uuid; EXCEPTION WHEN invalid_text_representation THEN v_branch_id := NULL; END;
  END IF;

  BEGIN v_ops_session_id := NULLIF(v_in->>'ops_session_id', '')::uuid; EXCEPTION WHEN invalid_text_representation THEN v_ops_session_id := NULL; END;

  -- All scan kinds share the same unique key. Take its lock before any route row
  -- lock so a pending receipt can commit before a retry checks the route state.
  PERFORM pg_catalog.pg_advisory_xact_lock(v_scope.lock_key);
  INSERT INTO public.scan_event_dedupe (organization_id, idempotency_key, scan_event_id, created_at)
  VALUES (v_org, v_idempotency, v_id, now())
  ON CONFLICT (organization_id, idempotency_key) DO NOTHING;

  IF NOT FOUND THEN
    SELECT d.scan_event_id INTO STRICT v_id
    FROM public.scan_event_dedupe d
    WHERE d.organization_id = v_org AND d.idempotency_key = v_idempotency;

    SELECT se.actor_user_id, se.scan_type, se.route_run_id, se.route_stop_id, se.branch_id, se.barcode, se.metadata
      INTO v_existing_scan
    FROM public.scan_events se
    WHERE se.organization_id = v_org AND se.id = v_id;

    IF v_existing_scan.scan_type IS NULL THEN
      RAISE EXCEPTION 'Scan retry does not match a recorded scan' USING ERRCODE = '42501';
    END IF;
    IF (v_scan_type = 'load' OR v_existing_scan.scan_type = 'load')
       AND (
         v_scan_type IS DISTINCT FROM 'load' OR v_existing_scan.scan_type IS DISTINCT FROM 'load'
         OR v_existing_scan.actor_user_id IS DISTINCT FROM v_user
         OR v_existing_scan.route_run_id IS DISTINCT FROM v_run_id
         OR v_existing_scan.route_stop_id IS DISTINCT FROM v_stop_id
         OR v_existing_scan.branch_id IS DISTINCT FROM COALESCE(v_branch_id, (
           SELECT session.branch_id FROM public.ops_sessions session
           WHERE session.id = v_ops_session_id AND session.organization_id = v_org
         ))
         OR upper(v_existing_scan.barcode) IS DISTINCT FROM upper(btrim(v_in->>'barcode'))
       ) THEN
      RAISE EXCEPTION 'Route load scan retry does not match the recorded scan' USING ERRCODE = '42501';
    END IF;
    IF v_scan_type = 'stop_parcel'
       AND (
         v_existing_scan.scan_type IS DISTINCT FROM 'stop_parcel'
         OR v_existing_scan.actor_user_id IS DISTINCT FROM v_user
         OR v_existing_scan.route_stop_id IS DISTINCT FROM v_stop_id
         OR v_existing_scan.barcode IS DISTINCT FROM btrim(v_in->>'barcode')
         OR v_existing_scan.metadata->'scan_input_mode' IS DISTINCT FROM v_in#>'{metadata,scan_input_mode}'
         OR v_existing_scan.metadata->'scan_reason_code' IS DISTINCT FROM v_in#>'{metadata,scan_reason_code}'
         OR v_existing_scan.metadata->'scan_reason_note' IS DISTINCT FROM v_in#>'{metadata,scan_reason_note}'
       ) THEN
      RAISE EXCEPTION 'Stop parcel scan retry does not match the recorded scan' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY SELECT v_id, FALSE;
    RETURN;
  END IF;

  v_barcode := NULLIF(btrim(COALESCE(v_in->>'barcode', '')), '');

  IF v_scan_type IS NULL THEN
    RAISE EXCEPTION 'record_scan_event_v1 requires scan_type' USING ERRCODE = '23514';
  END IF;
  IF v_barcode IS NULL THEN
    RAISE EXCEPTION 'record_scan_event_v1 requires barcode' USING ERRCODE = '23514';
  END IF;

  BEGIN v_device_id := NULLIF(v_in->>'device_id', '')::uuid; EXCEPTION WHEN others THEN v_device_id := NULL; END;
  BEGIN v_client_id := NULLIF(v_in->>'client_id', '')::uuid; EXCEPTION WHEN others THEN v_client_id := NULL; END;
  BEGIN v_shipment_id := NULLIF(v_in->>'shipment_id', '')::uuid; EXCEPTION WHEN others THEN v_shipment_id := NULL; END;
  BEGIN v_artifact_id := NULLIF(v_in->>'artifact_id', '')::uuid; EXCEPTION WHEN others THEN v_artifact_id := NULL; END;
  BEGIN v_handling_unit_id := NULLIF(v_in->>'handling_unit_id', '')::uuid; EXCEPTION WHEN others THEN v_handling_unit_id := NULL; END;
  BEGIN v_transfer_id := NULLIF(v_in->>'warehouse_transfer_id', '')::uuid; EXCEPTION WHEN others THEN v_transfer_id := NULL; END;
  BEGIN v_checkpoint_key := lower(NULLIF(btrim(COALESCE(v_in->>'checkpoint_key', v_in->>'warehouse_checkpoint_key', v_in->'metadata'->>'checkpoint_key', v_in->'metadata'->>'warehouse_checkpoint_key', '')), '')); EXCEPTION WHEN others THEN v_checkpoint_key := NULL; END;
  BEGIN v_correction_of_scan_event_id := NULLIF(btrim(COALESCE(v_in->>'correction_of_scan_event_id', v_in->'metadata'->>'correction_of_scan_event_id', '')), '')::uuid; EXCEPTION WHEN others THEN v_correction_of_scan_event_id := NULL; END;
  v_correction_reason := NULLIF(btrim(COALESCE(v_in->>'correction_reason', v_in->'metadata'->>'correction_reason', v_in->'metadata'->>'reason', '')), '');
  BEGIN v_correction_approval_task_id := NULLIF(btrim(COALESCE(v_in->>'correction_approval_task_id', v_in->'metadata'->>'correction_approval_task_id', '')), '')::uuid; EXCEPTION WHEN others THEN v_correction_approval_task_id := NULL; END;

  v_handling_unit_code := NULLIF(btrim(COALESCE(v_in->>'handling_unit_code', '')), '');
  v_transfer_code := NULLIF(btrim(COALESCE(v_in->>'warehouse_transfer_code', '')), '');

  BEGIN v_lat := NULLIF(v_in->>'lat', '')::double precision; EXCEPTION WHEN others THEN v_lat := NULL; END;
  BEGIN v_lng := NULLIF(v_in->>'lng', '')::double precision; EXCEPTION WHEN others THEN v_lng := NULL; END;
  BEGIN v_accuracy := NULLIF(v_in->>'accuracy_m', '')::int; EXCEPTION WHEN others THEN v_accuracy := NULL; END;
  BEGIN v_captured_at := NULLIF(v_in->>'captured_at', '')::timestamptz; EXCEPTION WHEN others THEN v_captured_at := NULL; END;

  IF (v_lat IS NULL) IS DISTINCT FROM (v_lng IS NULL) THEN
    RAISE EXCEPTION 'record_scan_event_v1 requires both lat and lng when providing coordinates' USING ERRCODE = '23514';
  END IF;

  IF v_captured_at IS NULL THEN
    v_captured_at := now();
  END IF;

  v_meta := COALESCE(v_in->'metadata', '{}'::jsonb);
  IF jsonb_typeof(v_meta) <> 'object' THEN v_meta := '{}'::jsonb; END IF;

  -- Optional: derive shipment/client from route_stop if provided.
  IF v_stop_id IS NOT NULL THEN
    DECLARE
      v_stop_org UUID;
      v_stop_client UUID;
      v_stop_ship UUID;
      v_stop_run UUID;
    BEGIN
      SELECT rs.organization_id, rs.client_id, rs.shipment_id, rs.route_run_id
        INTO v_stop_org, v_stop_client, v_stop_ship, v_stop_run
        FROM public.route_stops rs
       WHERE rs.id = v_stop_id
         AND (v_scan_type <> 'load' OR rs.organization_id = v_org);

      IF v_stop_org IS NULL THEN
        RAISE EXCEPTION 'record_scan_event_v1 route_stop_id % not found', v_stop_id USING ERRCODE = '23503';
      END IF;
      IF v_stop_org IS DISTINCT FROM v_org THEN
        RAISE EXCEPTION 'record_scan_event_v1: organization mismatch (event org %, route_stop org %)', v_org, v_stop_org
          USING ERRCODE = '23514';
      END IF;

      IF v_client_id IS NULL AND v_shipment_id IS NULL THEN
        v_client_id := v_stop_client;
        v_shipment_id := v_stop_ship;
      ELSIF v_client_id IS NOT NULL AND v_shipment_id IS NOT NULL THEN
        IF v_client_id IS DISTINCT FROM v_stop_client OR v_shipment_id IS DISTINCT FROM v_stop_ship THEN
          RAISE EXCEPTION 'record_scan_event_v1: shipment mismatch vs route_stop' USING ERRCODE = '23514';
        END IF;
      ELSE
        RAISE EXCEPTION 'record_scan_event_v1 requires both shipment_id and client_id when linking to a shipment' USING ERRCODE = '23514';
      END IF;

      IF v_run_id IS NULL THEN
        v_run_id := v_stop_run;
      ELSIF v_run_id IS DISTINCT FROM v_stop_run THEN
        RAISE EXCEPTION 'record_scan_event_v1: route_run_id mismatch vs route_stop' USING ERRCODE = '23514';
      END IF;
    END;
  END IF;

  IF v_scan_type <> 'load' AND v_stop_id IS NULL AND v_run_id IS NOT NULL THEN
    DECLARE
      v_run_org UUID;
      v_run_branch UUID;
    BEGIN
      SELECT rr.organization_id, rr.branch_id
        INTO v_run_org, v_run_branch
        FROM public.route_runs rr
       WHERE rr.id = v_run_id;

      IF v_run_org IS NULL THEN
        RAISE EXCEPTION 'record_scan_event_v1 route_run_id % not found', v_run_id USING ERRCODE = '23503';
      END IF;
      IF v_run_org IS DISTINCT FROM v_org THEN
        RAISE EXCEPTION 'record_scan_event_v1: organization mismatch (event org %, route_run org %)', v_org, v_run_org
          USING ERRCODE = '23514';
      END IF;

      IF v_branch_id IS NULL THEN
        v_branch_id := v_run_branch;
      ELSIF v_run_branch IS NOT NULL AND v_branch_id IS DISTINCT FROM v_run_branch THEN
        RAISE EXCEPTION 'record_scan_event_v1: branch_id mismatch vs route_run' USING ERRCODE = '23514';
      END IF;
    END;
  END IF;

  -- Fresh loads hold the planned state until their event commits. An already
  -- recorded receipt has returned above even if the route has since departed.
  IF v_scan_type = 'load' AND v_run_id IS NOT NULL THEN
    PERFORM 1
    FROM public.route_runs rr
    WHERE rr.id = v_run_id AND rr.organization_id = v_org AND rr.status = 'planned'
    FOR SHARE OF rr;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'route_load_not_planned'
        USING ERRCODE = '23514',
          DETAIL = 'route_load_not_planned',
          HINT = 'Load scans are accepted only while the route is planned. After departure, mark the parcel missing or report a discrepancy with a reason.';
    END IF;

    IF v_scope.warehouse_load THEN
      SELECT box.id INTO v_load_box_id
      FROM public.route_stops rs
      JOIN public.shipment_boxes box
        ON box.shipment_id = rs.shipment_id AND box.client_id = rs.client_id AND box.organization_id = rs.organization_id
      WHERE rs.id = v_stop_id AND rs.organization_id = v_org AND rs.route_run_id = v_run_id
        AND upper(box.barcode) = upper(v_barcode)
      FOR SHARE OF rs, box;

      IF v_load_box_id IS NULL THEN
        RAISE EXCEPTION 'Barcode does not match a parcel at this stop' USING ERRCODE = '23514';
      END IF;
      v_in := jsonb_set(v_in, '{branch_id}', to_jsonb(v_branch_id));
    END IF;
  END IF;

  IF v_ops_session_id IS NOT NULL THEN
    SELECT s.organization_id, s.branch_id
      INTO v_ops_session_org, v_ops_session_branch_id
      FROM public.ops_sessions s
     WHERE s.id = v_ops_session_id
     LIMIT 1;

    IF v_ops_session_org IS NULL THEN
      RAISE EXCEPTION 'record_scan_event_v1: ops_session_id not found for org' USING ERRCODE = '23503';
    END IF;
    IF v_ops_session_org IS DISTINCT FROM v_org THEN
      RAISE EXCEPTION 'record_scan_event_v1: organization mismatch (event org %, ops session org %)', v_org, v_ops_session_org
        USING ERRCODE = '23514';
    END IF;

    IF v_branch_id IS NULL THEN
      v_branch_id := v_ops_session_branch_id;
    ELSIF v_ops_session_branch_id IS NOT NULL AND v_branch_id IS DISTINCT FROM v_ops_session_branch_id THEN
      RAISE EXCEPTION 'record_scan_event_v1: branch_id mismatch vs ops_session' USING ERRCODE = '23514';
    END IF;
  END IF;

  -- Optional: when not linked via route_stop and no shipment/client provided, try to resolve by barcode (tracking number).
  IF v_stop_id IS NULL AND v_client_id IS NULL AND v_shipment_id IS NULL THEN
    DECLARE
      v_tracking_upper TEXT;
    BEGIN
      v_tracking_upper := upper(NULLIF(btrim(split_part(v_barcode, ':', 1)), ''));
      IF v_tracking_upper IS NOT NULL THEN
        SELECT s.client_id, s.id, s.sender_id
          INTO v_client_id, v_shipment_id, v_sender_id
          FROM public.shipments s
         WHERE s.organization_id = v_org
           AND s.tracking_upper = v_tracking_upper
         LIMIT 1;
      END IF;
    END;
  END IF;

  -- Optional: resolve handling_unit / transfer by explicit id/code first, else barcode match (best-effort).
  IF v_handling_unit_id IS NULL AND v_handling_unit_code IS NOT NULL THEN
    SELECT hu.id
      INTO v_handling_unit_id
      FROM public.handling_units hu
     WHERE hu.organization_id = v_org
       AND hu.code = v_handling_unit_code
     LIMIT 1;
    IF v_handling_unit_id IS NULL THEN
      RAISE EXCEPTION 'record_scan_event_v1: handling_unit_code not found for org' USING ERRCODE = '23503';
    END IF;
  ELSIF v_handling_unit_id IS NOT NULL THEN
    PERFORM 1
      FROM public.handling_units hu
     WHERE hu.id = v_handling_unit_id
       AND hu.organization_id = v_org;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'record_scan_event_v1: handling_unit_id not found for org' USING ERRCODE = '23503';
    END IF;
  ELSIF v_client_id IS NULL AND v_shipment_id IS NULL THEN
    SELECT hu.id
      INTO v_handling_unit_id
      FROM public.handling_units hu
     WHERE hu.organization_id = v_org
       AND hu.code = v_barcode
     LIMIT 1;
  END IF;

  IF v_transfer_id IS NULL AND v_transfer_code IS NOT NULL THEN
    SELECT wt.id
      INTO v_transfer_id
      FROM public.warehouse_transfers wt
     WHERE wt.organization_id = v_org
       AND wt.transfer_code = v_transfer_code
     LIMIT 1;
    IF v_transfer_id IS NULL THEN
      RAISE EXCEPTION 'record_scan_event_v1: warehouse_transfer_code not found for org' USING ERRCODE = '23503';
    END IF;
  ELSIF v_transfer_id IS NOT NULL THEN
    PERFORM 1
      FROM public.warehouse_transfers wt
     WHERE wt.id = v_transfer_id
       AND wt.organization_id = v_org;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'record_scan_event_v1: warehouse_transfer_id not found for org' USING ERRCODE = '23503';
    END IF;
  END IF;

  IF (v_shipment_id IS NULL) IS DISTINCT FROM (v_client_id IS NULL) THEN
    RAISE EXCEPTION 'record_scan_event_v1 requires both shipment_id and client_id when linking to a shipment' USING ERRCODE = '23514';
  END IF;

  IF v_client_id IS NOT NULL THEN
    PERFORM 1 FROM public.clients c WHERE c.id = v_client_id AND c.organization_id = v_org;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'record_scan_event_v1: client not found for org' USING ERRCODE = '23503';
    END IF;
  END IF;

  IF v_client_id IS NOT NULL AND v_shipment_id IS NOT NULL THEN
    DECLARE
      v_shipment_found BOOLEAN := FALSE;
    BEGIN
      SELECT s.sender_id, TRUE
        INTO v_sender_id, v_shipment_found
      FROM public.shipments s
      WHERE s.id = v_shipment_id
        AND s.client_id = v_client_id
        AND s.organization_id = v_org;

      IF v_shipment_found IS DISTINCT FROM TRUE THEN
        RAISE EXCEPTION 'record_scan_event_v1: shipment not found for client/org' USING ERRCODE = '23503';
      END IF;
    END;
  END IF;

  IF v_scan_type = 'stop_parcel' THEN
    SELECT rr.branch_id INTO v_branch_id
    FROM public.route_runs rr
    WHERE rr.id = v_run_id AND rr.organization_id = v_org
      AND (v_branch_id IS NULL OR v_branch_id IS NOT DISTINCT FROM rr.branch_id);

    IF NOT FOUND OR v_stop_id IS NULL THEN
      RAISE EXCEPTION 'Stop parcel scan requires a matching route stop and branch' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Resolve ingest/scan policies (ladder-resolved; branch-aware via resource_id=branch_id when available).
  v_policy_ctx := jsonb_strip_nulls(jsonb_build_object(
    'organization_id', v_org,
    'user_id', v_user,
    'resource_id', v_branch_id,
    'client_id', v_client_id,
    'sender_id', v_sender_id,
    'event_type', 'scan_event'
  ));

  SELECT * INTO v_ingest FROM public.resolve_mobile_ingest_policy(v_policy_ctx) LIMIT 1;
  IF FOUND AND v_ingest.value IS NOT NULL THEN
    IF COALESCE((v_ingest.value->>'enabled')::boolean, TRUE) IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'record_scan_event_v1 blocked by mobile_ingest_policy.enabled=false' USING ERRCODE = '42501';
    END IF;

    v_require_device := NULLIF(v_ingest.value->>'require_device', '')::boolean;
    IF COALESCE(v_require_device, FALSE) IS TRUE AND v_device_id IS NULL THEN
      RAISE EXCEPTION 'record_scan_event_v1 requires device_id by policy' USING ERRCODE = '42501';
    END IF;

    BEGIN v_max_payload := NULLIF(v_ingest.value->>'max_payload_bytes', '')::int; EXCEPTION WHEN others THEN v_max_payload := NULL; END;
    IF v_max_payload IS NOT NULL AND octet_length(v_in::text) > v_max_payload THEN
      RAISE EXCEPTION 'record_scan_event_v1 payload too large for policy' USING ERRCODE = '22001';
    END IF;

    v_allowed := v_ingest.value->'accepted_event_types';
    IF jsonb_typeof(v_allowed) = 'array' AND NOT (v_allowed ? 'scan_event') THEN
      RAISE EXCEPTION 'record_scan_event_v1 blocked by mobile_ingest_policy.accepted_event_types' USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT * INTO v_scan_policy FROM public.resolve_scan_policy(v_policy_ctx) LIMIT 1;
  IF FOUND AND v_scan_policy.value IS NOT NULL THEN
    v_policy_settings_resolution_id := v_scan_policy.settings_id;
    v_scan_policy_value := COALESCE(v_scan_policy.value, '{}'::jsonb);
    IF COALESCE((v_scan_policy_value->>'enabled')::boolean, TRUE) IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'record_scan_event_v1 blocked by scan_policy.enabled=false' USING ERRCODE = '42501';
    END IF;

    v_allowed := v_scan_policy_value->'accepted_scan_types';
    IF jsonb_typeof(v_allowed) = 'array' AND NOT (v_allowed ? v_scan_type) THEN
      RAISE EXCEPTION 'record_scan_event_v1 blocked by scan_policy.accepted_scan_types' USING ERRCODE = '42501';
    END IF;

    v_warehouse_checkpoint_policy := COALESCE(v_scan_policy_value->'warehouse_checkpoint', '{}'::jsonb);
    IF jsonb_typeof(v_warehouse_checkpoint_policy) <> 'object' THEN
      v_warehouse_checkpoint_policy := '{}'::jsonb;
    END IF;

    v_correction_policy := COALESCE(v_scan_policy_value->'correction', '{}'::jsonb);
    IF jsonb_typeof(v_correction_policy) <> 'object' THEN
      v_correction_policy := '{}'::jsonb;
    END IF;

    v_bulk_policy := COALESCE(v_scan_policy_value->'bulk', '{}'::jsonb);
    IF jsonb_typeof(v_bulk_policy) <> 'object' THEN
      v_bulk_policy := '{}'::jsonb;
    END IF;
  END IF;

  v_store_meta := v_meta - 'route_load_box_id';
  IF v_load_box_id IS NOT NULL THEN
    v_store_meta := v_store_meta || jsonb_build_object('route_load_box_id', v_load_box_id);
  END IF;

  IF v_scan_type = 'warehouse_checkpoint' THEN
    IF COALESCE((v_warehouse_checkpoint_policy->>'enabled')::boolean, TRUE) IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'record_scan_event_v1 blocked by scan_policy.warehouse_checkpoint.enabled=false' USING ERRCODE = '42501';
    END IF;

    IF v_checkpoint_key IS NULL THEN
      RAISE EXCEPTION 'record_scan_event_v1 requires checkpoint_key for warehouse_checkpoint scans' USING ERRCODE = '23514';
    END IF;

    SELECT seq.ordinality::int
      INTO v_checkpoint_sequence
      FROM jsonb_array_elements_text(
        COALESCE(
          CASE
            WHEN v_transfer_id IS NOT NULL
              THEN COALESCE(
                v_warehouse_checkpoint_policy->'warehouse_transfer_sequence',
                v_warehouse_checkpoint_policy->'transfer_sequence'
              )
            ELSE NULL
          END,
          v_warehouse_checkpoint_policy->'sequence',
          '[]'::jsonb
        )
      ) WITH ORDINALITY AS seq(value, ordinality)
     WHERE lower(btrim(seq.value)) = v_checkpoint_key
     LIMIT 1;

    IF v_checkpoint_sequence IS NULL THEN
      RAISE EXCEPTION 'record_scan_event_v1 invalid checkpoint_key for warehouse_checkpoint sequence: %', v_checkpoint_key
        USING ERRCODE = '23514';
    END IF;

    IF v_handling_unit_id IS NOT NULL THEN
      v_chain_scope := 'handling_unit';
    ELSIF v_transfer_id IS NOT NULL THEN
      v_chain_scope := 'warehouse_transfer';
    ELSIF v_shipment_id IS NOT NULL THEN
      v_chain_scope := 'shipment';
    ELSE
      v_chain_scope := 'barcode';
    END IF;

    SELECT se.checkpoint_sequence
      INTO v_previous_checkpoint_sequence
      FROM public.scan_events se
     WHERE se.organization_id = v_org
       AND se.scan_type = 'warehouse_checkpoint'
       AND se.checkpoint_sequence IS NOT NULL
       AND (
         (v_chain_scope = 'handling_unit' AND se.handling_unit_id = v_handling_unit_id)
         OR (v_chain_scope = 'warehouse_transfer' AND se.warehouse_transfer_id = v_transfer_id)
         OR (v_chain_scope = 'shipment' AND se.shipment_id = v_shipment_id)
         OR (v_chain_scope = 'barcode' AND se.barcode = v_barcode)
       )
     ORDER BY se.checkpoint_sequence DESC, se.captured_at DESC, se.created_at DESC, se.id DESC
     LIMIT 1;

    IF v_previous_checkpoint_sequence IS NULL THEN
      IF v_checkpoint_sequence <> 1 THEN
        RAISE EXCEPTION 'record_scan_event_v1 invalid warehouse checkpoint transition: expected inbound first'
          USING ERRCODE = '23514';
      END IF;
    ELSIF v_checkpoint_sequence <> v_previous_checkpoint_sequence + 1 THEN
      RAISE EXCEPTION 'record_scan_event_v1 invalid warehouse checkpoint transition: expected next sequence step'
        USING ERRCODE = '23514';
    END IF;

    v_store_meta := public.jsonb_deep_merge(
      v_store_meta,
      jsonb_build_object(
        'checkpoint_key', v_checkpoint_key,
        'checkpoint_sequence', v_checkpoint_sequence,
        'checkpoint_scope', v_chain_scope
      )
    );
    v_decision_outcome := 'checkpoint_accepted';
  ELSIF v_scan_type = 'correction' THEN
    IF COALESCE((v_correction_policy->>'enabled')::boolean, TRUE) IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'record_scan_event_v1 blocked by scan_policy.correction.enabled=false' USING ERRCODE = '42501';
    END IF;

    IF v_correction_of_scan_event_id IS NULL THEN
      RAISE EXCEPTION 'record_scan_event_v1 requires correction_of_scan_event_id for correction scans' USING ERRCODE = '23514';
    END IF;
    IF v_correction_reason IS NULL THEN
      RAISE EXCEPTION 'record_scan_event_v1 requires correction_reason for correction scans' USING ERRCODE = '23514';
    END IF;

    SELECT se.scan_type
      INTO v_original_scan_type
      FROM public.scan_events se
     WHERE se.id = v_correction_of_scan_event_id
       AND se.organization_id = v_org
     LIMIT 1;

    IF v_original_scan_type IS NULL THEN
      RAISE EXCEPTION 'record_scan_event_v1 correction_of_scan_event_id not found for org' USING ERRCODE = '23503';
    END IF;
    IF v_original_scan_type = 'correction' THEN
      RAISE EXCEPTION 'record_scan_event_v1 cannot correct a correction scan' USING ERRCODE = '23514';
    END IF;

    IF COALESCE((v_correction_policy->>'require_supervisor_approval')::boolean, TRUE) IS TRUE THEN
      v_approval_task_type_key := COALESCE(NULLIF(btrim(COALESCE(v_correction_policy->>'approval_task_type_key', '')), ''), 'warehouse_scan_supervisor_approval');
      IF v_correction_approval_task_id IS NULL THEN
        RAISE EXCEPTION 'record_scan_event_v1 requires correction_approval_task_id for correction scans' USING ERRCODE = '23514';
      END IF;

      SELECT
        t.id,
        t.status,
        t.resource_type,
        t.resource_id,
        tt.key
      INTO v_approval_task
      FROM public.tasks t
      JOIN public.task_types tt ON tt.id = t.task_type_id
      WHERE t.id = v_correction_approval_task_id
        AND t.organization_id = v_org
      LIMIT 1;

      IF v_approval_task.id IS NULL THEN
        RAISE EXCEPTION 'record_scan_event_v1 correction_approval_task_id not found for org' USING ERRCODE = '23503';
      END IF;
      IF lower(COALESCE(v_approval_task.status, '')) <> 'completed' THEN
        RAISE EXCEPTION 'record_scan_event_v1 correction approval task must be completed' USING ERRCODE = '23514';
      END IF;
      IF lower(COALESCE(v_approval_task.key, '')) <> v_approval_task_type_key THEN
        RAISE EXCEPTION 'record_scan_event_v1 correction approval task type mismatch' USING ERRCODE = '23514';
      END IF;
      IF lower(COALESCE(v_approval_task.resource_type, '')) <> 'scan_event' THEN
        RAISE EXCEPTION 'record_scan_event_v1 correction approval task must target scan_event' USING ERRCODE = '23514';
      END IF;
      IF v_approval_task.resource_id IS DISTINCT FROM v_correction_of_scan_event_id THEN
        RAISE EXCEPTION 'record_scan_event_v1 correction approval task must target the original scan event' USING ERRCODE = '23514';
      END IF;
    END IF;

    v_store_meta := public.jsonb_deep_merge(
      v_store_meta,
      jsonb_build_object(
        'correction_of_scan_event_id', v_correction_of_scan_event_id,
        'correction_reason', v_correction_reason,
        'correction_approval_task_id', v_correction_approval_task_id,
        'corrected_scan_type', v_original_scan_type
      )
    );
    v_decision_outcome := 'correction_approved';
  END IF;

  IF v_scan_type IN ('warehouse_checkpoint', 'correction') THEN
    v_decision_id := public.log_decision(
      p_organization_id := v_org,
      p_decision_category := 'warehouse',
      p_resource_type := 'scan_event',
      p_resource_id := v_id,
      p_decision_point := 'record_scan_event',
      p_decision_outcome := v_decision_outcome,
      p_performed_by_system := 'record_scan_event_v1',
      p_correlation_id := public.current_correlation_id(),
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'scan_type', v_scan_type,
        'barcode', v_barcode,
        'checkpoint_key', v_checkpoint_key,
        'checkpoint_sequence', v_checkpoint_sequence,
        'checkpoint_scope', v_chain_scope,
        'corrects_scan_event_id', v_correction_of_scan_event_id,
        'correction_reason', v_correction_reason,
        'correction_approval_task_id', v_correction_approval_task_id
      )),
      p_decision_reason := NULL,
      p_settings_resolution_id := v_policy_settings_resolution_id
    );

    v_store_meta := public.jsonb_deep_merge(
      v_store_meta,
      jsonb_build_object('decision_log_id', v_decision_id)
    );
  END IF;

  INSERT INTO public.scan_events (
    id, organization_id, actor_user_id, device_id,
    route_run_id, route_stop_id, branch_id,
    ops_session_id,
    client_id, shipment_id,
    handling_unit_id, warehouse_transfer_id,
    artifact_id,
    scan_type, barcode,
    checkpoint_key, checkpoint_sequence,
    correction_of_scan_event_id, correction_reason, correction_approval_task_id,
    coordinates, accuracy_m,
    idempotency_key, metadata,
    captured_at, received_at, created_at
    ) VALUES (
      v_id, v_org, v_user, v_device_id,
      v_run_id, v_stop_id, v_branch_id,
      v_ops_session_id,
      v_client_id, v_shipment_id,
    v_handling_unit_id, v_transfer_id,
    v_artifact_id,
    v_scan_type, v_barcode,
    v_checkpoint_key, v_checkpoint_sequence,
    v_correction_of_scan_event_id, v_correction_reason, v_correction_approval_task_id,
    CASE
      WHEN v_lat IS NOT NULL AND v_lng IS NOT NULL
        THEN ST_SetSRID(ST_MakePoint(v_lng, v_lat), 4326)::geography
      ELSE NULL
    END,
    v_accuracy,
    v_idempotency, v_store_meta,
    v_captured_at, now(), now()
  );

  RETURN QUERY SELECT v_id, TRUE;
END;
$function$;
REVOKE ALL ON FUNCTION public.record_scan_event_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_scan_event_v1(JSONB) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.record_scan_events_batch_v1(
  p_input JSONB
)
RETURNS TABLE (
  item_index INT,
  scan_event_id UUID,
  created BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_org UUID := public.current_user_org_id();
  v_in JSONB := COALESCE(p_input, '{}'::jsonb);
  v_manifest_barcode TEXT := NULLIF(btrim(COALESCE(v_in->>'bulk_manifest_barcode', v_in->>'manifest_barcode', '')), '');
  v_scans JSONB := '[]'::jsonb;
  v_item JSONB;
  v_idx INT;
  v_lock_key BIGINT;
  v_item_input JSONB := '{}'::jsonb;
  v_item_meta JSONB := '{}'::jsonb;
  v_result RECORD;
  v_policy_ctx JSONB := '{}'::jsonb;
  v_scan_policy RECORD;
  v_bulk_policy JSONB := '{}'::jsonb;
  v_max_items INT := NULL;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'record_scan_events_batch_v1 requires an authenticated user';
  END IF;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'record_scan_events_batch_v1 could not resolve organization_id';
  END IF;

  IF jsonb_typeof(v_in) = 'array' THEN
    v_scans := v_in;
  ELSIF jsonb_typeof(v_in) = 'object' THEN
    v_scans := COALESCE(v_in->'scans', '[]'::jsonb);
  ELSE
    RAISE EXCEPTION 'record_scan_events_batch_v1 expects JSON object or array input' USING ERRCODE = '23514';
  END IF;

  IF jsonb_typeof(v_scans) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'record_scan_events_batch_v1 expects scans array' USING ERRCODE = '23514';
  END IF;

  v_policy_ctx := jsonb_strip_nulls(jsonb_build_object(
    'organization_id', v_org,
    'user_id', v_user,
    'event_type', 'scan_event'
  ));

  SELECT * INTO v_scan_policy FROM public.resolve_scan_policy(v_policy_ctx) LIMIT 1;
  IF FOUND AND v_scan_policy.value IS NOT NULL THEN
    v_bulk_policy := COALESCE(v_scan_policy.value->'bulk', '{}'::jsonb);
    IF COALESCE((v_bulk_policy->>'enabled')::boolean, TRUE) IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'record_scan_events_batch_v1 blocked by scan_policy.bulk.enabled=false' USING ERRCODE = '42501';
    END IF;

    BEGIN v_max_items := NULLIF(v_bulk_policy->>'max_items', '')::int; EXCEPTION WHEN others THEN v_max_items := NULL; END;
    IF v_max_items IS NOT NULL AND jsonb_array_length(v_scans) > v_max_items THEN
      RAISE EXCEPTION 'record_scan_events_batch_v1 exceeds scan_policy.bulk.max_items' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_scans) AS item(value) WHERE jsonb_typeof(item.value) <> 'object') THEN
    RAISE EXCEPTION 'record_scan_events_batch_v1 expects each scan item to be an object' USING ERRCODE = '23514';
  END IF;

  -- Authorize every input before taking locks. Sort the actual lock IDs so even
  -- hash collisions preserve a single order. Process scans in input order for
  -- checkpoint transitions and to retain the response's item_index contract.
  FOR v_lock_key IN
    SELECT DISTINCT scope.lock_key
    FROM jsonb_array_elements(v_scans) AS item(value)
    CROSS JOIN LATERAL public.scan_event_write_scope_v1(item.value) scope
    ORDER BY scope.lock_key
  LOOP
    PERFORM pg_catalog.pg_advisory_xact_lock(v_lock_key);
  END LOOP;

  FOR v_item, v_idx IN
    SELECT value, ordinality::int
    FROM jsonb_array_elements(v_scans) WITH ORDINALITY AS item(value, ordinality)
    ORDER BY ordinality
  LOOP
    v_item_meta := COALESCE(v_item->'metadata', '{}'::jsonb);
    IF jsonb_typeof(v_item_meta) IS DISTINCT FROM 'object' THEN
      v_item_meta := '{}'::jsonb;
    END IF;
    IF v_manifest_barcode IS NOT NULL THEN
      v_item_meta := public.jsonb_deep_merge(
        v_item_meta,
        jsonb_build_object('bulk_manifest_barcode', v_manifest_barcode)
      );
    END IF;

    v_item_input := public.jsonb_deep_merge(
      v_item,
      jsonb_build_object('metadata', v_item_meta)
    );

    SELECT * INTO v_result
    FROM public.record_scan_event_v1(v_item_input)
    LIMIT 1;

    item_index := v_idx;
    scan_event_id := v_result.scan_event_id;
    created := v_result.created;
    RETURN NEXT;
  END LOOP;
END;
$function$;

REVOKE ALL ON FUNCTION public.record_scan_events_batch_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_scan_events_batch_v1(JSONB) TO authenticated, service_role;

COMMIT;
