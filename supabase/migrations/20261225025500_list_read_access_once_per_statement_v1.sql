-- Lists took seconds for a few dozen rows: row policies resolved the caller's access
-- policy again for every row, and each resolution merged the full settings documents.
-- Access results do not change.
--
--   1. public.deep_merge_jsonb: same result, without rebuilding unchanged objects.
--   2. public.current_user_org_id: same result, with a plan that is kept between calls.
--   3. public.access_decision_policy_v1 (internal): the merged access policy without its
--      descriptive keys. user_has_capability_v1 and user_has_resource_capability_v1 use it.
--      public.access_policy_caller_admitted_v1 (internal): the caller checks that
--      resolve_access_control_policy_v1 made inline, now shared by both paths.
--      public.resolve_settings_merged reads scopes through the unique scope_hash index.
--   4. public.ui_list_resource_v1: a first page that is not full is its own exact total.
--   5. Route views admit a tenant-wide editor once per statement, and the stop readback
--      resolves its four capabilities together.
--   6. SELECT and ALL policies: every call that depends only on the session becomes
--      (SELECT call), which PostgreSQL evaluates once per statement and never keeps for
--      the next one. Only USING changes. WITH CHECK, commands, roles and calls that take
--      a row value stay as they were.
--
-- Rollback-safe: signatures, columns and grants of existing objects stay. The previous
-- release works with either version.

BEGIN;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.deep_merge_jsonb(p_parent jsonb, p_child jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  -- An empty path reads the whole value, so a stored document is unpacked only once.
  v_parent JSONB := COALESCE(p_parent #> '{}'::text[], '{}'::jsonb);
  v_child JSONB := p_child #> '{}'::text[];
  v_merged JSONB;
BEGIN
  IF v_child IS NULL OR jsonb_typeof(v_child) <> 'object' THEN
    RETURN COALESCE(v_child, v_parent);
  END IF;

  -- Only these keys combine both sides. Scopes usually repeat inherited objects
  -- unchanged, and merging an identical object without a strategy returns it.
  SELECT jsonb_object_agg(c.key, CASE
           WHEN jsonb_typeof(c.value) = 'object' THEN public.deep_merge_jsonb(p.value, c.value)
           WHEN v_child ->> (c.key || '__merge_strategy') = 'append' THEN p.value || c.value
           ELSE c.value || p.value
         END)
    INTO v_merged
    FROM jsonb_each(v_child) AS c(key, value)
   CROSS JOIN LATERAL (SELECT v_parent -> c.key) AS p(value)
   WHERE right(c.key, 16) <> '__merge_strategy'
     AND CASE jsonb_typeof(c.value)
           WHEN 'object' THEN jsonb_typeof(p.value) = 'object'
             AND (p.value <> c.value OR strpos(c.value::text, '__merge_strategy') > 0)
           WHEN 'array' THEN jsonb_typeof(p.value) = 'array'
             AND v_child ->> (c.key || '__merge_strategy') IN ('append', 'prepend')
           ELSE FALSE
         END;

  -- Every other child key replaces the parent key. Removing no keys only rejects a scalar parent.
  RETURN (v_parent - '{}'::text[])
    || (v_child - ARRAY(SELECT t.key FROM jsonb_object_keys(v_child) AS t(key) WHERE right(t.key, 16) = '__merge_strategy'))
    || COALESCE(v_merged, '{}'::jsonb);
END;
$function$;

CREATE OR REPLACE FUNCTION public.current_user_org_id()
 RETURNS uuid
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  -- Row policies call this once or more per row: PL/pgSQL keeps the plan between calls.
  v_uid UUID := auth.uid();
  v_sub UUID := NULLIF(auth.jwt() ->> 'sub', '')::uuid;
  v_org_id UUID;
BEGIN
  SELECT u.organization_id
    INTO v_org_id
    FROM public.users u
    LEFT JOIN public.organizations o ON o.id = u.organization_id
   WHERE u.id = v_uid
     AND lower(COALESCE(u.status, '')) = 'active'
     AND lower(COALESCE(o.billing_status, 'active')) <> 'suspended';

  IF v_org_id IS NULL AND v_sub IS DISTINCT FROM v_uid THEN
    SELECT u.organization_id
      INTO v_org_id
      FROM public.users u
      LEFT JOIN public.organizations o ON o.id = u.organization_id
     WHERE u.id = v_sub
       AND lower(COALESCE(u.status, '')) = 'active'
       AND lower(COALESCE(o.billing_status, 'active')) <> 'suspended';
  END IF;

  RETURN v_org_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.access_policy_caller_admitted_v1(p_scope_type text, p_scope_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_auth_user_id UUID := auth.uid();
  v_user_status TEXT;
  v_org_billing_status TEXT;
BEGIN
  -- Internal contexts without an end-user JWT keep their existing resolver reach.
  IF v_auth_user_id IS NULL THEN
    RETURN TRUE;
  END IF;

  SELECT u.status, o.billing_status
    INTO v_user_status, v_org_billing_status
    FROM public.users u
    LEFT JOIN public.organizations o ON o.id = u.organization_id
   WHERE u.id = v_auth_user_id
   LIMIT 1;

  IF v_user_status IS NULL OR lower(v_user_status) <> 'active' THEN
    RETURN FALSE;
  END IF;

  IF lower(COALESCE(v_org_billing_status, 'active')) = 'suspended' THEN
    RETURN FALSE;
  END IF;

  RETURN COALESCE(public.access_policy_scope_is_visible_to_current_user_v1(p_scope_type, p_scope_id), FALSE);
END;
$function$;

CREATE OR REPLACE FUNCTION public.resolve_access_control_policy_v1(p_scope_type text DEFAULT NULL::text, p_scope_id uuid DEFAULT NULL::uuid, p_log boolean DEFAULT false)
 RETURNS TABLE(policy jsonb, settings_id uuid, settings_version_id uuid, scope_type text, scope_id uuid, scope_path jsonb, settings_resolution_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope_type TEXT := lower(COALESCE(NULLIF(p_scope_type, ''), public.current_user_scope_type(), 'global'));
  v_scope_id UUID := COALESCE(p_scope_id, public.current_user_scope_id());
  v_row RECORD;
  v_policy JSONB;
  v_org_id UUID;
  v_resolution_id UUID := NULL;
BEGIN
  IF v_scope_type = 'platform' THEN
    v_scope_type := 'global';
    v_scope_id := NULL;
  ELSIF v_scope_type = 'organization' THEN
    v_scope_type := 'tenant';
  END IF;

  IF NOT public.access_policy_caller_admitted_v1(v_scope_type, v_scope_id) THEN
    RETURN;
  END IF;

  SELECT *
    INTO v_row
    FROM public.resolve_settings_row('access_control_policy', v_scope_type, v_scope_id)
    LIMIT 1;

  IF v_row.settings_id IS NULL THEN
    RETURN;
  END IF;

  v_policy := public.resolve_settings_merged('access_control_policy', v_scope_type, v_scope_id);

  IF p_log THEN
    IF v_scope_type = 'tenant' THEN
      v_org_id := v_scope_id;
    ELSIF v_scope_type = 'client' THEN
      SELECT organization_id INTO v_org_id FROM public.clients WHERE id = v_scope_id;
    ELSIF v_scope_type = 'sender' THEN
      SELECT c.organization_id
        INTO v_org_id
        FROM public.senders s
        JOIN public.clients c ON c.id = s.client_id
       WHERE s.id = v_scope_id;
    ELSE
      v_org_id := public.current_user_org_id();
    END IF;

    IF v_org_id IS NOT NULL THEN
      v_resolution_id := public.log_settings_resolution(
        p_organization_id := v_org_id,
        p_category := 'access_control_policy',
        p_winning_scope_type := v_row.scope_type,
        p_winning_scope_id := v_row.scope_id,
        p_winning_settings_id := v_row.settings_id,
        p_winning_settings_version_id := v_row.settings_version_id,
        p_winning_version := v_row.version,
        p_scope_path := v_row.scope_path,
        p_inputs := jsonb_build_object(
          'requested_scope_type', v_scope_type,
          'requested_scope_id', v_scope_id
        ),
        p_merge_notes := jsonb_build_object('merged', true)
      );
    END IF;
  END IF;

  RETURN QUERY SELECT
    v_policy,
    v_row.settings_id,
    v_row.settings_version_id,
    v_row.scope_type,
    v_row.scope_id,
    v_row.scope_path,
    v_resolution_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.resolve_settings_merged(p_category text, p_scope_type text, p_scope_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope_type TEXT := public.normalize_scope_type_v1(p_scope_type, TRUE);
  v_value JSONB := '{}'::jsonb;
  v_row JSONB;
  v_scope_path JSONB;
  rec RECORD;
BEGIN
  IF p_category IS NULL OR btrim(p_category) = '' THEN
    RETURN NULL;
  END IF;

  v_scope_path := public.resolve_scope_path_v1(v_scope_type, p_scope_id);

  -- Merge order: lowest precedence -> highest precedence (root/global first).
  FOR rec IN
    SELECT (e.elem->>'scope_type')::text AS scope_type,
           (e.elem->>'scope_id')::uuid AS scope_id,
           e.ord
      FROM jsonb_array_elements(v_scope_path) WITH ORDINALITY AS e(elem, ord)
     ORDER BY e.ord DESC
  LOOP
    SELECT s.cached_value
      INTO v_row
      FROM public.settings s
     WHERE s.category = p_category
       AND s.scope_type = rec.scope_type
       AND s.scope_hash = COALESCE(rec.scope_id, '00000000-0000-0000-0000-000000000000'::uuid)
     ORDER BY s.last_updated DESC NULLS LAST
     LIMIT 1;

    IF v_row IS NOT NULL THEN
      v_value := public.deep_merge_jsonb(v_value, v_row);
    END IF;
  END LOOP;

  RETURN v_value;
END;
$function$;

CREATE OR REPLACE FUNCTION public.access_decision_policy_v1(p_scope_type text, p_scope_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope_path JSONB;
  v_layer JSONB;
  v_policy JSONB := '{}'::jsonb;
  v_found BOOLEAN := FALSE;
BEGIN
  IF NOT public.access_policy_caller_admitted_v1(p_scope_type, p_scope_id) THEN
    RETURN NULL;
  END IF;

  v_scope_path := public.resolve_scope_path_v1(public.normalize_scope_type_v1(p_scope_type, TRUE), p_scope_id);

  -- Same rows and order as resolve_settings_merged: root first, narrowest scope last.
  FOR v_layer IN
    SELECT s.cached_value #> '{}'::text[]
      FROM jsonb_array_elements(v_scope_path) WITH ORDINALITY AS e(elem, ord)
      JOIN public.settings s
        ON s.category = 'access_control_policy'
       AND s.scope_type = e.elem->>'scope_type'
       AND s.scope_hash = COALESCE((e.elem->>'scope_id')::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
     ORDER BY e.ord DESC
  LOOP
    v_found := TRUE;
    IF jsonb_typeof(v_layer) = 'object' THEN
      -- Descriptive keys never decide access. Top-level keys merge independently.
      v_layer := v_layer - '{capabilities,version}'::text[];
    END IF;
    v_policy := public.deep_merge_jsonb(v_policy, v_layer);
  END LOOP;

  IF NOT v_found THEN
    -- The registered safe-missing behavior (log, null or hard fail) stays in one place.
    SELECT r.policy INTO v_policy
      FROM public.resolve_access_control_policy_v1(p_scope_type, p_scope_id, FALSE) AS r
     LIMIT 1;
  END IF;

  RETURN v_policy;
END;
$function$;

CREATE OR REPLACE FUNCTION public.user_has_capability_v1(p_capability_key text, p_scope_type text DEFAULT NULL::text, p_scope_id uuid DEFAULT NULL::uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID;
  v_user_type TEXT;
  v_scope_type TEXT := lower(COALESCE(NULLIF(p_scope_type, ''), public.current_user_scope_type(), 'global'));
  v_scope_id UUID := COALESCE(p_scope_id, public.current_user_scope_id());
  v_policy JSONB;
  v_allowed BOOLEAN := FALSE;
BEGIN
  SELECT auth.uid() INTO v_user_id;
  IF v_user_id IS NULL THEN
    RETURN FALSE;
  END IF;

  IF v_scope_type = 'platform' THEN
    v_scope_type := 'global';
    v_scope_id := NULL;
  ELSIF v_scope_type = 'organization' THEN
    v_scope_type := 'tenant';
  END IF;

  SELECT user_type INTO v_user_type
    FROM public.users
   WHERE id = v_user_id;

  v_policy := public.access_decision_policy_v1(v_scope_type, v_scope_id);

  IF v_policy IS NULL THEN
    RETURN FALSE;
  END IF;

  SELECT allowed INTO v_allowed
    FROM public.access_eval_capability_v1(
      v_policy,
      p_capability_key,
      v_scope_type,
      v_scope_id,
      v_user_id,
      v_user_type
    );

  RETURN COALESCE(v_allowed, FALSE);
END;
$function$;

CREATE OR REPLACE FUNCTION public.user_has_resource_capability_v1(p_resource text, p_action text, p_scope_type text DEFAULT NULL::text, p_scope_id uuid DEFAULT NULL::uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID;
  v_user_type TEXT;
  v_scope_type TEXT := lower(COALESCE(NULLIF(p_scope_type, ''), public.current_user_scope_type(), 'global'));
  v_scope_id UUID := COALESCE(p_scope_id, public.current_user_scope_id());
  v_policy JSONB;
  v_capability TEXT;
  v_allowed BOOLEAN := FALSE;
BEGIN
  SELECT auth.uid() INTO v_user_id;
  IF v_user_id IS NULL THEN
    RETURN FALSE;
  END IF;

  IF v_scope_type = 'platform' THEN
    v_scope_type := 'global';
    v_scope_id := NULL;
  ELSIF v_scope_type = 'organization' THEN
    v_scope_type := 'tenant';
  END IF;

  SELECT user_type INTO v_user_type
    FROM public.users
   WHERE id = v_user_id;

  v_policy := public.access_decision_policy_v1(v_scope_type, v_scope_id);

  IF v_policy IS NULL THEN
    RETURN FALSE;
  END IF;

  v_capability := COALESCE(
    v_policy #>> ARRAY['resource_map', p_resource, p_action],
    p_resource || '.' || p_action
  );

  SELECT allowed INTO v_allowed
    FROM public.access_eval_capability_v1(
      v_policy,
      v_capability,
      v_scope_type,
      v_scope_id,
      v_user_id,
      v_user_type
    );

  RETURN COALESCE(v_allowed, FALSE);
END;
$function$;

ALTER FUNCTION public.ui_route_run_execution_manifest_v1(uuid) STABLE;
ALTER FUNCTION public.ui_route_run_assignment_projection_v1(uuid) STABLE;

REVOKE ALL ON FUNCTION public.access_policy_caller_admitted_v1(text, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.access_decision_policy_v1(text, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- ui_rpc_executor owns this function. Replacing it needs that role's rights for one statement.
DO $grant$
BEGIN
  EXECUTE format('GRANT ui_rpc_executor TO %I WITH INHERIT TRUE, SET FALSE', current_user);
END;
$grant$;

CREATE OR REPLACE FUNCTION public.ui_list_resource_v1(p_resource text, p_filters jsonb DEFAULT '{}'::jsonb, p_limit integer DEFAULT 50, p_offset integer DEFAULT 0, p_sort jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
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

  IF to_regclass(format('%I.%I', v_schema, v_table)) IS NULL THEN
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
    v_resource, to_regclass(format('%I.%I', v_schema, v_table)), v_scope_type, v_scope_id, NULL
  );
  v_where := v_where || ' AND (' || v_scope_where || ')';

  v_projection_keys := public.ui_read_projection_columns_v1(
    v_resource, to_regclass(format('%I.%I', v_schema, v_table))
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
    v_sort_key := NULLIF(p_sort->>'key', '');
    v_sort_dir_input := lower(NULLIF(p_sort->>'direction', ''));
    IF v_sort_key IS NOT NULL AND v_sort_key = ANY(v_projection_keys) THEN
      v_sort_col := v_sort_key;
      IF v_sort_dir_input IN ('asc', 'desc') THEN
        v_sort_dir := v_sort_dir_input;
      END IF;
    END IF;
  END IF;

  v_order_sql := format('%I %s', v_sort_col, CASE WHEN v_sort_dir = 'asc' THEN 'ASC' ELSE 'DESC' END);
  v_group_key := NULLIF(p_sort->>'group_key', '');
  IF v_group_key IS NOT NULL THEN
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
  v_sql := format(
    'SELECT COALESCE(jsonb_agg(row_to_json(t)), ''[]''::jsonb) FROM (SELECT %s FROM %I.%I WHERE %s ORDER BY %s LIMIT %s OFFSET %s) t',
    v_select_cols,
    v_schema,
    v_table,
    v_where,
    v_order_sql,
    v_limit,
    GREATEST(p_offset, 0)
  );

  EXECUTE v_sql INTO v_items;

  IF v_total_strategy <> 'estimate' AND GREATEST(p_offset, 0) = 0 AND jsonb_array_length(v_items) < v_limit THEN
    -- A first page that is not full holds every visible row, so its length is the exact total.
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
    'offset', GREATEST(p_offset, 0),
    'total', COALESCE(v_total, 0),
    'total_strategy', v_total_strategy,
    'total_is_estimate', v_total_is_estimate
  );
END;
$function$;

DO $revoke$
BEGIN
  EXECUTE format('REVOKE ui_rpc_executor FROM %I', current_user);
END;
$revoke$;

CREATE OR REPLACE FUNCTION public.user_granted_capabilities_v1(p_capability_keys text[], p_scope_type text, p_scope_id uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_user_type TEXT;
  v_scope_type TEXT := lower(COALESCE(NULLIF(p_scope_type, ''), public.current_user_scope_type(), 'global'));
  v_scope_id UUID := COALESCE(p_scope_id, public.current_user_scope_id());
  v_policy JSONB;
BEGIN
  IF v_user_id IS NULL THEN
    RETURN ARRAY[]::text[];
  END IF;

  IF v_scope_type = 'platform' THEN
    v_scope_type := 'global';
    v_scope_id := NULL;
  ELSIF v_scope_type = 'organization' THEN
    v_scope_type := 'tenant';
  END IF;

  SELECT user_type INTO v_user_type
    FROM public.users
   WHERE id = v_user_id;

  v_policy := public.access_decision_policy_v1(v_scope_type, v_scope_id);
  IF v_policy IS NULL THEN
    RETURN ARRAY[]::text[];
  END IF;

  RETURN ARRAY(
    SELECT requested.key
      FROM unnest(p_capability_keys) AS requested(key)
     CROSS JOIN LATERAL public.access_eval_capability_v1(
       v_policy, requested.key, v_scope_type, v_scope_id, v_user_id, v_user_type
     ) AS decision
     WHERE decision.allowed
  );
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.route_stop_state_readback_v1(p_stop_id uuid, p_include_parcels boolean, p_active_role text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  stop RECORD;
  attempt RECORD;
  recorded_status TEXT;
  state TEXT;
  proof JSONB;
  reason_code TEXT;
  closed_at TEXT;
  actions JSONB := '[]'::jsonb;
  parcels JSONB;
  granted TEXT[] := ARRAY[]::text[];
  actor UUID := auth.uid();
BEGIN
  SELECT rs.id, rs.organization_id, rs.client_id, rs.shipment_id, rs.metadata,
    rr.id AS route_id, rr.driver_user_id, rr.status AS run_status, rr.ended_at, rr.metadata AS run_metadata
  INTO stop
  FROM public.route_stops rs
  JOIN public.route_runs rr ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
  WHERE rs.id = p_stop_id
    AND actor IS NOT NULL
    AND rs.organization_id = public.current_user_org_id()
    AND public.current_user_scope_type() = 'tenant'
    AND (NOT COALESCE(auth.jwt() ? 'organization_id', FALSE)
         OR lower(auth.jwt()->>'organization_id') = rs.organization_id::text);
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF stop.driver_user_id IS DISTINCT FROM actor
     AND NOT COALESCE(public.route_run_actor_can_read_v1(stop.organization_id, stop.route_id, stop.driver_user_id), FALSE) THEN
    IF p_active_role IS NULL THEN
      RETURN NULL;
    END IF;
    BEGIN
      IF public.fieldops_route_read_role_v1(p_active_role, stop.organization_id, 'routes')
           NOT IN ('dispatcher', 'supervisor', 'loader') THEN
        RETURN NULL;
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      RETURN NULL;
    END;
  END IF;

  recorded_status := NULLIF(lower(btrim(stop.metadata->>'status')), '');
  proof := stop.metadata->'last_proof';
  state := CASE recorded_status
    WHEN 'done' THEN 'delivered'
    WHEN 'delivered' THEN 'delivered'
    WHEN 'failed' THEN 'failed'
    WHEN 'partial' THEN 'partial'
    WHEN 'held' THEN 'held'
    WHEN 'rto' THEN 'returned'
    WHEN 'returned' THEN 'returned'
    WHEN 'skipped' THEN 'skipped'
    WHEN 'canceled' THEN 'cancelled'
    WHEN 'cancelled' THEN 'cancelled'
    ELSE CASE WHEN COALESCE(recorded_status, 'pending') IN ('open', 'pending', 'assigned', 'in_progress')
      THEN 'open' ELSE 'unknown' END
  END;

  IF state = 'open' AND stop.run_status = 'completed'
     AND jsonb_typeof(stop.run_metadata #> '{route_closeout,remaining_stop_ids}') = 'array'
     AND (stop.run_metadata #> '{route_closeout,remaining_stop_ids}') ? stop.id::text THEN
    state := 'skipped';
    closed_at := to_jsonb(stop.ended_at) #>> '{}';
  END IF;

  IF state IN ('open', 'delivered', 'failed', 'partial') THEN
    SELECT CASE sa.delivery_attempt_outcome
        WHEN 'partial_delivery' THEN 'partial'
        WHEN 'not_delivered' THEN CASE WHEN sa.canonical_status = 'delivery_failed'
          OR sa.action_type = 'exception' THEN 'failed' END
        ELSE sa.delivery_attempt_outcome
      END AS outcome, sa.dispatch_exception_reason, sa.delivery_attempt_reason,
      sa.action_data, sa.delivery_attempted_at, sa.timestamp AS action_timestamp
    INTO attempt
    FROM public.shipment_actions sa
    WHERE sa.organization_id = stop.organization_id AND sa.client_id = stop.client_id
      AND sa.shipment_id = stop.shipment_id AND sa.action_data->>'route_stop_id' = stop.id::text
      AND (sa.delivery_attempt_outcome IS NOT NULL OR sa.action_data->>'outcome' IN ('delivered', 'failed', 'partial'))
    ORDER BY sa.timestamp DESC, sa.created_at DESC, sa.id DESC
    LIMIT 1;

    -- The canonical attempt also covers stops closed from the Console workflow.
    IF state = 'open' AND recorded_status IS NULL THEN
      state := CASE stop.metadata #>> '{delivery_completion,completion_kind}'
        WHEN 'full' THEN 'delivered'
        WHEN 'partial' THEN 'partial'
        ELSE CASE WHEN 'failed' IN (attempt.outcome, attempt.action_data->>'outcome') THEN 'failed' ELSE 'open' END
      END;
    END IF;
    IF state IN ('delivered', 'failed', 'partial') AND proof->>'outcome' = state THEN
      reason_code := COALESCE(NULLIF(proof #>> '{evidence,reason_code}', ''),
        NULLIF(proof #>> '{evidence,status_reason}', ''));
      closed_at := NULLIF(btrim(proof->>'submitted_at'), '');
    END IF;
    IF state IN ('delivered', 'partial') THEN
      closed_at := COALESCE(closed_at, NULLIF(btrim(stop.metadata #>> '{delivery_completion,completed_at}'), ''));
      reason_code := COALESCE(reason_code, stop.metadata #>> '{delivery_completion,status_reason}');
    END IF;
    IF state IN ('delivered', 'failed', 'partial')
       AND state IN (attempt.outcome, attempt.action_data->>'outcome') THEN
      reason_code := COALESCE(reason_code, attempt.dispatch_exception_reason, attempt.delivery_attempt_reason);
      closed_at := COALESCE(closed_at,
        NULLIF(btrim(attempt.action_data #>> '{delivery_completion,completed_at}'), ''),
        to_jsonb(attempt.delivery_attempted_at) #>> '{}',
        NULLIF(btrim(attempt.action_data #>> '{delivery_attempt,attempted_at}'), ''),
        to_jsonb(attempt.action_timestamp) #>> '{}');
    END IF;
  ELSIF state = 'returned' THEN
    SELECT to_jsonb(d.timestamp) #>> '{}' INTO closed_at
    FROM public.decision_log d
    WHERE d.organization_id = stop.organization_id AND d.resource_type = 'route_stop'
      AND d.resource_id = stop.id AND d.decision_category = 'fieldops_return_received'
      AND d.decision_point = 'mark_return_received' AND d.decision_outcome = 'rto'
    ORDER BY d.timestamp DESC, d.id DESC
    LIMIT 1;
  END IF;

  IF reason_code !~ '^[a-z0-9][a-z0-9_-]{0,63}$' THEN
    reason_code := NULL;
  END IF;
  IF closed_at IS NOT NULL AND NOT pg_input_is_valid(closed_at, 'timestamp with time zone') THEN
    closed_at := NULL;
  END IF;

  IF state IN ('open', 'held', 'failed', 'partial', 'skipped', 'cancelled') THEN
    granted := public.user_granted_capabilities_v1(
      ARRAY['tasks.read', 'tasks.complete', 'hold.write', 'returns.write'], 'tenant', stop.organization_id);
  END IF;
  IF state IN ('open', 'held', 'failed', 'partial', 'skipped') THEN
    IF granted @> ARRAY['tasks.read', 'tasks.complete'] THEN
      actions := actions || '["reschedule_stop"]'::jsonb;
    END IF;
    IF stop.shipment_id IS NOT NULL
       AND ('hold.write' = ANY (granted)
         OR (stop.driver_user_id = actor AND 'tasks.complete' = ANY (granted))) THEN
      actions := actions || '["flag_damage_hold"]'::jsonb;
    END IF;
  END IF;
  IF state IN ('failed', 'partial', 'skipped', 'cancelled') AND 'returns.write' = ANY (granted) THEN
    actions := actions || '["mark_return_received"]'::jsonb;
  END IF;

  IF p_include_parcels THEN
    SELECT COALESCE(jsonb_agg((jsonb_build_object(
      'id', COALESCE(b.id, s.id),
      'state', CASE
        WHEN hold.id IS NOT NULL THEN 'held'
        WHEN b.status IN ('delivered', 'failed', 'missing', 'damaged') THEN b.status
        WHEN b.status IN ('rto', 'returned') THEN 'returned'
        WHEN state IN ('failed', 'returned') OR (b.id IS NULL AND state = 'delivered') THEN state
        WHEN b.status = 'scanned' THEN 'scanned'
        ELSE 'pending'
      END,
      'reason_code', CASE
        WHEN hold.id IS NOT NULL THEN CASE
          WHEN lower(btrim(hold.severity_id)) ~ '^[a-z0-9][a-z0-9_-]{0,63}$'
            THEN lower(btrim(hold.severity_id))
          ELSE NULL
        END
        WHEN state = 'failed' AND COALESCE(b.status, 'pending') IN ('pending', 'scanned') THEN reason_code
        ELSE NULL
      END,
      'closed_at', CASE
        WHEN hold.id IS NOT NULL THEN to_jsonb(hold.created_at) #>> '{}'
        WHEN b.status = 'delivered' THEN to_jsonb(b.delivered_at) #>> '{}'
        WHEN state IN ('failed', 'returned') AND COALESCE(b.status, 'pending') IN ('pending', 'scanned') THEN closed_at
        WHEN b.id IS NULL AND state = 'delivered' THEN closed_at
        ELSE NULL
      END
    ) || CASE
      WHEN hold.id IS NOT NULL THEN jsonb_build_object(
        'hold_id', hold.id,
        'hold_status', hold.status
      )
      ELSE '{}'::jsonb
    END) ORDER BY b.box_number, b.id), '[]'::jsonb)
    INTO parcels
    FROM public.shipments s
    LEFT JOIN public.shipment_boxes b
      ON b.shipment_id = s.id AND b.organization_id = s.organization_id AND b.client_id = s.client_id
    LEFT JOIN LATERAL (
      SELECT h.id, h.status, h.severity_id, h.created_at
      FROM public.shipment_holds h
      WHERE h.organization_id = s.organization_id AND h.parcel_id = COALESCE(b.id, s.id)
        AND h.status IN ('open', 'escalated')
      ORDER BY h.created_at DESC, h.id DESC
      LIMIT 1
    ) hold ON TRUE
    WHERE s.id = stop.shipment_id AND s.organization_id = stop.organization_id AND s.client_id = stop.client_id;
  END IF;

  RETURN jsonb_build_object(
    'state', state,
    'reason_code', reason_code,
    'closed_at', closed_at,
    'allowed_actions', actions
  ) || CASE WHEN p_include_parcels THEN jsonb_build_object('parcels', parcels) ELSE '{}'::jsonb END;
END;
$function$;

CREATE OR REPLACE VIEW public.route_stops_visible_v1 WITH (security_invoker = true) AS
 SELECT rs.id,
    rs.organization_id,
    rs.route_run_id,
    rs.client_id,
    rs.shipment_id,
    rs.stop_kind,
    rs.sequence_order,
    rs.planned_window_start_at,
    rs.planned_window_end_at,
    COALESCE(( SELECT (rs.metadata || jsonb_build_object('closeout', (s.value - 'parcels'::text), 'parcel_states', (s.value -> 'parcels'::text)))
           FROM workflow_handlers.route_stop_state_readback_v1(rs.id, true) s(value)
          WHERE (s.value IS NOT NULL)), rs.metadata) AS metadata,
    rs.created_at,
    rs.updated_at,
    rr.status AS route_run_status,
    rr.driver_user_id,
    rr.vehicle_id,
    rr.branch_id,
    rr.route_plan_id,
    rr.planned_date,
    rr.planned_start_at AS route_planned_start_at,
    rr.planned_end_at AS route_planned_end_at,
    COALESCE(public.route_run_assignment_projection_v1(rr.id), COALESCE((rr.metadata -> 'route_assignment'::text), '{}'::jsonb)) AS route_assignment,
    shipment_snapshot.cod_amount,
    shipment_snapshot.cod_currency,
    shipment_snapshot.payment,
        CASE
            WHEN (COALESCE((shipment_snapshot.payment ->> 'expected_amount'::text), ''::text) ~ '^-?[0-9]+(\.[0-9]+)?$'::text) THEN ((shipment_snapshot.payment ->> 'expected_amount'::text))::numeric
            ELSE NULL::numeric
        END AS expected_amount,
        CASE lower(COALESCE((shipment_snapshot.payment ->> 'collection_required'::text), ''::text))
            WHEN 'true'::text THEN true
            WHEN 'false'::text THEN false
            ELSE NULL::boolean
        END AS collection_required,
    COALESCE((shipment_snapshot.payment -> 'allowed_methods'::text), '[]'::jsonb) AS allowed_methods,
    NULLIF(btrim(COALESCE((shipment_snapshot.payment ->> 'payment_mode_label'::text), ''::text)), ''::text) AS payment_mode_label,
    latest_action.id AS shipment_action_id,
    COALESCE(NULLIF(btrim(COALESCE((rs.metadata #>> ARRAY['execution'::text, 'outcome'::text]), ''::text)), ''::text), latest_action.route_stop_outcome,
        CASE
            WHEN ((latest_action.id IS NOT NULL) AND (latest_action.delivery_attempt_outcome = 'delivered'::text)) THEN 'completed'::text
            WHEN (latest_action.id IS NOT NULL) THEN 'attempted'::text
            WHEN (EXISTS ( SELECT 1
               FROM jsonb_array_elements_text(
                    CASE
                        WHEN (jsonb_typeof((rr.metadata #> '{route_closeout,remaining_stop_ids}'::text[])) = 'array'::text) THEN (rr.metadata #> '{route_closeout,remaining_stop_ids}'::text[])
                        ELSE '[]'::jsonb
                    END) remaining(value)
              WHERE (remaining.value = (rs.id)::text))) THEN 'skipped'::text
            ELSE 'untouched'::text
        END) AS route_stop_outcome,
    latest_action.delivery_attempt_outcome,
    latest_action.delivery_attempt_reason,
    latest_action.dispatch_exception_reason,
    latest_action.delivery_attempt_ndr_action,
    latest_action.delivery_attempt_count,
    latest_action.delivery_attempt_eligible,
    latest_action.delivery_attempted_at,
    COALESCE(load_scan.load_scan_count, 0) AS load_scan_count,
    load_scan.last_load_scanned_at,
        CASE
            WHEN (rs.shipment_id IS NULL) THEN NULL::text
            WHEN (COALESCE(load_scan.load_scan_count, 0) > 0) THEN 'scanned'::text
            ELSE 'missing'::text
        END AS load_scan_status,
    (public.route_stop_task_contact_metadata_v1(rs.id) -> 'address'::text) AS destination_address
   FROM ((((public.route_stops rs
     JOIN public.route_runs rr ON ((rr.id = rs.route_run_id)))
     LEFT JOIN LATERAL public.route_stop_shipment_payment_snapshot_v1(rs.id) shipment_snapshot(sender_id, cod_amount, cod_currency, payment) ON (true))
     LEFT JOIN LATERAL public.route_stop_load_scan_summary_v1(rs.id) load_scan(load_scan_count, last_load_scanned_at) ON (true))
     LEFT JOIN LATERAL ( SELECT sa.id,
            sa.route_stop_outcome,
            sa.delivery_attempt_outcome,
            sa.delivery_attempt_reason,
            sa.dispatch_exception_reason,
            sa.delivery_attempt_ndr_action,
            sa.delivery_attempt_count,
            sa.delivery_attempt_eligible,
            sa.delivery_attempted_at,
            sa.canonical_status
           FROM public.shipment_actions sa
          WHERE ((sa.organization_id = rs.organization_id) AND (sa.client_id = rs.client_id) AND (sa.shipment_id = rs.shipment_id) AND ((sa.action_data ->> 'route_stop_id'::text) = (rs.id)::text))
          ORDER BY sa."timestamp" DESC, sa.created_at DESC, sa.id DESC
         LIMIT 1) latest_action ON (true))
  -- One check admits every run to a tenant-wide editor. Other callers are checked run by run.
  WHERE rs.organization_id = (SELECT CASE WHEN public.route_run_actor_can_read_v1(public.current_user_org_id(), NULL, NULL) THEN public.current_user_org_id() END)
     OR public.route_run_actor_can_read_v1(rs.organization_id, rs.route_run_id, rr.driver_user_id);

CREATE OR REPLACE VIEW public.route_runs_visible_v1 WITH (security_invoker = true) AS
 SELECT id,
    organization_id,
    branch_id,
    driver_user_id,
    vehicle_id,
    status,
    planned_date,
    planned_start_at,
    planned_end_at,
    started_at,
    ended_at,
    metadata,
    created_at,
    updated_at,
    idempotency_key,
    idempotency_hash,
    route_plan_id,
    COALESCE((metadata -> 'route_assignment'::text), '{}'::jsonb) AS route_assignment
   FROM public.route_runs rr
  WHERE organization_id = (SELECT CASE WHEN public.route_run_actor_can_read_v1(public.current_user_org_id(), NULL, NULL) THEN public.current_user_org_id() END)
     OR public.route_run_actor_can_read_v1(organization_id, id, driver_user_id);

REVOKE ALL ON FUNCTION public.user_granted_capabilities_v1(text[], text, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Session-only calls below run once per statement. Row values are compared as before.
ALTER POLICY address_versions_select ON public.address_versions USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (client_id = (SELECT public.current_user_client_id()))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (EXISTS ( SELECT 1
     FROM public.shipments s
    WHERE ((s.sender_id = (SELECT public.current_user_sender_id())) AND (s.client_id = address_versions.client_id) AND ((s.origin_address_id = address_versions.address_id) OR (s.destination_address_id = address_versions.address_id)))
   LIMIT 1))));
ALTER POLICY addresses_select ON public.addresses USING
  ((SELECT public.user_has_resource_capability_v1('addresses'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (client_id = (SELECT public.current_user_client_id()))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (EXISTS ( SELECT 1
     FROM public.shipments s
    WHERE ((s.sender_id = (SELECT public.current_user_sender_id())) AND (s.client_id = addresses.client_id) AND ((s.origin_address_id = addresses.id) OR (s.destination_address_id = addresses.id)))
   LIMIT 1)))));
ALTER POLICY ui_rpc_executor_trusted ON public.addresses USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.addresses_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.alert_rules USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.alert_triggers USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY api_call_log_select ON public.api_call_log USING
  ((SELECT public.user_has_resource_capability_v1('api_call_log'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
-- Retention moves dated partitions away and later builds never create these names.
DO $dated_partitions$
BEGIN
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2025_w41_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2025_w41_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2025_w42_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2025_w42_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2025_w43_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2025_w43_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2025_w44_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2025_w44_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2026_w52_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2026_w52_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2026_w53_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2026_w53_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2027_w01_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2027_w01_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.api_call_log_2027_w02_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_2027_w02_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
END;
$dated_partitions$;
ALTER POLICY ui_rpc_executor_trusted ON public.api_call_log_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.api_gateway_rate_limits USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.api_gateway_requests USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY api_route_packs_select ON public.api_route_packs USING
  ((SELECT public.user_has_resource_capability_v1('api_route_packs'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
     FROM public.api_routes r
    WHERE ((r.pack_id = api_route_packs.id) AND public.api_route_visible_v1(r.scope_type, r.scope_id)))) OR ((managed_by = 'integration_plugin'::text) AND public.integration_plugin_scope_belongs_org_v1(scope_type, scope_id, (SELECT public.current_user_org_id())))));
ALTER POLICY ui_rpc_executor_trusted ON public.api_route_packs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY api_routes_select ON public.api_routes USING
  ((SELECT public.user_has_resource_capability_v1('api_routes'::text, 'read'::text)) AND public.api_route_visible_v1(scope_type, scope_id));
ALTER POLICY ui_rpc_executor_trusted ON public.api_routes USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY artifact_links_select ON public.artifact_links USING
  ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id())));
ALTER POLICY artifacts_select ON public.artifacts USING
  ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id())));
ALTER POLICY audit_table_changes_select ON public.audit_table_changes USING
  ((SELECT public.user_has_resource_capability_v1('audit_table_changes'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
-- Retention moves dated partitions away and later builds never create these names.
DO $dated_partitions$
BEGIN
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.audit_table_changes_2026_12_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes_2026_12_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.audit_table_changes_2027_01_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes_2027_01_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.audit_table_changes_2027_02_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes_2027_02_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.audit_table_changes_2027_03_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes_2027_03_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
END;
$dated_partitions$;
ALTER POLICY ui_rpc_executor_trusted ON public.audit_table_changes_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY automation_asset_install_bindings_select ON public.automation_asset_install_bindings USING
  ((SELECT public.user_has_capability_v1('automation_marketplace.read'::text)) AND (EXISTS ( SELECT 1
     FROM public.automation_asset_installs i
    WHERE ((i.id = automation_asset_install_bindings.install_id) AND public.automation_marketplace_current_scope_can_manage_target_v1(i.target_scope_type, i.target_scope_id)))));
ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_install_bindings USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY automation_asset_install_variables_select ON public.automation_asset_install_variables USING
  ((SELECT public.user_has_capability_v1('automation_marketplace.read'::text)) AND (EXISTS ( SELECT 1
     FROM public.automation_asset_installs i
    WHERE ((i.id = automation_asset_install_variables.install_id) AND public.automation_marketplace_current_scope_can_manage_target_v1(i.target_scope_type, i.target_scope_id)))));
ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_install_variables USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY automation_asset_installs_select ON public.automation_asset_installs USING
  ((SELECT public.user_has_capability_v1('automation_marketplace.read'::text)) AND public.automation_marketplace_current_scope_can_manage_target_v1(target_scope_type, target_scope_id));
ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_installs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY automation_asset_listing_versions_select ON public.automation_asset_listing_versions USING
  ((SELECT public.user_has_capability_v1('automation_marketplace.read'::text)) AND (EXISTS ( SELECT 1
     FROM public.automation_asset_listings l
    WHERE ((l.id = automation_asset_listing_versions.listing_id) AND public.automation_marketplace_can_read_asset_v1(automation_asset_listing_versions.organization_id, l.owner_scope_type, l.owner_scope_id, automation_asset_listing_versions.visibility, automation_asset_listing_versions.publication_status)))));
ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_listing_versions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY automation_asset_listings_select ON public.automation_asset_listings USING
  ((SELECT public.user_has_capability_v1('automation_marketplace.read'::text)) AND public.automation_marketplace_can_read_asset_v1(organization_id, owner_scope_type, owner_scope_id, visibility, publication_status));
ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_listings USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY automation_asset_reviews_select ON public.automation_asset_reviews USING
  (((SELECT public.user_has_capability_v1('automation_marketplace.read'::text)) AND (EXISTS ( SELECT 1
     FROM (public.automation_asset_listing_versions v
       JOIN public.automation_asset_listings l ON ((l.id = v.listing_id)))
    WHERE ((v.id = automation_asset_reviews.listing_version_id) AND public.automation_marketplace_current_scope_can_manage_target_v1(l.owner_scope_type, l.owner_scope_id))))) OR ((SELECT public.is_platform_user()) AND (SELECT public.user_has_capability_v1('automation_marketplace.review'::text, 'global'::text, NULL::uuid))));
ALTER POLICY ui_rpc_executor_trusted ON public.automation_asset_reviews USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY bank_accounts_authenticated_select ON public.bank_accounts USING
  ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND public.user_has_permission_v1('finance.read'::text, organization_id)));
ALTER POLICY ui_rpc_executor_trusted ON public.bank_accounts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY bank_recon_matches_select ON public.bank_recon_matches USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.bank_recon_matches USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY basket_items_select ON public.basket_items USING
  ((SELECT public.user_has_resource_capability_v1('basket_items'::text, 'read'::text)) AND (EXISTS ( SELECT 1
     FROM public.baskets b
    WHERE ((b.id = basket_items.basket_id) AND ((SELECT public.is_platform_user()) OR (b.organization_id = (SELECT public.current_user_org_id())))))));
ALTER POLICY ui_rpc_executor_trusted ON public.basket_items USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY basket_transitions_org_select ON public.basket_transitions USING
  (EXISTS ( SELECT 1
     FROM public.baskets b
    WHERE ((b.id = basket_transitions.basket_id) AND (b.organization_id = (SELECT public.current_user_org_id())))));
ALTER POLICY basket_transitions_select ON public.basket_transitions USING
  ((SELECT public.user_has_resource_capability_v1('basket_transitions'::text, 'read'::text)) AND (EXISTS ( SELECT 1
     FROM public.baskets b
    WHERE ((b.id = basket_transitions.basket_id) AND ((SELECT public.is_platform_user()) OR (b.organization_id = (SELECT public.current_user_org_id())))))));
ALTER POLICY ui_rpc_executor_trusted ON public.basket_transitions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY baskets_select ON public.baskets USING
  ((SELECT public.user_has_resource_capability_v1('baskets'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.baskets USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY billing_invoice_events_select ON public.billing_invoice_events USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (EXISTS ( SELECT 1
     FROM public.billing_invoices i
    WHERE ((i.id = billing_invoice_events.invoice_id) AND (i.client_id = (SELECT public.current_user_client_id())))))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (EXISTS ( SELECT 1
     FROM public.billing_invoices i
    WHERE ((i.id = billing_invoice_events.invoice_id) AND (i.sender_id = (SELECT public.current_user_sender_id())))))));
ALTER POLICY ui_rpc_executor_trusted ON public.billing_invoice_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY billing_invoice_lines_select ON public.billing_invoice_lines USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (EXISTS ( SELECT 1
     FROM public.billing_invoices i
    WHERE ((i.id = billing_invoice_lines.invoice_id) AND (i.client_id = (SELECT public.current_user_client_id())))))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (EXISTS ( SELECT 1
     FROM public.billing_invoices i
    WHERE ((i.id = billing_invoice_lines.invoice_id) AND (i.sender_id = (SELECT public.current_user_sender_id())))))));
ALTER POLICY ui_rpc_executor_trusted ON public.billing_invoice_lines USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY billing_invoices_select ON public.billing_invoices USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (client_id = (SELECT public.current_user_client_id()))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (sender_id IS NOT NULL) AND (sender_id = (SELECT public.current_user_sender_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.billing_invoices USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY branch_capacity_windows_select_policy ON public.branch_capacity_windows USING
  ((SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
     FROM public.branches b
    WHERE ((b.id = branch_capacity_windows.branch_id) AND (b.organization_id = (SELECT public.current_user_org_id()))))));
ALTER POLICY branch_capacity_windows_write_policy ON public.branch_capacity_windows USING
  ((SELECT public.user_can_write()) AND (SELECT public.user_has_permission_v1('agreements.write'::text, public.current_user_org_id())) AND ((SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
     FROM public.branches b
    WHERE ((b.id = branch_capacity_windows.branch_id) AND (b.organization_id = (SELECT public.current_user_org_id())))))));
ALTER POLICY ui_rpc_executor_trusted ON public.branch_capacity_windows USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY branch_coverage_windows_select_policy ON public.branch_coverage_windows USING
  ((SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
     FROM public.branches b
    WHERE ((b.id = branch_coverage_windows.branch_id) AND (b.organization_id = (SELECT public.current_user_org_id()))))));
ALTER POLICY branch_coverage_windows_write_policy ON public.branch_coverage_windows USING
  ((SELECT public.user_can_write()) AND (SELECT public.user_has_permission_v1('agreements.write'::text, public.current_user_org_id())) AND ((SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
     FROM public.branches b
    WHERE ((b.id = branch_coverage_windows.branch_id) AND (b.organization_id = (SELECT public.current_user_org_id())))))));
ALTER POLICY ui_rpc_executor_trusted ON public.branch_coverage_windows USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY branch_memberships_select_policy ON public.branch_memberships USING
  ((SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
     FROM public.branches b
    WHERE ((b.id = branch_memberships.branch_id) AND (b.organization_id = (SELECT public.current_user_org_id()))))));
ALTER POLICY branch_memberships_write_policy ON public.branch_memberships USING
  ((SELECT public.user_can_write()) AND (SELECT public.user_has_permission_v1('agreements.write'::text, public.current_user_org_id())) AND ((SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
     FROM public.branches b
    WHERE ((b.id = branch_memberships.branch_id) AND (b.organization_id = (SELECT public.current_user_org_id())))))));
ALTER POLICY ui_rpc_executor_trusted ON public.branch_memberships USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY branch_zones_select_policy ON public.branch_zones USING
  ((SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
     FROM public.branches b
    WHERE ((b.id = branch_zones.branch_id) AND (b.organization_id = (SELECT public.current_user_org_id()))))));
ALTER POLICY branch_zones_write_policy ON public.branch_zones USING
  ((SELECT public.user_can_write()) AND (SELECT public.user_has_permission_v1('agreements.write'::text, public.current_user_org_id())) AND ((SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
     FROM public.branches b
    WHERE ((b.id = branch_zones.branch_id) AND (b.organization_id = (SELECT public.current_user_org_id())))))));
ALTER POLICY ui_rpc_executor_trusted ON public.branch_zones USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY branches_select_policy ON public.branches USING
  ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id())));
ALTER POLICY branches_write_policy ON public.branches USING
  ((SELECT public.user_can_write()) AND public.user_has_permission_v1('agreements.write'::text, organization_id) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.branches USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY cache_config_select ON public.cache_config USING
  ((SELECT public.is_platform_user()));
ALTER POLICY calendar_events_select_policy ON public.calendar_events USING
  ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id())));
ALTER POLICY calendar_events_write_policy ON public.calendar_events USING
  ((SELECT public.user_can_write()) AND public.user_has_permission_v1('agreements.write'::text, organization_id) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY canonical_cities_org_select ON public.canonical_cities USING
  (organization_id = (SELECT public.current_user_org_id()));
ALTER POLICY ui_rpc_executor_trusted ON public.canonical_cities USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY canonical_districts_org_select ON public.canonical_districts USING
  (organization_id = (SELECT public.current_user_org_id()));
ALTER POLICY ui_rpc_executor_trusted ON public.canonical_districts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY capability_grant_requests_access_read_policy ON public.capability_grant_requests USING
  (((organization_id = (SELECT public.current_user_org_id())) OR (SELECT public.is_platform_user())) AND public.user_has_capability_v1('access_policy.read'::text, 'tenant'::text, organization_id));
ALTER POLICY ui_rpc_executor_trusted ON public.capability_grant_requests USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.circuit_breaker_state USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY clients_select ON public.clients USING
  ((SELECT public.user_has_resource_capability_v1('clients'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = ANY (ARRAY['client'::text, 'sender'::text])) AND (id = (SELECT public.current_user_client_id())))));
ALTER POLICY ui_rpc_executor_trusted ON public.clients USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY commercial_agreement_terms_select ON public.commercial_agreement_terms USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (EXISTS ( SELECT 1
     FROM public.commercial_agreements a
    WHERE ((a.id = commercial_agreement_terms.agreement_id) AND (a.organization_id = (SELECT public.current_user_org_id())) AND public.user_has_permission_v1('agreements.read'::text, a.organization_id))))));
ALTER POLICY ui_rpc_executor_trusted ON public.commercial_agreement_terms USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY commercial_agreements_select ON public.commercial_agreements USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND public.user_has_permission_v1('agreements.read'::text, organization_id)));
ALTER POLICY ui_rpc_executor_trusted ON public.commercial_agreements USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.comms_attempts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY decision_log_authenticated_read ON public.decision_log USING
  ((SELECT public.user_has_capability_v1('audit_log.read'::text)) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.decision_log USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
-- Retention moves dated partitions away and later builds never create these names.
DO $dated_partitions$
BEGIN
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.decision_log_2025_10_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_2025_10_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.decision_log_2026_12_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_2026_12_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.decision_log_2027_01_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_2027_01_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.decision_log_2027_02_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_2027_02_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.decision_log_2027_03_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_2027_03_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
END;
$dated_partitions$;
ALTER POLICY ui_rpc_executor_trusted ON public.decision_log_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY domain_events_authenticated_select ON public.domain_events USING
  ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (((SELECT public.current_user_scope_type()) = 'tenant'::text) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (((payload ->> 'client_id'::text) = ((SELECT public.current_user_scope_id()))::text) OR ((payload ? 'sender_id'::text) AND ((payload ->> 'sender_id'::text) IN ( SELECT (s.id)::text AS id
     FROM public.senders s
    WHERE (s.client_id = (SELECT public.current_user_scope_id()))))))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND ((payload ->> 'sender_id'::text) = ((SELECT public.current_user_scope_id()))::text)))));
ALTER POLICY ui_rpc_executor_trusted ON public.domain_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY driver_compliance_events_select_policy ON public.driver_compliance_events USING
  ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (user_id = auth.uid())) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND public.user_has_permission_v1('fleet.read'::text, organization_id)));
ALTER POLICY ui_rpc_executor_trusted ON public.driver_compliance_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY driver_documents_select_policy ON public.driver_documents USING
  ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (user_id = auth.uid())) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND public.user_has_permission_v1('fleet.read'::text, organization_id)));
ALTER POLICY driver_documents_write_policy ON public.driver_documents USING
  ((SELECT public.user_can_write()) AND public.user_has_permission_v1('fleet.write'::text, organization_id) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.driver_documents USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY driver_hours_of_service_select_policy ON public.driver_hours_of_service USING
  ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (EXISTS ( SELECT 1
     FROM public.driver_profiles dp
    WHERE ((dp.id = driver_hours_of_service.driver_id) AND (dp.user_id = auth.uid()))))) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND public.user_has_permission_v1('fleet.read'::text, organization_id)));
ALTER POLICY driver_hours_of_service_write_policy ON public.driver_hours_of_service USING
  ((SELECT public.user_can_write()) AND public.user_has_permission_v1('fleet.write'::text, organization_id) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.driver_hours_of_service USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY driver_profiles_select_policy ON public.driver_profiles USING
  ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (user_id = auth.uid())) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND public.user_has_permission_v1('fleet.read'::text, organization_id)));
ALTER POLICY driver_profiles_write_policy ON public.driver_profiles USING
  ((SELECT public.user_can_write()) AND public.user_has_permission_v1('fleet.write'::text, organization_id) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.driver_profiles USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY feedback_events_select ON public.feedback_events USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (client_id IS NOT NULL) AND (client_id = (SELECT public.current_user_client_id()))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (sender_id IS NOT NULL) AND (sender_id = (SELECT public.current_user_sender_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.feedback_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY field_mappings_select ON public.field_mappings USING
  ((SELECT public.user_has_resource_capability_v1('field_mappings'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR ((SELECT public.current_user_scope_type()) = 'tenant'::text)));
ALTER POLICY ui_rpc_executor_trusted ON public.field_mappings USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY fieldops_user_roles_select_policy ON public.fieldops_user_roles USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY fieldops_v2_cleaning_checks_select_policy ON public.fieldops_v2_cleaning_checks USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY fieldops_v2_incidents_select_policy ON public.fieldops_v2_incidents USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY fieldops_v2_inductions_select_policy ON public.fieldops_v2_inductions USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY fieldops_v2_kyc_docs_select_policy ON public.fieldops_v2_kyc_docs USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND ((user_id = auth.uid()) OR (SELECT public.user_can_write()))));
ALTER POLICY fieldops_v2_pre_shift_passes_select_policy ON public.fieldops_v2_pre_shift_passes USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY fieldops_v2_vehicle_photos_select_policy ON public.fieldops_v2_vehicle_photos USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND ((user_id = auth.uid()) OR (SELECT public.user_can_write()))));
ALTER POLICY fieldops_v2_vehicles_select_policy ON public.fieldops_v2_vehicles USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND ((user_id = auth.uid()) OR (SELECT public.user_can_write()))));
ALTER POLICY ui_rpc_executor_trusted ON public.finance_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY geocodes_select_authenticated ON public.geocodes USING
  (organization_id = (SELECT public.current_user_org_id()));
ALTER POLICY ui_rpc_executor_trusted ON public.geocodes USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY geocoding_alias_audit_org_select ON public.geocoding_alias_audit USING
  (organization_id = (SELECT public.current_user_org_id()));
ALTER POLICY geocoding_attempts_select_authenticated ON public.geocoding_attempts USING
  (organization_id = (SELECT public.current_user_org_id()));
ALTER POLICY ui_rpc_executor_trusted ON public.geocoding_attempts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY handling_units_select_policy ON public.handling_units USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY handling_units_write_policy ON public.handling_units USING
  ((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())))));
ALTER POLICY ui_rpc_executor_trusted ON public.handling_units USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY import_jobs_select ON public.import_jobs USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.import_jobs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY intake_auth_rejections_select ON public.intake_auth_rejections USING
  ((((service = 'api_gateway'::text) AND COALESCE((((SELECT public.user_capability_eval_v1('api_gateway.read'::text)) ->> 'allowed'::text))::boolean, false)) OR ((service = 'webhook_receiver'::text) AND COALESCE((((SELECT public.user_capability_eval_v1('webhooks.read'::text)) ->> 'allowed'::text))::boolean, false))) AND ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (client_id = (SELECT public.current_user_scope_id()))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (sender_id = (SELECT public.current_user_scope_id())))));
ALTER POLICY ui_rpc_executor_trusted ON public.intake_auth_rejections USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY integration_connections_select ON public.integration_connections USING
  ((SELECT public.user_has_capability_v1('automation_marketplace.manage_connections'::text)) AND public.automation_marketplace_current_scope_can_manage_target_v1(owner_scope_type, owner_scope_id));
ALTER POLICY ui_rpc_executor_trusted ON public.integration_connections USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY integration_plugin_approval_events_select ON public.integration_plugin_approval_events USING
  ((SELECT public.user_has_resource_capability_v1('integration_plugins'::text, 'read'::text)) AND public.integration_plugin_user_can_access_org_v1(organization_id));
ALTER POLICY ui_rpc_executor_trusted ON public.integration_plugin_approval_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY integration_plugin_bindings_select ON public.integration_plugin_bindings USING
  ((SELECT public.user_has_resource_capability_v1('integration_plugins'::text, 'read'::text)) AND public.integration_plugin_user_can_access_org_v1(organization_id));
ALTER POLICY ui_rpc_executor_trusted ON public.integration_plugin_bindings USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY integration_plugin_validation_runs_select ON public.integration_plugin_validation_runs USING
  ((SELECT public.user_has_resource_capability_v1('integration_plugins'::text, 'read'::text)) AND public.integration_plugin_user_can_access_org_v1(organization_id));
ALTER POLICY ui_rpc_executor_trusted ON public.integration_plugin_validation_runs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY integration_plugin_versions_select ON public.integration_plugin_versions USING
  ((SELECT public.user_has_resource_capability_v1('integration_plugins'::text, 'read'::text)) AND public.integration_plugin_user_can_access_org_v1(organization_id));
ALTER POLICY ui_rpc_executor_trusted ON public.integration_plugin_versions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY integration_plugins_select ON public.integration_plugins USING
  ((SELECT public.user_has_resource_capability_v1('integration_plugins'::text, 'read'::text)) AND public.integration_plugin_user_can_access_org_v1(organization_id));
ALTER POLICY ui_rpc_executor_trusted ON public.integration_plugins USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY inventory_items_select ON public.inventory_items USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY inventory_movements_select ON public.inventory_movements USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY kpi_definitions_select ON public.kpi_definitions USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.kpi_definitions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY kpi_rollup_events_select ON public.kpi_rollup_events USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY kpi_rollups_daily_select ON public.kpi_rollups_daily USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.kpi_rollups_daily USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY label_artifacts_select_authenticated ON public.label_artifacts USING
  (organization_id = (SELECT public.current_user_org_id()));
ALTER POLICY ui_rpc_executor_trusted ON public.label_artifacts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY label_design_drafts_select ON public.label_design_drafts USING
  ((organization_id = (SELECT public.current_user_org_id())) AND (public.label_designer_is_service_role_v1() OR public.user_has_capability_v1('label_design.read'::text, scope_type, scope_id)));
ALTER POLICY label_design_tokens_select ON public.label_design_tokens USING
  ((SELECT public.user_has_resource_capability_v1('label_design_tokens'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.label_design_tokens USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY label_design_tokens_p0_select ON public.label_design_tokens_p0 USING
  ((SELECT public.user_has_resource_capability_v1('label_design_tokens'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.label_design_tokens_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY label_jobs_select_authenticated ON public.label_jobs USING
  (organization_id = (SELECT public.current_user_org_id()));
ALTER POLICY ui_rpc_executor_trusted ON public.label_jobs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY label_sections_select ON public.label_sections USING
  ((SELECT public.user_has_resource_capability_v1('label_sections'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.label_sections USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY label_sections_p0_select ON public.label_sections_p0 USING
  ((SELECT public.user_has_resource_capability_v1('label_sections'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.label_sections_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY label_template_specs_select_authenticated ON public.label_template_specs USING
  (organization_id = (SELECT public.current_user_org_id()));
ALTER POLICY ui_rpc_executor_trusted ON public.label_template_specs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY label_template_validation_select ON public.label_template_validation USING
  ((SELECT public.user_has_resource_capability_v1('label_template_validation'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.label_template_validation USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY label_template_validation_p0_select ON public.label_template_validation_p0 USING
  ((SELECT public.user_has_resource_capability_v1('label_template_validation'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.label_template_validation_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY label_versions_tenant_select ON public.label_versions USING
  (organization_id = (SELECT public.current_user_org_id()));
ALTER POLICY ui_rpc_executor_trusted ON public.label_versions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY labels_tenant_select ON public.labels USING
  (EXISTS ( SELECT 1
     FROM public.shipments s
    WHERE ((s.id = labels.shipment_id) AND (s.organization_id = (SELECT public.current_user_org_id())))));
ALTER POLICY ui_rpc_executor_trusted ON public.labels USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY location_pings_select ON public.location_pings USING
  ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (actor_user_id = auth.uid())));
ALTER POLICY logistics_migration_items_read ON public.logistics_migration_items USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_scope_id())) AND (organization_id = (SELECT public.current_user_org_id())) AND public.user_has_capability_v1('imports.read'::text, 'tenant'::text, organization_id) AND public.user_has_capability_v1('clients.read'::text, 'tenant'::text, organization_id) AND public.user_has_capability_v1('recipients.read'::text, 'tenant'::text, organization_id)));
ALTER POLICY ui_rpc_executor_trusted ON public.logistics_migration_items USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY logistics_migration_profiles_read ON public.logistics_migration_profiles USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_scope_id())) AND (organization_id = (SELECT public.current_user_org_id())) AND public.user_has_capability_v1('integration_plugins.read'::text, 'tenant'::text, organization_id)));
ALTER POLICY ui_rpc_executor_trusted ON public.logistics_migration_profiles USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY logistics_migration_requests_read ON public.logistics_migration_requests USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_scope_id())) AND (organization_id = (SELECT public.current_user_org_id())) AND public.user_has_capability_v1('imports.read'::text, 'tenant'::text, organization_id) AND public.user_has_capability_v1('clients.read'::text, 'tenant'::text, organization_id) AND public.user_has_capability_v1('recipients.read'::text, 'tenant'::text, organization_id)));
ALTER POLICY ui_rpc_executor_trusted ON public.logistics_migration_requests USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY logistics_migration_sources_read ON public.logistics_migration_sources USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_scope_id())) AND (organization_id = (SELECT public.current_user_org_id())) AND public.user_has_capability_v1('integration_plugins.read'::text, 'tenant'::text, organization_id)));
ALTER POLICY ui_rpc_executor_trusted ON public.logistics_migration_sources USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY lookup_definitions_select ON public.lookup_definitions USING
  ((SELECT public.user_has_resource_capability_v1('lookup_definitions'::text, 'read'::text)));
ALTER POLICY ui_rpc_executor_trusted ON public.lookup_definitions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY lookup_values_select ON public.lookup_values USING
  ((SELECT public.user_has_resource_capability_v1('lookup_values'::text, 'read'::text)));
ALTER POLICY ui_rpc_executor_trusted ON public.lookup_values USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY manual_review_tasks_read_policy ON public.manual_review_tasks USING
  ((SELECT public.user_has_resource_capability_v1('manual_review_tasks'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (((SELECT public.current_user_scope_type()) = 'tenant'::text) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (client_id = (SELECT public.current_user_scope_id()))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (sender_id = (SELECT public.current_user_scope_id())))))));
ALTER POLICY ui_rpc_executor_trusted ON public.manual_review_tasks USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY mapping_configs_select ON public.mapping_configs USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id IS NOT NULL) AND (organization_id = (SELECT public.current_user_org_id())) AND public.user_has_permission_v1('agreements.read'::text, organization_id)));
ALTER POLICY ui_rpc_executor_trusted ON public.mapping_configs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY mapping_operation_reports_select ON public.mapping_operation_reports USING
  ((organization_id = (SELECT public.current_user_org_id())) AND ((SELECT public.user_has_capability_v1('mappings.read'::text)) OR (SELECT public.user_has_capability_v1('integration_plugins.read'::text)) OR (SELECT public.user_has_capability_v1('webhooks.read'::text)) OR (SELECT public.user_has_capability_v1('api_routes.read'::text)) OR (SELECT public.user_has_capability_v1('system.write'::text))));
ALTER POLICY ui_rpc_executor_trusted ON public.mapping_operation_reports USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY marketing_demo_requests_console_read_policy ON public.marketing_demo_requests USING
  ((SELECT public.is_platform_user()) AND ((SELECT public.user_has_capability_v1('webhooks.read'::text)) OR (SELECT public.user_has_capability_v1('observability.read'::text)) OR (SELECT public.user_has_capability_v1('audit_log.read'::text))));
ALTER POLICY ui_rpc_executor_trusted ON public.marketing_demo_requests USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY marketplace_availability_windows_read_policy ON public.marketplace_availability_windows USING
  ((SELECT public.user_has_resource_capability_v1('marketplace_participants'::text, 'read'::text)) AND (EXISTS ( SELECT 1
     FROM public.marketplace_participant_profiles p
    WHERE ((p.id = marketplace_availability_windows.participant_profile_id) AND public.marketplace_org_match_v1(p.organization_id)))));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_availability_windows USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY marketplace_awards_read_policy ON public.marketplace_awards USING
  ((SELECT public.user_has_resource_capability_v1('marketplace_awards'::text, 'read'::text)) AND public.marketplace_can_read_contract_v1(requester_organization_id, supplier_organization_id));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_awards USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY marketplace_contracts_read_policy ON public.marketplace_contracts USING
  ((SELECT public.user_has_resource_capability_v1('marketplace_contracts'::text, 'read'::text)) AND public.marketplace_can_read_contract_v1(requester_organization_id, supplier_organization_id));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_contracts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY marketplace_disputes_read_policy ON public.marketplace_disputes USING
  ((SELECT public.user_has_resource_capability_v1('marketplace_disputes'::text, 'read'::text)) AND public.marketplace_can_read_contract_v1(opened_by_organization_id, counterparty_organization_id));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_disputes USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY marketplace_events_read_policy ON public.marketplace_events USING
  ((SELECT public.user_has_resource_capability_v1('marketplace_requests'::text, 'read'::text)) AND public.marketplace_org_match_v1(organization_id));
ALTER POLICY marketplace_offers_read_policy ON public.marketplace_offers USING
  ((SELECT public.user_has_resource_capability_v1('marketplace_offers'::text, 'read'::text)) AND (public.marketplace_org_match_v1(supplier_organization_id) OR (EXISTS ( SELECT 1
     FROM public.marketplace_requests r
    WHERE ((r.id = marketplace_offers.request_id) AND public.marketplace_org_match_v1(r.requester_organization_id))))));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_offers USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY marketplace_participant_capabilities_read_policy ON public.marketplace_participant_capabilities USING
  ((SELECT public.user_has_resource_capability_v1('marketplace_participants'::text, 'read'::text)) AND (EXISTS ( SELECT 1
     FROM public.marketplace_participant_profiles p
    WHERE ((p.id = marketplace_participant_capabilities.participant_profile_id) AND public.marketplace_org_match_v1(p.organization_id)))));
ALTER POLICY marketplace_participant_memberships_read_policy ON public.marketplace_participant_memberships USING
  ((SELECT public.user_has_resource_capability_v1('marketplace_participants'::text, 'read'::text)) AND (EXISTS ( SELECT 1
     FROM public.marketplace_participant_profiles p
    WHERE ((p.id = marketplace_participant_memberships.participant_profile_id) AND public.marketplace_org_match_v1(p.organization_id)))));
ALTER POLICY marketplace_participant_profiles_read_policy ON public.marketplace_participant_profiles USING
  ((SELECT public.user_has_resource_capability_v1('marketplace_participants'::text, 'read'::text)) AND (public.marketplace_org_match_v1(organization_id) OR public.marketplace_profile_network_visible_v1(status, listing_status)));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_participant_profiles USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY marketplace_participant_requests_read_policy ON public.marketplace_participant_requests USING
  ((SELECT public.user_has_resource_capability_v1('marketplace_participant_requests'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR public.marketplace_org_match_v1(requested_organization_id) OR public.marketplace_org_match_v1(approved_organization_id)));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_participant_requests USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY marketplace_reputation_events_read_policy ON public.marketplace_reputation_events USING
  ((SELECT public.user_has_resource_capability_v1('marketplace_reputation_snapshots'::text, 'read'::text)) AND public.marketplace_org_match_v1(organization_id));
ALTER POLICY marketplace_reputation_snapshots_read_policy ON public.marketplace_reputation_snapshots USING
  ((SELECT public.user_has_resource_capability_v1('marketplace_reputation_snapshots'::text, 'read'::text)) AND (public.marketplace_org_match_v1(organization_id) OR public.marketplace_current_org_has_approved_participant_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_reputation_snapshots USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY marketplace_request_items_read_policy ON public.marketplace_request_items USING
  ((SELECT public.user_has_resource_capability_v1('marketplace_requests'::text, 'read'::text)) AND (EXISTS ( SELECT 1
     FROM public.marketplace_requests r
    WHERE ((r.id = marketplace_request_items.request_id) AND public.marketplace_can_read_request_v1(r.requester_organization_id, r.status)))));
ALTER POLICY marketplace_requests_read_policy ON public.marketplace_requests USING
  ((SELECT public.user_has_resource_capability_v1('marketplace_requests'::text, 'read'::text)) AND public.marketplace_can_read_request_v1(requester_organization_id, status));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_requests USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY marketplace_verification_records_read_policy ON public.marketplace_verification_records USING
  ((SELECT public.user_has_resource_capability_v1('marketplace_verification_records'::text, 'read'::text)) AND (EXISTS ( SELECT 1
     FROM public.marketplace_participant_profiles p
    WHERE ((p.id = marketplace_verification_records.participant_profile_id) AND public.marketplace_org_match_v1(p.organization_id)))));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_verification_records USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY marketplace_work_packages_read_policy ON public.marketplace_work_packages USING
  ((SELECT public.user_has_resource_capability_v1('marketplace_work_packages'::text, 'read'::text)) AND public.marketplace_can_read_contract_v1(requester_organization_id, supplier_organization_id));
ALTER POLICY ui_rpc_executor_trusted ON public.marketplace_work_packages USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY mis_sort_exceptions_org_select ON public.mis_sort_exceptions USING
  (organization_id = (SELECT public.current_user_org_id()));
ALTER POLICY ui_rpc_executor_trusted ON public.mis_sort_exceptions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.operation_handlers USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY operation_templates_select ON public.operation_templates USING
  ((SELECT public.user_has_resource_capability_v1('operation_templates'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
     FROM public.providers p
    WHERE ((p.id = operation_templates.provider_id) AND (p.organization_id = (SELECT public.current_user_org_id())))))));
ALTER POLICY ui_rpc_executor_trusted ON public.operation_templates USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.ops_alerts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ops_session_events_select ON public.ops_session_events USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ops_sessions_select ON public.ops_sessions USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.ops_sessions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY organizations_select ON public.organizations USING
  ((SELECT public.user_has_resource_capability_v1('organizations'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.organizations USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.outbound_calls USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY planning_os_execution_cards_select ON public.planning_os_execution_cards USING
  ((SELECT public.user_has_capability_v1('audit_log.read'::text)));
ALTER POLICY ui_rpc_executor_trusted ON public.planning_os_execution_cards USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY planning_os_project_items_select ON public.planning_os_project_items USING
  ((SELECT public.user_has_capability_v1('audit_log.read'::text)));
ALTER POLICY ui_rpc_executor_trusted ON public.planning_os_project_items USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY provider_auth_configs_select ON public.provider_auth_configs USING
  ((SELECT public.user_has_resource_capability_v1('provider_auth_configs'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
     FROM public.providers p
    WHERE ((p.id = provider_auth_configs.provider_id) AND (p.organization_id = (SELECT public.current_user_org_id())))))));
ALTER POLICY ui_rpc_executor_trusted ON public.provider_auth_configs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.provider_health_logs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY providers_select ON public.providers USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND public.user_has_permission_v1('agreements.read'::text, organization_id)));
ALTER POLICY ui_rpc_executor_trusted ON public.providers USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY rbac_role_permissions_select_policy ON public.rbac_role_permissions USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.rbac_role_permissions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.rbac_role_template_permissions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.rbac_role_templates USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY rbac_roles_select_policy ON public.rbac_roles USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.rbac_roles USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY rbac_user_role_assignments_select_policy ON public.rbac_user_role_assignments USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.rbac_user_role_assignments USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY recipients_select ON public.recipients USING
  ((SELECT public.user_has_resource_capability_v1('recipients'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (client_id = (SELECT public.current_user_client_id()))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (EXISTS ( SELECT 1
     FROM public.shipments s
    WHERE ((s.sender_id = (SELECT public.current_user_sender_id())) AND (s.client_id = recipients.client_id) AND (s.recipient_id = recipients.id))
   LIMIT 1)))));
ALTER POLICY ui_rpc_executor_trusted ON public.recipients USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY return_events_select ON public.return_events USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (EXISTS ( SELECT 1
     FROM public.returns r
    WHERE ((r.id = return_events.return_id) AND (r.client_id = (SELECT public.current_user_client_id())))))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (EXISTS ( SELECT 1
     FROM public.returns r
    WHERE ((r.id = return_events.return_id) AND (r.sender_id = (SELECT public.current_user_sender_id())))))));
ALTER POLICY returns_select ON public.returns USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (client_id = (SELECT public.current_user_client_id()))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (sender_id = (SELECT public.current_user_sender_id()))));
ALTER POLICY route_plan_events_select ON public.route_plan_events USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.route_plan_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY route_plans_select ON public.route_plans USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.route_plans USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.route_run_assignment_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.route_run_assignments USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY route_runs_select_policy ON public.route_runs USING
  ((SELECT public.is_platform_user()) OR (organization_id = (SELECT CASE WHEN public.route_run_actor_can_read_v1(public.current_user_org_id(), NULL, NULL) THEN public.current_user_org_id() END)) OR public.route_run_actor_can_read_v1(organization_id, id, driver_user_id));
ALTER POLICY route_runs_write_policy ON public.route_runs USING
  ((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())))));
ALTER POLICY ui_rpc_executor_trusted ON public.route_runs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.route_stop_reassignment_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY route_stops_select_policy ON public.route_stops USING
  ((SELECT public.is_platform_user()) OR (organization_id = (SELECT CASE WHEN public.route_run_actor_can_read_v1(public.current_user_org_id(), NULL, NULL) THEN public.current_user_org_id() END)) OR public.route_run_actor_can_read_v1(organization_id, route_run_id, NULL::uuid));
ALTER POLICY route_stops_write_policy ON public.route_stops USING
  ((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())))));
ALTER POLICY ui_rpc_executor_trusted ON public.route_stops USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY scan_events_select ON public.scan_events USING
  ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (actor_user_id = auth.uid())));
ALTER POLICY scan_events_warehouse_checkpoint_select ON public.scan_events USING
  ((scan_type = ANY (ARRAY['warehouse_checkpoint'::text, 'correction'::text])) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND public.user_has_capability_v1('warehouse.read'::text, 'tenant'::text, organization_id))));
ALTER POLICY ui_rpc_executor_trusted ON public.scan_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.schema_registry USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.scope_projection_contracts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.scope_type_registry USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY senders_select ON public.senders USING
  ((SELECT public.user_has_resource_capability_v1('senders'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (EXISTS ( SELECT 1
     FROM public.clients c
    WHERE ((c.id = senders.client_id) AND (c.organization_id = (SELECT public.current_user_org_id())))))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (client_id = (SELECT public.current_user_client_id()))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (id = (SELECT public.current_user_sender_id())))));
ALTER POLICY ui_rpc_executor_trusted ON public.senders USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY service_levels_select_policy ON public.service_levels USING
  ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id())));
ALTER POLICY service_levels_write_policy ON public.service_levels USING
  ((SELECT public.user_can_write()) AND public.user_has_permission_v1('agreements.write'::text, organization_id) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.service_levels USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY service_offerings_select_policy ON public.service_offerings USING
  ((SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
     FROM public.branches b
    WHERE ((b.id = service_offerings.branch_id) AND (b.organization_id = (SELECT public.current_user_org_id()))))));
ALTER POLICY service_offerings_write_policy ON public.service_offerings USING
  ((SELECT public.user_can_write()) AND (SELECT public.user_has_permission_v1('agreements.write'::text, public.current_user_org_id())) AND ((SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
     FROM public.branches b
    WHERE ((b.id = service_offerings.branch_id) AND (b.organization_id = (SELECT public.current_user_org_id())))))));
ALTER POLICY ui_rpc_executor_trusted ON public.service_offerings USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.settings_category_registry USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY settings_resolution_log_authenticated_read ON public.settings_resolution_log USING
  ((SELECT public.user_has_capability_v1('settings.read'::text)) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
-- Retention moves dated partitions away and later builds never create these names.
DO $dated_partitions$
BEGIN
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.settings_resolution_log_2026_12_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log_2026_12_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.settings_resolution_log_2027_01_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log_2027_01_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.settings_resolution_log_2027_02_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log_2027_02_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.settings_resolution_log_2027_03_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log_2027_03_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
END;
$dated_partitions$;
ALTER POLICY ui_rpc_executor_trusted ON public.settings_resolution_log_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.settlement_batch_finance_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.settlement_batches USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.settlement_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY shipment_actions_select_authenticated ON public.shipment_actions USING
  ((SELECT public.user_has_resource_capability_v1('shipment_actions'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (client_id = (SELECT public.current_user_client_id()))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (EXISTS ( SELECT 1
     FROM public.shipments s
    WHERE ((s.id = shipment_actions.shipment_id) AND (s.client_id = shipment_actions.client_id) AND (s.sender_id = (SELECT public.current_user_sender_id())))
   LIMIT 1)))));
ALTER POLICY ui_rpc_executor_trusted ON public.shipment_actions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY shipment_boxes_tenant_select ON public.shipment_boxes USING
  (EXISTS ( SELECT 1
     FROM public.shipments s
    WHERE ((s.id = shipment_boxes.shipment_id) AND (s.organization_id = (SELECT public.current_user_org_id())))));
ALTER POLICY ui_rpc_executor_trusted ON public.shipment_boxes USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY shipment_holds_select_policy ON public.shipment_holds USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY shipment_reference_numbers_tenant_select ON public.shipment_reference_numbers USING
  (EXISTS ( SELECT 1
     FROM public.shipments s
    WHERE ((s.id = shipment_reference_numbers.shipment_id) AND (s.client_id = shipment_reference_numbers.client_id) AND (s.organization_id = (SELECT public.current_user_org_id())))));
ALTER POLICY ui_rpc_executor_trusted ON public.shipment_reference_numbers USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY shipments_select ON public.shipments USING
  ((SELECT public.user_has_resource_capability_v1('shipments'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (client_id = (SELECT public.current_user_client_id()))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (sender_id = (SELECT public.current_user_sender_id())))));
ALTER POLICY ui_rpc_executor_trusted ON public.shipments USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.shipments_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY subscription_events_select ON public.subscription_events USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND public.user_has_permission_v1('agreements.read'::text, organization_id) AND (EXISTS ( SELECT 1
     FROM public.subscriptions s
    WHERE ((s.id = subscription_events.subscription_id) AND (s.organization_id = subscription_events.organization_id))))));
ALTER POLICY subscriptions_select ON public.subscriptions USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND public.user_has_permission_v1('agreements.read'::text, organization_id)));
ALTER POLICY ui_rpc_executor_trusted ON public.subscriptions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY support_case_events_select ON public.support_case_events USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((NOT ((payload ? 'direction'::text) OR (payload ? 'support_message_id'::text))) OR (((payload ->> 'direction'::text) = ANY (ARRAY['inbound'::text, 'outbound'::text])) AND (COALESCE((payload ->> 'channel'::text), ''::text) <> 'internal'::text))) AND ((((SELECT public.current_user_scope_type()) = 'client'::text) AND (EXISTS ( SELECT 1
     FROM public.support_cases sc
    WHERE ((sc.id = support_case_events.support_case_id) AND (sc.client_id = (SELECT public.current_user_client_id())))))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (EXISTS ( SELECT 1
     FROM public.support_cases sc
    WHERE ((sc.id = support_case_events.support_case_id) AND (sc.sender_id = (SELECT public.current_user_sender_id())))))))));
ALTER POLICY ui_rpc_executor_trusted ON public.support_case_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY support_case_tags_select ON public.support_case_tags USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (EXISTS ( SELECT 1
     FROM public.support_cases sc
    WHERE ((sc.id = support_case_tags.support_case_id) AND (sc.client_id = (SELECT public.current_user_client_id())))))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (EXISTS ( SELECT 1
     FROM public.support_cases sc
    WHERE ((sc.id = support_case_tags.support_case_id) AND (sc.sender_id = (SELECT public.current_user_sender_id())))))));
ALTER POLICY support_cases_select ON public.support_cases USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (client_id IS NOT NULL) AND (client_id = (SELECT public.current_user_client_id()))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (sender_id IS NOT NULL) AND (sender_id = (SELECT public.current_user_sender_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.support_cases USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY support_messages_select ON public.support_messages USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (EXISTS ( SELECT 1
     FROM public.support_cases sc
    WHERE ((sc.id = support_messages.support_case_id) AND (sc.client_id = (SELECT public.current_user_client_id())))))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (EXISTS ( SELECT 1
     FROM public.support_cases sc
    WHERE ((sc.id = support_messages.support_case_id) AND (sc.sender_id = (SELECT public.current_user_sender_id())))))));
ALTER POLICY ui_rpc_executor_trusted ON public.support_messages USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.support_user_roster_policy USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY tabular_import_run_rows_select ON public.tabular_import_run_rows USING
  ((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY tabular_import_runs_select ON public.tabular_import_runs USING
  ((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.tabular_import_runs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY task_events_select ON public.task_events USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (EXISTS ( SELECT 1
     FROM public.tasks t
    WHERE ((t.id = task_events.task_id) AND (t.client_id = (SELECT public.current_user_client_id())))))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (EXISTS ( SELECT 1
     FROM public.tasks t
    WHERE ((t.id = task_events.task_id) AND (t.sender_id = (SELECT public.current_user_sender_id())))))));
ALTER POLICY ui_rpc_executor_trusted ON public.task_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY task_types_select ON public.task_types USING
  ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id())));
ALTER POLICY ui_rpc_executor_trusted ON public.task_types USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY tasks_select ON public.tasks USING
  ((SELECT public.is_platform_user()) OR ((EXISTS ( SELECT 1
     FROM public.task_types tt
    WHERE ((tt.id = tasks.task_type_id) AND (tt.key = 'wallet_withdrawal_request'::text)))) AND (organization_id = (SELECT public.current_user_org_id())) AND (((resource_type = 'user'::text) AND (resource_id = auth.uid())) OR public.user_has_permission_v1('finance.read'::text, organization_id))) OR ((NOT (EXISTS ( SELECT 1
     FROM public.task_types tt
    WHERE ((tt.id = tasks.task_type_id) AND (tt.key = 'wallet_withdrawal_request'::text))))) AND ((((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (client_id = (SELECT public.current_user_client_id()))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (sender_id = (SELECT public.current_user_sender_id()))))));
ALTER POLICY ui_rpc_executor_trusted ON public.tasks USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY tenant_signup_requests_read_policy ON public.tenant_signup_requests USING
  ((SELECT public.user_has_resource_capability_v1('tenant_signup_requests'::text, 'read'::text)) AND (SELECT public.is_platform_user()));
ALTER POLICY ui_rpc_executor_trusted ON public.tenant_signup_requests USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY tracking_sessions_select ON public.tracking_sessions USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (client_id = (SELECT public.current_user_client_id()))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (sender_id = (SELECT public.current_user_sender_id()))));
ALTER POLICY ui_event_log_authenticated_read ON public.ui_event_log USING
  (((SELECT public.user_has_capability_v1('observability.read'::text)) OR (SELECT public.user_has_capability_v1('audit_log.read'::text))) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.ui_event_log USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY usage_events_select ON public.usage_events USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND public.user_has_permission_v1('usage.read'::text, organization_id)));
ALTER POLICY ui_rpc_executor_trusted ON public.user_devices USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY user_devices_select ON public.user_devices USING
  ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND ((user_id = auth.uid()) OR (SELECT public.user_has_capability_v1('user_devices.read'::text, public.current_user_scope_type(), public.current_user_scope_id())))));
ALTER POLICY ui_rpc_executor_trusted ON public.users USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY users_authenticated_select ON public.users USING
  ((id = auth.uid()) OR ((SELECT public.user_has_capability_v1('users.read'::text)) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id())))));
ALTER POLICY ui_rpc_executor_trusted ON public.vehicle_assignments USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY vehicle_assignments_select_policy ON public.vehicle_assignments USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY vehicle_assignments_write_policy ON public.vehicle_assignments USING
  ((SELECT public.user_can_write()) AND public.user_has_permission_v1('fleet.write'::text, organization_id) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.vehicle_documents USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY vehicle_documents_select_policy ON public.vehicle_documents USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND public.user_has_permission_v1('fleet.read'::text, organization_id)));
ALTER POLICY vehicle_documents_write_policy ON public.vehicle_documents USING
  ((SELECT public.user_can_write()) AND public.user_has_permission_v1('fleet.write'::text, organization_id) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.vehicle_events USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY vehicle_events_select_policy ON public.vehicle_events USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY vehicle_events_write_policy ON public.vehicle_events USING
  ((SELECT public.user_can_write()) AND public.user_has_permission_v1('fleet.write'::text, organization_id) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.vehicle_maintenance_windows USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY vehicle_maintenance_windows_select_policy ON public.vehicle_maintenance_windows USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY vehicle_maintenance_windows_write_policy ON public.vehicle_maintenance_windows USING
  ((SELECT public.user_can_write()) AND public.user_has_permission_v1('fleet.write'::text, organization_id) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.vehicle_types USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY vehicle_types_select_policy ON public.vehicle_types USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY vehicle_types_write_policy ON public.vehicle_types USING
  ((SELECT public.user_can_write()) AND public.user_has_permission_v1('fleet.write'::text, organization_id) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.vehicles USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY vehicles_select_policy ON public.vehicles USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY vehicles_write_policy ON public.vehicles USING
  ((SELECT public.user_can_write()) AND public.user_has_permission_v1('fleet.write'::text, organization_id) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY warehouse_locations_select_policy ON public.warehouse_locations USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY warehouse_locations_write_policy ON public.warehouse_locations USING
  ((SELECT public.user_can_write()) AND public.user_has_permission_v1('agreements.write'::text, organization_id) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.warehouse_transfer_items USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY warehouse_transfer_items_select_policy ON public.warehouse_transfer_items USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY warehouse_transfer_items_write_policy ON public.warehouse_transfer_items USING
  ((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())))));
ALTER POLICY ui_rpc_executor_trusted ON public.warehouse_transfers USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY warehouse_transfers_select_policy ON public.warehouse_transfers USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY warehouse_transfers_write_policy ON public.warehouse_transfers USING
  ((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())))));
ALTER POLICY ui_rpc_executor_trusted ON public.wave_catalog USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.webhook_inbox USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY webhook_inbox_select ON public.webhook_inbox USING
  ((SELECT public.user_has_resource_capability_v1('webhook_inbox'::text, 'read'::text)) AND (EXISTS ( SELECT 1
     FROM public.webhook_sources ws
    WHERE ((ws.id = webhook_inbox.webhook_source_id) AND ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (ws.organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (EXISTS ( SELECT 1
             FROM public.senders s
            WHERE ((s.id = ws.sender_id) AND (s.client_id = (SELECT public.current_user_scope_id())))))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (ws.sender_id = (SELECT public.current_user_scope_id()))))))));
ALTER POLICY ui_rpc_executor_trusted ON public.webhook_inbox_replays USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY webhook_log_select ON public.webhook_log USING
  ((SELECT public.user_has_resource_capability_v1('webhook_log'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));
-- Retention moves dated partitions away and later builds never create these names.
DO $dated_partitions$
BEGIN
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2025_w41_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2025_w41_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2025_w42_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2025_w42_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2025_w43_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2025_w43_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2025_w44_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2025_w44_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2026_w52_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2026_w52_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2026_w53_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2026_w53_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2027_w01_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2027_w01_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
  IF EXISTS (SELECT FROM pg_policy WHERE polrelid = to_regclass('public.webhook_log_2027_w02_p0') AND polname = 'ui_rpc_executor_trusted') THEN
    ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_2027_w02_p0 USING
      ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
  END IF;
END;
$dated_partitions$;
ALTER POLICY ui_rpc_executor_trusted ON public.webhook_log_p0 USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.webhook_rules USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY webhook_rules_tenant_select ON public.webhook_rules USING
  ((SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
     FROM public.webhook_sources ws
    WHERE ((ws.id = webhook_rules.webhook_source_id) AND (ws.organization_id = (SELECT public.current_user_org_id()))))));
ALTER POLICY ui_rpc_executor_trusted ON public.webhook_sources USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY webhook_sources_select ON public.webhook_sources USING
  ((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND public.user_has_permission_v1('agreements.read'::text, organization_id)));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_binding_dispatches USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY workflow_binding_dispatches_authenticated_select ON public.workflow_binding_dispatches USING
  ((SELECT public.is_platform_user()) OR ((organization_id IS NOT NULL) AND (organization_id = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_binding_registry USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_binding_stage_registry USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_run_steps USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY workflow_run_steps_isolation_policy ON public.workflow_run_steps USING
  (workflow_run_id IN ( SELECT workflow_runs.id
     FROM public.workflow_runs
    WHERE (COALESCE(((workflow_runs.context ->> 'organization_id'::text))::uuid, (SELECT public.current_user_org_id())) = (SELECT public.current_user_org_id()))));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_run_triggers USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY workflow_run_triggers_authenticated_select ON public.workflow_run_triggers USING
  ((SELECT public.user_has_capability_v1('workflow_runs.read'::text)) AND public.workflow_template_scope_allowed(scope_type, scope_id));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_runs USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY workflow_runs_isolation_policy ON public.workflow_runs USING
  (COALESCE(((context ->> 'organization_id'::text))::uuid, (SELECT public.current_user_org_id())) = (SELECT public.current_user_org_id()));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_schedule_triggers USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY workflow_schedule_triggers_authenticated_select ON public.workflow_schedule_triggers USING
  ((SELECT public.user_has_capability_v1('workflow_runs.read'::text)) AND public.workflow_template_scope_allowed(scope_type, scope_id));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_template_revisions USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY workflow_template_revisions_select ON public.workflow_template_revisions USING
  ((SELECT public.user_has_capability_v1('automation_marketplace.read'::text)) AND public.automation_marketplace_current_scope_can_manage_target_v1(scope_type, scope_id));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_template_steps USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_templates USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY ui_rpc_executor_trusted ON public.workflow_trigger_fires USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY workflow_trigger_fires_authenticated_select ON public.workflow_trigger_fires USING
  ((SELECT public.user_has_capability_v1('workflow_runs.read'::text)) AND (EXISTS ( SELECT 1
     FROM public.workflow_run_triggers wrt
    WHERE ((wrt.id = workflow_trigger_fires.workflow_run_trigger_id) AND public.workflow_template_scope_allowed(wrt.scope_type, wrt.scope_id)))));
ALTER POLICY ui_rpc_executor_trusted ON public.zone_districts USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY zone_districts_select_policy ON public.zone_districts USING
  ((SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
     FROM public.zones z
    WHERE ((z.id = zone_districts.zone_id) AND (z.organization_id = (SELECT public.current_user_org_id()))))));
ALTER POLICY zone_districts_write_policy ON public.zone_districts USING
  ((SELECT public.user_can_write()) AND (SELECT public.user_has_permission_v1('agreements.write'::text, public.current_user_org_id())) AND ((SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
     FROM public.zones z
    WHERE ((z.id = zone_districts.zone_id) AND (z.organization_id = (SELECT public.current_user_org_id())))))));
ALTER POLICY ui_rpc_executor_trusted ON public.zone_override_requests USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY zone_override_requests_authenticated_select ON public.zone_override_requests USING
  ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id())));
ALTER POLICY ui_rpc_executor_trusted ON public.zones USING
  ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
ALTER POLICY zones_select_policy ON public.zones USING
  ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id())));
ALTER POLICY zones_write_policy ON public.zones USING
  ((SELECT public.user_can_write()) AND public.user_has_permission_v1('agreements.write'::text, organization_id) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))));

COMMIT;
