BEGIN;

-- Spread connection starts across the five-minute window while keeping the checks' cadence.
DO $stagger$
DECLARE
  v_job record;
BEGIN
  FOR v_job IN
    SELECT job.jobid, worker.worker_name, phase.schedule
    FROM (VALUES
      ('ops_cron_health_tick', 'ops_cron_health_worker', '1-59/5 * * * *'),
      ('ops_queue_health_tick', 'ops_queue_health_worker', '3-59/5 * * * *')
    ) AS phase(jobname, worker_name, schedule)
    JOIN public.worker_registry AS worker USING (worker_name)
    JOIN cron.job AS job ON job.jobname = phase.jobname AND job.username = current_user
    WHERE worker.schedule = '*/5 * * * *'
      AND job.schedule = worker.schedule
    FOR UPDATE OF worker
  LOOP
    PERFORM cron.alter_job(v_job.jobid, schedule := v_job.schedule);
    UPDATE public.worker_registry
    SET schedule = v_job.schedule, updated_at = now()
    WHERE worker_name = v_job.worker_name;
  END LOOP;
END;
$stagger$;

COMMIT;
