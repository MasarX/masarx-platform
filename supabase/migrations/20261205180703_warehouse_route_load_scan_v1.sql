-- Record and reconcile warehouse parcel loads through the canonical scan ledger.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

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
  v_home_org UUID := public.current_user_org_id();
  v_requested_org UUID := NULL;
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

  v_idempotency TEXT := NULLIF(btrim(COALESCE(v_in->>'idempotency_key', '')), '');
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
  v_existing_scan_event_id UUID := NULL;
  v_ops_session_org UUID := NULL;
  v_ops_session_branch_id UUID := NULL;
  v_load_route_id UUID;
  v_load_branch_id UUID;
  v_load_box_id UUID;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'record_scan_event_v1 requires an authenticated user';
  END IF;
  IF jsonb_typeof(v_in) <> 'object' THEN
    RAISE EXCEPTION 'record_scan_event_v1 expects JSON object input' USING ERRCODE = '23514';
  END IF;

  BEGIN
    v_requested_org := NULLIF(btrim(COALESCE(v_in->>'organization_id', '')), '')::uuid;
  EXCEPTION
    WHEN others THEN
      RAISE EXCEPTION 'record_scan_event_v1 invalid organization_id' USING ERRCODE = '22P02';
  END;

  v_org := CASE
    WHEN COALESCE(public.is_platform_user(), FALSE) IS TRUE
      AND v_requested_org IS NOT NULL
      THEN v_requested_org
    ELSE v_home_org
  END;

  IF v_org IS NULL THEN
    RAISE EXCEPTION 'record_scan_event_v1 could not resolve organization_id';
  END IF;
  IF v_requested_org IS NOT NULL THEN
    PERFORM 1 FROM public.organizations o WHERE o.id = v_requested_org;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'record_scan_event_v1 organization_id not found' USING ERRCODE = '23503';
    END IF;
  END IF;
  IF NOT public.is_platform_user()
    AND public.current_user_scope_type() IS DISTINCT FROM 'tenant'
  THEN
    RAISE EXCEPTION 'record_scan_event_v1 requires tenant scope' USING ERRCODE = '42501';
  END IF;
  IF COALESCE(public.is_platform_user(), FALSE) IS DISTINCT FROM TRUE
    AND v_requested_org IS NOT NULL
    AND v_requested_org IS DISTINCT FROM v_home_org
  THEN
    RAISE EXCEPTION 'record_scan_event_v1 organization_id is outside caller tenant' USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(v_in) <> 'object' THEN
    RAISE EXCEPTION 'record_scan_event_v1 expects JSON object input' USING ERRCODE = '23514';
  END IF;

  IF v_idempotency IS NULL THEN
    RAISE EXCEPTION 'record_scan_event_v1 requires idempotency_key' USING ERRCODE = '23514';
  END IF;

  BEGIN v_stop_id := NULLIF(v_in->>'route_stop_id', '')::uuid; EXCEPTION WHEN others THEN v_stop_id := NULL; END;

  BEGIN v_run_id := NULLIF(v_in->>'route_run_id', '')::uuid; EXCEPTION WHEN others THEN v_run_id := NULL; END;

  -- Dispatch and the assigned driver keep their existing load scan paths.
  IF lower(btrim(v_in->>'scan_type')) = 'load'
     AND (v_in->>'route_run_id' IS NOT NULL OR v_in->>'route_stop_id' IS NOT NULL)
     AND NOT COALESCE(public.is_platform_user(), FALSE)
     AND NOT public.user_has_resource_capability_v1('routes', 'write', 'tenant', v_org)
     AND NOT EXISTS (
       SELECT 1
       FROM public.route_runs rr
       WHERE rr.organization_id = v_org
         AND rr.id = CASE
           WHEN v_stop_id IS NULL THEN v_run_id
           ELSE (
             SELECT rs.route_run_id
             FROM public.route_stops rs
             WHERE rs.id = v_stop_id AND rs.organization_id = v_org
               AND (v_run_id IS NULL OR rs.route_run_id = v_run_id)
           )
         END
         AND public.route_run_actor_can_read_v1(rr.organization_id, rr.id, rr.driver_user_id)
     ) THEN
    SELECT rr.id, rr.branch_id INTO v_load_route_id, v_load_branch_id
    FROM public.route_stops rs
    JOIN public.route_runs rr ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
    WHERE rs.id = v_stop_id AND rs.organization_id = v_org
      AND (NULLIF(v_in->>'route_run_id', '') IS NULL OR rr.id = (v_in->>'route_run_id')::uuid)
      AND (NULLIF(v_in->>'branch_id', '') IS NULL OR rr.branch_id = (v_in->>'branch_id')::uuid)
    FOR SHARE OF rr, rs;

    IF v_load_branch_id IS NULL
       OR NOT public.user_has_permission_v1('tasks.complete', v_org)
       OR NOT EXISTS (
         SELECT 1 FROM public.warehouse_route_manifest_visible_v1(v_load_route_id, 'route_execution_manifest.load') route
         WHERE route.branch_id = v_load_branch_id
       ) THEN
      RAISE EXCEPTION 'Route load scan requires an active warehouse assignment' USING ERRCODE = '42501';
    END IF;

    SELECT box.id INTO v_load_box_id
    FROM public.route_stops rs
    JOIN public.shipment_boxes box
      ON box.shipment_id = rs.shipment_id AND box.client_id = rs.client_id AND box.organization_id = rs.organization_id
    WHERE rs.id = v_stop_id AND rs.organization_id = v_org
      AND upper(box.barcode) = upper(btrim(v_in->>'barcode'))
    FOR SHARE OF box;

    IF v_load_box_id IS NULL THEN
      RAISE EXCEPTION 'Barcode does not match a parcel at this stop' USING ERRCODE = '23514';
    END IF;
    v_in := jsonb_set(v_in, '{branch_id}', to_jsonb(v_load_branch_id));
  END IF;

  SELECT d.scan_event_id
    INTO v_existing_scan_event_id
    FROM public.scan_event_dedupe d
   WHERE d.organization_id = v_org
     AND d.idempotency_key = v_idempotency
   LIMIT 1;

  IF v_existing_scan_event_id IS NOT NULL THEN
    IF v_load_route_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.scan_events se
      WHERE se.organization_id = v_org AND se.id = v_existing_scan_event_id
        AND se.actor_user_id = v_user AND se.scan_type = 'load'
        AND se.route_run_id = v_load_route_id AND se.route_stop_id = v_stop_id AND se.branch_id = v_load_branch_id
        AND upper(se.barcode) = upper(btrim(v_in->>'barcode'))
    ) THEN
      RAISE EXCEPTION 'Route load scan retry does not match the recorded scan' USING ERRCODE = '42501';
    END IF;
    IF lower(btrim(v_in->>'scan_type')) = 'stop_parcel' AND NOT EXISTS (
      SELECT 1 FROM public.scan_events se
      WHERE se.organization_id = v_org AND se.id = v_existing_scan_event_id
        AND se.actor_user_id = v_user AND se.scan_type = 'stop_parcel'
        AND se.route_stop_id = v_stop_id
        AND se.barcode = btrim(v_in->>'barcode')
        AND se.metadata->'scan_input_mode' IS NOT DISTINCT FROM v_in#>'{metadata,scan_input_mode}'
        AND se.metadata->'scan_reason_code' IS NOT DISTINCT FROM v_in#>'{metadata,scan_reason_code}'
        AND se.metadata->'scan_reason_note' IS NOT DISTINCT FROM v_in#>'{metadata,scan_reason_note}'
    ) THEN
      RAISE EXCEPTION 'Stop parcel scan retry does not match the recorded scan' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY SELECT v_existing_scan_event_id, FALSE;
    RETURN;
  END IF;

  v_scan_type := lower(NULLIF(btrim(COALESCE(v_in->>'scan_type', '')), ''));
  v_barcode := NULLIF(btrim(COALESCE(v_in->>'barcode', '')), '');

  IF v_scan_type IS NULL THEN
    RAISE EXCEPTION 'record_scan_event_v1 requires scan_type' USING ERRCODE = '23514';
  END IF;
  IF v_barcode IS NULL THEN
    RAISE EXCEPTION 'record_scan_event_v1 requires barcode' USING ERRCODE = '23514';
  END IF;

  BEGIN v_device_id := NULLIF(v_in->>'device_id', '')::uuid; EXCEPTION WHEN others THEN v_device_id := NULL; END;
  BEGIN v_ops_session_id := NULLIF(v_in->>'ops_session_id', '')::uuid; EXCEPTION WHEN others THEN v_ops_session_id := NULL; END;
  BEGIN v_branch_id := NULLIF(v_in->>'branch_id', '')::uuid; EXCEPTION WHEN others THEN v_branch_id := NULL; END;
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
       WHERE rs.id = v_stop_id;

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

  IF v_stop_id IS NULL AND v_run_id IS NOT NULL THEN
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

  -- Idempotency short-circuit.
  INSERT INTO public.scan_event_dedupe (organization_id, idempotency_key, scan_event_id, created_at)
  VALUES (v_org, v_idempotency, v_id, now())
  ON CONFLICT (organization_id, idempotency_key) DO NOTHING;

  IF NOT FOUND THEN
    SELECT d.scan_event_id INTO v_id
    FROM public.scan_event_dedupe d
    WHERE d.organization_id = v_org AND d.idempotency_key = v_idempotency
    LIMIT 1;
    IF v_load_route_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.scan_events se
      WHERE se.organization_id = v_org AND se.id = v_id
        AND se.actor_user_id = v_user AND se.scan_type = 'load'
        AND se.route_run_id = v_load_route_id AND se.route_stop_id = v_stop_id AND se.branch_id = v_load_branch_id
        AND upper(se.barcode) = upper(btrim(v_in->>'barcode'))
    ) THEN
      RAISE EXCEPTION 'Route load scan retry does not match the recorded scan' USING ERRCODE = '42501';
    END IF;
    IF lower(btrim(v_in->>'scan_type')) = 'stop_parcel' AND NOT EXISTS (
      SELECT 1 FROM public.scan_events se
      WHERE se.organization_id = v_org AND se.id = v_id
        AND se.actor_user_id = v_user AND se.scan_type = 'stop_parcel'
        AND se.route_stop_id = v_stop_id
        AND se.barcode = btrim(v_in->>'barcode')
        AND se.metadata->'scan_input_mode' IS NOT DISTINCT FROM v_in#>'{metadata,scan_input_mode}'
        AND se.metadata->'scan_reason_code' IS NOT DISTINCT FROM v_in#>'{metadata,scan_reason_code}'
        AND se.metadata->'scan_reason_note' IS NOT DISTINCT FROM v_in#>'{metadata,scan_reason_note}'
    ) THEN
      RAISE EXCEPTION 'Stop parcel scan retry does not match the recorded scan' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY SELECT v_id, FALSE;
    RETURN;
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

CREATE OR REPLACE FUNCTION public.route_run_scan_out_reconciliation_v1(
  p_route_run_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_route_run RECORD;
  v_expected RECORD;
  v_scan RECORD;
  v_stop_counts JSONB := '{}'::jsonb;
  v_stop_boxes JSONB := '{}'::jsonb;
  v_stop_legacy_scans JSONB := '{}'::jsonb;
  v_seen_boxes JSONB;
  v_stop_last_scan JSONB := '{}'::jsonb;
  v_expected_by_shipment JSONB := '{}'::jsonb;
  v_expected_by_barcode JSONB := '{}'::jsonb;
  v_expected_shipment_ids JSONB := '{}'::jsonb;
  v_expected_stop_sequence JSONB := '{}'::jsonb;
  v_expected_stop_count INT := 0;
  v_scanned_stop_count INT := 0;
  v_matched_scan_count INT := 0;
  v_missing_stop_count INT := 0;
  v_duplicate_scan_count INT := 0;
  v_unexpected_scan_count INT := 0;
  v_last_load_scanned_at TIMESTAMPTZ := NULL;
  v_missing_route_stop_ids JSONB := '[]'::jsonb;
  v_missing_shipment_ids JSONB := '[]'::jsonb;
  v_duplicate_route_stop_ids JSONB := '[]'::jsonb;
  v_unexpected_scan_event_ids JSONB := '[]'::jsonb;
  v_unexpected_barcodes JSONB := '[]'::jsonb;
  v_matched_route_stop_id UUID := NULL;
  v_count INT := 0;
  v_existing_last TEXT := NULL;
  v_existing_last_ts TIMESTAMPTZ := NULL;
BEGIN
  IF p_route_run_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT rr.id, rr.organization_id
    INTO v_route_run
    FROM public.route_runs rr
   WHERE rr.id = p_route_run_id
   LIMIT 1;

  IF v_route_run.id IS NULL THEN
    RETURN NULL;
  END IF;

  FOR v_expected IN
    SELECT
      rs.id AS route_stop_id,
      rs.shipment_id,
      rs.sequence_order,
      upper(NULLIF(btrim(COALESCE(s.tracking_number, '')), '')) AS tracking_upper
    FROM public.route_stops rs
    LEFT JOIN public.shipments s
      ON s.id = rs.shipment_id
     AND s.client_id = rs.client_id
    WHERE rs.route_run_id = v_route_run.id
      AND rs.shipment_id IS NOT NULL
    ORDER BY rs.sequence_order, rs.id
  LOOP
    v_expected_stop_count := v_expected_stop_count + 1;
    v_expected_stop_sequence := jsonb_set(
      v_expected_stop_sequence,
      ARRAY[v_expected.route_stop_id::text],
      to_jsonb(v_expected.sequence_order),
      TRUE
    );
    v_expected_shipment_ids := jsonb_set(
      v_expected_shipment_ids,
      ARRAY[v_expected.route_stop_id::text],
      to_jsonb(v_expected.shipment_id),
      TRUE
    );

    IF v_expected.shipment_id IS NOT NULL THEN
      v_expected_by_shipment := jsonb_set(
        v_expected_by_shipment,
        ARRAY[v_expected.shipment_id::text],
        to_jsonb(v_expected.route_stop_id),
        TRUE
      );
    END IF;

    IF v_expected.tracking_upper IS NOT NULL THEN
      v_expected_by_barcode := jsonb_set(
        v_expected_by_barcode,
        ARRAY[v_expected.tracking_upper],
        to_jsonb(v_expected.route_stop_id),
        TRUE
      );
    END IF;
  END LOOP;

  FOR v_scan IN
    SELECT
      se.id AS scan_event_id,
      se.route_stop_id,
      se.shipment_id,
      upper(NULLIF(btrim(COALESCE(se.barcode, '')), '')) AS barcode_upper,
      box.id::text AS load_box_id,
      se.captured_at
    FROM public.scan_events se
    LEFT JOIN public.shipment_boxes box
      ON box.id::text = se.metadata->>'route_load_box_id'
      AND box.organization_id = se.organization_id AND box.client_id = se.client_id
      AND box.shipment_id = se.shipment_id AND upper(box.barcode) = upper(btrim(se.barcode))
    WHERE se.organization_id = v_route_run.organization_id
      AND se.route_run_id = v_route_run.id
      AND lower(COALESCE(se.scan_type, '')) = 'load'
    ORDER BY se.captured_at DESC, se.id DESC
  LOOP
    v_matched_route_stop_id := NULL;

    IF v_scan.route_stop_id IS NOT NULL
       AND v_expected_stop_sequence ? v_scan.route_stop_id::text THEN
      v_matched_route_stop_id := v_scan.route_stop_id;
    ELSIF v_scan.shipment_id IS NOT NULL
       AND v_expected_by_shipment ? v_scan.shipment_id::text THEN
      v_matched_route_stop_id := (v_expected_by_shipment ->> v_scan.shipment_id::text)::uuid;
    ELSIF v_scan.barcode_upper IS NOT NULL
       AND v_expected_by_barcode ? v_scan.barcode_upper THEN
      v_matched_route_stop_id := (v_expected_by_barcode ->> v_scan.barcode_upper)::uuid;
    END IF;

    IF v_matched_route_stop_id IS NULL THEN
      v_unexpected_scan_count := v_unexpected_scan_count + 1;
      v_unexpected_scan_event_ids :=
        v_unexpected_scan_event_ids || jsonb_build_array(v_scan.scan_event_id);
      IF v_scan.barcode_upper IS NOT NULL THEN
        v_unexpected_barcodes :=
          v_unexpected_barcodes || jsonb_build_array(v_scan.barcode_upper);
      END IF;
      CONTINUE;
    END IF;

    v_matched_scan_count := v_matched_scan_count + 1;
    v_seen_boxes := COALESCE(v_stop_boxes->v_matched_route_stop_id::text, '{}'::jsonb);
    IF v_scan.load_box_id IS NULL OR v_seen_boxes = '{}'::jsonb OR v_seen_boxes ? v_scan.load_box_id THEN
      v_count := COALESCE((v_stop_counts ->> v_matched_route_stop_id::text)::INT, 0) + 1;
      v_stop_counts := jsonb_set(v_stop_counts, ARRAY[v_matched_route_stop_id::text], to_jsonb(v_count), TRUE);
    END IF;
    IF v_scan.load_box_id IS NULL THEN
      v_stop_legacy_scans := v_stop_legacy_scans || jsonb_build_object(v_matched_route_stop_id, TRUE);
    ELSE
      v_stop_boxes := v_stop_boxes || jsonb_build_object(
        v_matched_route_stop_id, v_seen_boxes || jsonb_build_object(v_scan.load_box_id, TRUE)
      );
    END IF;

    v_existing_last := NULLIF(v_stop_last_scan ->> v_matched_route_stop_id::text, '');
    v_existing_last_ts :=
      CASE
        WHEN v_existing_last IS NULL THEN NULL
        ELSE v_existing_last::timestamptz
      END;

    IF v_existing_last_ts IS NULL OR v_scan.captured_at > v_existing_last_ts THEN
      v_stop_last_scan := jsonb_set(
        v_stop_last_scan,
        ARRAY[v_matched_route_stop_id::text],
        to_jsonb(v_scan.captured_at),
        TRUE
      );
    END IF;

    IF v_last_load_scanned_at IS NULL OR v_scan.captured_at > v_last_load_scanned_at THEN
      v_last_load_scanned_at := v_scan.captured_at;
    END IF;
  END LOOP;

  FOR v_expected IN
    SELECT
      rs.id AS route_stop_id,
      rs.shipment_id,
      rs.sequence_order,
      (SELECT count(*) FROM public.shipment_boxes box
       WHERE box.shipment_id = rs.shipment_id AND box.client_id = rs.client_id
         AND box.organization_id = rs.organization_id) AS box_count
    FROM public.route_stops rs
    WHERE rs.route_run_id = v_route_run.id
      AND rs.shipment_id IS NOT NULL
    ORDER BY rs.sequence_order, rs.id
  LOOP
    v_count := COALESCE((v_stop_counts ->> v_expected.route_stop_id::text)::INT, 0);

    IF v_stop_legacy_scans ? v_expected.route_stop_id::text
       OR (v_count > 0 AND v_expected.box_count = (
         SELECT count(*) FROM jsonb_object_keys(COALESCE(v_stop_boxes->v_expected.route_stop_id::text, '{}'::jsonb))
       )) THEN
      v_scanned_stop_count := v_scanned_stop_count + 1;
    ELSE
      v_missing_stop_count := v_missing_stop_count + 1;
      v_missing_route_stop_ids :=
        v_missing_route_stop_ids || jsonb_build_array(v_expected.route_stop_id);
      v_missing_shipment_ids :=
        v_missing_shipment_ids || jsonb_build_array(v_expected.shipment_id);
    END IF;

    IF v_count > 1 THEN
      v_duplicate_scan_count := v_duplicate_scan_count + (v_count - 1);
      v_duplicate_route_stop_ids :=
        v_duplicate_route_stop_ids || jsonb_build_array(v_expected.route_stop_id);
    END IF;
  END LOOP;

  RETURN jsonb_strip_nulls(
    jsonb_build_object(
      'route_run_id', v_route_run.id,
      'expected_stop_count', v_expected_stop_count,
      'expected_shipment_count', v_expected_stop_count,
      'scanned_stop_count', v_scanned_stop_count,
      'scanned_shipment_count', v_scanned_stop_count,
      'matched_scan_count', v_matched_scan_count,
      'missing_stop_count', v_missing_stop_count,
      'duplicate_scan_count', v_duplicate_scan_count,
      'unexpected_scan_count', v_unexpected_scan_count,
      'last_load_scanned_at', v_last_load_scanned_at,
      'missing_route_stop_ids', NULLIF(v_missing_route_stop_ids, '[]'::jsonb),
      'missing_shipment_ids', NULLIF(v_missing_shipment_ids, '[]'::jsonb),
      'duplicate_route_stop_ids', NULLIF(v_duplicate_route_stop_ids, '[]'::jsonb),
      'unexpected_scan_event_ids', NULLIF(v_unexpected_scan_event_ids, '[]'::jsonb),
      'unexpected_barcodes', NULLIF(v_unexpected_barcodes, '[]'::jsonb),
      'ready_for_departure',
        CASE
          WHEN v_expected_stop_count > 0
           AND v_missing_stop_count = 0
           AND v_duplicate_scan_count = 0
           AND v_unexpected_scan_count = 0
          THEN TRUE
          ELSE FALSE
        END
    )
  );
END;
$function$;

COMMENT ON FUNCTION public.route_run_scan_out_reconciliation_v1(UUID)
  IS 'Canonical route-load scan reconciliation for a route run. Compares load scan_events against the planned route_stop shipment set and reports missing, duplicate, and unexpected scans; departure readiness requires a clean non-duplicate load.';

REVOKE ALL ON FUNCTION public.route_run_scan_out_reconciliation_v1(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.route_run_scan_out_reconciliation_v1(UUID) FROM anon;
REVOKE ALL ON FUNCTION public.route_run_scan_out_reconciliation_v1(UUID) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.route_run_scan_out_reconciliation_v1(UUID) TO authenticated, service_role;

COMMIT;
