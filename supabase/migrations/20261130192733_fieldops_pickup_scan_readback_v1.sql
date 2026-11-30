BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef('public.resolve_fieldops_pickups_v1(text,jsonb)'::regprocedure), E'\r\n', E'\n');
  quantity_anchor constant text := $sql$        ELSE 0
      END AS picked_qty,$sql$;
  -- A shipment-level scan is the parcel fallback only while no box barcodes exist.
  scan_quantity constant text := $sql$        ELSE LEAST(projection_seed.expected_qty, (
          WITH parcel_barcodes AS (
            SELECT b.barcode
            FROM public.shipment_boxes b
            WHERE b.organization_id = rs.organization_id AND b.client_id = rs.client_id
              AND b.shipment_id = rs.shipment_id
          )
          SELECT count(DISTINCT se.barcode)
          FROM public.scan_events se
          WHERE se.organization_id = rs.organization_id AND se.route_run_id = rr.id
            AND se.route_stop_id = rs.id AND se.client_id = rs.client_id
            AND se.shipment_id = rs.shipment_id AND se.scan_type = 'stop_parcel'
            AND (
              se.barcode IN (SELECT b.barcode FROM parcel_barcodes b)
              OR (se.barcode = s.tracking_number AND NOT EXISTS (SELECT 1 FROM parcel_barcodes))
            )
        ))::int
      END AS picked_qty,$sql$;
BEGIN
  IF cardinality(string_to_array(definition, quantity_anchor)) <> 2 THEN
    RAISE EXCEPTION 'Unexpected pickup readback definition while adding confirmed parcel scans';
  END IF;
  EXECUTE replace(definition, quantity_anchor, scan_quantity);
END;
$migration$;

REVOKE EXECUTE ON FUNCTION public.resolve_fieldops_pickups_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_pickups_v1(TEXT, JSONB) TO authenticated, service_role;

COMMIT;
