BEGIN;
SET LOCAL lock_timeout = '30s';

-- Confirm the installed predecessor before replacing its body.
DO $preflight$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc
    WHERE oid = 'public.submit_fieldops_auth_otp_v1(text,text,uuid)'::regprocedure
      AND prosecdef
      AND proconfig = ARRAY['search_path=public, extensions, pg_temp']
      AND encode(sha256(convert_to(replace(prosrc, E'\r\n', E'\n'), 'UTF8')), 'hex')
          = '7525789f691082338af9dd0459120dc55faa1d63b1b867d7e52f9bfb39ef8ee1'
  ) THEN
    RAISE EXCEPTION 'Unexpected installed FieldOps sign-in verifier definition';
  END IF;
END;
$preflight$;

CREATE OR REPLACE FUNCTION public.submit_fieldops_auth_otp_v1(
  p_employee_id TEXT,
  p_otp TEXT,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_employee TEXT := NULLIF(btrim(COALESCE(p_employee_id, '')), '');
  v_otp TEXT := NULLIF(btrim(COALESCE(p_otp, '')), '');
  v_org UUID;
  v_replay_context JSONB;
  v_existing UUID;
  v_decision_id UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_auth_otp_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_auth_otp_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF v_employee IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_auth_otp_v1 requires employee_id' USING ERRCODE = '22023';
  END IF;
  IF v_otp IS NOT NULL AND v_otp !~ '^[0-9]{6}$' THEN
    RAISE EXCEPTION 'submit_fieldops_auth_otp_v1: otp must be 6 digits' USING ERRCODE = '22023';
  END IF;

  IF public.verify_fieldops_otp_v1(v_employee, v_otp) IS NOT TRUE THEN
    RAISE EXCEPTION 'submit_fieldops_auth_otp_v1: invalid otp' USING ERRCODE = '28000';
  END IF;

  v_org := public.current_user_org_id();
  v_replay_context := jsonb_build_object(
    'employee_id', v_employee,
    'auth_session_sha256', encode(sha256(convert_to(NULLIF(auth.jwt()->>'session_id', ''), 'UTF8')), 'hex'),
    'verifier_passed', TRUE
  );

  IF v_org IS NOT NULL THEN
    -- Serialize authenticated retries so they share one decision row.
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'fieldops_auth_otp:' || v_org::text || ':' || p_idempotency_key::text, 0
    ));

    SELECT d.id INTO v_existing
      FROM public.decision_log AS d
     WHERE d.organization_id = v_org
       AND d.decision_category = 'fieldops_auth_otp'
       AND d.correlation_id = p_idempotency_key
       AND d.resource_type = 'auth_session'
       AND d.resource_id = v_user_id
       AND d.decision_outcome = 'authenticated'
       AND d.decision_inputs @> v_replay_context
     ORDER BY d.timestamp DESC
     LIMIT 1;

    IF v_existing IS NOT NULL THEN
      RETURN jsonb_build_object(
        'decision_log_id', v_existing,
        'ok', TRUE,
        'state', 'replayed',
        'employee_id', v_employee
      );
    END IF;
  END IF;

  v_decision_id := public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'fieldops_auth_otp',
    p_resource_type := 'auth_session',
    p_resource_id := v_user_id,
    p_decision_point := 'verify_otp',
    p_decision_outcome := 'authenticated',
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id := p_idempotency_key,
    p_decision_inputs := v_replay_context || jsonb_build_object(
      'otp_present', TRUE,
      'actor_user_id', v_user_id
    ),
    p_decision_reason := 'verify_fieldops_otp_v1 returned TRUE',
    p_settings_resolution_id := NULL
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', 'authenticated',
    'employee_id', v_employee
  );
END;
$function$;

COMMENT ON FUNCTION public.submit_fieldops_auth_otp_v1(TEXT, TEXT, UUID) IS
  'Verifies the FieldOps sign-in code on every request. Replays a decision for the same organization, caller, session, employee and request key.';

REVOKE ALL ON FUNCTION public.submit_fieldops_auth_otp_v1(TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_auth_otp_v1(TEXT, TEXT, UUID) TO authenticated, service_role;

COMMIT;
