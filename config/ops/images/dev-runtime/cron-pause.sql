-- The DEV migrate runner's pg_cron launch-pause marker. It lives in the DEV slot schema, outside the
-- product migration history, and only its owner (the migration login) reads or writes it.
-- Each pausing run applies this file; it is idempotent and never changes an existing row.
CREATE TABLE IF NOT EXISTS masarx_dev_slot.cron_pause (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  paused_by text NOT NULL CHECK (paused_by ~ '^[0-9a-f]{40}$'),
  prior_auto_setting text CHECK (prior_auto_setting = 'on'),
  paused_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON TABLE masarx_dev_slot.cron_pause FROM PUBLIC, anon, authenticated;
