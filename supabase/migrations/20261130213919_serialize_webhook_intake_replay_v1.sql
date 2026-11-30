BEGIN;
SET LOCAL lock_timeout = '10s';

DO $patch$
DECLARE
  v_core TEXT := pg_get_functiondef('public.workflow_intake_webhook_core_v1(text,jsonb,text,jsonb)'::regprocedure);
  v_wrapper TEXT := pg_get_functiondef('public.workflow_intake_webhook(text,jsonb,text,jsonb)'::regprocedure);
  v_lookup CONSTANT TEXT := $old$  IF v_idempotency_key IS NOT NULL THEN
    SELECT ah.webhook_inbox_id,$old$;
  v_locked_lookup CONSTANT TEXT := $new$  IF v_idempotency_key IS NOT NULL THEN
    -- Under READ COMMITTED, the next statement sees the response committed by the lock holder.
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
      format('workflow_intake_webhook:%s:%s:%s', v_organization_id, v_source.id, v_idempotency_key), 0
    ));

    SELECT ah.webhook_inbox_id,$new$;
  v_projection CONSTANT TEXT := $old$  IF v_webhook_id IS NOT NULL AND jsonb_typeof(v_result->'body') = 'object' THEN
    SELECT wid.shipment_id, wid.tracking_number$old$;
  v_first_projection CONSTANT TEXT := $new$  -- Only the first emission can project the current shipment state into the stored ACK.
  IF v_webhook_id IS NOT NULL AND jsonb_typeof(v_result->'body') = 'object'
     AND v_result->>'ack_outcome' IS DISTINCT FROM 'ack_replayed' THEN
    SELECT wid.shipment_id, wid.tracking_number$new$;
BEGIN
  IF (length(v_core) - length(replace(v_core, v_lookup, ''))) IS DISTINCT FROM length(v_lookup)
     OR (length(v_wrapper) - length(replace(v_wrapper, v_projection, ''))) IS DISTINCT FROM length(v_projection) THEN
    RAISE EXCEPTION 'Unexpected webhook intake replay definition';
  END IF;

  EXECUTE replace(v_core, v_lookup, v_locked_lookup);
  EXECUTE replace(v_wrapper, v_projection, v_first_projection);
END;
$patch$;

REVOKE EXECUTE ON FUNCTION public.workflow_intake_webhook_core_v1(TEXT, JSONB, TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workflow_intake_webhook_core_v1(TEXT, JSONB, TEXT, JSONB)
  TO anon, authenticated, edge_webhook_role, service_role;

REVOKE EXECUTE ON FUNCTION public.workflow_intake_webhook(TEXT, JSONB, TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workflow_intake_webhook(TEXT, JSONB, TEXT, JSONB)
  TO anon, authenticated, edge_webhook_role, service_role;

COMMIT;
