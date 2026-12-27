-- The settings reads follow the same rule as client_updates_read_v1: a client sees the address that receives its status
-- updates only when the client saved it. The two readers keep their live bodies; only the redacted value differs.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE FUNCTION public.client_updates_settings_view_v1(p_category TEXT, p_value JSONB)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT CASE WHEN p_category = 'client_webhook_policy' AND public.current_user_scope_type() IN ('client', 'sender')
      AND p_value ? 'url' AND p_value->'self_service' IS DISTINCT FROM jsonb_build_object('by', 'client',
        'address', public.client_updates_address_mark_v1(public.current_user_client_id(), p_value->>'url'))
    THEN p_value - 'url' - 'headers' - 'auth' - 'self_service' || jsonb_strip_nulls(jsonb_build_object('url',
      'https://' || lower(substring(p_value->>'url' FROM '^[A-Za-z]+://(?:[^/?#@]*@)?([^/?#:@]+)'))))
    ELSE p_value END;
$function$;
REVOKE ALL ON FUNCTION public.client_updates_settings_view_v1(TEXT, JSONB) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_settings_preview_v1(p_category text, p_scope_type text DEFAULT NULL::text, p_scope_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope_type TEXT;
  v_scope_id UUID;
  v_org_id UUID;
  v_client_id UUID;
  v_sender_id UUID;
  v_settings_id UUID;
  v_settings_version_id UUID;
  v_value JSONB;
  v_version INT;
  v_scope_path JSONB;
  v_resolution_id UUID;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'ui_settings_preview_v1 requires authenticated user';
  END IF;

  IF p_category IS NULL OR btrim(p_category) = '' THEN
    RAISE EXCEPTION 'ui_settings_preview_v1 requires category';
  END IF;

  SELECT scope_type, scope_id, organization_id, client_id, sender_id
    INTO v_scope_type, v_scope_id, v_org_id, v_client_id, v_sender_id
    FROM public.resolve_settings_scope_context_v1(p_scope_type, p_scope_id)
    LIMIT 1;

  PERFORM public.assert_capability_v1('settings.read', v_scope_type, v_scope_id);

  SELECT settings_id, settings_version_id, scope_type, scope_id, value, version, scope_path
    INTO v_settings_id, v_settings_version_id, v_scope_type, v_scope_id, v_value, v_version, v_scope_path
    FROM public.resolve_settings_row(p_category, v_scope_type, v_scope_id)
    LIMIT 1;

  IF v_value IS NULL THEN
    RAISE EXCEPTION 'ui_settings_preview_v1 settings not found';
  END IF;

  v_resolution_id := public.log_settings_resolution(
    p_organization_id := v_org_id,
    p_category := p_category,
    p_winning_scope_type := v_scope_type,
    p_winning_scope_id := v_scope_id,
    p_winning_settings_id := v_settings_id,
    p_winning_settings_version_id := v_settings_version_id,
    p_winning_version := v_version,
    p_scope_path := v_scope_path,
    p_inputs := jsonb_strip_nulls(jsonb_build_object(
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'client_id', v_client_id,
      'sender_id', v_sender_id
    )),
    p_merge_notes := NULL
  );

  RETURN jsonb_build_object(
    'category', p_category,
    'scope_type', v_scope_type,
    'scope_id', v_scope_id,
    'settings_id', v_settings_id,
    'settings_version_id', v_settings_version_id,
    'settings_resolution_id', v_resolution_id,
    'scope_path', v_scope_path,
    'value', public.settings_preview_redact_v1(public.client_updates_settings_view_v1(p_category, v_value))
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_settings_preview_v1(TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_settings_preview_v1(TEXT, TEXT, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.resolve_console_settings_v1(p_category text, p_context jsonb)
 RETURNS TABLE(settings_id uuid, settings_version_id uuid, scope_type text, scope_id uuid, value jsonb, version integer, scope_path jsonb, value_redacted boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_caller_type TEXT := public.current_user_scope_type();
  v_caller_id UUID := public.current_user_scope_id();
  v_context JSONB := COALESCE(p_context, '{}'::jsonb);
  v_capabilities TEXT[];
  v_provider_account BOOLEAN;
  v_check_type TEXT;
  v_check_id UUID;
  v_scope RECORD;
  v_id UUID;
  v_row RECORD;
  v_value JSONB;
BEGIN
  IF current_setting('role', TRUE) IS DISTINCT FROM 'authenticated'
     OR auth.uid() IS NULL OR v_org IS NULL OR v_caller_type IS NULL THEN
    RAISE EXCEPTION 'Console settings require an active tenant session' USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(v_context) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Console settings context must be a JSON object' USING ERRCODE = '22023';
  END IF;
  IF v_context - ARRAY['resource_id', 'webhook_source_id', 'sender_id', 'client_id', 'organization_id']
       <> '{}'::jsonb THEN
    RAISE EXCEPTION 'Console settings context contains unsupported keys' USING ERRCODE = '22023';
  END IF;

  SELECT registry.console_read_capabilities INTO v_capabilities
  FROM public.settings_category_registry AS registry
  WHERE registry.category = p_category;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Console settings read denied' USING ERRCODE = '42501';
  END IF;

  v_context := jsonb_strip_nulls(v_context);
  IF NOT v_context ? 'organization_id' THEN
    v_context := v_context || jsonb_build_object('organization_id', v_org);
  END IF;
  FOR v_scope IN
    SELECT selector.scope_type, v_context ->> selector.context_key AS id
    FROM (VALUES
      (1, 'resource', 'resource_id'),
      (2, 'source', 'webhook_source_id'),
      (3, 'sender', 'sender_id'),
      (4, 'client', 'client_id'),
      (5, 'tenant', 'organization_id')
    ) AS selector(rank, scope_type, context_key)
    WHERE v_context ? selector.context_key
    ORDER BY selector.rank
  LOOP
    v_id := public.mapping_studio_try_uuid_v1(v_scope.id);
    IF v_id IS NULL THEN
      RAISE EXCEPTION 'Console settings context requires valid scope identifiers' USING ERRCODE = '22023';
    END IF;
    IF NOT COALESCE(public.access_policy_scope_is_visible_to_current_user_v1(v_scope.scope_type, v_id), FALSE)
       AND NOT (v_caller_type = 'sender' AND v_scope.scope_type = 'client'
                AND public.current_user_client_id() IS NOT DISTINCT FROM v_id) THEN
      RAISE EXCEPTION 'Console settings read denied' USING ERRCODE = '42501';
    END IF;
    IF v_check_type IS NULL THEN
      v_check_type := v_scope.scope_type;
      v_check_id := v_id;
    END IF;
  END LOOP;

  -- Platform-scoped sessions are also bound to their own tenant here.
  PERFORM public.settings_policy_assert_context_scope_v1(p_category, v_context, p_bound_org => v_org);

  -- A restricted caller may read inherited settings using their own scoped capability.
  IF (v_check_type = 'tenant' AND v_caller_type IN ('client', 'sender'))
     OR (v_check_type = 'client' AND v_caller_type = 'sender') THEN
    v_check_type := v_caller_type;
    v_check_id := v_caller_id;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.schema_registry AS registered
    WHERE registered.category = p_category AND registered.is_active
      AND registered.schema = public.provider_account_settings_schema_v1()
  ) INTO v_provider_account;
  IF v_provider_account THEN
    v_capabilities := v_capabilities || ARRAY['api_gateway.read', 'provider_auth.read', 'integration_plugins.write'];
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM unnest(array_prepend('settings.read', v_capabilities)) AS allowed(capability)
    WHERE public.user_has_capability_v1(allowed.capability, v_check_type, v_check_id)
  ) THEN
    RAISE EXCEPTION 'Console settings read denied' USING ERRCODE = '42501';
  END IF;

  SELECT resolved.* INTO v_row
  FROM public.resolve_settings_row_from_bound_policy_context_v1(p_category, v_context) AS resolved;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_value := public.settings_preview_redact_v1(public.client_updates_settings_view_v1(p_category, v_row.value));
  -- The snooze selector is an option identifier already included in the safe value.
  IF p_category = 'ui_presentation_policy' AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(v_value #> '{task_snooze,options}') = 'array'
        THEN v_value #> '{task_snooze,options}' ELSE '[]'::jsonb END
    ) AS option
    WHERE jsonb_typeof(option -> 'value') = 'string'
      AND option -> 'value' <> '"REDACTED"'::jsonb
      AND option -> 'value' = v_row.value #> '{task_snooze,default_key}'
  ) THEN
    v_value := jsonb_set(v_value, '{task_snooze,default_key}', v_row.value #> '{task_snooze,default_key}');
  END IF;

  RETURN QUERY SELECT v_row.settings_id, v_row.settings_version_id, v_row.scope_type,
    v_row.scope_id, v_value, v_row.version, v_row.scope_path, v_value IS DISTINCT FROM v_row.value;
END;
$function$;
REVOKE ALL ON FUNCTION api.resolve_console_settings_v1(TEXT, JSONB) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.resolve_console_settings_v1(TEXT, JSONB) TO authenticated;

COMMIT;
