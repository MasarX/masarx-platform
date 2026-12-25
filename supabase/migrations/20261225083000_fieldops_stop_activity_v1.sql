-- Stop activity a driver can read.
-- Same signature and grants as 20261205160248. Only the timeline changes: it keeps
-- every field the prior release reads and adds key, outcome and at, so the app can
-- show the event in the display language and the organization's time zone.
BEGIN;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_stop_detail_contact_base_v1(
  p_stop_id UUID,
  p_active_role TEXT DEFAULT 'driver',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $$
DECLARE
  v_envelope JSONB;
  v_parcel_count INT;
  v_shipment_id TEXT;
  v_tracking_code TEXT;
  v_service_level TEXT;
  v_scan_done BOOLEAN := FALSE;
BEGIN
  v_envelope := public.resolve_fieldops_stop_detail_base_v1(p_stop_id, p_active_role, p_context);

  -- The base resolver authorized the stop above. Its timeline takes the last 12
  -- decision_log rows of any kind, and each stop read writes one, so reads push
  -- the real events out. Rebuild it from the events a driver can act on.
  SELECT jsonb_set(v_envelope, '{timeline}', COALESCE(jsonb_agg(
    jsonb_build_object(
      'id', event.id::text,
      'key', event.decision_point,
      'outcome', event.decision_outcome,
      'at', event.timestamp,
      'label', COALESCE(NULLIF(event.decision_reason, ''), event.decision_point),
      'time', to_char(event.timestamp AT TIME ZONE 'Asia/Riyadh', 'HH24:MI'),
      'icon', CASE event.decision_outcome WHEN 'failed' THEN 'alert' WHEN 'partial' THEN 'alert' ELSE 'check' END,
      'tone', CASE event.decision_outcome
        WHEN 'delivered' THEN 'success' WHEN 'failed' THEN 'danger' WHEN 'partial' THEN 'warning' ELSE 'neutral'
      END
    ) ORDER BY event.timestamp), '[]'::jsonb), TRUE)
  INTO v_envelope
  FROM (
    SELECT dl.id, dl.decision_point, dl.decision_outcome, dl.decision_reason, dl.timestamp
    FROM public.decision_log dl
    WHERE dl.organization_id = public.current_user_org_id()
      AND (
        (dl.resource_type = 'route_stop' AND dl.resource_id = p_stop_id)
        OR (dl.resource_type = 'shipment' AND dl.resource_id = NULLIF(v_envelope#>>'{meta,shipment_id}', '')::uuid)
      )
      AND (dl.decision_point, dl.decision_outcome) IN (
        ('submit_proof', 'delivered'), ('submit_proof', 'failed'), ('submit_proof', 'partial'),
        ('route_stop_finalize', 'updated'), ('induct_parcel', 'inducted'), ('mark_return_received', 'rto'),
        ('reschedule_stop', 'rescheduled'), ('reassign_stop', 'requested'),
        ('fieldops_reassignment_request', 'requested'), ('return_to_branch_intake', 'accepted'),
        ('shipment_cancel_update', 'updated'), ('shipment_update_apply', 'updated'),
        ('shipment_created_notification', 'queued')
      )
    ORDER BY dl.timestamp DESC
    LIMIT 12
  ) event;

  v_parcel_count := CASE
    WHEN jsonb_typeof(v_envelope->'parcels') = 'array' THEN jsonb_array_length(v_envelope->'parcels')
    ELSE 0
  END;
  v_shipment_id := NULLIF(v_envelope#>>'{meta,shipment_id}', '');

  IF v_parcel_count = 0 AND v_shipment_id IS NOT NULL THEN
    v_tracking_code := COALESCE(NULLIF(v_envelope->>'trackingCode', ''), NULLIF(v_envelope->>'id', ''), v_shipment_id);
    v_service_level := NULLIF(v_envelope#>>'{meta,service_level}', '');

    SELECT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(
        CASE
          WHEN jsonb_typeof(v_envelope->'proofChecklist') = 'array' THEN v_envelope->'proofChecklist'
          ELSE '[]'::jsonb
        END
      ) AS item
      WHERE item->>'key' = 'scan'
        AND item->>'status' = 'done'
    )
    INTO v_scan_done;

    v_envelope := jsonb_set(
      v_envelope,
      '{parcels}',
      jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
        'id', v_shipment_id,
        'code', v_tracking_code,
        'status', CASE WHEN v_scan_done THEN 'scanned' ELSE 'pending' END,
        'description', v_service_level,
        'source', 'shipment',
        'shipment_id', v_shipment_id
      ))),
      TRUE
    );

    IF NULLIF(v_envelope->>'parcelsTotalLabel', '') IS NULL THEN
      v_envelope := jsonb_set(v_envelope, '{parcelsTotalLabel}', to_jsonb('1x'::text), TRUE);
    END IF;
  END IF;

  RETURN v_envelope;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.resolve_fieldops_stop_detail_contact_base_v1(UUID, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_stop_detail_contact_base_v1(UUID, TEXT, JSONB) TO service_role;

COMMIT;
