-- Raw row snapshots are confined to the signed-in user's organization, even
-- for platform users. A support session must never turn staff into an operator.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE FUNCTION public.audit_change_reader_org_v1()
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $reader$
DECLARE
  v_org uuid := public.current_user_org_id();
  v_scope text := public.current_user_scope_type();
BEGIN
  IF v_org IS NULL OR v_org = '00000000-0000-0000-0000-000000000000'
     OR v_scope IS NULL OR v_scope NOT IN ('tenant', 'platform')
     OR (v_scope = 'tenant' AND public.current_user_scope_id() IS DISTINCT FROM v_org)
     OR (public.support_session_for_user_v1(auth.uid())).id IS NOT NULL
     OR public.user_has_resource_capability_v1('audit_table_changes', 'read') IS NOT TRUE THEN
    RAISE EXCEPTION 'audit_changes_read_denied' USING ERRCODE = '42501';
  END IF;
  RETURN public.audit_reader_org_v1(v_org);
END;
$reader$;
REVOKE ALL ON FUNCTION public.audit_change_reader_org_v1() FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.audit_change_reader_org_v1() TO authenticated, ui_rpc_executor;
COMMENT ON FUNCTION public.audit_change_reader_org_v1() IS
  'Checks the resource mapping and audit_log.read and returns one resolved organization outside support sessions.';

-- Also constrain generic resource RPCs and direct reads. A permissive policy
-- for the trusted UI executor would otherwise widen the platform scope.
CREATE POLICY audit_changes_reader_scope ON public.audit_table_changes
  AS RESTRICTIVE FOR SELECT TO authenticated, ui_rpc_executor
  USING (organization_id = (SELECT public.audit_change_reader_org_v1()));

-- Check access even for an empty page. The registry reader runs as the
-- non-bypass UI executor and owns filter compilation, projection and cursors.
CREATE FUNCTION api.ui_list_audit_changes_v1(
  p_filters jsonb DEFAULT '{}', p_limit integer DEFAULT 50, p_offset integer DEFAULT 0, p_sort jsonb DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path TO pg_catalog, pg_temp
AS $list$
BEGIN
  PERFORM public.audit_change_reader_org_v1();
  IF jsonb_typeof(p_filters) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid audit filters' USING ERRCODE = '22023';
  END IF;
  RETURN public.ui_list_resource_v1('audit_table_changes', p_filters, p_limit, p_offset, p_sort);
END;
$list$;

CREATE FUNCTION api.ui_audit_change_metrics_v1(p_filters jsonb DEFAULT '{}', p_columns text[] DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path TO pg_catalog, pg_temp
AS $metrics$
BEGIN
  PERFORM public.audit_change_reader_org_v1();
  IF jsonb_typeof(p_filters) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid audit filters' USING ERRCODE = '22023';
  END IF;
  RETURN public.ui_resource_metrics_v1('audit_table_changes', p_filters, p_columns);
END;
$metrics$;

CREATE FUNCTION api.ui_get_audit_change_v1(p_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path TO pg_catalog, pg_temp
AS $detail$
BEGIN
  PERFORM public.audit_change_reader_org_v1();
  RETURN public.ui_get_resource_v1('audit_table_changes', p_id);
END;
$detail$;

REVOKE ALL ON FUNCTION api.ui_list_audit_changes_v1(jsonb,integer,integer,jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.ui_audit_change_metrics_v1(jsonb,text[]) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.ui_get_audit_change_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_list_audit_changes_v1(jsonb,integer,integer,jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION api.ui_audit_change_metrics_v1(jsonb,text[]) TO authenticated;
GRANT EXECUTE ON FUNCTION api.ui_get_audit_change_v1(uuid) TO authenticated;

-- Keep stricter scope settings and localized names supplied by operators.
DO $registry$
DECLARE
  r record;
  v_value jsonb;
BEGIN
  FOR r IN
    SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'ui_read_registry'
       AND sv.value->'resources' @> '[{"key":"audit_table_changes"}]'::jsonb
     ORDER BY s.scope_type, s.scope_id
  LOOP
    SELECT jsonb_set(r.value, '{resources}', jsonb_agg(
      CASE WHEN item->>'key' = 'audit_table_changes' THEN
        '{"label":"Audit table changes","label_ar":"سجل تغييرات الجداول","read_scope_types":["tenant","platform"]}'::jsonb || item
      ELSE item END ORDER BY ord))
      INTO v_value FROM jsonb_array_elements(r.value->'resources') WITH ORDINALITY AS items(item, ord);
    IF v_value IS DISTINCT FROM r.value THEN
      PERFORM public.upsert_settings_value_v1('ui_read_registry', r.scope_type, r.scope_id, v_value,
        'migration:20261230102404_console_audit_changes_v1.sql', r.schema_version,
        'Localize the raw change log and limit Console reads to tenant and platform scopes');
    END IF;
  END LOOP;
END;
$registry$;
DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';

-- Record only the new policy dependency in the executor privilege receipt.
DO $receipt$
DECLARE
  v_seal text;
  v_digest text;
  v_before jsonb;
  v_after jsonb;
  v_added jsonb := jsonb_build_array(jsonb_build_object('object_kind', 'function',
    'object_id', 'public.audit_change_reader_org_v1()'::regprocedure::oid,
    'privilege', 'EXECUTE', 'column_name', NULL));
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
  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('console_audit_changes_v1', jsonb_build_object('predecessor_seal', v_seal,
    'plan_before', v_before, 'plan_after', v_after, 'added', v_added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');
  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for audit reads';
  END IF;
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

COMMIT;
