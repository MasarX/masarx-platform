-- Test file: 028_worker_cron_ticks.sql
-- Purpose: Verify core workers are scheduled via pg_cron (no missed background jobs).

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(9);

SELECT ok(
  EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron'),
  'pg_cron extension is installed'
);

SELECT ok(
  EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'domain_events_worker_tick'),
  'domain_events_worker_tick scheduled'
);

SELECT ok(
  EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'cache_cleanup_worker_tick'),
  'cache_cleanup_worker_tick scheduled'
);

SELECT ok(
  EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'campaign_enrollment_worker_tick'),
  'campaign_enrollment_worker_tick scheduled'
);

SELECT ok(
  EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'campaign_dispatcher_worker_tick'),
  'campaign_dispatcher_worker_tick scheduled'
);

SELECT ok(
  EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'circuit_breaker_recovery_worker_tick'),
  'circuit_breaker_recovery_worker_tick scheduled'
);

SELECT ok(
  EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'ops_sweeper_tick'),
  'ops_sweeper_tick scheduled'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM public.worker_registry AS worker
    JOIN public.cron_config AS config USING (worker_name)
    JOIN cron.job AS job ON job.jobname = phase.jobname AND job.schedule = worker.schedule
    WHERE worker.worker_name = phase.worker_name
      AND worker.schedule = phase.schedule
      AND worker.is_active AND job.active AND config.enabled
      AND config.interval_seconds = 300
  ),
  phase.jobname || ' keeps its five-minute cadence at its own phase'
)
FROM (VALUES
  ('ops_cron_health_tick', 'ops_cron_health_worker', '1-59/5 * * * *'),
  ('ops_queue_health_tick', 'ops_queue_health_worker', '3-59/5 * * * *')
) AS phase(jobname, worker_name, schedule);

SELECT finish();

ROLLBACK;
