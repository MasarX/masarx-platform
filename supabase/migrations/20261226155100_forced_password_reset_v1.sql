-- "Force password reset" recorded a request that nothing carried out: no email was sent and the person stayed signed in.
--
--   * force_password_reset_v1 now ends all sessions of the person and records the request. The address comes from the
--     sign-in account; the caller can no longer name another one. One request a minute and five an hour per person.
--   * The Edge Function user-password-reset calls it with the operator's token, sends the recovery email and reports
--     the result to complete_password_reset_v1. When the email was accepted, the old password stops working and any
--     session opened with it in the meantime ends. When it was not, the old password stays, so nobody is locked out.
--
-- The signature and grants of force_password_reset_v1 stay, so the prior release keeps working. complete_password_reset_v1
-- is for service_role only.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.force_password_reset_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_correlation_id_uuid UUID := gen_random_uuid();
  v_correlation_id TEXT := v_correlation_id_uuid::text;
  v_decision_id UUID := gen_random_uuid();
  v_target_user UUID := NULLIF(p_args->>'target_user_id', '')::uuid;
  v_email TEXT;
  v_reason TEXT := NULLIF(btrim(COALESCE(p_args->>'reason', '')), '');
  v_target_org UUID;
  v_target_status TEXT;
  v_recent INTEGER;
  v_hourly INTEGER;
  v_ended INTEGER;
  v_intent_id UUID;
BEGIN
  IF v_user_id IS NULL THEN RAISE EXCEPTION 'force_password_reset_v1 requires authenticated user' USING ERRCODE = '42501'; END IF;
  v_target_org := request_guard.assert_account_manager_v1('force_password_reset_v1', v_target_user);

  -- The lock makes concurrent requests for one person count each other.
  SELECT u.status INTO v_target_status FROM public.users u WHERE u.id = v_target_user FOR UPDATE;
  IF v_target_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'force_password_reset_v1 requires an active user' USING ERRCODE = '22023';
  END IF;
  -- The address the person signs in with. The caller cannot choose where the link goes.
  SELECT NULLIF(btrim(a.email), '') INTO v_email FROM auth.users a WHERE a.id = v_target_user;
  IF v_email IS NULL THEN RAISE EXCEPTION 'force_password_reset_v1 cannot resolve target email' USING ERRCODE = '23502'; END IF;

  SELECT count(*) FILTER (WHERE i.status <> 'failed' AND i.created_at > now() - interval '1 minute'), count(*)
    INTO v_recent, v_hourly
    FROM public.password_reset_intents i
   WHERE i.target_user_id = v_target_user AND i.created_at > now() - interval '1 hour';
  IF v_recent > 0 OR v_hourly >= 5 THEN
    RAISE EXCEPTION 'password_reset_rate_limited' USING ERRCODE = 'PT429';
  END IF;

  v_ended := request_guard.end_user_sessions_v1(v_target_user);

  INSERT INTO public.password_reset_intents (
    organization_id, target_user_id, email, reason, requested_by, status, correlation_id, decision_log_id
  ) VALUES (
    v_target_org, v_target_user, v_email, v_reason, v_user_id, 'pending', v_correlation_id_uuid::text, v_decision_id
  ) RETURNING id INTO v_intent_id;
  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_target_org,
    'users.force_password_reset', 'user', v_target_user,
    'force_password_reset_v1', 'pending',
    jsonb_strip_nulls(jsonb_build_object('target_user_id', v_target_user, 'email', v_email, 'reason', v_reason, 'password_reset_intent_id', v_intent_id, 'sessions_ended', v_ended)),
    'force_password_reset_v1', v_correlation_id_uuid
  );
  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_target_org, 'users.password_reset_requested', 'user', v_target_user,
    jsonb_strip_nulls(jsonb_build_object('password_reset_intent_id', v_intent_id, 'target_user_id', v_target_user, 'email', v_email, 'reason', v_reason)),
    v_correlation_id_uuid, 'pending'
  );
  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', true, 'password_reset_intent_id', v_intent_id, 'target_user_id', v_target_user,
    'email', v_email, 'status', 'pending', 'sessions_ended', v_ended,
    'correlation_id', v_correlation_id, 'settings_resolution_id', v_decision_id
  ));
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.force_password_reset_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.force_password_reset_v1(jsonb) TO anon, authenticated, service_role;

CREATE FUNCTION public.complete_password_reset_v1(p_intent_id uuid, p_email_sent boolean, p_error_code text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_intent public.password_reset_intents%ROWTYPE;
BEGIN
  UPDATE public.password_reset_intents
     SET status = CASE WHEN p_email_sent THEN 'completed' ELSE 'failed' END,
         processed_at = now()
   WHERE id = p_intent_id AND status = 'pending'
  RETURNING * INTO v_intent;
  IF v_intent.id IS NULL THEN
    RAISE EXCEPTION 'complete_password_reset_v1 has no waiting request %', p_intent_id USING ERRCODE = '23503';
  END IF;

  IF p_email_sent THEN
    -- Auth reads an empty hash as "no password". The recovery link in the email stays valid.
    UPDATE auth.users SET encrypted_password = '', updated_at = now() WHERE id = v_intent.target_user_id;
    PERFORM request_guard.end_user_sessions_v1(v_intent.target_user_id);
  END IF;

  UPDATE public.decision_log
     SET decision_outcome = v_intent.status,
         decision_inputs = decision_inputs || jsonb_strip_nulls(jsonb_build_object(
           'email_sent', p_email_sent, 'error_code', left(p_error_code, 100)))
   WHERE id = v_intent.decision_log_id;

  RETURN jsonb_build_object('ok', true, 'password_reset_intent_id', v_intent.id, 'status', v_intent.status);
END;
$function$;
REVOKE ALL ON FUNCTION public.complete_password_reset_v1(uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_password_reset_v1(uuid, boolean, text) TO service_role;

CREATE FUNCTION api.complete_password_reset_v1(p_intent_id uuid, p_email_sent boolean, p_error_code text DEFAULT NULL)
RETURNS jsonb
LANGUAGE sql
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT public.complete_password_reset_v1(p_intent_id, p_email_sent, p_error_code);
$function$;
REVOKE ALL ON FUNCTION api.complete_password_reset_v1(uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.complete_password_reset_v1(uuid, boolean, text) TO service_role;

-- No email was ever sent for the requests still waiting. Say so instead of sending them now.
UPDATE public.password_reset_intents SET status = 'failed', processed_at = now() WHERE status = 'pending';

COMMIT;
