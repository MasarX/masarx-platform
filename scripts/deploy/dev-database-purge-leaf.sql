\set scratch_now 0
\set durable_now 0
-- The scratch relation and its unique index contain no persistent WAL. Reserve catalog
-- WAL for creation and removal and the complete locked survivor footprint before copying.
\set wal_next :leaf_overhead
\set scratch_next :leaf_limit
\set durable_next :leaf_limit
\set phase scratch_create
\ir dev-database-purge-guard.sql
CREATE TEMP TABLE dev_purge_survivors (
  row_no bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  audit_row public.audit_table_changes NOT NULL
) ON COMMIT DROP;
SELECT pg_total_relation_size('pg_temp.dev_purge_survivors') AS scratch_now
\gset

\set phase scratch_copy
\ir dev-database-purge-guard.sql
SELECT format('INSERT INTO pg_temp.dev_purge_survivors (audit_row)
  SELECT ROW(%s)::public.audit_table_changes FROM ONLY %s a WHERE (%s) IS NOT TRUE',
  :'audit_columns', :leaf_oid::regclass, :'fixture_match')
\gexec

SELECT pg_total_relation_size('pg_temp.dev_purge_survivors') AS scratch_now,
  count(*) = :leaf_kept AND pg_total_relation_size('pg_temp.dev_purge_survivors') <= :leaf_limit AS scratch_valid
FROM pg_temp.dev_purge_survivors
\gset
\if :scratch_valid
\else
\echo '{"section":"stop","reason":"rewrite-scratch-count-or-size"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif

-- The old files stay on disk until commit. Only this leaf gets fresh heap and index files.
\set phase leaf_truncate
\ir dev-database-purge-guard.sql
SELECT format('TRUNCATE TABLE ONLY %s CONTINUE IDENTITY RESTRICT', :leaf_oid::regclass)
\gexec
SELECT pg_total_relation_size(:leaf_oid::regclass) AS durable_now
\gset

SELECT format(E'\\set first_row %s\n\\i scripts/deploy/dev-database-purge-restore.sql', first_row)
FROM generate_series(1, :leaf_kept, :leaf_batch_rows) first_row
ORDER BY first_row
\g :batch_script
\i :batch_script

\set wal_next :leaf_overhead
\set scratch_next :scratch_now
\set durable_next :durable_now
\set phase scratch_drop
\ir dev-database-purge-guard.sql
DROP TABLE pg_temp.dev_purge_survivors;
-- Dropped storage can stay allocated until commit, so keep it charged to this transaction.
SELECT :scratch_done + :scratch_now AS scratch_done, :durable_done + :durable_now AS durable_done
\gset
