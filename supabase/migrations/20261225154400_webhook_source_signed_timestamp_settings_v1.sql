-- Let a source editor require a signed timestamp: two optional arguments on
-- ui_upsert_webhook_source_v1 and two read-only columns on the source directory.
-- Callers that omit the arguments leave both settings unchanged. Turning HMAC off
-- in the editor now takes effect.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.apply_webhook_source_hmac_timestamp_policy_v1(
  p_webhook_source_id uuid,
  p_timestamp_header text,
  p_tolerance_seconds integer
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_policy JSONB;
  -- An empty header turns the check off: policy merges keep omitted keys.
  v_header TEXT := lower(btrim(COALESCE(p_timestamp_header, '')));
  v_tolerance INTEGER := COALESCE(p_tolerance_seconds, 300);
BEGIN
  IF v_header <> '' AND v_header !~ '^[a-z0-9][a-z0-9-]*$' THEN
    RAISE EXCEPTION 'invalid HMAC timestamp header %', v_header USING ERRCODE = '22023';
  END IF;
  IF v_tolerance NOT BETWEEN 1 AND 86400 THEN
    RAISE EXCEPTION 'HMAC timestamp tolerance must be between 1 and 86400 seconds' USING ERRCODE = '22023';
  END IF;

  SELECT policy INTO STRICT v_policy
    FROM public.resolve_webhook_ingest_policy(p_webhook_source_id := p_webhook_source_id);

  IF v_header = lower(COALESCE(v_policy#>>'{validation,hmac,header}', 'x-signature')) THEN
    RAISE EXCEPTION 'HMAC timestamp header must differ from the signature header' USING ERRCODE = '22023';
  END IF;

  IF v_header IS DISTINCT FROM COALESCE(v_policy#>>'{validation,hmac,timestamp_header}', '')
     OR (v_header <> '' AND v_tolerance::TEXT IS DISTINCT FROM v_policy#>>'{validation,hmac,tolerance_seconds}') THEN
    PERFORM public.upsert_webhook_ingest_policy(
      'source',
      p_webhook_source_id,
      jsonb_set(v_policy, '{validation,hmac}', (v_policy#>'{validation,hmac}') || jsonb_build_object(
        'timestamp_header', v_header,
        'tolerance_seconds', v_tolerance
      ))
    );
  END IF;

  RETURN jsonb_build_object(
    'hmac_timestamp_header', NULLIF(v_header, ''),
    'hmac_tolerance_seconds', v_tolerance
  );
END;
$function$;

-- ui_upsert_webhook_source_v1 checks capability and tenant scope before calling it.
REVOKE ALL ON FUNCTION public.apply_webhook_source_hmac_timestamp_policy_v1(uuid, text, integer)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.apply_webhook_source_hmac_policy_v1(p_webhook_source_id uuid, p_enabled boolean, p_auth_config_id uuid DEFAULT NULL::uuid, p_header text DEFAULT NULL::text, p_algorithm text DEFAULT NULL::text, p_signature_encoding text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_org UUID := public.current_user_org_id();
  v_source public.webhook_sources%ROWTYPE;
  v_policy_row RECORD;
  v_policy JSONB := '{}'::jsonb;
  v_validation JSONB := '{}'::jsonb;
  v_auth_provider_org UUID;
  v_auth_type TEXT;
  v_credentials JSONB;
  v_secret TEXT;
  v_header TEXT := lower(NULLIF(btrim(COALESCE(p_header, '')), ''));
  v_algorithm TEXT := upper(NULLIF(btrim(COALESCE(p_algorithm, '')), ''));
  v_signature_encoding TEXT := lower(NULLIF(btrim(COALESCE(p_signature_encoding, '')), ''));
BEGIN
  IF p_webhook_source_id IS NULL THEN
    RAISE EXCEPTION 'apply_webhook_source_hmac_policy_v1 requires webhook_source_id'
      USING ERRCODE = '23502';
  END IF;

  PERFORM public.assert_capability_v1('webhooks.write');

  SELECT *
    INTO v_source
    FROM public.webhook_sources
   WHERE id = p_webhook_source_id
   LIMIT 1;

  IF v_source.id IS NULL THEN
    RAISE EXCEPTION 'apply_webhook_source_hmac_policy_v1 webhook_source % not found', p_webhook_source_id
      USING ERRCODE = '23503';
  END IF;

  IF v_user_org IS NOT NULL
     AND v_source.organization_id <> v_user_org
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'apply_webhook_source_hmac_policy_v1 webhook_source % outside tenant scope', p_webhook_source_id
      USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO v_policy_row
    FROM public.resolve_webhook_ingest_policy(p_webhook_source_id := p_webhook_source_id)
   LIMIT 1;

  v_policy := COALESCE(v_policy_row.policy, '{}'::jsonb);
  v_validation := COALESCE(v_policy->'validation', '{}'::jsonb);

  IF COALESCE(p_enabled, FALSE) IS DISTINCT FROM TRUE THEN
    -- Policy merges keep omitted keys, so removing the block would leave HMAC on.
    v_validation := v_validation || jsonb_build_object('hmac',
      COALESCE(v_validation->'hmac', '{}'::jsonb) || jsonb_build_object('enabled', FALSE));
    v_policy := jsonb_set(v_policy, '{validation}', v_validation, TRUE);
    PERFORM public.upsert_webhook_ingest_policy('source', p_webhook_source_id, v_policy);
    RETURN jsonb_build_object(
      'ok', TRUE,
      'webhook_source_id', p_webhook_source_id,
      'hmac_enabled', FALSE
    );
  END IF;

  IF p_auth_config_id IS NULL THEN
    RAISE EXCEPTION 'apply_webhook_source_hmac_policy_v1 requires hmac auth_config_id when enabled'
      USING ERRCODE = '23502';
  END IF;

  SELECT p.organization_id, pac.auth_type
    INTO v_auth_provider_org, v_auth_type
    FROM public.provider_auth_configs pac
    JOIN public.providers p ON p.id = pac.provider_id
   WHERE pac.id = p_auth_config_id
   LIMIT 1;

  IF v_auth_provider_org IS NULL THEN
    RAISE EXCEPTION 'apply_webhook_source_hmac_policy_v1 auth_config % not found', p_auth_config_id
      USING ERRCODE = '23503';
  END IF;

  IF v_auth_provider_org <> v_source.organization_id
     AND v_auth_provider_org <> '00000000-0000-0000-0000-000000000000'::uuid THEN
    RAISE EXCEPTION 'apply_webhook_source_hmac_policy_v1 auth_config % outside source organization', p_auth_config_id
      USING ERRCODE = '42501';
  END IF;

  IF lower(COALESCE(v_auth_type, '')) <> 'hmac' THEN
    RAISE EXCEPTION 'apply_webhook_source_hmac_policy_v1 auth_config % must use auth_type=hmac', p_auth_config_id
      USING ERRCODE = '23514';
  END IF;

  v_credentials := public.get_provider_auth_credentials(p_auth_config_id);
  v_secret := COALESCE(
    v_credentials->>'signing_secret',
    v_credentials->>'secret',
    v_credentials->>'api_key'
  );

  IF v_secret IS NULL OR btrim(v_secret) = '' THEN
    RAISE EXCEPTION 'apply_webhook_source_hmac_policy_v1 auth_config % has no signing secret', p_auth_config_id
      USING ERRCODE = '23502';
  END IF;

  IF v_header IS NULL THEN
    v_header := 'x-signature';
  END IF;
  IF v_header !~ '^[a-z0-9][a-z0-9-]*$' THEN
    RAISE EXCEPTION 'apply_webhook_source_hmac_policy_v1 invalid HMAC header %', v_header
      USING ERRCODE = '22023';
  END IF;

  IF v_algorithm IS NULL THEN
    v_algorithm := 'HMAC-SHA256';
  END IF;
  IF v_algorithm NOT IN ('HMAC-SHA256', 'HMAC-SHA512') THEN
    RAISE EXCEPTION 'apply_webhook_source_hmac_policy_v1 unsupported algorithm %', v_algorithm
      USING ERRCODE = '22023';
  END IF;

  IF v_signature_encoding IS NULL THEN
    v_signature_encoding := 'hex';
  END IF;
  IF v_signature_encoding NOT IN ('hex', 'base64') THEN
    RAISE EXCEPTION 'apply_webhook_source_hmac_policy_v1 unsupported signature encoding %', v_signature_encoding
      USING ERRCODE = '22023';
  END IF;

  v_validation := jsonb_set(
    v_validation,
    '{hmac}',
    jsonb_build_object(
      'enabled', TRUE,
      'header', v_header,
      'algorithm', v_algorithm,
      'signature_encoding', v_signature_encoding,
      'auth_config_id', p_auth_config_id
    ),
    TRUE
  );

  v_policy := jsonb_set(v_policy, '{validation}', v_validation, TRUE);
  PERFORM public.upsert_webhook_ingest_policy('source', p_webhook_source_id, v_policy);

  RETURN jsonb_build_object(
    'ok', TRUE,
    'webhook_source_id', p_webhook_source_id,
    'hmac_enabled', TRUE,
    'hmac_auth_config_id', p_auth_config_id,
    'hmac_header', v_header,
    'hmac_algorithm', v_algorithm,
    'hmac_signature_encoding', v_signature_encoding
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_upsert_webhook_source_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_correlation_id UUID := gen_random_uuid();
  v_decision_id UUID := gen_random_uuid();
  v_resource_id UUID := NULLIF(p_args->>'source_id', '')::uuid;
  v_target_org UUID;
  v_source_identifier TEXT := NULLIF(btrim(COALESCE(p_args->>'source_identifier', '')), '');
  v_name TEXT := NULLIF(btrim(COALESCE(p_args->>'name', '')), '');
  v_provider_type TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'provider_type', '')), ''));
  v_mapping_config_id UUID := NULLIF(p_args->>'mapping_config_id', '')::uuid;
  v_sender_id_present BOOLEAN := (p_args ? 'sender_id');
  v_sender_id UUID := NULLIF(p_args->>'sender_id', '')::uuid;
  v_sender_org UUID;
  v_rate_limit INTEGER := NULLIF(p_args->>'rate_limit_per_hour', '')::int;
  v_default_policy JSONB := NULL;
  v_enabled_present BOOLEAN := (p_args ? 'enabled');
  v_enabled BOOLEAN := COALESCE((p_args->>'enabled')::boolean, TRUE);
  v_hmac_present BOOLEAN := (p_args ? 'hmac_enabled')
    OR (p_args ? 'hmac_auth_config_id')
    OR (p_args ? 'hmac_header')
    OR (p_args ? 'hmac_algorithm')
    OR (p_args ? 'hmac_signature_encoding');
  v_hmac_enabled BOOLEAN := COALESCE((p_args->>'hmac_enabled')::boolean, FALSE);
  v_hmac_auth_config_id UUID := NULLIF(p_args->>'hmac_auth_config_id', '')::uuid;
  v_hmac_header TEXT := NULLIF(btrim(COALESCE(p_args->>'hmac_header', '')), '');
  v_hmac_algorithm TEXT := NULLIF(btrim(COALESCE(p_args->>'hmac_algorithm', '')), '');
  v_hmac_signature_encoding TEXT := NULLIF(btrim(COALESCE(p_args->>'hmac_signature_encoding', '')), '');
  v_hmac_timestamp_present BOOLEAN := (p_args ? 'hmac_timestamp_header')
    OR (p_args ? 'hmac_tolerance_seconds');
  v_before public.webhook_sources%ROWTYPE;
  v_minted_token TEXT;
  v_action TEXT;
  v_binding_repair JSONB := '{}'::jsonb;
  v_hmac_policy JSONB := '{}'::jsonb;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_upsert_webhook_source_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('webhooks.write');

  IF v_rate_limit IS NOT NULL AND v_rate_limit < 1 THEN
    RAISE EXCEPTION 'ui_upsert_webhook_source_v1 rate_limit_per_hour must be >= 1'
      USING ERRCODE = '23514';
  END IF;

  IF v_resource_id IS NULL THEN
    IF v_source_identifier IS NULL THEN
      RAISE EXCEPTION 'ui_upsert_webhook_source_v1 requires source_identifier on create'
        USING ERRCODE = '23502';
    END IF;
    IF v_name IS NULL THEN
      RAISE EXCEPTION 'ui_upsert_webhook_source_v1 requires name on create'
        USING ERRCODE = '23502';
    END IF;
    IF v_provider_type IS NULL THEN
      RAISE EXCEPTION 'ui_upsert_webhook_source_v1 requires provider_type on create'
        USING ERRCODE = '23502';
    END IF;
    IF v_mapping_config_id IS NULL THEN
      RAISE EXCEPTION 'ui_upsert_webhook_source_v1 requires mapping_config_id on create'
        USING ERRCODE = '23502';
    END IF;

    v_target_org := COALESCE(NULLIF(p_args->>'organization_id', '')::uuid, v_org_id);
    IF v_target_org IS NULL THEN
      RAISE EXCEPTION 'ui_upsert_webhook_source_v1 cannot resolve target organization'
        USING ERRCODE = '23502';
    END IF;
    IF v_org_id IS NOT NULL
       AND v_target_org <> v_org_id
       AND NOT public.is_platform_user() THEN
      RAISE EXCEPTION 'ui_upsert_webhook_source_v1 organization_id outside tenant scope'
        USING ERRCODE = '42501';
    END IF;

    IF v_sender_id IS NOT NULL THEN
      SELECT c.organization_id
        INTO v_sender_org
        FROM public.senders s
        JOIN public.clients c ON c.id = s.client_id
       WHERE s.id = v_sender_id;
      IF v_sender_org IS NULL THEN
        RAISE EXCEPTION 'ui_upsert_webhook_source_v1 sender % not found', v_sender_id
          USING ERRCODE = '23503';
      END IF;
      IF v_sender_org <> v_target_org THEN
        RAISE EXCEPTION 'ui_upsert_webhook_source_v1 sender % outside target organization', v_sender_id
          USING ERRCODE = '42501';
      END IF;
    END IF;

    IF v_rate_limit IS NULL THEN
      SELECT r.value
        INTO v_default_policy
        FROM public.resolve_settings_row_from_policy_context_v1(
          'webhook_source_default_policy',
          jsonb_strip_nulls(jsonb_build_object(
            'organization_id', v_target_org,
            'sender_id', v_sender_id
          ))
        ) AS r
       LIMIT 1;

      v_rate_limit := NULLIF(v_default_policy->>'default_rate_limit_per_hour', '')::int;
      IF v_rate_limit IS NULL OR v_rate_limit < 1 THEN
        RAISE EXCEPTION 'ui_upsert_webhook_source_v1 could not resolve webhook_source_default_policy.default_rate_limit_per_hour'
          USING ERRCODE = '23514';
      END IF;
    END IF;

    PERFORM public.assert_webhook_source_shipment_sender_v1(v_mapping_config_id, v_sender_id);

    v_minted_token := encode(gen_random_bytes(32), 'hex');

    INSERT INTO public.webhook_sources (
      organization_id, source_identifier, name, provider_type,
      auth_token, mapping_config_id, sender_id, rate_limit_per_hour, enabled
    ) VALUES (
      v_target_org, v_source_identifier, v_name, v_provider_type,
      v_minted_token, v_mapping_config_id, v_sender_id, v_rate_limit, v_enabled
    )
    RETURNING id INTO v_resource_id;

    v_action := 'created';
  ELSE
    SELECT * INTO v_before FROM public.webhook_sources WHERE id = v_resource_id FOR UPDATE;
    IF v_before.id IS NULL THEN
      RAISE EXCEPTION 'ui_upsert_webhook_source_v1 webhook_source % not found', v_resource_id
        USING ERRCODE = '23503';
    END IF;
    IF v_org_id IS NOT NULL
       AND v_before.organization_id <> v_org_id
       AND NOT public.is_platform_user() THEN
      RAISE EXCEPTION 'ui_upsert_webhook_source_v1 webhook_source % outside tenant scope', v_resource_id
        USING ERRCODE = '42501';
    END IF;

    IF public.webhook_source_metadata_is_archived_v1(v_before.managed_metadata) THEN
      RAISE EXCEPTION 'Archived webhook sources require an explicit restore'
        USING ERRCODE = '23514';
    END IF;

    v_target_org := v_before.organization_id;

    IF v_sender_id IS NOT NULL THEN
      SELECT c.organization_id
        INTO v_sender_org
        FROM public.senders s
        JOIN public.clients c ON c.id = s.client_id
       WHERE s.id = v_sender_id;
      IF v_sender_org IS NULL THEN
        RAISE EXCEPTION 'ui_upsert_webhook_source_v1 sender % not found', v_sender_id
          USING ERRCODE = '23503';
      END IF;
      IF v_sender_org <> v_target_org THEN
        RAISE EXCEPTION 'ui_upsert_webhook_source_v1 sender % outside target organization', v_sender_id
          USING ERRCODE = '42501';
      END IF;
    END IF;

    PERFORM public.assert_webhook_source_shipment_sender_v1(
      COALESCE(v_mapping_config_id, v_before.mapping_config_id),
      CASE WHEN v_sender_id_present THEN v_sender_id ELSE v_before.sender_id END
    );

    UPDATE public.webhook_sources
       SET source_identifier = COALESCE(v_source_identifier, source_identifier),
           name = COALESCE(v_name, name),
           provider_type = COALESCE(v_provider_type, provider_type),
           mapping_config_id = COALESCE(v_mapping_config_id, mapping_config_id),
           sender_id = CASE WHEN v_sender_id_present THEN v_sender_id ELSE sender_id END,
           rate_limit_per_hour = COALESCE(v_rate_limit, rate_limit_per_hour),
           enabled = CASE WHEN v_enabled_present THEN v_enabled ELSE enabled END,
           updated_at = now()
     WHERE id = v_resource_id;

    v_action := 'updated';
  END IF;

  v_binding_repair := public.ensure_webhook_source_plugin_binding_v1(v_resource_id);
  IF COALESCE((v_binding_repair->>'ok')::boolean, FALSE) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'ui_upsert_webhook_source_v1 could not bind source policy: %', COALESCE(v_binding_repair->>'reason', 'unknown')
      USING ERRCODE = 'P0001';
  END IF;

  IF v_hmac_present THEN
    v_hmac_policy := public.apply_webhook_source_hmac_policy_v1(
      v_resource_id,
      v_hmac_enabled,
      v_hmac_auth_config_id,
      v_hmac_header,
      v_hmac_algorithm,
      v_hmac_signature_encoding
    );
    IF v_hmac_enabled AND v_hmac_timestamp_present THEN
      v_hmac_policy := v_hmac_policy || public.apply_webhook_source_hmac_timestamp_policy_v1(
        v_resource_id,
        p_args->>'hmac_timestamp_header',
        NULLIF(p_args->>'hmac_tolerance_seconds', '')::int
      );
    END IF;
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, COALESCE(v_target_org, '00000000-0000-0000-0000-000000000000'::uuid),
    'webhooks.upsert_source', 'webhook_source', v_resource_id,
    'ui_upsert_webhook_source_v1', v_action,
    jsonb_strip_nulls(jsonb_build_object(
      'source_identifier', v_source_identifier,
      'name', v_name,
      'provider_type', v_provider_type,
      'mapping_config_id', v_mapping_config_id,
      'sender_id', CASE WHEN v_sender_id_present THEN to_jsonb(v_sender_id) ELSE NULL END,
      'rate_limit_per_hour', v_rate_limit,
      'enabled', CASE WHEN v_enabled_present THEN to_jsonb(v_enabled) ELSE NULL END,
      'hmac_enabled', CASE WHEN v_hmac_present THEN to_jsonb(v_hmac_enabled) ELSE NULL END,
      'hmac_auth_config_id', CASE WHEN v_hmac_present THEN to_jsonb(v_hmac_auth_config_id) ELSE NULL END,
      'hmac_header', CASE WHEN v_hmac_present THEN to_jsonb(v_hmac_header) ELSE NULL END,
      'hmac_algorithm', CASE WHEN v_hmac_present THEN to_jsonb(v_hmac_algorithm) ELSE NULL END,
      'hmac_signature_encoding', CASE WHEN v_hmac_present THEN to_jsonb(v_hmac_signature_encoding) ELSE NULL END,
      'hmac_timestamp_header', CASE WHEN v_hmac_timestamp_present THEN p_args->'hmac_timestamp_header' ELSE NULL END,
      'hmac_tolerance_seconds', CASE WHEN v_hmac_timestamp_present THEN p_args->'hmac_tolerance_seconds' ELSE NULL END
    )),
    'ui_upsert_webhook_source_v1', v_correlation_id
  );

  IF v_target_org IS NOT NULL THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      v_target_org, 'webhook_source.' || v_action, 'webhook_source', v_resource_id,
      jsonb_strip_nulls(jsonb_build_object(
        'source_identifier', v_source_identifier,
        'name', v_name,
        'provider_type', v_provider_type,
        'sender_id', CASE WHEN v_sender_id_present THEN to_jsonb(v_sender_id) ELSE NULL END,
        'hmac_enabled', CASE WHEN v_hmac_present THEN to_jsonb(v_hmac_enabled) ELSE NULL END
      )),
      v_correlation_id, 'pending'
    );
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', true,
    'webhook_source_id', v_resource_id,
    'action', v_action,
    'auth_token', v_minted_token,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id,
    'source_binding_repair', v_binding_repair,
    'hmac_policy', CASE WHEN v_hmac_present THEN v_hmac_policy ELSE NULL END
  ));
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.ui_upsert_webhook_source_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_upsert_webhook_source_v1(jsonb) TO authenticated, service_role;

-- Same access rule as reading the source itself. The existing policy summary
-- function keeps its return type while the directory view depends on it.
CREATE OR REPLACE FUNCTION public.webhook_source_hmac_timestamp_policy_v1(p_webhook_source_id uuid)
 RETURNS TABLE(hmac_timestamp_header text, hmac_tolerance_seconds integer)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_source_org UUID;
BEGIN
  SELECT ws.organization_id INTO v_source_org
    FROM public.webhook_sources ws
   WHERE ws.id = p_webhook_source_id;

  IF v_source_org IS NULL
     OR (public.request_role_is_service_v1() IS NOT TRUE
       AND public.is_platform_user() IS NOT TRUE
       AND (public.current_user_org_id() IS DISTINCT FROM v_source_org
         OR public.user_has_permission_v1('agreements.read', v_source_org) IS NOT TRUE)) THEN
    RAISE EXCEPTION 'webhook source policy is not available' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT NULLIF(s.cached_value#>>'{validation,hmac,timestamp_header}', ''),
         (s.cached_value#>>'{validation,hmac,tolerance_seconds}')::INTEGER
    FROM public.settings s
   WHERE s.category = 'webhook_ingest_policy'
     AND s.scope_type = 'source'
     AND s.scope_id = p_webhook_source_id
   LIMIT 1;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.webhook_source_hmac_timestamp_policy_v1(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.webhook_source_hmac_timestamp_policy_v1(uuid)
  TO authenticated, service_role, ui_rpc_executor;

CREATE OR REPLACE VIEW public.v_webhook_source_directory
WITH (security_invoker = true) AS
 SELECT ws.id,
    ws.organization_id,
    ws.source_identifier,
    ws.name,
    ws.provider_type,
    ws.mapping_config_id,
    ws.rate_limit_per_hour,
    ws.enabled,
    ws.created_at,
    ws.updated_at,
    COALESCE(NULLIF(mc.mapping_config ->> 'label'::text, ''::text), mc.mapping_key) AS mapping_label,
    inbox_agg.last_event_at,
    inbox_agg.last_event_status,
    COALESCE(inbox_agg.event_count_24h, 0::bigint) AS event_count_24h,
    COALESCE(inbox_agg.error_count_24h, 0::bigint) AS error_count_24h,
    ws.enabled = true AND COALESCE(inbox_agg.error_count_24h, 0::bigint) = 0 AS is_healthy,
    COALESCE(inbox_agg.error_count_24h, 0::bigint) > 0 AS has_recent_errors,
        CASE
            WHEN ws.auth_token IS NOT NULL THEN 'stored'::text
            WHEN ws.auth_token_hash IS NOT NULL THEN 'stored'::text
            ELSE NULL::text
        END AS auth_token_masked,
    ws.sender_id,
    snd.client_id,
    snd.name AS sender_label,
    c.name AS client_label,
    COALESCE(source_policy.hmac_enabled, false) AS hmac_enabled,
    source_policy.hmac_header,
    source_policy.hmac_algorithm,
    source_policy.hmac_signature_encoding,
    source_policy.hmac_auth_config_id,
    NULLIF(ws.managed_metadata ->> 'lifecycle'::text, ''::text) AS lifecycle_state,
    NULLIF(ws.managed_metadata ->> 'archived_at'::text, ''::text) AS archived_at,
    NULLIF(ws.managed_metadata ->> 'archived_by'::text, ''::text) AS archived_by,
    NULLIF(ws.managed_metadata ->> 'archive_reason'::text, ''::text) AS archive_reason,
    ws.managed_metadata,
    timestamp_policy.hmac_timestamp_header,
    timestamp_policy.hmac_tolerance_seconds
   FROM webhook_sources ws
     LEFT JOIN mapping_configs mc ON mc.id = ws.mapping_config_id
     LEFT JOIN senders snd ON snd.id = ws.sender_id
     LEFT JOIN clients c ON c.id = snd.client_id
     LEFT JOIN LATERAL webhook_source_directory_policy_summary_v1(ws.id) source_policy(hmac_enabled, hmac_header, hmac_algorithm, hmac_signature_encoding, hmac_auth_config_id) ON true
     LEFT JOIN LATERAL webhook_source_hmac_timestamp_policy_v1(ws.id) timestamp_policy(hmac_timestamp_header, hmac_tolerance_seconds) ON true
     LEFT JOIN LATERAL ( SELECT max(wi.created_at) AS last_event_at,
            ( SELECT wi2.processing_status
                   FROM webhook_inbox wi2
                  WHERE wi2.webhook_source_id = ws.id
                  ORDER BY wi2.created_at DESC
                 LIMIT 1) AS last_event_status,
            count(*) FILTER (WHERE wi.created_at > (now() - '24:00:00'::interval)) AS event_count_24h,
            count(*) FILTER (WHERE wi.created_at > (now() - '24:00:00'::interval) AND (wi.processing_status = ANY (ARRAY['failed'::text, 'dead_letter'::text]))) AS error_count_24h
           FROM webhook_inbox wi
          WHERE wi.webhook_source_id = ws.id) inbox_agg ON true;

COMMIT;
