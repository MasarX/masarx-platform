-- Console V2 Developer Hub navigation.
-- Keep the role-aware Developer Hub discoverable from every stored navigation scope.

BEGIN;

SELECT pg_advisory_xact_lock(hashtext('20261230120003_console_v2_developer_hub_navigation_v1'));
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

DO $navigation$
DECLARE
  v_setting RECORD;
  v_current JSONB;
  v_sections JSONB;
  v_updated_sections JSONB;
  v_section JSONB;
  v_items JSONB;

  v_found_section BOOLEAN;

  v_developer_item JSONB := jsonb_build_object(
    'id', 'developer-hub',
    'key', 'developer-hub',
    'label', 'Developer Hub',
    'label_ar', 'مركز المطورين',
    'icon', 'code',
    'href', '/developer',
    'route', '/developer',
    'capability', 'api_gateway.read',
    'capabilities', jsonb_build_array(
      'api_gateway.read',
      'integrations.read',
      'webhooks.read',
      'token_rotation.read'
    ),
    'capability_any', jsonb_build_array(
      'api_gateway.read',
      'integrations.read',
      'webhooks.read',
      'token_rotation.read'
    )
  );
  v_actor CONSTANT TEXT := 'migration:20261230120003_console_v2_developer_hub_navigation_v1.sql';
BEGIN
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.schema_version,
           COALESCE(sv.value, s.cached_value, '{}'::jsonb) AS value
      FROM public.settings s
      JOIN public.settings_versions sv
        ON sv.id = s.settings_version_id
       AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'ui_navigation'
     ORDER BY s.id
     FOR UPDATE OF s, sv
  LOOP
    v_current := COALESCE(v_setting.value, '{}'::jsonb);
    CONTINUE WHEN jsonb_typeof(v_current) IS DISTINCT FROM 'object';

    v_sections := COALESCE(v_current#>'{apps,console,sections}', '[]'::jsonb);
    IF jsonb_typeof(v_sections) IS DISTINCT FROM 'array' THEN
      v_sections := '[]'::jsonb;
    END IF;

    v_updated_sections := '[]'::jsonb;
    v_found_section := FALSE;

    FOR v_section IN
      SELECT value FROM jsonb_array_elements(v_sections) AS value
    LOOP
      IF lower(COALESCE(v_section->>'id', v_section->>'key', '')) = 'developer' THEN
        v_found_section := TRUE;
        v_items := COALESCE(v_section->'items', '[]'::jsonb);
        IF jsonb_typeof(v_items) IS DISTINCT FROM 'array' THEN
          v_items := '[]'::jsonb;
        END IF;

        SELECT COALESCE(jsonb_agg(item ORDER BY ord), '[]'::jsonb) INTO v_items
          FROM jsonb_array_elements(v_items) WITH ORDINALITY AS entries(item, ord)
         WHERE COALESCE(item->>'route', item->>'href', '') <> '/developer'
           AND COALESCE(item->>'id', item->>'key', '') <> 'developer-hub';
        v_section := jsonb_set(v_section, '{items}', v_items || jsonb_build_array(v_developer_item));
      END IF;

      v_updated_sections := v_updated_sections || jsonb_build_array(v_section);
    END LOOP;

    IF NOT v_found_section THEN
      v_updated_sections := v_updated_sections || jsonb_build_array(
        jsonb_build_object(
          'id', 'developer',
          'label', 'Developer',
          'label_ar', 'المطورون',
          'items', jsonb_build_array(v_developer_item)
        )
      );
    END IF;

    v_current := jsonb_set(v_current, '{apps,console,sections}', v_updated_sections, TRUE);
    IF v_current IS DISTINCT FROM v_setting.value THEN
      PERFORM public.upsert_settings_value_v1(
        'ui_navigation',
        v_setting.scope_type,
        v_setting.scope_id,
        v_current,
        v_actor,
        COALESCE(v_setting.schema_version, 1),
        'Expose the Console V2 Developer Hub navigation'
      );
    END IF;
  END LOOP;

  DELETE FROM public.settings_cache
   WHERE cache_key LIKE 'ui_navigation:%';
END;
$navigation$;


-- Keep endpoint URLs, headers and authentication references out of the browser.
-- RLS enforces tenant/client scope in addition to the active organization filter.
CREATE FUNCTION api.developer_destinations_v1(p_organization_id UUID)
RETURNS TABLE(id UUID, name TEXT, enabled BOOLEAN, failure_count INTEGER)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path TO public, pg_temp AS $function$
BEGIN
  PERFORM public.assert_capability_v1('webhooks.read');
  RETURN QUERY SELECT d.id, d.name, d.enabled AND d.circuit_state <> 'disabled', d.failure_count
    FROM public.webhook_destinations d
   WHERE d.organization_id = p_organization_id
   ORDER BY d.updated_at DESC, d.id LIMIT 50;
END;
$function$;

-- Client-key shipment creation bypasses the staff gateway request list. Project only
-- successful creates for the caller's own client, never raw audit inputs or payloads.
CREATE FUNCTION public.client_shipment_requests_v1()
RETURNS TABLE(created_at TIMESTAMPTZ, shipment_id UUID)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_client public.clients := public.client_api_keys_client_v1(NULL, NULL);
BEGIN
  RETURN QUERY SELECT d.timestamp, d.resource_id
    FROM public.decision_log d
   WHERE d.organization_id = v_client.organization_id
     AND d.timestamp >= now() - interval '7 days'
     AND d.decision_category = 'client_api_keys'
     AND d.decision_point = 'client_api_gateway_intake_v1'
     AND d.decision_outcome = 'shipment_created'
     AND d.resource_type = 'shipment'
     AND d.decision_inputs->>'client_id' = v_client.id::text
   ORDER BY d.timestamp DESC, d.id LIMIT 50;
END;
$function$;
CREATE FUNCTION api.client_shipment_requests_v1()
RETURNS TABLE(created_at TIMESTAMPTZ, shipment_id UUID)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, pg_temp AS $function$
  SELECT * FROM public.client_shipment_requests_v1();
$function$;
REVOKE ALL ON FUNCTION public.client_shipment_requests_v1(), api.client_shipment_requests_v1(),
  api.developer_destinations_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_shipment_requests_v1(), api.client_shipment_requests_v1(),
  api.developer_destinations_v1(UUID) TO authenticated;
COMMIT;
