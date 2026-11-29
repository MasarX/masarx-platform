SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(1);

CREATE FUNCTION pg_temp.test_fieldops_android_integrity_boundary()
RETURNS SETOF text
LANGUAGE plpgsql
AS $function$
DECLARE
  v_org uuid := gen_random_uuid();
  v_driver uuid := gen_random_uuid();
  v_policy_id uuid := gen_random_uuid();
  v_challenge record;
  v_policy jsonb := jsonb_build_object(
    'enabled', TRUE, 'mode', 'enforce',
    'enforce_rpcs', jsonb_build_array('register_user_device_v1')
  );
  v_envelope jsonb;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Mobile Integrity Test', 'integrity-test-' || v_org);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, status)
  VALUES (v_driver, v_org, v_driver || '@example.com', 'Test Driver', 'driver', 'tenant', 'active');
  INSERT INTO public.settings_versions (id, category, scope_type, scope_id, version, value,
    schema_version, change_reason, approved_by, approved_at)
  VALUES (v_policy_id, 'mobile_attestation_policy', 'tenant', v_org, 1, v_policy,
    1, 'Mobile integrity test', v_driver, now());
  INSERT INTO public.settings (category, scope_type, scope_id, settings_version_id, cached_value)
  VALUES ('mobile_attestation_policy', 'tenant', v_org, v_policy_id, v_policy);

  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_driver)::text, true);
  SELECT * INTO STRICT v_challenge FROM api.issue_mobile_attestation_challenge_v1(
    jsonb_build_object('rpc_name', 'register_user_device_v1')
  );
  v_envelope := jsonb_build_object('attestation', jsonb_build_object(
    'provider', 'android_play_integrity', 'challenge_id', v_challenge.challenge_id,
    'challenge', v_challenge.challenge, 'generated_at', now(),
    'integrity_token', encode(gen_random_bytes(32), 'hex')
  ));
  RETURN NEXT throws_ok(
    format('SELECT public.assert_mobile_attestation_for_ingest_v1(%L, %L, %L, NULL, NULL, %L)',
      'register_user_device_v1', v_org, v_driver, v_envelope),
    '42501', NULL, 'Android ingest requires a verified integrity result'
  );
  EXECUTE 'RESET ROLE';
END;
$function$;

SELECT * FROM pg_temp.test_fieldops_android_integrity_boundary();
SELECT * FROM finish();
ROLLBACK;
