BEGIN;
SET LOCAL lock_timeout = '30s';

INSERT INTO public.schema_registry (category, version, schema, description, examples, is_active)
SELECT category, 2,
  jsonb_set(schema, '{properties,android_play_integrity}', '{
    "type": "object",
    "additionalProperties": false,
    "required": ["package_name", "app_recognition_verdict", "device_recognition_verdict", "require_licensed", "max_requests_per_minute_per_user"],
    "properties": {
      "package_name": {"type": "string", "pattern": "^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+$", "maxLength": 255},
      "app_recognition_verdict": {"const": "PLAY_RECOGNIZED"},
      "device_recognition_verdict": {"enum": ["MEETS_BASIC_INTEGRITY", "MEETS_DEVICE_INTEGRITY", "MEETS_STRONG_INTEGRITY"]},
      "require_licensed": {"type": "boolean"},
      "max_requests_per_minute_per_user": {"type": "integer", "minimum": 1, "maximum": 60}
    }
  }'::jsonb),
  'Mobile attestation policy with scoped Android Play Integrity requirements.', examples, TRUE
FROM public.schema_registry
WHERE category = 'mobile_attestation_policy' AND version = 1;

ALTER TABLE public.mobile_attestation_challenges
  ADD COLUMN android_token_sha256 text,
  ADD COLUMN android_policy_version_id uuid,
  ADD COLUMN android_started_at timestamptz,
  ADD COLUMN android_request_at timestamptz;

INSERT INTO public.audit_redaction_rules (table_schema, table_name, mode, columns, redaction_token)
VALUES ('public', 'mobile_attestation_challenges', 'denylist', ARRAY['android_token_sha256']::text[], '[REDACTED]');

-- Read the approved version row through the same policy ladder as ingest.
CREATE FUNCTION public.android_play_integrity_policy_v1(
  p_organization_id uuid, p_user_id uuid, p_resource_id uuid, p_rpc text
)
RETURNS TABLE (version_id uuid, policy jsonb, max_age_seconds integer)
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_policy record;
  v_version record;
  v_schema jsonb;
  v_rules jsonb;
  v_limit numeric;
BEGIN
  IF p_resource_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.branches WHERE id = p_resource_id AND organization_id = p_organization_id
  ) THEN
    RETURN;
  END IF;
  SELECT * INTO v_policy FROM public.resolve_mobile_attestation_policy(
    jsonb_strip_nulls(jsonb_build_object(
      'organization_id', p_organization_id, 'user_id', p_user_id, 'resource_id', p_resource_id
    ))
  );
  IF v_policy.value->'enabled' IS DISTINCT FROM 'true'::jsonb
     OR v_policy.value->>'mode' IS DISTINCT FROM 'enforce'
     OR (jsonb_typeof(v_policy.value->'allowed_providers') = 'array'
         AND v_policy.value->'allowed_providers' <> '[]'::jsonb
         AND NOT (v_policy.value->'allowed_providers' ? 'android_play_integrity'))
     OR (jsonb_typeof(v_policy.value->'enforce_rpcs') = 'array'
         AND v_policy.value->'enforce_rpcs' <> '[]'::jsonb
         AND NOT (v_policy.value->'enforce_rpcs' ? p_rpc)) THEN
    RETURN;
  END IF;

  SELECT sv.value, sv.approved_at, sv.approved_by, sv.change_reason,
         sr.schema #> '{properties,android_play_integrity}' AS android_schema
    INTO v_version
    FROM public.settings_versions sv
    JOIN public.schema_registry sr ON sr.category = sv.category AND sr.version = sv.schema_version
   WHERE sv.id = v_policy.settings_version_id AND sv.category = 'mobile_attestation_policy'
     AND sv.scope_hash = COALESCE(v_policy.scope_id, '00000000-0000-0000-0000-000000000000'::uuid);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Invalid Android integrity policy version %', v_policy.settings_version_id;
  END IF;
  v_rules := v_version.value->'android_play_integrity';
  v_schema := v_version.android_schema;

  IF v_schema IS NULL OR v_version.approved_at IS NULL OR v_version.approved_by IS NULL
     OR NULLIF(btrim(v_version.change_reason), '') IS NULL
     OR jsonb_typeof(v_rules) IS DISTINCT FROM 'object'
     OR jsonb_typeof(v_version.value->'max_age_seconds') IS DISTINCT FROM 'number'
     OR (v_version.value->>'max_age_seconds' ~ '^[0-9]{1,5}$') IS DISTINCT FROM TRUE
     OR jsonb_typeof(v_rules->'package_name') IS DISTINCT FROM 'string'
     OR length(v_rules->>'package_name') > (v_schema #>> '{properties,package_name,maxLength}')::integer
     OR (v_rules->>'package_name' ~ (v_schema #>> '{properties,package_name,pattern}')) IS DISTINCT FROM TRUE
     OR v_rules->'app_recognition_verdict' IS DISTINCT FROM v_schema #> '{properties,app_recognition_verdict,const}'
     OR ((v_schema #> '{properties,device_recognition_verdict,enum}') @>
         jsonb_build_array(v_rules->'device_recognition_verdict')) IS DISTINCT FROM TRUE
     OR jsonb_typeof(v_rules->'require_licensed') IS DISTINCT FROM 'boolean'
     OR jsonb_typeof(v_rules->'max_requests_per_minute_per_user') IS DISTINCT FROM 'number'
     OR NOT (v_rules - ARRAY[
       'package_name', 'app_recognition_verdict', 'device_recognition_verdict',
       'require_licensed', 'max_requests_per_minute_per_user'
     ] = '{}'::jsonb) THEN
    RAISE EXCEPTION 'Invalid Android integrity policy version %', v_policy.settings_version_id;
  END IF;
  v_limit := (v_rules->>'max_requests_per_minute_per_user')::numeric;
  IF v_limit <> trunc(v_limit)
     OR v_limit NOT BETWEEN (v_schema #>> '{properties,max_requests_per_minute_per_user,minimum}')::integer
                        AND (v_schema #>> '{properties,max_requests_per_minute_per_user,maximum}')::integer
     OR (v_version.value->>'max_age_seconds')::integer NOT BETWEEN 30 AND 86400 THEN
    RAISE EXCEPTION 'Invalid Android integrity policy version %', v_policy.settings_version_id;
  END IF;

  RETURN QUERY SELECT v_policy.settings_version_id, v_rules, (v_version.value->>'max_age_seconds')::integer;
END;
$function$;

REVOKE ALL ON FUNCTION public.android_play_integrity_policy_v1(uuid, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION api.begin_android_play_integrity_v1(
  p_challenge_id uuid, p_user_id uuid, p_challenge text, p_token_sha256 text
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_challenge public.mobile_attestation_challenges%ROWTYPE;
  v_policy record;
  v_now timestamptz := clock_timestamp();
BEGIN
  SELECT * INTO v_challenge
    FROM public.mobile_attestation_challenges c
   WHERE c.id = p_challenge_id AND c.user_id = p_user_id
     AND c.challenge_hash = encode(extensions.digest(p_challenge, 'sha256'), 'hex')
     AND c.rpc_name IS NOT NULL AND c.consumed_at IS NULL AND c.expires_at > v_now
     AND p_token_sha256 ~ '^[0-9a-f]{64}$'
   FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"status":"refused"}'::jsonb; END IF;

  SELECT * INTO v_policy FROM public.android_play_integrity_policy_v1(
    v_challenge.organization_id, v_challenge.user_id, v_challenge.resource_id, v_challenge.rpc_name
  );
  IF NOT FOUND THEN RETURN '{"status":"refused"}'::jsonb; END IF;

  IF v_challenge.android_started_at IS NOT NULL THEN
    IF v_challenge.android_token_sha256 = p_token_sha256
       AND v_challenge.android_policy_version_id = v_policy.version_id
       AND v_challenge.android_request_at >= v_now - make_interval(secs => v_policy.max_age_seconds) THEN
      RETURN '{"status":"verified"}'::jsonb;
    END IF;
    RETURN '{"status":"refused"}'::jsonb;
  END IF;

  -- Serialize the per-user allowance across concurrently submitted challenges.
  PERFORM pg_advisory_xact_lock(hashtextextended(v_challenge.organization_id::text || ':' || p_user_id::text, 0));
  IF (SELECT count(*) FROM public.mobile_attestation_challenges c
       WHERE c.organization_id = v_challenge.organization_id AND c.user_id = p_user_id
         AND c.expires_at >= v_now - interval '1 minute'
         AND c.android_started_at >= v_now - interval '1 minute')
       >= (v_policy.policy->>'max_requests_per_minute_per_user')::integer THEN
    RETURN '{"status":"rate_limited"}'::jsonb;
  END IF;

  UPDATE public.mobile_attestation_challenges SET
    android_token_sha256 = p_token_sha256, android_policy_version_id = v_policy.version_id,
    android_started_at = v_now
  WHERE id = p_challenge_id;
  RETURN jsonb_build_object('status', 'verify', 'package_name', v_policy.policy->>'package_name');
END;
$function$;

CREATE FUNCTION api.finish_android_play_integrity_v1(
  p_challenge_id uuid, p_user_id uuid, p_token_sha256 text, p_result jsonb
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
DECLARE
  v_challenge public.mobile_attestation_challenges%ROWTYPE;
  v_policy record;
  v_now timestamptz := clock_timestamp();
  v_request_at timestamptz;
BEGIN
  SELECT * INTO v_challenge
    FROM public.mobile_attestation_challenges c
   WHERE c.id = p_challenge_id AND c.user_id = p_user_id AND c.android_token_sha256 = p_token_sha256
     AND c.consumed_at IS NULL AND c.expires_at > v_now AND c.android_request_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN RETURN FALSE; END IF;

  SELECT * INTO v_policy FROM public.android_play_integrity_policy_v1(
    v_challenge.organization_id, v_challenge.user_id, v_challenge.resource_id, v_challenge.rpc_name
  );
  IF NOT FOUND OR v_policy.version_id IS DISTINCT FROM v_challenge.android_policy_version_id
     OR p_result->>'request_package' IS DISTINCT FROM v_policy.policy->>'package_name'
     OR p_result->>'app_package' IS DISTINCT FROM v_policy.policy->>'package_name'
     OR p_result->>'request_hash' IS DISTINCT FROM v_challenge.challenge_hash
     OR p_result->>'app_verdict' IS DISTINCT FROM v_policy.policy->>'app_recognition_verdict'
     OR (jsonb_typeof(p_result->'device_verdicts') = 'array'
         AND p_result->'device_verdicts' ? (v_policy.policy->>'device_recognition_verdict')) IS DISTINCT FROM TRUE
     OR (v_policy.policy->'require_licensed' = 'true'::jsonb
         AND p_result->>'licensing_verdict' IS DISTINCT FROM 'LICENSED')
     OR (p_result->>'timestamp_ms' ~ '^[0-9]{1,13}$') IS DISTINCT FROM TRUE THEN
    RETURN FALSE;
  END IF;

  v_request_at := to_timestamp((p_result->>'timestamp_ms')::double precision / 1000);
  IF v_request_at < date_trunc('milliseconds', v_challenge.issued_at)
     OR v_request_at < v_now - make_interval(secs => v_policy.max_age_seconds)
     OR v_request_at > v_now THEN
    RETURN FALSE;
  END IF;

  UPDATE public.mobile_attestation_challenges SET android_request_at = v_request_at
  WHERE id = p_challenge_id;
  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION api.begin_android_play_integrity_v1(uuid, uuid, text, text),
  api.finish_android_play_integrity_v1(uuid, uuid, text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.begin_android_play_integrity_v1(uuid, uuid, text, text),
  api.finish_android_play_integrity_v1(uuid, uuid, text, jsonb) TO service_role;

DO $migration$
DECLARE
  definition text := replace(pg_get_functiondef(
    'public.assert_mobile_attestation_for_ingest_v1(text,uuid,uuid,uuid,uuid,jsonb)'::regprocedure
  ), E'\r\n', E'\n');
  trigger_definition text := replace(pg_get_functiondef(
    'public.tg_enforce_mobile_attestation_ingest_v1()'::regprocedure
  ), E'\r\n', E'\n');
  provider_declaration constant text := '  v_provider TEXT := NULL;';
  android_check constant text := '  IF v_passed IS TRUE AND v_provider = ''android_play_integrity'' THEN';
  token_check constant text := '    IF v_has_integrity_token IS FALSE THEN';
  challenge_check constant text := '       AND c.consumed_at IS NULL';
  ingest_call constant text := '  PERFORM public.assert_mobile_attestation_for_ingest_v1(';
BEGIN
  IF strpos(definition, provider_declaration) = 0 OR strpos(definition, android_check) = 0
     OR strpos(definition, token_check) = 0 OR strpos(definition, challenge_check) = 0
     OR strpos(trigger_definition, ingest_call) = 0 THEN
    RAISE EXCEPTION 'Mobile attestation ingest definition changed';
  END IF;
  definition := replace(definition, provider_declaration, $sql$  v_provider TEXT := NULL;
  v_device_platform TEXT;$sql$);
  definition := replace(definition, android_check, $sql$  IF v_mode = 'enforce' AND v_passed IS TRUE THEN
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

  IF v_passed IS TRUE AND v_provider = 'android_play_integrity' THEN$sql$);
  definition := replace(definition, token_check, $sql$    IF v_mode = 'enforce' AND v_attestation ? 'integrity_token' THEN
      v_passed := FALSE;
      v_failure_reason := 'android_verification_required';
    ELSIF v_mode IS DISTINCT FROM 'enforce' AND v_has_integrity_token IS FALSE THEN$sql$);
  definition := replace(definition, challenge_check, $sql$       AND (
         v_mode IS DISTINCT FROM 'enforce' OR v_provider <> 'android_play_integrity' OR (
           c.rpc_name = v_rpc
           AND c.android_policy_version_id = v_policy.settings_version_id
           AND c.android_request_at >= statement_timestamp() - make_interval(secs => v_max_age_seconds)
           AND c.expires_at > statement_timestamp()
         )
       )
       AND c.consumed_at IS NULL$sql$);
  EXECUTE definition;

  trigger_definition := replace(trigger_definition, ingest_call, $sql$  -- Only an Android row entering the registry can use the verification result to register.
  v_metadata := v_metadata - '__attestation_registration_platform';
  IF TG_TABLE_SCHEMA = 'public' AND TG_TABLE_NAME = 'user_devices'
     AND TG_WHEN = 'BEFORE' AND TG_OP = 'INSERT'
     AND v_row->>'device_platform' = 'android' THEN
    v_metadata := v_metadata || jsonb_build_object('__attestation_registration_platform', 'android');
  END IF;

  PERFORM public.assert_mobile_attestation_for_ingest_v1($sql$);
  EXECUTE trigger_definition;
END;
$migration$;

REVOKE ALL ON FUNCTION public.assert_mobile_attestation_for_ingest_v1(text, uuid, uuid, uuid, uuid, jsonb)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assert_mobile_attestation_for_ingest_v1(text, uuid, uuid, uuid, uuid, jsonb)
  TO authenticated, service_role;

COMMIT;
