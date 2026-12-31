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
COMMIT;
