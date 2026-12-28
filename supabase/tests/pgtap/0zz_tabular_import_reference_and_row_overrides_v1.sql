BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(9);

SELECT has_function(
  'public',
  'ui_read_registry_enrich_reference_import_v1',
  ARRAY['jsonb'],
  'public.ui_read_registry_enrich_reference_import_v1 exists'
);

SELECT has_function(
  'public',
  'tabular_import_materialize_row_overrides_v1',
  ARRAY['jsonb'],
  'public.tabular_import_materialize_row_overrides_v1 exists'
);

SELECT has_function(
  'public',
  'tabular_import_prepare_v1',
  ARRAY['jsonb'],
  'public.tabular_import_prepare_v1 exists after row override wrapper update'
);

SELECT has_function(
  'public',
  'ui_resolve_import_scope_context_v1',
  ARRAY['jsonb'],
  'public.ui_resolve_import_scope_context_v1 exists'
);

SELECT has_function(
  'public',
  'ui_tabular_import_profiles_v1',
  ARRAY['text', 'jsonb'],
  'public.ui_tabular_import_profiles_v1(text, jsonb) exists for scope-aware profile lookup'
);

-- All registry assertions use the same scope and unchanged settings.
CREATE TEMP TABLE import_registry ON COMMIT DROP AS
SELECT public.ui_read_registry_v1() AS registry;

SELECT ok(
  EXISTS (
    SELECT 1
      FROM jsonb_array_elements((SELECT registry FROM pg_temp.import_registry)->'resources') AS resource(value)
      CROSS JOIN LATERAL jsonb_array_elements(resource.value->'columns') AS col(value)
     WHERE resource.value->>'key' = 'shipments'
       AND col.value->>'key' = resource.value#>>'{scope_columns,tenant}'
       AND col.value#>>'{import,reference,resource}' = 'organizations'
       AND col.value#>>'{import,enabled}' = 'false'
  ),
  'shipments expose a tenant picker without allowing organization mapping from a file'
);

SELECT ok(
  EXISTS (
    SELECT 1
      FROM jsonb_array_elements((SELECT registry FROM pg_temp.import_registry)->'resources') AS resource(value)
      JOIN LATERAL jsonb_array_elements(COALESCE(resource.value->'columns', '[]'::jsonb)) AS column_value(value) ON TRUE
     WHERE resource.value->>'key' = 'recipients'
       AND column_value.value->>'key' = 'client_id'
       AND COALESCE(column_value.value#>>'{import,reference,resource}', '') = 'clients'
  ),
  'ui_read_registry_v1 exposes recipients.client_id as a clients reference'
);

SELECT ok(
  EXISTS (
    SELECT 1
      FROM jsonb_array_elements((SELECT registry FROM pg_temp.import_registry)->'resources') AS resource(value)
      JOIN LATERAL jsonb_array_elements(COALESCE(resource.value->'columns', '[]'::jsonb)) AS column_value(value) ON TRUE
     WHERE resource.value->>'key' = 'shipments'
       AND column_value.value->>'key' = 'sender_id'
       AND COALESCE(column_value.value#>>'{import,reference,resource}', '') = 'senders'
  ),
  'ui_read_registry_v1 exposes shipments.sender_id as a senders reference'
);

SELECT ok(
  EXISTS (
    SELECT 1
      FROM pg_proc
     WHERE proname = 'tabular_import_materialize_row_overrides_v1'
      AND pg_get_function_result(oid) = 'jsonb'
  ),
  'row override materialization keeps a JSONB-to-JSONB wrapper contract'
);

SELECT * FROM finish();

ROLLBACK;
