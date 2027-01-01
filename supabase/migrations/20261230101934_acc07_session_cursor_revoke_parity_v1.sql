-- ACC-07 session readiness
-- Adds an explicit audited revoke-all contract, deterministic cursor pagination,
-- and the same bounded-expiry/revocation predicate to Storage and Realtime.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS revoked_sessions_expires_at_idx
  ON request_guard.revoked_sessions (expires_at);

CREATE OR REPLACE FUNCTION request_guard.session_access_allowed_v1()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_claims jsonb := COALESCE(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
  v_role text := COALESCE(v_claims->>'role', current_setting('request.jwt.claim.role', true), '');
  v_session_id text := NULLIF(COALESCE(v_claims->>'session_id', current_setting('request.jwt.claim.session_id', true)), '');
  v_exp text := v_claims->>'exp';
BEGIN
  IF v_role <> 'authenticated' OR v_session_id IS NULL
     OR v_exp IS NULL OR v_exp !~ '^[0-9]{1,12}$' THEN
    RETURN false;
  END IF;
  RETURN v_exp::bigint > extract(epoch FROM statement_timestamp())
     AND NOT request_guard.session_revoked_v1(v_session_id);
END;
$function$;
REVOKE EXECUTE ON FUNCTION request_guard.session_access_allowed_v1() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION request_guard.session_access_allowed_v1() TO authenticated;

DO $policies$
BEGIN
  IF to_regclass('storage.objects') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS session_revocation_parity_storage ON storage.objects';
    EXECUTE 'CREATE POLICY session_revocation_parity_storage ON storage.objects AS RESTRICTIVE FOR ALL TO authenticated, ui_rpc_executor USING (request_guard.session_access_allowed_v1()) WITH CHECK (request_guard.session_access_allowed_v1())';
  END IF;
  IF to_regclass('realtime.messages') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS session_revocation_parity_realtime ON realtime.messages';
    EXECUTE 'CREATE POLICY session_revocation_parity_realtime ON realtime.messages AS RESTRICTIVE FOR ALL TO authenticated, ui_rpc_executor USING (request_guard.session_access_allowed_v1()) WITH CHECK (request_guard.session_access_allowed_v1())';
  END IF;
  -- Only grant the executor privileges required by the registry's dependency walk.
  IF EXISTS (SELECT 1 FROM public.ui_rpc_executor_privilege_plan_v1()
             WHERE object_kind = 'function' AND privilege = 'EXECUTE'
               AND object_id = 'request_guard.session_access_allowed_v1()'::regprocedure) THEN
    GRANT EXECUTE ON FUNCTION request_guard.session_access_allowed_v1() TO ui_rpc_executor;
  END IF;
END;
$policies$;

CREATE OR REPLACE FUNCTION public.revoke_all_sessions_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_target_user_id uuid := NULLIF(btrim(COALESCE(p_args->>'target_user_id', '')), '')::uuid;
  v_reason text := NULLIF(btrim(COALESCE(p_args->>'reason', '')), '');
  v_result jsonb;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'revoke_all_sessions_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  IF v_target_user_id IS NULL THEN
    RAISE EXCEPTION 'revoke_all_sessions_v1 requires target_user_id' USING ERRCODE = '23502';
  END IF;
  PERFORM request_guard.assert_account_manager_v1('revoke_all_sessions_v1', v_target_user_id);
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'revoke_all_sessions_v1 requires reason' USING ERRCODE = '23502';
  END IF;
  v_result := public.revoke_session_v1(jsonb_build_object(
    'target_user_id', v_target_user_id,
    'reason', v_reason
  ));
  RETURN v_result || jsonb_build_object('action', 'revoke_all_sessions_v1');
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.revoke_all_sessions_v1(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.revoke_all_sessions_v1(jsonb) TO authenticated;
COMMENT ON FUNCTION public.revoke_all_sessions_v1(jsonb) IS
  'Admin-only explicit revoke-all contract. Delegates to revoke_session_v1 so tenant checks and audit evidence remain canonical.';

CREATE OR REPLACE FUNCTION api.revoke_all_sessions_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE sql
SECURITY INVOKER
SET search_path TO 'api', 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT public.revoke_all_sessions_v1($1);
$function$;
REVOKE EXECUTE ON FUNCTION api.revoke_all_sessions_v1(jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.revoke_all_sessions_v1(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.ui_list_user_sessions_v1(
  p_target_user_id uuid,
  p_limit integer,
  p_cursor text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope_type text := public.current_user_scope_type();
  v_scope_id uuid := public.current_user_scope_id();
  v_platform boolean := public.is_platform_user() IS TRUE;
  v_claims jsonb := COALESCE(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
  v_current_session_id text := COALESCE(
    NULLIF(current_setting('request.jwt.claim.session_id', true), ''),
    NULLIF(v_claims->>'session_id', '')
  );
  v_target_org uuid;
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 100);
  v_cursor jsonb;
  v_seen timestamptz;
  v_created timestamptz;
  v_id text;
  v_rows jsonb := '[]'::jsonb;
  v_total bigint := 0;
  v_has_more boolean := false;
  v_next_cursor text := null;
BEGIN
  IF v_scope_type = 'tenant' AND v_scope_id IS NULL THEN v_scope_id := public.current_user_org_id(); END IF;
  PERFORM public.assert_capability_v1('users.read', v_scope_type, v_scope_id);
  IF p_target_user_id IS NULL THEN
    PERFORM public.assert_capability_v1('users.manage', v_scope_type, v_scope_id);
  ELSE
    SELECT organization_id INTO v_target_org FROM public.users WHERE id = p_target_user_id;
    IF v_target_org IS NULL THEN
      RAISE EXCEPTION 'ui_list_user_sessions_v1 user % not found', p_target_user_id USING ERRCODE = '23503';
    END IF;
    IF NOT v_platform AND coalesce(v_scope_id, public.current_user_org_id()) IS DISTINCT FROM v_target_org THEN
      RAISE EXCEPTION 'ui_list_user_sessions_v1 target user % outside tenant scope', p_target_user_id USING ERRCODE = '42501';
    END IF;
  END IF;
  IF nullif(btrim(p_cursor), '') IS NOT NULL THEN
    BEGIN
      v_cursor := convert_from(decode(p_cursor, 'base64'), 'UTF8')::jsonb;
      v_seen := (v_cursor->>'last_seen_at')::timestamptz;
      v_created := (v_cursor->>'created_at')::timestamptz;
      v_id := nullif(v_cursor->>'id', '');
      IF v_seen IS NULL OR v_created IS NULL OR v_id IS NULL
         OR NOT isfinite(v_seen) OR NOT isfinite(v_created) THEN
        RAISE EXCEPTION 'cursor fields missing';
      END IF;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'ui_list_user_sessions_v1 cursor is invalid' USING ERRCODE = '22023';
    END;
  END IF;

  WITH visible_users AS (
    SELECT u.id, u.organization_id, u.email
      FROM public.users u
     WHERE (p_target_user_id IS NULL OR u.id = p_target_user_id)
       AND (v_platform OR coalesce(v_scope_id, public.current_user_org_id()) = u.organization_id)
  ), visible_sessions AS (
    SELECT s.id::text AS id, s.user_id, u.organization_id, u.email AS user_email,
           s.user_agent, s.ip::text AS ip, s.aal::text AS aal, s.factor_id,
           coalesce(s.created_at, s.updated_at, 'epoch'::timestamptz) AS created_at,
           s.updated_at, coalesce(s.updated_at, s.created_at, 'epoch'::timestamptz) AS last_seen_at,
           s.not_after, (s.id::text = v_current_session_id) AS is_current,
           ra.id AS revocation_audit_id, ra.status AS revocation_status, ra.reason AS revocation_reason,
           ra.created_at AS revocation_requested_at, ra.processed_at AS revocation_processed_at,
           ra.correlation_id AS revocation_correlation_id
      FROM auth.sessions s JOIN visible_users u ON u.id = s.user_id
      LEFT JOIN LATERAL (
        SELECT latest.* FROM public.revocation_audit latest
         WHERE latest.target_user_id = s.user_id
           AND latest.organization_id = u.organization_id
           AND (latest.session_id = s.id::text OR (latest.session_id IS NULL AND latest.created_at >= s.created_at))
         ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1
      ) ra ON true
    UNION ALL
    (SELECT DISTINCT ON (ra.session_id) ra.session_id, ra.target_user_id, u.organization_id, u.email,
           NULL::text, NULL::text, NULL::text, NULL::uuid, ra.created_at, ra.processed_at,
           coalesce(ra.processed_at, ra.created_at), NULL::timestamptz, ra.session_id = v_current_session_id, ra.id, ra.status, ra.reason,
           ra.created_at, ra.processed_at, ra.correlation_id
      FROM public.revocation_audit ra
      JOIN visible_users u ON u.id = ra.target_user_id AND u.organization_id = ra.organization_id
     WHERE ra.status = 'completed' AND ra.session_id IS NOT NULL
       AND ra.created_at > statement_timestamp() - interval '1 hour'
       AND NOT EXISTS (SELECT 1 FROM auth.sessions s WHERE s.user_id = ra.target_user_id AND s.id::text = ra.session_id)
     ORDER BY ra.session_id, ra.created_at DESC, ra.id DESC)
  ), page AS (
    SELECT * FROM visible_sessions
     WHERE v_cursor IS NULL OR (last_seen_at, created_at, id) < (v_seen, v_created, v_id)
     ORDER BY last_seen_at DESC, created_at DESC, id DESC LIMIT v_limit + 1
  )
  SELECT (SELECT count(*) FROM visible_sessions),
         coalesce(jsonb_agg(to_jsonb(page) ORDER BY last_seen_at DESC, created_at DESC, id DESC), '[]'::jsonb)
    INTO v_total, v_rows FROM page;

  v_has_more := jsonb_array_length(v_rows) > v_limit;
  IF v_has_more THEN
    v_rows := v_rows - v_limit;
    v_cursor := v_rows->-1;
    v_next_cursor := replace(encode(convert_to(jsonb_build_object(
      'last_seen_at', v_cursor->'last_seen_at', 'created_at', v_cursor->'created_at',
      'id', v_cursor->'id')::text, 'UTF8'), 'base64'), E'\n', '');
  END IF;
  RETURN jsonb_build_object('rows', v_rows, 'total', v_total, 'limit', v_limit, 'offset', 0, 'page', 0,
    'page_size', v_limit, 'has_more', v_has_more, 'next_cursor', v_next_cursor);
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.ui_list_user_sessions_v1(uuid, integer, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.ui_list_user_sessions_v1(uuid, integer, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.ui_list_user_sessions_v1(
  p_target_user_id uuid DEFAULT NULL::uuid,
  p_limit integer DEFAULT 50
)
RETURNS jsonb
LANGUAGE sql
SECURITY INVOKER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT public.ui_list_user_sessions_v1($1, $2, NULL::text);
$function$;

REVOKE EXECUTE ON FUNCTION public.ui_list_user_sessions_v1(uuid, integer) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.ui_list_user_sessions_v1(uuid, integer) TO authenticated;

CREATE OR REPLACE FUNCTION api.ui_list_user_sessions_v1(p_target_user_id uuid, p_limit integer, p_cursor text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'api', 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.ui_list_user_sessions_v1($1, $2, $3); $function$;
REVOKE EXECUTE ON FUNCTION api.ui_list_user_sessions_v1(uuid, integer) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.ui_list_user_sessions_v1(uuid, integer) TO authenticated;
REVOKE EXECUTE ON FUNCTION api.ui_list_user_sessions_v1(uuid, integer, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.ui_list_user_sessions_v1(uuid, integer, text) TO authenticated;

COMMIT;
