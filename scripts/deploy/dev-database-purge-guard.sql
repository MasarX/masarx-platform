-- Only credit WAL growth present on both sides of the disk sample. Files can be recycled between readings.
SELECT (SELECT coalesce(sum(size), 0) FROM pg_ls_waldir()) - :wal_bytes AS wal_files
\gset
\set disk_free `bash scripts/deploy/dev-database-size.sh disk-headroom`
\if :SHELL_ERROR
\set disk_free -1
\endif
WITH wal AS (
  SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0') - :wal_insert_bytes AS inserted,
    (SELECT coalesce(sum(size), 0) FROM pg_ls_waldir()) - :wal_bytes AS files_now,
    pg_size_bytes(current_setting('wal_segment_size')) AS segment
), budget AS (
  SELECT greatest(0, :wal_files, wal.files_now, wal.inserted) AS wal_used,
    :wal_next + wal.segment AS next_wal,
    2 * :copy_limit - :scratch_done - :scratch_now - :durable_done - :durable_now
      + :wal_limit - greatest(0, least(:wal_files, wal.files_now)) + :spill_bytes + :cushion_bytes AS reserve_bytes
  FROM wal
), decision AS (
  SELECT *, coalesce((:'disk_free'::bigint >= reserve_bytes) AND wal_used + next_wal <= :wal_limit
    AND :scratch_done + :scratch_next <= :copy_limit AND :durable_done + :durable_next <= :copy_limit, false) AS admitted
  FROM budget
)
SELECT admitted, :ordinal + 1 AS ordinal,
  jsonb_build_object('section', CASE WHEN admitted THEN 'phase' ELSE 'stop' END,
    'phase', :'phase', 'ordinal', :ordinal + 1, 'admitted', admitted,
    'free_bytes', :'disk_free'::bigint, 'reserve_bytes', reserve_bytes, 'wal_used_bytes', wal_used,
    'next_wal_bytes', next_wal) ||
    CASE WHEN admitted THEN '{}'::jsonb ELSE '{"reason":"rewrite-disk-or-wal-limit"}'::jsonb END AS observation
FROM decision
\gset
\echo :observation
\if :admitted
\else
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif
