-- BILL-01/BILL-10: validate shipment quota after metering against the committed total.
-- The AFTER statement trigger writes one usage_events row per organization. The usage_events
-- counter trigger has already included that quantity when the entitlement is checked, so the
-- post-write assertion must inspect the total with zero additional quantity.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.saas_meter_shipments_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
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

    -- usage_events_count_v1 has already added v_row.quantity to the monthly counter. Validate
    -- the resulting total without adding the batch a second time at the quota boundary.
    PERFORM public.assert_saas_operation_entitlement_v1(v_row.organization_id, 'shipments.created', 0);
  END LOOP;
  RETURN NULL;
END;
$function$;

COMMIT;
