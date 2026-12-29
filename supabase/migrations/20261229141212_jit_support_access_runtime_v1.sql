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

CREATE OR REPLACE FUNCTION public.support_access_start_approved_v1(p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_request public.tenant_support_access_requests;
  v_result jsonb;
  v_session_id uuid;
BEGIN
  SELECT * INTO v_request FROM public.tenant_support_access_requests WHERE id = p_request_id FOR UPDATE;
  IF v_request.id IS NULL OR v_request.status <> 'approved' THEN
    RAISE EXCEPTION 'support_access_request_not_approved' USING ERRCODE = '42501';
  END IF;
  v_result := public.support_access_start_v1(jsonb_build_object(
    'organization_id', v_request.organization_id, 'reason', v_request.reason,
    'minutes', v_request.minutes, 'allow_changes', v_request.allow_changes));
  v_session_id := NULLIF(v_result #>> '{session,id}', '')::uuid;
  UPDATE public.tenant_support_sessions
  SET support_access_request_id = p_request_id,
      requested_resource_scopes = v_request.requested_resource_scopes
  WHERE id = v_session_id;
  RETURN v_result || jsonb_build_object('request_id', p_request_id);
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
    ORDER BY s.created_at DESC LIMIT 1
  ), '{"active":false}'::jsonb)
$$;

CREATE OR REPLACE FUNCTION request_guard.support_session_allows_v1(p_method text, p_path text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN p_method IN ('GET', 'HEAD', 'OPTIONS') THEN TRUE
    WHEN EXISTS (
      SELECT 1 FROM public.support_session_for_user_v1(auth.uid()) s
      WHERE s.id IS NOT NULL AND p_path ~* '(export|closure|cross[_-]?tenant)'
    ) THEN FALSE
    WHEN NOT EXISTS (
      SELECT 1 FROM public.support_session_for_user_v1(auth.uid()) s WHERE s.id IS NOT NULL AND NOT s.allow_changes
    ) THEN TRUE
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
  END
$$;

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

REVOKE ALL ON FUNCTION api.support_access_request_v1(jsonb), api.support_access_approve_v1(uuid),
  api.support_access_start_approved_v1(uuid), api.support_access_revoke_v1(uuid), api.ui_tenant_support_alert_v1()
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.support_access_request_v1(jsonb), api.support_access_approve_v1(uuid),
  api.support_access_start_approved_v1(uuid), api.support_access_revoke_v1(uuid), api.ui_tenant_support_alert_v1()
  TO authenticated;

COMMIT;
