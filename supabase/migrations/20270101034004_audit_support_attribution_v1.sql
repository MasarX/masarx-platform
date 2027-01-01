-- AUD-02: support attribution and tenant-visible support history.
-- Requires the JIT ledger and bind_support_approval trigger. Both start paths use that same trigger.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

ALTER TABLE public.audit_events
  ADD COLUMN IF NOT EXISTS on_behalf_of_user_id uuid,
  ADD COLUMN IF NOT EXISTS support_session_id uuid,
  ADD COLUMN IF NOT EXISTS authorization_mode text NOT NULL DEFAULT 'direct',
  ADD COLUMN IF NOT EXISTS allow_changes boolean NOT NULL DEFAULT false;

ALTER TABLE public.audit_events
  ADD CONSTRAINT audit_events_authorization_mode_check
  CHECK (authorization_mode IN ('direct', 'support_session', 'service', 'system'));

CREATE INDEX IF NOT EXISTS audit_events_org_support_session_idx
  ON public.audit_events (organization_id, support_session_id, created_at DESC, id DESC)
  WHERE support_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS audit_events_org_on_behalf_idx
  ON public.audit_events (organization_id, on_behalf_of_user_id, created_at DESC, id DESC)
  WHERE on_behalf_of_user_id IS NOT NULL;
COMMENT ON COLUMN public.audit_events.on_behalf_of_user_id IS 'The tenant identity represented by a support action, when known.';
COMMENT ON COLUMN public.audit_events.support_session_id IS 'The time-limited support visit that authorized this action.';
COMMENT ON COLUMN public.audit_events.authorization_mode IS 'How the action was authorized: direct, support_session, service or system.';
COMMENT ON COLUMN public.audit_events.allow_changes IS 'Whether the support authorization permitted writes.';

-- Existing seals used the pre-attribution row shape. Its four implicit values
-- have a single canonical representation. Any non-default attribution is sealed in full.
CREATE OR REPLACE FUNCTION public.audit_event_hash_v1(p_event public.audit_events, p_seq bigint, p_previous text)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, pg_temp
AS $function$
  SELECT encode(sha256(convert_to(p_previous || '|' || p_seq::text || '|' ||
    (extract(epoch FROM p_event.created_at) * 1000000)::bigint::text || '|' ||
    (CASE WHEN p_event.on_behalf_of_user_id IS NULL AND p_event.support_session_id IS NULL
            AND p_event.authorization_mode = 'direct' AND NOT p_event.allow_changes
      THEN payload - ARRAY['on_behalf_of_user_id','support_session_id','authorization_mode','allow_changes']
      ELSE payload END)::text, 'UTF8')), 'hex')
  FROM (SELECT to_jsonb(p_event) - 'seq' - 'hash' - 'created_at' AS payload) e;
$function$;

ALTER TABLE public.tenant_support_sessions
  ADD COLUMN IF NOT EXISTS on_behalf_of_user_id uuid;
CREATE INDEX IF NOT EXISTS tenant_support_sessions_on_behalf_idx
  ON public.tenant_support_sessions (organization_id, on_behalf_of_user_id, created_at DESC);
COMMENT ON COLUMN public.tenant_support_sessions.on_behalf_of_user_id IS 'Tenant identity represented during the support visit.';

-- One append boundary derives active support attribution from the current request. Existing callers keep the
-- original signature, so all existing audit capture becomes attributed automatically during a support visit.
CREATE OR REPLACE FUNCTION public.audit_append_attributed_v1(
  p_organization_id uuid, p_action text, p_outcome text, p_resource_type text, p_resource_id text,
  p_resource_label text, p_changes jsonb, p_metadata jsonb, p_reason text, p_service_actor uuid,
  p_support_session_id uuid DEFAULT NULL
)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_id uuid;
  v_person uuid := public.signed_in_person_v1();
  v_user uuid := v_person;
  v_service text := CASE WHEN v_user IS NULL THEN public.signed_in_service_v1() END;
  v_actor_type text;
  v_app text;
  v_session public.tenant_support_sessions;
BEGIN
  IF v_user IS NULL AND (v_service IS NOT NULL OR public.request_role_is_service_v1()) THEN
    v_user := p_service_actor;
    v_actor_type := 'service';
  END IF;
  IF v_user IS NOT NULL THEN
    SELECT CASE WHEN u.access_scope_type = 'platform' THEN 'platform' ELSE 'user' END
      INTO v_actor_type FROM public.users u WHERE u.id = v_user;
    v_actor_type := COALESCE(v_actor_type, 'user');
  END IF;

  IF p_support_session_id IS NOT NULL THEN
    SELECT * INTO STRICT v_session FROM public.tenant_support_sessions
    WHERE id = p_support_session_id AND organization_id = p_organization_id AND staff_user_id = v_person;
  ELSIF v_person IS NOT NULL AND v_actor_type = 'platform' THEN
    SELECT s.* INTO v_session FROM public.support_session_for_user_v1(v_user) s
    WHERE s.organization_id = p_organization_id;
  END IF;

  BEGIN
    v_app := lower(left(NULLIF(btrim(current_setting('request.headers', true)::jsonb->>'x-client-info'), ''), 60));
  EXCEPTION WHEN invalid_text_representation THEN
    v_app := NULL;
  END;

  INSERT INTO public.audit_events (
    organization_id, category, action, outcome, actor_type, actor_user_id, on_behalf_of_user_id,
    support_session_id, authorization_mode, allow_changes, source_app, resource_type, resource_id,
    resource_label, reason, changes, metadata, correlation_id)
  VALUES (
    COALESCE(p_organization_id, '00000000-0000-0000-0000-000000000000'), split_part(p_action, '.', 1), p_action,
    p_outcome, COALESCE(v_actor_type, 'system'), v_user, v_session.on_behalf_of_user_id, v_session.id,
    CASE WHEN v_session.id IS NOT NULL THEN 'support_session' WHEN v_actor_type IS NULL THEN 'system'
      WHEN v_person IS NULL THEN 'service' ELSE 'direct' END, COALESCE(v_session.allow_changes, false),
    v_app, p_resource_type, p_resource_id, left(p_resource_label, 200), left(p_reason, 1000),
    public.audit_scrub_v1(p_changes), COALESCE(public.audit_scrub_v1(p_metadata), '{}'::jsonb)
      || jsonb_strip_nulls(jsonb_build_object('service', v_service)),
    public.current_correlation_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_append_attributed_v1(uuid, text, text, text, text, text, jsonb, jsonb, text, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.audit_append_v1(
  p_organization_id uuid, p_action text, p_outcome text, p_resource_type text, p_resource_id text,
  p_resource_label text, p_changes jsonb, p_metadata jsonb, p_reason text, p_service_actor uuid)
RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.audit_append_attributed_v1(
    p_organization_id, p_action, p_outcome, p_resource_type, p_resource_id, p_resource_label,
    p_changes, p_metadata, p_reason, p_service_actor);
$function$;
REVOKE ALL ON FUNCTION public.audit_append_v1(uuid, text, text, text, text, text, jsonb, jsonb, text, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- Capture direct table writes too, including expiry updates performed by cleanup paths.
CREATE OR REPLACE FUNCTION public.audit_support_resource_capture_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_action text := 'written';
  v_changes jsonb;
  v_session_id uuid;
  v_authority uuid;
BEGIN
  IF TG_TABLE_NAME = 'tenant_support_sessions' THEN
    v_session_id := NEW.id;
    IF TG_OP = 'INSERT' THEN
      v_action := 'started';
    ELSE
      IF NEW.ended_at IS DISTINCT FROM OLD.ended_at AND NEW.ended_at IS NOT NULL THEN
        v_action := CASE WHEN NEW.ended_at = NEW.expires_at AND NEW.ended_by IS NULL THEN 'expired' ELSE 'ended' END;
      END IF;
      v_changes := jsonb_build_object('allow_changes', jsonb_build_object('from', OLD.allow_changes, 'to', NEW.allow_changes),
        'expires_at', jsonb_build_object('from', OLD.expires_at, 'to', NEW.expires_at));
    END IF;
    -- resource_id links the affected visit. Only its operator can act under that visit.
    IF NEW.staff_user_id = public.signed_in_person_v1() AND (TG_OP = 'INSERT' OR
      (v_action = 'ended' AND NEW.ended_by = NEW.staff_user_id AND NEW.expires_at > statement_timestamp())) THEN
      v_authority := v_session_id;
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.status IN ('closed', 'erased') AND OLD.status IS DISTINCT FROM NEW.status THEN
      v_action := 'ended';
    ELSIF NEW.closure_scheduled_for <= statement_timestamp() AND OLD.closure_scheduled_for IS DISTINCT FROM NEW.closure_scheduled_for THEN
      v_action := 'expired';
    END IF;
    v_changes := jsonb_build_object('status', jsonb_build_object('from', OLD.status, 'to', NEW.status),
      'closure_scheduled_for', jsonb_build_object('from', OLD.closure_scheduled_for, 'to', NEW.closure_scheduled_for));
  END IF;
  PERFORM public.audit_append_attributed_v1(NEW.organization_id, TG_TABLE_NAME || '.' || v_action, 'success', TG_TABLE_NAME,
    COALESCE(v_session_id, NEW.organization_id)::text, NULL, v_changes, '{}'::jsonb, NULL, NULL, v_authority);
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_support_resource_capture_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER audit_support_resource_capture AFTER INSERT OR UPDATE ON public.tenant_support_sessions
  FOR EACH ROW EXECUTE FUNCTION public.audit_support_resource_capture_v1();
CREATE TRIGGER audit_lifecycle_resource_capture AFTER INSERT OR UPDATE ON public.organization_lifecycle
  FOR EACH ROW EXECUTE FUNCTION public.audit_support_resource_capture_v1();

-- Called outside the failed subtransaction. PostgREST can return a non-2xx
-- status without aborting the denial event. SQL callers keep their original exception.
CREATE FUNCTION public.audit_support_denied_v1(
  p_org uuid, p_resource text, p_id uuid, p_reason text, p_code text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
BEGIN
  RAISE LOG '%', jsonb_build_object('action', p_resource || '.denied', 'outcome', 'denied', 'reason_code', p_reason,
    'actor_user_id', public.signed_in_person_v1(), 'correlation_id', public.current_correlation_id());
  IF current_setting('request.method', true) IS DISTINCT FROM 'POST'
    OR COALESCE(current_setting('request.path', true), '') NOT IN ('/rpc/support_access_start_v1',
      '/rpc/support_access_request_v1', '/rpc/support_access_approve_v1', '/rpc/support_access_start_approved_v1', '/rpc/support_access_end_v1',
      '/rpc/support_access_revoke_v1', '/rpc/tenant_lifecycle_change_v1') THEN
    RAISE EXCEPTION USING ERRCODE = p_code, MESSAGE = p_reason;
  END IF;
  PERFORM public.audit_append_v1(COALESCE(p_org, public.current_user_org_id()), p_resource || '.denied', 'denied', p_resource, p_id::text,
    NULL, NULL, '{}'::jsonb, p_reason, NULL);
  PERFORM set_config('response.status', CASE p_code WHEN '42501' THEN '403' WHEN 'P0002' THEN '404' ELSE '400' END, true);
  RETURN jsonb_build_object('ok', false, 'code', p_code, 'message', p_reason, 'details', NULL, 'hint', NULL);
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_support_denied_v1(uuid, text, uuid, text, text) FROM PUBLIC, anon, authenticated, service_role;

-- Read events are emitted by the governed RPCs, so tenants can see when their support and lifecycle history was viewed.
CREATE OR REPLACE FUNCTION public.audit_support_read_v1(p_organization_id uuid, p_resource_type text, p_resource_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  PERFORM public.audit_append_v1(p_organization_id, p_resource_type || '.read', 'success', p_resource_type,
    p_resource_id::text, NULL, NULL, '{}'::jsonb, NULL, NULL);
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_support_read_v1(uuid, text, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Include support attribution and both identities in the server-authorized audit projection.
CREATE OR REPLACE FUNCTION public.audit_events_page_v1(
  p_org uuid, p_platform boolean, p_filters jsonb, p_limit integer, p_before_at timestamptz, p_before_id uuid)
RETURNS TABLE(created_at timestamptz, id uuid, event jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
SET plan_cache_mode TO force_custom_plan
AS $function$
DECLARE
  f jsonb := COALESCE(p_filters, '{}'::jsonb);
  v_from timestamptz := NULLIF(f->>'from', '')::timestamptz;
  v_to timestamptz := NULLIF(f->>'to', '')::timestamptz;
  v_actor uuid := NULLIF(f->>'actor_user_id', '')::uuid;
  v_on_behalf uuid := NULLIF(f->>'on_behalf_of_user_id', '')::uuid;
  v_session uuid := NULLIF(f->>'support_session_id', '')::uuid;
  v_correlation UUID := NULLIF(f->>'correlation_id', '')::uuid;
  v_like TEXT := '%' || replace(replace(replace(NULLIF(btrim(f->>'q'), ''), '\', '\\'), '%', '\%'), '_', '\_') || '%';
BEGIN
  RETURN QUERY
  SELECT e.created_at, e.id, jsonb_build_object(
    'id', e.id, 'organization_id', e.organization_id, 'created_at', e.created_at, 'category', e.category,
    'action', e.action, 'outcome', e.outcome, 'actor_type', e.actor_type,
    'actor_user_id', CASE WHEN p_platform OR e.actor_type <> 'platform' OR e.support_session_id IS NOT NULL THEN e.actor_user_id END,
    'actor_name', CASE WHEN p_platform OR (e.actor_type <> 'platform' AND u.organization_id = e.organization_id)
      OR e.support_session_id IS NOT NULL THEN u.full_name END,
    'on_behalf_of_user_id', e.on_behalf_of_user_id,
    'on_behalf_of_name', CASE WHEN p_platform OR ob.organization_id = e.organization_id THEN ob.full_name END,
    'support_session_id', e.support_session_id, 'authorization_mode', e.authorization_mode,
    'allow_changes', e.allow_changes, 'source_app', e.source_app, 'resource_type', e.resource_type,
    'resource_id', e.resource_id, 'resource_label', COALESCE(e.resource_label,
      CASE WHEN e.resource_type = 'user' THEN t.full_name END), 'reason', e.reason, 'changes', e.changes,
    'metadata', e.metadata, 'correlation_id', e.correlation_id, 'seq', e.seq, 'hash', e.hash)
  FROM public.audit_events e
  LEFT JOIN public.users u ON u.id = e.actor_user_id
  LEFT JOIN public.users ob ON ob.id = e.on_behalf_of_user_id
  LEFT JOIN public.users t ON e.resource_type = 'user' AND t.id::text = e.resource_id
    AND (p_platform OR t.organization_id = e.organization_id)
  WHERE (p_org IS NULL OR e.organization_id = p_org)
    AND (v_from IS NULL OR e.created_at >= v_from) AND (v_to IS NULL OR e.created_at < v_to)
    AND (NULLIF(f->>'category', '') IS NULL OR e.category = f->>'category')
    AND (NULLIF(f->>'action', '') IS NULL OR e.action = f->>'action')
    AND (NULLIF(f->>'outcome', '') IS NULL OR e.outcome = f->>'outcome')
    AND (NULLIF(f->>'resource_type', '') IS NULL OR e.resource_type = f->>'resource_type')
    AND (NULLIF(f->>'resource_id', '') IS NULL OR e.resource_id = f->>'resource_id')
    AND (NULLIF(f->>'authorization_mode', '') IS NULL OR e.authorization_mode = f->>'authorization_mode')
    AND (v_actor IS NULL OR (e.actor_user_id = v_actor AND (p_platform OR e.actor_type <> 'platform' OR e.support_session_id IS NOT NULL)))
    AND (v_correlation IS NULL OR e.correlation_id = v_correlation)
    AND (v_on_behalf IS NULL OR e.on_behalf_of_user_id = v_on_behalf)
    AND (v_session IS NULL OR e.support_session_id = v_session)
    AND (v_like IS NULL OR e.action ILIKE v_like OR e.resource_type ILIKE v_like OR e.resource_id ILIKE v_like
      OR e.resource_label ILIKE v_like OR e.reason ILIKE v_like OR t.full_name ILIKE v_like
      OR (u.full_name ILIKE v_like AND (p_platform OR e.support_session_id IS NOT NULL
        OR (e.actor_type <> 'platform' AND u.organization_id = e.organization_id)))
      OR (ob.full_name ILIKE v_like AND (p_platform OR ob.organization_id = e.organization_id)))
    AND (p_before_at IS NULL OR (e.created_at, e.id) < (p_before_at, p_before_id))
  ORDER BY e.created_at DESC, e.id DESC LIMIT p_limit;
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_events_page_v1(uuid, boolean, jsonb, integer, timestamptz, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_audit_event_options_v1(p_organization_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org uuid := public.audit_reader_org_v1(p_organization_id);
  v_platform boolean := COALESCE(public.is_platform_user(), false);
BEGIN
  RETURN (WITH e AS MATERIALIZED (SELECT category, action, actor_type, actor_user_id, on_behalf_of_user_id, organization_id, authorization_mode, support_session_id
    FROM public.audit_events WHERE v_org IS NULL OR organization_id = v_org)
    SELECT jsonb_build_object(
      'actions', (SELECT COALESCE(jsonb_agg(DISTINCT action), '[]'::jsonb) FROM e),
      'categories', (SELECT COALESCE(jsonb_agg(DISTINCT category), '[]'::jsonb) FROM e),
      'authorization_modes', (SELECT COALESCE(jsonb_agg(DISTINCT authorization_mode), '[]'::jsonb) FROM e),
      'represented_users', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.full_name) ORDER BY a.full_name), '[]'::jsonb)
        FROM (SELECT DISTINCT u.id, u.full_name FROM e JOIN public.users u ON u.id = e.on_behalf_of_user_id
          WHERE v_platform OR u.organization_id = e.organization_id ORDER BY u.full_name LIMIT 500) a),
      'actors', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.full_name) ORDER BY a.full_name), '[]'::jsonb)
        FROM (SELECT DISTINCT u.id, u.full_name FROM e JOIN public.users u ON u.id = e.actor_user_id
          WHERE v_platform OR (e.actor_type <> 'platform' AND u.organization_id = e.organization_id) OR e.support_session_id IS NOT NULL
          ORDER BY u.full_name LIMIT 500) a)));
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_audit_event_options_v1(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_audit_event_options_v1(uuid) TO authenticated, service_role;

ALTER TABLE public.tenant_support_access_requests ADD COLUMN on_behalf_of_user_id uuid;

-- Check membership at request, approval and atomic consumption. Revocation and erasure
-- must still work after the member has left. A rejected insert rolls back consumption.
CREATE FUNCTION public.check_support_identity_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.on_behalf_of_user_id IS DISTINCT FROM OLD.on_behalf_of_user_id THEN
    RAISE EXCEPTION 'support_identity_mismatch' USING ERRCODE = '42501';
  END IF;
  IF TG_TABLE_NAME = 'tenant_support_sessions' THEN
    IF NOT EXISTS (SELECT FROM public.tenant_support_access_requests r
      WHERE r.id = NEW.support_access_request_id AND r.organization_id = NEW.organization_id
        AND r.requested_by = NEW.staff_user_id AND r.status = 'started'
        AND r.on_behalf_of_user_id IS NOT DISTINCT FROM NEW.on_behalf_of_user_id) THEN
      RAISE EXCEPTION 'support_identity_mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.on_behalf_of_user_id IS NOT NULL AND NEW.status IN ('pending', 'approved', 'started') THEN
    PERFORM FROM public.users WHERE id = NEW.on_behalf_of_user_id AND organization_id = NEW.organization_id
      AND access_scope_type = 'tenant' AND lower(status) = 'active' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'on_behalf_of_user_not_in_tenant' USING ERRCODE = '42501'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.check_support_identity_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER check_support_identity BEFORE INSERT OR UPDATE OF on_behalf_of_user_id, status, organization_id
  ON public.tenant_support_access_requests FOR EACH ROW EXECUTE FUNCTION public.check_support_identity_v1();
-- Runs after bind_support_approval in PostgreSQL's alphabetical BEFORE trigger order.
CREATE TRIGGER check_support_identity BEFORE INSERT OR UPDATE OF on_behalf_of_user_id, support_access_request_id, organization_id, staff_user_id
  ON public.tenant_support_sessions FOR EACH ROW EXECUTE FUNCTION public.check_support_identity_v1();

-- reconcile-function: 20270101033002_jit_support_access_policy_v1.sql
CREATE OR REPLACE FUNCTION public.support_access_request_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_verified_org uuid;
  v_actor uuid;
  v_org uuid := NULLIF(p_args ->> 'organization_id', '')::uuid;
  v_reason text := public.support_access_text_v1(p_args ->> 'reason');
  v_ticket text := public.support_access_text_v1(p_args ->> 'ticket_reference');
  v_case uuid := NULLIF(p_args ->> 'support_case_id', '')::uuid;
  v_minutes integer := COALESCE((p_args ->> 'minutes')::integer, 60);
  v_scopes jsonb;
  v_id uuid;
  v_member uuid;
BEGIN
  v_actor := public.assert_platform_staff_v1('organizations.write');
  IF v_org IS NULL OR v_reason IS NULL OR jsonb_typeof(p_args -> 'reason') <> 'string'
     OR (p_args ? 'allow_changes' AND jsonb_typeof(p_args -> 'allow_changes') <> 'boolean') THEN
    RAISE EXCEPTION 'support_access_request_invalid' USING ERRCODE = '22023';
  END IF;
  IF v_ticket IS NULL OR jsonb_typeof(p_args -> 'ticket_reference') <> 'string' THEN
    RAISE EXCEPTION 'support_access_ticket_required' USING ERRCODE = '22023';
  END IF;
  PERFORM public.lock_support_tenant_v1(v_org);
  v_verified_org := v_org;
  v_scopes := public.support_access_requested_scopes_v1(p_args -> 'resource_scopes');
  IF v_case IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.support_cases c WHERE c.id = v_case AND c.organization_id = v_org) THEN
    RAISE EXCEPTION 'support_access_case_not_found' USING ERRCODE = '42501';
  END IF;
  IF v_minutes < 1 OR v_minutes > COALESCE((public.tenant_support_access_policy_v1('max_minutes') #>> '{}')::integer, 0)
     OR v_minutes > public.tenant_lifecycle_policy_v1('support_session_max_minutes') THEN
    RAISE EXCEPTION 'support_access_length_not_allowed' USING ERRCODE = '22023';
  END IF;
  IF NOT (v_scopes ? 'support.read') OR (v_scopes ? 'support.write') IS DISTINCT FROM COALESCE((p_args ->> 'allow_changes')::boolean, false) THEN
    RAISE EXCEPTION 'support_access_scope_denied' USING ERRCODE = '42501';
  END IF;
  BEGIN
    v_member := (p_args ->> 'on_behalf_of_user_id')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN public.audit_support_denied_v1(v_org, 'tenant_support_access_requests', NULL, 'support_identity_mismatch', '42501');
  END;
  UPDATE public.tenant_support_access_requests SET status = 'expired'
  WHERE requested_by = v_actor AND organization_id = v_org AND status IN ('pending', 'approved')
    AND created_at + make_interval(mins => minutes) <= statement_timestamp();
  INSERT INTO public.tenant_support_access_requests
    (organization_id, requested_by, reason, ticket_reference, support_case_id, requested_resource_scopes, allow_changes, minutes, on_behalf_of_user_id)
  VALUES (v_org, v_actor, v_reason, v_ticket, v_case, v_scopes, COALESCE((p_args ->> 'allow_changes')::boolean, false), v_minutes, v_member)
  RETURNING id INTO v_id;
  PERFORM public.log_decision(v_org, 'tenant_support_access', 'tenant_support_access_request', v_id,
    'request', 'pending', 'support_access_request_v1', public.current_correlation_id(),
    jsonb_build_object('actor_user_id', v_actor, 'resource_scopes', v_scopes, 'on_behalf_of_user_id', v_member));
  RETURN jsonb_build_object('ok', true, 'request_id', v_id, 'status', 'pending');
EXCEPTION WHEN insufficient_privilege OR invalid_parameter_value OR no_data_found THEN
  IF SQLERRM NOT IN ('on_behalf_of_user_not_in_tenant', 'support_access_scope_denied', 'support_access_case_not_found',
    'platform_staff_required: organizations.write', 'tenant_not_available', 'support_access_request_invalid',
    'support_access_ticket_required', 'support_access_length_not_allowed') THEN RAISE; END IF;
  RETURN public.audit_support_denied_v1(v_verified_org, 'tenant_support_access_requests', NULL, SQLERRM, SQLSTATE);
END;
$function$;

CREATE OR REPLACE FUNCTION public.support_access_approve_v1(p_request_id uuid, p_on_behalf_of_user_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_actor uuid;
  v_request public.tenant_support_access_requests;
BEGIN
  v_actor := public.assert_platform_staff_v1('organizations.write');
  PERFORM public.lock_support_tenant_v1(organization_id) FROM public.tenant_support_access_requests WHERE id = p_request_id;
  SELECT * INTO v_request FROM public.tenant_support_access_requests WHERE id = p_request_id FOR UPDATE;
  IF v_request.id IS NULL OR v_request.status <> 'pending'
     OR v_request.requested_by = v_actor OR v_request.created_at + make_interval(mins => v_request.minutes) <= statement_timestamp() THEN RAISE EXCEPTION 'support_access_request_not_pending' USING ERRCODE = '42501'; END IF;
  IF v_request.on_behalf_of_user_id IS DISTINCT FROM p_on_behalf_of_user_id THEN
    RAISE EXCEPTION 'support_identity_mismatch' USING ERRCODE = '42501';
  END IF;
  UPDATE public.tenant_support_access_requests
  SET status = 'approved', approved_by = v_actor, approved_at = statement_timestamp()
  WHERE id = p_request_id RETURNING * INTO v_request;
  PERFORM public.log_decision(v_request.organization_id, 'tenant_support_access', 'tenant_support_access_request', p_request_id,
    'approve', 'approved', 'support_access_approve_v1', public.current_correlation_id(),
    jsonb_build_object('actor_user_id', v_actor, 'on_behalf_of_user_id', p_on_behalf_of_user_id));
  RETURN jsonb_build_object('ok', true, 'request_id', p_request_id, 'status', v_request.status);
EXCEPTION WHEN insufficient_privilege OR no_data_found THEN
  IF SQLERRM NOT IN ('support_identity_mismatch', 'on_behalf_of_user_not_in_tenant', 'support_access_request_not_pending',
    'platform_staff_required: organizations.write', 'tenant_not_available') THEN RAISE; END IF;
  RETURN public.audit_support_denied_v1(v_request.organization_id, 'tenant_support_access_requests', v_request.id, SQLERRM, SQLSTATE);
END;
$function$;

-- An older client that cannot show the represented user can only approve an unrepresented visit.
-- reconcile-function: 20270101033002_jit_support_access_policy_v1.sql
CREATE OR REPLACE FUNCTION public.support_access_approve_v1(p_request_id uuid) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$ SELECT public.support_access_approve_v1(p_request_id, NULL) $$;
CREATE FUNCTION api.support_access_approve_v1(p_request_id uuid, p_on_behalf_of_user_id uuid) RETURNS jsonb
LANGUAGE sql SET search_path TO pg_catalog, pg_temp AS $$ SELECT public.support_access_approve_v1(p_request_id, p_on_behalf_of_user_id) $$;
REVOKE ALL ON FUNCTION public.support_access_approve_v1(uuid, uuid), api.support_access_approve_v1(uuid, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.support_access_approve_v1(uuid, uuid), api.support_access_approve_v1(uuid, uuid) TO authenticated;

-- reconcile-function: 20270101033012_jit_support_access_runtime_v1.sql
CREATE OR REPLACE FUNCTION public.ui_support_requests_v1(p_organization_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  actor uuid := public.assert_platform_staff_v1('organizations.write');
BEGIN
  RETURN COALESCE((SELECT jsonb_agg(row_to_json(q)) FROM (
    SELECT r.id, r.requested_by = actor AS mine, u.full_name AS staff_name, r.reason,
      r.on_behalf_of_user_id, r.ticket_reference, r.minutes, r.allow_changes, r.status
    FROM public.tenant_support_access_requests r JOIN public.users u ON u.id = r.requested_by
    WHERE r.organization_id = p_organization_id AND r.status IN ('pending','approved')
      AND (r.requested_by = actor OR r.status = 'pending')
      AND r.created_at + make_interval(mins => r.minutes) > statement_timestamp()
    ORDER BY (r.requested_by = actor) DESC, r.created_at LIMIT 50
  ) q), '[]'::jsonb);
END;
$function$;

-- reconcile-function: 20270101033012_jit_support_access_runtime_v1.sql
CREATE OR REPLACE FUNCTION public.support_access_start_approved_v1(p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_actor uuid;
  v_request public.tenant_support_access_requests;
  v_result jsonb;
BEGIN
  -- The inner start owns denials after this preflight. Never audit a nested failure twice.
  BEGIN
    v_actor := public.assert_platform_staff_v1('organizations.write');
    SELECT * INTO v_request FROM public.tenant_support_access_requests WHERE id = p_request_id AND requested_by = v_actor;
    IF v_request.status = 'approved' THEN
      PERFORM public.lock_support_tenant_v1(v_request.organization_id);
      SELECT * INTO v_request FROM public.tenant_support_access_requests
      WHERE id = p_request_id AND requested_by = v_actor FOR UPDATE;
    END IF;
    IF v_request.status IS DISTINCT FROM 'approved' THEN
      RAISE EXCEPTION 'support_access_request_not_approved' USING ERRCODE = '42501';
    END IF;
  EXCEPTION WHEN insufficient_privilege OR no_data_found THEN
    IF SQLERRM NOT IN ('support_access_request_not_approved', 'platform_staff_required: organizations.write', 'tenant_not_available') THEN RAISE; END IF;
    RETURN public.audit_support_denied_v1(v_request.organization_id, 'tenant_support_sessions', NULL, SQLERRM, SQLSTATE);
  END;
  v_result := public.support_access_start_v1(jsonb_build_object(
    'organization_id', v_request.organization_id, 'reason', v_request.reason,
    'on_behalf_of_user_id', v_request.on_behalf_of_user_id, 'minutes', v_request.minutes, 'allow_changes', v_request.allow_changes));
  IF v_result @> '{"ok":false}' THEN RETURN v_result; END IF;
  RETURN v_result || jsonb_build_object('request_id', p_request_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.support_access_start_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_actor uuid;
  v_org uuid := NULLIF(p_args ->> 'organization_id', '')::uuid;
  v_reason text := NULLIF(btrim(p_args ->> 'reason'), '');
  v_minutes integer := (p_args ->> 'minutes')::integer;
  v_changes boolean := COALESCE((p_args ->> 'allow_changes')::boolean, FALSE);
  v_verified_org uuid;
  v_on_behalf uuid;
  v_session public.tenant_support_sessions;
BEGIN
  v_actor := public.assert_platform_staff_v1('organizations.write');
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
  END IF;
  IF v_minutes IS NULL OR v_minutes < 1 OR v_minutes > public.tenant_lifecycle_policy_v1('support_session_max_minutes') THEN
    RAISE EXCEPTION 'support_session_length_not_allowed' USING ERRCODE = '22023';
  END IF;
  IF v_org = public.current_user_org_id() THEN
    RAISE EXCEPTION 'own_organization' USING ERRCODE = '22023';
  END IF;
  PERFORM public.lock_support_tenant_v1(v_org);
  IF v_org = '00000000-0000-0000-0000-000000000000' THEN
    RAISE EXCEPTION 'tenant_not_available' USING ERRCODE = 'P0002';
  END IF;
  v_verified_org := v_org;
  BEGIN
    v_on_behalf := (p_args ->> 'on_behalf_of_user_id')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN public.audit_support_denied_v1(v_org, 'tenant_support_sessions', NULL, 'support_identity_mismatch', '42501');
  END;
  -- bind_support_approval consumes exactly one matching approval and binds its scopes.
  -- An expired session still holds the one open slot.
  UPDATE public.tenant_support_sessions SET ended_at = expires_at
  WHERE staff_user_id = v_actor AND ended_at IS NULL AND expires_at <= statement_timestamp();
  INSERT INTO public.tenant_support_sessions (organization_id, staff_user_id, on_behalf_of_user_id, reason, allow_changes, expires_at)
  VALUES (v_org, v_actor, v_on_behalf, v_reason, v_changes, statement_timestamp() + make_interval(mins => v_minutes))
  RETURNING * INTO v_session;
  PERFORM public.log_decision(v_org, 'tenant_support_access', 'tenant_support_session', v_session.id,
    'start', 'started', 'support_access_start_v1', public.current_correlation_id(),
    jsonb_build_object('actor_user_id', v_actor, 'expires_at', v_session.expires_at, 'allow_changes', v_changes,
      'request_id', v_session.support_access_request_id, 'on_behalf_of_user_id', v_on_behalf), v_reason);
  RETURN jsonb_build_object('ok', TRUE, 'session', public.support_session_json_v1(v_session, TRUE));
EXCEPTION WHEN insufficient_privilege OR invalid_parameter_value OR no_data_found THEN
  IF SQLERRM NOT IN ('support_identity_mismatch', 'reason_required', 'support_session_length_not_allowed', 'own_organization',
    'tenant_not_available', 'on_behalf_of_user_not_in_tenant', 'support_access_request_not_approved',
    'support_access_scope_denied', 'platform_staff_required: organizations.write') THEN RAISE; END IF;
  RETURN public.audit_support_denied_v1(v_verified_org,
    'tenant_support_sessions', NULL, SQLERRM, SQLSTATE);
END;
$function$;

ALTER FUNCTION public.support_access_revoke_v1(uuid) RENAME TO support_access_revoke_core_v1;
REVOKE ALL ON FUNCTION public.support_access_revoke_core_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
CREATE FUNCTION public.support_access_revoke_v1(p_organization_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $$
BEGIN
  RETURN public.support_access_revoke_core_v1(p_organization_id);
EXCEPTION WHEN insufficient_privilege THEN
  IF SQLERRM NOT IN ('support_access_revoke_denied', 'tenant_user_required: organizations.write') THEN RAISE; END IF;
  RETURN public.audit_support_denied_v1(NULL, 'tenant_support_sessions', NULL, SQLERRM, SQLSTATE);
END;
$$;
REVOKE ALL ON FUNCTION public.support_access_revoke_v1(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.support_access_revoke_v1(uuid) TO authenticated;

ALTER FUNCTION public.support_access_end_v1(uuid) RENAME TO support_access_end_core_v1;
REVOKE ALL ON FUNCTION public.support_access_end_core_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
CREATE OR REPLACE FUNCTION public.support_access_end_v1(p_session_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
BEGIN
  RETURN public.support_access_end_core_v1(p_session_id);
EXCEPTION WHEN insufficient_privilege THEN
  IF SQLERRM <> 'support_session_not_found' THEN RAISE; END IF;
  RETURN public.audit_support_denied_v1(public.current_user_org_id(), 'tenant_support_sessions', NULL, SQLERRM, SQLSTATE);
END;
$function$;
REVOKE ALL ON FUNCTION public.support_access_end_v1(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.support_access_end_v1(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.ui_support_access_sessions_v1(p_organization_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE v_org uuid;
BEGIN
  PERFORM public.assert_platform_staff_v1('organizations.read');
  SELECT id INTO v_org FROM public.organizations WHERE id = p_organization_id;
  PERFORM public.audit_support_read_v1(COALESCE(v_org, public.current_user_org_id()), 'tenant_support_sessions', v_org);
  RETURN jsonb_build_object('sessions', public.support_sessions_json_v1(p_organization_id,
    public.user_has_capability_v1('organizations.write')));
END;
$function$;

ALTER FUNCTION public.support_session_json_v1(public.tenant_support_sessions, boolean) RENAME TO support_session_json_core_v1;
CREATE FUNCTION public.support_session_json_v1(p_session public.tenant_support_sessions, p_can_end boolean)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT public.support_session_json_core_v1(p_session, p_can_end) || jsonb_build_object(
    'staff_user_id', (p_session).staff_user_id, 'on_behalf_of_user_id', (p_session).on_behalf_of_user_id,
    'on_behalf_of_name', (SELECT u.full_name FROM public.users u
      WHERE u.id = (p_session).on_behalf_of_user_id AND u.organization_id = (p_session).organization_id))
$$;
REVOKE ALL ON FUNCTION public.support_session_json_v1(public.tenant_support_sessions, boolean) FROM PUBLIC, anon, authenticated, service_role;

ALTER FUNCTION public.ui_platform_tenant_detail_v1(uuid) RENAME TO ui_platform_tenant_detail_core_v1;
REVOKE ALL ON FUNCTION public.ui_platform_tenant_detail_core_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
CREATE OR REPLACE FUNCTION public.ui_platform_tenant_detail_v1(p_organization_id uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE result jsonb;
BEGIN
  result := public.ui_platform_tenant_detail_core_v1(p_organization_id);
  PERFORM public.audit_support_read_v1(p_organization_id, 'organization_lifecycle', p_organization_id);
  RETURN result;
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_platform_tenant_detail_v1(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.ui_platform_tenant_detail_v1(uuid) TO authenticated;

-- reconcile-function: 20270101033012_jit_support_access_runtime_v1.sql
CREATE OR REPLACE FUNCTION request_guard.support_session_allows_v1(p_method text, p_path text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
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
    -- This read is VOLATILE solely because it appends its own audit event.
    WHEN p_method = 'POST' AND p_path = '/rpc/ui_tenant_account_v1' THEN TRUE
    WHEN allow_changes AND requested_resource_scopes ? 'support.write' AND NOT (denied ? 'support.write') THEN TRUE
    WHEN p_path NOT LIKE '/rpc/%' THEN FALSE
    WHEN substr(p_path, 6) = ANY (ARRAY[
      'ui_me_v1', 'ui_list_resource_v1', 'ui_get_trace_v2', 'ui_get_tabular_import_run_v1',
      'ui_get_workflow_run_output_status_v1', 'ui_label_renderer_readiness_v1',
      'ui_list_tenant_invitable_roles_v1', 'ui_list_user_security_actions_v1', 'ui_list_user_sessions_v1',
      'label_designer_get_field_catalog', 'label_designer_get_sample_payload', 'label_designer_list_drafts',
      'list_delivery_slots_v1', 'resolve_access_control_policy_v2'
    ]) THEN TRUE
    ELSE COALESCE((SELECT bool_and(p.provolatile IN ('s', 'i')) FROM pg_proc p
      WHERE p.pronamespace = 'api'::regnamespace AND p.proname = substr(p_path, 6)), FALSE)
  END FROM visit), TRUE)
$function$;

ALTER FUNCTION public.ui_tenant_account_v1() RENAME TO ui_tenant_account_core_v1;
REVOKE ALL ON FUNCTION public.ui_tenant_account_core_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE OR REPLACE FUNCTION public.ui_tenant_account_v1()
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE result jsonb;
BEGIN
  result := public.ui_tenant_account_core_v1();
  PERFORM public.audit_support_read_v1(public.current_user_org_id(), 'organization_lifecycle', public.current_user_org_id());
  RETURN result;
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_tenant_account_v1() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.ui_tenant_account_v1() TO authenticated;

-- The API wrappers are marked VOLATILE as their governed read is itself audited.
CREATE OR REPLACE FUNCTION api.ui_platform_tenant_detail_v1(p_organization_id uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SET search_path TO public, pg_temp AS $$ SELECT public.ui_platform_tenant_detail_v1(p_organization_id); $$;
CREATE OR REPLACE FUNCTION api.ui_support_access_sessions_v1(p_organization_id uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE sql VOLATILE SET search_path TO public, pg_temp AS $$ SELECT public.ui_support_access_sessions_v1(p_organization_id); $$;
CREATE OR REPLACE FUNCTION api.ui_tenant_account_v1() RETURNS jsonb
LANGUAGE sql VOLATILE SET search_path TO public, pg_temp AS $$ SELECT public.ui_tenant_account_v1(); $$;

ALTER FUNCTION public.tenant_lifecycle_change_v1(jsonb) RENAME TO tenant_lifecycle_change_core_v1;
REVOKE ALL ON FUNCTION public.tenant_lifecycle_change_core_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
CREATE OR REPLACE FUNCTION public.tenant_lifecycle_change_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_org uuid := NULLIF(p_args ->> 'organization_id', '')::uuid;
  v_staff boolean := COALESCE(public.is_platform_user(), FALSE);
BEGIN
  RETURN public.tenant_lifecycle_change_core_v1(p_args);
EXCEPTION WHEN insufficient_privilege OR invalid_parameter_value OR no_data_found THEN
  IF SQLERRM NOT IN ('platform_staff_required: organizations.write', 'tenant_user_required: organizations.write',
    'own_organization', 'tenant_not_found', 'tenant_action_not_allowed', 'reason_required', 'confirm_name_mismatch') THEN RAISE; END IF;
  -- Only these validations run after the core has locked and resolved the tenant.
  IF NOT v_staff OR SQLERRM NOT IN ('tenant_action_not_allowed', 'reason_required', 'confirm_name_mismatch') THEN
    v_org := public.current_user_org_id();
  END IF;
  RETURN public.audit_support_denied_v1(v_org, 'organization_lifecycle', v_org, SQLERRM, SQLSTATE);
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_lifecycle_change_v1(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_lifecycle_change_v1(jsonb) TO authenticated;

COMMIT;
