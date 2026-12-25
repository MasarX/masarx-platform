-- FieldOps unload and receive scans: a loader checks in the parcels of a trip
-- or a warehouse transfer at their own hub, one scan per parcel.
--
-- Each accepted scan is one scan_events row (scan_type 'unload') written by
-- record_scan_event_v1, plus one receipt row that says the parcel is in. The
-- receipt is what an undo takes back; the scan itself stays in the history.
-- Finishing a transfer runs the Console arrival checkpoint, so both apps move a
-- transfer through the same task, workflow and status.
--
-- Effective grants: authenticated may call the five receiving functions (public
-- and api); each answers only an active loader with a warehouse assignment. The
-- table and the helpers are for the functions themselves. No capability changes.

BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

INSERT INTO public.lookup_values (
  lookup_definition_id, value, label, description, sort_order, is_default, metadata
)
SELECT d.id, c.value, c.label, c.label || ' decision audit category for the FieldOps loader.',
       c.sort_order, FALSE, jsonb_build_object('source', 'fieldops_piece_receiving_v1')
FROM public.lookup_definitions d
CROSS JOIN (VALUES
  ('fieldops_piece_receipt', 'FieldOps parcel receipt', 9345),
  ('fieldops_piece_receipt_undo', 'FieldOps parcel receipt undo', 9346),
  ('fieldops_receiving_finish', 'FieldOps unloading finish', 9347)
) AS c(value, label, sort_order)
WHERE d.category = 'decision_category'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

CREATE TABLE public.fieldops_piece_receipts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  branch_id UUID NOT NULL REFERENCES public.branches(id) ON DELETE CASCADE,
  warehouse_transfer_id UUID REFERENCES public.warehouse_transfers(id) ON DELETE CASCADE,
  route_run_id UUID REFERENCES public.route_runs(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  shipment_id UUID NOT NULL,
  shipment_box_id UUID REFERENCES public.shipment_boxes(id) ON DELETE CASCADE,
  scan_key UUID NOT NULL,
  scan_event_id UUID NOT NULL,
  received_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  undone_at TIMESTAMPTZ,
  undone_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  CONSTRAINT fieldops_piece_receipts_shipment_fk
    FOREIGN KEY (shipment_id, client_id) REFERENCES public.shipments(id, client_id) ON DELETE CASCADE,
  CONSTRAINT fieldops_piece_receipts_source_ck CHECK (num_nonnulls(warehouse_transfer_id, route_run_id) = 1),
  CONSTRAINT fieldops_piece_receipts_scan_key UNIQUE (organization_id, scan_key)
);
COMMENT ON TABLE public.fieldops_piece_receipts IS
  'Parcels a loader checked in from a trip or a warehouse transfer. A row with undone_at no longer counts.';

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'fieldops_piece_receipts', FALSE, FALSE, FALSE,
  'Each parcel a loader checked in, with received_at and undone_at. Reached only through the receiving functions; each answer is in decision_log.');

-- A parcel is in at most once per trip or transfer.
CREATE UNIQUE INDEX fieldops_piece_receipts_open_piece
  ON public.fieldops_piece_receipts (COALESCE(warehouse_transfer_id, route_run_id), COALESCE(shipment_box_id, shipment_id))
  WHERE undone_at IS NULL;
CREATE INDEX fieldops_piece_receipts_transfer_idx ON public.fieldops_piece_receipts (warehouse_transfer_id);
CREATE INDEX fieldops_piece_receipts_run_idx ON public.fieldops_piece_receipts (route_run_id);
CREATE INDEX fieldops_piece_receipts_shipment_idx ON public.fieldops_piece_receipts (shipment_id, client_id);
CREATE INDEX fieldops_piece_receipts_box_idx ON public.fieldops_piece_receipts (shipment_box_id);
CREATE INDEX fieldops_piece_receipts_branch_idx ON public.fieldops_piece_receipts (branch_id);
CREATE INDEX fieldops_piece_receipts_client_idx ON public.fieldops_piece_receipts (client_id);
CREATE INDEX fieldops_piece_receipts_received_by_idx ON public.fieldops_piece_receipts (received_by_user_id);
CREATE INDEX fieldops_piece_receipts_undone_by_idx ON public.fieldops_piece_receipts (undone_by_user_id);

ALTER TABLE public.fieldops_piece_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.fieldops_piece_receipts FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY fieldops_piece_receipts_internal ON public.fieldops_piece_receipts
  AS RESTRICTIVE FOR ALL TO service_role USING (FALSE) WITH CHECK (FALSE);

-- Every parcel due from one trip or transfer and whether it is in. A shipment
-- without boxes is one parcel, scanned by its tracking number. On a trip a
-- single-parcel shipment sorted into a bay after the seal check is in as well,
-- as the dock has always counted it.
CREATE OR REPLACE FUNCTION public.fieldops_receiving_pieces_v1(p_organization_id UUID, p_transfer_id UUID, p_run_id UUID)
RETURNS TABLE (
  client_id UUID, shipment_id UUID, shipment_box_id UUID, route_stop_id UUID, tracking_number TEXT,
  barcode TEXT, box_number INTEGER, box_total INTEGER, cold_chain BOOLEAN,
  is_received BOOLEAN, scan_key UUID, received_by_user_id UUID, received_at TIMESTAMPTZ
)
LANGUAGE sql
STABLE
SET search_path = public, extensions, pg_temp
AS $$
  WITH cargo AS (
    SELECT i.client_id, i.shipment_id, NULL::UUID AS route_stop_id
    FROM public.warehouse_transfer_items i
    WHERE i.transfer_id = p_transfer_id AND i.organization_id = p_organization_id
    UNION ALL
    SELECT DISTINCT ON (rs.client_id, rs.shipment_id) rs.client_id, rs.shipment_id, rs.id
    FROM public.route_stops rs
    WHERE rs.route_run_id = p_run_id AND rs.organization_id = p_organization_id AND rs.shipment_id IS NOT NULL
  ),
  pieces AS (
    SELECT c.client_id, c.shipment_id, b.id AS shipment_box_id, c.route_stop_id, s.tracking_number,
           COALESCE(b.barcode, s.tracking_number) AS barcode, COALESCE(b.box_number, 1) AS box_number,
           (count(*) OVER (PARTITION BY c.shipment_id))::int AS box_total,
           COALESCE(b.cold_chain, FALSE) AS cold_chain
    FROM cargo c
    JOIN public.shipments s
      ON s.id = c.shipment_id AND s.client_id = c.client_id AND s.organization_id = p_organization_id
    LEFT JOIN public.shipment_boxes b
      ON b.shipment_id = s.id AND b.client_id = s.client_id AND b.organization_id = s.organization_id
  )
  SELECT p.client_id, p.shipment_id, p.shipment_box_id, p.route_stop_id, p.tracking_number,
         p.barcode, p.box_number, p.box_total, p.cold_chain,
         r.id IS NOT NULL OR (p.box_total = 1 AND EXISTS (
           SELECT 1
           FROM public.route_runs rr
           JOIN public.fieldops_v2_inductions i
             ON i.organization_id = rr.organization_id AND i.shipment_id = p.shipment_id AND i.client_id = p.client_id
            AND i.created_at >= (rr.metadata->>'hub_received_at')::timestamptz
           WHERE rr.id = p_run_id AND rr.organization_id = p_organization_id
         )),
         r.scan_key, r.received_by_user_id, r.received_at
  FROM pieces p
  LEFT JOIN public.fieldops_piece_receipts r
    ON COALESCE(r.warehouse_transfer_id, r.route_run_id) = COALESCE(p_transfer_id, p_run_id)
   AND COALESCE(r.shipment_box_id, r.shipment_id) = COALESCE(p.shipment_box_id, p.shipment_id)
   AND r.organization_id = p_organization_id AND r.undone_at IS NULL;
$$;
REVOKE ALL ON FUNCTION public.fieldops_receiving_pieces_v1(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;

-- The trip or transfer, only when it is coming to a warehouse of the calling
-- loader. The same refusal covers another hub, another tenant and an unknown id.
CREATE OR REPLACE FUNCTION public.fieldops_receiving_source_v1(
  p_source_type TEXT, p_source_id UUID, p_lock BOOLEAN,
  OUT organization_id UUID, OUT branch_id UUID, OUT transfer_id UUID, OUT run_id UUID, OUT code TEXT, OUT stage TEXT
)
LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_scope RECORD;
BEGIN
  SELECT * INTO v_scope FROM public.fieldops_loader_scope_v1();
  organization_id := v_scope.organization_id;
  IF p_source_type = 'transfer' THEN
    IF p_lock THEN
      PERFORM 1 FROM public.warehouse_transfers wt
       WHERE wt.id = p_source_id AND wt.organization_id = v_scope.organization_id
         AND wt.to_branch_id = ANY(v_scope.branch_ids)
       FOR UPDATE;
    END IF;
    SELECT wt.id, wt.to_branch_id, COALESCE(wt.transfer_code, 'TR-' || substr(wt.id::text, 1, 8)),
           CASE wt.status WHEN 'in_transit' THEN 'open' WHEN 'draft' THEN 'not_ready' ELSE 'closed' END
      INTO transfer_id, branch_id, code, stage
      FROM public.warehouse_transfers wt
     WHERE wt.id = p_source_id AND wt.organization_id = v_scope.organization_id
       AND wt.to_branch_id = ANY(v_scope.branch_ids);
  ELSIF p_source_type = 'trip' THEN
    IF p_lock THEN
      PERFORM 1 FROM public.route_runs rr
       WHERE rr.id = p_source_id AND rr.organization_id = v_scope.organization_id
         AND lower(btrim(rr.metadata->>'dest_hub_id')) = ANY(v_scope.hub_refs)
       FOR UPDATE;
    END IF;
    SELECT rr.id, b.id, 'TRIP-' || substr(rr.id::text, 1, 8),
           CASE
             WHEN rr.status IN ('canceled', 'cancelled', 'closed') OR rr.metadata->>'stage' = 'reconciled' THEN 'closed'
             WHEN rr.metadata->>'stage' = 'gate-out' THEN 'open'
             ELSE 'not_ready'
           END
      INTO run_id, branch_id, code, stage
      FROM public.route_runs rr
      JOIN public.branches b
        ON b.organization_id = rr.organization_id AND b.id = ANY(v_scope.branch_ids)
       AND lower(btrim(rr.metadata->>'dest_hub_id')) IN (b.id::text, b.code)
     WHERE rr.id = p_source_id AND rr.organization_id = v_scope.organization_id
       AND rr.metadata->>'kind' IN ('trip', 'linehaul', 'transfer')
     ORDER BY b.id
     LIMIT 1;
  END IF;
  IF branch_id IS NULL THEN
    RAISE EXCEPTION 'This work is not coming to the caller''s warehouse' USING ERRCODE = '42501';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.fieldops_receiving_source_v1(TEXT, UUID, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fieldops_receiving_counts_v1(p_organization_id UUID, p_transfer_id UUID, p_run_id UUID)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = public, extensions, pg_temp
AS $$
  SELECT jsonb_build_object('expected', count(*), 'received', count(*) FILTER (WHERE p.is_received))
  FROM public.fieldops_receiving_pieces_v1(p_organization_id, p_transfer_id, p_run_id) p;
$$;
REVOKE ALL ON FUNCTION public.fieldops_receiving_counts_v1(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;

-- A scan may only name a phone registered to the person who scans.
CREATE OR REPLACE FUNCTION public.fieldops_receiving_assert_device_v1(p_organization_id UUID, p_device_id UUID)
RETURNS VOID
LANGUAGE plpgsql
STABLE
SET search_path = public, extensions, pg_temp
AS $$
BEGIN
  IF p_device_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.user_devices d
     WHERE d.id = p_device_id AND d.organization_id = p_organization_id AND d.user_id = auth.uid() AND d.revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'This phone is not registered to the caller' USING ERRCODE = '42501';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.fieldops_receiving_assert_device_v1(UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_receiving_v1()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_scope RECORD;
BEGIN
  SELECT * INTO v_scope FROM public.fieldops_loader_scope_v1();
  RETURN jsonb_build_object(
    'hub', (SELECT string_agg(b.name, ', ' ORDER BY b.name) FROM public.branches b
             WHERE b.id = ANY(v_scope.branch_ids) AND b.organization_id = v_scope.organization_id),
    'sources', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'type', w.type, 'id', w.id, 'code', w.code, 'origin', w.origin, 'hub', w.hub, 'ready', w.ready,
        'expected', (counts.value->>'expected')::int, 'received', (counts.value->>'received')::int
      ) ORDER BY w.ready DESC, w.due NULLS LAST, w.id)
      FROM (
        (SELECT 'transfer' AS type, wt.id, COALESCE(wt.transfer_code, 'TR-' || substr(wt.id::text, 1, 8)) AS code,
                origin.name AS origin, dest.name AS hub, TRUE AS ready, wt.planned_receive_at AS due,
                wt.id AS transfer_id, NULL::UUID AS run_id
           FROM public.warehouse_transfers wt
           JOIN public.branches origin ON origin.id = wt.from_branch_id
           JOIN public.branches dest ON dest.id = wt.to_branch_id
          WHERE wt.organization_id = v_scope.organization_id
            AND wt.to_branch_id = ANY(v_scope.branch_ids) AND wt.status = 'in_transit'
          ORDER BY wt.planned_receive_at NULLS LAST, wt.created_at
          LIMIT 100)
        UNION ALL
        (SELECT 'trip', rr.id, 'TRIP-' || substr(rr.id::text, 1, 8), rr.metadata->>'origin_hub_name', dest.name,
                rr.metadata->>'stage' = 'gate-out', NULL::timestamptz, NULL::UUID, rr.id
           FROM public.route_runs rr
           JOIN public.branches dest
             ON dest.organization_id = rr.organization_id AND dest.id = ANY(v_scope.branch_ids)
            AND lower(btrim(rr.metadata->>'dest_hub_id')) IN (dest.id::text, dest.code)
          WHERE rr.organization_id = v_scope.organization_id
            AND rr.metadata->>'kind' IN ('trip', 'linehaul', 'transfer')
            AND rr.metadata->>'stage' IN ('arrived', 'gate-out')
            AND rr.status NOT IN ('canceled', 'cancelled', 'closed')
          ORDER BY rr.created_at DESC
          LIMIT 100)
      ) w
      CROSS JOIN LATERAL (
        SELECT public.fieldops_receiving_counts_v1(v_scope.organization_id, w.transfer_id, w.run_id) AS value
      ) counts
      WHERE (counts.value->>'expected')::int > 0
    ), '[]'::jsonb)
  );
END;
$$;
REVOKE ALL ON FUNCTION public.resolve_fieldops_receiving_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_receiving_v1() TO authenticated;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_receiving_detail_v1(p_source_type TEXT, p_source_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_source RECORD;
BEGIN
  SELECT * INTO v_source FROM public.fieldops_receiving_source_v1(p_source_type, p_source_id, FALSE);
  RETURN jsonb_build_object(
    'type', p_source_type, 'id', p_source_id, 'code', v_source.code, 'stage', v_source.stage,
    'pieces', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', COALESCE(p.shipment_box_id, p.shipment_id), 'barcode', p.barcode, 'tracking', p.tracking_number,
        'box_number', p.box_number, 'box_total', p.box_total, 'cold_chain', p.cold_chain,
        'received', p.is_received, 'received_at', p.received_at,
        -- Only the person who scanned a parcel can take the scan back.
        'undo_key', CASE WHEN p.received_by_user_id = auth.uid() AND v_source.stage = 'open' THEN p.scan_key END
      ) ORDER BY p.tracking_number, p.box_number)
      FROM public.fieldops_receiving_pieces_v1(v_source.organization_id, v_source.transfer_id, v_source.run_id) p
    ), '[]'::jsonb)
  );
END;
$$;
REVOKE ALL ON FUNCTION public.resolve_fieldops_receiving_detail_v1(TEXT, UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_receiving_detail_v1(TEXT, UUID) TO authenticated;

-- p_scan: source_type, source_id, barcode, idempotency_key, device_id,
-- captured_at and metadata (which carries the device attestation, as in
-- record_scan_event_v1). A refusal names its reason in DETAIL.
CREATE OR REPLACE FUNCTION public.receive_fieldops_piece_v1(p_scan JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_org UUID;
  v_source RECORD;
  v_piece RECORD;
  v_code TEXT := upper(NULLIF(btrim(p_scan->>'barcode'), ''));
  v_type TEXT := p_scan->>'source_type';
  v_source_id UUID;
  v_key UUID;
  v_device UUID;
  v_captured TIMESTAMPTZ;
  v_request JSONB;
  v_answer JSONB;
  v_scan RECORD;
  v_reason TEXT;
BEGIN
  SELECT organization_id INTO v_org FROM public.fieldops_loader_scope_v1();
  BEGIN
    v_source_id := NULLIF(p_scan->>'source_id', '')::uuid;
    v_key := NULLIF(p_scan->>'idempotency_key', '')::uuid;
    v_device := NULLIF(p_scan->>'device_id', '')::uuid;
    v_captured := LEAST(COALESCE(NULLIF(p_scan->>'captured_at', '')::timestamptz, now()), now());
  EXCEPTION WHEN data_exception THEN
    RAISE EXCEPTION 'receive_fieldops_piece_v1: invalid request' USING ERRCODE = '22023';
  END;
  IF jsonb_typeof(p_scan) IS DISTINCT FROM 'object' OR v_code IS NULL OR char_length(v_code) > 200
     OR v_source_id IS NULL OR v_key IS NULL OR NOT isfinite(v_captured) THEN
    RAISE EXCEPTION 'receive_fieldops_piece_v1: invalid request' USING ERRCODE = '22023';
  END IF;

  PERFORM public.fieldops_receiving_assert_device_v1(v_org, v_device);

  v_request := jsonb_build_object('source_type', v_type, 'source_id', v_source_id, 'barcode', v_code);
  v_answer := public.fieldops_loader_replay_v1(v_org, 'fieldops_piece_receipt', v_key, v_request);
  IF v_answer IS NOT NULL THEN
    RETURN v_answer;
  END IF;

  SELECT * INTO v_source FROM public.fieldops_receiving_source_v1(v_type, v_source_id, TRUE);
  IF v_source.stage <> 'open' THEN
    v_reason := 'receiving_' || v_source.stage;
    RAISE EXCEPTION '%', v_reason USING ERRCODE = 'P0001', DETAIL = v_reason;
  END IF;

  -- The box label, or the tracking number when the shipment is one parcel.
  SELECT p.* INTO v_piece
  FROM public.fieldops_receiving_pieces_v1(v_org, v_source.transfer_id, v_source.run_id) p
  WHERE upper(p.barcode) = v_code OR (p.box_total = 1 AND upper(p.tracking_number) = v_code)
  ORDER BY upper(p.barcode) = v_code DESC
  LIMIT 1;
  IF NOT FOUND THEN
    -- A parcel of another organization is unknown here, not "expected elsewhere".
    v_reason := CASE WHEN EXISTS (
        SELECT 1 FROM public.shipment_boxes b WHERE b.organization_id = v_org AND upper(b.barcode) = v_code
        UNION ALL
        SELECT 1 FROM public.shipments s WHERE s.organization_id = v_org AND s.tracking_upper = v_code
      ) THEN 'receiving_not_expected' ELSE 'receiving_unknown' END;
    RAISE EXCEPTION '%', v_reason USING ERRCODE = 'P0001', DETAIL = v_reason;
  END IF;
  IF v_piece.is_received THEN
    RAISE EXCEPTION 'receiving_already_received' USING ERRCODE = 'P0001', DETAIL = 'receiving_already_received';
  END IF;

  SELECT * INTO v_scan FROM public.record_scan_event_v1(jsonb_strip_nulls(jsonb_build_object(
    'idempotency_key', 'fieldops_piece_receipt:' || v_key,
    'scan_type', 'unload',
    'barcode', v_piece.barcode,
    'client_id', v_piece.client_id,
    'shipment_id', v_piece.shipment_id,
    'branch_id', v_source.branch_id,
    'warehouse_transfer_id', v_source.transfer_id,
    'route_run_id', v_source.run_id,
    'route_stop_id', v_piece.route_stop_id,
    'device_id', v_device,
    'ops_session_id', (
      SELECT os.id FROM public.ops_sessions os
       WHERE os.organization_id = v_org AND os.actor_user_id = auth.uid() AND os.branch_id = v_source.branch_id
         AND os.session_type = 'warehouse_scan' AND os.status = 'open'
       ORDER BY os.opened_at DESC LIMIT 1),
    'captured_at', v_captured,
    'metadata', CASE WHEN jsonb_typeof(p_scan->'metadata') = 'object' THEN p_scan->'metadata' ELSE '{}'::jsonb END
                || jsonb_build_object('receipt', 'fieldops_piece_receipt')
  )));
  IF v_scan.created IS NOT TRUE THEN
    RAISE EXCEPTION 'receive_fieldops_piece_v1: scan key belongs to another scan' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.fieldops_piece_receipts (
    organization_id, branch_id, warehouse_transfer_id, route_run_id, client_id, shipment_id, shipment_box_id,
    scan_key, scan_event_id, received_by_user_id, received_at
  ) VALUES (
    v_org, v_source.branch_id, v_source.transfer_id, v_source.run_id, v_piece.client_id, v_piece.shipment_id,
    v_piece.shipment_box_id, v_key, v_scan.scan_event_id, auth.uid(), v_captured
  );

  RETURN public.fieldops_loader_decide_v1(
    v_org, 'fieldops_piece_receipt', v_key, v_request, 'shipment', v_piece.shipment_id, 'accepted',
    public.fieldops_receiving_counts_v1(v_org, v_source.transfer_id, v_source.run_id) || jsonb_build_object(
      'piece_id', COALESCE(v_piece.shipment_box_id, v_piece.shipment_id), 'barcode', v_piece.barcode,
      'scan_event_id', v_scan.scan_event_id));
END;
$$;
REVOKE ALL ON FUNCTION public.receive_fieldops_piece_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.receive_fieldops_piece_v1(JSONB) TO authenticated;

-- Takes back the caller's own scan while the unloading is still open. The scan
-- event stays; correcting a recorded warehouse checkpoint still needs approval.
CREATE OR REPLACE FUNCTION public.undo_fieldops_piece_receipt_v1(p_scan_key UUID, p_idempotency_key UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_org UUID;
  v_receipt public.fieldops_piece_receipts%ROWTYPE;
  v_source RECORD;
  v_request JSONB := jsonb_build_object('scan_key', p_scan_key);
  v_answer JSONB;
BEGIN
  SELECT organization_id INTO v_org FROM public.fieldops_loader_scope_v1();
  v_answer := public.fieldops_loader_replay_v1(v_org, 'fieldops_piece_receipt_undo', p_idempotency_key, v_request);
  IF v_answer IS NOT NULL THEN
    RETURN v_answer;
  END IF;
  SELECT * INTO v_receipt FROM public.fieldops_piece_receipts r
   WHERE r.organization_id = v_org AND r.scan_key = p_scan_key AND r.received_by_user_id = auth.uid();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'undo_fieldops_piece_receipt_v1: only your own scan can be undone' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_source FROM public.fieldops_receiving_source_v1(
    CASE WHEN v_receipt.warehouse_transfer_id IS NULL THEN 'trip' ELSE 'transfer' END,
    COALESCE(v_receipt.warehouse_transfer_id, v_receipt.route_run_id), TRUE);
  UPDATE public.fieldops_piece_receipts r
     SET undone_at = now(), undone_by_user_id = auth.uid()
   WHERE r.id = v_receipt.id AND r.undone_at IS NULL AND v_source.stage = 'open';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'receiving_closed' USING ERRCODE = 'P0001', DETAIL = 'receiving_closed';
  END IF;
  RETURN public.fieldops_loader_decide_v1(
    v_org, 'fieldops_piece_receipt_undo', p_idempotency_key, v_request, 'shipment', v_receipt.shipment_id, 'undone',
    public.fieldops_receiving_counts_v1(v_org, v_source.transfer_id, v_source.run_id) || jsonb_build_object(
      'piece_id', COALESCE(v_receipt.shipment_box_id, v_receipt.shipment_id), 'scan_event_id', v_receipt.scan_event_id));
END;
$$;
REVOKE ALL ON FUNCTION public.undo_fieldops_piece_receipt_v1(UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.undo_fieldops_piece_receipt_v1(UUID, UUID) TO authenticated;

-- p_missing is the number of missing parcels the loader saw. If it no longer
-- matches, nothing is closed and the loader looks again. The device is for the
-- arrival scan of a transfer.
CREATE OR REPLACE FUNCTION public.finish_fieldops_receiving_v1(
  p_source_type TEXT, p_source_id UUID, p_missing INTEGER, p_reason TEXT, p_device_id UUID, p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_org UUID;
  v_source RECORD;
  v_reason TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_request JSONB;
  v_answer JSONB;
  v_totals RECORD;
  v_receipt JSONB;
  v_claims TEXT := COALESCE(current_setting('request.jwt.claims', TRUE), '');
  v_status TEXT;
BEGIN
  SELECT organization_id INTO v_org FROM public.fieldops_loader_scope_v1();
  IF p_source_id IS NULL OR p_missing IS NULL OR p_missing < 0 OR char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'finish_fieldops_receiving_v1: invalid request' USING ERRCODE = '22023';
  END IF;
  PERFORM public.fieldops_receiving_assert_device_v1(v_org, p_device_id);
  v_request := jsonb_build_object('source_type', p_source_type, 'source_id', p_source_id,
                                  'missing', p_missing, 'reason', v_reason);
  v_answer := public.fieldops_loader_replay_v1(v_org, 'fieldops_receiving_finish', p_idempotency_key, v_request);
  IF v_answer IS NOT NULL THEN
    RETURN v_answer;
  END IF;

  SELECT * INTO v_source FROM public.fieldops_receiving_source_v1(p_source_type, p_source_id, TRUE);
  IF v_source.stage <> 'open' THEN
    RAISE EXCEPTION '%', 'receiving_' || v_source.stage
      USING ERRCODE = 'P0001', DETAIL = 'receiving_' || v_source.stage;
  END IF;

  SELECT count(*)::int AS expected, count(*) FILTER (WHERE p.is_received)::int AS received,
         count(*) FILTER (WHERE NOT p.is_received)::int AS missing,
         count(DISTINCT p.shipment_id)::int AS shipments,
         count(DISTINCT p.shipment_id) FILTER (WHERE NOT p.is_received)::int AS short_shipments,
         COALESCE(jsonb_agg(jsonb_build_object('shipment_id', p.shipment_id, 'barcode', p.barcode)
                            ORDER BY p.barcode) FILTER (WHERE NOT p.is_received), '[]'::jsonb) AS missing_pieces
    INTO v_totals
    FROM public.fieldops_receiving_pieces_v1(v_org, v_source.transfer_id, v_source.run_id) p;
  IF v_totals.missing <> p_missing OR v_totals.expected = 0 THEN
    RAISE EXCEPTION 'receiving_changed' USING ERRCODE = 'P0001', DETAIL = 'receiving_changed';
  END IF;
  IF v_totals.missing > 0 AND v_reason IS NULL THEN
    RAISE EXCEPTION 'receiving_reason_required' USING ERRCODE = 'P0001', DETAIL = 'receiving_reason_required';
  END IF;
  v_answer := jsonb_build_object('expected', v_totals.expected, 'received', v_totals.received, 'missing', v_totals.missing);
  v_receipt := jsonb_strip_nulls(v_answer || jsonb_build_object(
    'missing_pieces', v_totals.missing_pieces, 'reason', v_reason, 'closed_at', now(), 'closed_by', auth.uid()));

  IF v_source.run_id IS NOT NULL THEN
    UPDATE public.route_runs
       SET metadata = metadata || jsonb_build_object('stage', 'reconciled', 'hub_receipt', v_receipt), updated_at = now()
     WHERE id = v_source.run_id AND organization_id = v_org;
    v_status := 'reconciled';
  ELSE
    -- The Console arrival checkpoint: it completes the receive task, moves the
    -- workflow and sets the transfer received. The loader does not hold its
    -- capability, so it runs as this function for this one transfer only.
    PERFORM set_config('request.jwt.claims', jsonb_build_object(
      'role', 'service_role', 'sub', auth.uid(), 'organization_id', v_org, 'access_scope_type', 'tenant',
      'origin', 'finish_fieldops_receiving_v1', 'warehouse_transfer_id', v_source.transfer_id)::text, TRUE);
    BEGIN
      PERFORM public.ui_execute_warehouse_transfer_checkpoint_v1(
        'warehouse_transfers.scan_arrival', 'warehouse_transfers', ARRAY[v_source.transfer_id::text],
        v_source.transfer_id::text, 1, jsonb_strip_nulls(jsonb_build_object(
          'barcode', v_source.code, 'branch_id', v_source.branch_id, 'device_id', p_device_id, 'notes', v_reason,
          'idempotency_key', 'fieldops_receiving_finish:' || p_idempotency_key)));
      PERFORM set_config('request.jwt.claims', v_claims, TRUE);
    EXCEPTION WHEN OTHERS THEN
      PERFORM set_config('request.jwt.claims', v_claims, TRUE);
      RAISE;
    END;
    -- A shipment with any parcel missing is not received; Console reconciles it.
    UPDATE public.warehouse_transfers wt
       SET received_shipment_count = v_totals.shipments - v_totals.short_shipments,
           missing_shipment_count = v_totals.short_shipments,
           metadata = public.jsonb_deep_merge(COALESCE(wt.metadata, '{}'::jsonb), jsonb_build_object('receive', v_receipt)),
           updated_at = now()
     WHERE wt.id = v_source.transfer_id AND wt.organization_id = v_org
     RETURNING wt.status INTO v_status;
    IF v_status NOT IN ('received', 'reconciled') THEN
      RAISE EXCEPTION 'finish_fieldops_receiving_v1: the transfer did not move to received' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN public.fieldops_loader_decide_v1(
    v_org, 'fieldops_receiving_finish', p_idempotency_key, v_request,
    CASE WHEN v_source.run_id IS NULL THEN 'warehouse_transfer' ELSE 'route_run' END, p_source_id,
    CASE WHEN v_totals.missing > 0 THEN 'finished_short' ELSE 'finished' END,
    v_answer || jsonb_build_object('status', v_status));
END;
$$;
REVOKE ALL ON FUNCTION public.finish_fieldops_receiving_v1(TEXT, UUID, INTEGER, TEXT, UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.finish_fieldops_receiving_v1(TEXT, UUID, INTEGER, TEXT, UUID, UUID) TO authenticated;

-- The dock and the day count: a shipment whose every parcel was scanned off the
-- truck is received, as one sorted into a bay already was.
CREATE OR REPLACE FUNCTION public.fieldops_inbound_counts_v1(p_run public.route_runs, OUT expected INTEGER, OUT received INTEGER)
RETURNS RECORD
LANGUAGE sql
STABLE
SET search_path = public, extensions, pg_temp
AS $$
  WITH cargo AS (
    SELECT DISTINCT rs.shipment_id, rs.client_id
    FROM public.route_stops rs
    WHERE rs.route_run_id = p_run.id AND rs.organization_id = p_run.organization_id
      AND rs.shipment_id IS NOT NULL
  ),
  unloaded AS (
    SELECT p.shipment_id
    FROM public.fieldops_receiving_pieces_v1(p_run.organization_id, NULL, p_run.id) p
    WHERE p_run.metadata->>'hub_received_at' IS NOT NULL
    GROUP BY p.shipment_id
    HAVING bool_and(p.is_received)
  )
  SELECT
    CASE
      WHEN EXISTS (SELECT 1 FROM cargo) THEN (SELECT count(*)::int FROM cargo)
      WHEN p_run.metadata->>'total_parcels' ~ '^[0-9]{1,7}$' THEN (p_run.metadata->>'total_parcels')::int
      ELSE 0
    END,
    CASE WHEN EXISTS (SELECT 1 FROM cargo) THEN (
      SELECT count(*)::int FROM cargo
      WHERE p_run.metadata->>'hub_received_at' IS NOT NULL
        AND (cargo.shipment_id IN (SELECT u.shipment_id FROM unloaded u) OR EXISTS (
          SELECT 1 FROM public.fieldops_v2_inductions i
          WHERE i.organization_id = p_run.organization_id
            AND i.shipment_id = cargo.shipment_id AND i.client_id = cargo.client_id
            AND i.created_at >= (p_run.metadata->>'hub_received_at')::timestamptz
        ))
    ) END;
$$;
REVOKE ALL ON FUNCTION public.fieldops_inbound_counts_v1(public.route_runs) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION api.resolve_fieldops_receiving_v1() RETURNS JSONB
LANGUAGE sql STABLE SET search_path = public, extensions, pg_temp
AS $$ SELECT public.resolve_fieldops_receiving_v1(); $$;
REVOKE ALL ON FUNCTION api.resolve_fieldops_receiving_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.resolve_fieldops_receiving_v1() TO authenticated;

CREATE OR REPLACE FUNCTION api.resolve_fieldops_receiving_detail_v1(p_source_type TEXT, p_source_id UUID) RETURNS JSONB
LANGUAGE sql SET search_path = public, extensions, pg_temp
AS $$ SELECT public.resolve_fieldops_receiving_detail_v1(p_source_type, p_source_id); $$;
REVOKE ALL ON FUNCTION api.resolve_fieldops_receiving_detail_v1(TEXT, UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.resolve_fieldops_receiving_detail_v1(TEXT, UUID) TO authenticated;

CREATE OR REPLACE FUNCTION api.receive_fieldops_piece_v1(p_scan JSONB) RETURNS JSONB
LANGUAGE sql SET search_path = public, extensions, pg_temp
AS $$ SELECT public.receive_fieldops_piece_v1(p_scan); $$;
REVOKE ALL ON FUNCTION api.receive_fieldops_piece_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.receive_fieldops_piece_v1(JSONB) TO authenticated;

CREATE OR REPLACE FUNCTION api.undo_fieldops_piece_receipt_v1(p_scan_key UUID, p_idempotency_key UUID) RETURNS JSONB
LANGUAGE sql SET search_path = public, extensions, pg_temp
AS $$ SELECT public.undo_fieldops_piece_receipt_v1(p_scan_key, p_idempotency_key); $$;
REVOKE ALL ON FUNCTION api.undo_fieldops_piece_receipt_v1(UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.undo_fieldops_piece_receipt_v1(UUID, UUID) TO authenticated;

CREATE OR REPLACE FUNCTION api.finish_fieldops_receiving_v1(
  p_source_type TEXT, p_source_id UUID, p_missing INTEGER, p_reason TEXT, p_device_id UUID, p_idempotency_key UUID
) RETURNS JSONB
LANGUAGE sql SET search_path = public, extensions, pg_temp
AS $$ SELECT public.finish_fieldops_receiving_v1(p_source_type, p_source_id, p_missing, p_reason, p_device_id, p_idempotency_key); $$;
REVOKE ALL ON FUNCTION api.finish_fieldops_receiving_v1(TEXT, UUID, INTEGER, TEXT, UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.finish_fieldops_receiving_v1(TEXT, UUID, INTEGER, TEXT, UUID, UUID) TO authenticated;

COMMIT;
