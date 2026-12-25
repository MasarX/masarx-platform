-- A filter rule on a key the list does not have is refused instead of ignored.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- FieldOps narrows the task list by task type in a rule tree. The list never declared that column,
-- so the rule was ignored and every task was returned. Declare it wherever the list is configured.
DO $registry$
DECLARE
  v_setting record;
  v_next jsonb;
BEGIN
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, s.cached_value AS value, sv.schema_version
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE s.category = 'ui_read_registry'
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(s.cached_value->'resources') r
          WHERE r->>'key' = 'tasks' AND r->>'read_relation' = 'api.tasks_controls_v1'
            AND NOT (r->'select' ? 'task_type_key'))
     FOR UPDATE OF s
  LOOP
    SELECT jsonb_agg(CASE
        WHEN resource->>'key' = 'tasks' AND resource->>'read_relation' = 'api.tasks_controls_v1'
             AND NOT (resource->'select' ? 'task_type_key')
          THEN jsonb_set(jsonb_set(resource, '{select}', (resource->'select') || '["task_type_key"]'::jsonb),
            '{filters}', COALESCE(resource->'filters', '[]'::jsonb)
              || '[{"key":"task_type_key","column":"task_type_key","op":"eq"}]'::jsonb)
        ELSE resource END ORDER BY ordinal)
      INTO v_next
      FROM jsonb_array_elements(v_setting.value->'resources') WITH ORDINALITY AS resources(resource, ordinal);

    PERFORM public.upsert_settings_value_v1('ui_read_registry', v_setting.scope_type, v_setting.scope_id,
      jsonb_set(v_setting.value, '{resources}', v_next),
      'migration:20261225103000_ui_filter_tree_unknown_key_v1.sql', v_setting.schema_version,
      'Declare the task type column of the task list');
  END LOOP;
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
END;
$registry$;

CREATE OR REPLACE FUNCTION public.ui_read_caller_filter_sql_v1(p_filters jsonb, p_defs jsonb, p_projection_keys text[])
 RETURNS text
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_key TEXT;
  v_defs JSONB;
BEGIN
  IF p_filters IS NULL OR jsonb_typeof(p_filters) <> 'object' THEN
    RETURN NULL;
  END IF;

  WITH RECURSIVE filter_nodes(node) AS (
    SELECT p_filters
    UNION ALL
    SELECT rule
      FROM filter_nodes
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(node->'rules') = 'array'
          THEN node->'rules' ELSE '[]'::jsonb END
      ) rule
  ), caller_keys(key) AS (
    SELECT node->>'key' FROM filter_nodes
     WHERE p_filters ? 'rules'
       AND jsonb_typeof(node) = 'object'
       AND jsonb_typeof(node->'rules') IS DISTINCT FROM 'array'
    UNION ALL
    SELECT btrim(key) FROM jsonb_object_keys(p_filters) key
     WHERE NOT (p_filters ? 'rules')
  )
  SELECT def->>'key' INTO v_key
    FROM jsonb_array_elements(COALESCE(p_defs, '[]'::jsonb)) def
    JOIN caller_keys requested ON requested.key = def->>'key'
   WHERE NOT COALESCE(def->>'column' = ANY(p_projection_keys), FALSE)
   LIMIT 1;

  IF v_key IS NOT NULL THEN
    RAISE EXCEPTION 'ui_read_registry filter column not allowed: %', v_key;
  END IF;

  SELECT COALESCE(jsonb_agg(def ORDER BY ordinal), '[]'::jsonb) INTO v_defs
    FROM jsonb_array_elements(COALESCE(p_defs, '[]'::jsonb)) WITH ORDINALITY AS definitions(def, ordinal)
   WHERE def->>'column' = ANY(p_projection_keys);

  IF p_filters ? 'rules' THEN
    -- As in the flat form, a rule may name any column the caller can read, registered or not.
    SELECT v_defs || COALESCE(jsonb_agg(jsonb_build_object('key', name, 'column', name, 'op', 'eq')), '[]'::jsonb)
      INTO v_defs
      FROM unnest(p_projection_keys) AS name
     WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_defs) def WHERE def->>'key' = name);

    -- Leaving a rule out would answer with rows the caller asked to exclude.
    WITH RECURSIVE filter_nodes(node) AS (
      SELECT p_filters
      UNION ALL
      SELECT rule
        FROM filter_nodes
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(node->'rules') = 'array'
            THEN node->'rules' ELSE '[]'::jsonb END
        ) rule
    )
    SELECT node->>'key' INTO v_key
      FROM filter_nodes
     WHERE jsonb_typeof(node) = 'object'
       AND jsonb_typeof(node->'rules') IS DISTINCT FROM 'array'
       AND NULLIF(node->>'key', '') IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_defs) def WHERE def->>'key' = node->>'key')
     LIMIT 1;
    IF v_key IS NOT NULL THEN
      RAISE EXCEPTION 'ui_read_registry unknown filter key: %', v_key;
    END IF;

    RETURN public.ui_filter_tree_sql_v1(p_filters, v_defs, FALSE);
  END IF;
  RETURN public.ui_filter_flat_sql_v1(p_filters, v_defs, p_projection_keys);
END;
$function$;

REVOKE ALL ON FUNCTION public.ui_read_caller_filter_sql_v1(jsonb, jsonb, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_read_caller_filter_sql_v1(jsonb, jsonb, text[]) TO ui_rpc_executor;

COMMIT;
