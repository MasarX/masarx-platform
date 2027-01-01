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
  DROP CONSTRAINT IF EXISTS audit_events_authorization_mode_check;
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
  p_on_behalf_of_user_id uuid DEFAULT NULL, p_support_session_id uuid DEFAULT NULL,
  p_authorization_mode text DEFAULT NULL, p_allow_changes boolean DEFAULT NULL
)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_id uuid;
  v_user uuid := public.signed_in_person_v1();
  v_service text := CASE WHEN v_user IS NULL THEN public.signed_in_service_v1() END;
  v_actor_type text;
  v_app text;
  v_session public.tenant_support_sessions;
  v_session_id uuid := p_support_session_id;
  v_on_behalf uuid := p_on_behalf_of_user_id;
  v_mode text := p_authorization_mode;
  v_allow boolean := COALESCE(p_allow_changes, false);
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

  IF v_session_id IS NULL AND v_user IS NOT NULL THEN
    SELECT s.* INTO v_session FROM public.support_session_for_user_v1(v_user) s
    WHERE s.organization_id = p_organization_id;
    v_session_id := v_session.id;
  ELSIF v_session_id IS NOT NULL THEN
    SELECT s.* INTO v_session FROM public.tenant_support_sessions s WHERE s.id = v_session_id AND s.organization_id = p_organization_id;
  END IF;
  IF v_session_id IS NOT NULL AND v_session.id IS NULL THEN
    RAISE EXCEPTION 'support_session_not_found' USING ERRCODE = '42501';
  END IF;
  IF v_session.id IS NOT NULL THEN
    v_on_behalf := COALESCE(v_on_behalf, v_session.on_behalf_of_user_id);
    v_mode := COALESCE(v_mode, 'support_session');
    v_allow := COALESCE(p_allow_changes, v_session.allow_changes);
  END IF;
  v_mode := COALESCE(v_mode, CASE v_actor_type WHEN 'service' THEN 'service' WHEN 'system' THEN 'system' ELSE 'direct' END);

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
    p_outcome, COALESCE(v_actor_type, 'system'), v_user, v_on_behalf, v_session_id, v_mode, v_allow,
    v_app, p_resource_type, p_resource_id, left(p_resource_label, 200), left(p_reason, 1000),
    public.audit_scrub_v1(p_changes), COALESCE(public.audit_scrub_v1(p_metadata), '{}'::jsonb)
      || jsonb_strip_nulls(jsonb_build_object('service', v_service)),
    public.current_correlation_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_append_attributed_v1(uuid, text, text, text, text, text, jsonb, jsonb, text, uuid, uuid, uuid, text, boolean)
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
  v_org uuid := NEW.organization_id;
  v_id uuid := v_org;
  v_action text;
  v_reason text := COALESCE(NEW.reason, OLD.reason);
  v_changes jsonb := NULL;
  v_session_id uuid;
  v_on_behalf uuid;
  v_allow boolean;
BEGIN
  IF TG_TABLE_NAME = 'tenant_support_sessions' THEN
    v_id := NEW.id;
    v_session_id := NEW.id;
    v_on_behalf := COALESCE(NEW.on_behalf_of_user_id, OLD.on_behalf_of_user_id);
    v_allow := COALESCE(NEW.allow_changes, OLD.allow_changes, false);
    IF TG_OP = 'INSERT' THEN
      v_action := 'tenant_support_sessions.started';
    ELSIF NEW.ended_at IS DISTINCT FROM OLD.ended_at AND NEW.ended_at IS NOT NULL THEN
      v_action := CASE WHEN NEW.ended_at = NEW.expires_at AND NEW.ended_by IS NULL
        THEN 'tenant_support_sessions.expired' ELSE 'tenant_support_sessions.ended' END;
    ELSE
      v_action := 'tenant_support_sessions.written';
    END IF;
    IF TG_OP <> 'INSERT' THEN
      v_changes := jsonb_build_object('allow_changes', jsonb_build_object('from', OLD.allow_changes, 'to', NEW.allow_changes),
        'expires_at', jsonb_build_object('from', OLD.expires_at, 'to', NEW.expires_at));
    END IF;
  ELSE
    IF TG_OP = 'INSERT' THEN
      v_action := 'organization_lifecycle.written';
    ELSIF NEW.status IN ('closed', 'erased') AND OLD.status IS DISTINCT FROM NEW.status THEN
      v_action := 'organization_lifecycle.ended';
    ELSIF NEW.closure_scheduled_for IS NOT NULL AND NEW.closure_scheduled_for <= statement_timestamp()
      AND OLD.closure_scheduled_for IS DISTINCT FROM NEW.closure_scheduled_for THEN
      v_action := 'organization_lifecycle.expired';
    ELSE
      v_action := 'organization_lifecycle.written';
    END IF;
    IF TG_OP <> 'INSERT' THEN
      v_changes := jsonb_build_object('status', jsonb_build_object('from', OLD.status, 'to', NEW.status),
        'closure_scheduled_for', jsonb_build_object('from', OLD.closure_scheduled_for, 'to', NEW.closure_scheduled_for));
    END IF;
  END IF;
  PERFORM public.audit_append_attributed_v1(v_org, v_action, 'success', TG_TABLE_NAME, v_id::text, NULL,
    CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE v_changes END, '{}'::jsonb, v_reason, NULL,
    v_on_behalf, v_session_id, CASE WHEN TG_TABLE_NAME = 'tenant_support_sessions' THEN 'support_session' END, v_allow);
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_support_resource_capture_v1() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS audit_support_resource_capture ON public.tenant_support_sessions;
CREATE TRIGGER audit_support_resource_capture AFTER INSERT OR UPDATE ON public.tenant_support_sessions
  FOR EACH ROW EXECUTE FUNCTION public.audit_support_resource_capture_v1();
DROP TRIGGER IF EXISTS audit_lifecycle_resource_capture ON public.organization_lifecycle;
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
      '/rpc/support_access_start_approved_v1', '/rpc/support_access_end_v1', '/rpc/tenant_lifecycle_change_v1') THEN
    RAISE EXCEPTION USING ERRCODE = p_code, MESSAGE = p_reason;
  END IF;
  PERFORM public.audit_append_v1(p_org, p_resource || '.denied', 'denied', p_resource, p_id::text,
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


CREATE OR REPLACE FUNCTION public.support_access_start_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_actor uuid;
  v_org uuid := NULLIF(p_args ->> 'organization_id', '')::uuid;
  v_reason text := NULLIF(btrim(p_args ->> 'reason'), '');
  v_minutes integer := (p_args ->> 'minutes')::integer;
  v_changes boolean := COALESCE((p_args ->> 'allow_changes')::boolean, FALSE);
  v_on_behalf uuid := NULLIF(p_args ->> 'on_behalf_of_user_id', '')::uuid;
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
  IF NOT EXISTS (
    SELECT 1 FROM public.organizations o LEFT JOIN public.organization_lifecycle l ON l.organization_id = o.id
    WHERE o.id = v_org AND o.id <> '00000000-0000-0000-0000-000000000000' AND COALESCE(l.status, 'active') NOT IN ('closed', 'erased')
  ) THEN
    RAISE EXCEPTION 'tenant_not_available' USING ERRCODE = 'P0002';
  END IF;
  IF v_on_behalf IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = v_on_behalf AND u.organization_id = v_org
    AND u.access_scope_type = 'tenant' AND lower(u.status) = 'active') THEN
    RAISE EXCEPTION 'on_behalf_of_user_not_in_tenant' USING ERRCODE = '42501';
  END IF;

  -- bind_support_approval consumes exactly one matching approval and binds its scopes.
  -- An expired session still holds the one open slot.
  UPDATE public.tenant_support_sessions SET ended_at = expires_at
  WHERE staff_user_id = v_actor AND ended_at IS NULL AND expires_at <= statement_timestamp();
  INSERT INTO public.tenant_support_sessions (organization_id, staff_user_id, on_behalf_of_user_id, reason, allow_changes, expires_at)
  VALUES (v_org, v_actor, v_on_behalf, v_reason, v_changes, statement_timestamp() + make_interval(mins => v_minutes))
  RETURNING * INTO v_session;
  IF v_session.support_access_request_id IS NULL THEN
    RAISE EXCEPTION 'support_access_request_not_approved' USING ERRCODE = '42501';
  END IF;

  PERFORM public.log_decision(v_org, 'tenant_support_access', 'tenant_support_session', v_session.id,
    'start', 'started', 'support_access_start_v1', public.current_correlation_id(),
    jsonb_build_object('actor_user_id', v_actor, 'expires_at', v_session.expires_at, 'allow_changes', v_changes,
      'request_id', v_session.support_access_request_id, 'on_behalf_of_user_id', v_on_behalf), v_reason);
  RETURN jsonb_build_object('ok', TRUE, 'session', public.support_session_json_v1(v_session, TRUE));
EXCEPTION WHEN insufficient_privilege OR invalid_parameter_value OR no_data_found THEN
  IF SQLERRM NOT IN ('reason_required', 'support_session_length_not_allowed', 'own_organization',
    'tenant_not_available', 'on_behalf_of_user_not_in_tenant', 'support_access_request_not_approved',
    'support_access_scope_denied', 'platform_staff_required: organizations.write') THEN RAISE; END IF;
  RETURN public.audit_support_denied_v1(CASE WHEN v_actor IS NULL THEN public.current_user_org_id() ELSE v_org END,
    'tenant_support_sessions', NULL, SQLERRM, SQLSTATE);
END;
$function$;

CREATE OR REPLACE FUNCTION public.support_access_end_v1(p_session_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_session public.tenant_support_sessions;
BEGIN
  SELECT * INTO v_session FROM public.tenant_support_sessions WHERE id = p_session_id FOR UPDATE;
  IF v_actor IS NULL OR v_session.id IS NULL OR NOT COALESCE(
    v_session.staff_user_id = v_actor
      OR ((public.support_session_for_user_v1(v_actor)).id IS NULL
        AND (public.is_platform_user() OR (public.current_user_scope_type() = 'tenant'
          AND public.current_user_org_id() = v_session.organization_id))
        AND public.user_has_capability_v1('organizations.write')), FALSE) THEN
    RAISE EXCEPTION 'support_session_not_found' USING ERRCODE = '42501';
  END IF;

  IF v_session.ended_at IS NULL THEN
    UPDATE public.tenant_support_sessions
    SET ended_at = LEAST(statement_timestamp(), expires_at),
        ended_by = CASE WHEN expires_at > statement_timestamp() THEN v_actor END
    WHERE id = p_session_id RETURNING * INTO v_session;
    PERFORM public.log_decision(v_session.organization_id, 'tenant_support_access', 'tenant_support_session', v_session.id,
      'end', 'ended', 'support_access_end_v1', public.current_correlation_id(), jsonb_build_object('actor_user_id', v_actor));
  END IF;
  RETURN jsonb_build_object('ok', TRUE, 'session', public.support_session_json_v1(v_session, FALSE));
EXCEPTION WHEN insufficient_privilege THEN
  IF SQLERRM <> 'support_session_not_found' THEN RAISE; END IF;
  RETURN public.audit_support_denied_v1(public.current_user_org_id(), 'tenant_support_sessions', NULL, SQLERRM, SQLSTATE);
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_support_access_sessions_v1(p_organization_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
BEGIN
  PERFORM public.assert_platform_staff_v1('organizations.read');
  PERFORM public.audit_support_read_v1(COALESCE(p_organization_id, public.current_user_org_id()), 'tenant_support_sessions', COALESCE(p_organization_id, public.current_user_org_id()));
  RETURN jsonb_build_object('sessions', public.support_sessions_json_v1(p_organization_id,
    public.user_has_capability_v1('organizations.write')));
END;
$function$;


-- reconcile-function: 20261230112212_jit_support_access_runtime_v1.sql
CREATE OR REPLACE FUNCTION public.support_session_json_v1(p_session public.tenant_support_sessions, p_can_end boolean)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT jsonb_build_object(
    'id', (p_session).id,
    'organization_id', (p_session).organization_id,
    'organization_name', (SELECT o.name FROM public.organizations o WHERE o.id = (p_session).organization_id),
    'staff_user_id', (p_session).staff_user_id,
    'staff_name', (SELECT u.full_name FROM public.users u WHERE u.id = (p_session).staff_user_id),
    'on_behalf_of_user_id', (p_session).on_behalf_of_user_id,
    'on_behalf_of_name', (SELECT u.full_name FROM public.users u
      WHERE u.id = (p_session).on_behalf_of_user_id AND u.organization_id = (p_session).organization_id),
    'reason', (p_session).reason,
    'allow_changes', (p_session).allow_changes,
    'requested_resource_scopes', (p_session).requested_resource_scopes,
    'started_at', (p_session).created_at,
    'expires_at', (p_session).expires_at,
    'ended_at', (p_session).ended_at,
    'ended_by_name', (SELECT u.full_name FROM public.users u WHERE u.id = (p_session).ended_by),
    'status', s.status,
    'can_end', p_can_end AND s.status = 'active')
  FROM (SELECT CASE WHEN (p_session).ended_at IS NOT NULL THEN 'ended'
    WHEN (p_session).expires_at <= statement_timestamp() THEN 'expired' ELSE 'active' END AS status) s;
$function$;

CREATE OR REPLACE FUNCTION public.ui_platform_tenant_detail_v1(p_organization_id uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_tenant jsonb;
  v_can_write boolean;
BEGIN
  PERFORM public.assert_platform_staff_v1('organizations.read');
  PERFORM public.audit_support_read_v1(p_organization_id, 'organization_lifecycle', p_organization_id);
  v_can_write := public.user_has_capability_v1('organizations.write');
  SELECT t INTO v_tenant FROM public.platform_tenant_rows_v1(p_organization_id, public.current_user_org_id()) AS t
  WHERE p_organization_id IS NOT NULL;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002';
  END IF;

  RETURN jsonb_build_object(
    'tenant', v_tenant,
    -- Staff cannot lock themselves out of their own organization.
    'allowed_actions', CASE WHEN v_can_write AND NOT (v_tenant ->> 'is_own_organization')::boolean
      THEN to_jsonb(public.tenant_allowed_actions_v1(v_tenant ->> 'lifecycle_status', (v_tenant ->> 'closure_scheduled_for')::timestamptz))
      ELSE '[]'::jsonb END,
    'history', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', h.id, 'at', h.at, 'action', h.action, 'reason', h.reason,
        'actor_name', (SELECT u.full_name FROM public.users u WHERE u.id = h.actor)) ORDER BY h.at DESC)
      FROM (
        SELECT d.id, d.timestamp AS at, d.decision_point AS action, d.decision_reason AS reason,
          (d.decision_inputs ->> 'actor_user_id')::uuid AS actor
        FROM public.decision_log d
        WHERE d.organization_id = p_organization_id AND d.decision_category = 'tenant_lifecycle'
        ORDER BY d.timestamp DESC LIMIT 100
      ) h), '[]'::jsonb),
    'sessions', public.support_sessions_json_v1(p_organization_id, v_can_write),
    'support_session_max_minutes', public.tenant_lifecycle_policy_v1('support_session_max_minutes'),
    'admins', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('name', a.full_name, 'email', a.email) ORDER BY a.full_name)
      FROM (
        SELECT u.full_name, u.email FROM public.users u
        WHERE u.organization_id = p_organization_id AND u.user_type = 'ops_admin' AND lower(u.status) = 'active'
          AND u.access_scope_type = 'tenant'
        ORDER BY u.created_at LIMIT 10
      ) a), '[]'::jsonb));
END;
$function$;

-- reconcile-function: 20261230112212_jit_support_access_runtime_v1.sql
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

CREATE OR REPLACE FUNCTION public.ui_tenant_account_v1()
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_org uuid := public.current_user_org_id();
  v_can_manage boolean;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR NOT COALESCE(public.user_has_capability_v1('organizations.read'), FALSE) THEN
    RAISE EXCEPTION 'tenant_user_required: organizations.read' USING ERRCODE = '42501';
  END IF;
  PERFORM public.audit_support_read_v1(v_org, 'organization_lifecycle', v_org);
  v_can_manage := COALESCE(public.user_has_capability_v1('organizations.write'), FALSE)
    AND (public.support_session_for_user_v1(auth.uid())).id IS NULL;

  RETURN (
    SELECT jsonb_build_object(
      'tenant', jsonb_build_object('id', o.id, 'name', o.name, 'lifecycle_status', COALESCE(l.status, 'active'),
        'created_at', o.created_at, 'closure_scheduled_for', l.closure_scheduled_for),
      'closure_notice_days', public.tenant_lifecycle_policy_v1('closure_notice_days'),
      'can_manage', v_can_manage,
      'datasets', jsonb_build_array(
        jsonb_build_object('key', 'organization', 'rows', 1),
        jsonb_build_object('key', 'users', 'rows', (SELECT count(*) FROM public.users t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'clients', 'rows', (SELECT count(*) FROM public.clients t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'senders', 'rows', (SELECT count(*) FROM public.senders t
          JOIN public.clients c ON c.id = t.client_id WHERE c.organization_id = v_org)),
        jsonb_build_object('key', 'recipients', 'rows', (SELECT count(*) FROM public.recipients t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'addresses', 'rows', (SELECT count(*) FROM public.addresses t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'shipments', 'rows', (SELECT count(*) FROM public.shipments t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'scan_events', 'rows', (SELECT count(*) FROM public.scan_events t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'tasks', 'rows', (SELECT count(*) FROM public.tasks t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'route_runs', 'rows', (SELECT count(*) FROM public.route_runs t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'support_cases', 'rows', (SELECT count(*) FROM public.support_cases t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'billing_invoices', 'rows', (SELECT count(*) FROM public.billing_invoices t WHERE t.organization_id = v_org))),
      'sessions', public.support_sessions_json_v1(v_org, v_can_manage),
      'last_export_at', (SELECT max(d.timestamp) FROM public.decision_log d
        WHERE d.organization_id = v_org AND d.decision_category = 'tenant_export'))
    FROM public.organizations o
    LEFT JOIN public.organization_lifecycle l ON l.organization_id = o.id
    WHERE o.id = v_org);
END;
$function$;

-- The API wrappers are marked VOLATILE as their governed read is itself audited.
CREATE OR REPLACE FUNCTION api.ui_platform_tenant_detail_v1(p_organization_id uuid) RETURNS jsonb
LANGUAGE sql VOLATILE SET search_path TO public, pg_temp AS $$ SELECT public.ui_platform_tenant_detail_v1(p_organization_id); $$;
CREATE OR REPLACE FUNCTION api.ui_support_access_sessions_v1(p_organization_id uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE sql VOLATILE SET search_path TO public, pg_temp AS $$ SELECT public.ui_support_access_sessions_v1(p_organization_id); $$;
CREATE OR REPLACE FUNCTION api.ui_tenant_account_v1() RETURNS jsonb
LANGUAGE sql VOLATILE SET search_path TO public, pg_temp AS $$ SELECT public.ui_tenant_account_v1(); $$;

CREATE OR REPLACE FUNCTION public.tenant_lifecycle_change_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_action text := p_args ->> 'action';
  v_org uuid := NULLIF(p_args ->> 'organization_id', '')::uuid;
  v_reason text := NULLIF(btrim(p_args ->> 'reason'), '');
  v_staff boolean := COALESCE(public.is_platform_user(), FALSE);
  v_name text;
  v_before public.organization_lifecycle;
  v_status text;
  v_scheduled timestamptz;
  v_done boolean := TRUE;
BEGIN
  IF v_staff THEN
    PERFORM public.assert_platform_staff_v1('organizations.write');
    IF v_org IS NOT DISTINCT FROM public.current_user_org_id() THEN
      RAISE EXCEPTION 'own_organization' USING ERRCODE = '22023';
    END IF;
  ELSE
    -- A customer may only plan or withdraw the closure of its own organization.
    IF public.assert_own_tenant_v1('organizations.write') IS DISTINCT FROM v_org
       OR COALESCE(v_action, '') NOT IN ('schedule_closure', 'cancel_closure') THEN
      RAISE EXCEPTION 'platform_staff_required: organizations.write' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- The organization row serializes changes, also before a lifecycle row exists.
  SELECT o.name INTO v_name FROM public.organizations o
  WHERE o.id = v_org AND o.id <> '00000000-0000-0000-0000-000000000000' FOR UPDATE;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_before FROM public.organization_lifecycle WHERE organization_id = v_org;
  v_status := COALESCE(v_before.status, 'active');
  v_scheduled := v_before.closure_scheduled_for;

  IF v_action IS NULL OR v_action = 'support_access'
     OR NOT (v_action = ANY (public.tenant_allowed_actions_v1(v_status, v_scheduled))) THEN
    RAISE EXCEPTION 'tenant_action_not_allowed' USING ERRCODE = '22023',
      DETAIL = format('%s is not possible while the tenant is %s', COALESCE(v_action, 'This action'), v_status);
  END IF;
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
  END IF;
  IF (v_action IN ('close', 'erase') OR (v_action = 'schedule_closure' AND NOT v_staff))
     AND btrim(COALESCE(p_args ->> 'confirm_name', '')) IS DISTINCT FROM btrim(v_name) THEN
    RAISE EXCEPTION 'confirm_name_mismatch' USING ERRCODE = '22023';
  END IF;

  CASE v_action
    WHEN 'suspend' THEN v_status := 'suspended';
    WHEN 'reactivate' THEN v_status := CASE WHEN v_scheduled IS NULL THEN 'active' ELSE 'closing' END;
    WHEN 'schedule_closure' THEN
      v_scheduled := statement_timestamp() + make_interval(days => public.tenant_lifecycle_policy_v1('closure_notice_days'));
      v_status := CASE WHEN v_status = 'suspended' THEN v_status ELSE 'closing' END;
    WHEN 'cancel_closure' THEN
      v_scheduled := NULL;
      v_status := CASE WHEN v_status = 'suspended' THEN v_status ELSE 'active' END;
    WHEN 'close' THEN v_status := 'closed';
    WHEN 'erase' THEN
      v_done := public.tenant_erase_batch_v1(v_org);
      IF v_done THEN v_done := public.tenant_erase_logs_v1(v_org); END IF;
      IF v_done THEN v_status := 'erased'; END IF;
  END CASE;

  IF v_done THEN
    INSERT INTO public.organization_lifecycle (organization_id, status, reason, closure_scheduled_for, changed_by)
    VALUES (v_org, v_status, v_reason, v_scheduled, v_actor)
    ON CONFLICT (organization_id) DO UPDATE
    SET status = EXCLUDED.status, reason = EXCLUDED.reason, closure_scheduled_for = EXCLUDED.closure_scheduled_for,
        changed_by = EXCLUDED.changed_by, changed_at = statement_timestamp();
    IF v_status IN ('closed', 'erased') THEN
      UPDATE public.tenant_support_sessions SET ended_at = LEAST(statement_timestamp(), expires_at), ended_by = v_actor
      WHERE organization_id = v_org AND ended_at IS NULL;
    END IF;
    PERFORM public.log_decision(v_org, 'tenant_lifecycle', 'organization', v_org, v_action, v_status,
      'tenant_lifecycle_change_v1', public.current_correlation_id(),
      jsonb_build_object('actor_user_id', v_actor, 'from', COALESCE(v_before.status, 'active'), 'closure_scheduled_for', v_scheduled),
      v_reason);
  END IF;

  RETURN jsonb_build_object('ok', TRUE, 'organization_id', v_org, 'action', v_action,
    'lifecycle_status', v_status, 'closure_scheduled_for', v_scheduled, 'done', v_done,
    -- While an erasure is not done: the files to delete before the next call.
    'files', CASE WHEN v_done THEN NULL ELSE (SELECT l.erase_files FROM public.organization_lifecycle l WHERE l.organization_id = v_org) END);
EXCEPTION WHEN insufficient_privilege OR invalid_parameter_value OR no_data_found THEN
  IF SQLERRM NOT IN ('platform_staff_required: organizations.write', 'tenant_user_required: organizations.write',
    'own_organization', 'tenant_not_found', 'tenant_action_not_allowed', 'reason_required', 'confirm_name_mismatch') THEN RAISE; END IF;
  IF NOT v_staff OR SQLERRM = 'platform_staff_required: organizations.write' THEN v_org := public.current_user_org_id(); END IF;
  RETURN public.audit_support_denied_v1(v_org, 'organization_lifecycle', v_org, SQLERRM, SQLSTATE);
END;
$function$;

COMMIT;
