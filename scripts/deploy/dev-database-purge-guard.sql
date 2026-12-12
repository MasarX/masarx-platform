-- Sample physical WAL before filesystem space. Never credit file growth from after the disk sample.
SELECT (SELECT coalesce(sum(size), 0) FROM pg_ls_waldir()) - :wal_bytes AS wal_files
\gset
\set disk_free `bash scripts/deploy/dev-database-size.sh disk-headroom`
WITH wal AS (
  SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0') - :wal_insert_bytes AS inserted,
    (SELECT coalesce(sum(size), 0) FROM pg_ls_waldir()) - :wal_bytes AS files_now,
    pg_size_bytes(current_setting('wal_segment_size')) AS segment
), budget AS (
  SELECT greatest(0, :wal_files, wal.files_now, wal.inserted) AS wal_used,
    :wal_next + wal.segment AS next_wal,
    2 * :copy_limit - :scratch_done - :scratch_now - :durable_done - :durable_now
      + :wal_limit - greatest(0, :wal_files) + :spill_bytes + :cushion_bytes AS reserve_bytes
  FROM wal
)
SELECT coalesce((:'disk_free'::bigint >= reserve_bytes) AND wal_used + next_wal <= :wal_limit
    AND :scratch_done + :scratch_next <= :copy_limit AND :durable_done + :durable_next <= :copy_limit, false) AS admitted,
  jsonb_build_object('section', 'stop', 'reason', 'rewrite-disk-or-wal-limit',
    'free_bytes', :'disk_free'::bigint, 'reserve_bytes', reserve_bytes, 'wal_used_bytes', wal_used,
    'next_wal_bytes', next_wal)::text AS refusal
FROM budget
\gset
\if :admitted
\else
\echo :refusal
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif
