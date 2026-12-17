-- Portal sender shipment health (#1668). Configuration only: no table, function or grant changes.
-- The Portal shipment list counts through the existing scoped ui_resource_metrics_v1 read, which
-- applies each resource's capability and tenant, client or sender scope column on the server.
BEGIN;
SET LOCAL lock_timeout = '30s';

-- Late shipments: let callers compare the computed promise window end with the server clock
-- ('$now'). Every registry row that defines the shipments filter list gets the same filter.
DO $registry$
DECLARE
  registry RECORD;
  next_resources JSONB;
  late_filter CONSTANT JSONB :=
    '{"key":"promised_window_end_at","column":"promised_window_end_at","op":"lt"}';
BEGIN
  FOR registry IN
    SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'ui_read_registry'
      AND sv.value->'resources' @> '[{"key":"shipments"}]'::jsonb
    ORDER BY s.id
    FOR UPDATE OF s, sv
  LOOP
    SELECT jsonb_agg(
      CASE WHEN resource->>'key' = 'shipments'
             AND jsonb_typeof(resource->'filters') = 'array'
             AND NOT (resource->'filters' @> jsonb_build_array(jsonb_build_object('key', late_filter->>'key')))
        THEN resource
          || jsonb_build_object('filters', (resource->'filters') || jsonb_build_array(late_filter))
          -- Callers may filter only projected columns; the list already shows the promise window.
          || CASE
            WHEN jsonb_typeof(resource->'select') = 'array'
             AND NOT (resource->'select' ? (late_filter->>'column'))
              THEN jsonb_build_object('select',
                (resource->'select') || jsonb_build_array(late_filter->>'column'))
            ELSE '{}'::jsonb END
        ELSE resource END ORDER BY ordinal
    ) INTO next_resources
    FROM jsonb_array_elements(registry.value->'resources') WITH ORDINALITY AS r(resource, ordinal);

    IF next_resources IS DISTINCT FROM registry.value->'resources' THEN
      PERFORM public.upsert_settings_value_v1(
        'ui_read_registry', registry.scope_type, registry.scope_id,
        jsonb_set(registry.value, '{resources}', next_resources),
        'migration:20261217072128_portal_sender_shipment_health_v1.sql', registry.schema_version,
        'Let shipment reads count shipments past their promised delivery window'
      );
    END IF;
  END LOOP;
END;
$registry$;

-- Show the existing scoped shipment reporting in the Portal as well as the Console. Only the
-- migration-owned Console-only default changes; an explicitly customised value is preserved.
DO $reporting$
DECLARE
  dashboard RECORD;
BEGIN
  SELECT s.scope_type, sv.value, sv.schema_version INTO dashboard
  FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
  WHERE s.category = 'ui_dashboard_config'
    AND s.scope_type = public.get_root_scope_type_key_v1() AND s.scope_id IS NULL
  FOR UPDATE OF s, sv;

  IF FOUND AND dashboard.value#>'{shipment_reporting,app_keys}' = '["console"]'::jsonb THEN
    PERFORM public.upsert_settings_value_v1(
      'ui_dashboard_config', dashboard.scope_type, NULL,
      jsonb_set(dashboard.value, '{shipment_reporting,app_keys}', '["console","portal"]'::jsonb),
      'migration:20261217072128_portal_sender_shipment_health_v1.sql', dashboard.schema_version,
      'Show scoped shipment reporting to Portal senders'
    );
  END IF;
END;
$reporting$;

DELETE FROM public.settings_cache
 WHERE starts_with(cache_key, 'ui_read_registry:') OR starts_with(cache_key, 'ui_dashboard_config:');
COMMIT;
