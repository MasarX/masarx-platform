-- Runs the pause's own resume job now instead of at its deadline. Prints how many resume jobs are left.
SELECT to_regclass('cron.job') IS NOT NULL AS has_cron \gset
\if :has_cron
SET masarx.resume_cron_now = 'on';
SELECT command FROM cron.job
 WHERE jobname = 'dev_apply_resume' AND username = current_user AND database = current_database() \gexec
SELECT count(*) FROM cron.job
 WHERE jobname = 'dev_apply_resume' AND username = current_user AND database = current_database();
\else
\echo 0
\endif
