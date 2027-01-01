-- The real pending screen must require executor receipt preflight before this change.
CREATE SCHEMA recovery_rehearsal;
CREATE TABLE recovery_rehearsal.partial_apply AS
  SELECT current_setting('cron.launch_active_jobs') AS launch_setting
  FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
