-- An outbound job received the credential of its provider whatever its URL was, and nobody asked whose provider it was:
--   * a workflow step can carry override_url, and it can name any operation template by id. A tenant could make the
--     platform, or another tenant, send its provider credential to a URL of its choice;
--   * an auth_config_id in an operation template (Plugin Studio) or in a job was used without checking its provider.
--
-- The one place that attaches credentials now checks, and refuses the job otherwise:
--   * the provider belongs to the organization of the job, or to the platform;
--   * the credential belongs to that provider, and to that organization when another one is its owner;
--   * the URL has the origin that the owner of the provider configured: the operation template or the base URL of the
--     provider. A path or query may differ, so geocoding, the API gateway and WhatsApp keep their own URLs.
-- A job for a client webhook has no provider. Its URL and credential come from the tenant, so its credential must be
-- one of the tenant itself.
--
-- The refusal is terminal, with one of three stable codes: outbound_provider_outside_organization,
-- outbound_credential_not_allowed, outbound_credential_origin_mismatch. No signature or data changes.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- Scheme, host and port. NULL for anything else, user information included, so an odd URL never matches.
CREATE OR REPLACE FUNCTION public.outbound_url_origin_v1(p_url text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT m[1] || '://' || m[2] || ':' || COALESCE(m[4], CASE m[1] WHEN 'https' THEN '443' ELSE '80' END)
    FROM regexp_match(lower(p_url COLLATE "C"), '^(https?)://([a-z0-9._-]+)(:([0-9]{1,5}))?(?:[/?#]|$)') AS m;
$function$;
REVOKE ALL ON FUNCTION public.outbound_url_origin_v1(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.outbound_url_origin_v1(text) TO service_role;

-- Whose work it is. The context of a run or a job names the organization, or a resource that belongs to one.
CREATE OR REPLACE FUNCTION public.outbound_context_organization_v1(p_context jsonb)
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT COALESCE(
    NULLIF(p_context->>'organization_id', '')::uuid,
    (SELECT ws.organization_id FROM public.webhook_sources ws
      WHERE ws.id = COALESCE(NULLIF(p_context->>'source_id', ''), NULLIF(p_context->>'webhook_source_id', ''))::uuid),
    (SELECT c.organization_id FROM public.clients c
      WHERE c.id = NULLIF(p_context->>'client_id', '')::uuid),
    (SELECT c.organization_id FROM public.senders s JOIN public.clients c ON c.id = s.client_id
      WHERE s.id = NULLIF(p_context->>'sender_id', '')::uuid),
    (SELECT r.organization_id FROM public.recipients r
      WHERE r.id = NULLIF(p_context->>'recipient_id', '')::uuid),
    (SELECT ws.organization_id FROM public.webhook_inbox wi JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id
      WHERE wi.id = NULLIF(p_context->>'webhook_id', '')::uuid LIMIT 1),
    (SELECT s.organization_id FROM public.shipments s
      WHERE s.id = NULLIF(p_context->>'shipment_id', '')::uuid),
    (SELECT t.organization_id FROM public.alert_triggers t
      WHERE t.id = NULLIF(p_context->>'alert_trigger_id', '')::uuid));
$function$;
REVOKE ALL ON FUNCTION public.outbound_context_organization_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.outbound_context_organization_v1(jsonb) TO service_role;

-- A run of a template that a tenant owns belongs to that tenant, whatever its context says.
CREATE OR REPLACE FUNCTION public.outbound_run_organization_v1(p_context jsonb, p_workflow_template_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT COALESCE(
    (SELECT public.resolve_organization_id_for_scope_v1(wt.scope_type, wt.scope_id)
       FROM public.workflow_templates wt WHERE wt.id = p_workflow_template_id),
    public.outbound_context_organization_v1(p_context));
$function$;
REVOKE ALL ON FUNCTION public.outbound_run_organization_v1(jsonb, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.outbound_run_organization_v1(jsonb, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.outbound_provider_in_organization_v1(p_provider_id uuid, p_organization_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.providers p
     WHERE p.id = p_provider_id
       AND p.organization_id IN (p_organization_id, '00000000-0000-0000-0000-000000000000'::uuid));
$function$;
REVOKE ALL ON FUNCTION public.outbound_provider_in_organization_v1(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.outbound_provider_in_organization_v1(uuid, uuid) TO service_role;

-- NULL when the job may carry the credential, otherwise the stable code of the refusal.
CREATE OR REPLACE FUNCTION public.outbound_credential_refusal_v1(
  p_organization_id uuid,
  p_provider_id uuid,
  p_operation_template_id uuid,
  p_auth_config_id uuid,
  p_url text
)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_provider_id uuid := p_provider_id;
  v_template public.operation_templates%ROWTYPE;
  v_config record;
BEGIN
  SELECT * INTO v_template FROM public.operation_templates WHERE id = p_operation_template_id;
  v_provider_id := COALESCE(p_provider_id, v_template.provider_id);

  SELECT pac.provider_id, pac.owner_organization_id,
         COALESCE(pac.owner_organization_id, p.organization_id) AS organization_id
    INTO v_config
    FROM public.provider_auth_configs pac
    JOIN public.providers p ON p.id = pac.provider_id
   WHERE pac.id = p_auth_config_id;

  IF v_provider_id IS NULL THEN
    RETURN CASE WHEN v_config.organization_id = p_organization_id THEN NULL
                ELSE 'outbound_credential_not_allowed' END;
  END IF;

  IF NOT public.outbound_provider_in_organization_v1(v_provider_id, p_organization_id) THEN
    RETURN 'outbound_provider_outside_organization';
  END IF;

  IF v_config.provider_id IS DISTINCT FROM v_provider_id
     OR (v_config.owner_organization_id IS NOT NULL
         AND v_config.owner_organization_id IS DISTINCT FROM p_organization_id)
     OR v_template.provider_id <> v_provider_id THEN
    RETURN 'outbound_credential_not_allowed';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM (
        SELECT ot.url_template AS url
          FROM public.operation_templates ot
         WHERE ot.provider_id = v_provider_id
           AND (v_template.id IS NULL OR ot.id = v_template.id)
        UNION ALL
        SELECT unnest(ARRAY[p.metadata->>'base_url', p.metadata->>'baseUrl'])
          FROM public.providers p WHERE p.id = v_provider_id
      ) configured
     WHERE public.outbound_url_origin_v1(configured.url) = public.outbound_url_origin_v1(p_url)
  ) THEN
    RETURN NULL;
  END IF;
  RETURN 'outbound_credential_origin_mismatch';
END;
$function$;
REVOKE ALL ON FUNCTION public.outbound_credential_refusal_v1(uuid, uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_job_call_spec_without_ingress_vault_v1(p_job_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_job RECORD;
    v_template public.operation_templates%ROWTYPE;
    v_template_metadata JSONB := '{}'::jsonb;
    v_spec JSONB;

    v_provider_id UUID := NULL;
    v_operation_template_id UUID := NULL;
    v_auth JSONB := '{}'::jsonb;
    v_mode TEXT := NULL;
    v_auth_type TEXT := NULL;
    v_auth_config_id UUID := NULL;
    v_credentials JSONB := NULL;

    v_url TEXT;
    v_method TEXT;
    v_headers JSONB;
    v_body JSONB;

    v_header_name TEXT;
    v_query_param TEXT;
    v_credential_key TEXT;
    v_api_key TEXT;
    v_username TEXT;
    v_password TEXT;
    v_scheme TEXT;
    v_token TEXT;

    v_field_entry RECORD;
    v_body_field TEXT;
    v_value TEXT;
    v_organization_id UUID;
    v_refusal TEXT;
BEGIN
    SELECT oc.*
    INTO v_job
    FROM public.outbound_calls oc
    WHERE oc.id = p_job_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'get_job_call_spec: job % not found', p_job_id;
    END IF;

    IF v_job.target_type = 'provider' THEN
      v_provider_id := v_job.target_id;
    END IF;

    BEGIN
      v_operation_template_id := NULLIF(v_job.context->>'operation_template_id', '')::UUID;
    EXCEPTION
      WHEN others THEN
        v_operation_template_id := NULL;
    END;

    IF v_operation_template_id IS NOT NULL THEN
      SELECT *
      INTO v_template
      FROM public.operation_templates ot
      WHERE ot.id = v_operation_template_id
      LIMIT 1;

      IF FOUND THEN
        v_template_metadata := COALESCE(v_template.metadata, '{}'::jsonb);
      END IF;
    END IF;

    -- Prefer explicit outbound_calls spec when present; otherwise fall back to operation_templates.
    IF v_job.url IS NOT NULL THEN
      v_url := v_job.url;
      v_method := v_job.method;
      v_headers := COALESCE(v_job.headers, '{}'::jsonb);
      v_body := COALESCE(v_job.body, '{}'::jsonb);
    ELSE
      IF v_template.id IS NULL AND v_provider_id IS NOT NULL THEN
        SELECT *
          INTO v_template
          FROM public.operation_templates ot
         WHERE ot.provider_id = v_provider_id
           AND ot.operation_name = v_job.call_type
         ORDER BY ot.updated_at DESC
         LIMIT 1;

        IF FOUND THEN
          v_template_metadata := COALESCE(v_template.metadata, '{}'::jsonb);
        END IF;
      END IF;

      IF v_template.id IS NULL THEN
        RAISE EXCEPTION 'get_job_call_spec: missing_spec_and_template (job_id=%)', p_job_id;
      END IF;

      v_url := v_template.url_template;
      v_method := v_template.method;
      v_headers := COALESCE(v_template.headers_template, '{}'::jsonb);
      v_body := COALESCE(v_template.body_template, '{}'::jsonb);
    END IF;

    -- Auth config can come from job context (direct jobs) or operation template metadata.
    v_auth := COALESCE(
      v_job.context->'auth',
      v_template_metadata->'auth',
      '{}'::jsonb
    );

    v_mode := NULLIF(v_auth->>'mode', '');
    v_auth_type := NULLIF(v_auth->>'auth_type', '');

    -- Optionally select an auth_config_id (explicit or inferred by provider+auth_type).
    BEGIN
      v_auth_config_id := NULLIF(COALESCE(v_auth->>'auth_config_id', v_job.context->>'auth_config_id'), '')::UUID;
    EXCEPTION
      WHEN others THEN
        v_auth_config_id := NULL;
    END;

    IF v_mode IS NOT NULL OR v_auth_type IS NOT NULL THEN
      v_organization_id := COALESCE(
        (SELECT public.outbound_run_organization_v1(wr.context, wr.workflow_template_id)
           FROM public.workflow_run_steps wrs
           JOIN public.workflow_runs wr ON wr.id = wrs.workflow_run_id
          WHERE wrs.id = v_job.workflow_run_step_id),
        -- The automatic run around a job without a workflow has no organization of its own.
        public.outbound_context_organization_v1(
          jsonb_build_object('shipment_id', v_job.shipment_id) || COALESCE(v_job.context, '{}'::jsonb)),
        (SELECT c.organization_id FROM public.clients c
          WHERE v_job.target_type = 'client' AND c.id = v_job.target_id)
      );
    END IF;

    IF v_auth_config_id IS NULL AND v_provider_id IS NOT NULL AND v_auth_type IS NOT NULL THEN
      SELECT id
        INTO v_auth_config_id
        FROM public.provider_auth_configs
       WHERE provider_id = v_provider_id
         AND auth_type = v_auth_type
          AND NOT marketplace_explicit_only
          -- A credential that an organization stored under a platform provider serves only that organization.
          AND (owner_organization_id IS NULL OR owner_organization_id = v_organization_id)
       ORDER BY (owner_organization_id IS NOT NULL) DESC, created_at DESC
       LIMIT 1;
    END IF;

    IF v_mode IS NOT NULL THEN
      IF v_auth_config_id IS NULL THEN
        RAISE EXCEPTION 'get_job_call_spec: auth_config_missing (mode=% job_id=%)', v_mode, p_job_id;
      END IF;

      v_refusal := public.outbound_credential_refusal_v1(
        v_organization_id, v_provider_id, v_template.id, v_auth_config_id, v_url);
      IF v_refusal IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = v_refusal;
      END IF;

      -- Vault-backed SSOT resolver (falls back to legacy JSONB when needed).
      v_credentials := public.get_provider_auth_credentials(v_auth_config_id);

      IF v_credentials IS NULL THEN
        
        RAISE EXCEPTION 'get_job_call_spec: credentials_missing (auth_config_id=% job_id=%)', v_auth_config_id, p_job_id
          USING DETAIL = CASE WHEN EXISTS (
            SELECT 1 FROM public.provider_auth_configs pac
             WHERE pac.id = v_auth_config_id AND pac.expires_at <= now()
               AND lower(COALESCE(pac.credentials->>'revoked', 'false')) IN ('false', 'f', 'no', 'n', '0', 'off')
          ) THEN 'credential_expired' ELSE '' END;
      END IF;
    END IF;

    IF v_mode = 'api_key_header' THEN
      v_header_name := NULLIF(v_auth->>'header', '');
      v_credential_key := COALESCE(NULLIF(v_auth->>'credential_key', ''), 'api_key');
      v_api_key := NULLIF(v_credentials->>v_credential_key, '');
      IF v_header_name IS NULL THEN
        RAISE EXCEPTION 'get_job_call_spec: auth_header_missing (job_id=%)', p_job_id;
      END IF;
      IF v_api_key IS NULL THEN
        RAISE EXCEPTION 'get_job_call_spec: api_key_missing (credential_key=% job_id=%)', v_credential_key, p_job_id;
      END IF;
      v_headers := jsonb_set(v_headers, ARRAY[v_header_name], to_jsonb(v_api_key), TRUE);
    ELSIF v_mode = 'basic_auth_header' THEN
      v_header_name := NULLIF(v_auth->>'header', '');
      v_scheme := COALESCE(NULLIF(v_auth->>'scheme', ''), 'Basic');
      v_username := NULLIF(v_credentials->>COALESCE(NULLIF(v_auth->>'username_key', ''), 'username'), '');
      v_password := NULLIF(v_credentials->>COALESCE(NULLIF(v_auth->>'password_key', ''), 'password'), '');
      IF v_header_name IS NULL THEN
        RAISE EXCEPTION 'get_job_call_spec: auth_header_missing (job_id=%)', p_job_id;
      END IF;
      IF v_username IS NULL OR v_password IS NULL THEN
        RAISE EXCEPTION 'get_job_call_spec: basic_auth_credentials_missing (job_id=%)', p_job_id;
      END IF;
      v_headers := jsonb_set(
        v_headers,
        ARRAY[v_header_name],
        to_jsonb(v_scheme || ' ' || encode(convert_to(v_username || ':' || v_password, 'utf8'), 'base64')),
        TRUE
      );
    ELSIF v_mode = 'bearer_token_header' THEN
      v_header_name := COALESCE(NULLIF(v_auth->>'header', ''), 'authorization');
      v_scheme := COALESCE(NULLIF(v_auth->>'scheme', ''), 'Bearer');
      v_credential_key := COALESCE(NULLIF(v_auth->>'credential_key', ''), 'token');
      v_token := NULLIF(v_credentials->>v_credential_key, '');
      IF v_token IS NULL THEN
        RAISE EXCEPTION 'get_job_call_spec: bearer_token_missing (credential_key=% job_id=%)', v_credential_key, p_job_id;
      END IF;
      v_headers := jsonb_set(v_headers, ARRAY[v_header_name], to_jsonb(v_scheme || ' ' || v_token), TRUE);
    ELSIF v_mode = 'api_key_query' THEN
      v_query_param := NULLIF(v_auth->>'query_param', '');
      v_credential_key := COALESCE(NULLIF(v_auth->>'credential_key', ''), 'api_key');
      v_api_key := NULLIF(v_credentials->>v_credential_key, '');
      IF v_query_param IS NULL THEN
        RAISE EXCEPTION 'get_job_call_spec: auth_query_param_missing (job_id=%)', p_job_id;
      END IF;
      IF v_api_key IS NULL THEN
        RAISE EXCEPTION 'get_job_call_spec: api_key_missing (credential_key=% job_id=%)', v_credential_key, p_job_id;
      END IF;
      IF position('?' IN v_url) > 0 THEN
        v_url := v_url || '&' || public.urlencode(v_query_param) || '=' || public.urlencode(v_api_key);
      ELSE
        v_url := v_url || '?' || public.urlencode(v_query_param) || '=' || public.urlencode(v_api_key);
      END IF;
    ELSIF v_mode = 'body_fields' THEN
      IF jsonb_typeof(COALESCE(v_auth->'fields', '{}'::jsonb)) <> 'object' THEN
        RAISE EXCEPTION 'get_job_call_spec: body_fields_missing (job_id=%)', p_job_id;
      END IF;

      IF jsonb_typeof(COALESCE(v_body, '{}'::jsonb)) <> 'object' THEN
        v_body := '{}'::jsonb;
      END IF;

      FOR v_field_entry IN SELECT key, value FROM jsonb_each_text(v_auth->'fields') LOOP
        v_body_field := NULLIF(v_field_entry.key, '');
        v_credential_key := NULLIF(v_field_entry.value, '');

        IF v_body_field IS NULL OR v_credential_key IS NULL THEN
          CONTINUE;
        END IF;

        v_value := NULLIF(v_credentials->>v_credential_key, '');
        IF v_value IS NULL THEN
          RAISE EXCEPTION 'get_job_call_spec: body_fields_credential_missing (credential_key=% job_id=%)', v_credential_key, p_job_id;
        END IF;

        v_body := jsonb_set(v_body, ARRAY[v_body_field], to_jsonb(v_value), TRUE);
      END LOOP;
    END IF;

    v_spec := jsonb_build_object(
        'url', v_url,
        'method', v_method,
        'headers', COALESCE(v_headers, '{}'::jsonb),
        'body', COALESCE(v_body, '{}'::jsonb)
    );

    RETURN v_spec;
END;
$function$;
REVOKE ALL ON FUNCTION public.get_job_call_spec_without_ingress_vault_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_claimed_edge_job_call_spec_v1(p_job_id uuid, p_lease_token uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_job RECORD;
  v_spec JSONB;
  v_dispatch JSONB;
  v_error TEXT;
  v_credential_expired BOOLEAN;
  v_org_text TEXT;
BEGIN
  SELECT oc.call_type, oc.url, oc.headers, oc.body, oc.renderer_credential_ref,
    COALESCE(oc.context, '{}'::jsonb) AS context
  INTO v_job
  FROM public.outbound_calls oc
  WHERE oc.id = p_job_id
    AND oc.status = 'in_progress_edge'
    AND oc.edge_lease_token = p_lease_token
    AND oc.lease_expires_at > now()
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'get_claimed_edge_job_call_spec_v1: active lease for job % not found', p_job_id;
  END IF;

  BEGIN
    IF public.outbound_placeholder_url_v1(v_job.url) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'outbound_url_invalid';
    END IF;

    IF v_job.renderer_credential_ref IS NOT NULL THEN
      -- Only HTTP workers need to declare their transport version. SQL callers retain their contract.
      IF current_setting('request.method', true) = 'POST'
         AND (NULLIF(current_setting('request.headers', true), '')::jsonb->>'x-masarx-renderer-transport')
               IS DISTINCT FROM '1' THEN
        UPDATE public.outbound_calls
        SET status = 'pending_edge',
            scheduled_at = lease_expires_at,
            lease_expires_at = NULL,
            edge_lease_token = NULL
        WHERE id = p_job_id;
        RETURN NULL;
      END IF;

      v_spec := public.resolve_label_renderer_edge_config_v1(NULLIF(v_job.context->>'organization_id', '')::uuid);
      IF v_spec->>'state' <> 'ready'
         OR v_spec->>'url' IS DISTINCT FROM v_job.url
         OR (v_spec->>'renderer_credential_ref')::uuid IS DISTINCT FROM v_job.renderer_credential_ref THEN
        RAISE EXCEPTION 'label_renderer_configuration_changed';
      END IF;
      RETURN jsonb_build_object(
        'url', v_job.url, 'method', 'POST', 'body', v_job.body, 'headers', '{}'::jsonb,
        'timeout_seconds', v_spec->'timeout_seconds',
        'renderer_credential_ref', v_job.renderer_credential_ref
      );
    END IF;
    IF v_job.context->>'source' = 'fieldops_hub_pickup'
      AND (NULLIF(current_setting('request.headers', true), '')::jsonb->>'x-masarx-hub-pickup-transport') IS DISTINCT FROM '1' THEN
      UPDATE public.outbound_calls SET status = 'pending_edge', scheduled_at = lease_expires_at,
        lease_expires_at = NULL, edge_lease_token = NULL WHERE id = p_job_id;
      RETURN NULL;
    END IF;
    v_spec := public.get_job_call_spec(p_job_id);
    v_dispatch := COALESCE(v_job.context->'edge_dispatch', '{}'::jsonb);
    -- Keep a credential-enriched spec together, including its vetted destination.
    IF (v_spec->>'url') IS DISTINCT FROM v_job.url
       OR (v_spec->'headers') IS DISTINCT FROM COALESCE(v_job.headers, '{}'::jsonb)
       OR (v_spec->'body') IS DISTINCT FROM COALESCE(v_job.body, '{}'::jsonb) THEN
      v_dispatch := jsonb_build_object('timeout_seconds', v_dispatch->'timeout_seconds');
    END IF;
    v_spec := v_spec || jsonb_build_object(
      'url', COALESCE(v_dispatch->>'url', v_spec->>'url'),
      'headers', public.outbound_dispatch_headers_v1(
        COALESCE(v_dispatch->>'url', v_spec->>'url'),
        COALESCE(v_dispatch->'headers', v_spec->'headers'),
        p_job_id
      )
    );
    IF v_job.context->>'source' = 'fieldops_hub_pickup' THEN
      v_dispatch := jsonb_set(v_dispatch, '{body}', public.fieldops_hub_pickup_dispatch_body_v1(
        p_job_id, COALESCE(v_dispatch->'body', v_spec->'body', '{}'::jsonb)));
      IF v_dispatch IS NULL THEN RAISE EXCEPTION 'hub_pickup_message_unavailable'; END IF;
    END IF;
  EXCEPTION
    WHEN others THEN
      GET STACKED DIAGNOSTICS v_error = PG_EXCEPTION_DETAIL;
      v_credential_expired := SQLSTATE = 'P0001' AND v_error = 'credential_expired';
      -- Resolver errors can contain request data. Persist only stable category codes.
      v_error := CASE
        WHEN v_credential_expired THEN 'credential_expired'
        WHEN SQLERRM IN (
          'outbound_url_invalid', 'label_renderer_configuration_changed',
          'outbound_provider_outside_organization', 'outbound_credential_not_allowed',
          'outbound_credential_origin_mismatch'
        ) THEN SQLERRM
        ELSE 'outbound_spec_resolution_failed'
      END;
      UPDATE public.outbound_calls oc
      SET
        status = CASE WHEN v_credential_expired THEN 'pending_edge' ELSE 'permanently_failed' END,
        scheduled_at = CASE WHEN v_credential_expired THEN now() + interval '1 minute' ELSE oc.scheduled_at END,
        error_message = v_error,
        completed_at = CASE WHEN NOT v_credential_expired THEN now() END,
        lease_expires_at = NULL,
        edge_lease_token = NULL
      WHERE oc.id = p_job_id
        AND oc.status = 'in_progress_edge'
        AND oc.edge_lease_token = p_lease_token
        AND oc.lease_expires_at > now();

      IF NOT FOUND THEN
        RAISE EXCEPTION 'get_claimed_edge_job_call_spec_v1: lease for job % changed during spec resolution', p_job_id;
      END IF;

      IF v_credential_expired THEN
        RETURN NULL;
      END IF;

      v_org_text := COALESCE(v_job.context->>'organization_id', '');
      IF v_org_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        BEGIN
          PERFORM public.log_decision(
            p_organization_id := v_org_text::UUID,
            p_decision_category := 'outbound_call',
            p_resource_type := 'outbound_call',
            p_resource_id := p_job_id,
            p_decision_point := 'edge_claim_spec',
            p_decision_outcome := 'permanently_failed',
            p_performed_by_system := 'get_claimed_edge_job_call_spec_v1',
            p_correlation_id := NULL,
            p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
              'call_type', v_job.call_type,
              'reason', 'spec_resolution_failed',
              'error', v_error
            )),
            p_decision_reason := 'Claimed Edge job has an invalid call specification.'
          );
        EXCEPTION WHEN OTHERS THEN
          IF v_error <> 'outbound_url_invalid' THEN
            RAISE;
          END IF;
          -- Preserve the terminal URL rejection if its audit insert fails.
          RAISE WARNING 'outbound_edge_claim_spec_audit_failed';
        END;
      END IF;
      RETURN NULL;
  END;

  RETURN jsonb_build_object(
    'url', v_spec->>'url',
    'method', COALESCE(upper(v_dispatch->>'method'), upper(v_spec->>'method'), 'POST'),
    'headers', v_spec->'headers',
    'body', COALESCE(v_dispatch->'body', v_spec->'body', '{}'::jsonb),
    'timeout_seconds', COALESCE(
      NULLIF(v_dispatch->>'timeout_seconds', '')::INT,
      NULLIF(v_spec->>'timeout_seconds', '')::INT,
      30
    )
  ) || CASE WHEN v_spec->>'url' COLLATE "C" ~* '^http://' THEN
    jsonb_build_object('http_allowed_host',
      substring(lower((v_spec->>'url') COLLATE "C") FROM '^http://([a-z0-9.-]+)'))
  ELSE '{}'::jsonb END
  || CASE WHEN v_job.context->>'source' = 'fieldops_hub_pickup' THEN
    jsonb_build_object('sensitive_recipient_message', true)
  ELSE '{}'::jsonb END;
END;
$function$;
REVOKE ALL ON FUNCTION public.get_claimed_edge_job_call_spec_v1(uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_claimed_edge_job_call_spec_v1(uuid,uuid) TO service_role, edge_api_caller_role;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_outbound_http_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_operation public.operation_templates%ROWTYPE;
  v_payload JSONB;
  v_dispatch JSONB;
  v_priority INT;
  v_outbound_id UUID;
  v_response workflow_handler_response;
  v_context JSONB;
BEGIN
  IF NOT (p_step.metadata ? 'operation_template_id') THEN
    RAISE EXCEPTION 'execute_outbound_http_v1: metadata missing operation_template_id for step %', p_step.id;
  END IF;

  SELECT *
  INTO v_operation
  FROM public.operation_templates
  WHERE id = (p_step.metadata->>'operation_template_id')::UUID;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'execute_outbound_http_v1: operation template % not found for step %',
      p_step.metadata->>'operation_template_id',
      p_step.id;
  END IF;

  -- The template id comes from step metadata, which the tenant writes. Never send its data to, or use, a provider of
  -- another organization.
  IF NOT public.outbound_provider_in_organization_v1(
    v_operation.provider_id,
    COALESCE(
      public.outbound_run_organization_v1(p_run.context, p_run.workflow_template_id),
      (SELECT g.organization_id FROM public.geocoding_extract_context(p_run) g))
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'outbound_provider_outside_organization',
      DETAIL = format('operation_template_id=%s step=%s', v_operation.id, p_step.id);
  END IF;

  v_payload := public.safe_jsonpath_query_first(
    jsonb_build_object(
      'context', COALESCE(p_run.context, '{}'::jsonb),
      'transformed_payload', COALESCE(p_run.context->'transformed_payload', '{}'::jsonb)
    ),
    COALESCE(p_step.metadata->>'payload_path', '$.transformed_payload')
  );

  IF v_payload IS NULL THEN
    v_payload := COALESCE(p_run.context->'transformed_payload', '{}'::jsonb);
  END IF;

  v_dispatch := public.build_outbound_call_dispatch_from_operation_template_v1(
    v_operation.id,
    COALESCE(p_run.context, '{}'::jsonb),
    v_payload,
    COALESCE(p_step.metadata, '{}'::jsonb),
    NULL
  );

  v_priority := COALESCE(NULLIF(p_step.metadata->>'priority', '')::INT, 90);

  v_context := jsonb_strip_nulls(
    jsonb_build_object(
      'workflow_run_id', p_step.workflow_run_id,
      'workflow_run_step_id', p_step.id,
      'operation_template_id', v_dispatch->>'operation_template_id',
      'operation_name', v_dispatch->>'operation_name',
      'organization_id', COALESCE(p_run.context->>'organization_id', NULL),
      'client_id', COALESCE(p_run.context->>'client_id', NULL),
      'sender_id', COALESCE(p_run.context->>'sender_id', NULL),
      'source_id', COALESCE(p_run.context->>'source_id', NULL),
      'payload', v_payload
    )
  );

  INSERT INTO public.outbound_calls (
    call_type,
    target_type,
    target_id,
    method,
    url,
    headers,
    body,
    priority,
    max_retries,
    context,
    correlation_id,
    workflow_run_step_id
  )
  VALUES (
    v_dispatch->>'call_type',
    'provider',
    (v_dispatch->>'provider_id')::UUID,
    v_dispatch->>'method',
    v_dispatch->>'url',
    COALESCE(v_dispatch->'headers', '{}'::jsonb),
    COALESCE(v_dispatch->'body', '{}'::jsonb),
    v_priority,
    p_step.max_retries,
    v_context,
    CASE
      WHEN p_run.context ? 'correlation_id' THEN (p_run.context->>'correlation_id')::UUID
      ELSE NULL
    END,
    p_step.id
  )
  RETURNING id INTO v_outbound_id;

  UPDATE public.workflow_run_steps
  SET operation_result = jsonb_build_object(
      'outbound_call_id', v_outbound_id,
      'headers', COALESCE(v_dispatch->'headers', '{}'::jsonb),
      'body', COALESCE(v_dispatch->'body', '{}'::jsonb)
    ),
    updated_at = now()
  WHERE id = p_step.id;

  v_response.status := 'in_progress';
  v_response.operation_result := jsonb_build_object(
    'outbound_call_id', v_outbound_id,
    'headers', COALESCE(v_dispatch->'headers', '{}'::jsonb),
    'body', COALESCE(v_dispatch->'body', '{}'::jsonb)
  );
  v_response.context_patch := jsonb_build_object('last_outbound_call_id', v_outbound_id);

  RETURN v_response;
END;
$function$;
REVOKE ALL ON FUNCTION workflow_handlers.execute_outbound_http_v1(public.workflow_run_steps,public.workflow_runs,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION workflow_handlers.execute_outbound_http_v1(public.workflow_run_steps,public.workflow_runs,jsonb) TO PUBLIC, service_role;

CREATE OR REPLACE FUNCTION public.worker_action_call_supplier_api(p_webhook_id uuid, p_action jsonb, p_context jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_operation_text TEXT;
    v_operation_id UUID;
    v_operation operation_templates%ROWTYPE;
    v_outbound_id UUID;
    v_priority INT := 100;
    v_max_retries INT := NULL;
    v_org UUID := NULL;
    v_correlation UUID := NULL;
BEGIN
    v_operation_text := COALESCE(
        p_action->>'operation_template_id',
        p_action->'arguments'->>'operation_template_id'
    );

    IF v_operation_text IS NULL OR btrim(v_operation_text) = '' THEN
        RETURN jsonb_build_object(
            'handler_key', 'call_supplier_api',
            'status', 'skipped',
            'reason', 'missing_operation_template_id'
        );
    END IF;

    BEGIN
        v_operation_id := v_operation_text::UUID;
    EXCEPTION WHEN OTHERS THEN
        RETURN jsonb_build_object(
            'handler_key', 'call_supplier_api',
            'status', 'skipped',
            'reason', 'invalid_operation_template_id'
        );
    END;

    SELECT * INTO v_operation
    FROM operation_templates
    WHERE id = v_operation_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'handler_key', 'call_supplier_api',
            'status', 'skipped',
            'reason', 'operation_template_not_found'
        );
    END IF;

    IF NOT public.outbound_provider_in_organization_v1(
        v_operation.provider_id,
        public.outbound_context_organization_v1(
            COALESCE(p_context, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object('webhook_id', p_webhook_id)))
    ) THEN
        RETURN jsonb_build_object(
            'handler_key', 'call_supplier_api',
            'status', 'skipped',
            'reason', 'outbound_provider_outside_organization'
        );
    END IF;

    BEGIN
        v_priority := COALESCE((p_action->'arguments'->>'priority')::INT, 100);
    EXCEPTION WHEN OTHERS THEN
        v_priority := 100;
    END;

    -- Resolve organization from context for settings ladder
    IF p_context ? 'organization_id' AND (p_context->>'organization_id') <> '' THEN
        BEGIN
            v_org := (p_context->>'organization_id')::UUID;
        EXCEPTION WHEN OTHERS THEN
            v_org := NULL;
        END;
    END IF;

    -- Settings-driven retries: step arg -> tenant defaults -> global defaults
    v_max_retries := COALESCE(
        (p_action->'arguments'->>'max_retries')::INT,
        CASE
            WHEN v_org IS NOT NULL THEN NULLIF(resolve_settings('workflow_defaults', 'tenant', v_org)->>'max_retries', '')::INT
            ELSE NULL
        END,
        NULLIF(resolve_settings('workflow_defaults', 'global', NULL)->>'max_retries', '')::INT
    );

    INSERT INTO outbound_calls (
        call_type, target_type, target_id, method, url, headers, body,
        priority, max_retries, context, correlation_id
    )
    VALUES (
        'provider_api', 'provider', v_operation.provider_id,
        v_operation.method, v_operation.url_template,
        COALESCE(v_operation.headers_template, '{}'::jsonb),
        COALESCE(v_operation.body_template, '{}'::jsonb),
        v_priority, v_max_retries,
        jsonb_build_object(
            'webhook_id', p_webhook_id,
            'action', p_action,
            'transformed_payload', p_context->'transformed_payload'
        ),
        CASE WHEN p_context ? 'correlation_id' AND (p_context->>'correlation_id') <> ''
             THEN (p_context->>'correlation_id')::UUID ELSE NULL END
    ) RETURNING id INTO v_outbound_id;

    IF p_context ? 'correlation_id' AND (p_context->>'correlation_id') <> '' THEN
        BEGIN v_correlation := (p_context->>'correlation_id')::UUID; EXCEPTION WHEN OTHERS THEN v_correlation := NULL; END;
    END IF;

    IF v_org IS NOT NULL THEN
        PERFORM log_decision(
            p_organization_id := v_org,
            p_decision_category := 'webhook_processing',
            p_resource_type := 'webhook_inbox',
            p_resource_id := p_webhook_id,
            p_decision_point := 'workflow_followup_action:call_supplier_api',
            p_decision_outcome := 'create_job',
            p_performed_by_system := 'webhook_processor_worker',
            p_correlation_id := v_correlation,
            p_decision_inputs := jsonb_build_object('action', p_action, 'outbound_call_id', v_outbound_id),
            p_decision_reason := NULL
        );
    END IF;

    RETURN jsonb_build_object('handler_key','call_supplier_api','status','queued','outbound_call_id',v_outbound_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.worker_action_call_supplier_api(uuid,jsonb,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.worker_action_call_supplier_api(uuid,jsonb,jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.apply_outbound_call_failover_v1(p_job_id uuid, p_candidate jsonb, p_performed_by_system text DEFAULT 'system'::text, p_correlation_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_job public.outbound_calls%ROWTYPE;
  v_run public.workflow_runs%ROWTYPE;
  v_step public.workflow_run_steps%ROWTYPE;
  v_dispatch JSONB;
  v_payload JSONB := '{}'::jsonb;
  v_context JSONB := '{}'::jsonb;
  v_step_metadata JSONB := '{}'::jsonb;
  v_org UUID;
BEGIN
  IF COALESCE((p_candidate->>'applied')::BOOLEAN, FALSE) IS DISTINCT FROM TRUE THEN
    RETURN jsonb_build_object('applied', FALSE, 'reason', COALESCE(p_candidate->>'reason', 'candidate_not_applied'));
  END IF;

  SELECT *
  INTO v_job
  FROM public.outbound_calls
  WHERE id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('applied', FALSE, 'reason', 'job_not_found');
  END IF;

  IF v_job.workflow_run_step_id IS NOT NULL THEN
    SELECT *
    INTO v_step
    FROM public.workflow_run_steps
    WHERE id = v_job.workflow_run_step_id;

    IF FOUND THEN
      SELECT *
      INTO v_run
      FROM public.workflow_runs
      WHERE id = v_step.workflow_run_id;

      v_context := COALESCE(v_run.context, '{}'::jsonb);
      v_step_metadata := COALESCE(v_step.metadata, '{}'::jsonb);
      v_payload := public.safe_jsonpath_query_first(
        jsonb_build_object(
          'context', COALESCE(v_run.context, '{}'::jsonb),
          'transformed_payload', COALESCE(v_run.context->'transformed_payload', '{}'::jsonb)
        ),
        COALESCE(v_step.metadata->>'payload_path', '$.transformed_payload')
      );
      IF v_payload IS NULL THEN
        v_payload := COALESCE(v_run.context->'transformed_payload', '{}'::jsonb);
      END IF;
    END IF;
  END IF;

  IF v_context = '{}'::jsonb THEN
    v_context := COALESCE(v_job.context, '{}'::jsonb);
  END IF;

  IF v_payload IS NULL OR v_payload = 'null'::jsonb THEN
    v_payload := COALESCE(v_job.context->'payload', v_job.body, '{}'::jsonb);
  END IF;

  -- A full URL in the step belongs to the provider that failed. The next provider keeps it only for its own origin.
  IF NOT EXISTS (
    SELECT 1 FROM public.operation_templates ot
     WHERE ot.id = (p_candidate->>'to_operation_template_id')::UUID
       AND public.outbound_url_origin_v1(ot.url_template)
           = public.outbound_url_origin_v1(v_step_metadata->>'override_url')
  ) THEN
    v_step_metadata := v_step_metadata - 'override_url';
  END IF;

  v_dispatch := public.build_outbound_call_dispatch_from_operation_template_v1(
    (p_candidate->>'to_operation_template_id')::UUID,
    v_context,
    v_payload,
    v_step_metadata,
    NULL
  );

  UPDATE public.outbound_calls
  SET
    target_id = (v_dispatch->>'provider_id')::UUID,
    method = v_dispatch->>'method',
    url = v_dispatch->>'url',
    headers = COALESCE(v_dispatch->'headers', '{}'::jsonb),
    body = COALESCE(v_dispatch->'body', '{}'::jsonb),
    context = jsonb_strip_nulls(
      (COALESCE(public.outbound_calls.context, '{}'::jsonb) - 'edge_dispatch')
      || jsonb_build_object(
        'operation_template_id', v_dispatch->>'operation_template_id',
        'operation_name', v_dispatch->>'operation_name',
        'payload', v_payload,
        'failover', jsonb_build_object(
          'active_provider_id', p_candidate->>'to_provider_id',
          'active_provider_name', p_candidate->>'to_provider_name',
          'last_trigger', p_candidate->>'trigger',
          'history', COALESCE(COALESCE(public.outbound_calls.context#>'{failover,history}', '[]'::jsonb), '[]'::jsonb)
            || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
              'at', now(),
              'from_provider_id', p_candidate->>'from_provider_id',
              'from_provider_name', p_candidate->>'from_provider_name',
              'to_provider_id', p_candidate->>'to_provider_id',
              'to_provider_name', p_candidate->>'to_provider_name',
              'from_operation_template_id', p_candidate->>'from_operation_template_id',
              'to_operation_template_id', p_candidate->>'to_operation_template_id',
              'trigger', p_candidate->>'trigger',
              'status_code', p_candidate->'status_code',
              'error', p_candidate->>'error'
            )))
        )
      )
    ),
    updated_at = now()
  WHERE id = p_job_id;

  v_org := public.resolve_organization_id_strict('provider', (p_candidate->>'from_provider_id')::UUID);

  PERFORM public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'provider_selection',
    p_resource_type := 'outbound_call',
    p_resource_id := p_job_id,
    p_decision_point := 'failover_resolution',
    p_decision_outcome := 'failed_over',
    p_performed_by_system := COALESCE(NULLIF(btrim(p_performed_by_system), ''), 'system'),
    p_correlation_id := p_correlation_id,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'trigger', p_candidate->>'trigger',
      'status_code', p_candidate->'status_code',
      'error', p_candidate->>'error',
      'from_provider_id', p_candidate->>'from_provider_id',
      'to_provider_id', p_candidate->>'to_provider_id',
      'operation_name', p_candidate->>'operation_name'
    )),
    p_decision_reason := format(
      'Outbound call failover applied from provider %s to provider %s.',
      COALESCE(p_candidate->>'from_provider_name', p_candidate->>'from_provider_id'),
      COALESCE(p_candidate->>'to_provider_name', p_candidate->>'to_provider_id')
    )
  );

  RETURN jsonb_build_object(
    'applied', TRUE,
    'provider_id', v_dispatch->>'provider_id',
    'operation_template_id', v_dispatch->>'operation_template_id',
    'url', v_dispatch->>'url'
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.apply_outbound_call_failover_v1(uuid,jsonb,text,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_outbound_call_failover_v1(uuid,jsonb,text,uuid) TO service_role;

COMMIT;
