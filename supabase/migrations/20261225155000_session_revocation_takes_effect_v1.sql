-- "Revoke session" recorded a request that nothing carried out: the session kept refreshing. It now ends the session in
-- the same transaction, and an access token that session already has stops working at the Data API at once.
--
--   * request_guard.end_user_sessions_v1 deletes the auth.sessions rows (refresh tokens go with them by foreign key)
--     and lists the ended session ids. The Data API request hook refuses a listed id with 401. A listed id is dropped
--     after 8 days: Auth allows access tokens of at most 7 days.
--   * Suspending a user, moving a user to another organization and deleting a user end the sessions too, whichever
--     code does it.
--   * A tenant administrator could revoke or suspend a platform user who belongs to the same organization. One check
--     now answers who may manage an account. Everyone may end their own sessions.
--   * The session list keeps an ended session visible as revoked for an hour. The prior release looks for it there.
--
-- No signature or existing grant changes, so the prior release keeps working. New functions here are for their owner
-- only: no EXECUTE for PUBLIC, anon or service_role. authenticated gets session_revoked_v1 alone, for the request hook.
-- ui_rpc_executor gets the trigger function, as on every trigger of a table that ui_update_resource_v1 writes, and its
-- sealed plan receipt gains that entry.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE TEMP TABLE executor_plan_before ON COMMIT DROP AS
SELECT to_jsonb(p) AS entry FROM public.ui_rpc_executor_privilege_plan_v1() AS p;

CREATE TABLE request_guard.revoked_sessions (
  session_id text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);
COMMENT ON TABLE request_guard.revoked_sessions IS
  'Auth sessions ended by an administrator, a suspension or a password reset. Their access tokens are refused until they expire.';
ALTER TABLE request_guard.revoked_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE request_guard.revoked_sessions FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION request_guard.session_revoked_v1(p_session_id text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  -- PL/pgSQL keeps the plan between the requests of a pooled connection.
  RETURN EXISTS (SELECT 1 FROM request_guard.revoked_sessions r WHERE r.session_id = p_session_id);
END;
$function$;
REVOKE ALL ON FUNCTION request_guard.session_revoked_v1(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION request_guard.session_revoked_v1(text) TO authenticated;

CREATE OR REPLACE FUNCTION request_guard.enforce_privileged_session_v1()
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path TO 'pg_catalog'
AS $function$
DECLARE
  v_session_id text;
BEGIN
  IF current_user <> 'authenticated' THEN
    RETURN;
  END IF;
  v_session_id := nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'session_id';
  IF v_session_id IS NOT NULL AND request_guard.session_revoked_v1(v_session_id) THEN
    RAISE EXCEPTION 'Auth session revoked' USING ERRCODE = 'PT401';
  END IF;
  -- This self-only RPC activates a pending account before the user can enroll.
  IF current_setting('request.path', true) = '/rpc/tenant_user_invite_accept_v1'
     AND current_setting('request.method', true) = 'POST' THEN
    RETURN;
  END IF;
  IF NOT request_guard.privileged_session_allowed_v1() THEN
    RAISE EXCEPTION 'mfa_required' USING ERRCODE = 'PT403';
  END IF;
  IF NOT request_guard.support_session_allows_v1(
       COALESCE(current_setting('request.method', true), ''), COALESCE(current_setting('request.path', true), '')) THEN
    RAISE EXCEPTION 'support_access_view_only' USING ERRCODE = 'PT403';
  END IF;
END;
$function$;
REVOKE EXECUTE ON FUNCTION request_guard.enforce_privileged_session_v1() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION request_guard.enforce_privileged_session_v1() TO PUBLIC;

CREATE FUNCTION request_guard.end_user_sessions_v1(p_user_id uuid, p_session_id uuid DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_ended integer;
BEGIN
  DELETE FROM request_guard.revoked_sessions
   WHERE session_id IN (
     SELECT r.session_id FROM request_guard.revoked_sessions r
      WHERE r.expires_at < now()
      FOR UPDATE SKIP LOCKED);

  WITH ended AS (
    DELETE FROM auth.sessions s
     WHERE s.user_id = p_user_id
       AND (p_session_id IS NULL OR s.id = p_session_id)
    RETURNING s.id
  ), listed AS (
    INSERT INTO request_guard.revoked_sessions (session_id, expires_at)
    SELECT e.id::text, now() + interval '8 days' FROM ended e
    ON CONFLICT (session_id) DO NOTHING
  )
  SELECT count(*) INTO v_ended FROM ended;
  RETURN v_ended;
END;
$function$;
REVOKE ALL ON FUNCTION request_guard.end_user_sessions_v1(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION request_guard.end_sessions_on_access_change_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  PERFORM request_guard.end_user_sessions_v1(OLD.id);
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION request_guard.end_sessions_on_access_change_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION request_guard.end_sessions_on_access_change_v1() TO ui_rpc_executor;

CREATE TRIGGER end_sessions_on_access_change
  AFTER UPDATE OF status, organization_id ON public.users
  FOR EACH ROW
  WHEN (
    OLD.organization_id IS DISTINCT FROM NEW.organization_id
    OR (OLD.status IS DISTINCT FROM NEW.status AND NEW.status NOT IN ('active', 'invited'))
  )
  EXECUTE FUNCTION request_guard.end_sessions_on_access_change_v1();
CREATE TRIGGER end_sessions_on_delete
  AFTER DELETE ON public.users
  FOR EACH ROW EXECUTE FUNCTION request_guard.end_sessions_on_access_change_v1();

-- Who may manage another person's account: users.manage in the whole organization of that person. Only platform users
-- manage platform users. Returns the organization of the target.
CREATE FUNCTION request_guard.assert_account_manager_v1(p_action text, p_target_user_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_target_org uuid;
  v_target_scope text;
BEGIN
  PERFORM public.assert_capability_v1('users.manage');

  IF p_target_user_id IS NULL THEN
    RAISE EXCEPTION '% requires target_user_id', p_action USING ERRCODE = '23502';
  END IF;
  SELECT u.organization_id, u.access_scope_type INTO v_target_org, v_target_scope
    FROM public.users u WHERE u.id = p_target_user_id;
  IF v_target_org IS NULL THEN
    RAISE EXCEPTION '% target user % not found', p_action, p_target_user_id USING ERRCODE = '23503';
  END IF;
  IF public.is_platform_user() IS NOT TRUE
     AND (public.current_user_scope_type() IS DISTINCT FROM 'tenant'
          OR public.current_user_org_id() IS DISTINCT FROM v_target_org
          OR v_target_scope = 'platform') THEN
    RAISE EXCEPTION '% target user % outside tenant scope', p_action, p_target_user_id USING ERRCODE = '42501';
  END IF;
  RETURN v_target_org;
END;
$function$;
REVOKE ALL ON FUNCTION request_guard.assert_account_manager_v1(text, uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.revoke_session_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_correlation_id UUID := gen_random_uuid();
  v_decision_id UUID := gen_random_uuid();
  v_resource_id UUID;
  v_target_user_id UUID := NULLIF(p_args->>'target_user_id', '')::uuid;
  v_session_id UUID := NULLIF(btrim(COALESCE(p_args->>'session_id', '')), '')::uuid;
  v_reason TEXT := NULLIF(btrim(COALESCE(p_args->>'reason', '')), '');
  v_target_org UUID;
  v_ended INTEGER;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'revoke_session_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  IF v_target_user_id = v_user_id THEN
    SELECT organization_id INTO v_target_org FROM public.users WHERE id = v_user_id;
    IF v_target_org IS NULL THEN
      RAISE EXCEPTION 'revoke_session_v1 target user % not found', v_target_user_id
        USING ERRCODE = '23503';
    END IF;
  ELSE
    v_target_org := request_guard.assert_account_manager_v1('revoke_session_v1', v_target_user_id);
  END IF;

  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'revoke_session_v1 requires reason'
      USING ERRCODE = '23502';
  END IF;

  v_ended := request_guard.end_user_sessions_v1(v_target_user_id, v_session_id);

  INSERT INTO public.revocation_audit (
    organization_id, target_user_id, session_id, reason,
    revoked_by, status, correlation_id, decision_log_id, processed_at
  ) VALUES (
    v_target_org, v_target_user_id, v_session_id, v_reason,
    v_user_id, 'completed', v_correlation_id::text, v_decision_id, now()
  )
  RETURNING id INTO v_resource_id;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_target_org, 'sessions.revoke', 'user', v_target_user_id,
    'revoke_session_v1', 'completed',
    jsonb_strip_nulls(jsonb_build_object('session_id', v_session_id, 'reason', v_reason, 'sessions_ended', v_ended)),
    'revoke_session_v1', v_correlation_id
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_target_org, 'session.revocation_requested', 'user', v_target_user_id,
    jsonb_strip_nulls(jsonb_build_object(
      'revocation_audit_id', v_resource_id,
      'session_id', v_session_id,
      'reason', v_reason,
      'sessions_ended', v_ended
    )),
    v_correlation_id, 'pending'
  );

  RETURN jsonb_build_object(
    'ok', true,
    'revocation_audit_id', v_resource_id,
    'target_user_id', v_target_user_id,
    'status', 'completed',
    'sessions_ended', v_ended,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.revoke_session_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.revoke_session_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.suspend_user_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_correlation_id UUID := gen_random_uuid();
  v_decision_id UUID := gen_random_uuid();
  v_target_user UUID := NULLIF(p_args->>'target_user_id', '')::uuid;
  v_reason TEXT := NULLIF(btrim(COALESCE(p_args->>'reason', '')), '');
  v_target_org UUID;
  v_prior_status TEXT;
  v_action TEXT;
  v_idempotent BOOLEAN := FALSE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'suspend_user_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_target_org := request_guard.assert_account_manager_v1('suspend_user_v1', v_target_user);

  IF v_user_id = v_target_user THEN
    RAISE EXCEPTION 'suspend_user_v1 cannot suspend the calling user'
      USING ERRCODE = '23514';
  END IF;

  SELECT u.status INTO v_prior_status
    FROM public.users u
   WHERE u.id = v_target_user
   FOR UPDATE;

  IF v_prior_status = 'suspended' THEN
    v_action := 'noop';
    v_idempotent := TRUE;
  ELSE
    UPDATE public.users
       SET status = 'suspended'
     WHERE id = v_target_user;
    v_action := 'suspended';
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_target_org,
    'users.suspend', 'user', v_target_user,
    'suspend_user_v1', v_action,
    jsonb_strip_nulls(jsonb_build_object(
      'target_user_id', v_target_user,
      'prior_status', v_prior_status,
      'reason', v_reason,
      'idempotent_no_op', v_idempotent
    )),
    'suspend_user_v1', v_correlation_id
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_target_org, 'users.suspended', 'user', v_target_user,
    jsonb_strip_nulls(jsonb_build_object(
      'target_user_id', v_target_user,
      'prior_status', v_prior_status,
      'reason', v_reason,
      'idempotent_no_op', v_idempotent
    )),
    v_correlation_id, 'pending'
  );

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', true,
    'target_user_id', v_target_user,
    'status', 'suspended',
    'prior_status', v_prior_status,
    'action', v_action,
    'idempotent_no_op', v_idempotent,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  ));
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.suspend_user_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.suspend_user_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.reactivate_user_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_correlation_id UUID := gen_random_uuid();
  v_decision_id UUID := gen_random_uuid();
  v_target_user UUID := NULLIF(p_args->>'target_user_id', '')::uuid;
  v_reason TEXT := NULLIF(btrim(COALESCE(p_args->>'reason', '')), '');
  v_target_org UUID;
  v_prior_status TEXT;
  v_action TEXT;
  v_idempotent BOOLEAN := FALSE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'reactivate_user_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_target_org := request_guard.assert_account_manager_v1('reactivate_user_v1', v_target_user);

  SELECT u.status INTO v_prior_status
    FROM public.users u
   WHERE u.id = v_target_user
   FOR UPDATE;

  IF v_prior_status = 'active' THEN
    v_action := 'noop';
    v_idempotent := TRUE;
  ELSE
    UPDATE public.users
       SET status = 'active'
     WHERE id = v_target_user;
    v_action := 'reactivated';
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_target_org,
    'users.reactivate', 'user', v_target_user,
    'reactivate_user_v1', v_action,
    jsonb_strip_nulls(jsonb_build_object(
      'target_user_id', v_target_user,
      'prior_status', v_prior_status,
      'reason', v_reason,
      'idempotent_no_op', v_idempotent
    )),
    'reactivate_user_v1', v_correlation_id
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_target_org, 'users.reactivated', 'user', v_target_user,
    jsonb_strip_nulls(jsonb_build_object(
      'target_user_id', v_target_user,
      'prior_status', v_prior_status,
      'reason', v_reason,
      'idempotent_no_op', v_idempotent
    )),
    v_correlation_id, 'pending'
  );

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', true,
    'target_user_id', v_target_user,
    'status', 'active',
    'prior_status', v_prior_status,
    'action', v_action,
    'idempotent_no_op', v_idempotent,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  ));
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.reactivate_user_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reactivate_user_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_list_user_sessions_v1(p_target_user_id uuid DEFAULT NULL::uuid, p_limit integer DEFAULT 50)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_platform BOOLEAN := public.is_platform_user() IS TRUE;
  v_target_org UUID;
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
  v_claims JSONB := COALESCE(NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb, '{}'::jsonb);
  v_current_session_id TEXT := COALESCE(
    NULLIF(current_setting('request.jwt.claim.session_id', TRUE), ''),
    NULLIF(v_claims->>'session_id', '')
  );
  v_rows JSONB := '[]'::jsonb;
  v_total BIGINT := 0;
BEGIN
  IF v_scope_type = 'tenant' AND v_scope_id IS NULL THEN
    v_scope_id := public.current_user_org_id();
  END IF;

  PERFORM public.assert_capability_v1('users.read', v_scope_type, v_scope_id);

  IF p_target_user_id IS NULL THEN
    PERFORM public.assert_capability_v1('users.manage', v_scope_type, v_scope_id);
  ELSE
    SELECT u.organization_id
      INTO v_target_org
      FROM public.users u
     WHERE u.id = p_target_user_id;

    IF v_target_org IS NULL THEN
      RAISE EXCEPTION 'ui_list_user_sessions_v1 user % not found', p_target_user_id
        USING ERRCODE = '23503';
    END IF;

    IF NOT public.is_platform_user()
       AND COALESCE(v_scope_id, public.current_user_org_id()) IS DISTINCT FROM v_target_org THEN
      RAISE EXCEPTION 'ui_list_user_sessions_v1 target user % outside tenant scope', p_target_user_id
        USING ERRCODE = '42501';
    END IF;
  END IF;

  WITH visible_users AS (
    SELECT u.id, u.organization_id, u.email
      FROM public.users u
     WHERE (p_target_user_id IS NULL OR u.id = p_target_user_id)
       AND (
         v_platform
         OR COALESCE(v_scope_id, public.current_user_org_id()) = u.organization_id
       )
  ), visible_sessions AS (
    SELECT
      s.id::text AS id, s.user_id, u.organization_id, u.email AS user_email, s.user_agent, s.ip::text AS ip,
      s.aal::text AS aal, s.factor_id, s.created_at, s.updated_at,
      COALESCE(s.updated_at, s.created_at) AS last_seen_at, s.not_after,
      (s.id::text = v_current_session_id) AS is_current,
      ra.id AS revocation_audit_id,
      ra.status AS revocation_status,
      ra.reason AS revocation_reason,
      ra.created_at AS revocation_requested_at,
      ra.processed_at AS revocation_processed_at,
      ra.correlation_id AS revocation_correlation_id
    FROM auth.sessions s
    JOIN visible_users u ON u.id = s.user_id
    LEFT JOIN LATERAL (
      SELECT latest.*
        FROM public.revocation_audit latest
       WHERE latest.target_user_id = s.user_id
         -- Revoking all sessions says nothing about a session started later.
         AND (latest.session_id = s.id::text OR (latest.session_id IS NULL AND latest.created_at >= s.created_at))
       ORDER BY latest.created_at DESC
       LIMIT 1
    ) ra ON TRUE
    UNION ALL
    (
      -- A session revoked in the last hour is gone from auth.sessions but stays in the list as revoked.
      SELECT DISTINCT ON (ra.session_id)
        ra.session_id, ra.target_user_id, u.organization_id, u.email, NULL::text, NULL::text,
        NULL::text, NULL::uuid, NULL::timestamptz, ra.processed_at,
        ra.processed_at, NULL::timestamptz,
        (ra.session_id = v_current_session_id),
        ra.id, ra.status, ra.reason, ra.created_at, ra.processed_at, ra.correlation_id
      FROM public.revocation_audit ra
      JOIN visible_users u ON u.id = ra.target_user_id
      WHERE ra.status = 'completed'
        AND ra.session_id IS NOT NULL
        AND ra.created_at > now() - interval '1 hour'
        AND NOT EXISTS (
          SELECT 1 FROM auth.sessions s WHERE s.user_id = ra.target_user_id AND s.id::text = ra.session_id)
      ORDER BY ra.session_id, ra.created_at DESC
    )
  ), page AS (
    SELECT * FROM visible_sessions
     ORDER BY last_seen_at DESC NULLS LAST, created_at DESC NULLS LAST
     LIMIT v_limit
  )
  SELECT
    (SELECT count(*) FROM visible_sessions),
    COALESCE((SELECT jsonb_agg(to_jsonb(page) ORDER BY page.last_seen_at DESC, page.created_at DESC) FROM page), '[]'::jsonb)
    INTO v_total, v_rows;

  RETURN jsonb_build_object(
    'rows', v_rows,
    'total', v_total,
    'limit', v_limit,
    'offset', 0,
    'page', 0,
    'page_size', v_limit
  );
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.ui_list_user_sessions_v1(uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_list_user_sessions_v1(uuid, integer) TO authenticated, service_role;

-- Carry out the requests that were waiting. A tenant administrator's request for a platform user was never allowed.
WITH waiting AS (
  SELECT ra.id, ra.target_user_id, ra.session_id, ra.created_at,
         (target.access_scope_type <> 'platform' OR actor.access_scope_type = 'platform' OR actor.id = target.id) IS TRUE AS allowed
    FROM public.revocation_audit ra
    JOIN public.users target ON target.id = ra.target_user_id
    LEFT JOIN public.users actor ON actor.id = ra.revoked_by
   WHERE ra.status = 'pending'
), ended AS (
  DELETE FROM auth.sessions s
   USING waiting w
   WHERE w.allowed
     AND s.user_id = w.target_user_id
     AND (s.id::text = w.session_id OR (w.session_id IS NULL AND s.created_at <= w.created_at))
  RETURNING s.id
), listed AS (
  INSERT INTO request_guard.revoked_sessions (session_id, expires_at)
  SELECT DISTINCT e.id::text, now() + interval '8 days' FROM ended e
  ON CONFLICT (session_id) DO NOTHING
)
UPDATE public.revocation_audit ra
   SET status = CASE WHEN w.allowed THEN 'completed' ELSE 'failed' END,
       processed_at = now()
  FROM waiting w
 WHERE ra.id = w.id;

-- Extend the sealed executor receipt with only this trigger function.
DO $receipt$
DECLARE
  prior_seal text;
  prior_before jsonb;
  prior_after jsonb;
  added jsonb := jsonb_build_array(jsonb_build_object(
    'object_kind', 'function', 'object_id', 'request_guard.end_sessions_on_access_change_v1()'::regprocedure::oid,
    'privilege', 'EXECUTE', 'column_name', NULL));
  plan_delta jsonb;
  digest text;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  prior_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  IF prior_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || digest THEN
    RAISE EXCEPTION 'Executor plan receipt integrity mismatch';
  END IF;

  SELECT jsonb_agg(entry) INTO plan_delta FROM (
    SELECT to_jsonb(p) AS entry FROM public.ui_rpc_executor_privilege_plan_v1() AS p
    EXCEPT SELECT entry FROM executor_plan_before
  ) delta;
  IF plan_delta IS DISTINCT FROM added OR EXISTS (
    SELECT entry FROM executor_plan_before
    EXCEPT SELECT to_jsonb(p) FROM public.ui_rpc_executor_privilege_plan_v1() AS p
  ) THEN
    RAISE EXCEPTION 'Unexpected executor plan delta for session ending on access change';
  END IF;

  SELECT value INTO STRICT prior_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT prior_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  INSERT INTO public.marketplace_review_readback_state_v1(key, value) VALUES (
    'session_end_on_access_change_extension_v1',
    jsonb_build_object('predecessor_seal', prior_seal, 'plan_before', prior_before, 'plan_after', prior_after, 'added', added)
  );
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || added) AS plan(entry)
  ) WHERE key IN ('plan_before', 'plan_after');
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || digest);
END;
$receipt$;

COMMIT;
