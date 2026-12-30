-- BILL-01/BILL-10: enforce the centralized operation guard before shipment writes.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- The original statement-level meter remains responsible for one batched usage
-- event per organization. Its assertion must use the same standing guard as all
-- other operational write boundaries.
CREATE OR REPLACE FUNCTION public.saas_meter_shipments_v1()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_row RECORD;
BEGIN
  FOR v_row IN
    SELECT organization_id, count(*) AS quantity
    FROM new_rows
    GROUP BY organization_id
    ORDER BY organization_id
  LOOP
    BEGIN
      INSERT INTO public.usage_events (organization_id, metric_key, quantity, unit, occurred_at, metadata)
      VALUES (v_row.organization_id, 'shipments.created', v_row.quantity, 'count', now(), '{"source":"shipments"}');
    EXCEPTION WHEN check_violation THEN
      -- A missing monthly partition must not stop shipments. The total is still counted.
      RAISE WARNING 'usage_events could not record % shipments: %', v_row.quantity, SQLERRM;
      PERFORM public.saas_count_usage_v1(v_row.organization_id, 'shipments.created', now(), v_row.quantity);
    END;
    PERFORM public.assert_saas_operation_entitlement_v1(v_row.organization_id, 'shipments.created', v_row.quantity);
  END LOOP;
  RETURN NULL;
END;
$function$;

-- Guard before the row is written so a standing or operation denial fails closed
-- at the shipment boundary. The existing AFTER trigger still performs batched
-- metering and repeats the assertion as a defense in depth check.
CREATE TRIGGER saas_guard_shipments_created_before_v1
  BEFORE INSERT ON public.shipments
  FOR EACH ROW
  EXECUTE FUNCTION public.saas_guard_operation_row_v1('shipments.created');

COMMENT ON TRIGGER saas_guard_shipments_created_before_v1 ON public.shipments IS
  'Fail-closed centralized operation-entitlement guard for shipment creation.';

COMMIT;
