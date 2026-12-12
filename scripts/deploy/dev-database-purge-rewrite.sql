-- The selected cutoff and row versions must match exactly before any rewrite.
SELECT :'plan_id' = :'expected_plan' AND :copy_bytes <= :copy_limit AND :matched > 0
  AND NOT EXISTS (SELECT 1 FROM archive.dev_fixture_purge_receipts WHERE run_id = :run_id) AS plan_matches
\gset
\if :plan_matches
\else
\echo '{"section":"stop","reason":"rewrite-plan-changed"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif

\set ordinal 0
\set scratch_done 0
\set durable_done 0
-- The local file holds only plan OIDs and numeric bounds. psql includes it on the same connection.
SELECT format(E'\\set leaf_oid %s\n\\set leaf_kept %s\n\\set leaf_limit %s\n\\set leaf_batch_rows %s\n\\set wal_row_overhead %s\n\\i scripts/deploy/dev-database-purge-leaf.sql',
  oid, kept, bytes, batch_rows, wal_row_overhead)
FROM jsonb_to_recordset(:'rewrites'::jsonb) AS x(oid oid, kept bigint, bytes bigint, batch_rows integer, wal_row_overhead bigint)
ORDER BY pg_total_relation_size(oid), oid
\g :leaf_script
\i :leaf_script

\set scratch_now 0
\set durable_now 0
\set scratch_next 0
\set durable_next 0
\set wal_next :leaf_overhead
\set phase receipt
\ir dev-database-purge-guard.sql
INSERT INTO archive.dev_fixture_purge_receipts (run_id, deleted_rows, leaves, oldest, newest, cutoff)
VALUES (:run_id, :matched, jsonb_array_length(:'rewrites'::jsonb), :'oldest', :'newest', to_timestamp(:cutoff));
\set phase commit_check
\ir dev-database-purge-guard.sql
COMMIT;
