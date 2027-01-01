-- Expose the same authorized rows to the registry and the hierarchy RPC.
-- The executor has no direct access to hierarchy tables or membership helpers.
BEGIN;
SELECT pg_advisory_lock(hashtext('20261230102116_hierarchy_scope_registry_and_node_guard_v1'));
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE VIEW public.hierarchy_scope_read_v1 WITH (security_invoker = true) AS
  SELECT id, organization_id, node_type, node_key, label_en, label_ar, is_active
  FROM public.hierarchy_scope_rows_v1();
REVOKE ALL ON public.hierarchy_scope_read_v1 FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT SELECT ON public.hierarchy_scope_read_v1 TO ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.hierarchy_scope_rows_v1() TO ui_rpc_executor;

DO $registry$
DECLARE
  v_setting RECORD;
  v_resource CONSTANT JSONB := $json${
    "key":"hierarchy_nodes",
    "label":"Hierarchy scopes",
    "relation":"public.hierarchy_scope_read_v1",
    "id_column":"id",
    "capability_read":"organizations.read",
    "read_scope_types":["platform","tenant"],
    "scope_columns":{"tenant":"organization_id"},
    "default_sort":{"column":"label_en","direction":"asc"},
    "select":["id","organization_id","node_type","node_key","label_en","label_ar","is_active"]
  }$json$::jsonb;
  v_value JSONB;
BEGIN
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version
      FROM public.settings s
      JOIN public.settings_versions sv
        ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'ui_read_registry' AND jsonb_typeof(sv.value->'resources') = 'array'
     ORDER BY s.scope_type, s.scope_id
     FOR UPDATE OF s, sv
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(COALESCE(v_setting.value->'resources', '[]'::jsonb)) r
       WHERE r->>'key' = 'hierarchy_nodes'
    ) THEN
      v_value := jsonb_set(
        v_setting.value,
        '{resources}',
        COALESCE(v_setting.value->'resources', '[]'::jsonb) || jsonb_build_array(v_resource),
        TRUE
      );
      PERFORM public.upsert_settings_value_v1(
        'ui_read_registry', v_setting.scope_type, v_setting.scope_id, v_value,
        'migration:20261230102116_hierarchy_scope_registry_and_node_guard_v1.sql',
        v_setting.schema_version,
        'Register the hierarchy node read contract for the scoped TenantPicker'
      );
    END IF;
  END LOOP;
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
END;
$registry$;

DO $receipt$
DECLARE
  v_seal TEXT;
  v_digest TEXT;
  v_before JSONB;
  v_after JSONB;
  v_added JSONB;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid = 'public.marketplace_review_readback_state_v1'::regclass)
     IS DISTINCT FROM current_user::regrole::oid THEN RAISE EXCEPTION 'Privilege receipt owner mismatch'; END IF;
  v_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_digest IS NULL OR v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Privilege receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT v_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT v_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT jsonb_build_array(jsonb_build_object(
    'object_kind', 'relation', 'object_id', 'public.hierarchy_scope_read_v1'::regclass::oid,
    'privilege', 'SELECT', 'column_name', NULL
  ), jsonb_build_object(
    'object_kind', 'function', 'object_id', 'public.hierarchy_scope_rows_v1()'::regprocedure::oid,
    'privilege', 'EXECUTE', 'column_name', NULL
  )) INTO v_added;
  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('hierarchy_scope_registry_and_node_guard_v1', jsonb_build_object(
    'predecessor_seal', v_seal, 'plan_before', v_before, 'plan_after', v_after, 'added', v_added
  ));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');
  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for hierarchy node reads';
  END IF;
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

SELECT pg_advisory_unlock(hashtext('20261230102116_hierarchy_scope_registry_and_node_guard_v1'));
COMMIT;
