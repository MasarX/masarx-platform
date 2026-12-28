SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(7);

CREATE FUNCTION pg_temp.test_fieldops_ios_attestation_fail_closed()
RETURNS SETOF text
LANGUAGE plpgsql
AS $function$
DECLARE
  v_org uuid := gen_random_uuid();
  v_driver uuid := gen_random_uuid();
  v_device_id uuid := gen_random_uuid();
  v_policy_id uuid;
  v_challenge record;
  v_policy jsonb := jsonb_build_object(
    'enabled', TRUE,
    'mode', 'enforce',
    'max_age_seconds', 300,
    'allowed_providers', jsonb_build_array('android_play_integrity', 'ios_app_attest'),
    'enforce_rpcs', jsonb_build_array('record_scan_event_v1')
  );
  v_envelope jsonb;
  v_hash text := encode(digest(gen_random_bytes(32), 'sha256'), 'hex');
  v_consumed timestamptz;
  v_monitor_events integer;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'iOS Attestation Test', 'ios-attest-test-' || v_org);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, status)
  VALUES (v_driver, v_org, v_driver || '@example.com', 'Test iOS Driver', 'driver', 'tenant', 'active');
  INSERT INTO public.user_devices (id, organization_id, user_id, device_platform, device_identifier_sha256)
  VALUES (v_device_id, v_org, v_driver, 'ios', v_hash);

  -- The scan function asks for tasks.complete before it writes.
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['driver'], v_driver);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT v_org, v_driver, r.id, v_driver FROM public.rbac_roles r WHERE r.organization_id = v_org AND r.key = 'driver'
  ON CONFLICT DO NOTHING;

  PERFORM public.upsert_settings_value_v1(
    'mobile_attestation_policy', 'tenant', v_org, v_policy, 1, 'iOS attestation fail-closed test'
  );
  UPDATE public.settings_versions
  SET value = v_policy,
      schema_version = 1,
      change_reason = 'iOS attestation fail-closed test',
      approved_by = v_driver,
      approved_at = now(),
      effective_from = COALESCE(effective_from, now())
  WHERE category = 'mobile_attestation_policy'
    AND scope_type = 'tenant'
    AND scope_id = v_org
    AND effective_until IS NULL
  RETURNING id INTO STRICT v_policy_id;
  UPDATE public.settings
  SET settings_version_id = v_policy_id, cached_value = v_policy, last_updated = now()
  WHERE category = 'mobile_attestation_policy' AND scope_type = 'tenant' AND scope_id = v_org;

  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_driver)::text, true);

  SELECT * INTO STRICT v_challenge
  FROM api.issue_mobile_attestation_challenge_v1('{"rpc_name":"record_scan_event_v1"}'::jsonb);

  v_envelope := jsonb_build_object('attestation', jsonb_build_object(
    'provider', 'ios_app_attest',
    'challenge_id', v_challenge.challenge_id,
    'challenge', v_challenge.challenge,
    'generated_at', now(),
    'key_id', encode(gen_random_bytes(16), 'hex'),
    'assertion', encode(gen_random_bytes(32), 'hex')
  ));
  RETURN NEXT throws_ok(
    format('SELECT public.assert_mobile_attestation_for_ingest_v1(%L, %L, %L, %L, NULL, %L)',
      'record_scan_event_v1', v_org, v_driver, v_device_id, v_envelope),
    '42501',
    'mobile attestation blocked by policy (rpc record_scan_event_v1, reason ios_verification_unavailable)',
    'existing iOS device assertion is refused in enforce mode until server verifier exists'
  );

  v_envelope := jsonb_build_object('attestation', jsonb_build_object(
    'provider', 'ios_app_attest',
    'challenge_id', v_challenge.challenge_id,
    'challenge', v_challenge.challenge,
    'generated_at', now(),
    'key_id', encode(gen_random_bytes(16), 'hex'),
    'attestation', encode(gen_random_bytes(32), 'hex')
  ));
  RETURN NEXT throws_ok(
    format('SELECT public.assert_mobile_attestation_for_ingest_v1(%L, %L, %L, %L, NULL, %L)',
      'record_scan_event_v1', v_org, v_driver, v_device_id, v_envelope),
    '42501',
    'mobile attestation blocked by policy (rpc record_scan_event_v1, reason ios_verification_unavailable)',
    'existing iOS device attestation object is also refused in enforce mode'
  );
  RETURN NEXT throws_ok(
    format('SELECT * FROM api.record_scan_event_v1(%L::jsonb)', jsonb_build_object(
      'idempotency_key', 'ios-attest-' || v_device_id,
      'scan_type', 'pickup',
      'barcode', 'IOS-ATTEST',
      'device_id', v_device_id,
      'metadata', v_envelope
    )),
    '42501',
    'mobile attestation blocked by policy (rpc record_scan_event_v1, reason ios_verification_unavailable)',
    'a scan from a registered iOS device is refused in enforce mode'
  );

  SET LOCAL ROLE postgres;
  SELECT consumed_at INTO v_consumed
  FROM public.mobile_attestation_challenges
  WHERE id = v_challenge.challenge_id;
  RETURN NEXT is(v_consumed, NULL::timestamptz, 'refused enforce-mode iOS check does not consume challenge');

  -- Monitor mode continues to record events without blocking iOS drivers.
  UPDATE public.settings
  SET cached_value = v_policy || jsonb_build_object('mode', 'monitor')
  WHERE category = 'mobile_attestation_policy' AND scope_id = v_org;
  UPDATE public.settings_versions
  SET value = v_policy || jsonb_build_object('mode', 'monitor')
  WHERE id = v_policy_id;

  SET LOCAL ROLE authenticated;
  RETURN NEXT lives_ok(
    format('SELECT public.assert_mobile_attestation_for_ingest_v1(%L, %L, %L, %L, NULL, %L)',
      'record_scan_event_v1', v_org, v_driver, v_device_id, v_envelope),
    'monitor mode allows iOS ingest while logging telemetry'
  );

  SET LOCAL ROLE postgres;
  SELECT count(*)::integer INTO v_monitor_events
  FROM public.mobile_attestation_events
  WHERE organization_id = v_org AND device_id = v_device_id AND policy_mode = 'monitor';
  RETURN NEXT ok(v_monitor_events >= 1, 'monitor mode records a mobile_attestation_events row');

  -- Off mode bypasses enforcement cleanly.
  UPDATE public.settings
  SET cached_value = '{"enabled":false,"mode":"off"}'::jsonb
  WHERE category = 'mobile_attestation_policy' AND scope_id = v_org;

  SET LOCAL ROLE authenticated;
  RETURN NEXT lives_ok(
    format('SELECT public.assert_mobile_attestation_for_ingest_v1(%L, %L, %L, %L, NULL, %L)',
      'record_scan_event_v1', v_org, v_driver, v_device_id, '{}'::jsonb),
    'off mode allows iOS ingest without attestation'
  );

  EXECUTE 'RESET ROLE';
END;
$function$;

SELECT * FROM pg_temp.test_fieldops_ios_attestation_fail_closed();
SELECT * FROM finish();
ROLLBACK;
