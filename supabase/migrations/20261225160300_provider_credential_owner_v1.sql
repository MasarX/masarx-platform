-- A stored provider credential has an owner organization.
--
-- Providers can be shared (the nil organization) and any tenant can store its credential on one. Nothing recorded whose
-- credential it was. Intake accepted a request without a bound credential when exactly one existed for the provider,
-- and the dispatcher then signed it with the newest one, so one tenant's request could go out with another tenant's
-- credential. A tenant could also bind any credential on a shared provider, or name any stored secret.
--
-- owner_organization_id: the organization that may use the credential. NULL means the platform shares it with everyone.
-- owner_unresolved: true for an old credential whose owner is not certain. Nobody can use it until a platform account
--   sets the owner with ui_upsert_provider_auth_config_v1 {config_id, owner_organization_id}, where null shares it.
--
-- A request without a bound credential uses the organization's own credential, else a shared one, else it fails with
-- provider_auth_config_missing. A bound credential is checked when it is bound, at intake and when the request is sent.
--
-- Additive: two new columns, no signature, return shape or grant changes. Code of the prior release that inserts a
-- credential without an owner gets the right one from the trigger below.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- When an organization is deleted its credentials go with it. SET NULL would share them with everyone.
ALTER TABLE public.provider_auth_configs
  ADD COLUMN IF NOT EXISTS owner_organization_id uuid REFERENCES public.organizations(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS owner_unresolved boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_provider_auth_configs_owner_organization_id
  ON public.provider_auth_configs (owner_organization_id);
COMMENT ON COLUMN public.provider_auth_configs.owner_organization_id IS
  'Organization that may use the credential. NULL: the platform shares it with every organization.';
COMMENT ON COLUMN public.provider_auth_configs.owner_unresolved IS
  'The owner of an older credential is not certain. Nobody can use it until a platform account sets the owner.';

-- Backfill, from evidence that is certain. In order:
-- 1. The provider belongs to an organization: that organization.
-- 2. On a shared provider, a setting, a binding decision or a plugin rotation written in the same transaction as the
--    credential names the organization that created it. More than one organization at once is a platform seed: shared.
-- 3. A global setting uses it: shared.
-- 4. Exactly one organization has ever used it in its settings: that organization.
-- 5. Nobody has: shared, unless its secret is labelled as created by a tenant binding or plugin rotation: unresolved.
-- 6. Several organizations have, or one that is no longer known: shared when its secret is labelled as created by the platform console or a platform
--    script, or is stored in the older plain form that only the platform wrote. Otherwise unresolved.
WITH shared_provider_credential AS (
  SELECT pac.id, pac.created_at, COALESCE(s.description, '') AS secret_label,
         pac.credentials_vault_id IS NULL AND pac.credentials ->> 'revoked' IS NULL AS is_plain
  FROM public.provider_auth_configs pac
  JOIN public.providers p ON p.id = pac.provider_id
  LEFT JOIN vault.secrets s ON s.id = pac.credentials_vault_id
  WHERE p.organization_id = '00000000-0000-0000-0000-000000000000'::uuid
), setting_use AS (
  SELECT ref.value #>> '{}' AS auth_config_id, sv.created_at,
         public.resolve_organization_id_for_scope_v1(sv.scope_type, sv.scope_id) AS organization_id,
         sv.scope_type = public.get_root_scope_type_key_v1() AS is_global
  FROM public.settings_versions sv
  CROSS JOIN LATERAL jsonb_path_query(sv.value, '$.**.auth_config_id') AS ref(value)
  WHERE EXISTS (SELECT 1 FROM shared_provider_credential)
    AND sv.value::text LIKE '%"auth_config_id"%'
), used_by AS (
  SELECT c.id, u.organization_id, u.is_global, u.created_at = c.created_at AS at_creation
  FROM shared_provider_credential c
  JOIN setting_use u ON u.auth_config_id = c.id::text
  UNION ALL
  SELECT c.id, d.organization_id, FALSE, d."timestamp" = c.created_at
  FROM shared_provider_credential c
  JOIN public.decision_log d ON d.decision_inputs ->> 'auth_config_id' = c.id::text
   AND d.resource_type = 'settings' AND d.decision_point = 'provider_account_credential_bound'
  UNION ALL
  SELECT c.id, e.organization_id, FALSE, TRUE
  FROM shared_provider_credential c
  JOIN public.integration_plugin_approval_events e ON e.payload ->> 'auth_config_id' = c.id::text
   AND e.action = 'rotated_credentials'
), used_by_kind AS (
  SELECT id, at_creation,
         is_global OR organization_id = '00000000-0000-0000-0000-000000000000'::uuid AS is_platform,
         NULLIF(organization_id, '00000000-0000-0000-0000-000000000000'::uuid)::text AS organization_id
  FROM used_by
), evidence AS (
  SELECT c.id, c.secret_label, c.is_plain,
         count(DISTINCT u.organization_id) FILTER (WHERE u.at_creation) AS creators,
         min(u.organization_id) FILTER (WHERE u.at_creation) AS creator,
         COALESCE(bool_or(u.is_platform) FILTER (WHERE u.at_creation), FALSE) AS created_by_platform,
         COALESCE(bool_or(u.is_platform), FALSE) AS used_by_platform,
         count(DISTINCT u.organization_id) AS users,
         min(u.organization_id) AS only_user,
         -- A setting of a source or client that was deleted: somebody used it, but nobody knows who.
         COALESCE(bool_or(u.is_platform IS NOT TRUE AND u.organization_id IS NULL) FILTER (WHERE u.id IS NOT NULL), FALSE)
           AS used_by_unknown
  FROM shared_provider_credential c
  LEFT JOIN used_by_kind u ON u.id = c.id
  GROUP BY c.id, c.secret_label, c.is_plain
), decided AS (
  SELECT e.*,
    CASE
      WHEN creators = 1 AND NOT created_by_platform THEN 'owner'
      WHEN creators > 1 OR used_by_platform THEN 'shared'
      WHEN users = 1 AND NOT used_by_unknown THEN 'owner'
      WHEN users = 0 AND NOT used_by_unknown THEN
        CASE WHEN secret_label LIKE 'Console V2 provider account credential binding %'
               OR secret_label LIKE 'Console V2 integration plugin credential rotation %'
          THEN 'unresolved' ELSE 'shared' END
      WHEN is_plain
        OR secret_label LIKE 'Console V2 provider credential %'
        OR secret_label LIKE 'provider\_auth\_configs credentials (%' THEN 'shared'
      ELSE 'unresolved'
    END AS decision
  FROM evidence e
), resolved AS (
  SELECT id, CASE WHEN decision = 'owner' THEN COALESCE(creator, only_user) END::uuid AS owner_id,
         decision = 'unresolved' AS unresolved
  FROM decided
  UNION ALL
  SELECT pac.id, p.organization_id, FALSE
  FROM public.provider_auth_configs pac
  JOIN public.providers p ON p.id = pac.provider_id
  WHERE p.organization_id <> '00000000-0000-0000-0000-000000000000'::uuid
)
UPDATE public.provider_auth_configs pac
   SET owner_organization_id = r.owner_id,
       owner_unresolved = r.unresolved
  FROM resolved r
 WHERE r.id = pac.id
   AND (r.owner_id IS NOT NULL OR r.unresolved);

DO $$
DECLARE v_unresolved bigint;
BEGIN
  SELECT count(*) INTO v_unresolved FROM public.provider_auth_configs WHERE owner_unresolved;
  IF v_unresolved > 0 THEN
    RAISE WARNING '% provider credentials have no certain owner. Set owner_organization_id before they can be used.', v_unresolved;
  END IF;
END;
$$;

-- The provider's organization always owns a credential on its own provider. On a shared provider a tenant's credential
-- belongs to the tenant, also when the caller does not say so.
CREATE OR REPLACE FUNCTION public.provider_auth_config_set_owner_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_nil_org CONSTANT uuid := '00000000-0000-0000-0000-000000000000'::uuid;
  v_provider_org uuid;
BEGIN
  SELECT p.organization_id INTO v_provider_org FROM public.providers p WHERE p.id = NEW.provider_id;

  IF v_provider_org <> v_nil_org THEN
    NEW.owner_organization_id := v_provider_org;
  ELSE
    NEW.owner_organization_id := NULLIF(NEW.owner_organization_id, v_nil_org);
    IF TG_OP = 'INSERT' AND NEW.owner_organization_id IS NULL AND auth.uid() IS NOT NULL
       AND public.request_role_is_service_v1() IS NOT TRUE AND public.is_platform_user() IS NOT TRUE THEN
      NEW.owner_organization_id := public.current_user_org_id();
      NEW.owner_unresolved := NEW.owner_organization_id IS NULL;
    END IF;
  END IF;

  IF NEW.owner_organization_id IS NOT NULL THEN
    NEW.owner_unresolved := FALSE;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.provider_auth_config_set_owner_v1() FROM PUBLIC, anon, authenticated, service_role;

-- The name sorts before audit_row_change, so the audit entry has the owner.
CREATE TRIGGER a00_provider_auth_config_owner
BEFORE INSERT OR UPDATE OF provider_id, owner_organization_id, owner_unresolved ON public.provider_auth_configs
FOR EACH ROW EXECUTE FUNCTION public.provider_auth_config_set_owner_v1();

-- One rule for who may use a credential. False for an unknown id.
CREATE OR REPLACE FUNCTION public.provider_auth_config_usable_by_org_v1(p_auth_config_id uuid, p_organization_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.provider_auth_configs pac
    WHERE pac.id = p_auth_config_id
      AND NOT pac.owner_unresolved
      AND (pac.owner_organization_id IS NULL OR pac.owner_organization_id = p_organization_id)
  );
$function$;
REVOKE ALL ON FUNCTION public.provider_auth_config_usable_by_org_v1(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.provider_auth_config_usable_by_org_v1(uuid, uuid) TO service_role;

-- A stored secret belongs to an organization when only credentials of that organization use it.
CREATE OR REPLACE FUNCTION public.provider_auth_secret_owned_by_org_v1(p_vault_id uuid, p_organization_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT COALESCE(bool_and(owner_id IS NOT DISTINCT FROM p_organization_id), FALSE)
  FROM (
    SELECT pac.owner_organization_id AS owner_id
    FROM public.provider_auth_configs pac WHERE pac.credentials_vault_id = p_vault_id
    UNION ALL
    SELECT ic.organization_id
    FROM public.integration_connections ic WHERE ic.credentials_vault_id = p_vault_id
  ) AS holder;
$function$;
REVOKE ALL ON FUNCTION public.provider_auth_secret_owned_by_org_v1(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.provider_auth_secret_owned_by_org_v1(uuid, uuid) TO service_role;

-- Intake: check the bound credential, count only credentials the organization may use.
CREATE OR REPLACE FUNCTION public.workflow_intake_api_gateway_base_v1(p_token text, p_method text, p_path text, p_query_string text DEFAULT NULL::text, p_headers jsonb DEFAULT '{}'::jsonb, p_body jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_method TEXT := upper(COALESCE(p_method, ''));
  v_path TEXT := public.normalize_api_path(p_path);
  v_query TEXT := COALESCE(p_query_string, '');
  v_query_projection TEXT;
  v_url_projection TEXT;
  v_headers JSONB := COALESCE(p_headers, '{}'::jsonb);
  v_body JSONB := COALESCE(p_body, '{}'::jsonb);

  v_source RECORD;
  v_org UUID;
  v_client UUID;
  v_sender UUID;

  v_corr UUID;
  v_corr_text TEXT;
  v_rate_limit INT;
  v_window TIMESTAMPTZ;
  v_count INT;

  v_route JSONB;
  v_route_id UUID;
  v_settings_resolution_id UUID;
  v_path_params JSONB;
  v_route_row public.api_routes%ROWTYPE;

  v_provider_id UUID;
  v_base_url TEXT;
  v_upstream_path TEXT;
  v_upstream_method TEXT;
  v_url TEXT;

  v_policy JSONB;
  v_delivery JSONB;
  v_delivery_mode TEXT;
  v_timeout_seconds INT;

  v_auth JSONB;
  v_auth_mode TEXT;
  v_auth_type TEXT;
  v_auth_fields JSONB;
  v_safe_body JSONB;
  v_safe_headers JSONB;

  v_provider_account_policy JSONB;
  v_provider_account_category TEXT;
  v_provider_account_required BOOLEAN;
  v_provider_account_require_company_id BOOLEAN;
  v_provider_account_require_auth_config_id BOOLEAN;
  v_provider_account JSONB;
  v_provider_account_settings_id UUID;
  v_provider_account_settings_version_id UUID;
  v_provider_account_scope_type TEXT;
  v_provider_account_scope_id UUID;
  v_provider_account_version INT;
  v_provider_account_scope_path JSONB;
  v_provider_account_settings_resolution_id UUID;
  v_provider_account_company_id TEXT;
  v_path_company_id TEXT;
  v_provider_account_auth_config_id UUID;
  v_auth_config_count INT;
  v_shared_auth_config_count INT;

  v_outbound_headers JSONB;
  v_header_defaults JSONB;
  v_header_overrides JSONB;
  v_header_render_context JSONB;
  v_header_entry RECORD;
  v_header_name TEXT;
  v_header_value TEXT;

  v_request_id UUID;
  v_outbound_id UUID;

  -- Optional workflow mode (route.policy.workflow)
  v_workflow JSONB;
  v_workflow_enabled BOOLEAN;
  v_workflow_template_name TEXT;
  v_workflow_template_id UUID;
  v_workflow_run_id UUID;
  v_workflow_context JSONB;
BEGIN
  IF p_token IS NULL OR btrim(p_token) = '' THEN
    RETURN jsonb_build_object('action', 'error', 'status', 401, 'body', jsonb_build_object('error', 'missing_token'));
  END IF;

  SELECT * INTO v_source
  FROM public.get_webhook_source_by_token(p_token)
  LIMIT 1;

  IF v_source.id IS NULL OR COALESCE(v_source.enabled, FALSE) IS FALSE THEN
    RETURN jsonb_build_object('action', 'error', 'status', 401, 'body', jsonb_build_object('error', 'invalid_token'));
  END IF;

  v_org := v_source.organization_id;
  v_sender := v_source.sender_id;
  v_client := v_source.client_id;

  -- Correlation ID handling:
  -- - Prefer client-provided x-correlation-id (or x-request-id) when valid UUID.
  -- - Otherwise use existing request.correlation_id or generate a new one.
  v_corr_text := NULLIF(v_headers->>'x-correlation-id', '');
  IF v_corr_text IS NULL THEN
    v_corr_text := NULLIF(v_headers->>'x-request-id', '');
  END IF;

  IF v_corr_text IS NOT NULL
    AND v_corr_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  THEN
    v_corr := v_corr_text::UUID;
    PERFORM set_config('request.correlation_id', v_corr::text, true);
  ELSE
    v_corr := public.current_correlation_id();
    IF v_corr IS NULL THEN
      v_corr := gen_random_uuid();
      PERFORM set_config('request.correlation_id', v_corr::text, true);
    END IF;
  END IF;

  -- Normalize query string (accept '?a=b' or 'a=b').
  IF v_query IS NOT NULL AND left(v_query, 1) = '?' THEN
    v_query := substring(v_query FROM 2);
  END IF;

  -- Rate limiting (per source, per hour) using webhook_sources.rate_limit_per_hour.
  SELECT rate_limit_per_hour INTO v_rate_limit
  FROM public.webhook_sources
  WHERE id = v_source.id;

  v_rate_limit := COALESCE(v_rate_limit, 0);
  v_window := date_trunc('hour', v_now);

  IF v_rate_limit > 0 THEN
    INSERT INTO public.api_gateway_rate_limits (source_id, window_start, request_count, updated_at)
    VALUES (v_source.id, v_window, 1, v_now)
    ON CONFLICT (source_id, window_start) DO UPDATE
      SET request_count = public.api_gateway_rate_limits.request_count + 1,
          updated_at = EXCLUDED.updated_at
    RETURNING request_count INTO v_count;

    IF v_count > v_rate_limit THEN
      PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'rate_limiting',
        p_resource_type := 'webhook_source',
        p_resource_id := v_source.id,
        p_decision_point := 'api_gateway_intake',
        p_decision_outcome := 'rate_limited',
        p_performed_by_system := 'api_gateway',
        p_correlation_id := v_corr,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'window_start', v_window,
          'count', v_count,
          'limit', v_rate_limit,
          'method', v_method,
          'path', v_path
        )),
        p_decision_reason := 'API gateway request rejected by per-source hourly rate limit.'
      );

      RETURN jsonb_build_object(
        'action', 'error',
        'status', 429,
        'headers', jsonb_build_object('content-type', 'application/json'),
        'body', jsonb_build_object('error', 'rate_limited')
      );
    END IF;
  END IF;

  v_route := public.resolve_api_route_v1(v_method, v_path, v_org, v_client, v_sender, v_source.id);
  IF COALESCE((v_route->>'found')::BOOLEAN, FALSE) IS FALSE THEN
    RETURN jsonb_build_object(
      'action', 'error',
      'status', 404,
      'headers', jsonb_build_object('content-type', 'application/json'),
      'body', jsonb_build_object('error', 'route_not_found')
    );
  END IF;

  v_route_id := NULLIF(v_route->>'route_id', '')::UUID;
  v_settings_resolution_id := NULLIF(v_route->>'settings_resolution_id', '')::UUID;
  v_path_params := COALESCE(v_route->'path_params', '{}'::jsonb);

  SELECT * INTO v_route_row
  FROM public.api_routes
  WHERE id = v_route_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('action', 'error', 'status', 500, 'body', jsonb_build_object('error', 'route_missing'));
  END IF;

  v_policy := COALESCE(v_route_row.policy, '{}'::jsonb);
  v_query_projection := public.redact_sensitive_query_string_v1(
    v_query,
    public.ingress_header_policy_snapshot_v1(v_policy),
    FALSE
  );
  v_delivery := COALESCE(v_policy->'delivery', '{}'::jsonb);
  v_delivery_mode := COALESCE(NULLIF(v_delivery->>'mode', ''), 'proxy');
  v_timeout_seconds := COALESCE(NULLIF(v_delivery->>'timeout_seconds', '')::INT, 30);

  v_auth := COALESCE(v_policy->'auth', '{}'::jsonb);
  v_auth_mode := NULLIF(v_auth->>'mode', '');
  v_auth_type := NULLIF(v_auth->>'auth_type', '');
  v_auth_fields := COALESCE(v_auth->'fields', '{}'::jsonb);

  v_provider_account_policy := COALESCE(v_policy->'provider_account', '{}'::jsonb);
  v_provider_account_category := NULLIF(v_provider_account_policy->>'category', '');
  IF v_provider_account_category IS NULL THEN
    -- Back-compat: allow auth.binding_category for older policies.
    v_provider_account_category := NULLIF(v_auth->>'binding_category', '');
  END IF;

  BEGIN
    v_provider_account_required := COALESCE((v_provider_account_policy->>'required')::BOOLEAN, TRUE);
  EXCEPTION
    WHEN others THEN
      v_provider_account_required := TRUE;
  END;

  BEGIN
    v_provider_account_require_company_id := COALESCE((v_provider_account_policy->>'require_company_id')::BOOLEAN, FALSE);
  EXCEPTION
    WHEN others THEN
      v_provider_account_require_company_id := FALSE;
  END;

  BEGIN
    v_provider_account_require_auth_config_id := COALESCE(
      (v_provider_account_policy->>'require_auth_config_id')::BOOLEAN,
      (v_auth_mode IS NOT NULL)
    );
  EXCEPTION
    WHEN others THEN
      v_provider_account_require_auth_config_id := (v_auth_mode IS NOT NULL);
  END;

  -- Strip sensitive headers (defense-in-depth) + internal tokens.
  v_safe_headers := public.redact_api_gateway_persisted_headers_v1(
    v_headers,
    v_policy
  );

  -- Strip auth fields from stored body when using body_fields injection.
  v_safe_body := v_body;
  IF v_auth_mode = 'body_fields' AND jsonb_typeof(v_safe_body) = 'object' AND jsonb_typeof(v_auth_fields) = 'object' THEN
    SELECT COALESCE(
      jsonb_object_agg(kv.key, kv.value) FILTER (WHERE kv.key IS NOT NULL),
      '{}'::jsonb
    )
    INTO v_safe_body
    FROM (
      SELECT key, value
      FROM jsonb_each(v_safe_body)
      WHERE key NOT IN (SELECT key FROM jsonb_each_text(v_auth_fields))
    ) kv;
  END IF;

  v_safe_body := public.redact_sensitive_json(COALESCE(v_safe_body, '{}'::jsonb));

  -- Insert inbound request log (redacted).
  INSERT INTO public.api_gateway_requests (
    organization_id,
    client_id,
    sender_id,
    source_id,
    correlation_id,
    route_id,
    settings_resolution_id,
    method,
    path,
    query_string,
    request_headers,
    request_body,
    received_at,
    created_at,
    updated_at
  ) VALUES (
    v_org,
    v_client,
    v_sender,
    v_source.id,
    v_corr,
    v_route_id,
    v_settings_resolution_id,
    v_method,
    v_path,
    NULLIF(v_query_projection, ''),
    COALESCE(v_safe_headers, '{}'::jsonb),
    COALESCE(v_safe_body, '{}'::jsonb),
    v_now,
    v_now,
    v_now
  )
  RETURNING id INTO v_request_id;

  -- Build outbound call spec (provider proxy).
  v_provider_id := v_route_row.provider_id;
  IF v_provider_id IS NULL THEN
    RETURN jsonb_build_object('action', 'error', 'status', 500, 'body', jsonb_build_object('error', 'provider_missing'));
  END IF;

  SELECT COALESCE(metadata->>'base_url', '') INTO v_base_url
  FROM public.providers
  WHERE id = v_provider_id;

  IF v_base_url IS NULL OR btrim(v_base_url) = '' THEN
    RETURN jsonb_build_object('action', 'error', 'status', 500, 'body', jsonb_build_object('error', 'provider_base_url_missing'));
  END IF;

  v_upstream_method := upper(COALESCE(NULLIF(v_route_row.upstream_method, ''), v_method));
  v_upstream_path := public.api_render_path_template(
    COALESCE(NULLIF(v_route_row.upstream_path_template, ''), v_route_row.path_template),
    v_path_params
  );

  v_url := rtrim(v_base_url, '/') || v_upstream_path;
  IF v_query IS NOT NULL AND btrim(v_query) <> '' THEN
    v_url := v_url || '?' || v_query;
  END IF;

  v_url_projection := public.redact_sensitive_url(
    v_url,
    public.ingress_header_policy_snapshot_v1(v_policy),
    FALSE
  );

  -- Provider account (ladder-driven settings):
  v_provider_account := NULL;
  v_provider_account_settings_resolution_id := NULL;
  v_provider_account_company_id := NULL;
  v_provider_account_auth_config_id := NULL;

  IF v_provider_account_category IS NOT NULL AND btrim(v_provider_account_category) <> '' THEN
    SELECT settings_id, settings_version_id, scope_type, scope_id, value, version, scope_path
      INTO v_provider_account_settings_id,
           v_provider_account_settings_version_id,
           v_provider_account_scope_type,
           v_provider_account_scope_id,
           v_provider_account,
           v_provider_account_version,
           v_provider_account_scope_path
      FROM public.resolve_settings_row_from_context(
        v_provider_account_category,
        jsonb_strip_nulls(jsonb_build_object(
          'organization_id', v_org,
          'client_id', v_client,
          'sender_id', v_sender,
          'webhook_source_id', v_source.id
        ))
      )
      LIMIT 1;

    -- Merge dispatch inputs while retaining the winning row for resolution evidence.
    IF v_provider_account_settings_id IS NOT NULL THEN
      v_provider_account := COALESCE(
        NULLIF(
          public.resolve_settings_merged_from_context(
            v_provider_account_category,
            jsonb_strip_nulls(jsonb_build_object(
              'organization_id', v_org,
              'client_id', v_client,
              'sender_id', v_sender,
              'webhook_source_id', v_source.id
            ))
          ),
          '{}'::jsonb
        ),
        v_provider_account
      );
      v_provider_account_settings_resolution_id := public.log_settings_resolution(
        p_organization_id := v_org,
        p_category := v_provider_account_category,
        p_winning_scope_type := v_provider_account_scope_type,
        p_winning_scope_id := v_provider_account_scope_id,
        p_winning_settings_id := v_provider_account_settings_id,
        p_winning_settings_version_id := v_provider_account_settings_version_id,
        p_winning_version := v_provider_account_version,
        p_scope_path := v_provider_account_scope_path,
        p_inputs := jsonb_strip_nulls(jsonb_build_object(
          'provider_id', v_provider_id,
          'route_id', v_route_id,
          'route_name', v_route_row.route_name,
          'method', v_method,
          'path', v_path
        ))
      );
    END IF;

    IF v_provider_account_required AND v_provider_account_settings_id IS NULL THEN
      PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'settings_resolution',
        p_resource_type := 'api_gateway_request',
        p_resource_id := v_request_id,
        p_decision_point := 'api_gateway_provider_account_resolved',
        p_decision_outcome := 'missing',
        p_performed_by_system := 'api_gateway',
        p_correlation_id := v_corr,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'provider_id', v_provider_id,
          'route_id', v_route_id,
          'route_name', v_route_row.route_name,
          'category', v_provider_account_category
        )),
        p_decision_reason := 'Provider account settings category missing for this scope; cannot proceed safely.',
        p_settings_resolution_id := v_provider_account_settings_resolution_id
      );

      RETURN jsonb_build_object(
        'action', 'error',
        'status', 500,
        'headers', jsonb_build_object('content-type', 'application/json'),
        'body', jsonb_build_object('error', 'provider_account_missing')
      );
    END IF;

    v_provider_account_company_id := NULLIF(COALESCE(v_provider_account->>'company_id', ''), '');
    BEGIN
      v_provider_account_auth_config_id := NULLIF(COALESCE(v_provider_account->>'auth_config_id', ''), '')::uuid;
    EXCEPTION
      WHEN others THEN
        v_provider_account_auth_config_id := NULL;
    END;

    IF v_provider_account_require_company_id AND v_provider_account_company_id IS NULL THEN
      RETURN jsonb_build_object(
        'action', 'error',
        'status', 500,
        'headers', jsonb_build_object('content-type', 'application/json'),
        'body', jsonb_build_object('error', 'provider_company_id_missing')
      );
    END IF;

    IF v_provider_account_require_company_id THEN
      v_path_company_id := NULLIF(COALESCE(v_path_params->>'companyId', v_path_params->>'company_id', ''), '');
      IF v_path_company_id IS NOT NULL AND v_path_company_id <> v_provider_account_company_id THEN
        PERFORM public.log_decision(
          p_organization_id := v_org,
          p_decision_category := 'settings_resolution',
          p_resource_type := 'api_gateway_request',
          p_resource_id := v_request_id,
          p_decision_point := 'api_gateway_provider_account_company_id_checked',
          p_decision_outcome := 'mismatch',
          p_performed_by_system := 'api_gateway',
          p_correlation_id := v_corr,
          p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
            'provider_id', v_provider_id,
            'route_id', v_route_id,
            'route_name', v_route_row.route_name,
            'category', v_provider_account_category,
            'expected_company_id', v_provider_account_company_id,
            'path_company_id', v_path_company_id
          )),
          p_decision_reason := 'Inbound path companyId does not match ladder-resolved provider_account.company_id; refusing to dispatch upstream.',
          p_settings_resolution_id := v_provider_account_settings_resolution_id
        );

        RETURN jsonb_build_object(
          'action', 'error',
          'status', 400,
          'headers', jsonb_build_object('content-type', 'application/json'),
          'body', jsonb_build_object('error', 'provider_company_id_mismatch')
        );
      END IF;
    END IF;

    -- Auth config selection safety:
    -- - If a specific auth_config_id is configured for this scope, use it when the organization may use it.
    -- - Otherwise fall back to the organization's own credential for provider+auth_type, then to one the platform
    --   shares. Either way there must be exactly ONE.
    IF v_auth_mode IS NOT NULL THEN
      IF v_provider_account_auth_config_id IS NOT NULL THEN
        v_auth := jsonb_set(v_auth, '{auth_config_id}', to_jsonb(v_provider_account_auth_config_id), TRUE);
        IF NOT public.provider_auth_config_usable_by_org_v1(v_provider_account_auth_config_id, v_org)
           OR (v_provider_account_require_auth_config_id
             AND public.get_provider_auth_credentials(v_provider_account_auth_config_id) IS NULL) THEN
          PERFORM public.log_decision(
            p_organization_id := v_org,
            p_decision_category := 'settings_resolution',
            p_resource_type := 'api_gateway_request',
            p_resource_id := v_request_id,
            p_decision_point := 'api_gateway_provider_account_credential_available',
            p_decision_outcome := 'rejected',
            p_performed_by_system := 'api_gateway',
            p_correlation_id := v_corr,
            p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
              'provider_id', v_provider_id,
              'route_id', v_route_id,
              'route_name', v_route_row.route_name,
              'category', v_provider_account_category,
              'auth_config_id', v_provider_account_auth_config_id
            )),
            p_decision_reason := 'Provider account auth_config_id is revoked, expired, or unavailable; refusing provider dispatch.',
            p_settings_resolution_id := v_provider_account_settings_resolution_id
          );

          INSERT INTO public.outbound_calls (
            call_type,
            target_type,
            target_id,
            method,
            url,
            headers,
            body,
            status,
            priority,
            max_retries,
            scheduled_at,
            response_status_code,
            error_message,
            correlation_id,
            context,
            created_at,
            completed_at
          ) VALUES (
            'provider_api',
            'provider',
            v_provider_id,
            v_upstream_method,
            v_url_projection,
            '{}'::jsonb,
            '{}'::jsonb,
            'permanently_failed',
            COALESCE(NULLIF(v_policy->>'priority', '')::INT, 100),
            0,
            v_now,
            424,
            format('provider_auth_config_unavailable (auth_config_id=%s)', v_provider_account_auth_config_id),
            v_corr,
            jsonb_strip_nulls(jsonb_build_object(
              'organization_id', v_org,
              'client_id', v_client,
              'sender_id', v_sender,
              'source_id', v_source.id,
              'api_gateway_request_id', v_request_id,
              'api_gateway_route_id', v_route_id,
              'persistence_policy_snapshot', public.ingress_header_policy_snapshot_v1(v_policy),
              'provider_account_category', v_provider_account_category,
              'provider_account_settings_resolution_id', v_provider_account_settings_resolution_id,
              'auth', jsonb_build_object('auth_config_id', v_provider_account_auth_config_id)
            )),
            v_now,
            v_now
          )
          RETURNING id INTO v_outbound_id;

          UPDATE public.api_gateway_requests
             SET outbound_call_id = v_outbound_id,
                 updated_at = v_now
           WHERE id = v_request_id;

          RETURN jsonb_strip_nulls(jsonb_build_object(
            'action', 'error',
            'status', 424,
            'headers', jsonb_build_object('content-type', 'application/json'),
            'body', jsonb_build_object(
              'error', 'provider_auth_config_unavailable',
              'api_gateway_request_id', v_request_id,
              'correlation_id', v_corr
            ),
            'api_gateway_request_id', v_request_id,
            'outbound_call_id', v_outbound_id,
            'correlation_id', v_corr
          ));
        END IF;
      ELSIF v_provider_account_require_auth_config_id THEN
        SELECT count(*) FILTER (WHERE owner_organization_id = v_org),
               count(*) FILTER (WHERE owner_organization_id IS NULL AND NOT owner_unresolved)
        INTO v_auth_config_count, v_shared_auth_config_count
        FROM public.provider_auth_configs
        WHERE provider_id = v_provider_id
          AND auth_type = v_auth_type
          AND NOT marketplace_explicit_only;

        v_auth_config_count := COALESCE(NULLIF(v_auth_config_count, 0), v_shared_auth_config_count, 0);
        IF v_auth_config_count = 0 THEN
          RETURN jsonb_build_object(
            'action', 'error',
            'status', 500,
            'headers', jsonb_build_object('content-type', 'application/json'),
            'body', jsonb_build_object('error', 'provider_auth_config_missing')
          );
        ELSIF v_auth_config_count > 1 THEN
          RETURN jsonb_build_object(
            'action', 'error',
            'status', 500,
            'headers', jsonb_build_object('content-type', 'application/json'),
            'body', jsonb_build_object('error', 'provider_auth_config_ambiguous')
          );
        END IF;
      END IF;
    END IF;

    PERFORM public.log_decision(
      p_organization_id := v_org,
      p_decision_category := 'settings_resolution',
      p_resource_type := 'api_gateway_request',
      p_resource_id := v_request_id,
      p_decision_point := 'api_gateway_provider_account_resolved',
      p_decision_outcome := 'resolved',
      p_performed_by_system := 'api_gateway',
      p_correlation_id := v_corr,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'provider_id', v_provider_id,
        'route_id', v_route_id,
        'route_name', v_route_row.route_name,
        'category', v_provider_account_category,
        'company_id', v_provider_account_company_id,
        'auth_config_id', v_provider_account_auth_config_id
      )),
      p_decision_reason := 'Provider account settings resolved via ladder.',
      p_settings_resolution_id := v_provider_account_settings_resolution_id
    );
  END IF;

  -- Optional workflow mode branch (route.policy.workflow.enabled):
  -- (moved below, after outbound URL/headers computation, so the workflow gets the same precomputed upstream spec)

  -- Outbound headers:
  -- - Strip internal/gateway auth headers (defense-in-depth).
  -- - Apply row-driven defaults/overrides rendered via render_template().
  v_outbound_headers := public.prepare_ingress_provider_headers_v1(
    COALESCE(v_headers, '{}'::jsonb),
    v_policy
  )
    - 'authorization'
    - 'proxy-authorization'
    - 'x-webhook-token'
    - 'x-internal-edge-token';

  v_header_render_context := jsonb_build_object(
    'path_params', COALESCE(v_path_params, '{}'::jsonb),
    'headers', COALESCE(v_safe_headers, '{}'::jsonb),
    'body', COALESCE(v_safe_body, '{}'::jsonb),
    'source', jsonb_strip_nulls(jsonb_build_object(
      'organization_id', v_org,
      'client_id', v_client,
      'sender_id', v_sender,
      'source_id', v_source.id
    )),
    'provider', jsonb_strip_nulls(jsonb_build_object(
      'id', v_provider_id
    )),
    'provider_account', COALESCE(v_provider_account, '{}'::jsonb)
  );

  -- Defaults: set only when missing.
  v_header_defaults := COALESCE(v_policy #> '{headers,defaults}', '{}'::jsonb);
  IF jsonb_typeof(v_header_defaults) = 'object' THEN
    v_header_defaults := public.render_template(v_header_defaults, v_header_render_context);
    IF jsonb_typeof(v_header_defaults) = 'object' THEN
      FOR v_header_entry IN SELECT key, value FROM jsonb_each(v_header_defaults) LOOP
        v_header_name := lower(btrim(v_header_entry.key));
        IF v_header_name IS NULL OR v_header_name = '' THEN
          CONTINUE;
        END IF;

        IF v_header_name IN ('authorization', 'proxy-authorization', 'x-webhook-token', 'x-internal-edge-token') THEN
          CONTINUE;
        END IF;

        v_header_value := btrim(trim(both '"' FROM v_header_entry.value::text));
        IF v_header_value IS NULL OR v_header_value = '' THEN
          CONTINUE;
        END IF;

        IF (v_outbound_headers ? v_header_name) IS FALSE OR btrim(COALESCE(v_outbound_headers->>v_header_name, '')) = '' THEN
          v_outbound_headers := jsonb_set(v_outbound_headers, ARRAY[v_header_name], to_jsonb(v_header_value), TRUE);
        END IF;
      END LOOP;
    END IF;
  END IF;

  -- Overrides: always set (when non-empty).
  v_header_overrides := COALESCE(v_policy #> '{headers,overrides}', '{}'::jsonb);
  IF jsonb_typeof(v_header_overrides) = 'object' THEN
    v_header_overrides := public.render_template(v_header_overrides, v_header_render_context);
    IF jsonb_typeof(v_header_overrides) = 'object' THEN
      FOR v_header_entry IN SELECT key, value FROM jsonb_each(v_header_overrides) LOOP
        v_header_name := lower(btrim(v_header_entry.key));
        IF v_header_name IS NULL OR v_header_name = '' THEN
          CONTINUE;
        END IF;

        IF v_header_name IN ('authorization', 'proxy-authorization', 'x-webhook-token', 'x-internal-edge-token') THEN
          CONTINUE;
        END IF;

        v_header_value := btrim(trim(both '"' FROM v_header_entry.value::text));
        IF v_header_value IS NULL OR v_header_value = '' THEN
          CONTINUE;
        END IF;

        v_outbound_headers := jsonb_set(v_outbound_headers, ARRAY[v_header_name], to_jsonb(v_header_value), TRUE);
      END LOOP;
    END IF;
  END IF;

  -- Optional workflow mode branch (route.policy.workflow.enabled):
  v_workflow := COALESCE(v_policy->'workflow', '{}'::jsonb);
  BEGIN
    v_workflow_enabled := COALESCE((v_workflow->>'enabled')::BOOLEAN, FALSE);
  EXCEPTION
    WHEN others THEN
      v_workflow_enabled := FALSE;
  END;

  v_workflow_template_name := NULLIF(v_workflow->>'template_name', '');

  IF v_workflow_enabled THEN
    IF v_workflow_template_name IS NULL THEN
      RAISE EXCEPTION 'api_gateway workflow enabled but template_name missing for route %', v_route_id;
    END IF;

    SELECT id
    INTO v_workflow_template_id
    FROM public.workflow_templates
    WHERE name = v_workflow_template_name
      AND status = 'active'
    ORDER BY updated_at DESC
    LIMIT 1;

    IF v_workflow_template_id IS NULL THEN
      RAISE EXCEPTION 'api_gateway workflow template not found for name=% (route %)', v_workflow_template_name, v_route_id;
    END IF;

    v_workflow_context := jsonb_strip_nulls(
      jsonb_build_object(
        'organization_id', v_org,
        'client_id', v_client,
        'sender_id', v_sender,
        'source_id', v_source.id,
        'correlation_id', v_corr,
        'api_gateway', jsonb_strip_nulls(jsonb_build_object(
          'api_gateway_request_id', v_request_id,
          'route_id', v_route_id,
          'route_name', v_route_row.route_name,
          'path_params', v_path_params,
          'method', v_method,
          'path', v_path,
          'query_string', NULLIF(v_query_projection, ''),
          'persistence_policy_snapshot', public.ingress_header_policy_snapshot_v1(v_policy),
      'request_headers', COALESCE(v_safe_headers, '{}'::jsonb),
          'request_body', COALESCE(v_safe_body, '{}'::jsonb),
          'provider_id', v_provider_id,
          'upstream_method', v_upstream_method,
          'upstream_url', v_url_projection,
          'outbound_headers', COALESCE(v_outbound_headers, '{}'::jsonb),
          'priority', COALESCE(NULLIF(v_policy->>'priority', '')::INT, 100),
          'max_retries', COALESCE(NULLIF(v_policy->>'max_retries', '')::INT, 3),
          'provider_account', COALESCE(v_provider_account, '{}'::jsonb),
          'provider_account_category', v_provider_account_category,
          'provider_account_settings_resolution_id', v_provider_account_settings_resolution_id,
          'auth', v_auth
        ))
      )
    );

    v_workflow_run_id := start_workflow_run(v_workflow_template_id, v_workflow_context);

    UPDATE public.api_gateway_requests
    SET workflow_run_id = v_workflow_run_id,
        updated_at = v_now
    WHERE id = v_request_id;

    PERFORM public.log_decision(
      p_organization_id := v_org,
      p_decision_category := 'settings_resolution',
      p_resource_type := 'api_gateway_request',
      p_resource_id := v_request_id,
      p_decision_point := 'api_gateway_workflow_enqueued',
      p_decision_outcome := 'enqueued',
      p_performed_by_system := 'api_gateway',
      p_correlation_id := v_corr,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'method', v_method,
        'path', v_path,
        'route_id', v_route_id,
        'route_name', v_route_row.route_name,
        'workflow_template_id', v_workflow_template_id,
        'workflow_template_name', v_workflow_template_name,
        'workflow_run_id', v_workflow_run_id
      )),
      p_decision_reason := 'API gateway route resolved and workflow started (workflow mode).',
      p_settings_resolution_id := v_settings_resolution_id
    );

    RETURN jsonb_strip_nulls(jsonb_build_object(
      'action', 'accepted_async',
      'status', COALESCE(NULLIF(v_delivery->>'status_code', '')::INT, 202),
      'headers', COALESCE(v_delivery->'headers', jsonb_build_object('content-type', 'application/json')),
      'body', COALESCE(
        v_delivery->'body',
        jsonb_build_object(
          'status', 'accepted_async',
          'correlation_id', v_corr,
          'workflow_run_id', v_workflow_run_id,
          'api_gateway_request_id', v_request_id
        )
      ),
      'api_gateway_request_id', v_request_id,
      'workflow_run_id', v_workflow_run_id,
      'correlation_id', v_corr
    ));
  END IF;

  INSERT INTO public.outbound_calls (
    call_type,
    target_type,
    target_id,
    method,
    url,
    headers,
    body,
    status,
    priority,
    max_retries,
    scheduled_at,
    correlation_id,
    context,
    created_at
  ) VALUES (
    'provider_api',
    'provider',
    v_provider_id,
    v_upstream_method,
    v_url,
    COALESCE(v_outbound_headers, '{}'::jsonb),
    COALESCE(v_safe_body, '{}'::jsonb),
    'pending_edge',
    COALESCE(NULLIF(v_policy->>'priority', '')::INT, 100),
    COALESCE(NULLIF(v_policy->>'max_retries', '')::INT, 3),
    v_now,
    v_corr,
    jsonb_strip_nulls(jsonb_build_object(
      'organization_id', v_org,
      'client_id', v_client,
      'sender_id', v_sender,
      'source_id', v_source.id,
      'api_gateway_request_id', v_request_id,
      'api_gateway_route_id', v_route_id,
      'persistence_policy_snapshot', public.ingress_header_policy_snapshot_v1(v_policy),
      'api_gateway_route_name', v_route_row.route_name,
      'api_gateway_path_params', v_path_params,
      'provider_account_category', v_provider_account_category,
      'provider_account_settings_resolution_id', v_provider_account_settings_resolution_id,
      'auth', v_auth
    )),
    v_now
  )
  RETURNING id INTO v_outbound_id;

  UPDATE public.api_gateway_requests
  SET outbound_call_id = v_outbound_id,
      updated_at = v_now
  WHERE id = v_request_id;

  PERFORM public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'settings_resolution',
    p_resource_type := 'api_gateway_request',
    p_resource_id := v_request_id,
    p_decision_point := 'api_gateway_route_resolved',
    p_decision_outcome := 'resolved',
    p_performed_by_system := 'api_gateway',
    p_correlation_id := v_corr,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'method', v_method,
      'path', v_path,
      'route_id', v_route_id,
      'route_name', v_route_row.route_name,
      'provider_id', v_provider_id,
      'outbound_call_id', v_outbound_id
    )),
    p_decision_reason := 'API gateway route resolved and outbound call enqueued.',
    p_settings_resolution_id := v_settings_resolution_id
  );

  IF v_delivery_mode = 'accepted_async' THEN
    RETURN jsonb_strip_nulls(jsonb_build_object(
      'action', 'accepted_async',
      'status', COALESCE(NULLIF(v_delivery->>'status_code', '')::INT, 202),
      'headers', COALESCE(v_delivery->'headers', jsonb_build_object('content-type', 'application/json')),
      'body', COALESCE(v_delivery->'body', jsonb_build_object('status', 'accepted_async', 'correlation_id', v_corr)),
      'api_gateway_request_id', v_request_id,
      'outbound_call_id', v_outbound_id,
      'correlation_id', v_corr
    ));
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'action', 'proxy',
    'status', 200,
    'api_gateway_request_id', v_request_id,
    'outbound_call_id', v_outbound_id,
    'timeout_seconds', v_timeout_seconds,
    'correlation_id', v_corr
  ));
END;
$function$;
REVOKE ALL ON FUNCTION public.workflow_intake_api_gateway_base_v1(text, text, text, text, jsonb, jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- Dispatch: the same rule, checked again when the request is sent.
CREATE OR REPLACE FUNCTION public.get_job_call_spec_without_ingress_vault_v1(p_job_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_job RECORD;
    v_template RECORD;
    v_template_metadata JSONB := '{}'::jsonb;
    v_spec JSONB;

    v_provider_id UUID := NULL;
    v_operation_template_id UUID := NULL;
    v_auth JSONB := '{}'::jsonb;
    v_mode TEXT := NULL;
    v_auth_type TEXT := NULL;
    v_auth_config_id UUID := NULL;
    v_credentials JSONB := NULL;
    v_org_id UUID := NULL;
    v_auth_config_usable BOOLEAN := FALSE;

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

    -- Whose request this is: the job context, else its shipment, else the organization of the provider it goes to.
    BEGIN
      v_org_id := NULLIF(v_job.context->>'organization_id', '')::UUID;
    EXCEPTION
      WHEN others THEN
        v_org_id := NULL;
    END;
    IF v_org_id IS NULL AND v_job.shipment_id IS NOT NULL THEN
      SELECT s.organization_id INTO v_org_id FROM public.shipments s WHERE s.id = v_job.shipment_id;
    END IF;
    IF v_org_id IS NULL AND v_provider_id IS NOT NULL THEN
      SELECT p.organization_id INTO v_org_id FROM public.providers p WHERE p.id = v_provider_id;
    END IF;

    -- The organization's own credential comes first, then one the platform shares. Never another organization's.
    IF v_auth_config_id IS NULL AND v_provider_id IS NOT NULL AND v_auth_type IS NOT NULL THEN
      SELECT id
        INTO v_auth_config_id
        FROM public.provider_auth_configs
       WHERE provider_id = v_provider_id
         AND auth_type = v_auth_type
          AND NOT marketplace_explicit_only
          AND NOT owner_unresolved
          AND (owner_organization_id IS NULL OR owner_organization_id = v_org_id)
       ORDER BY (owner_organization_id IS NOT NULL) DESC, created_at DESC
       LIMIT 1;
    END IF;

    IF v_mode IS NOT NULL THEN
      IF v_auth_config_id IS NULL THEN
        RAISE EXCEPTION 'get_job_call_spec: auth_config_missing (mode=% job_id=%)', v_mode, p_job_id;
      END IF;

      -- Vault-backed SSOT resolver (falls back to legacy JSONB when needed).
      -- A credential of another organization answers like one that does not exist.
      v_auth_config_usable := public.provider_auth_config_usable_by_org_v1(v_auth_config_id, v_org_id);
      IF v_auth_config_usable THEN
        v_credentials := public.get_provider_auth_credentials(v_auth_config_id);
      END IF;

      IF v_credentials IS NULL THEN
        
        RAISE EXCEPTION 'get_job_call_spec: credentials_missing (auth_config_id=% job_id=%)', v_auth_config_id, p_job_id
          USING DETAIL = CASE WHEN v_auth_config_usable AND EXISTS (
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

-- Bind: only a credential the organization may use, and only a stored secret it already owns.
CREATE OR REPLACE FUNCTION public.ui_bind_provider_account_credential_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_user_org_id UUID := public.current_user_org_id();
  v_is_platform BOOLEAN := COALESCE(public.is_platform_user(), FALSE);
  v_target_org_id UUID := COALESCE(
    NULLIF(p_args->>'organization_id', '')::uuid,
    NULLIF(p_args->>'tenant_id', '')::uuid,
    CASE WHEN NULLIF(p_args->>'scope_type', '') = 'tenant' THEN NULLIF(p_args->>'scope_id', '')::uuid ELSE NULL END,
    v_user_org_id
  );
  v_scope_type TEXT := COALESCE(NULLIF(btrim(p_args->>'scope_type'), ''), 'tenant');
  v_scope_id UUID := NULLIF(p_args->>'scope_id', '')::uuid;
  v_source_id UUID := COALESCE(NULLIF(p_args->>'source_id', '')::uuid, CASE WHEN v_scope_type = 'source' THEN v_scope_id ELSE NULL END);
  v_route_id UUID := NULLIF(p_args->>'route_id', '')::uuid;
  v_route_method TEXT := upper(COALESCE(NULLIF(btrim(p_args->>'route_method'), ''), NULLIF(btrim(p_args->>'method'), '')));
  v_route_path TEXT := COALESCE(NULLIF(btrim(p_args->>'route_path'), ''), NULLIF(btrim(p_args->>'path_template'), ''));
  v_route_provider_id UUID;
  v_route_category TEXT;
  v_route_auth_type TEXT;
  v_requested_provider_id UUID := NULLIF(p_args->>'provider_id', '')::uuid;
  v_provider_id UUID := v_requested_provider_id;
  v_provider_org_id UUID;
  v_nil_org UUID := '00000000-0000-0000-0000-000000000000'::uuid;
  v_requested_provider_account_category TEXT := COALESCE(
    NULLIF(btrim(p_args->>'provider_account_category'), ''),
    NULLIF(btrim(p_args->>'category'), '')
  );
  v_provider_account_category TEXT := v_requested_provider_account_category;
  v_requested_auth_type TEXT := NULLIF(btrim(p_args->>'auth_type'), '');
  v_auth_type TEXT := COALESCE(v_requested_auth_type, 'basic_auth');
  v_auth_config_id UUID := COALESCE(
    NULLIF(p_args->>'auth_config_id', '')::uuid,
    NULLIF(p_args->>'provider_auth_config_id', '')::uuid,
    NULLIF(p_args->>'config_id', '')::uuid
  );
  v_credentials JSONB := CASE WHEN p_args ? 'credentials' THEN p_args->'credentials' ELSE NULL END;
  v_credentials_vault_id UUID := NULLIF(p_args->>'credentials_vault_id', '')::uuid;
  v_expires_at TIMESTAMPTZ := NULLIF(p_args->>'expires_at', '')::timestamptz;
  v_company_id TEXT := NULLIF(btrim(COALESCE(p_args->>'company_id', p_args #>> '{provider_account,company_id}')), '');
  v_existing JSONB := NULL;
  v_settings_id UUID;
  v_settings_version_id UUID;
  v_settings_version_number INT;
  v_existing_config RECORD;
  v_secret_name TEXT;
  v_correlation_id UUID := gen_random_uuid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('integration_plugins.write');

  IF v_target_org_id IS NULL THEN
    RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 requires tenant organization scope'
      USING ERRCODE = '23502';
  END IF;

  IF public.request_role_is_service_v1() IS NOT TRUE
     AND v_is_platform IS NOT TRUE
     AND public.current_user_org_id() IS DISTINCT FROM v_target_org_id THEN
    RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 tenant % outside caller scope', v_target_org_id
      USING ERRCODE = '42501';
  END IF;

  IF v_scope_type NOT IN ('tenant', 'source') THEN
    RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 unsupported scope_type %', v_scope_type
      USING ERRCODE = '23514';
  END IF;

  IF v_scope_type = 'tenant' THEN
    v_scope_id := v_target_org_id;
  ELSIF v_scope_type = 'source' THEN
    IF v_source_id IS NULL THEN
      RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 source scope requires source_id'
        USING ERRCODE = '23502';
    END IF;

    SELECT ws.organization_id
      INTO v_target_org_id
      FROM public.webhook_sources ws
     WHERE ws.id = v_source_id
     LIMIT 1;

    IF v_target_org_id IS NULL THEN
      RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 source % not found', v_source_id
        USING ERRCODE = '23503';
    END IF;

    IF public.request_role_is_service_v1() IS NOT TRUE
       AND v_is_platform IS NOT TRUE
       AND public.current_user_org_id() IS DISTINCT FROM v_target_org_id THEN
      RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 source % outside caller scope', v_source_id
        USING ERRCODE = '42501';
    END IF;

    v_scope_id := v_source_id;
  END IF;

  IF v_route_id IS NOT NULL OR (v_route_method IS NOT NULL AND v_route_path IS NOT NULL) THEN
    SELECT r.id,
           r.provider_id,
           NULLIF(r.policy #>> '{provider_account,category}', ''),
           NULLIF(r.policy #>> '{auth,auth_type}', '')
      INTO v_route_id,
           v_route_provider_id,
           v_route_category,
           v_route_auth_type
      FROM public.api_routes r
      JOIN public.api_route_packs p ON p.id = r.pack_id
     WHERE r.enabled = TRUE
       AND p.enabled = TRUE
       AND (
         (v_route_id IS NOT NULL AND r.id = v_route_id)
         OR (
           v_route_id IS NULL
           AND upper(r.method) = v_route_method
           AND r.path_template = v_route_path
         )
       )
     ORDER BY CASE r.scope_type
                WHEN 'source' THEN 1
                WHEN 'sender' THEN 2
                WHEN 'client' THEN 3
                WHEN 'tenant' THEN 4
                ELSE 5
              END,
              r.updated_at DESC
     LIMIT 1;

    IF v_route_id IS NULL THEN
      RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 API route not found'
        USING ERRCODE = '23503';
    END IF;

    IF v_route_category IS NULL THEN
      RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 API route % has no provider_account category', v_route_id
        USING ERRCODE = '23514';
    END IF;

    IF v_route_provider_id IS NULL THEN
      RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 API route % has no provider_id', v_route_id
        USING ERRCODE = '23514';
    END IF;

    IF v_requested_provider_account_category IS NOT NULL
       AND v_requested_provider_account_category <> v_route_category THEN
      RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 provider_account_category % conflicts with route policy %',
        v_requested_provider_account_category, v_route_category
        USING ERRCODE = '23514';
    END IF;

    IF v_requested_provider_id IS NOT NULL
       AND v_requested_provider_id <> v_route_provider_id THEN
      RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 provider_id % conflicts with route provider %',
        v_requested_provider_id, v_route_provider_id
        USING ERRCODE = '23514';
    END IF;

    IF v_requested_auth_type IS NOT NULL
       AND v_route_auth_type IS NOT NULL
       AND v_requested_auth_type <> v_route_auth_type THEN
      RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 auth_type % conflicts with route policy %',
        v_requested_auth_type, v_route_auth_type
        USING ERRCODE = '23514';
    END IF;

    v_provider_id := v_route_provider_id;
    v_provider_account_category := v_route_category;
    v_auth_type := COALESCE(v_route_auth_type, v_requested_auth_type, 'basic_auth');
  END IF;

  IF v_provider_account_category IS NULL THEN
    RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 requires provider_account_category or route reference'
      USING ERRCODE = '23502';
  END IF;

  IF v_provider_id IS NULL THEN
    RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 requires provider_id or route reference'
      USING ERRCODE = '23502';
  END IF;

  SELECT p.organization_id
    INTO v_provider_org_id
    FROM public.providers p
   WHERE p.id = v_provider_id
   LIMIT 1;

  IF v_provider_org_id IS NULL THEN
    RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 provider % not found', v_provider_id
      USING ERRCODE = '23503';
  END IF;

  IF NOT v_is_platform
     AND v_provider_org_id NOT IN (v_target_org_id, v_nil_org) THEN
    RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 provider % outside caller scope', v_provider_id
      USING ERRCODE = '42501';
  END IF;

  SELECT cached_value
    INTO v_existing
    FROM public.settings
   WHERE category = v_provider_account_category
     AND scope_type = v_scope_type
     AND scope_id IS NOT DISTINCT FROM v_scope_id
   LIMIT 1;

  IF v_company_id IS NULL THEN
    v_company_id := NULLIF(COALESCE(v_existing->>'company_id', ''), '');
  END IF;

  IF v_company_id IS NULL THEN
    SELECT NULLIF(resolved.value->>'company_id', '')
      INTO v_company_id
      FROM public.resolve_settings_row(v_provider_account_category, v_scope_type, v_scope_id) AS resolved
     LIMIT 1;
  END IF;

  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 requires company_id'
      USING ERRCODE = '23502';
  END IF;

  IF v_auth_config_id IS NULL THEN
    IF v_credentials_vault_id IS NULL AND v_credentials IS NULL THEN
      RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 requires auth_config_id or credentials'
        USING ERRCODE = '23502';
    END IF;

    -- A secret someone else stored cannot be attached by naming it.
    IF v_credentials_vault_id IS NOT NULL AND NOT v_is_platform
       AND NOT public.provider_auth_secret_owned_by_org_v1(v_credentials_vault_id, v_target_org_id) THEN
      RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 credentials_vault_id % is not available', v_credentials_vault_id
        USING ERRCODE = '42501';
    END IF;

    IF v_credentials IS NOT NULL THEN
      IF jsonb_typeof(v_credentials) <> 'object' THEN
        RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 credentials must be a JSON object'
          USING ERRCODE = '22023';
      END IF;

      IF v_auth_type = 'basic_auth'
         AND (
           NULLIF(v_credentials->>'username', '') IS NULL
           OR NULLIF(v_credentials->>'password', '') IS NULL
         ) THEN
        RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 basic_auth credentials require username and password'
          USING ERRCODE = '23502';
      END IF;

      v_auth_config_id := gen_random_uuid();
      v_secret_name := format('provider_auth_configs/%s', v_auth_config_id);
      SELECT vault.create_secret(
        v_credentials::text,
        v_secret_name,
        format('Console V2 provider account credential binding %s', v_auth_config_id),
        NULL
      )
        INTO v_credentials_vault_id;
    ELSE
      v_auth_config_id := gen_random_uuid();
    END IF;

    INSERT INTO public.provider_auth_configs (
      id,
      provider_id,
      auth_type,
      credentials_vault_id,
      credentials,
      expires_at,
      owner_organization_id
    ) VALUES (
      v_auth_config_id,
      v_provider_id,
      v_auth_type,
      v_credentials_vault_id,
      NULL,
      v_expires_at,
      v_target_org_id
    );
  ELSE
    SELECT pac.id, pac.provider_id, pac.auth_type, p.organization_id AS provider_org_id
      INTO v_existing_config
      FROM public.provider_auth_configs pac
      JOIN public.providers p ON p.id = pac.provider_id
     WHERE pac.id = v_auth_config_id
       AND public.provider_auth_config_usable_by_org_v1(pac.id, v_target_org_id)
     LIMIT 1;

    IF v_existing_config.id IS NULL THEN
      RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 provider_auth_config % not found', v_auth_config_id
        USING ERRCODE = '23503';
    END IF;

    IF v_existing_config.auth_type <> v_auth_type THEN
      RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 auth_type mismatch: config % is %, route expects %',
        v_auth_config_id, v_existing_config.auth_type, v_auth_type
        USING ERRCODE = '23514';
    END IF;

    IF v_existing_config.provider_id <> v_provider_id THEN
      RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 provider mismatch: config % belongs to provider %, route expects %',
        v_auth_config_id, v_existing_config.provider_id, v_provider_id
        USING ERRCODE = '23514';
    END IF;

    IF NOT v_is_platform
       AND v_existing_config.provider_org_id NOT IN (v_target_org_id, v_nil_org) THEN
      RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 credential % outside caller scope', v_auth_config_id
        USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT us.settings_id, us.settings_version_id, us.settings_version_number
    INTO v_settings_id, v_settings_version_id, v_settings_version_number
    FROM public.upsert_settings_value_v1(
      v_provider_account_category,
      v_scope_type,
      v_scope_id,
      jsonb_strip_nulls(jsonb_build_object(
        'enabled', COALESCE((p_args->>'enabled')::boolean, TRUE),
        'company_id', v_company_id,
        'auth_config_id', v_auth_config_id::text,
        'notes', NULLIF(btrim(p_args->>'notes'), '')
      )),
      1,
      COALESCE(NULLIF(btrim(p_args->>'reason'), ''), 'Console V2 provider account credential binding')
    ) AS us;

  PERFORM public.log_decision(
    p_organization_id := v_target_org_id,
    p_decision_category := 'settings',
    p_resource_type := 'settings',
    p_resource_id := v_settings_id,
    p_decision_point := 'provider_account_credential_bound',
    p_decision_outcome := 'bound',
    p_performed_by_system := format('console_v2:%s', v_user_id),
    p_correlation_id := v_correlation_id,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'provider_account_category', v_provider_account_category,
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'provider_id', v_provider_id,
      'route_id', v_route_id,
      'auth_type', v_auth_type,
      'auth_config_id', v_auth_config_id,
      'company_id', v_company_id,
      'credentials_vault_id', v_credentials_vault_id
    )),
    p_decision_reason := 'Provider account credential binding updated through Console V2.'
  );

  RETURN jsonb_build_object(
    'ok', true,
    'provider_account_category', v_provider_account_category,
    'scope_type', v_scope_type,
    'scope_id', v_scope_id,
    'organization_id', v_target_org_id,
    'provider_id', v_provider_id,
    'route_id', v_route_id,
    'auth_type', v_auth_type,
    'provider_auth_config_id', v_auth_config_id,
    'auth_config_id', v_auth_config_id,
    'credentials_vault_id', v_credentials_vault_id,
    'company_id', v_company_id,
    'settings_id', v_settings_id,
    'settings_version_id', v_settings_version_id,
    'settings_version_number', v_settings_version_number,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_correlation_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_bind_provider_account_credential_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_bind_provider_account_credential_v1(jsonb) TO authenticated, service_role;

-- Create and rotate from the console. A platform account can also set or clear the owner.
CREATE OR REPLACE FUNCTION public.ui_upsert_provider_auth_config_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_config_id uuid := COALESCE(
    NULLIF(p_args->>'config_id', '')::uuid,
    NULLIF(p_args->>'provider_auth_config_id', '')::uuid
  );
  v_is_create boolean := v_config_id IS NULL;
  v_provider_id uuid := NULLIF(p_args->>'provider_id', '')::uuid;
  v_auth_type text := NULLIF(btrim(p_args->>'auth_type'), '');
  v_credentials jsonb := CASE WHEN p_args ? 'credentials' THEN p_args->'credentials' ELSE NULL END;
  v_credentials_vault_id uuid := NULLIF(p_args->>'credentials_vault_id', '')::uuid;
  v_expires_at timestamptz := NULLIF(p_args->>'expires_at', '')::timestamptz;
  v_existing_provider_id uuid;
  v_existing_credentials_vault_id uuid;
  v_existing_credentials jsonb;
  v_target_org uuid;
  v_secret_name text;
  v_secret_description text;
  v_set_owner boolean := p_args ? 'owner_organization_id';
  v_owner_org uuid := NULLIF(p_args->>'owner_organization_id', '')::uuid;
  v_is_operator boolean := COALESCE(public.request_role_is_service_v1(), FALSE) OR COALESCE(public.is_platform_user(), FALSE);
  v_correlation_id uuid := gen_random_uuid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_upsert_provider_auth_config_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('integration_plugins.write');

  IF v_is_create AND v_config_id IS NULL THEN
    v_config_id := gen_random_uuid();
  END IF;

  IF v_is_create THEN
    IF v_provider_id IS NULL OR v_auth_type IS NULL THEN
      RAISE EXCEPTION 'ui_upsert_provider_auth_config_v1 requires provider_id and auth_type for create'
        USING ERRCODE = '23502';
    END IF;
    IF v_credentials IS NULL AND v_credentials_vault_id IS NULL THEN
      RAISE EXCEPTION 'ui_upsert_provider_auth_config_v1 requires credentials or credentials_vault_id for create'
        USING ERRCODE = '23502';
    END IF;
  END IF;

  IF NOT v_is_create THEN
    SELECT pac.provider_id, pac.credentials_vault_id, pac.credentials, p.organization_id
      INTO v_existing_provider_id, v_existing_credentials_vault_id, v_existing_credentials, v_target_org
      FROM public.provider_auth_configs pac
      JOIN public.providers p ON p.id = pac.provider_id
     WHERE pac.id = v_config_id
     LIMIT 1;

    IF v_existing_provider_id IS NULL OR v_target_org IS NULL THEN
      RAISE EXCEPTION 'ui_upsert_provider_auth_config_v1 provider_auth_config % not found', v_config_id
        USING ERRCODE = '23503';
    END IF;

    IF lower(COALESCE(v_existing_credentials->>'revoked', 'false')) NOT IN ('false', 'f', 'no', 'n', '0', 'off') THEN
      RAISE EXCEPTION 'ui_upsert_provider_auth_config_v1 provider_auth_config % is revoked and cannot be updated', v_config_id
        USING ERRCODE = '55000';
    END IF;

    IF v_provider_id IS NULL THEN
      v_provider_id := v_existing_provider_id;
    ELSIF v_provider_id <> v_existing_provider_id THEN
      RAISE EXCEPTION 'ui_upsert_provider_auth_config_v1 config % belongs to provider %, not %',
        v_config_id, v_existing_provider_id, v_provider_id
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF v_is_create THEN
    SELECT organization_id INTO v_target_org
      FROM public.providers
     WHERE id = v_provider_id;
  END IF;

  IF v_provider_id IS NULL OR v_target_org IS NULL THEN
    RAISE EXCEPTION 'ui_upsert_provider_auth_config_v1 provider % not found', v_provider_id
      USING ERRCODE = '23503';
  END IF;

  IF public.request_role_is_service_v1() IS NOT TRUE
     AND public.is_platform_user() IS NOT TRUE
     AND public.current_user_org_id() IS DISTINCT FROM v_target_org THEN
    RAISE EXCEPTION 'ui_upsert_provider_auth_config_v1 provider % outside tenant scope', v_provider_id
      USING ERRCODE = '42501';
  END IF;

  -- Only the platform decides who owns a credential on a shared provider. NULL shares it with every organization.
  IF v_set_owner AND NOT v_is_operator AND v_owner_org IS DISTINCT FROM v_target_org THEN
    RAISE EXCEPTION 'ui_upsert_provider_auth_config_v1 owner_organization_id requires a platform account'
      USING ERRCODE = '42501';
  END IF;

  -- A secret someone else stored cannot be attached or overwritten by naming it.
  IF v_credentials_vault_id IS NOT NULL AND NOT v_is_operator
     AND NOT public.provider_auth_secret_owned_by_org_v1(v_credentials_vault_id, v_target_org) THEN
    RAISE EXCEPTION 'ui_upsert_provider_auth_config_v1 credentials_vault_id % is not available', v_credentials_vault_id
      USING ERRCODE = '42501';
  END IF;

  IF v_credentials IS NOT NULL THEN
    IF jsonb_typeof(v_credentials) <> 'object' THEN
      RAISE EXCEPTION 'ui_upsert_provider_auth_config_v1 credentials must be a JSON object'
        USING ERRCODE = '22023';
    END IF;

    v_secret_name := format('provider_auth_configs/%s', v_config_id);
    v_secret_description := format('Console V2 provider credential %s', v_secret_name);

    IF NOT v_is_create AND COALESCE(v_credentials_vault_id, v_existing_credentials_vault_id) IS NOT NULL THEN
      v_credentials_vault_id := COALESCE(v_credentials_vault_id, v_existing_credentials_vault_id);
      PERFORM vault.update_secret(
        v_credentials_vault_id,
        v_credentials::text,
        v_secret_name,
        v_secret_description,
        NULL
      );
    ELSE
      SELECT vault.create_secret(
        v_credentials::text,
        v_secret_name,
        v_secret_description,
        NULL
      )
        INTO v_credentials_vault_id;
    END IF;
  END IF;

  IF v_is_create THEN
    INSERT INTO public.provider_auth_configs (
      id,
      provider_id,
      auth_type,
      credentials,
      credentials_vault_id,
      expires_at,
      last_rotated_at,
      owner_organization_id
    ) VALUES (
      v_config_id,
      v_provider_id,
      v_auth_type,
      NULL,
      v_credentials_vault_id,
      v_expires_at,
      CASE
        WHEN v_credentials IS NOT NULL OR v_credentials_vault_id IS NOT NULL THEN now()
        ELSE NULL
      END,
      CASE WHEN v_set_owner THEN v_owner_org ELSE v_target_org END
    )
    RETURNING id INTO v_config_id;
  ELSE
    UPDATE public.provider_auth_configs
       SET auth_type = COALESCE(v_auth_type, auth_type),
           credentials = CASE
             WHEN v_credentials IS NOT NULL OR v_credentials_vault_id IS NOT NULL THEN NULL
             ELSE credentials
           END,
           credentials_vault_id = COALESCE(v_credentials_vault_id, credentials_vault_id),
           expires_at = CASE WHEN p_args ? 'expires_at' THEN v_expires_at ELSE expires_at END,
           last_rotated_at = CASE
             WHEN v_credentials IS NOT NULL OR v_credentials_vault_id IS NOT NULL THEN now()
             ELSE last_rotated_at
           END,
           owner_organization_id = CASE WHEN v_set_owner THEN v_owner_org ELSE owner_organization_id END,
           owner_unresolved = owner_unresolved AND NOT v_set_owner
     WHERE id = v_config_id
       AND provider_id = v_provider_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'ui_upsert_provider_auth_config_v1 provider_auth_config % not found', v_config_id
        USING ERRCODE = '23503';
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'provider_auth_config_id', v_config_id,
    'auth_config_id', v_config_id,
    'credentials_vaulted', true,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_correlation_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_upsert_provider_auth_config_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_upsert_provider_auth_config_v1(jsonb) TO authenticated, service_role;

-- Plugin rotation stores the plugin's organization as the owner.
CREATE OR REPLACE FUNCTION public.integration_plugin_rotate_credentials_v1(p_plugin_version_id uuid, p_auth_type text, p_credentials jsonb, p_expires_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_version public.integration_plugin_versions%ROWTYPE;
  v_plugin public.integration_plugins%ROWTYPE;
  v_provider_binding public.integration_plugin_bindings%ROWTYPE;
  v_auth_config_id UUID;
  v_credentials_vault_id UUID;
  v_secret_name TEXT;
BEGIN
  IF p_plugin_version_id IS NULL THEN
    RAISE EXCEPTION 'integration_plugin_rotate_credentials_v1 requires plugin_version_id';
  END IF;

  IF p_auth_type IS NULL OR btrim(p_auth_type) = '' THEN
    RAISE EXCEPTION 'integration_plugin_rotate_credentials_v1 requires auth_type';
  END IF;

  SELECT * INTO v_version
  FROM public.integration_plugin_versions
  WHERE id = p_plugin_version_id
  LIMIT 1;

  IF v_version.id IS NULL THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.activate' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_plugin
  FROM public.integration_plugins
  WHERE id = v_version.plugin_id
  LIMIT 1;

  IF v_plugin.id IS NULL THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.activate' USING ERRCODE = '42501';
  END IF;

  IF public.request_role_is_service_v1() IS NOT TRUE
     AND public.is_platform_user() IS NOT TRUE
     AND public.current_user_org_id() IS DISTINCT FROM v_plugin.organization_id THEN
    RAISE EXCEPTION 'Capability denied: integration_plugins.activate' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('integration_plugins.activate', 'tenant', v_plugin.organization_id);

  SELECT * INTO v_provider_binding
  FROM public.integration_plugin_bindings b
  WHERE b.plugin_version_id = v_version.id
    AND b.binding_type = 'provider'
    AND b.runtime_resource_type = 'providers'
    AND b.enabled = TRUE
  ORDER BY b.created_at DESC
  LIMIT 1;

  IF v_provider_binding.id IS NULL OR v_provider_binding.runtime_resource_id IS NULL THEN
    RAISE EXCEPTION 'integration_plugin_rotate_credentials_v1 requires active provider binding';
  END IF;

  v_auth_config_id := gen_random_uuid();
  v_secret_name := format('provider_auth_configs/%s', v_auth_config_id);
  SELECT vault.create_secret(
    COALESCE(p_credentials, '{}'::jsonb)::text,
    v_secret_name,
    format('Console V2 integration plugin credential rotation %s', v_auth_config_id),
    NULL
  )
    INTO v_credentials_vault_id;

  INSERT INTO public.provider_auth_configs (
    id,
    provider_id,
    auth_type,
    credentials,
    credentials_vault_id,
    expires_at,
    owner_organization_id
  )
  VALUES (
    v_auth_config_id,
    v_provider_binding.runtime_resource_id,
    btrim(p_auth_type),
    NULL,
    v_credentials_vault_id,
    p_expires_at,
    v_plugin.organization_id
  );

  UPDATE public.integration_plugin_versions
     SET auth_bindings = jsonb_set(
           jsonb_set(COALESCE(auth_bindings, '{}'::jsonb), '{latest_auth_config_id}', to_jsonb(v_auth_config_id::text), TRUE),
           '{latest_auth_type}',
           to_jsonb(btrim(p_auth_type)),
           TRUE
         ),
         updated_by = auth.uid(),
         updated_at = now()
   WHERE id = v_version.id;

  INSERT INTO public.integration_plugin_approval_events (
    plugin_version_id,
    organization_id,
    action,
    actor_user_id,
    reason,
    diff_hash,
    artifact_hash,
    payload
  )
  VALUES (
    v_version.id,
    v_plugin.organization_id,
    'rotated_credentials',
    auth.uid(),
    NULLIF(btrim(COALESCE(p_reason, '')), ''),
    NULL,
    NULL,
    jsonb_build_object(
      'provider_id', v_provider_binding.runtime_resource_id,
      'auth_config_id', v_auth_config_id,
      'auth_type', btrim(p_auth_type),
      'credentials_vault_id', v_credentials_vault_id
    )
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'plugin_id', v_plugin.id,
    'plugin_version_id', v_version.id,
    'provider_id', v_provider_binding.runtime_resource_id,
    'auth_config_id', v_auth_config_id,
    'provider_auth_config_id', v_auth_config_id,
    'credentials_vaulted', true
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.integration_plugin_rotate_credentials_v1(uuid, text, jsonb, timestamptz, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.integration_plugin_rotate_credentials_v1(uuid, text, jsonb, timestamptz, text) TO authenticated, service_role;

-- Marketplace connections store the connection's organization as the owner.
CREATE OR REPLACE FUNCTION public.automation_marketplace_sync_runtime_auth_config_v1(p_connection_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'off'
AS $function$
DECLARE
  v_connection public.integration_connections%ROWTYPE;
  v_runtime_id UUID;
BEGIN
  IF p_connection_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT *
    INTO v_connection
    FROM public.integration_connections
   WHERE id = p_connection_id
   FOR UPDATE;

  IF v_connection.id IS NULL THEN
    RAISE EXCEPTION 'automation_marketplace_sync_runtime_auth_config_v1 connection % not found', p_connection_id;
  END IF;

  PERFORM public.automation_marketplace_assert_scope_v1(v_connection.owner_scope_type, v_connection.owner_scope_id, v_connection.organization_id);
  PERFORM public.assert_capability_v1('automation_marketplace.manage_connections',v_connection.owner_scope_type,v_connection.owner_scope_id);
  IF v_connection.status<>'ready' OR v_connection.revoked_at IS NOT NULL OR v_connection.expires_at<=now() THEN
    RAISE EXCEPTION 'Connection is not ready' USING ERRCODE='23514';
  END IF;

  IF v_connection.secret_storage_mode <> 'vault' OR v_connection.credentials_vault_id IS NULL OR v_connection.provider_id IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_connection.runtime_auth_config_id IS NULL THEN
    INSERT INTO public.provider_auth_configs (
      provider_id,
      auth_type,
      marketplace_explicit_only,
      credentials,
      credentials_vault_id,
      expires_at,
      owner_organization_id
    )
    VALUES (
      v_connection.provider_id,
      CASE v_connection.auth_type WHEN 'oauth2_authorization_code_pkce' THEN 'oauth2' WHEN 'hmac_shared_secret' THEN 'hmac' ELSE v_connection.auth_type END,
      TRUE,
      NULL,
      v_connection.credentials_vault_id,
      v_connection.expires_at,
      v_connection.organization_id
    )
    RETURNING id INTO v_runtime_id;

    UPDATE public.integration_connections
       SET runtime_auth_config_id = v_runtime_id,
           updated_at = now()
     WHERE id = v_connection.id;
  ELSE
    UPDATE public.provider_auth_configs
       SET auth_type = CASE v_connection.auth_type WHEN 'oauth2_authorization_code_pkce' THEN 'oauth2' WHEN 'hmac_shared_secret' THEN 'hmac' ELSE v_connection.auth_type END,
           marketplace_explicit_only=TRUE,
           credentials = NULL,
           credentials_vault_id = v_connection.credentials_vault_id,
           expires_at = v_connection.expires_at
     WHERE id = v_connection.runtime_auth_config_id;

    v_runtime_id := v_connection.runtime_auth_config_id;
  END IF;

  RETURN v_runtime_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.automation_marketplace_sync_runtime_auth_config_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.automation_marketplace_sync_runtime_auth_config_v1(uuid) TO service_role;

-- Webhook signatures: a source cannot use another organization's signing secret on a shared provider.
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
    v_validation := v_validation - 'hmac';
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

  IF NOT public.provider_auth_config_usable_by_org_v1(p_auth_config_id, v_source.organization_id) THEN
    RAISE EXCEPTION 'apply_webhook_source_hmac_policy_v1 auth_config % not found', p_auth_config_id
      USING ERRCODE = '23503';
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
REVOKE ALL ON FUNCTION public.apply_webhook_source_hmac_policy_v1(uuid, boolean, uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_webhook_source_hmac_policy_v1(uuid, boolean, uuid, text, text, text) TO service_role;

-- Credential list: a binding to another organization's credential no longer shows its details.
CREATE OR REPLACE FUNCTION public.integration_credential_directory_rows_v1()
 RETURNS TABLE(id uuid, provider_id uuid, auth_type text, auth_type_label text, expires_at timestamp with time zone, created_at timestamp with time zone, last_rotated_at timestamp with time zone, status text, days_until_expiry integer, provider_label text, provider_kind text, provider_vendor text, is_expiring boolean, is_expired boolean, is_active boolean, mask_state boolean, organization_id uuid, provider_account_category text, company_id text, bound_scope_type text, bound_scope_id uuid, bound_settings_version_id uuid)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
WITH credential_base AS (
  SELECT
    pac.id,
    pac.provider_id,
    pac.auth_type,
    pac.expires_at,
    pac.created_at,
    COALESCE(pac.last_rotated_at, pac.created_at) AS last_rotated_at,
    p.name AS provider_label,
    p.provider_type AS provider_kind,
    p.metadata->>'vendor' AS provider_vendor,
    p.organization_id AS provider_organization_id,
    pac.owner_organization_id,
    pac.owner_unresolved,
    lower(COALESCE(pac.credentials->>'revoked', 'false')) NOT IN ('false', 'f', 'no', 'n', '0', 'off') AS is_revoked
  FROM public.provider_auth_configs pac
  LEFT JOIN public.providers p ON p.id = pac.provider_id
),
credential_rows AS (
  SELECT
    cb.id,
    cb.provider_id,
    cb.auth_type,
    cb.auth_type AS auth_type_label,
    cb.expires_at,
    cb.created_at,
    cb.last_rotated_at,
    CASE
      WHEN cb.is_revoked THEN 'revoked'
      WHEN cb.expires_at IS NULL THEN 'active'
      WHEN cb.expires_at <= now() THEN 'expired'
      WHEN cb.expires_at <= now() + INTERVAL '30 days' THEN 'expiring'
      ELSE 'active'
    END AS status,
    CASE
      WHEN cb.expires_at IS NULL THEN NULL
      ELSE EXTRACT(DAY FROM (cb.expires_at - now()))::INTEGER
    END AS days_until_expiry,
    cb.provider_label,
    cb.provider_kind,
    cb.provider_vendor,
    (
      NOT cb.is_revoked
      AND cb.expires_at IS NOT NULL
      AND cb.expires_at > now()
      AND cb.expires_at <= now() + INTERVAL '30 days'
    ) AS is_expiring,
    (
      NOT cb.is_revoked
      AND cb.expires_at IS NOT NULL
      AND cb.expires_at <= now()
    ) AS is_expired,
    (
      NOT cb.is_revoked
      AND (cb.expires_at IS NULL OR cb.expires_at > now() + INTERVAL '30 days')
    ) AS is_active,
    true AS mask_state,
    cb.provider_organization_id AS organization_id,
    NULL::text AS provider_account_category,
    NULL::text AS company_id,
    NULL::text AS bound_scope_type,
    NULL::uuid AS bound_scope_id,
    NULL::uuid AS bound_settings_version_id,
    0 AS binding_rank,
    cb.provider_organization_id,
    cb.owner_organization_id,
    cb.owner_unresolved
  FROM credential_base cb

  UNION ALL

  SELECT
    cb.id,
    cb.provider_id,
    cb.auth_type,
    cb.auth_type AS auth_type_label,
    cb.expires_at,
    cb.created_at,
    cb.last_rotated_at,
    CASE
      WHEN cb.is_revoked THEN 'revoked'
      WHEN cb.expires_at IS NULL THEN 'active'
      WHEN cb.expires_at <= now() THEN 'expired'
      WHEN cb.expires_at <= now() + INTERVAL '30 days' THEN 'expiring'
      ELSE 'active'
    END AS status,
    CASE
      WHEN cb.expires_at IS NULL THEN NULL
      ELSE EXTRACT(DAY FROM (cb.expires_at - now()))::INTEGER
    END AS days_until_expiry,
    cb.provider_label,
    cb.provider_kind,
    cb.provider_vendor,
    (
      NOT cb.is_revoked
      AND cb.expires_at IS NOT NULL
      AND cb.expires_at > now()
      AND cb.expires_at <= now() + INTERVAL '30 days'
    ) AS is_expiring,
    (
      NOT cb.is_revoked
      AND cb.expires_at IS NOT NULL
      AND cb.expires_at <= now()
    ) AS is_expired,
    (
      NOT cb.is_revoked
      AND (cb.expires_at IS NULL OR cb.expires_at > now() + INTERVAL '30 days')
    ) AS is_active,
    true AS mask_state,
    sv.scope_id AS organization_id,
    sv.category AS provider_account_category,
    sv.value->>'company_id' AS company_id,
    sv.scope_type AS bound_scope_type,
    sv.scope_id AS bound_scope_id,
    sv.id AS bound_settings_version_id,
    1 AS binding_rank,
    cb.provider_organization_id,
    cb.owner_organization_id,
    cb.owner_unresolved
  FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
  JOIN credential_base cb ON cb.id::text = sv.value->>'auth_config_id'
  WHERE sv.scope_type = 'tenant'
    AND sv.scope_id IS NOT NULL
    AND NULLIF(sv.value->>'auth_config_id', '') IS NOT NULL

  UNION ALL

  SELECT
    cb.id,
    cb.provider_id,
    cb.auth_type,
    cb.auth_type AS auth_type_label,
    cb.expires_at,
    cb.created_at,
    cb.last_rotated_at,
    CASE
      WHEN cb.is_revoked THEN 'revoked'
      WHEN cb.expires_at IS NULL THEN 'active'
      WHEN cb.expires_at <= now() THEN 'expired'
      WHEN cb.expires_at <= now() + INTERVAL '30 days' THEN 'expiring'
      ELSE 'active'
    END AS status,
    CASE
      WHEN cb.expires_at IS NULL THEN NULL
      ELSE EXTRACT(DAY FROM (cb.expires_at - now()))::INTEGER
    END AS days_until_expiry,
    cb.provider_label,
    cb.provider_kind,
    cb.provider_vendor,
    (
      NOT cb.is_revoked
      AND cb.expires_at IS NOT NULL
      AND cb.expires_at > now()
      AND cb.expires_at <= now() + INTERVAL '30 days'
    ) AS is_expiring,
    (
      NOT cb.is_revoked
      AND cb.expires_at IS NOT NULL
      AND cb.expires_at <= now()
    ) AS is_expired,
    (
      NOT cb.is_revoked
      AND (cb.expires_at IS NULL OR cb.expires_at > now() + INTERVAL '30 days')
    ) AS is_active,
    true AS mask_state,
    ws.organization_id AS organization_id,
    sv.category AS provider_account_category,
    sv.value->>'company_id' AS company_id,
    sv.scope_type AS bound_scope_type,
    sv.scope_id AS bound_scope_id,
    sv.id AS bound_settings_version_id,
    2 AS binding_rank,
    cb.provider_organization_id,
    cb.owner_organization_id,
    cb.owner_unresolved
  FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
  JOIN public.webhook_sources ws ON ws.id = sv.scope_id
  JOIN credential_base cb ON cb.id::text = sv.value->>'auth_config_id'
  WHERE sv.scope_type = 'source'
    AND sv.scope_id IS NOT NULL
    AND NULLIF(sv.value->>'auth_config_id', '') IS NOT NULL
)
SELECT DISTINCT ON (cr.id, cr.organization_id)
  cr.id, cr.provider_id, cr.auth_type, cr.auth_type_label, cr.expires_at,
  cr.created_at, cr.last_rotated_at, cr.status, cr.days_until_expiry,
  cr.provider_label, cr.provider_kind, cr.provider_vendor, cr.is_expiring,
  cr.is_expired, cr.is_active, cr.mask_state, cr.organization_id,
  cr.provider_account_category, cr.company_id, cr.bound_scope_type,
  cr.bound_scope_id, cr.bound_settings_version_id
FROM credential_rows cr
WHERE (SELECT public.request_role_is_service_v1())
   OR (session_user = 'postgres' AND current_setting('role', true) = 'postgres' AND auth.uid() IS NULL)
   OR (
     (SELECT public.user_has_capability_v1('integrations.read'))
     AND (
       (SELECT public.is_platform_user())
       OR (
         (SELECT public.current_user_scope_type()) = 'tenant'
         AND cr.organization_id = (SELECT public.current_user_org_id())
         AND cr.organization_id = (SELECT public.current_user_scope_id())
         AND cr.provider_organization_id IN (cr.organization_id, '00000000-0000-0000-0000-000000000000'::uuid)
         AND NOT cr.owner_unresolved
         AND COALESCE(cr.owner_organization_id, cr.organization_id) = cr.organization_id
       )
     )
   )
ORDER BY cr.id, cr.organization_id, cr.binding_rank DESC;
$function$;
REVOKE ALL ON FUNCTION public.integration_credential_directory_rows_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.integration_credential_directory_rows_v1() TO authenticated, service_role, ui_rpc_executor;

COMMIT;
