-- Runtime enforcement and browser-facing seams for JIT support access.
BEGIN;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.support_session_json_v1(p_session public.tenant_support_sessions, p_can_end boolean)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'id', (p_session).id, 'organization_id', (p_session).organization_id,
    'organization_name', (SELECT o.name FROM public.organizations o WHERE o.id = (p_session).organization_id),
    'staff_name', (SELECT u.full_name FROM public.users u WHERE u.id = (p_session).staff_user_id),
    'reason', (p_session).reason, 'allow_changes', (p_session).allow_changes,
    'requested_resource_scopes', (p_session).requested_resource_scopes,
    'started_at', (p_session).created_at, 'expires_at', (p_session).expires_at,
    'ended_at', (p_session).ended_at,
    'ended_by_name', (SELECT u.full_name FROM public.users u WHERE u.id = (p_session).ended_by),
    'status', CASE WHEN (p_session).ended_at IS NOT NULL THEN 'ended'
      WHEN (p_session).expires_at <= statement_timestamp() THEN 'expired' ELSE 'active' END,
    'can_end', p_can_end AND (p_session).ended_at IS NULL AND (p_session).expires_at > statement_timestamp())
$$;

REVOKE ALL ON FUNCTION public.support_session_json_v1(public.tenant_support_sessions, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.support_session_json_v1(public.tenant_support_sessions, boolean) TO postgres;

-- Both the legacy start RPC and the approved-start RPC insert here. Consume the
-- matching approval atomically before either can return a session or its scopes.
CREATE FUNCTION public.bind_support_approval_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  approval public.tenant_support_access_requests;
BEGIN
  PERFORM public.lock_support_tenant_v1(NEW.organization_id);
  UPDATE public.tenant_support_access_requests r SET status = 'started'
  WHERE r.organization_id = NEW.organization_id AND r.requested_by = NEW.staff_user_id
    AND r.status = 'approved' AND r.approved_by <> NEW.staff_user_id
    AND r.reason = NEW.reason AND r.allow_changes = NEW.allow_changes
    AND r.minutes <= (public.tenant_support_access_policy_v1('max_minutes') #>> '{}')::integer
    AND NEW.expires_at = statement_timestamp() + make_interval(mins => r.minutes)
    AND r.created_at + make_interval(mins => r.minutes) > statement_timestamp()
  RETURNING * INTO approval;
  IF approval.id IS NULL THEN
    RAISE EXCEPTION 'support_access_request_not_approved' USING ERRCODE = '42501';
  END IF;
  NEW.support_access_request_id := approval.id;
  NEW.requested_resource_scopes := public.support_access_requested_scopes_v1(approval.requested_resource_scopes);
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.bind_support_approval_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.bind_support_approval_v1() TO postgres;
CREATE TRIGGER bind_support_approval BEFORE INSERT ON public.tenant_support_sessions
  FOR EACH ROW EXECUTE FUNCTION public.bind_support_approval_v1();

CREATE FUNCTION public.support_access_start_approved_v1(p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_actor uuid := public.assert_platform_staff_v1('organizations.write');
  v_request public.tenant_support_access_requests;
BEGIN
  PERFORM public.lock_support_tenant_v1(organization_id) FROM public.tenant_support_access_requests
  WHERE id = p_request_id AND requested_by = v_actor AND status = 'approved';
  SELECT * INTO v_request FROM public.tenant_support_access_requests
  WHERE id = p_request_id AND requested_by = v_actor AND status = 'approved' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'support_access_request_not_approved' USING ERRCODE = '42501';
  END IF;
  RETURN public.support_access_start_v1(jsonb_build_object(
    'organization_id', v_request.organization_id, 'reason', v_request.reason,
    'minutes', v_request.minutes, 'allow_changes', v_request.allow_changes))
    || jsonb_build_object('request_id', p_request_id);
END;
$function$;

CREATE FUNCTION public.ui_support_requests_v1(p_organization_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  actor uuid := public.assert_platform_staff_v1('organizations.write');
BEGIN
  RETURN COALESCE((SELECT jsonb_agg(row_to_json(q)) FROM (
    SELECT r.id, r.requested_by = actor AS mine, u.full_name AS staff_name, r.reason,
      r.ticket_reference, r.minutes, r.allow_changes, r.status
    FROM public.tenant_support_access_requests r JOIN public.users u ON u.id = r.requested_by
    WHERE r.organization_id = p_organization_id AND r.status IN ('pending','approved')
      AND (r.requested_by = actor OR r.status = 'pending')
      AND r.created_at + make_interval(mins => r.minutes) > statement_timestamp()
    ORDER BY (r.requested_by = actor) DESC, r.created_at LIMIT 50
  ) q), '[]'::jsonb);
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_tenant_support_alert_v1()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $$
  SELECT COALESCE((
    SELECT jsonb_build_object(
      'active', true, 'session_id', s.id, 'staff_name', u.full_name,
      'reason', s.reason, 'expires_at', s.expires_at,
      'ticket_reference', r.ticket_reference, 'support_case_id', r.support_case_id
    )
    FROM public.tenant_support_sessions s
    JOIN public.users u ON u.id = s.staff_user_id
    LEFT JOIN public.tenant_support_access_requests r ON r.id = s.support_access_request_id
    WHERE s.organization_id = public.current_user_org_id()
      AND s.ended_at IS NULL AND s.expires_at > statement_timestamp()
      AND public.current_user_scope_type() = 'tenant'
      AND (public.support_session_for_user_v1(auth.uid())).id IS NULL
      AND public.user_has_capability_v1('organizations.write')
    ORDER BY s.created_at DESC LIMIT 1
  ), '{"active":false}'::jsonb)
$$;

CREATE OR REPLACE FUNCTION request_guard.support_session_allows_v1(p_method text, p_path text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $$
  WITH visit AS MATERIALIZED (
    SELECT s.*, public.tenant_support_access_policy_v1('denied_resource_scopes') AS denied
    FROM public.support_session_for_user_v1(auth.uid()) s WHERE s.id IS NOT NULL
  )
  SELECT COALESCE((SELECT CASE
    WHEN p_path = '/rpc/support_access_end_v1' THEN TRUE
    WHEN p_path ~* '(export|closure|cross[_-]?tenant|tenant_lifecycle_change)' THEN FALSE
    WHEN support_access_request_id IS NULL OR jsonb_typeof(denied) IS DISTINCT FROM 'array'
      OR NOT (requested_resource_scopes ? 'support.read') OR denied ? 'support.read' THEN FALSE
    WHEN p_method IN ('GET', 'HEAD', 'OPTIONS') THEN TRUE
    WHEN allow_changes AND requested_resource_scopes ? 'support.write' AND NOT (denied ? 'support.write') THEN TRUE
    WHEN p_path NOT LIKE '/rpc/%' THEN FALSE
    WHEN substr(p_path, 6) = ANY (ARRAY[
      'ui_me_v1', 'ui_list_resource_v1', 'ui_get_trace_v2', 'ui_get_tabular_import_run_v1',
      'ui_get_workflow_run_output_status_v1', 'ui_label_renderer_readiness_v1',
      'ui_list_tenant_invitable_roles_v1', 'ui_list_user_security_actions_v1', 'ui_list_user_sessions_v1',
      'label_designer_get_field_catalog', 'label_designer_get_sample_payload', 'label_designer_list_drafts',
      'list_delivery_slots_v1', 'resolve_access_control_policy_v2', 'support_access_end_v1'
    ]) THEN TRUE
    ELSE COALESCE((SELECT bool_and(p.provolatile IN ('s', 'i')) FROM pg_proc p
      WHERE p.pronamespace = 'api'::regnamespace AND p.proname = substr(p_path, 6)), FALSE)
  END FROM visit), TRUE)
$$;

REVOKE ALL ON FUNCTION request_guard.support_session_allows_v1(text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION request_guard.support_session_allows_v1(text, text) TO authenticated;

REVOKE ALL ON FUNCTION public.support_access_start_approved_v1(uuid), public.ui_tenant_support_alert_v1(),
  public.ui_support_requests_v1(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.support_access_start_approved_v1(uuid), public.ui_tenant_support_alert_v1(),
  public.ui_support_requests_v1(uuid) TO authenticated;

CREATE FUNCTION api.ui_support_requests_v1(p_organization_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO public, pg_temp AS $$ SELECT public.ui_support_requests_v1(p_organization_id) $$;
CREATE FUNCTION api.support_access_request_v1(p_args jsonb) RETURNS jsonb
LANGUAGE sql SET search_path TO public, pg_temp AS $$ SELECT public.support_access_request_v1(p_args) $$;
CREATE FUNCTION api.support_access_approve_v1(p_request_id uuid) RETURNS jsonb
LANGUAGE sql SET search_path TO public, pg_temp AS $$ SELECT public.support_access_approve_v1(p_request_id) $$;
CREATE FUNCTION api.support_access_start_approved_v1(p_request_id uuid) RETURNS jsonb
LANGUAGE sql SET search_path TO public, pg_temp AS $$ SELECT public.support_access_start_approved_v1(p_request_id) $$;
CREATE FUNCTION api.support_access_revoke_v1(p_organization_id uuid) RETURNS jsonb
LANGUAGE sql SET search_path TO public, pg_temp AS $$ SELECT public.support_access_revoke_v1(p_organization_id) $$;
CREATE FUNCTION api.ui_tenant_support_alert_v1() RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO public, pg_temp AS $$ SELECT public.ui_tenant_support_alert_v1() $$;

REVOKE ALL ON FUNCTION api.ui_support_requests_v1(uuid), api.support_access_request_v1(jsonb), api.support_access_approve_v1(uuid),
  api.support_access_start_approved_v1(uuid), api.support_access_revoke_v1(uuid), api.ui_tenant_support_alert_v1()
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.ui_support_requests_v1(uuid), api.support_access_request_v1(jsonb), api.support_access_approve_v1(uuid),
  api.support_access_start_approved_v1(uuid), api.support_access_revoke_v1(uuid), api.ui_tenant_support_alert_v1()
  TO authenticated;

COMMIT;
