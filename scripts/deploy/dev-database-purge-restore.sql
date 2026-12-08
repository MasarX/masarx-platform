-- Bound the next insert before heap, TOAST or index writes. The ledger partition's existing
-- indexes are filled with each bounded insert, and WAL is checked again before the next phase.
SELECT count(*) = least(:batch_rows, :leaf_kept - :first_row + 1)
  AND coalesce(sum(octet_length(audit_row::text)), 0) <= :batch_payload_limit
  AND :durable_now + 2 * coalesce(sum(octet_length(audit_row::text)), 0) + :row_overhead * count(*) <= :leaf_limit AS batch_valid
FROM pg_temp.dev_purge_survivors
WHERE row_no >= :first_row AND row_no < :first_row + :batch_rows
\gset
\if :batch_valid
\else
\echo '{"section":"stop","reason":"rewrite-batch-count-or-size"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif

\ir dev-database-purge-guard.sql
SELECT format('WITH restored AS (
  INSERT INTO %s (%s) SELECT (audit_row).* FROM pg_temp.dev_purge_survivors
  WHERE row_no >= %s AND row_no < %s RETURNING 1
) SELECT count(*) = %s AS restored FROM restored',
  :leaf_oid::regclass, :'audit_columns', :first_row, :first_row + :batch_rows,
  least(:batch_rows, :leaf_kept - :first_row + 1)) AS restore_sql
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
