-- Bound the next insert before heap, TOAST or index writes. The ledger partition's existing
-- indexes are filled with each bounded insert, and WAL is checked again before the next phase.
WITH batch AS (
  SELECT count(*) AS rows, coalesce(sum(greatest(pg_column_size(audit_row), octet_length(audit_row::text))), 0)::bigint AS payload
  FROM pg_temp.dev_purge_survivors
  WHERE row_no >= :first_row AND row_no < :first_row + :leaf_batch_rows
)
SELECT rows = least(:leaf_batch_rows, :leaf_kept - :first_row + 1)
  AND payload <= :batch_payload_limit AS batch_valid,
  :durable_now + 2 * payload + :row_overhead * rows AS durable_next,
  4 * payload + rows * :wal_row_overhead AS wal_next
FROM batch
\gset
\if :batch_valid
\else
\echo '{"section":"stop","reason":"rewrite-batch-count-or-size"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif

SELECT :durable_next <= :leaf_limit AS batch_fits
\gset
\if :batch_fits
\else
\echo '{"section":"stop","reason":"rewrite-batch-count-or-size"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif
\set scratch_next :scratch_now
\set phase restore
\ir dev-database-purge-guard.sql
SELECT format('WITH restored AS (
  INSERT INTO %s (%s) SELECT (audit_row).* FROM pg_temp.dev_purge_survivors
  WHERE row_no >= %s AND row_no < %s RETURNING 1
) SELECT count(*) = %s AS restored FROM restored',
  :leaf_oid::regclass, :'audit_columns', :first_row, :first_row + :leaf_batch_rows,
  least(:leaf_batch_rows, :leaf_kept - :first_row + 1)) AS restore_sql
\gset
:restore_sql
\gset

SELECT pg_total_relation_size(:leaf_oid::regclass) AS durable_now,
  pg_total_relation_size(:leaf_oid::regclass) <= :leaf_limit AS durable_valid
\gset
SELECT :'restored'::boolean AND :'durable_valid'::boolean AS restore_valid
\gset
\if :restore_valid
\else
\echo '{"section":"stop","reason":"rewrite-restore-count-or-size"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif
