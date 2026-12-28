-- Let the hourly retention job find expired outbound calls without reading the whole table.
--
-- purge_log_retention_v1 removes outbound_calls rows 90 days after completed_at, 50,000 at a time. No index covers
-- completed_at, so each run reads every row, including the wide request and response bodies, even when none is due.
--
-- The index is partial: queued and retryable calls have no completed_at, so they are never in it, and the job's
-- "completed_at < cutoff" condition can always use it. Retention periods, the purge function, grants and row
-- policies stay as they are. Rollback: DROP INDEX public.outbound_calls_perf_idx_completed_at; nothing depends on it.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS outbound_calls_perf_idx_completed_at
  ON public.outbound_calls (completed_at)
  WHERE completed_at IS NOT NULL;

COMMIT;
