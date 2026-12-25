SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(25);
\ir ../helpers/android_play_integrity_fixture.psql

CREATE FUNCTION pg_temp.test_fieldops_android_integrity_boundary()
RETURNS SETOF text
LANGUAGE plpgsql
AS $function$
DECLARE
  v_org uuid := gen_random_uuid();
  v_driver uuid := gen_random_uuid();
  v_other_driver uuid := gen_random_uuid();
  v_device_id uuid := gen_random_uuid();
  v_policy_id uuid;
  v_challenge record;
  v_policy jsonb := jsonb_build_object(
    'enabled', TRUE, 'mode', 'enforce', 'max_age_seconds', 300,
    'enforce_rpcs', jsonb_build_array('register_user_device_v1')
  ) || pg_temp.android_integrity_policy_fixture();
  v_envelope jsonb;
  v_check text;
  v_hash text := encode(digest(gen_random_bytes(32), 'sha256'), 'hex');
  v_case record;
  v_challenge_refusal constant text :=
    'mobile attestation blocked by policy (rpc register_user_device_v1, reason challenge_invalid_or_replayed)';
  v_issue constant text := $sql$SELECT * FROM api.issue_mobile_attestation_challenge_v1(
    '{"rpc_name":"register_user_device_v1"}'
  )$sql$;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Mobile Integrity Test', 'integrity-test-' || v_org);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, status)
  VALUES (v_driver, v_org, v_driver || '@example.com', 'Test Driver', 'driver', 'tenant', 'active'),
    (v_other_driver, v_org, v_other_driver || '@example.com', 'Other Driver', 'driver', 'tenant', 'active');
  INSERT INTO public.user_devices (id, organization_id, user_id, device_platform, device_identifier_sha256)
  VALUES (v_device_id, v_org, v_driver, 'android', v_hash);
  PERFORM public.upsert_settings_value_v1(
    'mobile_attestation_policy', 'tenant', v_org, v_policy, 2, 'Mobile integrity test');
  UPDATE public.settings_versions
  SET value = v_policy, schema_version = 2, change_reason = 'Mobile integrity test',
    approved_by = v_driver, approved_at = now(), effective_from = COALESCE(effective_from, now())
  WHERE category = 'mobile_attestation_policy' AND scope_type = 'tenant' AND scope_id = v_org
    AND effective_until IS NULL
  RETURNING id INTO STRICT v_policy_id;
  UPDATE public.settings
  SET settings_version_id = v_policy_id, cached_value = v_policy, last_updated = now()
  WHERE category = 'mobile_attestation_policy' AND scope_type = 'tenant' AND scope_id = v_org;

  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_driver)::text, true);
  EXECUTE v_issue INTO STRICT v_challenge;
  v_envelope := jsonb_build_object('attestation', jsonb_build_object(
    'provider', 'android_play_integrity', 'challenge_id', v_challenge.challenge_id,
    'challenge', v_challenge.challenge, 'generated_at', now(),
    'integrity_token', encode(gen_random_bytes(32), 'hex')
  ));
  RETURN NEXT throws_ok(
    format('SELECT public.assert_mobile_attestation_for_ingest_v1(%L, %L, %L, %L, NULL, %L)',
      'register_user_device_v1', v_org, v_driver, v_device_id, v_envelope),
    '42501', 'mobile attestation blocked by policy (rpc register_user_device_v1, reason android_verification_required)',
    'Android ingest requires a verified integrity result'
  );
  v_envelope := jsonb_build_object('attestation', jsonb_build_object(
    'provider', 'ios_app_attest', 'challenge_id', v_challenge.challenge_id,
    'challenge', v_challenge.challenge, 'generated_at', now(),
    'key_id', encode(gen_random_bytes(16), 'hex'), 'assertion', encode(gen_random_bytes(32), 'hex')
  ));
  RETURN NEXT throws_ok(
    format('SELECT public.assert_mobile_attestation_for_ingest_v1(%L, %L, %L, %L, NULL, %L)',
      'register_user_device_v1', v_org, v_driver, v_device_id, v_envelope),
    '42501', 'mobile attestation blocked by policy (rpc register_user_device_v1, reason provider_platform_mismatch)',
    'a registered Android device cannot use ios_app_attest'
  );

  RETURN NEXT ok(
    has_function_privilege('service_role', 'api.begin_android_play_integrity_v1(uuid,uuid,text,text)', 'EXECUTE')
    AND has_function_privilege('service_role', 'api.finish_android_play_integrity_v1(uuid,uuid,text,jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.begin_android_play_integrity_v1(uuid,uuid,text,text)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.finish_android_play_integrity_v1(uuid,uuid,text,jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'api.begin_android_play_integrity_v1(uuid,uuid,text,text)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'api.finish_android_play_integrity_v1(uuid,uuid,text,jsonb)', 'EXECUTE'),
    'only the service role can reserve and record Android verification'
  );
  SET LOCAL ROLE service_role;
  RETURN NEXT is(api.begin_android_play_integrity_v1(v_challenge.challenge_id, v_other_driver, v_challenge.challenge, v_hash)->>'status',
    'refused', 'another driver cannot reserve the challenge');

  FOR v_case IN SELECT * FROM (VALUES
    ('request package', jsonb_build_object('request_package', 'example.other.app')),
    ('app package', jsonb_build_object('app_package', 'example.other.app')),
    ('request binding', jsonb_build_object('request_hash', encode(gen_random_bytes(32), 'hex'))),
    ('freshness', jsonb_build_object('timestamp_ms', floor(extract(epoch FROM now() - interval '1 hour') * 1000)::bigint::text)),
    ('app threshold', jsonb_build_object('app_verdict', 'UNRECOGNIZED_VERSION')),
    ('device threshold', jsonb_build_object('device_verdicts', jsonb_build_array('MEETS_BASIC_INTEGRITY'))),
    ('licensing threshold', jsonb_build_object('licensing_verdict', 'UNLICENSED'))
  ) AS cases(label, overrides)
  LOOP
    SET LOCAL ROLE authenticated;
    EXECUTE v_issue INTO STRICT v_challenge;
    SET LOCAL ROLE service_role;
    IF api.begin_android_play_integrity_v1(v_challenge.challenge_id, v_driver, v_challenge.challenge, v_hash)->>'status'
       IS DISTINCT FROM 'verify' THEN
      RAISE EXCEPTION 'Android verification case did not reserve its challenge';
    END IF;
    RETURN NEXT is(api.finish_android_play_integrity_v1(
      v_challenge.challenge_id, v_driver, v_hash,
      pg_temp.android_integrity_verdict_fixture(v_challenge.challenge) || v_case.overrides
    ), FALSE, v_case.label || ' cannot record verification');
    SET LOCAL ROLE authenticated;
    v_envelope := jsonb_build_object('attestation', jsonb_build_object(
      'provider', 'android_play_integrity', 'challenge_id', v_challenge.challenge_id,
      'challenge', v_challenge.challenge, 'generated_at', now()
    ));
    v_check := format('SELECT public.assert_mobile_attestation_for_ingest_v1(%L, %L, %L, %L, NULL, %L)',
      'register_user_device_v1', v_org, v_driver, v_device_id, v_envelope);
    RETURN NEXT throws_ok(v_check, '42501', v_challenge_refusal, v_case.label || ' blocks Android ingest');
  END LOOP;

  EXECUTE v_issue INTO STRICT v_challenge;
  SET LOCAL ROLE postgres;
  UPDATE public.mobile_attestation_challenges SET issued_at = now() - interval '2 minutes',
    expires_at = now() - interval '1 minute' WHERE id = v_challenge.challenge_id;
  SET LOCAL ROLE service_role;
  RETURN NEXT is(api.begin_android_play_integrity_v1(v_challenge.challenge_id, v_driver, v_challenge.challenge, v_hash)->>'status',
    'refused', 'expired challenge cannot be reserved');

  SET LOCAL ROLE authenticated;
  EXECUTE v_issue INTO STRICT v_challenge;
  SET LOCAL ROLE service_role;
  IF api.begin_android_play_integrity_v1(v_challenge.challenge_id, v_driver, v_challenge.challenge, v_hash)->>'status'
     IS DISTINCT FROM 'verify' THEN
    RAISE EXCEPTION 'Android verification positive case did not reserve its challenge';
  END IF;
  RETURN NEXT is(api.finish_android_play_integrity_v1(
    v_challenge.challenge_id, v_driver, v_hash, pg_temp.android_integrity_verdict_fixture(v_challenge.challenge)
  ), TRUE, 'the owner can record an eligible verdict');
  RETURN NEXT is(api.begin_android_play_integrity_v1(v_challenge.challenge_id, v_driver, v_challenge.challenge, v_hash)->>'status',
    'verified', 'same-token verification repeats without a new reservation');

  SET LOCAL ROLE authenticated;
  v_envelope := jsonb_build_object('attestation', jsonb_build_object(
    'provider', 'android_play_integrity', 'challenge_id', v_challenge.challenge_id,
    'challenge', v_challenge.challenge, 'generated_at', now()
  ));
  RETURN NEXT throws_ok(
    format('SELECT public.assert_mobile_attestation_for_ingest_v1(%L, %L, %L, NULL, NULL, %L)',
      'register_user_device_v1', v_org, v_driver, v_envelope),
    '42501', 'mobile attestation blocked by policy (rpc register_user_device_v1, reason device_platform_required)',
    'a verified result requires a registered device platform'
  );
  v_check := format('SELECT public.assert_mobile_attestation_for_ingest_v1(%L, %L, %L, %L, NULL, %L)',
    'register_user_device_v1', v_org, v_driver, v_device_id, v_envelope);
  RETURN NEXT lives_ok(v_check, 'verified Android result passes ingest');
  RETURN NEXT throws_ok(v_check, '42501', v_challenge_refusal, 'verified result is single use');

  SET LOCAL ROLE postgres;
  UPDATE public.settings SET cached_value = '{"enabled":false,"mode":"off"}'
    WHERE category = 'mobile_attestation_policy' AND scope_id = v_org;
  SET LOCAL ROLE authenticated;
  RETURN NEXT lives_ok(v_check, 'ingest with enforcement off requires no verification');
  EXECUTE 'RESET ROLE';
END;
$function$;

SELECT * FROM pg_temp.test_fieldops_android_integrity_boundary();
SELECT * FROM finish();
ROLLBACK;
