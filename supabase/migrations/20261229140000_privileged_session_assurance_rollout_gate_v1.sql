-- Keep the fail-closed guard deployed while runtime activation waits for aal2
-- MFA enrollment across operator, driver, and test harnesses. This decouples
-- guard deployment from runtime activation until enrollment is wired and enabled
-- per environment.
BEGIN;
SET LOCAL lock_timeout = '10s';

DO $rollback$
DECLARE
  changed integer;
BEGIN
  UPDATE public.feature_flags
     SET enabled = false,
         updated_at = now()
   WHERE name = 'privileged_session_assurance'
     AND scope_type = 'global'
     AND scope_id IS NULL;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN
    RAISE EXCEPTION 'privileged_session_assurance global flag is missing or duplicated';
  END IF;
END;
$rollback$;

COMMIT;
