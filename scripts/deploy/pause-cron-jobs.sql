-- Prints how many jobs were paused.
SELECT to_regclass('cron.job') IS NOT NULL AS has_cron \gset
\if :has_cron
-- A run that was lost may have left its pause in place. Resume those jobs, so that this pause covers them too.
\o /dev/null
\i scripts/deploy/resume-cron-jobs.sql
\o
BEGIN;
SELECT count(*) AS paused, COALESCE(string_agg(jobid::text, ',' ORDER BY jobid), '') AS ids
  FROM cron.job WHERE active AND username = current_user AND database = current_database() \gset
SELECT cron.alter_job(jobid, active := false) FROM cron.job
 WHERE jobid = ANY (string_to_array(:'ids', ',')::bigint[]) \g /dev/null
-- The list of paused jobs lives in the resume job's command.
SELECT cron.schedule('dev_apply_resume', '* * * * *', format($job$DO $resume$
BEGIN
  IF now() < %L::timestamptz AND current_setting('masarx.resume_cron_now', true) IS DISTINCT FROM 'on' THEN
    RETURN;
  END IF;
  PERFORM cron.alter_job(jobid, active := true) FROM cron.job WHERE jobid = ANY (%L::bigint[]) AND NOT active;
  PERFORM cron.unschedule('dev_apply_resume');
END;
$resume$$job$, now() + interval '45 minutes', '{' || :'ids' || '}')) \g /dev/null
COMMIT;
-- Jobs that had already started still hold locks.
DO $idle$
BEGIN
  FOR attempt IN 1..240 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF NOT EXISTS (SELECT FROM pg_stat_activity WHERE pid <> pg_backend_pid()
                     AND (backend_type = 'pg_cron' OR application_name = 'pg_cron')
                     AND query NOT LIKE '%$resume$%') THEN
      RETURN;
    END IF;
    PERFORM pg_sleep(0.25);
  END LOOP;
  RAISE EXCEPTION 'A scheduled job is still running';
END;
$idle$;
\echo :paused
\else
\echo 0
\endif
