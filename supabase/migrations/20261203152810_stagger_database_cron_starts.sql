BEGIN;

DO $stagger$
DECLARE
  v_job record;
  v_policy jsonb;
  v_next_policy jsonb;
  v_schema_version integer;
  v_schedule_path text[];
BEGIN
  SELECT s.cached_value, sv.schema_version
  INTO v_policy, v_schema_version
  FROM public.settings AS s
  JOIN public.settings_versions AS sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
  WHERE s.category = 'ops_sweeper_policy' AND s.scope_type = 'global' AND s.scope_id IS NULL
    AND sv.effective_until IS NULL
  FOR UPDATE OF sv;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Expected a current global ops_sweeper_policy version';
  END IF;

  v_next_policy := v_policy;

  FOR v_job IN
    WITH policy_jobs AS (
      SELECT entry.value->>'jobname' AS job_name,
             NULLIF(btrim(entry.value->>'schedule'), '') AS schedule,
             ARRAY['tasks', (task.position - 1)::text, 'arguments', 'jobs',
                   (entry.position - 1)::text, 'schedule'] AS schedule_path
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(v_policy->'tasks') = 'array' THEN v_policy->'tasks' END
      ) WITH ORDINALITY AS task(value, position)
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(task.value#>'{arguments,jobs}') = 'array'
             THEN task.value#>'{arguments,jobs}' END
      ) WITH ORDINALITY AS entry(value, position)
      WHERE task.value->>'handler_key' = 'ops_sweeper_ensure_cron_jobs'
    )
    SELECT phase.*, job.jobid,
           ARRAY(SELECT p.schedule_path FROM policy_jobs AS p
                 WHERE p.job_name = phase.job_name AND p.schedule = phase.old_schedule) AS schedule_paths
    FROM (VALUES
      ('alert_aggregation_tick', 'alert_aggregation_worker', '*/5 * * * *', '4-59/5 * * * *'),
      ('campaign_dispatcher_worker_tick', 'campaign_dispatcher_worker', '0 * * * *', '8 * * * *'),
      ('circuit_breaker_recovery_worker_tick', 'circuit_breaker_recovery_worker', '*/10 * * * *', '3-59/10 * * * *'),
      ('geocoding_cache_cleanup', NULL, '0 * * * *', '9 * * * *'),
      ('geocoding_manual_review_escalate', NULL, '*/15 * * * *', '12-59/15 * * * *'),
      ('geocoding_reclaim_in_progress', NULL, '*/10 * * * *', '4-59/10 * * * *'),
      ('label_jobs_reclaim', NULL, '*/5 * * * *', '2-59/5 * * * *'),
      ('ops_cron_health_tick', 'ops_cron_health_worker', '*/5 * * * *', '1-59/5 * * * *'),
      ('ops_queue_health_tick', 'ops_queue_health_worker', '*/5 * * * *', '3-59/5 * * * *'),
      ('ops_sweeper_tick', 'ops_sweeper_worker', '*/5 * * * *', '1-59/5 * * * *'),
      ('webhook_processor_worker_tick', 'webhook_processor_worker', '*/2 * * * *', '1-59/2 * * * *')
    ) AS phase(job_name, worker_name, old_schedule, new_schedule)
    JOIN cron.job AS job ON job.jobname = phase.job_name AND job.username = current_user
    WHERE (
      job.schedule = phase.old_schedule
      -- Replay can reach this migration before the sweeper applies the registry defaults.
      OR (job.schedule = '*/1 * * * *' AND (phase.job_name, job.command) IN (
        ('alert_aggregation_tick', 'SELECT public.run_alert_aggregation_worker();'),
        ('webhook_processor_worker_tick', 'SELECT public.run_webhook_processor_worker();')
      ))
    )
      AND NOT EXISTS (
        SELECT 1 FROM policy_jobs AS p
        WHERE p.job_name = phase.job_name AND p.schedule <> phase.old_schedule
      )
  LOOP
    IF v_job.worker_name IS NOT NULL THEN
      UPDATE public.worker_registry
      SET schedule = v_job.new_schedule, updated_at = now()
      WHERE worker_name = v_job.worker_name AND schedule = v_job.old_schedule;

      IF NOT FOUND THEN
        CONTINUE;
      END IF;
    END IF;

    PERFORM cron.alter_job(v_job.jobid, schedule := v_job.new_schedule);

    IF cardinality(v_job.schedule_paths) > 0 THEN
      FOREACH v_schedule_path SLICE 1 IN ARRAY v_job.schedule_paths LOOP
        v_next_policy := jsonb_set(v_next_policy, v_schedule_path, to_jsonb(v_job.new_schedule));
      END LOOP;
    END IF;
  END LOOP;

  IF v_next_policy IS DISTINCT FROM v_policy THEN
    PERFORM public.upsert_settings_value_v1(
      'ops_sweeper_policy', 'global', NULL, v_next_policy,
      'migration:20261203152810_stagger_database_cron_starts.sql', v_schema_version,
      'Stagger default database cron starts while preserving the job cadence'
    );
  END IF;
END;
$stagger$;

COMMIT;
