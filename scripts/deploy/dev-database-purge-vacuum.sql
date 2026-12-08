-- VACUUM of one audit leaf after the DEV purge (#1534), outside any transaction block.
-- psql variables: stmt (statement limit), relation (schema-qualified leaf, validated by the caller) and full.
-- Plain VACUUM does not block writes. VACUUM FULL holds an exclusive lock on this leaf only, for at most stmt;
-- lock_timeout bounds the wait to start it. Prints the leaf's size before and after, and the database size.
\set ON_ERROR_STOP 1
-- The server cancels the running statement soon after the client disconnects.
SET client_connection_check_interval = '10s';
SET lock_timeout = '2s';
SET statement_timeout = :'stmt';
SET search_path = pg_catalog;
-- VACUUM is not among the commands a read-only transaction disallows
-- (https://www.postgresql.org/docs/current/sql-set-transaction.html), so it also runs in Supabase read-only mode
-- (https://supabase.com/docs/guides/platform/database-size#disabling-read-only-mode) without changing any default.
SELECT jsonb_build_object('section', 'vacuum', 'relation', :'relation', 'full', :full, 'phase', 'before',
  'bytes', pg_total_relation_size(:'relation'::regclass))::text;
\if :full
VACUUM (FULL, ANALYZE) :relation;
\else
VACUUM (ANALYZE) :relation;
\endif
SELECT jsonb_build_object('section', 'vacuum', 'relation', :'relation', 'full', :full, 'phase', 'after',
  'bytes', pg_total_relation_size(:'relation'::regclass),
  'dead_rows', (SELECT n_dead_tup FROM pg_stat_all_tables WHERE relid = :'relation'::regclass),
  'database_bytes', pg_database_size(current_database()))::text;
