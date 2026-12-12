-- Read the transaction's aggregate receipt on a separate connection, including on a rerun.
SET client_connection_check_interval = '10s';
BEGIN READ ONLY;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = :'stmt';
SET LOCAL TIME ZONE 'UTC';
SELECT jsonb_build_object('section', 'rewrite', 'run_id', run_id, 'deleted', deleted_rows,
  'leaves', leaves, 'oldest', oldest, 'newest', newest, 'cutoff', cutoff)::text
FROM archive.dev_fixture_purge_receipts
WHERE run_id = :run_id;
ROLLBACK;
