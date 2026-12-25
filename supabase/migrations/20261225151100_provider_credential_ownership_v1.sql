-- Provider credentials belong to one organization, but the RPCs that write them trusted what the caller named:
--   * credentials_vault_id was taken as given. A tenant that knew the id of a Vault secret of another tenant could
--     attach it to its own provider, or replace its content;
--   * a user of one client or sender with integration_plugins.write could replace or revoke the credentials of the
--     whole organization;
--   * a tenant credential for a platform provider had no owner. Another tenant could bind it by id, and a job without
--     an explicit credential could pick it as the newest one of that provider.
--
-- Credentials now name the organization they were bound for when their provider belongs to the platform, and only that
-- organization can bind them. A NULL owner means the owner of the provider, as before.
--
-- The column is additive and nullable. The prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.provider_auth_configs
  ADD COLUMN IF NOT EXISTS owner_organization_id uuid REFERENCES public.organizations(id) ON DELETE CASCADE;
COMMENT ON COLUMN public.provider_auth_configs.owner_organization_id IS
  'Organization that bound this credential to a provider of another organization (the platform). NULL: the organization of the provider.';
CREATE INDEX IF NOT EXISTS provider_auth_configs_owner_organization_idx
  ON public.provider_auth_configs (owner_organization_id) WHERE owner_organization_id IS NOT NULL;

-- The binding decision that created a credential names its Vault secret and its organization.
UPDATE public.provider_auth_configs pac
   SET owner_organization_id = bound.organization_id
  FROM (
    SELECT d.decision_inputs->>'auth_config_id' AS auth_config_id,
           (array_agg(d.organization_id))[1] AS organization_id
      FROM public.decision_log d
     WHERE d.decision_point = 'provider_account_credential_bound'
       AND d.decision_inputs ? 'credentials_vault_id'
     GROUP BY 1
    HAVING count(DISTINCT d.organization_id) = 1
  ) bound, public.providers p
 WHERE pac.id::text = bound.auth_config_id
   AND p.id = pac.provider_id
   AND p.organization_id <> bound.organization_id
   AND pac.owner_organization_id IS NULL
   AND EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = bound.organization_id);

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
     AND (public.current_user_org_id() IS DISTINCT FROM v_target_org
          OR public.current_user_scope_type() IS DISTINCT FROM 'tenant') THEN
    RAISE EXCEPTION 'ui_upsert_provider_auth_config_v1 provider % outside tenant scope', v_provider_id
      USING ERRCODE = '42501';
  END IF;

  -- A Vault id proves nothing by itself. It must already back a credential of the same organization.
  IF v_credentials_vault_id IS NOT NULL
     AND public.request_role_is_service_v1() IS NOT TRUE
     AND public.is_platform_user() IS NOT TRUE
     AND NOT EXISTS (
       SELECT 1
         FROM public.provider_auth_configs known
         JOIN public.providers owner_provider ON owner_provider.id = known.provider_id
        WHERE known.credentials_vault_id = v_credentials_vault_id
          AND COALESCE(known.owner_organization_id, owner_provider.organization_id) = v_target_org
     ) THEN
    RAISE EXCEPTION 'ui_upsert_provider_auth_config_v1 credentials_vault_id outside tenant scope'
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
      last_rotated_at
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
      END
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
           END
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
REVOKE ALL ON FUNCTION public.ui_upsert_provider_auth_config_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_upsert_provider_auth_config_v1(jsonb) TO authenticated, service_role;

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
     AND (public.current_user_org_id() IS DISTINCT FROM v_target_org_id
          OR public.current_user_scope_type() IS DISTINCT FROM 'tenant') THEN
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

  -- A Vault id proves nothing by itself. It must already back a credential of the same organization.
  IF v_credentials_vault_id IS NOT NULL
     AND public.request_role_is_service_v1() IS NOT TRUE
     AND public.is_platform_user() IS NOT TRUE
     AND NOT EXISTS (
       SELECT 1
         FROM public.provider_auth_configs known
         JOIN public.providers owner_provider ON owner_provider.id = known.provider_id
        WHERE known.credentials_vault_id = v_credentials_vault_id
          AND COALESCE(known.owner_organization_id, owner_provider.organization_id) = v_target_org_id
     ) THEN
    RAISE EXCEPTION 'ui_bind_provider_account_credential_v1 credentials_vault_id outside tenant scope'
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
      CASE WHEN v_provider_org_id <> v_target_org_id THEN v_target_org_id END
    );
  ELSE
    SELECT pac.id, pac.provider_id, pac.auth_type, pac.owner_organization_id, p.organization_id AS provider_org_id
      INTO v_existing_config
      FROM public.provider_auth_configs pac
      JOIN public.providers p ON p.id = pac.provider_id
     WHERE pac.id = v_auth_config_id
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

    IF (NOT v_is_platform
        AND v_existing_config.provider_org_id NOT IN (v_target_org_id, v_nil_org))
       OR v_existing_config.owner_organization_id <> v_target_org_id THEN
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
REVOKE ALL ON FUNCTION public.ui_bind_provider_account_credential_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_bind_provider_account_credential_v1(jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_revoke_provider_auth_config_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_decision_id UUID := gen_random_uuid();
  v_resource_id UUID := NULLIF(p_args->>'config_id', '')::uuid;
  v_reason TEXT := NULLIF(btrim(COALESCE(p_args->>'reason', '')), '');
  v_before public.provider_auth_configs%ROWTYPE;
  v_target_org UUID;
  v_already_revoked BOOLEAN := FALSE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_revoke_provider_auth_config_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('integration_plugins.write');

  IF v_resource_id IS NULL THEN
    RAISE EXCEPTION 'ui_revoke_provider_auth_config_v1 requires config_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_before FROM public.provider_auth_configs WHERE id = v_resource_id FOR UPDATE;
  IF v_before.id IS NULL THEN
    RAISE EXCEPTION 'ui_revoke_provider_auth_config_v1 provider_auth_config % not found', v_resource_id
      USING ERRCODE = '23503';
  END IF;

  SELECT organization_id INTO v_target_org
    FROM public.providers
   WHERE id = v_before.provider_id;
  -- A credential bound for one organization is revoked by that organization, whoever owns its provider.
  v_target_org := COALESCE(v_before.owner_organization_id, v_target_org);
  IF NOT public.is_platform_user()
     AND (v_target_org IS DISTINCT FROM v_org_id
          OR public.current_user_scope_type() IS DISTINCT FROM 'tenant') THEN
    RAISE EXCEPTION 'ui_revoke_provider_auth_config_v1 provider_auth_config % outside tenant scope', v_resource_id
      USING ERRCODE = '42501';
  END IF;

  v_already_revoked := COALESCE((v_before.credentials->>'revoked')::boolean, FALSE);

  IF NOT v_already_revoked THEN
    -- Replace any vault-stored or legacy plaintext credentials with a
    -- tombstone JSONB. Clear credentials_vault_id so the only credential
    -- source is the tombstone (the credentials_present constraint is
    -- satisfied because the JSONB is non-null).
    UPDATE public.provider_auth_configs
       SET credentials = jsonb_build_object(
             'revoked', true,
             'revoked_at', to_jsonb(now()),
             'revoked_by', to_jsonb(v_user_id),
             'reason', to_jsonb(v_reason)
           ),
           credentials_vault_id = NULL,
           expires_at = now()
     WHERE id = v_resource_id;
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, COALESCE(v_target_org, '00000000-0000-0000-0000-000000000000'::uuid),
    'integrations.revoke_credential', 'provider_auth_config', v_resource_id,
    'ui_revoke_provider_auth_config_v1',
    CASE WHEN v_already_revoked THEN 'no_op' ELSE 'revoked' END,
    jsonb_strip_nulls(jsonb_build_object(
      'provider_id', v_before.provider_id,
      'auth_type', v_before.auth_type,
      'reason', v_reason
    )),
    'ui_revoke_provider_auth_config_v1', v_correlation_id::uuid
  );

  IF NOT v_already_revoked AND v_target_org IS NOT NULL THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      v_target_org, 'provider_auth_config.revoked', 'provider_auth_config', v_resource_id,
      jsonb_strip_nulls(jsonb_build_object(
        'provider_id', v_before.provider_id,
        'reason', v_reason
      )),
      v_correlation_id::uuid, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'provider_auth_config_id', v_resource_id,
    'idempotent_no_op', v_already_revoked,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_revoke_provider_auth_config_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_revoke_provider_auth_config_v1(jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_unbind_provider_account_credential_v1(p_args jsonb)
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
  v_requested_provider_account_category TEXT := COALESCE(
    NULLIF(btrim(p_args->>'provider_account_category'), ''),
    NULLIF(btrim(p_args->>'category'), '')
  );
  v_provider_account_category TEXT := v_requested_provider_account_category;
  v_route_category TEXT;
  v_route_provider_id UUID;
  v_existing JSONB := NULL;
  v_resolved JSONB := NULL;
  v_company_id TEXT := NULLIF(btrim(COALESCE(p_args->>'company_id', p_args #>> '{provider_account,company_id}')), '');
  v_previous_auth_config_id UUID := NULL;
  v_settings_id UUID;
  v_settings_version_id UUID;
  v_settings_version_number INT;
  v_settings_value JSONB;
  v_correlation_id UUID := gen_random_uuid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_unbind_provider_account_credential_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('integration_plugins.write');

  IF v_target_org_id IS NULL THEN
    RAISE EXCEPTION 'ui_unbind_provider_account_credential_v1 requires tenant organization scope'
      USING ERRCODE = '23502';
  END IF;

  IF NOT v_is_platform
     AND (v_target_org_id IS DISTINCT FROM v_user_org_id
          OR public.current_user_scope_type() IS DISTINCT FROM 'tenant') THEN
    RAISE EXCEPTION 'ui_unbind_provider_account_credential_v1 tenant % outside caller scope', v_target_org_id
      USING ERRCODE = '42501';
  END IF;

  IF v_scope_type NOT IN ('tenant', 'source') THEN
    RAISE EXCEPTION 'ui_unbind_provider_account_credential_v1 unsupported scope_type %', v_scope_type
      USING ERRCODE = '23514';
  END IF;

  IF v_scope_type = 'tenant' THEN
    v_scope_id := v_target_org_id;
  ELSIF v_scope_type = 'source' THEN
    IF v_source_id IS NULL THEN
      RAISE EXCEPTION 'ui_unbind_provider_account_credential_v1 source scope requires source_id'
        USING ERRCODE = '23502';
    END IF;

    SELECT ws.organization_id
      INTO v_target_org_id
      FROM public.webhook_sources ws
     WHERE ws.id = v_source_id
     LIMIT 1;

    IF v_target_org_id IS NULL THEN
      RAISE EXCEPTION 'ui_unbind_provider_account_credential_v1 source % not found', v_source_id
        USING ERRCODE = '23503';
    END IF;

    IF NOT v_is_platform AND v_target_org_id <> v_user_org_id THEN
      RAISE EXCEPTION 'ui_unbind_provider_account_credential_v1 source % outside caller scope', v_source_id
        USING ERRCODE = '42501';
    END IF;

    v_scope_id := v_source_id;
  END IF;

  IF v_route_id IS NOT NULL OR (v_route_method IS NOT NULL AND v_route_path IS NOT NULL) THEN
    SELECT r.id,
           r.provider_id,
           NULLIF(r.policy #>> '{provider_account,category}', '')
      INTO v_route_id,
           v_route_provider_id,
           v_route_category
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
      RAISE EXCEPTION 'ui_unbind_provider_account_credential_v1 API route not found'
        USING ERRCODE = '23503';
    END IF;

    IF v_route_category IS NULL THEN
      RAISE EXCEPTION 'ui_unbind_provider_account_credential_v1 API route % has no provider_account category', v_route_id
        USING ERRCODE = '23514';
    END IF;

    IF v_route_provider_id IS NULL THEN
      RAISE EXCEPTION 'ui_unbind_provider_account_credential_v1 API route % has no provider_id', v_route_id
        USING ERRCODE = '23514';
    END IF;

    IF v_requested_provider_account_category IS NOT NULL
       AND v_requested_provider_account_category <> v_route_category THEN
      RAISE EXCEPTION 'ui_unbind_provider_account_credential_v1 provider_account_category % conflicts with route policy %',
        v_requested_provider_account_category, v_route_category
        USING ERRCODE = '23514';
    END IF;

    v_provider_account_category := v_route_category;
  END IF;

  IF v_provider_account_category IS NULL THEN
    RAISE EXCEPTION 'ui_unbind_provider_account_credential_v1 requires provider_account_category or route reference'
      USING ERRCODE = '23502';
  END IF;

  SELECT s.cached_value
    INTO v_existing
    FROM public.settings s
   WHERE s.category = v_provider_account_category
     AND s.scope_type = v_scope_type
     AND s.scope_id IS NOT DISTINCT FROM v_scope_id
   LIMIT 1;

  v_resolved := public.resolve_settings_merged(v_provider_account_category, v_scope_type, v_scope_id);

  IF v_company_id IS NULL THEN
    v_company_id := NULLIF(COALESCE(v_existing->>'company_id', ''), '');
  END IF;

  IF v_company_id IS NULL THEN
    v_company_id := NULLIF(COALESCE(v_resolved->>'company_id', ''), '');
  END IF;

  BEGIN
    v_previous_auth_config_id := NULLIF(
      COALESCE(v_existing->>'auth_config_id', v_resolved->>'auth_config_id', ''),
      ''
    )::uuid;
  EXCEPTION WHEN others THEN
    v_previous_auth_config_id := NULL;
  END;

  v_settings_value := jsonb_build_object(
    'enabled', FALSE,
    'auth_config_id', NULL,
    'unbound_at', clock_timestamp()
  );

  IF v_company_id IS NOT NULL THEN
    v_settings_value := v_settings_value || jsonb_build_object('company_id', v_company_id);
  END IF;

  IF NULLIF(btrim(p_args->>'notes'), '') IS NOT NULL THEN
    v_settings_value := v_settings_value || jsonb_build_object('notes', NULLIF(btrim(p_args->>'notes'), ''));
  END IF;

  SELECT us.settings_id, us.settings_version_id, us.settings_version_number
    INTO v_settings_id, v_settings_version_id, v_settings_version_number
    FROM public.upsert_settings_value_v1(
      v_provider_account_category,
      v_scope_type,
      v_scope_id,
      v_settings_value,
      1,
      COALESCE(NULLIF(btrim(p_args->>'reason'), ''), 'Console V2 provider account credential unbind')
    ) AS us;

  PERFORM public.log_decision(
    p_organization_id := v_target_org_id,
    p_decision_category := 'settings',
    p_resource_type := 'settings',
    p_resource_id := v_settings_id,
    p_decision_point := 'provider_account_credential_unbound',
    p_decision_outcome := 'unbound',
    p_performed_by_system := format('console_v2:%s', v_user_id),
    p_correlation_id := v_correlation_id,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'provider_account_category', v_provider_account_category,
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'route_id', v_route_id,
      'provider_id', v_route_provider_id,
      'previous_auth_config_id', v_previous_auth_config_id,
      'company_id', v_company_id
    )),
    p_decision_reason := 'Provider account credential association removed through Console V2.'
  );

  RETURN jsonb_build_object(
    'ok', true,
    'bound', false,
    'provider_account_category', v_provider_account_category,
    'scope_type', v_scope_type,
    'scope_id', v_scope_id,
    'organization_id', v_target_org_id,
    'provider_id', v_route_provider_id,
    'route_id', v_route_id,
    'previous_auth_config_id', v_previous_auth_config_id,
    'auth_config_id', NULL,
    'company_id', v_company_id,
    'settings_id', v_settings_id,
    'settings_version_id', v_settings_version_id,
    'settings_version_number', v_settings_version_number,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_correlation_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_unbind_provider_account_credential_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_unbind_provider_account_credential_v1(jsonb) TO authenticated, service_role;

COMMIT;
