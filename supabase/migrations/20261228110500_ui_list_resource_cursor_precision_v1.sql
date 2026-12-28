-- Migration: preserve exact cursor values for bigint and numeric sorts and fail closed for JSON/JSONB cursors.
-- This append-only replacement retains the ui_list_resource_v1 contract and RLS behavior.
--
-- Migration: add keyset cursor pagination to ui_list_resource_v1 while preserving
-- full OFFSET compatibility and the existing 5-parameter RPC signature.
--
-- Benefits for high-volume feeds (shipments, drivers, tenants, invoices, tracking):
--   1. Keyset seek via p_sort->'cursor' eliminates O(offset + limit) row discards on deep pages.
--   2. Deterministic id tie-breaking prevents duplicate or skipped rows across concurrent writes.
--   3. LIMIT (v_limit + 1) lookahead computes has_more and next_cursor in the same query.
--   4. Cursor pages skip the redundant second COUNT(*)/EXPLAIN query (1 query/page instead of 2).

BEGIN;

DO $grant$
BEGIN
  EXECUTE format('GRANT ui_rpc_executor TO %I WITH INHERIT TRUE, SET FALSE', current_user);
END;
$grant$;

CREATE OR REPLACE FUNCTION public.ui_list_resource_v1(
  p_resource text,
  p_filters jsonb DEFAULT '{}'::jsonb,
  p_limit integer DEFAULT 50,
  p_offset integer DEFAULT 0,
  p_sort jsonb DEFAULT NULL::jsonb
)
 RETURNS jsonb
 LANGUAGE plpgsql
 VOLATILE
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_registry JSONB := public.ui_rpc_registry_v1(v_scope_type, v_scope_id);
  v_pagination JSONB := public.resolve_settings_merged('ui_pagination', v_scope_type, v_scope_id);
  v_max_page_size INT := 200;
  v_resource JSONB;
  v_relation TEXT;
  v_schema TEXT;
  v_table TEXT;
  v_relid REGCLASS;
  v_id_column TEXT;
  v_capability TEXT;
  v_select_cols TEXT;
  v_projection_keys TEXT[];
  v_sort_col TEXT;
  v_sort_dir TEXT;
  v_sort_key TEXT;
  v_sort_dir_input TEXT;
  v_group_key TEXT;
  v_group_sort TEXT;
  v_order_sql TEXT;
  v_where TEXT := 'TRUE';
  v_scope_where TEXT;
  v_filter_sql TEXT;
  v_base_filter_sql TEXT;
  v_cursor JSONB := NULL;
  v_cursor_id TEXT;
  v_cursor_sort_val TEXT;
  v_cursor_sort_val_type TEXT;
  v_cursor_sort_expr TEXT;
  v_cursor_sort_is_null BOOLEAN := FALSE;
  v_id_type TEXT;
  v_sort_type TEXT;
  v_keyset_where TEXT := NULL;
  v_page_where TEXT;
  v_relkind CHAR;
  v_rls_enabled BOOLEAN;
  v_reloptions TEXT[];
  v_view_security_invoker BOOLEAN := FALSE;
  v_sql TEXT;
  v_items JSONB := '[]'::jsonb;
  v_total BIGINT := 0;
  v_total_strategy TEXT := 'exact';
  v_total_is_estimate BOOLEAN := FALSE;
  v_estimate_filtered_totals BOOLEAN := TRUE;
  v_has_caller_filters BOOLEAN := FALSE;
  v_explain JSONB;
  v_limit INT;
  v_fetch_limit INT;
  v_page_offset INT;
  v_page_rows BIGINT;
  v_page_distinct_ids BIGINT;
  v_has_repeated_ids BOOLEAN := FALSE;
  v_has_more BOOLEAN := FALSE;
  v_last_item JSONB;
  v_next_cursor JSONB := NULL;
BEGIN
  IF v_pagination IS NOT NULL THEN
    v_max_page_size := COALESCE((v_pagination->>'max_page_size')::int, v_max_page_size);
  END IF;
  v_max_page_size := LEAST(GREATEST(v_max_page_size, 1), 1000);

  IF p_resource IS NULL OR btrim(p_resource) = '' THEN
    RAISE EXCEPTION 'ui_list_resource_v1 requires resource key';
  END IF;

  SELECT value
    INTO v_resource
    FROM jsonb_array_elements(v_registry->'resources') AS value
   WHERE value->>'key' = p_resource
   LIMIT 1;

  IF v_resource IS NULL THEN
    RAISE EXCEPTION 'ui_list_resource_v1 unknown resource %', p_resource;
  END IF;

  PERFORM public.ui_assert_resource_read_scope_v1(v_resource, v_scope_type, v_scope_id);
  v_relation := COALESCE(NULLIF(btrim(v_resource->>'read_relation'), ''), v_resource->>'relation');
  v_id_column := COALESCE(v_resource->>'id_column', 'id');
  v_capability := v_resource->>'capability_read';
  v_total_strategy := lower(COALESCE(NULLIF(v_resource->>'total_strategy', ''), v_total_strategy));
  IF v_total_strategy NOT IN ('exact', 'estimate', 'capped') THEN
    v_total_strategy := 'exact';
  END IF;
  v_estimate_filtered_totals := CASE lower(COALESCE(v_resource->>'estimate_filtered_totals', 'true'))
    WHEN 'false' THEN FALSE
    WHEN '0' THEN FALSE
    WHEN 'no' THEN FALSE
    WHEN 'off' THEN FALSE
    ELSE TRUE
  END;
  v_has_caller_filters := COALESCE(jsonb_typeof(p_filters) = 'object' AND p_filters <> '{}'::jsonb, FALSE);

  IF v_relation IS NULL OR btrim(v_relation) = '' THEN
    RAISE EXCEPTION 'ui_get_resource_v1 resource missing relation';
  END IF;
  v_sort_col := COALESCE(v_resource#>>ARRAY['default_sort', 'column'], v_id_column);
  v_sort_dir := COALESCE(NULLIF(lower(v_resource#>>ARRAY['default_sort', 'direction']), ''), 'desc');

  IF v_capability IS NOT NULL THEN
    PERFORM public.assert_capability_v1(v_capability, v_scope_type, v_scope_id);
  END IF;

  v_schema := split_part(v_relation, '.', 1);
  v_table := split_part(v_relation, '.', 2);
  IF v_table IS NULL OR v_table = '' THEN
    v_schema := 'public';
    v_table := v_relation;
  END IF;

  v_relid := to_regclass(format('%I.%I', v_schema, v_table));
  IF v_relid IS NULL THEN
    RAISE EXCEPTION 'ui_list_resource_v1 relation not found: %', v_relation;
  END IF;

  SELECT c.relkind, c.relrowsecurity, c.reloptions
    INTO v_relkind, v_rls_enabled, v_reloptions
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = v_schema
     AND c.relname = v_table;

  IF v_relkind IN ('r', 'p') THEN
    IF v_rls_enabled IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'ui_list_resource_v1 relation missing RLS: %', v_relation;
    END IF;
  ELSIF v_relkind = 'v' THEN
    v_view_security_invoker := EXISTS(SELECT 1 FROM pg_options_to_table(v_reloptions) opt
      WHERE lower(opt.option_name)='security_invoker' AND opt.option_value::boolean);
    IF v_view_security_invoker IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'ui_list_resource_v1 view missing security_invoker: %', v_relation;
    END IF;
  ELSE
    RAISE EXCEPTION 'ui_list_resource_v1 relation not allowed: %', v_relation;
  END IF;

  v_scope_where := public.ui_resource_scope_predicate_v1(
    v_resource, v_relid, v_scope_type, v_scope_id, NULL
  );
  v_where := v_where || ' AND (' || v_scope_where || ')';

  v_projection_keys := public.ui_read_projection_columns_v1(
    v_resource, v_relid
  );
  SELECT string_agg(format('%I', column_name), ', ' ORDER BY ordinal)
    INTO v_select_cols
    FROM unnest(v_projection_keys) WITH ORDINALITY AS columns(column_name, ordinal);

  IF jsonb_typeof(v_resource->'base_filter') = 'object' THEN
    v_base_filter_sql := public.ui_filter_tree_sql_v1(
      v_resource->'base_filter',
      COALESCE(v_resource->'filters', '[]'::jsonb)
    );
    IF v_base_filter_sql IS NOT NULL AND btrim(v_base_filter_sql) <> '' THEN
      v_where := v_where || ' AND ' || v_base_filter_sql;
    END IF;
  END IF;

  IF jsonb_typeof(p_sort) = 'object' THEN
    v_sort_key := NULLIF(btrim(p_sort->>'key'), '');
    v_sort_dir_input := lower(NULLIF(btrim(p_sort->>'direction'), ''));
    IF (p_sort ? 'cursor') AND jsonb_typeof(p_sort->'cursor') <> 'null' THEN
      IF jsonb_typeof(p_sort->'cursor') <> 'object' THEN
        RAISE EXCEPTION 'ui_list_resource_v1 cursor must be a json object';
      END IF;
      v_cursor := p_sort->'cursor';
    END IF;
    IF v_sort_key IS NOT NULL AND v_sort_key = ANY(v_projection_keys) THEN
      v_sort_col := v_sort_key;
      IF v_sort_dir_input IN ('asc', 'desc') THEN
        v_sort_dir := v_sort_dir_input;
      ELSIF v_cursor IS NOT NULL AND v_sort_dir_input IS NOT NULL THEN
        RAISE EXCEPTION 'ui_list_resource_v1 invalid sort direction %', v_sort_dir_input;
      END IF;
    ELSIF v_cursor IS NOT NULL THEN
      IF v_sort_key IS NOT NULL THEN
        RAISE EXCEPTION 'ui_list_resource_v1 cursor pagination requires projected sort column %', v_sort_key;
      END IF;
      IF v_sort_dir_input IS NOT NULL AND v_sort_dir_input NOT IN ('asc', 'desc') THEN
        RAISE EXCEPTION 'ui_list_resource_v1 invalid sort direction %', v_sort_dir_input;
      END IF;
      IF v_sort_dir_input IN ('asc', 'desc') AND v_sort_dir_input IS DISTINCT FROM v_sort_dir THEN
        RAISE EXCEPTION 'ui_list_resource_v1 cursor sort_direction mismatch';
      END IF;
    END IF;
  END IF;

  -- Resolve column types before building ORDER BY or a cursor. PostgreSQL has no
  -- ordering operators for json, so reject it explicitly instead of surfacing a
  -- dynamic SQL error. JSONB can be ordered for offset reads, but cursor
  -- continuation is intentionally unsupported because JSONB null and exact
  -- numeric tokens need a typed cursor encoding.
  SELECT format_type(a.atttypid, a.atttypmod)
    INTO v_id_type
    FROM pg_attribute a
   WHERE a.attrelid = v_relid
     AND a.attname = v_id_column
     AND a.attnum > 0
     AND NOT a.attisdropped;

  SELECT format_type(a.atttypid, a.atttypmod)
    INTO v_sort_type
    FROM pg_attribute a
   WHERE a.attrelid = v_relid
     AND a.attname = v_sort_col
     AND a.attnum > 0
     AND NOT a.attisdropped;

  IF lower(v_sort_type) = 'json' THEN
    RAISE EXCEPTION 'ui_list_resource_v1 sorting is not supported for sort type json';
  END IF;

  IF v_sort_col <> v_id_column AND v_id_column = ANY(v_projection_keys) THEN
    v_order_sql := format(
      '%I %s, %I %s',
      v_sort_col,
      CASE WHEN v_sort_dir = 'asc' THEN 'ASC' ELSE 'DESC' END,
      v_id_column,
      CASE WHEN v_sort_dir = 'asc' THEN 'ASC' ELSE 'DESC' END
    );
  ELSE
    v_order_sql := format('%I %s', v_sort_col, CASE WHEN v_sort_dir = 'asc' THEN 'ASC' ELSE 'DESC' END);
  END IF;

  v_group_key := NULLIF(p_sort->>'group_key', '');
  IF v_group_key IS NOT NULL THEN
    IF v_cursor IS NOT NULL THEN
      RAISE EXCEPTION 'ui_list_resource_v1 cursor pagination is not supported with group_key';
    END IF;
    IF NOT COALESCE(v_group_key = ANY(v_projection_keys), FALSE)
       OR NOT COALESCE((v_resource#>'{task_controls,group_columns}') ? v_group_key, FALSE) THEN
      RAISE EXCEPTION 'ui_list_resource_v1 unconfigured group column %', v_group_key;
    END IF;
    v_group_sort := COALESCE(NULLIF(v_resource#>>ARRAY['task_controls','group_sort_columns',v_group_key], ''), v_group_key);
    IF NOT COALESCE(v_group_sort = ANY(v_projection_keys), FALSE) THEN
      RAISE EXCEPTION 'ui_list_resource_v1 invalid configured group sort column %', v_group_sort;
    END IF;
    v_order_sql := format('%I ASC, ', v_group_sort) || v_order_sql;
  END IF;

  IF v_cursor IS NOT NULL THEN
    IF NOT COALESCE(v_id_column = ANY(v_projection_keys), FALSE) THEN
      RAISE EXCEPTION 'ui_list_resource_v1 cursor pagination requires projected id column %', v_id_column;
    END IF;
    IF NOT COALESCE(v_sort_col = ANY(v_projection_keys), FALSE) THEN
      RAISE EXCEPTION 'ui_list_resource_v1 cursor pagination requires projected sort column %', v_sort_col;
    END IF;
    IF EXISTS (
      SELECT 1
        FROM jsonb_object_keys(v_cursor) AS cursor_key
       WHERE cursor_key NOT IN ('sort_key', 'sort_direction', 'sort_value', 'id')
    ) THEN
      RAISE EXCEPTION 'ui_list_resource_v1 cursor contains unsupported keys';
    END IF;
    IF NOT (v_cursor ? 'id') OR jsonb_typeof(v_cursor->'id') <> 'string' THEN
      RAISE EXCEPTION 'ui_list_resource_v1 cursor requires string id';
    END IF;
    v_cursor_id := NULLIF(btrim(v_cursor->>'id'), '');
    IF v_cursor_id IS NULL THEN
      RAISE EXCEPTION 'ui_list_resource_v1 cursor requires id';
    END IF;
    IF NOT (v_cursor ? 'sort_key') OR jsonb_typeof(v_cursor->'sort_key') <> 'string' THEN
      RAISE EXCEPTION 'ui_list_resource_v1 cursor requires sort_key';
    END IF;
    IF NULLIF(btrim(v_cursor->>'sort_key'), '') IS DISTINCT FROM v_sort_col THEN
      RAISE EXCEPTION 'ui_list_resource_v1 cursor sort_key mismatch';
    END IF;
    IF NOT (v_cursor ? 'sort_direction') OR jsonb_typeof(v_cursor->'sort_direction') <> 'string' THEN
      RAISE EXCEPTION 'ui_list_resource_v1 cursor requires sort_direction';
    END IF;
    IF lower(NULLIF(btrim(v_cursor->>'sort_direction'), '')) IS DISTINCT FROM v_sort_dir THEN
      RAISE EXCEPTION 'ui_list_resource_v1 cursor sort_direction mismatch';
    END IF;
    IF NOT (v_cursor ? 'sort_value') THEN
      RAISE EXCEPTION 'ui_list_resource_v1 cursor requires sort_value';
    END IF;
    v_cursor_sort_val_type := jsonb_typeof(v_cursor->'sort_value');
    IF v_cursor_sort_val_type NOT IN ('null', 'string', 'number', 'boolean') THEN
      RAISE EXCEPTION 'ui_list_resource_v1 cursor sort_value must be scalar or null';
    END IF;

    IF v_id_type IS NULL OR v_sort_type IS NULL THEN
      RAISE EXCEPTION 'ui_list_resource_v1 cursor column metadata not found';
    END IF;

    IF lower(v_sort_type) IN ('json', 'jsonb') THEN
      RAISE EXCEPTION 'ui_list_resource_v1 cursor pagination is not supported for sort type %', lower(v_sort_type);
    END IF;

    IF v_sort_col = v_id_column THEN
      IF v_cursor_sort_val_type = 'null'
         OR NULLIF(btrim(v_cursor->>'sort_value'), '') IS DISTINCT FROM v_cursor_id THEN
        RAISE EXCEPTION 'ui_list_resource_v1 cursor sort_value must match id when sorting by id';
      END IF;
      v_keyset_where := format(
        '%I %s (%L)::%s',
        v_id_column,
        CASE WHEN v_sort_dir = 'asc' THEN '>' ELSE '<' END,
        v_cursor_id,
        v_id_type
      );
    ELSE
      v_cursor_sort_is_null := (v_cursor_sort_val_type = 'null');
      IF v_cursor_sort_is_null THEN
        IF v_sort_dir = 'asc' THEN
          v_keyset_where := format(
            '(%1$I IS NULL AND %2$I > (%3$L)::%4$s)',
            v_sort_col, v_id_column, v_cursor_id, v_id_type
          );
        ELSE
          v_keyset_where := format(
            '((%1$I IS NULL AND %2$I < (%3$L)::%4$s) OR (%1$I IS NOT NULL))',
            v_sort_col, v_id_column, v_cursor_id, v_id_type
          );
        END IF;
      ELSE
        v_cursor_sort_val := v_cursor->>'sort_value';
        v_cursor_sort_expr := format('(%L)::%s', v_cursor_sort_val, v_sort_type);
        IF v_sort_dir = 'asc' THEN
          v_keyset_where := format(
            '((%1$I > %2$s) OR (%1$I = %2$s AND %3$I > (%4$L)::%5$s) OR (%1$I IS NULL))',
            v_sort_col, v_cursor_sort_expr, v_id_column, v_cursor_id, v_id_type
          );
        ELSE
          v_keyset_where := format(
            '((%1$I < %2$s) OR (%1$I = %2$s AND %3$I < (%4$L)::%5$s))',
            v_sort_col, v_cursor_sort_expr, v_id_column, v_cursor_id, v_id_type
          );
        END IF;
      END IF;
    END IF;
  END IF;

  v_filter_sql := public.ui_read_caller_filter_sql_v1(
    p_filters,
    COALESCE(v_resource->'filters', '[]'::jsonb),
    v_projection_keys
  );
  IF v_filter_sql IS NOT NULL AND btrim(v_filter_sql) <> '' THEN
    v_where := v_where || ' AND ' || v_filter_sql;
  END IF;

  IF v_total_strategy = 'estimate'
     AND v_has_caller_filters
     AND v_estimate_filtered_totals IS DISTINCT FROM TRUE THEN
    v_total_strategy := 'exact';
  END IF;

  v_limit := LEAST(GREATEST(p_limit, 1), v_max_page_size);
  v_fetch_limit := v_limit + 1;
  v_page_offset := CASE WHEN v_cursor IS NOT NULL THEN 0 ELSE GREATEST(p_offset, 0) END;
  v_page_where := CASE
    WHEN v_keyset_where IS NOT NULL THEN v_where || ' AND (' || v_keyset_where || ')'
    ELSE v_where
  END;

  IF v_relkind = 'v' THEN
    -- Directory views compute labels and totals for each row. Choose the page by id first, so only
    -- its rows are computed. Both steps apply the view, its row policies and the same conditions.
    EXECUTE format(
      'WITH page AS MATERIALIZED (SELECT %1$I AS page_id FROM %2$I.%3$I WHERE %4$s ORDER BY %5$s LIMIT %6$s OFFSET %7$s)
       SELECT (SELECT count(*) FROM page), (SELECT count(DISTINCT page_id) FROM page), (SELECT COALESCE(jsonb_agg(row_to_json(t)), ''[]''::jsonb) FROM (
         SELECT %8$s FROM %2$I.%3$I WHERE %4$s AND %1$I = ANY (ARRAY(SELECT page_id FROM page)) ORDER BY %5$s
       ) t)',
      v_id_column, v_schema, v_table, v_page_where, v_order_sql, v_fetch_limit, v_page_offset, v_select_cols
    ) INTO v_page_rows, v_page_distinct_ids, v_items;
  END IF;
  -- Tables take this path, and so does a view that repeats or omits an id.
  IF v_page_rows IS DISTINCT FROM jsonb_array_length(COALESCE(v_items, '[]'::jsonb))
     OR v_page_distinct_ids IS DISTINCT FROM v_page_rows THEN
    IF v_relkind = 'v' THEN
      v_has_repeated_ids := TRUE;
    END IF;
    v_sql := format(
      'SELECT COALESCE(jsonb_agg(row_to_json(t)), ''[]''::jsonb) FROM (SELECT %s FROM %I.%I WHERE %s ORDER BY %s LIMIT %s OFFSET %s) t',
      v_select_cols,
      v_schema,
      v_table,
      v_page_where,
      v_order_sql,
      v_fetch_limit,
      v_page_offset
    );
    EXECUTE v_sql INTO v_items;
  END IF;

  v_items := COALESCE(v_items, '[]'::jsonb);
  v_has_more := jsonb_array_length(v_items) > v_limit;
  IF v_has_more AND NOT v_has_repeated_ids AND v_id_column = ANY(v_projection_keys) THEN
    SELECT count(*) <> count(DISTINCT NULLIF(btrim(elem ->> v_id_column), ''))
      INTO v_has_repeated_ids
      FROM jsonb_array_elements(v_items) AS elem;
  END IF;
  IF v_has_more THEN
    SELECT COALESCE(jsonb_agg(elem ORDER BY ord), '[]'::jsonb)
      INTO v_items
      FROM (
        SELECT elem, ord
          FROM jsonb_array_elements(v_items) WITH ORDINALITY AS rows(elem, ord)
         WHERE ord <= v_limit
      ) trimmed;
  END IF;

  IF v_has_more
     AND NOT v_has_repeated_ids
     AND v_group_key IS NULL
     AND v_id_column = ANY(v_projection_keys)
     AND v_sort_col = ANY(v_projection_keys)
     -- JSON/JSONB cursors are fail-closed. JSON has no PostgreSQL ordering
     -- operators, while JSONB needs typed null and exact-number encoding.
     AND lower(v_sort_type) NOT IN ('json', 'jsonb')
     AND jsonb_array_length(v_items) > 0 THEN
    v_last_item := v_items -> (jsonb_array_length(v_items) - 1);
    IF NULLIF(btrim(v_last_item ->> v_id_column), '') IS NOT NULL
       AND (v_last_item ? v_sort_col)
       AND jsonb_typeof(v_last_item -> v_sort_col) IN ('null', 'string', 'number', 'boolean') THEN
      -- JavaScript JSON parsers cannot represent all bigint/numeric values exactly.
      -- Return those cursor values as strings so continuation pages retain the exact value.
      v_next_cursor := jsonb_build_object(
        'sort_key', v_sort_col,
        'sort_direction', v_sort_dir,
        'sort_value', CASE
          WHEN lower(v_sort_type) = 'bigint' OR lower(v_sort_type) LIKE 'numeric%' OR lower(v_sort_type) LIKE 'decimal%'
            THEN to_jsonb(v_last_item ->> v_sort_col)
          ELSE v_last_item -> v_sort_col
        END,
        'id', v_last_item ->> v_id_column
      );
    END IF;
  END IF;

  IF v_cursor IS NOT NULL THEN
    -- Keyset continuation skips the second COUNT(*)/EXPLAIN scan.
    v_total := NULL;
    v_total_strategy := 'cursor';
    v_total_is_estimate := FALSE;
  ELSIF v_total_strategy <> 'estimate' AND v_page_offset = 0 AND NOT v_has_more THEN
    -- A first page with no further rows holds every visible row, so its length is the exact total.
    v_total := jsonb_array_length(v_items);
    v_total_strategy := 'exact';
  ELSIF v_total_strategy = 'capped' THEN
    EXECUTE format(
      'SELECT COUNT(*) FROM (SELECT 1 FROM %I.%I WHERE %s LIMIT $1) visible_rows',
      v_schema, v_table, v_where
    ) INTO v_total USING v_max_page_size + 1;
    v_total_is_estimate := v_total > v_max_page_size;
    v_total_strategy := CASE WHEN v_total_is_estimate THEN 'estimate' ELSE 'exact' END;
  ELSIF v_total_strategy = 'estimate' THEN
    v_sql := format(
      'EXPLAIN (FORMAT JSON) SELECT 1 FROM %I.%I WHERE %s',
      v_schema,
      v_table,
      v_where
    );
    EXECUTE v_sql INTO v_explain;
    v_total := COALESCE(NULLIF((v_explain->0->'Plan'->>'Plan Rows'), '')::bigint, 0);
    v_total_is_estimate := TRUE;
  ELSE
    v_sql := format(
      'SELECT COUNT(*) FROM %I.%I WHERE %s',
      v_schema,
      v_table,
      v_where
    );
    EXECUTE v_sql INTO v_total;
  END IF;

  RETURN jsonb_build_object(
    'resource', p_resource,
    'keys', to_jsonb(v_projection_keys),
    'items', COALESCE(v_items, '[]'::jsonb),
    'limit', v_limit,
    'offset', v_page_offset,
    'total', CASE WHEN v_cursor IS NOT NULL THEN NULL ELSE COALESCE(v_total, 0) END,
    'total_strategy', v_total_strategy,
    'total_is_estimate', v_total_is_estimate,
    'has_more', v_has_more,
    'next_cursor', v_next_cursor
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.ui_list_resource_v1(text, jsonb, integer, integer, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_list_resource_v1(text, jsonb, integer, integer, jsonb) TO authenticated, service_role;

DO $revoke$
BEGIN
  EXECUTE format('REVOKE ui_rpc_executor FROM %I', current_user);
END;
$revoke$;

COMMIT;
