BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '10s';

-- Keep the registry, policy, trigger and partition walk intact. Apply read
-- limits once, after all paths to a relation have been combined.
-- The dependency plan below is the current planner body, copied unchanged.
DO $planner$
BEGIN
  IF (SELECT encode(sha256(convert_to(replace(prosrc, E'\r\n', E'\n'), 'UTF8')), 'hex')
        FROM pg_proc WHERE oid = 'public.ui_rpc_executor_privilege_plan_v1()'::regprocedure)
     IS DISTINCT FROM '2d4f4d8da4478c2b0b3ae9b48925d00c145775f53a0df7b8298f081f4bb4efbf' THEN
    RAISE EXCEPTION 'Unrecognized executor privilege planner definition';
  END IF;
END;
$planner$;

CREATE FUNCTION public.ui_rpc_executor_dependency_plan_v1()
RETURNS TABLE(object_kind TEXT, object_id OID, privilege TEXT, column_name TEXT)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $plan$
  WITH RECURSIVE resources AS (
    SELECT resource, to_regclass(resource->>'relation') AS relation,
      to_regclass(COALESCE(NULLIF(btrim(resource->>'read_relation'), ''), resource->>'relation')) AS read_relation
      FROM jsonb_array_elements(COALESCE(public.resolve_settings_merged(
        'ui_read_registry', public.get_root_scope_type_key_v1(), NULL)->'resources','[]'::jsonb)) resource
  ), mutations AS (
    SELECT r.relation::oid AS oid, 'UPDATE'::text AS operation, col->>'key' AS column_name FROM resources r
      CROSS JOIN LATERAL jsonb_array_elements(COALESCE(r.resource->'columns','[]'::jsonb)) col
      JOIN pg_class c ON c.oid=r.relation AND c.relkind IN ('r','p')
      JOIN pg_attribute a ON a.attrelid=r.relation AND a.attname=col->>'key' AND a.attnum>0 AND NOT a.attisdropped
     WHERE lower(col->>'edit_mode') IN ('inline','modal','form') AND col->>'key'<>COALESCE(r.resource->>'id_column','id')
    UNION
    SELECT r.relation::oid, 'DELETE', NULL FROM resources r
      JOIN pg_class c ON c.oid=r.relation AND c.relkind IN ('r','p')
     WHERE r.resource->'allow_delete'='true'::jsonb OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(public.resolve_settings_merged(
       'ui_command_registry',public.get_root_scope_type_key_v1(),NULL)->'commands','[]'::jsonb)) command
       WHERE command->>'schema_category'='resource:' || (r.resource->>'key')
         AND command#>>'{execution,params,handler}'='resource_delete')
  ), invoker_rewrites AS (
    SELECT w.oid,w.ev_class FROM pg_rewrite w JOIN pg_class c ON c.oid=w.ev_class
     WHERE c.relkind='v' AND EXISTS(SELECT 1 FROM pg_options_to_table(c.reloptions) opt
       WHERE lower(opt.option_name)='security_invoker' AND opt.option_value::boolean)
  ), relation_edges(parent, child) AS (
    SELECT w.ev_class, d.refobjid FROM invoker_rewrites w JOIN pg_depend d
      ON d.classid='pg_rewrite'::regclass AND d.objid=w.oid AND d.refclassid='pg_class'::regclass
    UNION
    SELECT p.polrelid, d.refobjid FROM pg_policy p JOIN pg_depend d
      ON d.classid='pg_policy'::regclass AND d.objid=p.oid AND d.refclassid='pg_class'::regclass
     WHERE (0=ANY(p.polroles)
       OR 'authenticated'::regrole::oid=ANY(p.polroles) OR 'ui_rpc_executor'::regrole::oid=ANY(p.polroles))
  ), entrypoints(oid) AS (
    SELECT unnest(ARRAY[
      'public.ui_get_resource_v1(text,uuid)'::regprocedure::oid,
      'public.ui_list_resource_v1(text,jsonb,integer,integer,jsonb)'::regprocedure::oid,
      'public.ui_update_resource_v1(text,text,jsonb)'::regprocedure::oid,
      'public.ui_delete_resource_v1(text,text)'::regprocedure::oid,
      'public.ui_filter_distinct_values_v1(text,text,text,integer)'::regprocedure::oid,
      'public.ui_resource_metrics_v1(text,jsonb,text[])'::regprocedure::oid])
  ), function_edges(parent, child, needs_schema_usage) AS (
    -- PL/pgSQL does not record call dependencies; named calls complement catalog dependencies.
    SELECT p.oid, child.oid, TRUE FROM pg_proc p
      JOIN pg_namespace n ON n.oid=p.pronamespace AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_toast'
      CROSS JOIN LATERAL regexp_matches(p.prosrc, '([a-zA-Z_][a-zA-Z_0-9]*)\.([a-zA-Z_][a-zA-Z_0-9]*)\s*\(', 'g') call
      JOIN pg_namespace child_n ON child_n.oid=CASE WHEN call[1]='pg_temp' THEN pg_my_temp_schema() ELSE to_regnamespace(call[1]) END
      JOIN pg_proc child ON child.pronamespace=child_n.oid AND child.proname=call[2] AND child.prokind='f'
     WHERE NOT p.prosecdef OR p.oid IN (SELECT oid FROM entrypoints)
    UNION
    SELECT p.oid, d.refobjid, FALSE FROM pg_proc p JOIN pg_depend d
      ON d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.refclassid='pg_proc'::regclass
     WHERE NOT p.prosecdef OR p.oid IN (SELECT oid FROM entrypoints)
  ), function_relation_edges(parent, child) AS (
    SELECT p.oid, d.refobjid FROM pg_proc p JOIN pg_depend d
      ON d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.refclassid='pg_class'::regclass
     WHERE NOT p.prosecdef OR p.oid IN (SELECT oid FROM entrypoints)
    UNION
    -- String-defined invoker SQL helpers also need their data reads, without widening definer boundaries.
    SELECT p.oid, c.oid FROM pg_proc p
      JOIN pg_namespace n ON n.oid=p.pronamespace AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_toast'
      CROSS JOIN LATERAL regexp_matches(p.prosrc,
        '(?:FROM|JOIN)\s+([a-zA-Z_][a-zA-Z_0-9]*)\.([a-zA-Z_][a-zA-Z_0-9]*)\M', 'gi') reference
      JOIN pg_namespace child_n ON child_n.oid=CASE WHEN reference[1]='pg_temp' THEN pg_my_temp_schema() ELSE to_regnamespace(reference[1]) END
      JOIN pg_class c ON c.relnamespace=child_n.oid AND c.relname=reference[2] AND c.relkind IN ('r','p','v')
     WHERE NOT p.prosecdef OR p.oid IN (SELECT oid FROM entrypoints)
  ), function_write_sources AS (
    SELECT p.oid,p.prosrc,COALESCE((SELECT substr(setting,13) FROM unnest(p.proconfig) setting
      WHERE setting LIKE 'search_path=%'),current_setting('search_path')) AS search_path
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_toast'
     WHERE NOT p.prosecdef AND p.prokind='f'
  ), function_configured_paths AS (
    SELECT p.oid,n.oid AS namespace,path.position FROM function_write_sources p
      CROSS JOIN LATERAL regexp_matches(p.search_path,'((?:[^",]|"(?:[^"]|"")*")+)', 'g') WITH ORDINALITY path(part,position)
      JOIN pg_namespace n ON n.oid=CASE WHEN btrim(path.part[1]) IN ('pg_temp','"pg_temp"') THEN pg_my_temp_schema()
        ELSE to_regnamespace(CASE WHEN btrim(path.part[1]) IN ('$user','"$user"')
          THEN 'ui_rpc_executor' ELSE btrim(path.part[1]) END) END
  ), function_effective_paths AS (
    SELECT * FROM function_configured_paths
    UNION ALL
    SELECT p.oid,pg_my_temp_schema(),-2 FROM function_write_sources p
     WHERE pg_my_temp_schema()<>0 AND NOT EXISTS(SELECT 1 FROM function_configured_paths path
       WHERE path.oid=p.oid AND path.namespace=pg_my_temp_schema())
    UNION ALL
    SELECT p.oid,'pg_catalog'::regnamespace,-1 FROM function_write_sources p
     WHERE NOT EXISTS(SELECT 1 FROM function_configured_paths path
       WHERE path.oid=p.oid AND path.namespace='pg_catalog'::regnamespace)
  ), function_write_references AS (
    SELECT p.oid,reference[1] AS operation,parse_ident(reference[2]) AS name
      FROM function_write_sources p CROSS JOIN LATERAL regexp_matches(p.prosrc,
        '\m(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:ONLY\s+)?((?:"(?:[^"]|"")*"|[a-zA-Z_][a-zA-Z_0-9]*)(?:\s*\.\s*(?:"(?:[^"]|"")*"|[a-zA-Z_][a-zA-Z_0-9]*))?)(?=\s|\(|;|$)', 'gi') reference
    UNION
    -- ON CONFLICT DO UPDATE needs UPDATE privileges and its UPDATE triggers too.
    SELECT p.oid,'UPDATE',parse_ident(reference[1])
      FROM function_write_sources p CROSS JOIN LATERAL regexp_matches(p.prosrc,
        '\mINSERT\s+INTO\s+((?:"(?:[^"]|"")*"|[a-zA-Z_][a-zA-Z_0-9]*)(?:\s*\.\s*(?:"(?:[^"]|"")*"|[a-zA-Z_][a-zA-Z_0-9]*))?)(?=\s|\()[^;]*\mON\s+CONFLICT\M[^;]*\mDO\s+UPDATE\M', 'gi') reference
  ), function_write_edges(parent, child, operation) AS (
    SELECT p.oid,c.oid,CASE WHEN upper(p.operation) LIKE 'INSERT%' THEN 'INSERT'
      WHEN upper(p.operation) LIKE 'DELETE%' THEN 'DELETE' ELSE 'UPDATE' END
      FROM function_write_references p JOIN LATERAL (
        SELECT c.oid,c.relkind FROM (
          SELECT CASE WHEN p.name[1]='pg_temp' THEN pg_my_temp_schema() ELSE to_regnamespace(quote_ident(p.name[1])) END AS namespace,
            0 AS position WHERE cardinality(p.name)=2
          UNION ALL
          SELECT path.namespace,path.position FROM function_effective_paths path WHERE path.oid=p.oid AND cardinality(p.name)=1
        ) path JOIN pg_class c ON c.relnamespace=path.namespace AND c.relname=p.name[cardinality(p.name)]
         ORDER BY path.position LIMIT 1
      ) c ON c.relkind IN ('r','p')
  ), object_edges(parent_kind,parent,child_kind,child) AS (
    SELECT 'relation'::text,parent,'relation'::text,child FROM relation_edges
    UNION SELECT 'function',parent,'function',child FROM function_edges
    UNION SELECT 'function',parent,'relation',child FROM function_relation_edges
    UNION SELECT 'function',parent,operation,child FROM function_write_edges

    UNION
    SELECT operation,t.tgrelid,'function',t.tgfoid FROM pg_trigger t
      CROSS JOIN (VALUES ('INSERT',4),('UPDATE',16),('DELETE',8)) op(operation,mask)
     WHERE NOT t.tgisinternal AND t.tgenabled IN ('O','A') AND (t.tgtype::int & op.mask)<>0
    UNION
    SELECT operation,i.inhparent,operation,i.inhrelid FROM pg_inherits i
      CROSS JOIN (VALUES ('INSERT'),('UPDATE'),('DELETE')) op(operation)
    UNION
    -- Keep historical SELECT grants on partitions reached by routed writes.
    SELECT operation,c.oid,'relation',c.oid FROM pg_class c
      CROSS JOIN (VALUES ('INSERT'),('UPDATE'),('DELETE')) op(operation)
     WHERE NOT c.relispartition OR EXISTS (
       SELECT 1 FROM aclexplode(c.relacl) acl
       WHERE acl.grantee='ui_rpc_executor'::regrole AND acl.privilege_type='SELECT')
    UNION
    -- Direct writes still require the named relation, even without an existing grant.
    SELECT 'function',parent,'relation',child FROM function_write_edges
    UNION
    SELECT 'relation',p.polrelid,'function',d.refobjid FROM pg_policy p
      JOIN pg_depend d ON d.classid='pg_policy'::regclass AND d.objid=p.oid AND d.refclassid='pg_proc'::regclass
     WHERE (0=ANY(p.polroles)
       OR 'authenticated'::regrole::oid=ANY(p.polroles) OR 'ui_rpc_executor'::regrole::oid=ANY(p.polroles))
    UNION
    -- Function EXECUTE is checked as the querying user for every view.
    SELECT 'relation',w.ev_class,'function',d.refobjid FROM pg_rewrite w
      JOIN pg_depend d ON d.classid='pg_rewrite'::regclass AND d.objid=w.oid AND d.refclassid='pg_proc'::regclass
    UNION
    -- Below definer views, traverse for caller function privileges without granting relations.
    SELECT 'relation',c.oid,'view_dependency',c.oid FROM pg_class c
     WHERE c.relkind='v' AND NOT EXISTS(SELECT 1 FROM pg_options_to_table(c.reloptions) opt
       WHERE lower(opt.option_name)='security_invoker' AND opt.option_value::boolean)
    UNION
    SELECT 'view_dependency',w.ev_class,
      CASE WHEN d.refclassid='pg_proc'::regclass THEN 'function' ELSE 'view_dependency' END,d.refobjid
      FROM pg_rewrite w JOIN pg_depend d ON d.classid='pg_rewrite'::regclass AND d.objid=w.oid
        AND d.refclassid IN ('pg_proc'::regclass,'pg_class'::regclass)
    UNION
    SELECT 'view_dependency',p.polrelid,'function',d.refobjid FROM pg_policy p
      JOIN pg_depend d ON d.classid='pg_policy'::regclass AND d.objid=p.oid AND d.refclassid='pg_proc'::regclass
  ), objects(kind,oid) AS (
    SELECT 'relation'::text,relation::oid FROM resources WHERE relation IS NOT NULL
    UNION SELECT 'relation',read_relation::oid FROM resources WHERE read_relation IS NOT NULL
    UNION SELECT operation,oid FROM mutations
    UNION SELECT 'function',oid FROM entrypoints
    UNION SELECT 'function',unnest(ARRAY['public.is_platform_user()'::regprocedure::oid,
      'public.ui_rpc_request_is_service_v1()'::regprocedure::oid,
      'public.ui_rpc_current_user_id_v1()'::regprocedure::oid,
      -- Trusted raw-settings dependencies retain the credential resolver ACL contract.
      'public.resolve_settings(text,text,uuid)'::regprocedure::oid,
      'public.resolve_settings_row(text,text,uuid)'::regprocedure::oid])
    UNION
    SELECT e.child_kind,e.child FROM objects o JOIN object_edges e
      ON e.parent_kind=o.kind AND e.parent=o.oid
  ), relations(oid) AS (
    SELECT o.oid FROM objects o JOIN pg_class c ON c.oid=o.oid AND c.relkind IN ('r','p','v') WHERE o.kind='relation'
  ), functions(oid) AS (
    SELECT oid FROM objects WHERE kind='function'
  ), privileges AS (
    SELECT 'relation'::text AS object_kind, r.oid AS object_id, 'SELECT'::text AS privilege, NULL::text AS column_name
      FROM relations r JOIN pg_class c ON c.oid=r.oid WHERE NOT EXISTS (
        SELECT 1 FROM aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) acl
         WHERE acl.grantee=0 AND acl.privilege_type='SELECT')
    UNION
    SELECT 'relation',oid,operation,column_name FROM mutations
    UNION
    SELECT 'relation',e.child,e.operation,NULL FROM objects o JOIN function_write_edges e ON e.parent=o.oid
     WHERE o.kind='function'
    UNION
    SELECT 'function', f.oid, 'EXECUTE', NULL FROM functions f JOIN pg_proc p ON p.oid=f.oid
     WHERE f.oid NOT IN (SELECT oid FROM entrypoints) AND NOT EXISTS (
       SELECT 1 FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) acl
        WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE')
  )
  SELECT * FROM privileges
  UNION
  SELECT 'schema', n.oid, 'USAGE', NULL FROM relations r JOIN pg_class c ON c.oid=r.oid
    JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT EXISTS (
      SELECT 1 FROM aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) acl
       WHERE acl.grantee=0 AND acl.privilege_type='USAGE')
  UNION
  -- Stored policy/view OIDs need EXECUTE, not schema name resolution. Named invoker calls need both.
  SELECT 'schema', n.oid, 'USAGE', NULL FROM objects o
    JOIN function_edges edge ON edge.parent=o.oid AND edge.needs_schema_usage
    JOIN pg_proc p ON p.oid=edge.child JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE o.kind='function' AND NOT EXISTS (
      SELECT 1 FROM aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) acl
       WHERE acl.grantee=0 AND acl.privilege_type='USAGE');
$plan$;
REVOKE ALL ON FUNCTION public.ui_rpc_executor_dependency_plan_v1()
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;

CREATE OR REPLACE FUNCTION public.ui_rpc_executor_privilege_plan_v1()
RETURNS TABLE(object_kind text, object_id oid, privilege text, column_name text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $plan$
  WITH column_reads(relation_id, columns) AS (
    VALUES ('public.feedback_events'::regclass::oid,
      ARRAY['organization_id','client_id','sender_id','shipment_id','rating','submitted_at']::text[])
  )
  SELECT p.object_kind, p.object_id, p.privilege, projection.column_name
  FROM public.ui_rpc_executor_dependency_plan_v1() p
  LEFT JOIN column_reads r ON p.object_kind = 'relation' AND p.object_id = r.relation_id
    AND p.privilege = 'SELECT' AND p.column_name IS NULL
  CROSS JOIN LATERAL unnest(CASE WHEN r.relation_id IS NULL THEN ARRAY[p.column_name]
    ELSE r.columns END) AS projection(column_name);
$plan$;
REVOKE ALL ON FUNCTION public.ui_rpc_executor_privilege_plan_v1()
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
COMMENT ON FUNCTION public.ui_rpc_executor_privilege_plan_v1() IS
  'Private executor ACL plan. A column-scoped SELECT replaces the relation grant with one row per permitted column.';

-- Public tracking already added the executor to feedback_events_select.
-- Leave that SELECT predicate and the existing service policy unchanged.
REVOKE SELECT ON TABLE public.feedback_events FROM ui_rpc_executor;
GRANT SELECT (organization_id, client_id, sender_id, shipment_id, rating, submitted_at)
  ON TABLE public.feedback_events TO ui_rpc_executor;

-- Views bind functions by OID. Their callers need EXECUTE, but must not be
-- able to name either helper and bypass the invoker's feedback_events RLS.
CREATE SCHEMA feedback_private;
REVOKE ALL ON SCHEMA feedback_private FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;

-- Only an authorized operator can resolve the event and driver keys needed
-- for get-by-id, filtering and pagination. No comment or channel crosses the
-- executor boundary, even through the shipment resource.
CREATE FUNCTION feedback_private.shipment_feedback_rows_v1()
RETURNS TABLE(id uuid, organization_id uuid, client_id uuid, sender_id uuid,
  shipment_id uuid, driver_user_id uuid, rating integer, submitted_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $rows$
DECLARE
  scope_type text := public.current_user_scope_type();
  scope_id uuid := public.current_user_scope_id();
BEGIN
  IF current_setting('role') NOT IN ('authenticated', 'service_role')
     OR scope_type IS NULL OR scope_type NOT IN ('tenant', 'platform') THEN
    RAISE EXCEPTION 'Shipment feedback requires an operator session' USING ERRCODE='42501';
  END IF;
  PERFORM public.assert_capability_v1('shipments.read', scope_type, scope_id);
  RETURN QUERY
    SELECT f.id, f.organization_id, f.client_id, f.sender_id, f.shipment_id, f.driver_user_id,
      f.rating, f.submitted_at
    FROM public.feedback_events f
    WHERE (scope_type='platform' AND public.is_platform_user())
       OR (scope_type='tenant' AND f.organization_id=scope_id
           AND f.organization_id=public.current_user_org_id());
END;
$rows$;
REVOKE ALL ON FUNCTION feedback_private.shipment_feedback_rows_v1()
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION feedback_private.shipment_feedback_rows_v1() TO ui_rpc_executor;

-- Re-check visibility under the invoker's actual policy. EXISTS preserves
-- separate unrated events even when their shipment and timestamps coincide.
CREATE VIEW public.shipment_feedback_read_v1 WITH (security_invoker=true) AS
SELECT k.id, k.organization_id, k.client_id, k.sender_id, k.shipment_id, k.driver_user_id,
  k.rating, k.submitted_at
FROM feedback_private.shipment_feedback_rows_v1() k
WHERE EXISTS (
  SELECT FROM public.feedback_events f
  WHERE f.organization_id=k.organization_id AND f.submitted_at=k.submitted_at
    AND f.client_id IS NOT DISTINCT FROM k.client_id
    AND f.sender_id IS NOT DISTINCT FROM k.sender_id
    AND f.shipment_id IS NOT DISTINCT FROM k.shipment_id
    AND f.rating IS NOT DISTINCT FROM k.rating
);
REVOKE ALL ON public.shipment_feedback_read_v1 FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT SELECT ON public.shipment_feedback_read_v1 TO ui_rpc_executor;

DO $registry$
DECLARE
  setting record;
  resources jsonb;
BEGIN
  SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version INTO STRICT setting
  FROM public.settings s JOIN public.settings_versions sv ON sv.id=s.settings_version_id
    AND sv.category=s.category AND sv.scope_hash=s.scope_hash AND sv.value=s.cached_value
  WHERE s.category='ui_read_registry' AND s.scope_type=public.get_root_scope_type_key_v1()
    AND s.scope_id IS NULL AND sv.approved_at IS NOT NULL AND sv.effective_until IS NULL
  FOR UPDATE OF s, sv;
  SELECT jsonb_agg(CASE WHEN r->>'key'='feedback_events'
      THEN r || '{"read_relation":"public.shipment_feedback_read_v1"}'::jsonb
      ELSE r END ORDER BY ord) INTO STRICT resources
  FROM jsonb_array_elements(setting.value->'resources') WITH ORDINALITY entries(r,ord)
  HAVING count(*) FILTER (WHERE r->>'key'='feedback_events')=1
    AND count(*) FILTER (WHERE r->>'key'='feedback_events' AND r->>'relation'='public.feedback_events'
      AND r->>'capability_read'='shipments.read' AND NOT r ? 'read_relation')=1;
  PERFORM public.upsert_settings_value_v1('ui_read_registry',setting.scope_type,setting.scope_id,
    jsonb_set(setting.value,'{resources}',resources),
    'migration:20261225092900_fleet_feedback_column_reads_v1.sql',setting.schema_version,
    'Keep the authorized shipment feedback projection separate from Fleet rating reads');
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
END;
$registry$;

-- Compile the shipment request against the original registry projection.
-- This boundary reads configuration only. It cannot run caller SQL or return
-- feedback. The executor has no access to this path or to the resulting page.
CREATE FUNCTION feedback_private.shipment_list_plan_v1(p_filters jsonb, p_sort jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $plan$
DECLARE
  scope_type text := public.current_user_scope_type();
  scope_id uuid := public.current_user_scope_id();
  resource jsonb;
  ledger constant regclass := 'public.feedback_events'::regclass;
  keys text[];
  predicate text;
  filter_sql text;
  sort_key text;
  direction text;
  max_size integer;
  claim_path text[];
  actor_id uuid;
BEGIN
  IF current_setting('role') NOT IN ('authenticated','service_role')
     OR scope_type IS NULL OR scope_type NOT IN ('tenant','platform')
     OR (scope_type='tenant' AND scope_id IS DISTINCT FROM public.current_user_org_id()) THEN
    RAISE EXCEPTION 'Shipment feedback requires an operator session' USING ERRCODE='42501';
  END IF;
  SELECT entry INTO STRICT resource
  FROM jsonb_array_elements(public.ui_rpc_registry_v1(scope_type,scope_id)->'resources') entry
  WHERE entry->>'key'='feedback_events';
  PERFORM public.ui_assert_resource_read_scope_v1(resource,scope_type,scope_id);
  IF resource->>'relation' IS DISTINCT FROM 'public.feedback_events'
     OR resource->>'read_relation' IS DISTINCT FROM 'public.shipment_feedback_read_v1'
     OR resource->>'capability_read' IS DISTINCT FROM 'shipments.read'
     OR resource#>>'{scope_columns,tenant}' IS DISTINCT FROM 'organization_id'
     OR NOT EXISTS (SELECT FROM pg_class WHERE oid=ledger AND relrowsecurity) THEN
    RAISE EXCEPTION 'Shipment feedback requires an authorized ledger read' USING ERRCODE='42501';
  END IF;
  PERFORM public.assert_capability_v1(resource->>'capability_read',scope_type,scope_id);
  keys := public.ui_read_projection_columns_v1(resource,ledger);
  IF keys IS DISTINCT FROM ARRAY['id','organization_id','client_id','shipment_id','channel',
      'rating','comment','submitted_at','created_at','driver_user_id']
     OR (resource ? 'total_strategy' AND resource->'total_strategy' IS DISTINCT FROM '"exact"'::jsonb) THEN
    RAISE EXCEPTION 'Unsupported shipment feedback list configuration';
  END IF;
  predicate := public.ui_resource_scope_predicate_v1(resource,ledger,scope_type,scope_id,NULL);
  IF jsonb_typeof(resource->'base_filter')='object' THEN
    predicate := predicate || ' AND ' || public.ui_filter_tree_sql_v1(
      resource->'base_filter',resource->'filters');
  END IF;
  -- The shared compiler emits an executor-only claim reader for this
  -- sentinel. Bind the same claim before compilation, only for declared
  -- filters. Flat projected values (including comment) stay literal.
  IF jsonb_typeof(p_filters)='object' AND strpos(p_filters::text,'"$current_user"')>0 THEN
    actor_id := public.ui_rpc_current_user_id_v1();
    IF actor_id IS NULL THEN
      RAISE EXCEPTION 'Shipment feedback requires an active user' USING ERRCODE='42501';
    END IF;
    FOR claim_path IN
      WITH RECURSIVE nodes(node,path) AS (
        SELECT p_filters,ARRAY[]::text[]
        UNION ALL
        SELECT rule,path || ARRAY['rules',(ord-1)::text]
        FROM nodes CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(node->'rules')='array' THEN node->'rules' ELSE '[]'::jsonb END
        ) WITH ORDINALITY children(rule,ord)
      )
      SELECT path || ARRAY['value'] FROM nodes
      WHERE p_filters ? 'rules' AND node->>'value'='$current_user'
      UNION ALL
      SELECT ARRAY[def->>'key'] FROM jsonb_array_elements(resource->'filters') def
      WHERE NOT p_filters ? 'rules' AND p_filters->>(def->>'key')='$current_user'
    LOOP
      p_filters := jsonb_set(p_filters,claim_path,to_jsonb(actor_id));
    END LOOP;
  END IF;
  filter_sql := public.ui_read_caller_filter_sql_v1(p_filters,resource->'filters',keys);
  IF filter_sql IS NOT NULL THEN
    predicate := predicate || ' AND ' || filter_sql;
  END IF;
  IF NULLIF(p_sort->>'group_key','') IS NOT NULL THEN
    RAISE EXCEPTION 'ui_list_resource_v1 unconfigured group column %',p_sort->>'group_key';
  END IF;
  sort_key := COALESCE(resource#>>'{default_sort,column}',resource->>'id_column');
  direction := lower(resource#>>'{default_sort,direction}');
  IF p_sort->>'key'=ANY(keys) THEN
    sort_key := p_sort->>'key';
    IF lower(p_sort->>'direction') IN ('asc','desc') THEN
      direction := lower(p_sort->>'direction');
    END IF;
  END IF;
  IF NOT COALESCE(sort_key=ANY(keys),false) OR NULLIF(predicate,'') IS NULL THEN
    RAISE EXCEPTION 'Unsupported shipment feedback list configuration';
  END IF;
  max_size := (public.resolve_settings_merged('ui_pagination',scope_type,scope_id)->>'max_page_size')::integer;
  RETURN jsonb_build_object('keys',keys,'predicate',predicate,'sort_key',sort_key,
    'ascending',direction='asc','max_size',least(greatest(COALESCE(max_size,200),1),1000));
END;
$plan$;
REVOKE ALL ON FUNCTION feedback_private.shipment_list_plan_v1(jsonb,jsonb)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION feedback_private.shipment_list_plan_v1(jsonb,jsonb) TO authenticated, service_role;

CREATE FUNCTION feedback_private.shipment_list_page_v1(request jsonb, p_limit integer, p_offset integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
SET row_security TO on
AS $page$
DECLARE
  result jsonb;
  projection text;
  page_size integer;
  page_offset integer := greatest(p_offset,0);
BEGIN
  SELECT string_agg(format('%I',key),', ' ORDER BY ord) INTO projection
  FROM jsonb_array_elements_text(request->'keys') WITH ORDINALITY fields(key,ord);
  page_size := least(greatest(p_limit,1),(request->>'max_size')::integer);
  -- Both scans use the caller's ledger policy and one snapshot. Count even
  -- when OFFSET consumes the last match, without materializing every comment.
  EXECUTE format($sql$
    WITH matches AS NOT MATERIALIZED (
      SELECT %s FROM public.feedback_events WHERE %s
    )
    SELECT jsonb_build_object('total',(SELECT count(*) FROM matches),
      'items',COALESCE((SELECT jsonb_agg(t) FROM (
        SELECT * FROM matches ORDER BY %I %s LIMIT $1 OFFSET $2
      ) t),'[]'::jsonb))
    $sql$,projection,request->>'predicate',request->>'sort_key',
    CASE WHEN (request->>'ascending')::boolean THEN 'ASC' ELSE 'DESC' END)
  INTO result USING page_size,page_offset;
  RETURN result || jsonb_build_object('resource','feedback_events','keys',request->'keys',
    'limit',page_size,'offset',page_offset,'total_strategy','exact','total_is_estimate',false);
END;
$page$;
REVOKE ALL ON FUNCTION feedback_private.shipment_list_page_v1(jsonb,integer,integer)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION feedback_private.shipment_list_page_v1(jsonb,integer,integer) TO authenticated, service_role;

-- Bind both private functions at definition time. The page receives only
-- the authorized planner's result, never a plan from an RPC parameter.
CREATE OR REPLACE FUNCTION api.ui_list_resource_v1(
  p_resource text, p_filters jsonb DEFAULT '{}'::jsonb, p_limit integer DEFAULT 50,
  p_offset integer DEFAULT 0, p_sort jsonb DEFAULT NULL::jsonb
)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
RETURN CASE WHEN p_resource='feedback_events' THEN
  feedback_private.shipment_list_page_v1(
    feedback_private.shipment_list_plan_v1(p_filters,p_sort),p_limit,p_offset)
ELSE public.ui_list_resource_v1(p_resource,p_filters,p_limit,p_offset,p_sort)
END;
REVOKE ALL ON FUNCTION api.ui_list_resource_v1(text,jsonb,integer,integer,jsonb) FROM PUBLIC, anon, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION api.ui_list_resource_v1(text,jsonb,integer,integer,jsonb) TO authenticated, service_role;
COMMENT ON FUNCTION api.ui_list_resource_v1(text,jsonb,integer,integer,jsonb) IS
  'List shipment feedback under caller row security and delegate all other resources to the scoped UI executor.';

CREATE OR REPLACE FUNCTION api.ui_get_resource_v1(p_resource text, p_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $get$
DECLARE
  resource_row CURSOR FOR SELECT public.ui_get_resource_v1($1, $2);
  item jsonb;
BEGIN
  OPEN resource_row;
  FETCH resource_row INTO item;
  CLOSE resource_row;
  IF p_resource='feedback_events' AND item IS NOT NULL THEN
    SELECT item || jsonb_build_object('channel',f.channel,'comment',f.comment,'created_at',f.created_at)
      INTO item FROM public.feedback_events f
    WHERE f.id=(item->>'id')::uuid AND f.organization_id=(item->>'organization_id')::uuid;
  END IF;
  RETURN item;
END;
$get$;
REVOKE ALL ON FUNCTION api.ui_get_resource_v1(text,uuid) FROM PUBLIC, anon, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION api.ui_get_resource_v1(text,uuid) TO authenticated, service_role;

-- Use the driver recorded at submission, even after route reassignment or
-- shipment archival. The partial unique index makes this a one-to-one join.
-- Only the attribution is projected here. The rating itself always comes
-- from the invoker's RLS-filtered column read below.
CREATE FUNCTION feedback_private.rated_shipment_drivers_v1()
RETURNS TABLE(organization_id uuid, shipment_id uuid, user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $attribution$
  SELECT f.organization_id, f.shipment_id, f.driver_user_id
  FROM public.feedback_events f
  WHERE f.rating IS NOT NULL AND f.shipment_id IS NOT NULL AND f.driver_user_id IS NOT NULL
    AND (current_setting('role') IN ('postgres','service_role')
      OR (current_setting('role')='none' AND session_user='postgres')
      OR public.ui_rpc_request_is_service_v1() OR public.is_platform_user()
      OR (public.current_user_scope_type()='tenant' AND f.organization_id=public.current_user_org_id())
      OR (public.current_user_scope_type()='client' AND f.client_id=public.current_user_client_id())
      OR (public.current_user_scope_type()='sender' AND f.sender_id=public.current_user_sender_id()));
$attribution$;
REVOKE ALL ON FUNCTION feedback_private.rated_shipment_drivers_v1()
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION feedback_private.rated_shipment_drivers_v1()
  TO authenticated, service_role, ui_rpc_executor;

CREATE OR REPLACE VIEW public.v_driver_directory WITH (security_invoker = true) AS
 WITH delivery_evidence AS (
         SELECT DISTINCT ON (shipment.organization_id, shipment.client_id, shipment.id) shipment.organization_id,
            shipment.client_id,
            shipment.id AS shipment_id,
            assignment.driver_user_id AS user_id,
            shipment.delivered_at,
            stop.planned_window_end_at
           FROM shipments shipment
             JOIN route_stops stop ON stop.organization_id = shipment.organization_id AND stop.client_id = shipment.client_id AND stop.shipment_id = shipment.id AND stop.stop_kind = 'delivery'::text AND stop.created_at <= shipment.delivered_at
             JOIN route_run_assignments assignment ON assignment.organization_id = stop.organization_id AND assignment.route_run_id = stop.route_run_id AND assignment.driver_user_id IS NOT NULL AND assignment.assigned_at <= shipment.delivered_at AND (assignment.assignment_status = ANY (ARRAY['accepted'::text, 'completed'::text])) AND assignment.accepted_at <= shipment.delivered_at
          WHERE shipment.delivered_at >= date_trunc('week'::text, statement_timestamp(), 'UTC'::text) AND shipment.delivered_at <= statement_timestamp()
          ORDER BY shipment.organization_id, shipment.client_id, shipment.id, stop.created_at DESC, assignment.assigned_at DESC, stop.id
        ), completion_kpis AS (
         SELECT delivery_evidence.organization_id,
            delivery_evidence.user_id,
            count(*) FILTER (WHERE delivery_evidence.delivered_at >= date_trunc('day'::text, statement_timestamp(), 'UTC'::text))::integer AS deliveries_today,
            count(*)::integer AS deliveries_week,
            avg((delivery_evidence.delivered_at <= delivery_evidence.planned_window_end_at)::integer) AS on_time_pct
           FROM delivery_evidence
          GROUP BY delivery_evidence.organization_id, delivery_evidence.user_id
        ), feedback_kpis AS (
         SELECT f.organization_id, attribution.user_id, round(avg(f.rating), 1) AS customer_rating
           FROM public.feedback_events f
           JOIN feedback_private.rated_shipment_drivers_v1() attribution
             ON attribution.organization_id = f.organization_id AND attribution.shipment_id = f.shipment_id
          WHERE f.rating IS NOT NULL AND f.shipment_id IS NOT NULL
          GROUP BY f.organization_id, attribution.user_id
        )
 SELECT driver.id,
    driver.organization_id,
    driver.user_id,
    driver.driver_code,
    driver.status,
    driver.hired_at,
    driver.terminated_at,
    driver.phone,
    driver.emergency_contact_name,
    driver.emergency_contact_phone,
    driver.license_number,
    driver.license_class,
    driver.license_expires_at,
    driver.created_at,
    driver.updated_at,
    driver.user_full_name,
    driver.user_email,
    driver.current_vehicle_id,
    driver.current_branch_id,
    driver.active_assignment_started_at,
    driver.vehicle_plate,
    driver.vehicle_label,
    driver.branch_label,
    driver.document_count,
    driver.expired_document_count,
    driver.expiring_document_count,
    driver.earliest_document_expiry,
    driver.compliance_event_count,
    driver.compliance_event_count_24h,
    driver.critical_compliance_count,
    driver.last_compliance_event_at,
    driver.hos_segment_count,
    driver.hos_segment_count_24h,
    driver.last_active_at,
    driver.hos_active_segment_id,
    driver.hos_active_duty_status,
    driver.hos_active_segment_started_at,
    driver.is_active,
    driver.is_suspended,
    driver.is_inactive,
    driver.has_expired_documents,
    driver.has_expiring_documents,
    driver.tenure_seconds,
    completion.deliveries_today,
    completion.deliveries_week,
    completion.on_time_pct,
    feedback.customer_rating
   FROM ( WITH active_assignment AS (
                 SELECT DISTINCT ON (va.assigned_to_user_id) va.assigned_to_user_id,
                    va.vehicle_id,
                    va.branch_id,
                    va.started_at
                   FROM vehicle_assignments va
                  WHERE va.status = 'active'::text AND va.ended_at IS NULL AND va.assigned_to_user_id IS NOT NULL
                  ORDER BY va.assigned_to_user_id, va.started_at DESC
                ), document_agg AS (
                 SELECT dd.user_id,
                    count(*) AS document_count,
                    count(*) FILTER (WHERE dd.expires_at IS NOT NULL AND dd.expires_at <= CURRENT_DATE) AS expired_document_count,
                    count(*) FILTER (WHERE dd.expires_at IS NOT NULL AND dd.expires_at > CURRENT_DATE AND dd.expires_at <= (CURRENT_DATE + '30 days'::interval)::date) AS expiring_document_count,
                    min(dd.expires_at) FILTER (WHERE dd.expires_at IS NOT NULL) AS earliest_document_expiry
                   FROM driver_documents dd
                  GROUP BY dd.user_id
                ), latest_license AS (
                 SELECT DISTINCT ON (dd.organization_id, dd.user_id) dd.organization_id,
                    dd.user_id,
                    dd.metadata ->> 'license_number'::text AS license_number,
                    dd.metadata ->> 'class'::text AS license_class,
                    dd.expires_at
                   FROM driver_documents dd
                  WHERE dd.doc_type = ANY (ARRAY['driver_license'::text, 'license'::text])
                  ORDER BY dd.organization_id, dd.user_id, dd.created_at DESC, dd.id
                ), compliance_agg AS (
                 SELECT dce.user_id,
                    count(*) AS compliance_event_count,
                    count(*) FILTER (WHERE dce.created_at >= (now() - '24:00:00'::interval)) AS compliance_event_count_24h,
                    count(*) FILTER (WHERE (dce.payload ->> 'severity'::text) = 'critical'::text) AS critical_compliance_count,
                    max(dce.created_at) AS last_compliance_event_at
                   FROM driver_compliance_events dce
                  GROUP BY dce.user_id
                ), hos_agg AS (
                 SELECT dhos.driver_id,
                    count(*) AS hos_segment_count,
                    count(*) FILTER (WHERE dhos.segment_start >= (now() - '24:00:00'::interval)) AS hos_segment_count_24h,
                    max(dhos.segment_start) AS last_active_at
                   FROM driver_hours_of_service dhos
                  GROUP BY dhos.driver_id
                ), hos_open AS (
                 SELECT DISTINCT ON (dhos.driver_id) dhos.driver_id,
                    dhos.id AS open_segment_id,
                    dhos.duty_status AS open_duty_status,
                    dhos.segment_start AS open_segment_start
                   FROM driver_hours_of_service dhos
                  WHERE dhos.segment_end IS NULL
                  ORDER BY dhos.driver_id, dhos.segment_start DESC
                )
         SELECT dp.id,
            dp.organization_id,
            dp.user_id,
            dp.driver_code,
            dp.status,
            dp.hired_at,
            dp.terminated_at,
            NULLIF(btrim(dp.metadata ->> 'phone'::text), ''::text) AS phone,
            NULLIF(btrim(dp.metadata ->> 'emergency_contact_name'::text), ''::text) AS emergency_contact_name,
            NULLIF(btrim(dp.metadata ->> 'emergency_contact_phone'::text), ''::text) AS emergency_contact_phone,
            COALESCE(NULLIF(btrim(ll.license_number), ''::text), NULLIF(btrim(dp.metadata ->> 'license_number'::text), ''::text)) AS license_number,
            COALESCE(NULLIF(btrim(ll.license_class), ''::text), NULLIF(btrim(dp.metadata ->> 'license_class'::text), ''::text)) AS license_class,
            COALESCE(ll.expires_at::text, NULLIF(btrim(dp.metadata ->> 'license_expires_at'::text), ''::text)) AS license_expires_at,
            dp.created_at,
            dp.updated_at,
            u.full_name AS user_full_name,
            u.email AS user_email,
            aa.vehicle_id AS current_vehicle_id,
            aa.branch_id AS current_branch_id,
            aa.started_at AS active_assignment_started_at,
            vh.plate_number AS vehicle_plate,
            vh.plate_number AS vehicle_label,
                CASE
                    WHEN br.code IS NOT NULL AND br.name IS NOT NULL THEN (br.code || ' · '::text) || br.name
                    WHEN br.name IS NOT NULL THEN br.name
                    WHEN br.code IS NOT NULL THEN br.code
                    ELSE NULL::text
                END AS branch_label,
            COALESCE(da.document_count, 0::bigint)::integer AS document_count,
            COALESCE(da.expired_document_count, 0::bigint)::integer AS expired_document_count,
            COALESCE(da.expiring_document_count, 0::bigint)::integer AS expiring_document_count,
            da.earliest_document_expiry,
            COALESCE(ca.compliance_event_count, 0::bigint)::integer AS compliance_event_count,
            COALESCE(ca.compliance_event_count_24h, 0::bigint)::integer AS compliance_event_count_24h,
            COALESCE(ca.critical_compliance_count, 0::bigint)::integer AS critical_compliance_count,
            ca.last_compliance_event_at,
            COALESCE(ha.hos_segment_count, 0::bigint)::integer AS hos_segment_count,
            COALESCE(ha.hos_segment_count_24h, 0::bigint)::integer AS hos_segment_count_24h,
            ha.last_active_at,
            ho.open_segment_id AS hos_active_segment_id,
            ho.open_duty_status AS hos_active_duty_status,
            ho.open_segment_start AS hos_active_segment_started_at,
            dp.status = 'active'::text AS is_active,
            dp.status = 'suspended'::text AS is_suspended,
            dp.status = 'inactive'::text AS is_inactive,
            COALESCE(da.expired_document_count, 0::bigint) > 0 AS has_expired_documents,
            COALESCE(da.expiring_document_count, 0::bigint) > 0 AS has_expiring_documents,
                CASE
                    WHEN dp.hired_at IS NULL THEN NULL::bigint
                    ELSE EXTRACT(epoch FROM now() - dp.hired_at)::bigint
                END AS tenure_seconds
           FROM driver_profiles dp
             LEFT JOIN users u ON u.id = dp.user_id
             LEFT JOIN active_assignment aa ON aa.assigned_to_user_id = dp.user_id
             LEFT JOIN vehicles vh ON vh.id = aa.vehicle_id
             LEFT JOIN branches br ON br.id = aa.branch_id
             LEFT JOIN document_agg da ON da.user_id = dp.user_id
             LEFT JOIN latest_license ll ON ll.organization_id = dp.organization_id AND ll.user_id = dp.user_id
             LEFT JOIN compliance_agg ca ON ca.user_id = dp.user_id
             LEFT JOIN hos_agg ha ON ha.driver_id = dp.id
             LEFT JOIN hos_open ho ON ho.driver_id = dp.id) driver
     LEFT JOIN completion_kpis completion USING (organization_id, user_id)
     LEFT JOIN feedback_kpis feedback USING (organization_id, user_id);

COMMENT ON COLUMN public.v_driver_directory.customer_rating IS
  'Mean submitted rating for shipments attributed to this driver in the same organization, rounded to one decimal. Null without evidence.';

-- Verify the effective privileges before recording them.
DO $privileges$
BEGIN
  IF EXISTS (SELECT FROM unnest(ARRAY['anon','authenticated','service_role','ui_rpc_executor']) AS r(role_name)
             WHERE has_schema_privilege(r.role_name,'feedback_private','USAGE,CREATE'))
     OR EXISTS (
       SELECT FROM pg_proc p
       WHERE p.oid IN ('api.ui_list_resource_v1(text,jsonb,integer,integer,jsonb)'::regprocedure,
         'feedback_private.shipment_list_plan_v1(jsonb,jsonb)'::regprocedure,
         'feedback_private.shipment_list_page_v1(jsonb,integer,integer)'::regprocedure)
         AND (NOT has_function_privilege('authenticated',p.oid,'EXECUTE')
           OR NOT has_function_privilege('service_role',p.oid,'EXECUTE')
           OR has_function_privilege('anon',p.oid,'EXECUTE')
           OR has_function_privilege('ui_rpc_executor',p.oid,'EXECUTE')
           OR EXISTS (SELECT FROM aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a
             WHERE a.grantee<>p.proowner AND (a.is_grantable OR
               a.grantee NOT IN ('authenticated'::regrole,'service_role'::regrole))))
     )
     OR has_table_privilege('ui_rpc_executor','public.feedback_events',
       'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
     OR has_any_column_privilege('ui_rpc_executor','public.feedback_events',
       'INSERT,UPDATE,REFERENCES,SELECT WITH GRANT OPTION')
     OR EXISTS (
       SELECT FROM pg_attribute a
       WHERE a.attrelid='public.feedback_events'::regclass AND a.attnum>0 AND NOT a.attisdropped
         AND has_column_privilege('ui_rpc_executor',a.attrelid,a.attnum,'SELECT') IS DISTINCT FROM
           (a.attname=ANY(ARRAY['organization_id','client_id','sender_id','shipment_id','rating','submitted_at']))
     ) THEN
    RAISE EXCEPTION 'Unexpected effective feedback privileges' USING ERRCODE='42501';
  END IF;
END;
$privileges$;

-- Replace exactly the former ledger SELECT in both snapshots. Keep the
-- predecessor intact for audit and reject unrelated dependency changes.
DO $receipt$
DECLARE
  prior_seal text;
  digest text;
  prior_before jsonb;
  prior_after jsonb;
  removed jsonb := jsonb_build_object('object_kind','relation',
    'object_id','public.feedback_events'::regclass::oid,'privilege','SELECT','column_name',NULL);
  added jsonb;
  current_plan jsonb;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid='public.marketplace_review_readback_state_v1'::regclass)
      IS DISTINCT FROM current_user::regrole::oid THEN
    RAISE EXCEPTION 'Feedback receipt requires the existing receipt owner' USING ERRCODE='42501';
  END IF;
  prior_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass,'pg_class');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key,value ORDER BY key)::text,'UTF8')),'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  IF digest IS NULL OR prior_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || digest THEN
    RAISE EXCEPTION 'Marketplace predecessor receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT prior_before FROM public.marketplace_review_readback_state_v1 WHERE key='plan_before';
  SELECT value INTO STRICT prior_after FROM public.marketplace_review_readback_state_v1 WHERE key='plan_after';
  IF NOT (prior_before @> jsonb_build_array(removed) AND prior_after @> jsonb_build_array(removed)) THEN
    RAISE EXCEPTION 'Missing predecessor feedback SELECT';
  END IF;

  SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind,object_id,privilege,column_name)
    INTO added
  FROM (
    SELECT 'relation'::text AS object_kind, 'public.feedback_events'::regclass::oid AS object_id,
      'SELECT'::text AS privilege, column_name
    FROM unnest(ARRAY['organization_id','client_id','sender_id','shipment_id','rating','submitted_at']) column_name
    UNION ALL SELECT 'relation','public.shipment_feedback_read_v1'::regclass::oid,'SELECT',NULL
    UNION ALL SELECT 'function','feedback_private.shipment_feedback_rows_v1()'::regprocedure::oid,'EXECUTE',NULL
    UNION ALL SELECT 'function','feedback_private.rated_shipment_drivers_v1()'::regprocedure::oid,'EXECUTE',NULL
  ) p;
  INSERT INTO public.marketplace_review_readback_state_v1(key,value)
  VALUES ('fleet_feedback_column_reads_v1',jsonb_build_object('predecessor_seal',prior_seal,
    'plan_before',prior_before,'plan_after',prior_after,'removed',removed,'added',added));
  UPDATE public.marketplace_review_readback_state_v1 SET value=(
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind',(entry->>'object_id')::oid,
      entry->>'privilege',entry->>'column_name')
    FROM jsonb_array_elements(value || added) entry WHERE entry<>removed
  ) WHERE key IN ('plan_before','plan_after');
  SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind,object_id,privilege,column_name)
    INTO current_plan FROM public.ui_rpc_executor_privilege_plan_v1() p;
  IF current_plan IS DISTINCT FROM (
    SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key='plan_after'
  ) THEN
    RAISE EXCEPTION 'Unexpected executor plan delta for Fleet feedback';
  END IF;
  SELECT encode(sha256(convert_to(jsonb_object_agg(key,value ORDER BY key)::text,'UTF8')),'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || digest);
END;
$receipt$;

COMMIT;
