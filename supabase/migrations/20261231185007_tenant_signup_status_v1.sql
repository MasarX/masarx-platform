-- The existing service-only, retention-managed access ledger keeps receipts for
-- at least two days. Bind a token digest to the public attempt reference.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION api.tenant_signup_status_issue_v1(p_request_id uuid, p_digest text, p_ip_hash text, p_owner_digest text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  IF p_request_id IS NULL OR coalesce(p_owner_digest, '') !~ '^[0-9a-f]{64}$'
     OR coalesce(p_digest, '') !~ '^[0-9a-f]{64}$' OR coalesce(p_ip_hash, '') !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid_receipt';
  END IF;
  RETURN public.public_tracking_log_event_v1('tenant_signup_receipt', p_ip_hash, p_digest, 'issued',
    p_metadata => jsonb_build_object('reference', p_request_id, 'owner_digest', p_owner_digest));
END;
$function$;

CREATE FUNCTION api.tenant_signup_status_v1(
  p_receipt_id uuid, p_request_id uuid, p_digest text, p_ip_hash text,
  p_auth_user_id uuid, p_owner_digest text
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_rate record;
  v_status text;
  v_owner_digest text;
BEGIN
  IF coalesce(p_ip_hash, '') !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'invalid_request'));
  END IF;
  SELECT * INTO STRICT v_rate FROM public.public_tracking_rate_limit_state_v1(
    public.tenant_signup_policy_v1(), 'tenant_signup_status', p_ip_hash);
  IF v_rate.recent_requests >= v_rate.max_requests THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'rate_limited'));
  END IF;
  PERFORM public.public_tracking_log_event_v1('tenant_signup_status', p_ip_hash, NULL, 'attempt');

  SELECT metadata->>'owner_digest' INTO v_owner_digest FROM public.public_tracking_access_events
     WHERE id = p_receipt_id AND action_name = 'tenant_signup_receipt'
       AND metadata->>'reference' = p_request_id::text
       AND reference_hash = p_digest AND created_at > public.workflow_now() - interval '48 hours';
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'invalid_receipt'));
  END IF;

  -- A duplicate has its own attempt UUID. Never follow its metadata to the original.
  -- Unverified or unrelated sessions take the same path without touching the signup.
  IF p_auth_user_id IS NOT NULL AND v_owner_digest = p_owner_digest THEN
    SELECT r.status INTO v_status
    FROM public.tenant_signup_requests r
    JOIN auth.users u ON u.id = p_auth_user_id AND lower(u.email) = lower(r.email)
    WHERE r.id = p_request_id AND u.email_confirmed_at IS NOT NULL
      AND u.is_anonymous IS FALSE AND u.deleted_at IS NULL
      AND (r.approved_auth_user_id = u.id OR (r.approved_auth_user_id IS NULL AND r.status <> 'approved'));
  END IF;
  RETURN jsonb_build_object('ok', true, 'status', coalesce(v_status, 'pending'));
END;
$function$;

REVOKE ALL ON FUNCTION api.tenant_signup_status_issue_v1(uuid, text, text, text),
  api.tenant_signup_status_v1(uuid, uuid, text, text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.tenant_signup_status_issue_v1(uuid, text, text, text),
  api.tenant_signup_status_v1(uuid, uuid, text, text, uuid, text) TO service_role;
COMMIT;
