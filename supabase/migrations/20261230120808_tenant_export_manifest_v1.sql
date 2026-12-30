-- Tenant portability export manifest v1.
-- Expand-only replacement for the legacy 12-dataset switch. The registry is internal,
-- while the authenticated API exposes only the current caller's manifest and rows.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE TABLE public.tenant_export_registry_v1 (
  dataset_key text PRIMARY KEY,
  source_schema text NOT NULL DEFAULT 'public',
  source_table text NOT NULL,
  id_column text NOT NULL DEFAULT 'id',
  scope_mode text NOT NULL CHECK (scope_mode IN ('direct', 'relation', 'scope', 'json_context', 'storage_path')),
  tenant_column text,
  relation_table text,
  relation_fk_column text,
  relation_tenant_column text DEFAULT 'organization_id',
  json_path text,
  transform text NOT NULL DEFAULT 'plain' CHECK (transform IN ('plain', 'coordinates', 'storage')),
  redacted_columns text[] NOT NULL DEFAULT '{}'::text[],
  sort_order integer NOT NULL,
  manifest_version integer NOT NULL DEFAULT 1 CHECK (manifest_version > 0),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT tenant_export_registry_v1_scope_columns CHECK (
    (scope_mode = 'direct' AND tenant_column IS NOT NULL)
    OR (scope_mode = 'relation' AND relation_table IS NOT NULL AND relation_fk_column IS NOT NULL)
    OR (scope_mode = 'scope')
    OR (scope_mode = 'json_context' AND json_path IS NOT NULL)
    OR (scope_mode = 'storage_path')
  )
);
REVOKE ALL ON TABLE public.tenant_export_registry_v1 FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.tenant_export_registry_v1 TO postgres;
ALTER TABLE public.tenant_export_registry_v1 ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_export_registry_v1_internal ON public.tenant_export_registry_v1
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

-- Every tenant-owned table with a UUID primary key and materialized organization_id is
-- admitted automatically. Sensitive column names are redacted at registration time.
WITH candidates AS (
  SELECT c.table_name, id.data_type AS id_type,
         array_agg(c.column_name ORDER BY c.ordinal_position) FILTER (
           WHERE c.column_name ~* '(secret|token|password|credential|private_key|access_key|api_key|hmac|authorization)'
         ) AS sensitive_columns,
         max(c.ordinal_position) FILTER (WHERE c.column_name = 'organization_id') AS tenant_position
  FROM information_schema.columns c
  JOIN information_schema.columns id
    ON id.table_schema = c.table_schema AND id.table_name = c.table_name AND id.column_name = 'id'
  JOIN pg_class rel ON rel.relname = c.table_name
  JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace AND nsp.nspname = c.table_schema
  WHERE c.table_schema = 'public'
    AND c.column_name = 'organization_id'
    AND c.data_type = 'uuid'
    AND id.data_type = 'uuid'
    AND rel.relkind IN ('r', 'p')
    AND NOT rel.relispartition
    AND c.table_name NOT LIKE 'tenant_export_%'
  GROUP BY c.table_name, id.data_type
), numbered AS (
  SELECT table_name, sensitive_columns, row_number() OVER (ORDER BY table_name) AS ordinal
  FROM candidates WHERE id_type = 'uuid'
)
INSERT INTO public.tenant_export_registry_v1 (
  dataset_key, source_table, id_column, scope_mode, tenant_column,
  redacted_columns, sort_order
)
SELECT table_name, table_name, 'id', 'direct', 'organization_id',
       COALESCE(sensitive_columns, '{}'::text[]), 1000 + ordinal::integer
FROM numbered
ON CONFLICT (dataset_key) DO NOTHING;

-- The organization row and relationships without a materialized organization_id.
INSERT INTO public.tenant_export_registry_v1
  (dataset_key, source_table, id_column, scope_mode, tenant_column, relation_table, relation_fk_column, json_path, source_schema, sort_order)
VALUES
  ('organization', 'organizations', 'id', 'direct', 'id', NULL, NULL, NULL, 'public', 10),
  ('senders', 'senders', 'id', 'relation', NULL, 'clients', 'client_id', NULL, 'public', 40),
  ('shipment_boxes', 'shipment_boxes', 'id', 'relation', NULL, 'shipments', 'shipment_id', NULL, 'public', 75),
  ('shipment_actions', 'shipment_actions', 'id', 'relation', NULL, 'shipments', 'shipment_id', NULL, 'public', 76),
  ('labels', 'labels', 'id', 'relation', NULL, 'shipments', 'shipment_id', NULL, 'public', 77),
  ('workflow_template_steps', 'workflow_template_steps', 'id', 'relation', NULL, 'workflow_templates', 'workflow_template_id', NULL, 'public', 210),
  ('workflow_run_steps', 'workflow_run_steps', 'id', 'relation', NULL, 'workflow_runs', 'workflow_run_id', NULL, 'public', 220),
  ('webhook_inbox', 'webhook_inbox', 'id', 'relation', NULL, 'webhook_sources', 'webhook_source_id', NULL, 'public', 310),
  ('webhook_rules', 'webhook_rules', 'id', 'relation', NULL, 'webhook_sources', 'webhook_source_id', NULL, 'public', 320),
  ('recipient_preferences', 'recipient_preferences', 'id', 'relation', NULL, 'recipients', 'recipient_id', NULL, 'public', 330),
  ('comms_attempts', 'comms_attempts', 'id', 'relation', NULL, 'outbound_calls', 'outbound_call_id', NULL, 'public', 340),
  ('workflow_runs', 'workflow_runs', 'id', 'json_context', NULL, NULL, NULL, 'organization_id', 'public', 200),
  ('settings', 'settings', 'id', 'scope', NULL, NULL, NULL, NULL, 'public', 180),
  ('settings_versions', 'settings_versions', 'id', 'scope', NULL, NULL, NULL, NULL, 'public', 181),
  ('feature_flags', 'feature_flags', 'id', 'scope', NULL, NULL, NULL, NULL, 'public', 182),
  ('workflow_templates', 'workflow_templates', 'id', 'scope', NULL, NULL, NULL, NULL, 'public', 190),
  ('storage_objects', 'objects', 'id', 'storage_path', NULL, NULL, NULL, NULL, 'storage', 9000)
ON CONFLICT (dataset_key) DO UPDATE
SET source_table = EXCLUDED.source_table, id_column = EXCLUDED.id_column,
    scope_mode = EXCLUDED.scope_mode, tenant_column = EXCLUDED.tenant_column,
    sort_order = EXCLUDED.sort_order;

UPDATE public.tenant_export_registry_v1
SET transform = 'coordinates'
WHERE dataset_key IN ('addresses', 'scan_events') AND source_table IN ('addresses', 'scan_events');
UPDATE public.tenant_export_registry_v1
SET transform = 'storage', redacted_columns = ARRAY['owner']::text[]
WHERE dataset_key = 'storage_objects';

-- Config and audit rows may carry secrets in JSONB. Redact whole credential-bearing columns
-- by name, while retaining integration, webhook, workflow and audit metadata.
UPDATE public.tenant_export_registry_v1 r
SET redacted_columns = (
  SELECT COALESCE(array_agg(c.column_name ORDER BY c.ordinal_position), '{}'::text[])
  FROM information_schema.columns c
  WHERE c.table_schema = r.source_schema AND c.table_name = r.source_table
    AND c.column_name ~* '(secret|token|password|credential|private_key|access_key|api_key|hmac|authorization)'
)
WHERE r.source_schema = 'public';

CREATE INDEX tenant_export_registry_v1_order_idx
  ON public.tenant_export_registry_v1 (manifest_version, sort_order, dataset_key)
  WHERE enabled;

CREATE FUNCTION public.tenant_export_scope_sql_v1(p_entry public.tenant_export_registry_v1, p_alias text DEFAULT 't')
RETURNS text LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path TO pg_catalog, public, pg_temp
AS $function$
BEGIN
  CASE p_entry.scope_mode
    WHEN 'direct' THEN
      RETURN format('%I.%I = $1', p_alias, p_entry.tenant_column);
    WHEN 'relation' THEN
      IF p_entry.relation_table = 'workflow_templates' THEN
        RETURN format('EXISTS (SELECT 1 FROM %I.%I parent WHERE parent.id = %I.%I AND parent.scope_type = ''tenant'' AND parent.scope_id = $1)',
          p_entry.source_schema, p_entry.relation_table, p_alias, p_entry.relation_fk_column);
      ELSIF p_entry.relation_table = 'workflow_runs' THEN
        RETURN format('EXISTS (SELECT 1 FROM %I.%I parent WHERE parent.id = %I.%I AND parent.context #>> ''{organization_id}'' = $1::text)',
          p_entry.source_schema, p_entry.relation_table, p_alias, p_entry.relation_fk_column);
      END IF;
      RETURN format('EXISTS (SELECT 1 FROM %I.%I parent WHERE parent.id = %I.%I AND parent.%I = $1)',
        p_entry.source_schema, p_entry.relation_table, p_alias, p_entry.relation_fk_column,
        COALESCE(p_entry.relation_tenant_column, 'organization_id'));
    WHEN 'scope' THEN
      RETURN format('%I.scope_type = ''tenant'' AND %I.scope_id = $1', p_alias, p_alias);
    WHEN 'json_context' THEN
      RETURN format('%I.context #>> %L = $1::text', p_alias, ARRAY[p_entry.json_path]);
    WHEN 'storage_path' THEN
      RETURN format('(%I.name LIKE $1::text || ''/%%'' OR %I.name LIKE ''bundles/'' || $1::text || ''/%%'' OR %I.name LIKE ''driver-applications/'' || $1::text || ''/%%'')', p_alias, p_alias, p_alias);
  END CASE;
  RAISE EXCEPTION 'tenant_export_scope_mode_unknown' USING ERRCODE = '22023';
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_export_scope_sql_v1(public.tenant_export_registry_v1, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_export_scope_sql_v1(public.tenant_export_registry_v1, text) TO postgres;

CREATE OR REPLACE FUNCTION public.tenant_export_rows_v1(p_organization_id uuid, p_dataset text, p_after uuid, p_limit integer)
RETURNS TABLE (id uuid, row_data jsonb) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_entry public.tenant_export_registry_v1;
  v_after uuid := COALESCE(p_after, '00000000-0000-0000-0000-000000000000');
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 500), 1), 1000);
  v_expr text;
  v_sql text;
BEGIN
  IF p_organization_id IS NULL THEN
    RAISE EXCEPTION 'tenant_export_organization_required' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_entry FROM public.tenant_export_registry_v1
   WHERE dataset_key = p_dataset AND enabled AND manifest_version = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'export_dataset_unknown' USING ERRCODE = '22023';
  END IF;
  IF v_entry.transform = 'coordinates' THEN
    v_expr := format('(to_jsonb(t) - ''coordinates'' - $4::text[]) || jsonb_build_object(''latitude'', ST_Y(t.coordinates::geometry), ''longitude'', ST_X(t.coordinates::geometry))');
  ELSE
    v_expr := 'to_jsonb(t) - $4::text[]';
  END IF;
  v_sql := format('SELECT t.%1$I, %2$s FROM %3$I.%4$I t WHERE t.%1$I > $2 AND %5$s ORDER BY t.%1$I LIMIT $3',
    v_entry.id_column, v_expr, v_entry.source_schema, v_entry.source_table,
    public.tenant_export_scope_sql_v1(v_entry, 't'));
  RETURN QUERY EXECUTE v_sql USING p_organization_id, v_after, v_limit, v_entry.redacted_columns;
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_export_rows_v1(uuid, text, uuid, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_export_rows_v1(uuid, text, uuid, integer) TO postgres;

CREATE OR REPLACE FUNCTION public.tenant_export_manifest_v1(p_organization_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_entry public.tenant_export_registry_v1;
  v_datasets jsonb := '[]'::jsonb;
  v_count bigint;
  v_checksum text;
  v_manifest_checksum text;
  v_sql text;
BEGIN
  IF p_organization_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations WHERE id = p_organization_id) THEN
    RAISE EXCEPTION 'tenant_export_organization_required' USING ERRCODE = '22023';
  END IF;
  SELECT encode(digest(COALESCE(string_agg(concat_ws('|', dataset_key, source_schema, source_table, id_column, scope_mode,
    COALESCE(tenant_column, ''), COALESCE(relation_table, ''), COALESCE(relation_fk_column, ''), manifest_version), '||'
    ORDER BY manifest_version, sort_order, dataset_key), ''), 'sha256') INTO v_manifest_checksum
  FROM public.tenant_export_registry_v1 WHERE enabled AND manifest_version = 1;
  FOR v_entry IN SELECT * FROM public.tenant_export_registry_v1
    WHERE enabled AND manifest_version = 1 ORDER BY sort_order, dataset_key LOOP
    v_sql := format('SELECT count(*) FROM %I.%I t WHERE %s', v_entry.source_schema, v_entry.source_table,
      public.tenant_export_scope_sql_v1(v_entry, 't'));
    EXECUTE v_sql INTO v_count USING p_organization_id;
    v_datasets := v_datasets || jsonb_build_array(jsonb_build_object(
      'key', v_entry.dataset_key, 'rows', v_count, 'source_table', v_entry.source_schema || '.' || v_entry.source_table,
      'manifest_version', v_entry.manifest_version));
  END LOOP;
  RETURN jsonb_build_object('manifest_version', 1, 'manifest_checksum', v_manifest_checksum, 'datasets', v_datasets);
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_export_manifest_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_export_manifest_v1(uuid) TO postgres;

CREATE OR REPLACE FUNCTION public.tenant_export_page_v1(p_dataset text, p_after uuid DEFAULT NULL, p_limit integer DEFAULT 500)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org uuid := public.assert_own_tenant_v1('organizations.write');
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 500), 1), 1000);
  v_rows jsonb;
  v_count integer;
  v_last uuid;
  v_manifest jsonb;
  v_checksum text;
BEGIN
  v_manifest := public.tenant_export_manifest_v1(v_org);
  SELECT COALESCE(jsonb_agg(r.row_data ORDER BY r.id), '[]'::jsonb), count(*)::integer,
         (array_agg(r.id ORDER BY r.id DESC))[1]
    INTO v_rows, v_count, v_last
  FROM public.tenant_export_rows_v1(v_org, p_dataset, p_after, v_limit) r;
  v_checksum := encode(digest(v_rows::text, 'sha256'), 'hex');
  IF p_after IS NULL THEN
    PERFORM public.log_decision(v_org, 'tenant_export', 'organization', v_org, p_dataset, 'exported',
      'tenant_export_page_v1', public.current_correlation_id(), jsonb_build_object(
        'actor_user_id', auth.uid(), 'manifest_version', v_manifest->>'manifest_version',
        'manifest_checksum', v_manifest->>'manifest_checksum', 'page_checksum', v_checksum));
  END IF;
  RETURN jsonb_build_object(
    'rows', v_rows, 'next', CASE WHEN v_count = v_limit THEN v_last END,
    'cursor', CASE WHEN v_count = v_limit THEN v_last END,
    'manifest_version', v_manifest->>'manifest_version',
    'manifest_checksum', v_manifest->>'manifest_checksum', 'checksum', v_checksum);
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_tenant_account_v1()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_org uuid := public.current_user_org_id();
  v_can_manage boolean;
  v_manifest jsonb;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR NOT COALESCE(public.user_has_capability_v1('organizations.read'), FALSE) THEN
    RAISE EXCEPTION 'tenant_user_required: organizations.read' USING ERRCODE = '42501';
  END IF;
  v_can_manage := COALESCE(public.user_has_capability_v1('organizations.write'), FALSE)
    AND (public.support_session_for_user_v1(auth.uid())).id IS NULL;
  v_manifest := public.tenant_export_manifest_v1(v_org);
  RETURN (
    SELECT jsonb_build_object(
      'tenant', jsonb_build_object('id', o.id, 'name', o.name, 'lifecycle_status', COALESCE(l.status, 'active'),
        'created_at', o.created_at, 'closure_scheduled_for', l.closure_scheduled_for),
      'closure_notice_days', public.tenant_lifecycle_policy_v1('closure_notice_days'),
      'can_manage', v_can_manage,
      'datasets', v_manifest->'datasets',
      'export_manifest', v_manifest,
      'sessions', public.support_sessions_json_v1(v_org, v_can_manage),
      'last_export_at', (SELECT max(d.timestamp) FROM public.decision_log d
        WHERE d.organization_id = v_org AND d.decision_category = 'tenant_export'))
    FROM public.organizations o
    LEFT JOIN public.organization_lifecycle l ON l.organization_id = o.id
    WHERE o.id = v_org);
END;
$function$;

CREATE FUNCTION api.tenant_export_manifest_v1() RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO public, pg_temp
AS $$ SELECT public.tenant_export_manifest_v1(public.assert_own_tenant_v1('organizations.write')); $$;
CREATE OR REPLACE FUNCTION api.tenant_export_page_v1(p_dataset text, p_after uuid DEFAULT NULL, p_limit integer DEFAULT 500)
RETURNS jsonb LANGUAGE sql SET search_path TO public, pg_temp
AS $$ SELECT public.tenant_export_page_v1(p_dataset, p_after, p_limit); $$;
REVOKE ALL ON FUNCTION api.tenant_export_manifest_v1(), api.tenant_export_page_v1(text, uuid, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.tenant_export_manifest_v1(), api.tenant_export_page_v1(text, uuid, integer) TO authenticated;

COMMIT;
