-- Invite someone whose email already has a login that was never used.
--
-- Anyone can type another person's email into a sign-in form that creates logins. The login that leaves behind
-- made tenant_user_invite_mailbox_issue_v1 answer support_only, so the real owner of the mailbox could not be
-- invited. A login with no membership that was never confirmed and never signed in is now handled as a new
-- account. The invitation still needs its mailbox token and a new password, which replaces any password the
-- stranger chose. If the login is confirmed or signed in before the token is used, the token is refused.
-- An expired, unaccepted invitation no longer blocks the next one for such a login.
--
-- Grants: the mailbox functions keep theirs (issue: service_role; claim and accept: authenticated,
-- service_role). The new helper is granted to nobody. The previous release keeps working: signatures and
-- answers are unchanged and the new column has a default.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.tenant_user_invite_requests
  ADD COLUMN IF NOT EXISTS auth_adopted_by_invite BOOLEAN NOT NULL DEFAULT FALSE;
COMMENT ON COLUMN public.tenant_user_invite_requests.auth_adopted_by_invite IS
  'The invitation uses a login that already existed but was never confirmed or signed in. Private: never returned to the inviter.';

UPDATE public.audit_redaction_rules
SET columns = array_append(columns, 'auth_adopted_by_invite'), updated_at = now()
WHERE table_schema = 'public' AND table_name = 'tenant_user_invite_requests'
  AND NOT ('auth_adopted_by_invite' = ANY (columns));

CREATE OR REPLACE FUNCTION public.tenant_user_invite_login_unused_v1(p_auth_user_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM auth.users u
    WHERE u.id = p_auth_user_id AND u.is_anonymous IS FALSE
      AND u.email_confirmed_at IS NULL AND u.phone_confirmed_at IS NULL AND u.last_sign_in_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM auth.sessions WHERE user_id = p_auth_user_id)
    AND NOT EXISTS (SELECT 1 FROM auth.identities WHERE user_id = p_auth_user_id AND provider <> 'email')
    AND NOT EXISTS (SELECT 1 FROM auth.mfa_factors WHERE user_id = p_auth_user_id);
$function$;
REVOKE ALL ON FUNCTION public.tenant_user_invite_login_unused_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_mailbox_issue_v1(p_request_id uuid, p_token_hash text, p_created_auth_user_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE v_row public.tenant_user_invite_requests%ROWTYPE; v_auth auth.users%ROWTYPE; v_mode TEXT := 'support_only'; v_adopted BOOLEAN := FALSE;
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'tenant_user_invite:mailbox_reporter_required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_row FROM public.tenant_user_invite_requests WHERE id = p_request_id;
  IF v_row.id IS NULL OR p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'tenant_user_invite:invalid_mailbox_request' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('tenant_user_invite:' || v_row.email, 0));
  SELECT * INTO v_row FROM public.tenant_user_invite_requests WHERE id = p_request_id FOR UPDATE;
  IF v_row.provider_state <> 'unknown' OR v_row.dispatched_at IS NULL OR v_row.mailbox_token_hash IS NOT NULL THEN
    RAISE EXCEPTION 'tenant_user_invite:mailbox_already_issued_or_unavailable' USING ERRCODE = '55000';
  END IF;
  IF v_row.mailbox_support_only THEN
    RETURN jsonb_build_object('acceptance_mode', 'support_only', 'email', v_row.email);
  END IF;
  SELECT * INTO v_auth FROM auth.users WHERE lower(email) = v_row.email FOR UPDATE;
  IF v_auth.id IS NOT NULL AND v_auth.is_anonymous IS FALSE
     AND (SELECT count(*) FROM auth.users WHERE lower(email) = v_row.email) = 1
     AND (v_row.auth_user_id IS NULL OR v_row.auth_user_id = v_auth.id) THEN
    IF p_created_auth_user_id = v_auth.id AND v_row.auth_user_id IS NULL
       AND v_auth.email_confirmed_at IS NOT NULL AND COALESCE(v_auth.encrypted_password, '') <> ''
       AND NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_auth.id OR lower(email) = v_row.email)
       AND NOT EXISTS (SELECT 1 FROM public.tenant_user_invite_requests
         WHERE auth_user_id = v_auth.id AND auth_created_by_invite) THEN
      v_mode := 'new_account';
    ELSIF p_created_auth_user_id IS NULL AND EXISTS (SELECT 1 FROM public.users
      WHERE id = v_auth.id AND lower(email) = v_row.email AND status = 'active'
        AND organization_id = v_row.organization_id) THEN
      v_mode := 'active_member';
    ELSIF p_created_auth_user_id IS NULL AND public.tenant_user_invite_login_unused_v1(v_auth.id)
       AND NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_auth.id OR lower(email) = v_row.email)
       AND NOT EXISTS (SELECT 1 FROM public.tenant_user_invite_requests
         WHERE auth_user_id = v_auth.id AND auth_created_by_invite
           AND (mailbox_accepted_at IS NOT NULL OR mailbox_expires_at > clock_timestamp())) THEN
      -- Anyone could have typed this address into a sign-in form. The login has proved nothing, so it is
      -- treated as a new account: the mailbox token and a new password are still required.
      UPDATE public.tenant_user_invite_requests SET auth_created_by_invite = FALSE, updated_at = now()
        WHERE auth_user_id = v_auth.id AND auth_created_by_invite AND id <> p_request_id;
      v_mode := 'new_account';
      v_adopted := TRUE;
    END IF;
  END IF;
  -- Orphans and unsupported foreign memberships are neutral, never recovery authority.
  IF v_mode = 'support_only' THEN
    UPDATE public.tenant_user_invite_requests SET mailbox_support_only = TRUE, updated_at = now() WHERE id = p_request_id;
    RETURN jsonb_build_object('acceptance_mode', v_mode, 'email', v_row.email);
  END IF;
  UPDATE public.tenant_user_invite_requests SET auth_user_id = v_auth.id,
    auth_created_by_invite = (v_mode = 'new_account'), auth_adopted_by_invite = v_adopted, mailbox_token_hash = p_token_hash,
    mailbox_expires_at = clock_timestamp() + interval '1 hour', updated_at = now() WHERE id = p_request_id;
  RETURN jsonb_build_object('acceptance_mode', v_mode, 'auth_user_id', v_auth.id, 'email', v_row.email);
END;
$function$;

REVOKE ALL ON FUNCTION public.tenant_user_invite_mailbox_issue_v1(uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_mailbox_issue_v1(uuid, text, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_mailbox_claim_v1(p_request_id uuid, p_token_hash text, p_new_password text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE v_row public.tenant_user_invite_requests%ROWTYPE; v_auth auth.users%ROWTYPE; v_session TEXT;
BEGIN
  SELECT * INTO v_row FROM public.tenant_user_invite_requests WHERE id = p_request_id;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite:mailbox_token_invalid' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('tenant_user_invite:' || v_row.email, 0));
  SELECT * INTO v_row FROM public.tenant_user_invite_requests WHERE id = p_request_id FOR UPDATE;
  IF p_token_hash IS NULL OR p_token_hash IS DISTINCT FROM v_row.mailbox_token_hash
     OR v_row.mailbox_expires_at IS NULL OR v_row.mailbox_expires_at <= clock_timestamp()
     OR v_row.mailbox_claimed_at IS NOT NULL OR v_row.mailbox_accepted_at IS NOT NULL
     OR v_row.provider_state NOT IN ('accepted', 'unknown') THEN
    RAISE EXCEPTION 'tenant_user_invite:mailbox_token_invalid' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_auth FROM auth.users WHERE id = v_row.auth_user_id AND lower(email) = v_row.email FOR UPDATE;
  IF v_auth.id IS NULL OR v_auth.is_anonymous IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'tenant_user_invite:mailbox_token_invalid' USING ERRCODE = '42501';
  END IF;
  -- An adopted login that was confirmed or signed in after the invitation was sent is no longer unused.
  IF v_row.auth_adopted_by_invite AND NOT (v_row.auth_created_by_invite
       AND public.tenant_user_invite_login_unused_v1(v_auth.id)) THEN
    RAISE EXCEPTION 'tenant_user_invite:mailbox_token_invalid' USING ERRCODE = '42501';
  END IF;
  IF v_row.auth_created_by_invite THEN
    IF auth.role() IS DISTINCT FROM 'service_role' OR EXISTS (SELECT 1 FROM public.users WHERE id = v_auth.id) THEN
      RAISE EXCEPTION 'tenant_user_invite:mailbox_token_invalid' USING ERRCODE = '42501';
    END IF;
    IF p_new_password IS NULL OR length(p_new_password) < 12 OR octet_length(p_new_password) > 72 THEN
      RAISE EXCEPTION 'tenant_user_invite:new_password_required' USING ERRCODE = '22023';
    END IF;
  ELSE
    IF auth.role() IS DISTINCT FROM 'authenticated' OR auth.uid() IS DISTINCT FROM v_auth.id THEN
      RAISE EXCEPTION 'tenant_user_invite:recipient_session_required' USING ERRCODE = '42501';
    END IF;
    v_session := auth.jwt()->>'session_id';
    IF v_session IS NULL OR v_session !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'tenant_user_invite:recipient_session_required' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM auth.sessions WHERE id = v_session::uuid AND user_id = v_auth.id)
       OR NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_auth.id AND lower(email) = v_row.email
         AND organization_id = v_row.organization_id AND status = 'active') THEN
      RAISE EXCEPTION 'tenant_user_invite:recipient_session_required' USING ERRCODE = '42501';
    END IF;
  END IF;
  UPDATE public.tenant_user_invite_requests SET mailbox_claimed_at = clock_timestamp(),
    password_fingerprint = CASE WHEN auth_created_by_invite
      THEN encode(extensions.digest(COALESCE(v_auth.encrypted_password, ''), 'sha256'), 'hex') END,
    updated_at = now() WHERE id = p_request_id;
  RETURN jsonb_build_object('acceptance_mode', CASE WHEN v_row.auth_created_by_invite THEN 'new_account' ELSE 'active_member' END,
    'email', v_row.email, 'auth_user_id', v_auth.id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_mailbox_accept_v1(p_request_id uuid, p_token_hash text, p_new_password text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE v_row public.tenant_user_invite_requests%ROWTYPE; v_auth auth.users%ROWTYPE; v_session TEXT;
BEGIN
  SELECT * INTO v_row FROM public.tenant_user_invite_requests WHERE id = p_request_id FOR UPDATE;
  IF v_row.id IS NULL OR p_token_hash IS NULL OR p_token_hash IS DISTINCT FROM v_row.mailbox_token_hash
     OR v_row.mailbox_expires_at IS NULL OR v_row.mailbox_expires_at <= clock_timestamp()
     OR v_row.mailbox_claimed_at IS NULL OR v_row.mailbox_accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'tenant_user_invite:mailbox_token_invalid' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_auth FROM auth.users WHERE id = v_row.auth_user_id AND lower(email) = v_row.email FOR UPDATE;
  IF v_auth.id IS NULL OR v_auth.is_anonymous IS DISTINCT FROM FALSE THEN
    RAISE EXCEPTION 'tenant_user_invite:mailbox_token_invalid' USING ERRCODE = '42501';
  END IF;
  IF v_row.auth_adopted_by_invite AND (NOT v_row.auth_created_by_invite
       OR EXISTS (SELECT 1 FROM auth.sessions WHERE user_id = v_auth.id)) THEN
    RAISE EXCEPTION 'tenant_user_invite:mailbox_token_invalid' USING ERRCODE = '42501';
  END IF;
  IF v_row.auth_created_by_invite THEN
    IF auth.role() IS DISTINCT FROM 'service_role' OR EXISTS (SELECT 1 FROM public.users WHERE id = v_auth.id)
       OR v_auth.email_confirmed_at IS NULL OR p_new_password IS NULL OR length(p_new_password) < 12
       OR octet_length(p_new_password) > 72
       OR COALESCE(v_auth.encrypted_password, '') !~ '^\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$'
       OR v_row.password_fingerprint IS NULL
       OR encode(extensions.digest(v_auth.encrypted_password, 'sha256'), 'hex') = v_row.password_fingerprint THEN
      RAISE EXCEPTION 'tenant_user_invite:new_account_password_required' USING ERRCODE = '42501';
    END IF;
    IF extensions.crypt(p_new_password, v_auth.encrypted_password) <> v_auth.encrypted_password THEN
      RAISE EXCEPTION 'tenant_user_invite:new_account_password_required' USING ERRCODE = '42501';
    END IF;
  ELSE
    IF auth.role() IS DISTINCT FROM 'authenticated' OR auth.uid() IS DISTINCT FROM v_auth.id THEN
      RAISE EXCEPTION 'tenant_user_invite:recipient_session_required' USING ERRCODE = '42501';
    END IF;
    v_session := auth.jwt()->>'session_id';
    IF v_session IS NULL OR v_session !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'tenant_user_invite:recipient_session_required' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM auth.sessions WHERE id = v_session::uuid AND user_id = v_auth.id)
       OR NOT EXISTS (SELECT 1 FROM public.users WHERE id = v_auth.id AND lower(email) = v_row.email
         AND organization_id = v_row.organization_id AND status = 'active') THEN
      RAISE EXCEPTION 'tenant_user_invite:recipient_session_required' USING ERRCODE = '42501';
    END IF;
  END IF;
  UPDATE public.tenant_user_invite_requests SET mailbox_accepted_at = clock_timestamp(),
    password_fingerprint = CASE WHEN auth_created_by_invite
      THEN encode(extensions.digest(COALESCE(v_auth.encrypted_password, ''), 'sha256'), 'hex') END,
    updated_at = now() WHERE id = p_request_id;
  RETURN jsonb_build_object('accepted', TRUE);
END;
$function$;

REVOKE ALL ON FUNCTION public.tenant_user_invite_mailbox_claim_v1(uuid, text, text),
  public.tenant_user_invite_mailbox_accept_v1(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_mailbox_claim_v1(uuid, text, text),
  public.tenant_user_invite_mailbox_accept_v1(uuid, text, text) TO authenticated, service_role;

COMMIT;
