BEGIN;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.assert_mobile_attestation_for_ingest_v1(
  p_rpc_name TEXT,
  p_organization_id UUID,
  p_user_id UUID,
  p_device_id UUID,
  p_resource_id UUID,
  p_metadata JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_rpc TEXT := lower(NULLIF(btrim(COALESCE(p_rpc_name, '')), ''));
  v_metadata JSONB := COALESCE(p_metadata, '{}'::jsonb);
  v_event_source TEXT := 'mobile';
  v_client_source TEXT := NULL;
  v_attestation JSONB := '{}'::jsonb;

  v_policy RECORD;
  v_policy_value JSONB := '{}'::jsonb;
  v_policy_settings_id UUID := NULL;
  v_policy_scope_type TEXT := NULL;
  v_policy_scope_id UUID := NULL;
  v_enabled BOOLEAN := FALSE;
  v_mode TEXT := 'off';
  v_allow_background_without_attestation BOOLEAN := FALSE;
  v_max_age_seconds INT := 300;
  v_enforce_rpcs TEXT[] := ARRAY[]::TEXT[];
  v_allowed_providers TEXT[] := ARRAY['android_play_integrity', 'ios_app_attest'];

  v_provider TEXT := NULL;
  v_device_platform TEXT;
  v_generated_at TIMESTAMPTZ := NULL;
  v_challenge_id UUID := NULL;
  v_challenge TEXT := NULL;

  v_has_integrity_token BOOLEAN := FALSE;
  v_has_key_id BOOLEAN := FALSE;
  v_has_assertion BOOLEAN := FALSE;
  v_has_attestation BOOLEAN := FALSE;

  v_passed BOOLEAN := TRUE;
  v_failure_reason TEXT := NULL;
  v_should_apply BOOLEAN := FALSE;
  v_challenge_consumed UUID := NULL;
BEGIN
  IF p_organization_id IS NULL OR p_user_id IS NULL THEN
    RETURN;
  END IF;
  IF v_rpc IS NULL THEN
    RETURN;
  END IF;

  IF jsonb_typeof(v_metadata) <> 'object' THEN
    v_metadata := '{}'::jsonb;
  END IF;

  -- "source" is treated as trusted only when canonicalized by trigger metadata rewrite.
  v_event_source := lower(NULLIF(btrim(COALESCE(v_metadata->>'__attestation_source', '')), ''));
  IF v_event_source NOT IN ('mobile', 'mobile_background') THEN
    v_event_source := 'mobile';
  END IF;

  v_client_source := lower(NULLIF(btrim(COALESCE(v_metadata->>'source', '')), ''));

  SELECT *
    INTO v_policy
    FROM public.resolve_mobile_attestation_policy(
      jsonb_strip_nulls(jsonb_build_object(
        'organization_id', p_organization_id,
        'user_id', p_user_id,
        'resource_id', p_resource_id
      ))
    )
    LIMIT 1;

  IF NOT FOUND OR v_policy.value IS NULL THEN
    RETURN;
  END IF;

  v_policy_settings_id := v_policy.settings_id;
  v_policy_scope_type := v_policy.scope_type;
  v_policy_scope_id := v_policy.scope_id;
  v_policy_value := COALESCE(v_policy.value, '{}'::jsonb);

  BEGIN
    v_enabled := COALESCE((v_policy_value->>'enabled')::BOOLEAN, FALSE);
  EXCEPTION WHEN others THEN
    v_enabled := FALSE;
  END;
  IF v_enabled IS DISTINCT FROM TRUE THEN
    RETURN;
  END IF;

  v_mode := lower(NULLIF(btrim(COALESCE(v_policy_value->>'mode', '')), ''));
  IF v_mode NOT IN ('off', 'monitor', 'enforce') THEN
    v_mode := 'monitor';
  END IF;
  IF v_mode = 'off' THEN
    RETURN;
  END IF;

  BEGIN
    v_allow_background_without_attestation := COALESCE(
      (v_policy_value->>'allow_background_without_attestation')::BOOLEAN,
      FALSE
    );
  EXCEPTION WHEN others THEN
    v_allow_background_without_attestation := FALSE;
  END;

  IF v_event_source = 'mobile_background'
     AND v_rpc = 'record_location_ping_v1'
     AND v_allow_background_without_attestation IS TRUE
  THEN
    RETURN;
  END IF;

  IF jsonb_typeof(v_policy_value->'enforce_rpcs') = 'array' THEN
    SELECT COALESCE(array_agg(lower(v.value)), ARRAY[]::TEXT[])
      INTO v_enforce_rpcs
      FROM (
        SELECT NULLIF(btrim(value), '') AS value
        FROM jsonb_array_elements_text(v_policy_value->'enforce_rpcs')
      ) AS v
      WHERE v.value IS NOT NULL;
  END IF;

  IF COALESCE(array_length(v_enforce_rpcs, 1), 0) > 0
     AND array_position(v_enforce_rpcs, v_rpc) IS NULL
  THEN
    RETURN;
  END IF;

  v_should_apply := TRUE;

  BEGIN
    v_max_age_seconds := COALESCE(NULLIF(v_policy_value->>'max_age_seconds', '')::INT, 300);
  EXCEPTION WHEN others THEN
    v_max_age_seconds := 300;
  END;
  v_max_age_seconds := GREATEST(30, LEAST(v_max_age_seconds, 86400));

  IF jsonb_typeof(v_policy_value->'allowed_providers') = 'array' THEN
    SELECT COALESCE(array_agg(lower(v.value)), ARRAY[]::TEXT[])
      INTO v_allowed_providers
      FROM (
        SELECT NULLIF(btrim(value), '') AS value
        FROM jsonb_array_elements_text(v_policy_value->'allowed_providers')
      ) AS v
      WHERE v.value IS NOT NULL;
    IF COALESCE(array_length(v_allowed_providers, 1), 0) = 0 THEN
      v_allowed_providers := ARRAY['android_play_integrity', 'ios_app_attest'];
    END IF;
  END IF;

  v_attestation := COALESCE(v_metadata->'attestation', '{}'::jsonb);
  IF jsonb_typeof(v_attestation) <> 'object' THEN
    v_attestation := '{}'::jsonb;
  END IF;

  IF v_should_apply THEN
    v_provider := lower(NULLIF(btrim(COALESCE(v_attestation->>'provider', '')), ''));
    IF v_provider IS NULL THEN
      v_passed := FALSE;
      v_failure_reason := 'missing_provider';
    END IF;
  END IF;

  IF v_passed IS TRUE AND array_position(v_allowed_providers, v_provider) IS NULL THEN
    v_passed := FALSE;
    v_failure_reason := 'provider_not_allowed';
  END IF;

  IF v_passed IS TRUE THEN
    BEGIN
      v_generated_at := NULLIF(btrim(COALESCE(v_attestation->>'generated_at', '')), '')::TIMESTAMPTZ;
    EXCEPTION WHEN others THEN
      v_generated_at := NULL;
    END;
    IF v_generated_at IS NULL THEN
      v_passed := FALSE;
      v_failure_reason := 'missing_generated_at';
    ELSIF (now() - v_generated_at) > make_interval(secs => v_max_age_seconds) THEN
      v_passed := FALSE;
      v_failure_reason := 'attestation_expired';
    END IF;
  END IF;

  IF v_passed IS TRUE THEN
    BEGIN
      v_challenge_id := NULLIF(btrim(COALESCE(v_attestation->>'challenge_id', '')), '')::UUID;
    EXCEPTION WHEN others THEN
      v_challenge_id := NULL;
    END;
    v_challenge := NULLIF(btrim(COALESCE(v_attestation->>'challenge', '')), '');
    IF v_challenge_id IS NULL OR v_challenge IS NULL THEN
      v_passed := FALSE;
      v_failure_reason := 'missing_challenge';
    END IF;
  END IF;

  IF v_mode = 'enforce' AND v_passed IS TRUE THEN
    IF pg_trigger_depth() > 0 AND v_rpc = 'register_user_device_v1'
       AND v_metadata->>'__attestation_registration_platform' = 'android' THEN
      v_device_platform := 'android';
    ELSE
      SELECT d.device_platform INTO v_device_platform
      FROM public.user_devices d
      WHERE d.id = p_device_id AND d.organization_id = p_organization_id AND d.user_id = p_user_id;
    END IF;

    IF v_device_platform IS NULL THEN
      v_passed := FALSE;
      v_failure_reason := 'device_platform_required';
    ELSIF v_provider IS DISTINCT FROM (CASE v_device_platform
      WHEN 'android' THEN 'android_play_integrity'
      WHEN 'ios' THEN 'ios_app_attest'
    END) THEN
      v_passed := FALSE;
      v_failure_reason := 'provider_platform_mismatch';
    END IF;
  END IF;

  IF v_passed IS TRUE AND v_provider = 'android_play_integrity' THEN
    v_has_integrity_token := NULLIF(btrim(COALESCE(v_attestation->>'integrity_token', '')), '') IS NOT NULL;
    IF v_mode = 'enforce' AND v_attestation ? 'integrity_token' THEN
      v_passed := FALSE;
      v_failure_reason := 'android_verification_required';
    ELSIF v_mode IS DISTINCT FROM 'enforce' AND v_has_integrity_token IS FALSE THEN
      v_passed := FALSE;
      v_failure_reason := 'missing_integrity_token';
    END IF;
  END IF;

  IF v_passed IS TRUE AND v_provider = 'ios_app_attest' THEN
    v_has_key_id := NULLIF(btrim(COALESCE(v_attestation->>'key_id', '')), '') IS NOT NULL;
    v_has_assertion := NULLIF(btrim(COALESCE(v_attestation->>'assertion', '')), '') IS NOT NULL;
    v_has_attestation := NULLIF(btrim(COALESCE(v_attestation->>'attestation', '')), '') IS NOT NULL;

    IF v_mode = 'enforce' THEN
      -- Until server-side Apple App Attest verification is implemented, fail closed in enforce
      -- mode for existing iOS devices rather than accepting unverified assertions.
      v_passed := FALSE;
      v_failure_reason := 'ios_verification_unavailable';
    ELSIF v_has_key_id IS FALSE THEN
      v_passed := FALSE;
      v_failure_reason := 'missing_key_id';
    ELSIF v_has_assertion IS FALSE AND v_has_attestation IS FALSE THEN
      v_passed := FALSE;
      v_failure_reason := 'missing_assertion';
    END IF;
  END IF;

  IF v_passed IS TRUE THEN
    UPDATE public.mobile_attestation_challenges c
       SET consumed_at = now(),
           consumed_by_rpc = v_rpc
     WHERE c.id = v_challenge_id
       AND c.organization_id = p_organization_id
       AND c.user_id = p_user_id
       AND (c.device_id IS NULL OR c.device_id = p_device_id)
       AND (c.rpc_name IS NULL OR c.rpc_name = v_rpc)
       AND (
         v_mode IS DISTINCT FROM 'enforce' OR v_provider <> 'android_play_integrity' OR (
           c.rpc_name = v_rpc
           AND c.android_policy_version_id = v_policy.settings_version_id
           AND c.android_request_at >= statement_timestamp() - make_interval(secs => v_max_age_seconds)
           AND c.expires_at > statement_timestamp()
         )
       )
       AND c.consumed_at IS NULL
       AND c.expires_at >= now()
       AND c.challenge_hash = encode(digest(v_challenge, 'sha256'), 'hex')
     RETURNING c.id INTO v_challenge_consumed;

    IF v_challenge_consumed IS NULL THEN
      v_passed := FALSE;
      v_failure_reason := 'challenge_invalid_or_replayed';
    END IF;
  END IF;

  INSERT INTO public.mobile_attestation_events (
    organization_id,
    user_id,
    device_id,
    resource_id,
    rpc_name,
    policy_settings_id,
    policy_scope_type,
    policy_scope_id,
    policy_mode,
    provider,
    passed,
    failure_reason,
    event_source,
    challenge_id,
    generated_at,
    metadata,
    created_at
  )
  VALUES (
    p_organization_id,
    p_user_id,
    p_device_id,
    p_resource_id,
    v_rpc,
    v_policy_settings_id,
    v_policy_scope_type,
    v_policy_scope_id,
    v_mode,
    v_provider,
    v_passed,
    v_failure_reason,
    v_event_source,
    v_challenge_id,
    v_generated_at,
    jsonb_strip_nulls(jsonb_build_object(
      'provider', v_provider,
      'challenge_id', v_challenge_id,
      'generated_at', v_generated_at,
      'has_integrity_token', v_has_integrity_token,
      'has_key_id', v_has_key_id,
      'has_assertion', v_has_assertion,
      'has_attestation', v_has_attestation,
      'trusted_source', v_event_source,
      'client_source', v_client_source
    )),
    now()
  );

  IF v_mode = 'enforce' AND v_passed IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'mobile attestation blocked by policy (rpc %, reason %)', v_rpc, COALESCE(v_failure_reason, 'unknown')
      USING ERRCODE = '42501';
  END IF;
END;
$function$;

COMMENT ON FUNCTION public.assert_mobile_attestation_for_ingest_v1(TEXT, UUID, UUID, UUID, UUID, JSONB)
  IS 'Internal helper used by ingest triggers to enforce/monitor mobile attestation according to mobile_attestation_policy.';

REVOKE ALL ON FUNCTION public.assert_mobile_attestation_for_ingest_v1(text, uuid, uuid, uuid, uuid, jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assert_mobile_attestation_for_ingest_v1(text, uuid, uuid, uuid, uuid, jsonb)
  TO authenticated, service_role;

COMMIT;
