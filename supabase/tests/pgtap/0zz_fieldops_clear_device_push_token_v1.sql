SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(10);

CREATE FUNCTION pg_temp.test_fieldops_clear_device_push_token()
RETURNS SETOF text
LANGUAGE plpgsql
AS $function$
DECLARE
  v_org uuid := gen_random_uuid();
  v_driver_a uuid := gen_random_uuid();
  v_driver_b uuid := gen_random_uuid();
  v_device_a uuid := gen_random_uuid();
  v_device_a2 uuid := gen_random_uuid();
  v_device_b uuid := gen_random_uuid();
  v_policy_id uuid;
  v_policy jsonb := jsonb_build_object(
    'enabled', TRUE,
    'mode', 'enforce',
    'max_age_seconds', 300,
    'allowed_providers', jsonb_build_array('android_play_integrity', 'ios_app_attest'),
    'enforce_rpcs', jsonb_build_array('register_user_device_v1')
  );
  v_hash_a text := encode(digest(gen_random_bytes(32), 'sha256'), 'hex');
  v_hash_a2 text := encode(digest(gen_random_bytes(32), 'sha256'), 'hex');
  v_hash_b text := encode(digest(gen_random_bytes(32), 'sha256'), 'hex');
  v_token text := 'ExponentPushToken[shared-phone-' || replace(gen_random_uuid()::text, '-', '') || ']';
  v_remaining_token text;
  v_fresh_token text;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Shared Phone Test', 'shared-phone-' || v_org);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, status)
  VALUES
    (v_driver_a, v_org, v_driver_a || '@example.com', 'Driver A', 'driver', 'tenant', 'active'),
    (v_driver_b, v_org, v_driver_b || '@example.com', 'Driver B', 'driver', 'tenant', 'active');
  INSERT INTO public.user_devices (id, organization_id, user_id, device_platform, device_identifier_sha256, push_token)
  VALUES (v_device_a, v_org, v_driver_a, 'android', v_hash_a, v_token);

  -- Turn on enforce mode to verify push-token clear still succeeds on sign-out without re-attestation.
  PERFORM public.upsert_settings_value_v1(
    'mobile_attestation_policy', 'tenant', v_org, v_policy, 1, 'Shared phone push token clear test'
  );
  UPDATE public.settings_versions
  SET value = v_policy,
      schema_version = 1,
      change_reason = 'Shared phone push token clear test',
      approved_by = v_driver_a,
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

  -- 1. Privilege boundary: anon cannot execute; authenticated can.
  RETURN NEXT ok(
    NOT has_function_privilege('anon', 'api.clear_user_device_push_token_v1(uuid,text)', 'EXECUTE')
    AND has_function_privilege('authenticated', 'api.clear_user_device_push_token_v1(uuid,text)', 'EXECUTE'),
    'authenticated can clear push tokens and anon cannot'
  );

  -- 2. Driver B cannot clear Driver A's push token using only device_id (no matching push_token).
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claim.sub', v_driver_b::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_driver_b)::text, true);
  RETURN NEXT is(
    api.clear_user_device_push_token_v1(v_device_a, NULL),
    0,
    'another user cannot clear a device push token with only device_id'
  );

  -- 3. Driver B cannot clear Driver A's push token using only push_token (no matching device_id).
  RETURN NEXT is(
    api.clear_user_device_push_token_v1(NULL, v_token),
    0,
    'another user cannot clear a device push token with only push_token'
  );

  -- 4. Driver A signing out online clears their own push_token even under enforce policy.
  PERFORM set_config('request.jwt.claim.sub', v_driver_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_driver_a)::text, true);
  RETURN NEXT is(
    api.clear_user_device_push_token_v1(v_device_a, NULL),
    1,
    'driver A clears own device push token on online sign-out even under enforce policy'
  );

  SET LOCAL ROLE postgres;
  SELECT push_token INTO v_remaining_token FROM public.user_devices WHERE id = v_device_a;
  RETURN NEXT is(v_remaining_token, NULL::text, 'driver A row has NULL push_token after online sign-out');

  -- 5. Offline sign-out -> Driver B signs in online & registers first -> delayed clear (v_device_a, v_token)
  --    clears ONLY Driver A's old row and keeps Driver B's fresh token intact (even under enforce).
  UPDATE public.settings SET cached_value = '{"enabled":false,"mode":"off"}'::jsonb
  WHERE category = 'mobile_attestation_policy' AND scope_id = v_org;
  UPDATE public.user_devices SET push_token = v_token WHERE id = v_device_a;
  INSERT INTO public.user_devices (id, organization_id, user_id, device_platform, device_identifier_sha256, push_token)
  VALUES (v_device_b, v_org, v_driver_b, 'android', v_hash_b, v_token);
  UPDATE public.settings SET cached_value = v_policy
  WHERE category = 'mobile_attestation_policy' AND scope_id = v_org;

  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', v_driver_b::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_driver_b)::text, true);
  RETURN NEXT is(
    api.clear_user_device_push_token_v1(v_device_a, v_token),
    1,
    'queued shared-phone (device_id, push_token) pair clears prior driver push token on reconnect under enforce'
  );

  SET LOCAL ROLE postgres;
  SELECT push_token INTO v_fresh_token FROM public.user_devices WHERE id = v_device_b;
  RETURN NEXT is(
    v_fresh_token,
    v_token,
    'delayed clear in Driver B session does not erase Driver B fresh push token'
  );

  -- 6. Offline sign-out -> Driver A signs back in on a new device row -> delayed clear (v_device_a, v_token)
  --    clears ONLY old row v_device_a and keeps Driver A new row v_device_a2 intact.
  UPDATE public.settings SET cached_value = '{"enabled":false,"mode":"off"}'::jsonb
  WHERE category = 'mobile_attestation_policy' AND scope_id = v_org;
  UPDATE public.user_devices SET push_token = v_token WHERE id = v_device_a;
  INSERT INTO public.user_devices (id, organization_id, user_id, device_platform, device_identifier_sha256, push_token)
  VALUES (v_device_a2, v_org, v_driver_a, 'android', v_hash_a2, v_token);
  UPDATE public.settings SET cached_value = v_policy
  WHERE category = 'mobile_attestation_policy' AND scope_id = v_org;

  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', v_driver_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_driver_a)::text, true);
  RETURN NEXT is(
    api.clear_user_device_push_token_v1(v_device_a, v_token),
    1,
    'delayed clear in Driver A next session clears only the old device row'
  );

  SET LOCAL ROLE postgres;
  SELECT push_token INTO v_fresh_token FROM public.user_devices WHERE id = v_device_a2;
  RETURN NEXT is(
    v_fresh_token,
    v_token,
    'delayed clear in Driver A next session does not erase Driver A new device row push token'
  );

  -- 7. Defense in depth: Driver B registering the same push_token detaches it from Driver A.
  UPDATE public.settings SET cached_value = '{"enabled":false,"mode":"off"}'::jsonb
  WHERE category = 'mobile_attestation_policy' AND scope_id = v_org;
  UPDATE public.user_devices SET push_token = v_token WHERE id = v_device_a;

  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', v_driver_b::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_driver_b)::text, true);
  PERFORM public.register_user_device_v1(jsonb_build_object(
    'device_platform', 'android',
    'device_identifier_sha256', v_hash_b,
    'push_token', v_token
  ));

  SET LOCAL ROLE postgres;
  SELECT push_token INTO v_remaining_token FROM public.user_devices WHERE id = v_device_a;
  RETURN NEXT is(
    v_remaining_token,
    NULL::text,
    'register_user_device_v1 strips push_token from prior driver row on the same phone'
  );

  EXECUTE 'RESET ROLE';
END;
$function$;

SELECT * FROM pg_temp.test_fieldops_clear_device_push_token();
SELECT * FROM finish();
ROLLBACK;
