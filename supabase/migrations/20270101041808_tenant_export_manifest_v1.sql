-- Tenant portability export manifest v1.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

-- Apply #3043 (sensitive exports) and #3027 (audited account wrapper) before this migration.
-- CREATE OR REPLACE must never create a new account core with default EXECUTE grants.
DO $check$
BEGIN
  IF to_regprocedure('public.audit_tenant_export_page_v1(uuid,text,boolean,integer,integer,jsonb)') IS NULL THEN
    RAISE EXCEPTION 'tenant_export_requires_domain_write_audit_v1';
  END IF;
  IF to_regprocedure('public.ui_tenant_account_core_v1()') IS NULL THEN
    RAISE EXCEPTION 'tenant_export_requires_audit_support_attribution_v1';
  END IF;
END; $check$;

-- Ledger evidence is tenant-visible. A global sequence would disclose other tenants' activity.
CREATE TABLE public.tenant_export_counters (
  organization_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  page_number bigint NOT NULL CHECK (page_number > 0)
);
ALTER TABLE public.tenant_export_counters ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_export_counters_internal ON public.tenant_export_counters
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

CREATE TABLE public.tenant_export_registry_v1 (
  dataset_key text PRIMARY KEY,
  source_schema text NOT NULL DEFAULT 'public',
  source_table text NOT NULL,
  id_column text NOT NULL DEFAULT 'id',
  key_columns text[] NOT NULL DEFAULT ARRAY['id'],
  scope_mode text NOT NULL CHECK (scope_mode IN ('direct', 'relation', 'scope', 'workflow', 'outbound', 'request_org', 'storage_path')),
  tenant_column text,
  relation_table text,
  relation_fk_column text,
  relation_tenant_column text DEFAULT 'organization_id',
  transform text NOT NULL DEFAULT 'plain' CHECK (transform IN ('plain', 'coordinates', 'storage')),
  redacted_columns text[] NOT NULL DEFAULT '{}'::text[],
  sort_order integer NOT NULL,
  manifest_version integer NOT NULL DEFAULT 1 CHECK (manifest_version > 0),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT tenant_export_registry_v1_scope_columns CHECK (
    (scope_mode = 'direct' AND tenant_column IS NOT NULL)
    OR (scope_mode = 'relation' AND relation_table IS NOT NULL AND relation_fk_column IS NOT NULL)
    OR scope_mode IN ('scope', 'workflow', 'outbound', 'request_org', 'storage_path')
  )
);
REVOKE ALL ON public.tenant_export_registry_v1, public.tenant_export_counters FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.tenant_export_registry_v1, public.tenant_export_counters TO postgres;
ALTER TABLE public.tenant_export_registry_v1 ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_export_registry_v1_internal ON public.tenant_export_registry_v1
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

-- Register roots only. Partitions are read through the parent table.
INSERT INTO public.tenant_export_registry_v1 (dataset_key, source_table, scope_mode, tenant_column, sort_order)
SELECT c.relname, c.relname, 'direct', 'organization_id', 1000 + row_number() OVER (ORDER BY c.relname)
FROM pg_class c
JOIN pg_attribute id ON id.attrelid = c.oid AND id.attname = 'id' AND id.atttypid = 'uuid'::regtype
JOIN pg_attribute org ON org.attrelid = c.oid AND org.attname = 'organization_id' AND org.atttypid = 'uuid'::regtype
WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition;

-- The organization row and relationships without a materialized organization_id.
INSERT INTO public.tenant_export_registry_v1
  (dataset_key, source_table, id_column, scope_mode, tenant_column, relation_table, relation_fk_column, source_schema, sort_order)
VALUES
  ('organization', 'organizations', 'id', 'direct', 'id', NULL, NULL, 'public', 10),
  ('senders', 'senders', 'id', 'relation', NULL, 'clients', 'client_id', 'public', 40),
  ('mapping_configs', 'mapping_configs', 'id', 'scope', NULL, NULL, NULL, 'public', 165),
  ('mapping_config_revisions', 'mapping_config_revisions', 'id', 'relation', NULL, 'mapping_configs', 'mapping_config_id', 'public', 166),
  ('marketplace_verification_records', 'marketplace_verification_records', 'id', 'relation', NULL, 'marketplace_participant_profiles', 'participant_profile_id', 'public', 361),
  ('marketplace_participant_capabilities', 'marketplace_participant_capabilities', 'id', 'relation', NULL, 'marketplace_participant_profiles', 'participant_profile_id', 'public', 362),
  ('marketplace_participant_memberships', 'marketplace_participant_memberships', 'id', 'relation', NULL, 'marketplace_participant_profiles', 'participant_profile_id', 'public', 363),
  ('marketplace_availability_windows', 'marketplace_availability_windows', 'id', 'relation', NULL, 'marketplace_participant_profiles', 'participant_profile_id', 'public', 364),
  ('provider_auth_configs', 'provider_auth_configs', 'id', 'relation', NULL, 'providers', 'provider_id', 'public', 170),
  ('operation_templates', 'operation_templates', 'id', 'relation', NULL, 'providers', 'provider_id', 'public', 175),
  ('rate_limits', 'rate_limits', 'id', 'relation', NULL, 'providers', 'provider_id', 'public', 176),
  ('provider_pricing', 'provider_pricing', 'id', 'relation', NULL, 'providers', 'provider_id', 'public', 177),
  ('provider_health_metrics', 'provider_health_metrics', 'id', 'relation', NULL, 'providers', 'provider_id', 'public', 178),
  ('circuit_breaker_state', 'circuit_breaker_state', 'id', 'relation', NULL, 'providers', 'provider_id', 'public', 179),
  ('marketplace_participant_requests', 'marketplace_participant_requests', 'id', 'request_org', NULL, NULL, NULL, 'public', 360),
  ('shipment_boxes', 'shipment_boxes', 'id', 'relation', NULL, 'shipments', 'shipment_id', 'public', 75),
  ('shipment_actions', 'shipment_actions', 'id', 'relation', NULL, 'shipments', 'shipment_id', 'public', 76),
  ('labels', 'labels', 'id', 'relation', NULL, 'shipments', 'shipment_id', 'public', 77),
  ('workflow_template_steps', 'workflow_template_steps', 'id', 'relation', NULL, 'workflow_templates', 'workflow_template_id', 'public', 210),
  ('workflow_run_steps', 'workflow_run_steps', 'id', 'workflow', NULL, 'workflow_runs', 'workflow_run_id', 'public', 220),
  ('webhook_inbox', 'webhook_inbox', 'id', 'relation', NULL, 'webhook_sources', 'webhook_source_id', 'public', 310),
  ('webhook_rules', 'webhook_rules', 'id', 'relation', NULL, 'webhook_sources', 'webhook_source_id', 'public', 320),
  ('recipient_preferences', 'recipient_preferences', 'id', 'relation', NULL, 'recipients', 'recipient_id', 'public', 330),
  ('comms_attempts', 'comms_attempts', 'id', 'outbound', NULL, 'outbound_calls', 'outbound_call_id', 'public', 340),
  ('outbound_calls', 'outbound_calls', 'id', 'outbound', NULL, NULL, NULL, 'public', 341),
  ('workflow_runs', 'workflow_runs', 'id', 'workflow', NULL, NULL, NULL, 'public', 200),
  ('settings', 'settings', 'id', 'scope', NULL, NULL, NULL, 'public', 180),
  ('settings_versions', 'settings_versions', 'id', 'scope', NULL, NULL, NULL, 'public', 181),
  ('feature_flags', 'feature_flags', 'id', 'scope', NULL, NULL, NULL, 'public', 182),
  ('workflow_templates', 'workflow_templates', 'id', 'scope', NULL, NULL, NULL, 'public', 190),
  ('storage_objects', 'objects', 'id', 'storage_path', NULL, NULL, NULL, 'storage', 9000)
ON CONFLICT (dataset_key) DO UPDATE
SET source_table = EXCLUDED.source_table, id_column = EXCLUDED.id_column,
    scope_mode = EXCLUDED.scope_mode, relation_table = EXCLUDED.relation_table,
    relation_fk_column = EXCLUDED.relation_fk_column, sort_order = EXCLUDED.sort_order;

UPDATE public.tenant_export_registry_v1 SET transform = 'coordinates'
WHERE dataset_key IN ('addresses', 'scan_events') AND source_table IN ('addresses', 'scan_events');
UPDATE public.tenant_export_registry_v1 SET transform = 'storage', redacted_columns = ARRAY['owner', 'owner_id']::text[]
WHERE dataset_key = 'storage_objects';

-- The UUID alone need not be unique on partitioned tables. Preserve index order for the remaining key.
UPDATE public.tenant_export_registry_v1 r SET key_columns = ARRAY[r.id_column] || ARRAY(
  SELECT a.attname::text FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(num, pos)
  JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.num
  WHERE i.indrelid = format('%I.%I', r.source_schema, r.source_table)::regclass AND i.indisprimary
    AND k.pos <= i.indnkeyatts AND a.attname <> r.id_column ORDER BY k.pos);

-- Omit credential columns entirely, then redact nested values in the page reader.
UPDATE public.tenant_export_registry_v1 r SET redacted_columns = (
  SELECT COALESCE(array_agg(c.column_name ORDER BY c.ordinal_position), '{}'::text[])
  FROM information_schema.columns c
  WHERE c.table_schema = r.source_schema AND c.table_name = r.source_table
    AND c.column_name ~* '(secret|token|password|credential|private_key|access_key|api_key|hmac|authorization|code_hash|signed_url|signed_link)'
) WHERE r.source_schema = 'public';

-- Arbitrary HTTP headers and signed query parameters have no reliable credential key name.
UPDATE public.tenant_export_registry_v1
SET redacted_columns = redacted_columns || ARRAY['headers', 'response_headers', 'url']
WHERE dataset_key = 'outbound_calls';

CREATE INDEX tenant_export_registry_v1_order_idx
  ON public.tenant_export_registry_v1 (manifest_version, sort_order, dataset_key) WHERE enabled;

CREATE FUNCTION public.tenant_export_redact_jsonb_v1(p_value jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path TO pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_result jsonb;
  v_key text;
  v_item jsonb;
BEGIN
  IF jsonb_typeof(p_value) = 'string' AND (p_value #>> '{}') ~* '([?&](token|sig(nature)?|x-(amz|goog)-signature|access_token|api_key)=|/object/sign/)' THEN
    RETURN to_jsonb('[REDACTED]'::text);
  ELSIF p_value IS NULL OR jsonb_typeof(p_value) IN ('null', 'boolean', 'number', 'string') THEN
    RETURN p_value;
  ELSIF jsonb_typeof(p_value) = 'array' THEN
    SELECT COALESCE(jsonb_agg(public.tenant_export_redact_jsonb_v1(value) ORDER BY ordinality), '[]'::jsonb)
      INTO v_result FROM jsonb_array_elements(p_value) WITH ORDINALITY;
    RETURN v_result;
  END IF;
  v_result := '{}'::jsonb;
  FOR v_key, v_item IN SELECT key, value FROM jsonb_each(p_value) LOOP
    v_result := v_result || jsonb_build_object(
      v_key,
      CASE WHEN regexp_replace(lower(v_key), '[^a-z0-9]', '', 'g') ~ '(secret|token|password|credential|privatekey|accesskey|apikey|hmac|authorization|cookie|otp|signingkey|sessionkey|vaultid|codehash|signedurl|signedlink)'
        THEN to_jsonb('[REDACTED]'::text) ELSE public.tenant_export_redact_jsonb_v1(v_item) END);
  END LOOP;
  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_export_redact_jsonb_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_export_redact_jsonb_v1(jsonb) TO postgres;

CREATE FUNCTION public.tenant_export_scope_sql_v1(p_entry public.tenant_export_registry_v1, p_alias text DEFAULT 't')
RETURNS text LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path TO pg_catalog, public, pg_temp
AS $function$
DECLARE
  -- Scope IDs alone do not identify their entity type.
  v_scope CONSTANT text := $sql$(
    %1$I.scope_type = 'tenant' AND %1$I.scope_id = $1
    OR %1$I.scope_type = 'client' AND %1$I.scope_id IN (SELECT id FROM public.clients WHERE organization_id = $1)
    OR %1$I.scope_type = 'sender' AND %1$I.scope_id IN (
      SELECT s.id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1)
    OR %1$I.scope_type = 'source' AND %1$I.scope_id IN (SELECT id FROM public.webhook_sources WHERE organization_id = $1)
    OR %1$I.scope_type = 'resource' AND %1$I.scope_id IN (SELECT id FROM public.providers WHERE organization_id = $1)
  )$sql$;
  -- Explicit ownership wins. Legacy mappings and their revisions require one unambiguous tenant.
  v_mapping CONSTANT text := $sql$(%1$I.organization_id = $1 OR (%1$I.organization_id IS NULL AND %1$I.id IN (
    SELECT m.id FROM (
      SELECT ot.mapping_config_id, p.organization_id FROM public.operation_templates ot JOIN public.providers p ON p.id = ot.provider_id
      UNION ALL SELECT ws.mapping_config_id, ws.organization_id FROM public.webhook_sources ws
      UNION ALL SELECT wr.mapping_config_id, ws.organization_id FROM public.webhook_rules wr
        JOIN public.webhook_sources ws ON ws.id = wr.webhook_source_id
    ) m(id, org) GROUP BY m.id HAVING bool_and(m.org IS NOT DISTINCT FROM $1)
  )))$sql$;
  v_run text;
  v_call text;
  v_parent text;
BEGIN
  IF p_entry.scope_mode IN ('workflow', 'outbound') THEN
    -- Unlike a first-match resolver, require every present owner to agree. A global
    -- template alone is never evidence. Old runs can name only a payload or client.
    v_run := format($sql$(
      COALESCE(lower(NULLIF(%1$I.context->>'organization_id', '')), $1::text) = $1::text
      AND COALESCE(lower(NULLIF(%1$I.context#>>'{payload,organization_id}', '')), $1::text) = $1::text
      AND COALESCE(lower(NULLIF(%1$I.context#>>'{label_print,organization_id}', '')), $1::text) = $1::text
      AND (NULLIF(%1$I.context->>'client_id', '') IS NULL OR lower(%1$I.context->>'client_id') IN
        (SELECT c.id::text FROM public.clients c WHERE c.organization_id = $1))
      AND EXISTS (SELECT 1 FROM public.workflow_templates wt WHERE wt.id = %1$I.workflow_template_id
        AND (%2$s OR (wt.scope_type = 'global' AND wt.scope_id IS NULL AND COALESCE(
          NULLIF(%1$I.context->>'organization_id', ''), NULLIF(%1$I.context#>>'{payload,organization_id}', ''),
          NULLIF(%1$I.context->>'client_id', '')) IS NOT NULL)))
    )$sql$, CASE WHEN p_entry.source_table = 'workflow_runs' THEN p_alias ELSE 'r' END, format(v_scope, 'wt'));
  END IF;
  CASE p_entry.scope_mode
    WHEN 'direct' THEN
      RETURN format('%I.%I = $1', p_alias, p_entry.tenant_column);
    WHEN 'workflow' THEN
      IF p_entry.source_table = 'workflow_runs' THEN RETURN v_run; END IF;
      RETURN format('EXISTS (SELECT 1 FROM public.workflow_runs r WHERE r.id = %I.workflow_run_id AND %s)', p_alias, v_run);
    WHEN 'outbound' THEN
      -- Calls have no organization column. Attempts inherit the same resolved call.
      v_call := format($sql$(
        COALESCE(lower(NULLIF(%1$I.context->>'organization_id', '')), $1::text) = $1::text
        AND COALESCE(lower(NULLIF(%1$I.context#>>'{payload,organization_id}', '')), $1::text) = $1::text
        AND (%1$I.context->>'alert_trigger_id' IS NULL OR %1$I.context->>'alert_trigger_id' IN
          (SELECT a.id::text FROM public.alert_triggers a WHERE a.organization_id = $1))
        AND (%1$I.shipment_id IS NULL OR (%1$I.shipment_id IN (SELECT s.id FROM public.shipments s WHERE s.organization_id = $1)
          AND NOT EXISTS (SELECT 1 FROM public.shipments x WHERE x.id = %1$I.shipment_id AND x.organization_id <> $1)))
        AND EXISTS (
          SELECT 1 FROM public.workflow_run_steps st JOIN public.workflow_runs r ON r.id = st.workflow_run_id
          WHERE st.id = %1$I.workflow_run_step_id AND (%2$s OR (
            -- A legacy bridge can lack ownership. Only a concrete call owner can fill the gap.
            (NULLIF(%1$I.context->>'organization_id', '') IS NOT NULL OR NULLIF(%1$I.context#>>'{payload,organization_id}', '') IS NOT NULL
              OR %1$I.context->>'alert_trigger_id' IS NOT NULL OR %1$I.shipment_id IS NOT NULL)
            AND COALESCE(NULLIF(r.context->>'organization_id', ''), NULLIF(r.context#>>'{payload,organization_id}', ''),
              NULLIF(r.context->>'client_id', ''), NULLIF(r.context#>>'{label_print,organization_id}', '')) IS NULL
            AND EXISTS (SELECT FROM public.workflow_templates g WHERE g.id = r.workflow_template_id
              AND g.scope_type = 'global' AND g.scope_id IS NULL))))
      )$sql$, CASE WHEN p_entry.source_table = 'outbound_calls' THEN p_alias ELSE 'o' END, v_run);
      IF p_entry.source_table = 'outbound_calls' THEN RETURN v_call; END IF;
      RETURN format('EXISTS (SELECT 1 FROM public.outbound_calls o WHERE o.id = %I.outbound_call_id AND %s)', p_alias, v_call);
    WHEN 'relation' THEN
      IF p_entry.source_table = 'provider_auth_configs' THEN
        RETURN format('COALESCE(%1$I.owner_organization_id,
          (SELECT p.organization_id FROM public.providers p WHERE p.id = %1$I.provider_id)) = $1', p_alias);
      END IF;
      v_parent := CASE
        WHEN p_entry.relation_table = 'mapping_configs' THEN format(v_mapping, 'parent')
        WHEN p_entry.relation_table = 'workflow_templates' THEN format(v_scope, 'parent')
        ELSE format('parent.%I = $1', p_entry.relation_tenant_column) END;
      RETURN format('%s EXISTS (SELECT 1 FROM %I.%I parent WHERE parent.id = %I.%I AND %s)',
        CASE WHEN p_entry.tenant_column IS NULL THEN '' ELSE format('(%1$I.%2$I IS NULL OR %1$I.%2$I = $1) AND',
          p_alias, p_entry.tenant_column) END,
        p_entry.source_schema, p_entry.relation_table, p_alias, p_entry.relation_fk_column, v_parent);
    WHEN 'scope' THEN
      IF p_entry.source_table = 'mapping_configs' THEN
        RETURN format(v_mapping, p_alias);
      END IF;
      RETURN format(v_scope, p_alias);
    WHEN 'request_org' THEN
      RETURN format('COALESCE(%I.approved_organization_id, %I.requested_organization_id) = $1', p_alias, p_alias);
    WHEN 'storage_path' THEN
      -- An artifact reference cannot claim another tenant's folder or driver application.
      RETURN format('CASE
        WHEN %1$I.name LIKE ''driver-applications/%%'' THEN %1$I.bucket_id = ''fieldops-evidence'' AND EXISTS (
          SELECT 1 FROM public.marketplace_participant_requests mpr
          WHERE mpr.id::text = split_part(%1$I.name, ''/'', 2)
            AND COALESCE(mpr.approved_organization_id, mpr.requested_organization_id) = $1)
        WHEN %1$I.name LIKE ''bundles/%%'' THEN %1$I.name LIKE ''bundles/'' || $1::text || ''/%%''
        WHEN pg_input_is_valid(split_part(%1$I.name, ''/'', 1), ''uuid'') THEN %1$I.name LIKE $1::text || ''/%%''
        ELSE (%1$I.bucket_id, %1$I.name) IN (
          SELECT a.storage_bucket, a.storage_key FROM public.artifacts a WHERE a.organization_id = $1
            AND NOT EXISTS (SELECT FROM public.artifacts b WHERE b.storage_bucket = a.storage_bucket
              AND b.storage_key = a.storage_key AND b.organization_id IS DISTINCT FROM $1))
        END', p_alias);
  END CASE;
  RAISE EXCEPTION 'tenant_export_scope_mode_unknown' USING ERRCODE = '22023';
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_export_scope_sql_v1(public.tenant_export_registry_v1, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_export_scope_sql_v1(public.tenant_export_registry_v1, text) TO postgres;

CREATE FUNCTION public.tenant_export_slice_v1(p_organization_id uuid, p_dataset text, p_after text, p_limit integer, p_legacy boolean)
RETURNS TABLE (id uuid, row_data jsonb, row_cursor text) LANGUAGE plpgsql STABLE
SET search_path TO public, extensions, pg_temp SET timezone TO 'UTC'
AS $function$
DECLARE
  v_entry public.tenant_export_registry_v1;
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 500), 1), 1000);
  v_expr text;
  v_sql text;
  v_key jsonb;
  v_cols text;
  v_after_cols text;
  v_cursor text;
  v_order text;
  v_rank text;
BEGIN
  IF p_organization_id IS NULL THEN RAISE EXCEPTION 'tenant_export_organization_required' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_entry FROM public.tenant_export_registry_v1
   WHERE dataset_key = p_dataset AND enabled AND manifest_version = 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'export_dataset_unknown' USING ERRCODE = '22023'; END IF;
  IF v_entry.transform = 'coordinates' THEN
    v_expr := '(public.tenant_export_redact_jsonb_v1(to_jsonb(t) - ''coordinates'' - $4::text[])) || jsonb_build_object(''latitude'', ST_Y(t.coordinates::geometry), ''longitude'', ST_X(t.coordinates::geometry))';
  ELSE
    v_expr := 'public.tenant_export_redact_jsonb_v1(to_jsonb(t) - $4::text[])';
  END IF;
  SELECT string_agg(format('t.%I', k), ', ' ORDER BY n), string_agg(format('c.%I', k), ', ' ORDER BY n),
    'jsonb_build_object(' || string_agg(format('%L, t.%I', k, k), ', ' ORDER BY n) || ')::text'
    INTO v_cols, v_after_cols, v_cursor FROM unnest(v_entry.key_columns) WITH ORDINALITY a(k,n);
  IF v_entry.key_columns && v_entry.redacted_columns THEN
    RAISE EXCEPTION 'export_key_not_safe' USING ERRCODE = '22023';
  END IF;
  IF p_legacy OR cardinality(v_entry.key_columns) = 1 THEN
    v_cursor := 't.id::text';
    IF p_after IS NOT NULL THEN v_key := jsonb_build_object('id', p_after::uuid); END IF;
  ELSIF p_after IS NOT NULL THEN
    v_key := p_after::jsonb;
    IF jsonb_typeof(v_key) <> 'object' OR v_key - v_entry.key_columns <> '{}'::jsonb
       OR NOT (jsonb_strip_nulls(v_key) ?& v_entry.key_columns) THEN
      RAISE EXCEPTION 'export_cursor_invalid' USING ERRCODE = '22023';
    END IF;
  END IF;
  v_order := CASE WHEN p_legacy THEN 't.id' ELSE v_cols END;
  IF p_legacy THEN v_after_cols := 'c.id'; END IF;
  -- New self-audits sort before the boundary, even within one statement. Recover the
  -- rank from the tenant's row so neither cursor format needs to carry a sequence.
  v_rank := CASE p_dataset
    WHEN 'audit_events' THEN $sql$CASE WHEN t.action = 'security.sensitive_exported' AND t.resource_type = 'tenant_dataset'
      AND t.resource_id = 'audit_events' THEN t.metadata END$sql$
    WHEN 'decision_log' THEN $sql$CASE WHEN t.decision_category = 'tenant_export' AND t.decision_point = 'decision_log'
      THEN t.decision_inputs END$sql$ END;
  IF v_rank IS NOT NULL THEN
    v_rank := format($sql$CASE WHEN jsonb_typeof(%1$s->'export_sequence') = 'number'
      THEN -(%1$s->>'export_sequence')::numeric ELSE 0 END$sql$, v_rank);
    IF p_legacy AND cardinality(v_entry.key_columns) > 1 THEN
      v_rank := format('min(%s) OVER (PARTITION BY t.id)', v_rank);
    END IF;
    v_after_cols := format('COALESCE((SELECT min(t.export_rank) FROM scoped t WHERE ROW(%s) = ROW(%s)), 0), %s',
      v_order, v_after_cols, v_after_cols);
    v_order := 't.export_rank, ' || v_order;
    v_cols := 't.export_rank, ' || v_cols;
    v_entry.redacted_columns := array_append(v_entry.redacted_columns, 'export_rank');
  END IF;
  -- Compare native primary-key types. UUID-only clients must finish the whole boundary group.
  v_sql := format($sql$
    WITH scoped AS NOT MATERIALIZED (SELECT t.*%9$s FROM %3$I.%4$I t WHERE %6$s)
    SELECT t.id, %1$s, %2$s FROM (SELECT * FROM (
      SELECT t.* FROM scoped t CROSS JOIN jsonb_populate_record(NULL::%3$I.%4$I, COALESCE($2, '{}'::jsonb)) c
      WHERE $2 IS NULL OR ROW(%7$s) > ROW(%5$s)
      ORDER BY %7$s FETCH FIRST $3 ROWS WITH TIES
    ) page LIMIT 1001) t ORDER BY %8$s$sql$,
    v_expr, v_cursor, v_entry.source_schema, v_entry.source_table,
    v_after_cols, public.tenant_export_scope_sql_v1(v_entry, 't'), v_order, v_cols, ', ' || v_rank || ' AS export_rank');
  RETURN QUERY EXECUTE v_sql USING p_organization_id, v_key, v_limit, v_entry.redacted_columns;
  GET DIAGNOSTICS v_limit = ROW_COUNT;
  IF v_limit > 1000 THEN RAISE EXCEPTION 'export_full_cursor_required' USING ERRCODE = '22023'; END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_export_slice_v1(uuid, text, text, integer, boolean) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.tenant_export_rows_v1(p_organization_id uuid, p_dataset text, p_after uuid, p_limit integer)
RETURNS TABLE (id uuid, row_data jsonb) LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
  SELECT r.id, r.row_data FROM public.tenant_export_slice_v1(p_organization_id, p_dataset, p_after::text, p_limit, true) r;
$function$;
REVOKE ALL ON FUNCTION public.tenant_export_rows_v1(uuid, text, uuid, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_export_rows_v1(uuid, text, uuid, integer) TO postgres;

-- Pages bind the same registry definition without recounting unrelated datasets.
CREATE FUNCTION public.tenant_export_checksum_v1()
RETURNS text LANGUAGE sql STABLE SET search_path TO pg_catalog, public, extensions, pg_temp
AS $function$
  SELECT encode(digest(jsonb_agg(
    (to_jsonb(r) - 'created_at') || jsonb_build_object('predicate', public.tenant_export_scope_sql_v1(r, 't'))
    ORDER BY r.sort_order, r.dataset_key)::text, 'sha256'), 'hex')
  FROM public.tenant_export_registry_v1 r WHERE r.enabled AND r.manifest_version = 1;
$function$;
REVOKE ALL ON FUNCTION public.tenant_export_checksum_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.tenant_export_manifest_v1(p_organization_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_entry public.tenant_export_registry_v1;
  v_datasets jsonb := '[]'::jsonb;
  v_count bigint;
  v_manifest_checksum text := public.tenant_export_checksum_v1();
  v_sql text;
BEGIN
  IF p_organization_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations WHERE id = p_organization_id) THEN
    RAISE EXCEPTION 'tenant_export_organization_required' USING ERRCODE = '22023';
  END IF;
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

CREATE FUNCTION public.tenant_export_result_v1(v_org uuid, p_dataset text, p_after text, p_limit integer, p_legacy boolean)
RETURNS jsonb LANGUAGE plpgsql SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 500), 1), 1000);
  v_rows jsonb;
  v_count integer;
  v_last text;
  v_manifest_checksum text := public.tenant_export_checksum_v1();
  v_checksum text;
  v_sequence bigint;
BEGIN
  SELECT COALESCE(jsonb_agg(r.row_data ORDER BY r.ordinality), '[]'::jsonb), count(*)::integer,
         (array_agg(r.row_cursor ORDER BY r.ordinality DESC))[1]
    INTO v_rows, v_count, v_last
  FROM public.tenant_export_slice_v1(v_org, p_dataset, p_after, v_limit, p_legacy) WITH ORDINALITY r;
  v_checksum := encode(digest(v_rows::text, 'sha256'), 'hex');
  IF p_dataset IN ('audit_events', 'decision_log') AND (p_after IS NULL OR v_count > 0) THEN
    INSERT INTO public.tenant_export_counters AS c (organization_id, page_number) VALUES (v_org, 1)
    ON CONFLICT (organization_id) DO UPDATE SET page_number = c.page_number + 1
    RETURNING page_number INTO v_sequence;
  END IF;
  PERFORM public.audit_tenant_export_page_v1(v_org, p_dataset, p_after IS NULL, v_limit, v_count,
    jsonb_build_object('manifest_version', 1, 'manifest_checksum', v_manifest_checksum, 'page_checksum', v_checksum,
      'export_sequence', v_sequence));
  IF v_count < v_limit THEN v_last := NULL; END IF;
  RETURN jsonb_build_object('rows', v_rows, 'next', v_last, 'cursor', v_last,
    'manifest_version', 1, 'manifest_checksum', v_manifest_checksum, 'checksum', v_checksum);
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_export_result_v1(uuid, text, text, integer, boolean) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.tenant_export_page_v1(p_dataset text, p_after uuid DEFAULT NULL, p_limit integer DEFAULT 500)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path TO public, pg_temp AS $$
  SELECT public.tenant_export_result_v1(public.assert_own_tenant_v1('organizations.write'), p_dataset, p_after::text, p_limit, true);
$$;
REVOKE ALL ON FUNCTION public.tenant_export_page_v1(text, uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_export_page_v1(text, uuid, integer) TO authenticated;

CREATE FUNCTION api.tenant_export_page_v2(p_dataset text, p_after text DEFAULT NULL, p_limit integer DEFAULT 500)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path TO public, pg_temp AS $$
  SELECT public.tenant_export_result_v1(public.assert_own_tenant_v1('organizations.write'), p_dataset, p_after, p_limit, false);
$$;
REVOKE ALL ON FUNCTION api.tenant_export_page_v2(text, text, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.tenant_export_page_v2(text, text, integer) TO authenticated;

-- #3027 owns the VOLATILE public and API wrappers and the single read audit.
CREATE OR REPLACE FUNCTION public.ui_tenant_account_core_v1()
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
REVOKE ALL ON FUNCTION api.tenant_export_manifest_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.tenant_export_manifest_v1() TO authenticated;

COMMIT;
