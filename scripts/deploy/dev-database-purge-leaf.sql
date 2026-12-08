\set scratch_now 0
\set durable_now 0
-- Both full copies must fit their locked plan before even creating the empty scratch index.
SELECT (:scratch_done + :leaf_limit <= :copy_limit AND :durable_done + :leaf_limit <= :copy_limit)
  AND EXISTS (
    SELECT 1 FROM pg_partition_tree('public.audit_table_changes'::regclass) t
    JOIN pg_class c ON c.oid = t.relid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE t.relid = :leaf_oid::regclass AND t.isleaf AND c.relkind = 'r' AND n.nspname = 'public'
      AND NOT EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal)
  ) AS leaf_eligible
\gset
\if :leaf_eligible
\else
\echo '{"section":"stop","reason":"rewrite-leaf-ineligible"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif

-- Build the scratch index on an empty table. The bulk select and bounded restores need no sort.
\ir dev-database-purge-guard.sql
CREATE TEMP TABLE dev_purge_survivors (
  row_no bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  audit_row public.audit_table_changes NOT NULL
) ON COMMIT DROP;
SELECT pg_total_relation_size('pg_temp.dev_purge_survivors') AS scratch_now
\gset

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
\ir dev-database-purge-guard.sql
SELECT format('TRUNCATE TABLE ONLY %s CONTINUE IDENTITY RESTRICT', :leaf_oid::regclass)
\gexec
SELECT pg_total_relation_size(:leaf_oid::regclass) AS durable_now
\gset

SELECT format(E'\\set first_row %s\n\\i scripts/deploy/dev-database-purge-restore.sql', first_row)
FROM generate_series(1, :leaf_kept, :batch_rows) first_row
ORDER BY first_row
\g :batch_script
\i :batch_script

\ir dev-database-purge-guard.sql
DROP TABLE pg_temp.dev_purge_survivors;
-- Dropped storage can stay allocated until commit, so keep it charged to this transaction.
SELECT :scratch_done + :scratch_now AS scratch_done, :durable_done + :durable_now AS durable_done
\gset
