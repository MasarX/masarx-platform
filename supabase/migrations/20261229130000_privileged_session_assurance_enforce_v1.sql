-- Install the fail-closed predicate before activating the authenticator
-- requirement. The activation check runs in a second transaction so a missing
-- or duplicated flag cannot roll back this guard to the predecessor predicate.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION request_guard.privileged_session_allowed_v1()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH request AS (
    SELECT nullif(current_setting('request.jwt.claims', true), '')::jsonb AS claims
  ), flag AS (
    SELECT count(*) AS row_count, coalesce(bool_or(enabled), false) AS enabled
    FROM public.feature_flags
    WHERE name = 'privileged_session_assurance'
      AND scope_type = 'global'
      AND scope_id IS NULL
  ), privileged AS (
    SELECT coalesce(public.is_platform_user(), false)
      OR coalesce(public.user_has_permission_v1('finance.read'), false)
      OR coalesce(public.user_has_permission_v1('finance.write'), false)
      OR coalesce(public.user_has_capability_v1('finance.read'), false)
      OR coalesce(public.user_has_capability_v1('finance.write'), false)
      OR coalesce(public.user_has_capability_v1('integration_plugins.write'), false)
      AS is_privileged
  )
  SELECT CASE
    WHEN request.claims->>'role' = 'service_role' THEN true
    WHEN request.claims->>'sub' IS NULL THEN false
    WHEN request.claims->>'aal' = 'aal2' THEN true
    WHEN flag.row_count <> 1 THEN false
    WHEN NOT flag.enabled THEN true
    ELSE NOT privileged.is_privileged
  END
  FROM request CROSS JOIN flag CROSS JOIN privileged;
$$;

COMMIT;

-- Activate only after the fail-closed predicate is durable. The explicit
-- disabled row remains the audited emergency rollback path.
BEGIN;
SET LOCAL lock_timeout = '10s';

DO $activate$
DECLARE
  changed integer;
BEGIN
  UPDATE public.feature_flags
     SET enabled = true,
         updated_at = now()
   WHERE name = 'privileged_session_assurance'
     AND scope_type = 'global'
     AND scope_id IS NULL;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 1 THEN
    RAISE EXCEPTION 'privileged_session_assurance global flag is missing or duplicated';
  END IF;
END;
$activate$;

COMMIT;
