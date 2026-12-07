DO $migration$
BEGIN
  PERFORM pg_catalog.set_config('lock_timeout', '10s', true);

  -- Keep action_data updates on their existing trigger. On insert, PostgreSQL
  -- sorts insert_sync after delivery_attempt_contract, which writes the JSON.
  CREATE OR REPLACE TRIGGER trg_shipment_actions_delivery_attempt_columns_sync
    BEFORE UPDATE OF action_data ON public.shipment_actions
    FOR EACH ROW
    EXECUTE FUNCTION public.sync_shipment_action_delivery_attempt_columns_v1();

  CREATE OR REPLACE TRIGGER trg_shipment_actions_delivery_attempt_insert_sync
    BEFORE INSERT ON public.shipment_actions
    FOR EACH ROW
    EXECUTE FUNCTION public.sync_shipment_action_delivery_attempt_columns_v1();

  -- The other attempt columns are generated from action_data. Set only the
  -- missing timestamp so action_data update triggers do not run on history.
  UPDATE public.shipment_actions
     SET delivery_attempted_at = btrim(action_data #>> '{delivery_attempt,attempted_at}')::timestamptz
   WHERE delivery_attempted_at IS NULL
     AND pg_catalog.pg_input_is_valid(
       btrim(action_data #>> '{delivery_attempt,attempted_at}'), 'timestamp with time zone'
     );
END;
$migration$;
