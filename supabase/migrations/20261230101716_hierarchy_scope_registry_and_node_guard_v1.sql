-- Track 6J exact-head repair.
-- Register hierarchy_nodes in the canonical live read contract and make the
-- SECURITY DEFINER hierarchy RPC apply the same node-level scope predicate as
-- the table RLS policy. This is append-only and follows 20261230101706.
BEGIN;
SELECT pg_advisory_lock(hashtext('20261230101716_hierarchy_scope_registry_and_node_guard_v1'));
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.hierarchy_scope_nodes_v1()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
BEGIN
  IF auth.role() <> 'authenticated' OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'hierarchy_scope:authenticated_required' USING ERRCODE = '42501';
  END IF;
  IF NOT COALESCE(public.is_platform_user(), FALSE)
     AND (v_org IS NULL OR NOT public.organization_membership_is_active_v1(auth.uid(), v_org)) THEN
    RAISE EXCEPTION 'hierarchy_scope:membership_required' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
    'nodes', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', n.id, 'organization_id', n.organization_id, 'node_type', n.node_type,
        'node_key', n.node_key, 'label_en', n.label_en, 'label_ar', n.label_ar,
        'is_active', n.is_active, 'source_table', n.source_table, 'source_id', n.source_id
      ) ORDER BY n.node_type, n.label_en, n.id)
      FROM public.hierarchy_nodes n
      WHERE n.is_active
        AND (public.is_platform_user() OR n.organization_id = v_org OR n.node_type = 'platform')
        AND public.is_in_scope_v1(n.id, auth.uid())
    ), '[]'::jsonb),
    'organization_id', v_org
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.hierarchy_scope_nodes_v1() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.hierarchy_scope_nodes_v1() TO authenticated;

DO $registry$
DECLARE
  v_setting RECORD;
  v_resource CONSTANT JSONB := $json${
    "key":"hierarchy_nodes",
    "label":"Hierarchy scopes",
    "relation":"public.hierarchy_nodes",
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
     WHERE s.category = 'ui_read_registry'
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
        'migration:20261230101716_hierarchy_scope_registry_and_node_guard_v1.sql',
        v_setting.schema_version,
        'Register the hierarchy node read contract for the scoped TenantPicker'
      );
    END IF;
  END LOOP;
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
END;
$registry$;

-- The relation grant already comes from the hierarchy-primitives migration.
-- Keep this explicit, while retaining the deny-by-default ACL for every other role.
REVOKE ALL ON TABLE public.hierarchy_nodes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.hierarchy_nodes TO authenticated, ui_rpc_executor;

DO $receipt$
DECLARE
  v_seal TEXT;
  v_digest TEXT;
  v_before JSONB;
  v_after JSONB;
  v_added JSONB;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  v_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_digest IS NULL OR v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Privilege receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT v_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT v_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT jsonb_build_array(jsonb_build_object(
    'object_kind', 'relation', 'object_id', 'public.hierarchy_nodes'::regclass::oid,
    'privilege', 'SELECT', 'column_name', NULL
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

SELECT pg_advisory_unlock(hashtext('20261230101716_hierarchy_scope_registry_and_node_guard_v1'));
COMMIT;
