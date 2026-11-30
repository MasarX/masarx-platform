BEGIN;

-- The geocode API calls the current execution path. The earlier renamed function has no caller.
REVOKE EXECUTE ON FUNCTION public.ui_execute_shipment_update_geocode_v1_base(text, text, text[], text, integer, jsonb) FROM authenticated;

COMMIT;
