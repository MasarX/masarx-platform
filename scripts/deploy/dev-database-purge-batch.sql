-- One bounded, separately committed DEV purge batch (#1534). Run only with apply=true, after the preview.
-- psql variables: stmt (statement limit), cutoff (epoch seconds from the preview), batch (rows per condition) and
-- identity (true or false). With identity=false it deletes up to batch rows per scoped condition with created_at in
-- [window_start, window_end). With identity=true it deletes up to batch audit rows of identity_table that belong to
-- the fixture scope; those rows define the scope, so they go last, senders and webhook sources before clients before
-- organizations. Prints one JSON line with the counts.
\set ON_ERROR_STOP 1
-- The server cancels the running statement soon after the client disconnects.
SET client_connection_check_interval = '10s';
SET lock_timeout = '2s';
SET statement_timeout = :'stmt';
SET search_path = pg_catalog;
-- Supabase read-only mode sets default_transaction_read_only=on. As its docs describe for freeing space, this session
-- alone switches to read-write; the RESET below restores the session default and the platform setting is untouched.
-- https://supabase.com/docs/guides/platform/database-size#disabling-read-only-mode
SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE;
\ir dev-database-purge-scope.sql
BEGIN READ WRITE;
\if :identity
WITH target AS (
  SELECT a.tableoid, a.ctid FROM public.audit_table_changes AS a
  WHERE a.created_at < to_timestamp(:cutoff)
    AND a.schema_name = 'public' AND a.table_name = :'identity_table'
    AND a.table_name = ANY (ARRAY['organizations', 'clients', 'senders', 'webhook_sources'])
    AND COALESCE(a.row_new, a.row_old) ->> 'id' = ANY (ARRAY(SELECT jsonb_array_elements_text(:'scope'::jsonb -> 'scopes')))
  LIMIT :batch
), deleted AS (
  DELETE FROM public.audit_table_changes AS a
  WHERE (a.tableoid, a.ctid) IN (SELECT tableoid, ctid FROM target)
  RETURNING 1
)
SELECT jsonb_build_object('section', 'batch', 'phase', 'identity', 'table', :'identity_table',
  'deleted', (SELECT count(*) FROM deleted), 'full', (SELECT count(*) FROM target) = :batch)::text;
\else
WITH org_target AS (
  SELECT a.tableoid, a.ctid FROM public.audit_table_changes AS a
  WHERE a.created_at < to_timestamp(:cutoff)
    AND a.created_at >= to_timestamp(:window_start) AND a.created_at < to_timestamp(:window_end)
    -- scoped condition: tenant
    AND a.organization_id = ANY (ARRAY(SELECT jsonb_array_elements_text(:'scope'::jsonb -> 'orgs'))::uuid[])
    AND a.table_name <> ALL (ARRAY['organizations', 'clients', 'senders', 'webhook_sources'])
  LIMIT :batch
), table_target AS (
  SELECT a.tableoid, a.ctid FROM public.audit_table_changes AS a
  WHERE a.created_at < to_timestamp(:cutoff)
    AND a.created_at >= to_timestamp(:window_start) AND a.created_at < to_timestamp(:window_end)
    -- scoped condition: settings
    AND a.schema_name = 'public' AND a.table_name = ANY (ARRAY(SELECT jsonb_array_elements_text(:'scope'::jsonb -> 'tables')))
    AND (COALESCE(a.row_new, a.row_old) ->> 'scope_id' = ANY (ARRAY(SELECT jsonb_array_elements_text(:'scope'::jsonb -> 'scopes')))
      OR COALESCE(a.row_new, a.row_old) ->> 'settings_scope_id' = ANY (ARRAY(SELECT jsonb_array_elements_text(:'scope'::jsonb -> 'scopes'))))
  LIMIT :batch
), deleted AS (
  DELETE FROM public.audit_table_changes AS a
  WHERE (a.tableoid, a.ctid) IN (SELECT tableoid, ctid FROM org_target UNION SELECT tableoid, ctid FROM table_target)
  RETURNING 1
)
SELECT jsonb_build_object('section', 'batch', 'phase', 'scoped', 'window_start', :window_start,
  'deleted', (SELECT count(*) FROM deleted),
  'full', (SELECT count(*) FROM org_target) = :batch OR (SELECT count(*) FROM table_target) = :batch)::text;
\endif
COMMIT;
RESET default_transaction_read_only;
