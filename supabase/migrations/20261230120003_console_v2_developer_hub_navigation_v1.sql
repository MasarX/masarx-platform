-- Console V2 Developer Hub navigation.
-- Keep the role-aware Developer Hub discoverable from every stored navigation scope.

BEGIN;

SELECT pg_advisory_lock(hashtext('20261230120003_console_v2_developer_hub_navigation_v1'));
SET search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

DO $navigation$
DECLARE
  v_setting RECORD;
  v_current JSONB;
  v_sections JSONB;
  v_updated_sections JSONB;
  v_section JSONB;
  v_items JSONB;
  v_updated_items JSONB;
  v_item JSONB;
  v_found_section BOOLEAN;
  v_item_route TEXT;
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
      'integration_plugins.read',
      'observability.read'
    ),
    'capability_any', jsonb_build_array(
      'api_gateway.read',
      'integrations.read',
      'webhooks.read',
      'integration_plugins.read',
      'observability.read'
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

        v_updated_items := '[]'::jsonb;
        FOR v_item IN
          SELECT value FROM jsonb_array_elements(v_items) AS value
        LOOP
          v_item_route := COALESCE(v_item->>'route', v_item->>'href', '');
          CONTINUE WHEN v_item_route = '/developer'
            OR COALESCE(v_item->>'id', v_item->>'key', '') = 'developer-hub';
          v_updated_items := v_updated_items || jsonb_build_array(v_item);
        END LOOP;

        v_section := v_section
          || jsonb_build_object('id', 'developer', 'label', 'Developer', 'label_ar', 'المطورون');
        v_section := jsonb_set(
          v_section,
          '{items}',
          v_updated_items || jsonb_build_array(v_developer_item),
          TRUE
        );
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

SELECT pg_advisory_unlock(hashtext('20261230120003_console_v2_developer_hub_navigation_v1'));

COMMIT;
