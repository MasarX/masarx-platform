-- Read-only preview of the DEV purge (#1534). psql variable: stmt (statement limit).
-- Prints one JSON line with the matched counts, the age cutoff, the window start, WAL and the audit leaves.
-- Counts and sizes only, never row values. The two scoped conditions match dev-database-purge-batch.sql exactly.
\set ON_ERROR_STOP 1
-- The server cancels the running statement soon after the client disconnects.
SET client_connection_check_interval = '10s';
SET lock_timeout = '2s';
SET statement_timeout = :'stmt';
SET search_path = pg_catalog;
SET TIME ZONE 'UTC';
-- Rows newer than one hour stay, so a running probe keeps its fixture history.
SELECT current_setting('default_transaction_read_only') AS read_only_default,
  floor(extract(epoch FROM now() - interval '1 hour'))::bigint AS cutoff
\gset
BEGIN READ ONLY;
\ir dev-database-purge-scope.sql
WITH org_rows AS (
  SELECT a.tableoid, a.ctid, a.created_at FROM public.audit_table_changes AS a
  WHERE a.created_at < to_timestamp(:cutoff)
    -- scoped condition: tenant
    AND a.organization_id = ANY (ARRAY(SELECT jsonb_array_elements_text(:'scope'::jsonb -> 'orgs'))::uuid[])
    AND a.table_name <> ALL (ARRAY['organizations', 'clients', 'senders', 'webhook_sources'])
), table_rows AS (
  SELECT a.tableoid, a.ctid, a.created_at FROM public.audit_table_changes AS a
  WHERE a.created_at < to_timestamp(:cutoff)
    -- scoped condition: settings
    AND a.schema_name = 'public' AND a.table_name = ANY (ARRAY(SELECT jsonb_array_elements_text(:'scope'::jsonb -> 'tables')))
    AND (COALESCE(a.row_new, a.row_old) ->> 'scope_id' = ANY (ARRAY(SELECT jsonb_array_elements_text(:'scope'::jsonb -> 'scopes')))
      OR COALESCE(a.row_new, a.row_old) ->> 'settings_scope_id' = ANY (ARRAY(SELECT jsonb_array_elements_text(:'scope'::jsonb -> 'scopes'))))
), identity_rows AS (
  SELECT a.tableoid, a.ctid, a.created_at FROM public.audit_table_changes AS a
  WHERE a.created_at < to_timestamp(:cutoff)
    AND a.schema_name = 'public' AND a.table_name = ANY (ARRAY['organizations', 'clients', 'senders', 'webhook_sources'])
    AND COALESCE(a.row_new, a.row_old) ->> 'id' = ANY (ARRAY(SELECT jsonb_array_elements_text(:'scope'::jsonb -> 'scopes')))
), scoped AS (
  SELECT * FROM org_rows UNION SELECT * FROM table_rows
)
SELECT jsonb_build_object(
  'section', 'preview',
  'read_only_default', :'read_only_default' = 'on',
  'cutoff_epoch', :cutoff,
  'removed_fixture_tenants', jsonb_array_length(:'scope'::jsonb -> 'orgs'),
  'scope_ids', jsonb_array_length(:'scope'::jsonb -> 'scopes'),
  'live_fixture_tenants', (SELECT count(*) FROM public.organizations
    WHERE slug ~ '^(dev-label-probe|dev-console-v2-probe)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  'matched_scoped', (SELECT count(*) FROM scoped),
  'matched_identity', (SELECT count(*) FROM identity_rows),
  'oldest_epoch', (SELECT floor(extract(epoch FROM min(created_at)))::bigint FROM scoped),
  'database_bytes', pg_database_size(current_database()),
  'max_wal_bytes', pg_size_bytes(current_setting('max_wal_size')),
  'wal_bytes', CASE WHEN has_function_privilege('pg_ls_waldir()', 'EXECUTE')
    THEN (SELECT COALESCE(sum(size), 0) FROM pg_ls_waldir()) END,
  -- The leaf that receives this month's audit writes is listed last, so its rewrite lock comes last.
  'leaves', (SELECT jsonb_agg(jsonb_build_object('relation', relation, 'bytes', bytes, 'current', is_current)
      ORDER BY is_current, bytes)
    FROM (
      SELECT format('%I.%I', n.nspname, c.relname) AS relation, pg_total_relation_size(c.oid) AS bytes,
        c.relname = 'audit_table_changes_' || to_char(now(), 'YYYY_MM') AS is_current
      FROM pg_partition_tree('public.audit_table_changes'::regclass) AS t
      JOIN pg_class AS c ON c.oid = t.relid JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE t.isleaf
    ) AS l)
)::text;
ROLLBACK;
