BEGIN;

SET LOCAL search_path TO pg_catalog, pg_temp;
SET LOCAL lock_timeout = '30s';

DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef(
    'workflow_handlers.process_api_gateway_shipment_create_v1(public.outbound_calls,jsonb,public.api_gateway_requests,public.api_routes)'::regprocedure
  ), E'\r\n', E'\n');
  patch record;
BEGIN
  FOR patch IN
    SELECT * FROM (VALUES
      ('box count declaration', $prior$  v_box_count INT;
$prior$,
       $replacement$  v_box_count INT;
  v_has_requested_box_count BOOLEAN;
  v_previous_box_count INT;
  v_materialized_box_count BIGINT;
  v_highest_box_number INT;
$replacement$),
      ('box count default', $prior$  IF v_box_count IS NULL OR v_box_count <= 0 THEN
$prior$,
       $replacement$  v_has_requested_box_count := COALESCE(v_box_count > 0, FALSE);
  IF NOT v_has_requested_box_count THEN
$replacement$),
      ('reuse update', $prior$  IF v_operation IN ('reused', 'reused_client_reference') THEN
    UPDATE public.shipments
$prior$,
       $replacement$  IF v_operation IN ('reused', 'reused_client_reference') THEN
    -- Take the same shipment lock as label preparation before counting its rows.
    SELECT s.box_count
      INTO STRICT v_previous_box_count
      FROM public.shipments s
     WHERE s.id = v_shipment_id
       AND s.client_id = v_client
     FOR UPDATE;

    SELECT count(*), max(sb.box_number)
      INTO v_materialized_box_count, v_highest_box_number
      FROM public.shipment_boxes sb
     WHERE sb.shipment_id = v_shipment_id;

    IF v_materialized_box_count > 0 THEN
      IF NOT v_has_requested_box_count THEN
        v_box_count := GREATEST(v_previous_box_count, v_materialized_box_count, v_highest_box_number);
      ELSIF v_box_count < GREATEST(v_materialized_box_count, v_highest_box_number) THEN
        RAISE EXCEPTION 'shipment_box_count_below_materialized_boxes: shipment %', v_shipment_id;
      END IF;
    END IF;

    UPDATE public.shipments
$replacement$),
      ('reuse count assignment', $prior$        box_count = CASE
          WHEN public.shipments.box_count IS NULL OR public.shipments.box_count <= 1 THEN$prior$,
       $replacement$        box_count = CASE
          WHEN v_materialized_box_count > 0 THEN v_box_count
          WHEN public.shipments.box_count IS NULL OR public.shipments.box_count <= 1 THEN$replacement$),
      ('reuse update end', $prior$    WHERE id = v_shipment_id
      AND client_id = v_client;
  END IF;

  v_ref_meta :=$prior$,
       $replacement$    WHERE id = v_shipment_id
      AND client_id = v_client;

    IF v_materialized_box_count > 0 AND v_box_count > v_materialized_box_count THEN
      PERFORM public.ensure_shipment_boxes(v_shipment_id, v_box_count);
    END IF;
  END IF;

  v_ref_meta :=$replacement$)
    ) AS patches(site, prior, replacement)
  LOOP
    IF cardinality(string_to_array(definition, patch.prior)) <> 2 THEN
      RAISE EXCEPTION 'Expected one % in the API Gateway shipment-create definition', patch.site;
    END IF;
    definition := replace(definition, patch.prior, patch.replacement);
  END LOOP;

  EXECUTE definition;
END;
$migration$;

COMMIT;
