BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE VIEW public.v_operation_template_directory
WITH (security_invoker = true)
AS
SELECT
  ot.id,
  ot.provider_id,
  p.name AS provider_name,
  ot.operation_name,
  COALESCE(NULLIF(ot.metadata->>'kind', ''), 'action') AS kind,
  COALESCE(NULLIF(ot.metadata->>'category', ''), oh.ui_category, p.provider_type, 'workflow') AS category,
  ot.timeout_seconds,
  COALESCE(NULLIF(ot.metadata->>'description', ''), oh.ui_description, oh.ui_label, ot.operation_name) AS description,
  ot.handler_key,
  ot.handler_version,
  ot.call_type,
  ot.metadata,
  ot.metadata->'output_schema' AS output_schema,
  ot.metadata->'output_sample' AS output_sample,
  ot.created_at,
  ot.updated_at,
  ot.method
FROM public.operation_templates ot
JOIN public.providers p ON p.id = ot.provider_id
LEFT JOIN public.operation_handlers oh
  ON oh.handler_key = ot.handler_key
 AND oh.handler_version = ot.handler_version;

GRANT SELECT ON public.v_operation_template_directory TO authenticated, service_role, ui_rpc_executor;

DO $registry$
DECLARE
  current_registry record;
  resource_index text;
  resource jsonb;
BEGIN
  -- The scoped RPC uses the root resource's projection.
  SELECT s.id, s.scope_type, sv.value, sv.schema_version INTO STRICT current_registry
  FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
  WHERE s.category = 'ui_read_registry' AND s.scope_type = public.get_root_scope_type_key_v1()
    AND s.scope_id IS NULL
  FOR UPDATE OF s;

  SELECT (entry.ordinal - 1)::text, entry.value INTO STRICT resource_index, resource
  FROM jsonb_array_elements(current_registry.value->'resources') WITH ORDINALITY AS entry(value, ordinal)
  WHERE entry.value->>'key' = 'operation_templates';

  IF COALESCE(NULLIF(btrim(resource->>'read_relation'), ''), resource->>'relation')
       IS DISTINCT FROM 'public.v_operation_template_directory'
     OR jsonb_typeof(resource->'select') IS DISTINCT FROM 'array'
     OR resource->'select' = '[]'::jsonb THEN
    RAISE EXCEPTION 'Unexpected operation template projection in ui_read_registry settings row %', current_registry.id;
  END IF;

  IF NOT (resource->'select' ? 'method') THEN
    PERFORM public.upsert_settings_value_v1('ui_read_registry', current_registry.scope_type, NULL,
      jsonb_set(current_registry.value, ARRAY['resources', resource_index, 'select'],
        (resource->'select') || '["method"]'::jsonb),
      current_registry.schema_version, 'Restore saved HTTP method in operation template readback');
    DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
  END IF;
END;
$registry$;

COMMIT;
