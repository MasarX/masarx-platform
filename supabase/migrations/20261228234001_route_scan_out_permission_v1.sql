-- Issue #2227: every authenticated SECURITY DEFINER route reader must check
-- the caller's route permission before evaluating owner-protected data.
BEGIN;

SELECT pg_advisory_lock(hashtext('20261228234001_route_scan_out_permission_v1'));
SET search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout TO '30s';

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

  IF NOT (
    public.route_run_actor_can_read_v1(
      v_route_run.organization_id,
      p_route_run_id,
      NULL
    )
    OR EXISTS (
      SELECT 1
      FROM public.warehouse_route_manifest_visible_v1(
        p_route_run_id,
        'route_execution_manifest.read'
      ) AS visible
      WHERE visible.id = p_route_run_id
    )
  ) THEN
    RAISE EXCEPTION 'route_run_scan_out_reconciliation_v1 caller is not allowed to read route %', p_route_run_id
      USING ERRCODE = '42501';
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

COMMENT ON FUNCTION public.route_run_scan_out_reconciliation_v1(UUID) IS
  'Reconciles route-load scans for a caller who can read the route; service workflows retain their existing bypass.';

REVOKE ALL ON FUNCTION public.route_run_scan_out_reconciliation_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.route_run_scan_out_reconciliation_v1(UUID) TO authenticated, service_role;

SELECT pg_advisory_unlock(hashtext('20261228234001_route_scan_out_permission_v1'));
COMMIT;
