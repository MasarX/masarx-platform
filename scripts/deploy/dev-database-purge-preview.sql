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
\ir dev-database-purge-scope.sql

WITH classified AS (
  SELECT a.tableoid AS leaf, a AS audit_row, (:fixture_match) IS TRUE AS remove
  FROM public.audit_table_changes AS a
), leaves AS (
  SELECT leaf, count(*) FILTER (WHERE remove) AS matched,
    count(*) FILTER (WHERE NOT remove) AS kept,
    COALESCE(sum(octet_length(audit_row::text)) FILTER (WHERE NOT remove), 0) AS payload
  FROM classified GROUP BY leaf HAVING bool_or(remove)
)
SELECT coalesce(jsonb_agg(jsonb_build_object('oid', leaf, 'matched', matched, 'kept', kept)
    ORDER BY pg_total_relation_size(leaf)), '[]'::jsonb) AS rewrites,
  coalesce(sum(matched), 0) AS matched,
  -- Uncompressed row text plus room for packing, indexes and relation metadata.
  coalesce(sum(2 * payload + :'row_overhead'::bigint * kept + :'leaf_overhead'::bigint), 0) AS copy_bytes
FROM leaves
\gset

\if :apply
\ir dev-database-purge-rewrite.sql
\else
SELECT jsonb_build_object(
  'section', 'preview',
  'read_only_default', current_setting('default_transaction_read_only') = 'on',
  'cutoff_epoch', :cutoff,
  'removed_fixture_tenants', jsonb_array_length(:'scope'::jsonb -> 'orgs'),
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
