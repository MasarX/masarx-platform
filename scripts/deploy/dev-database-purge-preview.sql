-- Plan a DEV fixture ledger rewrite, either read-only or again under the apply transaction's locks.
-- Output contains aggregate counts and sizes only. The scope predicate is reused for the survivor copy.
\set ON_ERROR_STOP 1
SET client_connection_check_interval = '10s';
SET lock_timeout = '2s';
SET statement_timeout = :'stmt';
SET search_path = pg_catalog;
SET TIME ZONE 'UTC';
SET row_security = off;
\if :apply
-- Supabase can leave default_transaction_read_only enabled after disk usage drops below its limit.
-- https://supabase.com/docs/guides/platform/database-size#disabling-read-only-mode
BEGIN READ WRITE;
SET LOCAL transaction_timeout = :'stmt';
-- Keep deleted fixture tenants absent and all audit rows stable from classification through commit.
LOCK TABLE public.organizations IN SHARE MODE;
LOCK TABLE public.audit_table_changes IN ACCESS EXCLUSIVE MODE;
\else
SELECT floor(extract(epoch FROM now() - interval '1 hour'))::bigint AS cutoff
\gset
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
\endif
-- Managed postgres may lack SET on temp_file_limit. The query shape bounds spill even then.
SET LOCAL work_mem = :'work_mem';
SET LOCAL maintenance_work_mem = :'maintenance_work_mem';
SET LOCAL max_parallel_workers_per_gather = 0;
SET LOCAL max_parallel_maintenance_workers = 0;
SET LOCAL enable_mergejoin = off;
SET LOCAL enable_hashjoin = off;
SELECT has_parameter_privilege('temp_file_limit', 'SET') AS can_set_spill_limit
\gset
\if :can_set_spill_limit
SET LOCAL temp_file_limit = :'spill_limit';
\endif
\ir dev-database-purge-scope.sql

-- Each leaf uses a scalar aggregate on a heap scan. Grouping or sorting the ledger would spill
-- unbounded audit payloads. Only the small, capped list of leaf summaries can be sorted.
WITH tree AS MATERIALIZED (
  SELECT relid FROM pg_partition_tree('public.audit_table_changes'::regclass)
  WHERE isleaf LIMIT :max_leaves + 1
)
SELECT count(*) BETWEEN 1 AND :max_leaves AS leaves_complete,
  string_agg(format($scan$
    SELECT %s::oid AS leaf, count(*) FILTER (WHERE remove) AS matched,
      count(*) FILTER (WHERE NOT remove) AS kept,
      coalesce(sum(octet_length(audit_row::text)) FILTER (WHERE NOT remove), 0) AS payload
    FROM (SELECT ROW(a.*) AS audit_row, (%s) IS TRUE AS remove FROM ONLY %s a) AS classified
  $scan$, relid::oid, :'fixture_match', relid), ' UNION ALL ') AS leaf_scan
FROM tree
\gset
\if :leaves_complete
\else
\echo '{"section":"stop","reason":"audit-leaf-limit"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif

WITH leaves AS (:leaf_scan), sized AS (
  SELECT leaf, matched, kept, 2 * payload + :row_overhead * kept + :leaf_overhead AS bytes
  FROM leaves WHERE matched > 0
)
SELECT coalesce(jsonb_agg(jsonb_build_object('oid', leaf, 'matched', matched, 'kept', kept, 'bytes', bytes)
    ORDER BY pg_total_relation_size(leaf)), '[]'::jsonb) AS rewrites,
  coalesce(sum(matched), 0) AS matched, coalesce(sum(bytes), 0) AS copy_bytes
FROM sized
\gset

\if :apply
\ir dev-database-purge-rewrite.sql
\else
SELECT jsonb_build_object(
  'section', 'preview',
  'read_only_default', current_setting('default_transaction_read_only') = 'on',
  'cutoff_epoch', :cutoff,
  'removed_fixture_tenants', :removed_fixture_tenants,
  'matched', :matched,
  'leaves', jsonb_array_length(:'rewrites'::jsonb),
  'copy_bytes', :copy_bytes,
  'database_bytes', pg_database_size(current_database()),
  'wal_bytes', (SELECT COALESCE(sum(size), 0) FROM pg_ls_waldir()),
  'wal_insert_bytes', pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0'),
  'wal_segment_bytes', pg_size_bytes(current_setting('wal_segment_size'))
)::text;
ROLLBACK;
\endif
