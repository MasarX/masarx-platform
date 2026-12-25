-- Test file: 028_worker_cron_ticks.sql
-- Purpose: Verify core workers are scheduled via pg_cron (no missed background jobs).

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(12);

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

CREATE TEMP TABLE cron_start_plan (
  job_name text PRIMARY KEY,
  schedule text NOT NULL,
  worker_name text,
  policy_schedule boolean NOT NULL DEFAULT false
);

INSERT INTO cron_start_plan (job_name, schedule) VALUES
  ('alert_dispatch_tick', '*/1 * * * *'),
  ('audit_ensure_triggers', '10 0 * * 1'),
  ('cache_cleanup_worker_tick', '0 3 * * 0'),
  ('campaign_enrollment_worker_tick', '0 2 * * *'),
  ('edge_requeue_expired_jobs', '*/1 * * * *'),
  ('log_retention_purge_hourly', '17 * * * *'),
  ('outbound_wake_sweep', '* * * * *'),
  ('outbound_worker_tick', '*/1 * * * *'),
  ('partition_apply_index_templates', '5 0 * * 1'),
  ('partition_archive_old', '0 1 1 * *'),
  ('partition_create_next', '0 0 * * 1'),
  ('public_tracking_live_cells_cleanup', '* * * * *'),
  ('public_tracking_retention_cleanup', '7-59/15 * * * *'),
  ('workflow_engine_tick', '*/1 * * * *'),
  ('workflow_run_triggers_worker_tick', '*/1 * * * *'),
  ('workflow_schedule_triggers_worker_tick', '*/1 * * * *');

INSERT INTO cron_start_plan (job_name, schedule, worker_name) VALUES
  ('alert_aggregation_tick', '4-59/5 * * * *', 'alert_aggregation_worker'),
  ('campaign_dispatcher_worker_tick', '8 * * * *', 'campaign_dispatcher_worker'),
  ('circuit_breaker_recovery_worker_tick', '3-59/10 * * * *', 'circuit_breaker_recovery_worker'),
  ('domain_events_worker_tick', '*/2 * * * *', 'domain_events_worker'),
  ('ops_cron_health_tick', '1-59/5 * * * *', 'ops_cron_health_worker'),
  ('ops_maintenance_tick', '*/5 * * * *', 'ops_maintenance_worker'),
  ('ops_queue_health_tick', '3-59/5 * * * *', 'ops_queue_health_worker'),
  ('ops_sweeper_tick', '1-59/5 * * * *', 'ops_sweeper_worker'),
  ('webhook_processor_worker_tick', '1-59/2 * * * *', 'webhook_processor_worker');

INSERT INTO cron_start_plan (job_name, schedule, policy_schedule) VALUES
  ('geocoding_cache_cleanup', '9 * * * *', true),
  ('geocoding_manual_review_escalate', '12-59/15 * * * *', true),
  ('geocoding_reclaim_in_progress', '4-59/10 * * * *', true),
  ('label_jobs_reclaim', '2-59/5 * * * *', true);

SELECT is_empty($$
  SELECT plan.job_name
  FROM cron_start_plan AS plan
  LEFT JOIN cron.job AS job ON job.jobname = plan.job_name AND job.username = current_user
  WHERE job.active IS DISTINCT FROM true OR job.schedule IS DISTINCT FROM plan.schedule
$$, 'named jobs keep the planned start phases and fixed schedules');

SELECT is_empty($$
  WITH policy_jobs AS (
    SELECT entry.value->>'jobname' AS job_name, entry.value->>'schedule' AS schedule
    FROM public.settings AS s
    CROSS JOIN LATERAL jsonb_array_elements(s.cached_value->'tasks') AS task(value)
    CROSS JOIN LATERAL jsonb_array_elements(task.value#>'{arguments,jobs}') AS entry(value)
    WHERE s.category = 'ops_sweeper_policy' AND s.scope_type = 'global' AND s.scope_id IS NULL
      AND task.value->>'handler_key' = 'ops_sweeper_ensure_cron_jobs'
  )
  SELECT plan.job_name
  FROM cron_start_plan AS plan
  LEFT JOIN public.worker_registry AS worker USING (worker_name)
  LEFT JOIN policy_jobs AS policy USING (job_name)
  WHERE (plan.worker_name IS NOT NULL AND worker.schedule IS DISTINCT FROM plan.schedule)
     OR (plan.policy_schedule AND policy.schedule IS DISTINCT FROM plan.schedule)
     OR (policy.schedule IS NOT NULL AND policy.schedule <> plan.schedule)
$$, 'the registry and sweeper policy agree with the scheduler');

-- The fixed daily, weekly and monthly jobs above never share an hour and minute.
-- Count at most one of them per minute of the hour in addition to the repeating jobs.
WITH phases AS (
  SELECT coalesce(m.parts[1]::integer, 0) AS first_minute,
         coalesce(m.parts[2]::integer, CASE WHEN m.parts[1] IS NULL THEN 1 ELSE 60 END) AS step,
         split_part(job.schedule, ' ', 2) = '*' AS every_hour
  FROM cron_start_plan AS plan
  JOIN cron.job AS job ON job.jobname = plan.job_name AND job.username = current_user AND job.active
  CROSS JOIN LATERAL regexp_match(split_part(job.schedule, ' ', 1),
    '^([0-9]+)?(?:-59|\*)?(?:/([0-9]+))?$') AS m(parts)
), starts AS (
  SELECT count(*) FILTER (WHERE every_hour) + bool_or(NOT every_hour)::integer AS start_count
  FROM generate_series(0, 59) AS slot(minute)
  JOIN phases ON slot.minute >= phases.first_minute
    AND (slot.minute - phases.first_minute) % phases.step = 0
  GROUP BY slot.minute
)
SELECT cmp_ok(max(start_count), '<=', 11::bigint, 'at most 11 named jobs start in the same minute')
FROM starts;

SELECT finish();

ROLLBACK;
