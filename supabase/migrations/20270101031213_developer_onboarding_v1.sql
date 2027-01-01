BEGIN;
SET LOCAL lock_timeout = '30s';

-- Use the caller's grants and RLS throughout. A client cannot request tenant-wide
-- plugins or another client's connections, even with a hand-crafted RPC call.
CREATE FUNCTION api.developer_scope_v1(p_org uuid, p_client uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor text := public.current_user_scope_type();
BEGIN
  IF auth.uid() IS NULL OR p_org IS NULL OR p_org IS DISTINCT FROM public.current_user_org_id()
     OR actor IS NULL OR actor NOT IN ('tenant', 'client')
     OR (actor = 'client' AND (p_client IS NULL OR p_client IS DISTINCT FROM public.current_user_client_id()))
     OR (actor = 'tenant' AND p_client IS NOT NULL) THEN
    RAISE EXCEPTION 'developer_scope_denied' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('integrations.read');
  RETURN true;
END;
$$;

CREATE FUNCTION api.developer_onboarding_v1(p_org uuid, p_client uuid, p_page integer DEFAULT 0)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  plugins jsonb; connections jsonb; events jsonb;
  page_size CONSTANT integer := 25;
BEGIN
  PERFORM api.developer_scope_v1(p_org, p_client);
  IF p_page IS NULL OR p_page < 0 THEN RAISE EXCEPTION 'invalid_page'; END IF;
  IF p_client IS NULL AND public.user_has_capability_v1('integration_plugins.read') THEN
    SELECT coalesce(jsonb_agg(p), '[]') INTO plugins FROM (
      SELECT id, name FROM public.integration_plugins WHERE organization_id = p_org
      ORDER BY name, id LIMIT page_size OFFSET p_page::bigint * page_size
    ) p;
  END IF;
  IF public.user_has_capability_v1('automation_marketplace.manage_connections') THEN
    SELECT coalesce(jsonb_agg(c), '[]') INTO connections FROM (
      SELECT id, name, auth_type FROM public.integration_connections
      WHERE organization_id = p_org AND owner_scope_id = coalesce(p_client, p_org)
        AND owner_scope_type = CASE WHEN p_client IS NULL THEN 'tenant' ELSE 'client' END
        AND secret_storage_mode = 'vault' AND revoked_at IS NULL AND status NOT IN ('disabled','revoked')
      ORDER BY name, id LIMIT page_size OFFSET p_page::bigint * page_size
    ) c;
  END IF;
  IF public.user_has_capability_v1('webhooks.read') AND public.user_has_capability_v1('webhooks.write') THEN
    SELECT coalesce(jsonb_agg(e), '[]') INTO events FROM (
      SELECT event_key, version, title_en, title_ar FROM api.webhook_event_schema_catalog
      WHERE public.webhook_live_schema_supported_v1(event_key, version)
      ORDER BY event_key, version DESC LIMIT page_size OFFSET p_page::bigint * page_size
    ) e;
  END IF;
  RETURN jsonb_build_object('plugins', plugins, 'connections', connections, 'events', events,
    'canTest', public.user_has_capability_v1('integration_plugins.test'),
    'canCreate', public.user_has_capability_v1('integration_plugins.write'),
    'more', greatest(0, jsonb_array_length(plugins), jsonb_array_length(connections), jsonb_array_length(events)) = page_size);
END;
$$;

-- One transaction: a rejected schema leaves no orphan destination. Only allow
-- creation, so retrying a name can never redirect an existing subscription.
CREATE FUNCTION api.developer_subscribe_v1(p_org uuid, p_client uuid, p_target uuid, p_name text,
  p_url text, p_event text, p_version integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE destination public.webhook_destinations; subscription public.webhook_subscriptions;
BEGIN
  PERFORM api.developer_scope_v1(p_org, p_client);
  IF p_target IS NULL OR (p_client IS NOT NULL AND p_target <> p_client) THEN
    RAISE EXCEPTION 'developer_target_denied' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('webhooks.read');
  PERFORM public.assert_capability_v1('webhooks.write');
  IF p_url IS NULL OR p_url !~ '^https://[^/@?#[:space:]]+(/[^?#[:space:]]*)?$' OR p_version IS NULL THEN
    RAISE EXCEPTION 'developer_destination_invalid' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT FROM api.webhook_event_schema_catalog WHERE event_key = p_event AND version = p_version
      AND public.webhook_live_schema_supported_v1(event_key, version)) THEN
    RAISE EXCEPTION 'webhook_event_schema_not_found' USING ERRCODE = '22023';
  END IF;
  destination := public.upsert_webhook_destination_v1(jsonb_build_object(
    'organization_id', p_org, 'client_id', p_target, 'name', btrim(p_name), 'endpoint_url', p_url));
  subscription := public.upsert_webhook_subscription_v1(jsonb_build_object(
    'destination_id', destination.id, 'event_key', p_event, 'schema_version', p_version));
  RETURN jsonb_build_object('destination', destination.id, 'subscription', subscription.id,
    'event', subscription.event_key, 'version', subscription.schema_version, 'client', subscription.client_id);
END;
$$;

REVOKE ALL ON FUNCTION api.developer_scope_v1(uuid,uuid), api.developer_onboarding_v1(uuid,uuid,integer),
  api.developer_subscribe_v1(uuid,uuid,uuid,text,text,text,integer) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.developer_scope_v1(uuid,uuid), api.developer_onboarding_v1(uuid,uuid,integer),
  api.developer_subscribe_v1(uuid,uuid,uuid,text,text,text,integer) TO authenticated;
COMMIT;
