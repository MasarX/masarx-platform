CREATE FUNCTION pg_temp.android_integrity_policy_fixture()
RETURNS jsonb LANGUAGE sql
AS $function$
  SELECT '{"android_play_integrity":{
    "package_name":"example.fieldops.test",
    "app_recognition_verdict":"PLAY_RECOGNIZED",
    "device_recognition_verdict":"MEETS_DEVICE_INTEGRITY",
    "require_licensed":true,
    "max_requests_per_minute_per_user":30
  }}'::jsonb;
$function$;

CREATE FUNCTION pg_temp.android_integrity_verdict_fixture(p_challenge text)
RETURNS jsonb LANGUAGE sql
AS $function$
  SELECT jsonb_build_object(
    'request_package', 'example.fieldops.test', 'app_package', 'example.fieldops.test',
    'request_hash', encode(digest(p_challenge, 'sha256'), 'hex'),
    'timestamp_ms', floor(extract(epoch FROM now()) * 1000)::bigint::text,
    'app_verdict', 'PLAY_RECOGNIZED', 'device_verdicts', jsonb_build_array('MEETS_DEVICE_INTEGRITY'),
    'licensing_verdict', 'LICENSED'
  );
$function$;

CREATE FUNCTION pg_temp.verify_android_integrity_fixture(
  p_challenge_id uuid, p_challenge text, p_user_id uuid
)
RETURNS void LANGUAGE plpgsql
AS $function$
DECLARE
  v_user name := current_user;
  v_hash text := encode(digest(gen_random_bytes(32), 'sha256'), 'hex');
BEGIN
  SET LOCAL ROLE service_role;
  IF api.begin_android_play_integrity_v1(p_challenge_id, p_user_id, p_challenge, v_hash)->>'status'
    IS DISTINCT FROM 'verify' THEN
    RAISE EXCEPTION 'Android test fixture reservation failed';
  END IF;
  IF NOT api.finish_android_play_integrity_v1(
    p_challenge_id, p_user_id, v_hash, pg_temp.android_integrity_verdict_fixture(p_challenge)
  ) THEN
    RAISE EXCEPTION 'Android test fixture verification failed';
  END IF;
  EXECUTE format('SET LOCAL ROLE %I', v_user);
END;
$function$;
