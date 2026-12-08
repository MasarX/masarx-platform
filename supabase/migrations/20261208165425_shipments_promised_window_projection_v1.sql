-- Project the promised delivery window on the shipments read contract (#2183).
-- public.shipments has carried typed promised_window_start_at and promised_window_end_at
-- since 202601212350_sla_promise_foundation.sql. Promise policy and delivery-slot writers set
-- them, and apply_shipment_planning_projection_v1 copies validated metadata keys into them.
-- The registry only listed promised_delivery_date, so readers never received the window.
-- Add only: existing columns, select, filters, scope and import contracts stay as they are.
-- ui_rpc_registry_v1 takes columns from the root row, so only the root row changes.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '10s';

DO $registry$
DECLARE
  window_fields CONSTANT jsonb := jsonb_build_array(
    jsonb_build_object(
      'key', 'promised_window_start_at',
      'label', 'Promised window start',
      'label_ar', 'بداية نافذة التسليم الموعودة',
      'format', 'datetime',
      'render_type', 'datetime',
      'edit_mode', 'none',
      'import', jsonb_build_object('enabled', FALSE)
    ),
    jsonb_build_object(
      'key', 'promised_window_end_at',
      'label', 'Promised window end',
      'label_ar', 'نهاية نافذة التسليم الموعودة',
      'format', 'datetime',
      'render_type', 'datetime',
      'edit_mode', 'none',
      'import', jsonb_build_object('enabled', FALSE)
    )
  );
  current_registry record;
  shipments_position text;
  shipments_resource jsonb;
  current_columns jsonb;
  anchor bigint;
  next_columns jsonb;
  next_value jsonb;
BEGIN
  IF (SELECT count(*) FROM pg_catalog.pg_attribute a
       WHERE a.attrelid = 'public.shipments'::regclass AND a.attnum > 0 AND NOT a.attisdropped
         AND a.atttypid = 'timestamptz'::regtype
         AND a.attname IN ('promised_window_start_at', 'promised_window_end_at')) <> 2 THEN
    RAISE EXCEPTION 'public.shipments promised window columns are missing or not timestamptz';
  END IF;

  SELECT s.id, s.scope_type, sv.value, sv.schema_version INTO STRICT current_registry
  FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
  WHERE s.category = 'ui_read_registry' AND s.scope_type = public.get_root_scope_type_key_v1()
    AND s.scope_id IS NULL
  FOR UPDATE OF s;

  SELECT (entry.ordinal - 1)::text, entry.value INTO STRICT shipments_position, shipments_resource
  FROM jsonb_array_elements(current_registry.value->'resources') WITH ORDINALITY AS entry(value, ordinal)
  WHERE entry.value->>'key' = 'shipments';

  current_columns := shipments_resource->'columns';
  IF COALESCE(NULLIF(btrim(shipments_resource->>'read_relation'), ''), shipments_resource->>'relation')
       IS DISTINCT FROM 'public.shipments'
     OR jsonb_typeof(current_columns) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Unexpected shipments projection in ui_read_registry settings row %', current_registry.id;
  END IF;

  -- Place the window right after the promised date, or at the end when the date is absent.
  SELECT COALESCE(max(c.ordinal) FILTER (WHERE c.value->>'key' = 'promised_delivery_date'), max(c.ordinal), 0)
    INTO anchor
  FROM jsonb_array_elements(current_columns) WITH ORDINALITY AS c(value, ordinal);

  SELECT COALESCE(jsonb_agg(merged.item ORDER BY merged.position, merged.sub), '[]'::jsonb)
    INTO next_columns
  FROM (
    SELECT c.value, c.ordinal, 0::bigint
      FROM jsonb_array_elements(current_columns) WITH ORDINALITY AS c(value, ordinal)
    UNION ALL
    SELECT f.value, anchor, f.ordinal
      FROM jsonb_array_elements(window_fields) WITH ORDINALITY AS f(value, ordinal)
     WHERE NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(current_columns) existing
        WHERE existing->>'key' = f.value->>'key'
     )
  ) AS merged(item, position, sub);

  next_value := jsonb_set(current_registry.value, ARRAY['resources', shipments_position, 'columns'], next_columns);
  IF next_value IS DISTINCT FROM current_registry.value THEN
    PERFORM public.upsert_settings_value_v1('ui_read_registry', current_registry.scope_type,
      NULL, next_value, 'migration:20261208165425_shipments_promised_window_projection_v1.sql',
      current_registry.schema_version, 'Project the promised delivery window on shipments');
  END IF;
END;
$registry$;

DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
COMMIT;
