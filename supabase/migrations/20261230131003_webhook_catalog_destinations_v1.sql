-- The dispatch resolver omits disabled/unsubscribed destinations and returns
-- routing material. This operator projection needs neither routing nor filters.
BEGIN;
CREATE OR REPLACE FUNCTION api.list_webhook_catalog_destinations_v1(
  p_organization_id uuid, p_client_id uuid, p_event_key text,
  p_after uuid DEFAULT NULL, p_limit integer DEFAULT 50
)
RETURNS TABLE (
  destination_id uuid, client_id uuid, name text, enabled boolean,
  circuit_state text, subscription_enabled boolean, schema_version integer
)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT d.id, d.client_id, d.name, d.enabled, d.circuit_state, s.enabled, s.schema_version
  FROM public.webhook_destinations d
  LEFT JOIN public.webhook_subscriptions s
    ON s.destination_id = d.id AND s.organization_id = d.organization_id
   AND s.client_id = d.client_id AND s.event_key = p_event_key
  WHERE d.organization_id = p_organization_id
    AND (p_client_id IS NULL OR d.client_id = p_client_id)
    AND (p_after IS NULL OR d.id > p_after)
  ORDER BY d.id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
$function$;

REVOKE ALL ON FUNCTION api.list_webhook_catalog_destinations_v1(uuid,uuid,text,uuid,integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.list_webhook_catalog_destinations_v1(uuid,uuid,text,uuid,integer)
  TO authenticated;

-- The required fifth argument keeps the four-argument PostgREST route unambiguous.
-- Lock in the same order as the sender and subscription writer. A catalog read
-- is only a snapshot, so keep the subscription pinned through the actual enqueue.
CREATE OR REPLACE FUNCTION api.send_webhook_test_event_v1(
  p_destination_id uuid, p_event_key text, p_payload jsonb, p_idempotency_key text,
  p_expected_schema_version integer
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  dest public.webhook_destinations;
  prior public.webhook_test_events;
  event_name text := lower(btrim(p_event_key));
BEGIN
  PERFORM public.assert_capability_v1('webhooks.write');
  SELECT * INTO dest FROM public.webhook_destinations d
    WHERE d.id = p_destination_id
      AND public.webhook_destination_scope_allowed_v1(d.organization_id, d.client_id)
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'webhook_destination_scope_denied' USING ERRCODE = '42501';
  END IF;

  -- An uncertain response can be retried after a subscription change. Pin the
  -- retry to the original version and let the sender verify its payload and key.
  SELECT * INTO prior FROM public.webhook_test_events t
    WHERE t.destination_id = dest.id AND t.idempotency_key = p_idempotency_key
    FOR SHARE;
  IF FOUND THEN
    IF prior.organization_id <> dest.organization_id OR prior.client_id <> dest.client_id
       OR prior.schema_version IS DISTINCT FROM p_expected_schema_version THEN
      RAISE EXCEPTION 'webhook_test_event_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
  ELSE
    PERFORM 1 FROM public.webhook_subscriptions s
      WHERE s.destination_id = dest.id AND s.organization_id = dest.organization_id
        AND s.client_id = dest.client_id AND s.event_key = event_name AND s.enabled
        AND s.schema_version = p_expected_schema_version
      FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'webhook_subscription_version_mismatch' USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN public.send_webhook_test_event_v1(dest.id, event_name, p_payload, p_idempotency_key);
END;
$function$;
REVOKE ALL ON FUNCTION api.send_webhook_test_event_v1(uuid,text,jsonb,text,integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.send_webhook_test_event_v1(uuid,text,jsonb,text,integer)
  TO authenticated;
COMMIT;
