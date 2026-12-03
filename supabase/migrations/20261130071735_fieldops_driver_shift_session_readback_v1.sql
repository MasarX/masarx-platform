BEGIN;
SET LOCAL lock_timeout = '30s';

CREATE FUNCTION api.read_driver_shift_session_v1(p_ops_session_id UUID, p_device_id UUID)
RETURNS TABLE (
  ops_session_id UUID,
  session_type TEXT,
  status TEXT,
  device_id UUID,
  opened_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ
)
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
AS $function$
  -- Invoker scope uses ops_sessions RLS. The session write trigger verifies device ownership.
  SELECT s.id, s.session_type, s.status, s.device_id, s.opened_at, s.closed_at
  FROM public.ops_sessions s
  WHERE s.id = p_ops_session_id
    AND s.actor_user_id = auth.uid()
    AND s.organization_id = public.current_user_org_id()
    AND s.device_id = p_device_id
    AND s.session_type = 'driver_shift'
    AND s.status = 'open'
    AND s.closed_at IS NULL
    AND public.user_has_permission_v1('tasks.complete', s.organization_id);
$function$;

REVOKE ALL ON FUNCTION api.read_driver_shift_session_v1(UUID, UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.read_driver_shift_session_v1(UUID, UUID) TO authenticated;

COMMIT;
