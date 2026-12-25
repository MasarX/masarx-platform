-- The DEV migrate runner's pg_cron launch-pause marker. It lives in the DEV slot schema, outside the
-- product migration history, and only its owner (the migration login) reads or writes it.
-- The runner creates the marker on its first pause or upgrades a marker left by an earlier runner.
--
-- Operator takeover, during an apply or after a failed run, in one migration-login session:
--   1. SELECT pg_advisory_lock(hashtextextended('masarx_dev_slot.cron_pause', 0));
--   2. Read prior_auto_setting, then delete the marker and commit. Repeating SET ... = 'off' does not transfer ownership.
--   3. To keep the pause: ALTER SYSTEM SET cron.launch_active_jobs = 'off'.
--      To restore: ALTER SYSTEM RESET cron.launch_active_jobs for a null prior value, or SET it to 'on' for 'on'.
--   4. SELECT pg_reload_conf(), check SHOW cron.launch_active_jobs, then close the session.
CREATE TABLE IF NOT EXISTS masarx_dev_slot.cron_pause (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  paused_by text NOT NULL CHECK (paused_by ~ '^[0-9a-f]{40}$'),
  prior_auto_setting text CHECK (prior_auto_setting = 'on'),
  paused_at timestamptz NOT NULL DEFAULT now()
);
-- Keep inserts from the prior image valid during a rollback.
ALTER TABLE masarx_dev_slot.cron_pause
  ADD COLUMN IF NOT EXISTS pause_id uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS slot_id uuid REFERENCES masarx_dev_slot.identity (slot_id),
  ADD COLUMN IF NOT EXISTS restoring boolean NOT NULL DEFAULT false;
REVOKE ALL ON TABLE masarx_dev_slot.cron_pause FROM PUBLIC, anon, authenticated;

-- Take the same lock as the runner before a marker write can take any row locks.
-- ALTER SYSTEM has to run outside a transaction, so the runner holds a session lock.
CREATE OR REPLACE FUNCTION masarx_dev_slot.lock_cron_pause_marker() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, 0));
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION masarx_dev_slot.lock_cron_pause_marker() FROM PUBLIC;
CREATE OR REPLACE TRIGGER lock_cron_pause_marker
BEFORE INSERT OR UPDATE OR DELETE ON masarx_dev_slot.cron_pause
FOR EACH STATEMENT EXECUTE FUNCTION masarx_dev_slot.lock_cron_pause_marker();
