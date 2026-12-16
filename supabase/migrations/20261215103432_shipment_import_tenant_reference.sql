-- 202605061330 replaced the shipment registry and 202605081900 restored
-- client and sender columns only. The scope editor also needs the tenant column.
BEGIN;
SET LOCAL lock_timeout = '30s';

DO $repair$
DECLARE
  registry RECORD;
  next_resources JSONB;
  tenant_column CONSTANT JSONB := '{
    "key":"organization_id", "label":"Organization", "edit_mode":"none", "render_type":"id",
    "import":{"enabled":false, "reference":{
      "resource":"organizations", "id_column":"id", "label_column":"name", "display_columns":["name"]
    }}
  }';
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
             AND resource#>>'{scope_columns,tenant}' = tenant_column->>'key'
             AND jsonb_typeof(resource->'columns') = 'array'
             AND NOT (resource->'columns' @> '[{"key":"organization_id"}]'::jsonb)
        THEN jsonb_set(resource, '{columns}', (resource->'columns') || tenant_column)
        ELSE resource END ORDER BY ordinal
    ) INTO next_resources
    FROM jsonb_array_elements(registry.value->'resources') WITH ORDINALITY AS r(resource, ordinal);

    IF next_resources IS DISTINCT FROM registry.value->'resources' THEN
      PERFORM public.upsert_settings_value_v1(
        'ui_read_registry', registry.scope_type, registry.scope_id,
        jsonb_set(registry.value, '{resources}', next_resources),
        'migration:20261215103432_shipment_import_tenant_reference.sql', registry.schema_version,
        'Restore the shipment import tenant reference without enabling file mapping'
      );
    END IF;
  END LOOP;
END;
$repair$;

DELETE FROM public.settings_cache WHERE starts_with(cache_key, 'ui_read_registry:');
COMMIT;
