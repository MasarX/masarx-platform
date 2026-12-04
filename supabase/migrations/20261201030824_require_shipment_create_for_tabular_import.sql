BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE FUNCTION public.assert_shipment_import_create_permission_v1(p_resource_key TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF p_resource_key = 'shipments' THEN
    -- Use the same actor-scope capability as ui_create_shipment_v1.
    PERFORM public.assert_capability_v1(
      'shipments.write', public.current_user_scope_type(), public.current_user_scope_id()
    );
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.assert_shipment_import_create_permission_v1(TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.assert_shipment_import_create_permission_v1(TEXT) TO postgres;

CREATE OR REPLACE FUNCTION public.ui_tabular_import_profiles_v1(
  p_resource TEXT
)
RETURNS TABLE (
  id UUID,
  profile_name TEXT,
  profile_slug TEXT,
  header_fingerprint TEXT,
  sheet_hint TEXT,
  write_mode TEXT,
  mapping_key TEXT,
  mapping_config JSONB,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
SET row_security = on
AS $function$
DECLARE
  v_resource_key TEXT := NULLIF(btrim(COALESCE(p_resource, '')), '');
  v_org_id UUID := public.current_user_org_id();
  v_resource JSONB;
  v_capability TEXT;
BEGIN
  IF v_resource_key IS NULL THEN
    RAISE EXCEPTION 'ui_tabular_import_profiles_v1 requires resource key';
  END IF;

  v_resource := public.tabular_import_resolve_resource_v1(v_resource_key);
  IF v_resource IS NULL THEN
    RAISE EXCEPTION 'ui_tabular_import_profiles_v1 unknown resource %', v_resource_key;
  END IF;

  IF COALESCE((v_resource#>>ARRAY['import','enabled'])::boolean, FALSE) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'ui_tabular_import_profiles_v1 import disabled for resource %', v_resource_key;
  END IF;

  PERFORM public.assert_shipment_import_create_permission_v1(v_resource_key);

  v_capability := COALESCE(
    NULLIF(btrim(COALESCE(v_resource#>>ARRAY['import','capability'], '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_write', '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_read', '')), '')
  );
  IF v_capability IS NOT NULL THEN
    PERFORM public.assert_capability_v1(v_capability, 'tenant', v_org_id);
  END IF;

  RETURN QUERY
  SELECT
    mc.id,
    NULLIF(btrim(COALESCE(mc.mapping_config->>'profile_name', '')), '') AS profile_name,
    public.tabular_import_slug_v1(
      COALESCE(
        NULLIF(btrim(COALESCE(mc.mapping_config->>'profile_name', '')), ''),
        split_part(mc.mapping_key, '::', 3)
      )
    ) AS profile_slug,
    NULLIF(btrim(COALESCE(mc.mapping_config->>'header_fingerprint', '')), '') AS header_fingerprint,
    NULLIF(btrim(COALESCE(mc.mapping_config->>'sheet_hint', '')), '') AS sheet_hint,
    COALESCE(NULLIF(btrim(COALESCE(mc.mapping_config->>'write_mode', '')), ''), 'create') AS write_mode,
    mc.mapping_key,
    mc.mapping_config,
    mc.created_at,
    mc.updated_at
  FROM public.mapping_configs mc
  WHERE mc.organization_id = v_org_id
    AND mc.mapping_type = 'tabular_import'
    AND COALESCE(mc.mapping_config->>'resource_key', '') = v_resource_key
  ORDER BY mc.updated_at DESC, mc.created_at DESC;
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_tabular_import_profiles_v1(
  p_resource TEXT,
  p_scope_context JSONB
)
RETURNS TABLE (
  id UUID,
  profile_name TEXT,
  profile_slug TEXT,
  header_fingerprint TEXT,
  sheet_hint TEXT,
  write_mode TEXT,
  mapping_key TEXT,
  mapping_config JSONB,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
SET row_security = on
AS $function$
DECLARE
  v_resource_key TEXT := NULLIF(btrim(COALESCE(p_resource, '')), '');
  v_scope_resolution JSONB := public.ui_resolve_import_scope_context_v1(
    jsonb_build_object('scope_context', COALESCE(p_scope_context, '{}'::jsonb))
  );
  v_org_id UUID := public.mapping_studio_try_uuid_v1(v_scope_resolution->>'organization_id');
  v_resource JSONB;
  v_capability TEXT;
BEGIN
  IF v_resource_key IS NULL THEN
    RAISE EXCEPTION 'ui_tabular_import_profiles_v1 requires resource key';
  END IF;
  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'ui_tabular_import_profiles_v1 requires organization scope';
  END IF;

  v_resource := public.tabular_import_resolve_resource_v1(v_resource_key);
  IF v_resource IS NULL THEN
    RAISE EXCEPTION 'ui_tabular_import_profiles_v1 unknown resource %', v_resource_key;
  END IF;

  IF COALESCE((v_resource#>>ARRAY['import','enabled'])::boolean, FALSE) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'ui_tabular_import_profiles_v1 import disabled for resource %', v_resource_key;
  END IF;

  PERFORM public.assert_shipment_import_create_permission_v1(v_resource_key);

  v_capability := COALESCE(
    NULLIF(btrim(COALESCE(v_resource#>>ARRAY['import','capability'], '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_write', '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_read', '')), '')
  );
  IF v_capability IS NOT NULL THEN
    PERFORM public.assert_capability_v1(v_capability, 'tenant', v_org_id);
  END IF;

  RETURN QUERY
  SELECT
    mc.id,
    NULLIF(btrim(COALESCE(mc.mapping_config->>'profile_name', '')), '') AS profile_name,
    public.tabular_import_slug_v1(
      COALESCE(
        NULLIF(btrim(COALESCE(mc.mapping_config->>'profile_name', '')), ''),
        split_part(mc.mapping_key, '::', 3)
      )
    ) AS profile_slug,
    NULLIF(btrim(COALESCE(mc.mapping_config->>'header_fingerprint', '')), '') AS header_fingerprint,
    NULLIF(btrim(COALESCE(mc.mapping_config->>'sheet_hint', '')), '') AS sheet_hint,
    COALESCE(NULLIF(btrim(COALESCE(mc.mapping_config->>'write_mode', '')), ''), 'create') AS write_mode,
    mc.mapping_key,
    mc.mapping_config,
    mc.created_at,
    mc.updated_at
  FROM public.mapping_configs mc
  WHERE mc.organization_id = v_org_id
    AND mc.mapping_type = 'tabular_import'
    AND COALESCE(mc.mapping_config->>'resource_key', '') = v_resource_key
  ORDER BY mc.updated_at DESC, mc.created_at DESC;
END;
$function$;

CREATE OR REPLACE FUNCTION public.tabular_import_prepare_base_v1(
  p_payload JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
SET row_security = on
AS $function$
DECLARE
  v_payload JSONB := COALESCE(p_payload, '{}'::jsonb);
  v_user_id UUID := auth.uid();
  v_scope_resolution JSONB := public.ui_resolve_import_scope_context_v1(v_payload);
  v_org_id UUID := public.mapping_studio_try_uuid_v1(v_scope_resolution->>'organization_id');
  v_client_id UUID := public.mapping_studio_try_uuid_v1(v_scope_resolution->>'client_id');
  v_sender_id UUID := public.mapping_studio_try_uuid_v1(v_scope_resolution->>'sender_id');
  v_resource_key TEXT := NULLIF(btrim(COALESCE(v_payload->>'resource_key', '')), '');
  v_write_mode TEXT := lower(COALESCE(NULLIF(btrim(COALESCE(v_payload->>'write_mode', '')), ''), 'create'));
  v_rule_source TEXT := lower(COALESCE(NULLIF(btrim(COALESCE(v_payload->>'rule_source', '')), ''), 'auto'));
  v_source_format TEXT := lower(COALESCE(NULLIF(btrim(COALESCE(v_payload->>'source_format', '')), ''), 'csv'));
  v_source_file_name TEXT := NULLIF(btrim(COALESCE(v_payload->>'source_file_name', '')), '');
  v_source_artifact_id UUID := public.mapping_studio_try_uuid_v1(v_payload->>'source_artifact_id');
  v_sheet_name TEXT := NULLIF(btrim(COALESCE(v_payload->>'sheet_name', '')), '');
  v_header_fingerprint TEXT := NULLIF(btrim(COALESCE(v_payload->>'header_fingerprint', '')), '');
  v_headers JSONB := COALESCE(v_payload->'headers', '[]'::jsonb);
  v_rows JSONB := COALESCE(v_payload->'rows', '[]'::jsonb);
  v_rules_payload JSONB := COALESCE(v_payload->'rules', '[]'::jsonb);
  v_resource JSONB;
  v_relation TEXT;
  v_relation_schema TEXT := 'public';
  v_relation_table TEXT := NULL;
  v_id_column TEXT;
  v_scope_columns JSONB := '{}'::jsonb;
  v_capability TEXT;
  v_allow_upsert BOOLEAN := FALSE;
  v_default_write_mode TEXT := 'create';
  v_identity_columns TEXT[] := ARRAY[]::TEXT[];
  v_resource_formats TEXT[] := ARRAY[]::TEXT[];
  v_importable_columns JSONB := '[]'::jsonb;
  v_required_targets TEXT[] := ARRAY[]::TEXT[];
  v_relation_required_targets TEXT[] := ARRAY[]::TEXT[];
  v_policy_row RECORD;
  v_policy JSONB := '{}'::jsonb;
  v_policy_formats TEXT[] := ARRAY['csv','xls','xlsx'];
  v_policy_max_rows INT := 5000;
  v_global_blocking JSONB := '[]'::jsonb;
  v_available_profiles JSONB := '[]'::jsonb;
  v_profile_match JSONB := NULL;
  v_profile_rules JSONB := '[]'::jsonb;
  v_candidate_rules JSONB := '[]'::jsonb;
  v_effective_rules JSONB := '[]'::jsonb;
  v_effective_target_keys TEXT[] := ARRAY[]::TEXT[];
  v_effective_source_headers TEXT[] := ARRAY[]::TEXT[];
  v_unmatched_headers TEXT[] := ARRAY[]::TEXT[];
  v_unresolved_targets TEXT[] := ARRAY[]::TEXT[];
  v_run_id UUID;
  v_row_item JSONB;
  v_rule JSONB;
  v_column JSONB;
  v_source_column TEXT;
  v_target_field TEXT;
  v_index INT := 0;
  v_total_rows INT := 0;
  v_will_create INT := 0;
  v_will_update INT := 0;
  v_will_skip INT := 0;
  v_blocked_count INT := 0;
  v_warning_count INT := 0;
  v_rows_preview JSONB := '[]'::jsonb;
  v_automatic_corrections JSONB := '[]'::jsonb;
  v_blocking_diagnostics JSONB := '[]'::jsonb;
  v_warning_diagnostics JSONB := '[]'::jsonb;
  v_mapped_row JSONB;
  v_diagnostics JSONB;
  v_coercions JSONB;
  v_action TEXT;
  v_execution_status TEXT;
  v_reason_codes JSONB;
  v_reason_messages JSONB;
  v_value_result JSONB;
  v_match JSONB;
  v_match_count INT;
  v_target_record_id TEXT;
  v_required_target TEXT;
  v_row_required_targets TEXT[] := ARRAY[]::TEXT[];
  v_identity_signature TEXT;
  v_seen_identity_signatures TEXT[] := ARRAY[]::TEXT[];
  v_rows_count_from_json INT := 0;
BEGIN
  IF jsonb_typeof(v_payload) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 requires payload object';
  END IF;
  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 requires organization context';
  END IF;
  IF v_resource_key IS NULL THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 requires resource_key';
  END IF;
  IF jsonb_typeof(v_headers) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 requires headers array';
  END IF;
  IF jsonb_typeof(v_rows) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 requires rows array';
  END IF;
  IF jsonb_typeof(v_rules_payload) IS DISTINCT FROM 'array' THEN
    v_rules_payload := '[]'::jsonb;
  END IF;

  v_resource := public.tabular_import_resolve_resource_v1(v_resource_key);
  IF v_resource IS NULL THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 unknown resource %', v_resource_key;
  END IF;

  IF COALESCE((v_resource#>>ARRAY['import','enabled'])::boolean, FALSE) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 import disabled for resource %', v_resource_key;
  END IF;

  PERFORM public.assert_shipment_import_create_permission_v1(v_resource_key);

  v_capability := COALESCE(
    NULLIF(btrim(COALESCE(v_resource#>>ARRAY['import','capability'], '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_write', '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_read', '')), '')
  );
  IF v_capability IS NOT NULL THEN
    PERFORM public.assert_capability_v1(v_capability, 'tenant', v_org_id);
  END IF;

  v_relation := NULLIF(btrim(COALESCE(v_resource->>'relation', '')), '');
  v_relation_schema := split_part(COALESCE(v_relation, ''), '.', 1);
  v_relation_table := split_part(COALESCE(v_relation, ''), '.', 2);
  IF NULLIF(btrim(COALESCE(v_relation_table, '')), '') IS NULL THEN
    v_relation_table := v_relation_schema;
    v_relation_schema := 'public';
  END IF;
  v_id_column := COALESCE(NULLIF(btrim(COALESCE(v_resource->>'id_column', '')), ''), 'id');
  v_scope_columns := COALESCE(v_resource->'scope_columns', '{}'::jsonb);
  v_default_write_mode := lower(COALESCE(NULLIF(btrim(COALESCE(v_resource#>>ARRAY['import','default_write_mode'], '')), ''), 'create'));
  BEGIN
    v_allow_upsert := COALESCE(NULLIF(v_resource#>>ARRAY['import','allow_upsert'], '')::boolean, FALSE);
  EXCEPTION
    WHEN OTHERS THEN
      v_allow_upsert := FALSE;
  END;

  IF v_relation IS NULL THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 resource % missing relation', v_resource_key;
  END IF;

  SELECT ARRAY(
    SELECT value
    FROM jsonb_array_elements_text(COALESCE(v_resource#>'{import,identity_columns}', '[]'::jsonb)) AS value
    WHERE NULLIF(btrim(value), '') IS NOT NULL
  ) INTO v_identity_columns;

  SELECT ARRAY(
    SELECT lower(value)
    FROM jsonb_array_elements_text(COALESCE(v_resource#>'{import,accepted_formats}', '[]'::jsonb)) AS value
    WHERE NULLIF(btrim(value), '') IS NOT NULL
  ) INTO v_resource_formats;

  IF v_write_mode NOT IN ('create', 'upsert') THEN
    v_write_mode := v_default_write_mode;
  END IF;
  IF v_write_mode = 'upsert' AND (NOT v_allow_upsert OR array_length(v_identity_columns, 1) IS NULL) THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 upsert not allowed for resource %', v_resource_key;
  END IF;

  SELECT jsonb_agg(column_entry.value)
    INTO v_importable_columns
    FROM jsonb_array_elements(COALESCE(v_resource->'columns', '[]'::jsonb)) AS column_entry(value)
   WHERE NULLIF(btrim(COALESCE(column_entry.value->>'key', '')), '') IS NOT NULL
     AND COALESCE(
       NULLIF(column_entry.value#>>ARRAY['import','enabled'], '')::boolean,
       CASE
         WHEN lower(COALESCE(column_entry.value->>'edit_mode', '')) IN ('none', 'read') THEN FALSE
         ELSE TRUE
       END
     ) IS TRUE;

  v_importable_columns := COALESCE(v_importable_columns, '[]'::jsonb);

  SELECT ARRAY(
    SELECT value->>'key'
    FROM jsonb_array_elements(v_importable_columns) AS value
    WHERE COALESCE(NULLIF(value#>>ARRAY['import','required'], '')::boolean, FALSE) IS TRUE
      AND NULLIF(btrim(COALESCE(value->>'key', '')), '') IS NOT NULL
  ) INTO v_required_targets;

  SELECT ARRAY(
    SELECT required_key
    FROM (
      SELECT DISTINCT NULLIF(btrim(COALESCE(value->>'key', '')), '') AS required_key
      FROM jsonb_array_elements(v_importable_columns) AS value
      JOIN pg_namespace n
        ON n.nspname = v_relation_schema
      JOIN pg_class c
        ON c.relnamespace = n.oid
       AND c.relname = v_relation_table
      JOIN pg_attribute a
        ON a.attrelid = c.oid
       AND a.attname = value->>'key'
       AND a.attnum > 0
       AND a.attisdropped = FALSE
      LEFT JOIN pg_attrdef ad
        ON ad.adrelid = a.attrelid
       AND ad.adnum = a.attnum
      WHERE NULLIF(btrim(COALESCE(value->>'key', '')), '') IS NOT NULL
        AND a.attnotnull IS TRUE
        AND COALESCE(a.attidentity, '') = ''
        AND COALESCE(a.attgenerated, '') = ''
        AND ad.adbin IS NULL
        AND value->>'key' <> v_id_column
        AND NOT (
          (v_scope_columns ? 'tenant' AND v_scope_columns->>'tenant' = value->>'key' AND v_org_id IS NOT NULL)
          OR (v_scope_columns ? 'client' AND v_scope_columns->>'client' = value->>'key' AND v_client_id IS NOT NULL)
          OR (v_scope_columns ? 'sender' AND v_scope_columns->>'sender' = value->>'key' AND v_sender_id IS NOT NULL)
        )
    ) AS required_columns
    WHERE required_key IS NOT NULL
    ORDER BY required_key
  ) INTO v_relation_required_targets;

  -- A read scope can use the row's own ID, which the import writer leaves to the database.
  FOR v_target_field IN
    SELECT NULLIF(btrim(v_scope_columns->>scopes.scope_key), '')
    FROM (VALUES (1, 'client', v_client_id), (2, 'sender', v_sender_id))
      AS scopes(ordinal, scope_key, scope_id)
    WHERE scopes.scope_id IS NULL
    ORDER BY scopes.ordinal
  LOOP
    IF v_target_field <> v_id_column AND NOT (v_target_field = ANY(v_required_targets)) THEN
      v_required_targets := array_append(v_required_targets, v_target_field);
    END IF;
  END LOOP;

  SELECT *
    INTO v_policy_row
    FROM public.resolve_tabular_import_policy_v1(
      jsonb_strip_nulls(
        jsonb_build_object(
          'organization_id', v_org_id,
          'client_id', v_client_id,
          'sender_id', v_sender_id,
          'resource_key', v_resource_key
        )
      )
    )
   LIMIT 1;

  v_policy := COALESCE(v_policy_row.value, '{}'::jsonb);
  SELECT ARRAY(
    SELECT lower(value)
    FROM jsonb_array_elements_text(COALESCE(v_policy->'accepted_formats', '[]'::jsonb)) AS value
    WHERE NULLIF(btrim(value), '') IS NOT NULL
  ) INTO v_policy_formats;

  BEGIN
    v_policy_max_rows := COALESCE(NULLIF(v_policy->>'max_rows', '')::int, v_policy_max_rows);
  EXCEPTION
    WHEN OTHERS THEN
      v_policy_max_rows := 5000;
  END;

  IF v_source_format IS NULL OR v_source_format NOT IN ('csv', 'xls', 'xlsx') THEN
    v_global_blocking := v_global_blocking || jsonb_build_array(
      jsonb_build_object(
        'level', 'error',
        'blocking', TRUE,
        'code', 'source_format_invalid',
        'message', 'Unsupported import format.',
        'why', 'The uploaded file format is not supported by the tabular import runtime.',
        'recommended_fix', 'Upload a CSV, XLS, or XLSX file.'
      )
    );
  ELSIF NOT (v_source_format = ANY(v_policy_formats)) OR NOT (v_source_format = ANY(v_resource_formats)) THEN
    v_global_blocking := v_global_blocking || jsonb_build_array(
      jsonb_build_object(
        'level', 'error',
        'blocking', TRUE,
        'code', 'source_format_not_allowed',
        'message', 'This resource does not allow the uploaded file format.',
        'why', 'The import policy or resource contract rejected the selected source format.',
        'recommended_fix', 'Use one of the allowed formats for this resource.'
      )
    );
  END IF;

  SELECT count(*) INTO v_rows_count_from_json FROM jsonb_array_elements(v_rows);

  IF v_rows_count_from_json = 0 THEN
    v_global_blocking := v_global_blocking || jsonb_build_array(
      jsonb_build_object(
        'level', 'error',
        'blocking', TRUE,
        'code', 'rows_missing',
        'message', 'No rows were detected in the uploaded file.',
        'why', 'The source workbook did not produce any importable rows.',
        'recommended_fix', 'Upload a file with headers and at least one data row.'
      )
    );
  ELSIF v_rows_count_from_json > v_policy_max_rows THEN
    v_global_blocking := v_global_blocking || jsonb_build_array(
      jsonb_build_object(
        'level', 'error',
        'blocking', TRUE,
        'code', 'rows_limit_exceeded',
        'message', format('This import contains %s rows which exceeds the configured limit.', v_rows_count_from_json),
        'why', 'The resolved tabular import policy limits the maximum rows per import.',
        'recommended_fix', format('Reduce the file to %s rows or fewer, or update the tabular import policy.', v_policy_max_rows)
      )
    );
  END IF;

  IF v_header_fingerprint IS NULL THEN
    SELECT string_agg(normalized_header, '|' ORDER BY normalized_header)
      INTO v_header_fingerprint
      FROM (
        SELECT regexp_replace(lower(btrim(value)), '[^a-z0-9]+', '_', 'g') AS normalized_header
        FROM jsonb_array_elements_text(v_headers) AS value
        WHERE NULLIF(btrim(value), '') IS NOT NULL
      ) normalized;
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', profile.id,
        'profile_name', profile.profile_name,
        'profile_slug', profile.profile_slug,
        'header_fingerprint', profile.header_fingerprint,
        'sheet_hint', profile.sheet_hint,
        'write_mode', profile.write_mode,
        'mapping_key', profile.mapping_key,
        'mapping_config', profile.mapping_config,
        'created_at', profile.created_at,
        'updated_at', profile.updated_at
      )
      ORDER BY profile.updated_at DESC, profile.created_at DESC
    ),
    '[]'::jsonb
  )
    INTO v_available_profiles
    FROM public.ui_tabular_import_profiles_v1(v_resource_key, COALESCE(v_payload->'scope_context', '{}'::jsonb)) profile;

  SELECT value
    INTO v_profile_match
    FROM jsonb_array_elements(v_available_profiles) AS value
   WHERE COALESCE(value->>'header_fingerprint', '') = COALESCE(v_header_fingerprint, '')
   ORDER BY COALESCE(value->>'updated_at', value->>'created_at', '') DESC
   LIMIT 1;

  IF v_profile_match IS NOT NULL AND jsonb_typeof(v_profile_match#>'{mapping_config,field_rules}') = 'array' THEN
    v_profile_rules := COALESCE(v_profile_match#>'{mapping_config,field_rules}', '[]'::jsonb);
  END IF;

  v_candidate_rules := COALESCE(v_rules_payload, '[]'::jsonb);
  IF jsonb_typeof(v_candidate_rules) IS DISTINCT FROM 'array' THEN
    v_candidate_rules := '[]'::jsonb;
  END IF;

  IF v_rule_source <> 'manual'
     AND jsonb_typeof(v_profile_rules) = 'array'
     AND jsonb_array_length(v_profile_rules) > 0 THEN
    v_effective_rules := v_profile_rules;
    v_rule_source := 'profile';
  ELSIF jsonb_array_length(v_candidate_rules) > 0 THEN
    v_effective_rules := v_candidate_rules;
    v_rule_source := CASE WHEN v_rule_source = 'manual' THEN 'manual' ELSE 'auto' END;
  ELSE
    v_effective_rules := '[]'::jsonb;
    v_rule_source := 'auto';
  END IF;

  IF jsonb_typeof(v_effective_rules) IS DISTINCT FROM 'array' THEN
    v_effective_rules := '[]'::jsonb;
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT NULLIF(btrim(COALESCE(value->>'target_field', '')), '')
    FROM jsonb_array_elements(v_effective_rules) AS value
    WHERE COALESCE(value->>'enabled', 'true') <> 'false'
      AND NULLIF(btrim(COALESCE(value->>'target_field', '')), '') IS NOT NULL
  ) INTO v_effective_target_keys;

  SELECT ARRAY(
    SELECT DISTINCT NULLIF(btrim(COALESCE(value->>'source_column', '')), '')
    FROM jsonb_array_elements(v_effective_rules) AS value
    WHERE COALESCE(value->>'enabled', 'true') <> 'false'
      AND NULLIF(btrim(COALESCE(value->>'source_column', '')), '') IS NOT NULL
  ) INTO v_effective_source_headers;

  SELECT ARRAY(
    SELECT header_value
    FROM jsonb_array_elements_text(v_headers) AS header_value
    WHERE NOT (header_value = ANY(COALESCE(v_effective_source_headers, ARRAY[]::TEXT[])))
  ) INTO v_unmatched_headers;

  SELECT ARRAY(
    SELECT target_key
    FROM unnest(COALESCE(v_required_targets, ARRAY[]::TEXT[])) AS target_key
    WHERE NOT (target_key = ANY(COALESCE(v_effective_target_keys, ARRAY[]::TEXT[])))
      AND NOT (
        (v_scope_columns ? 'tenant' AND v_scope_columns->>'tenant' = target_key AND v_org_id IS NOT NULL)
        OR (v_scope_columns ? 'client' AND v_scope_columns->>'client' = target_key AND v_client_id IS NOT NULL)
        OR (v_scope_columns ? 'sender' AND v_scope_columns->>'sender' = target_key AND v_sender_id IS NOT NULL)
      )
  ) INTO v_unresolved_targets;

  IF array_length(v_unresolved_targets, 1) IS NOT NULL THEN
    v_global_blocking := v_global_blocking || (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
          'level', 'error',
          'blocking', TRUE,
          'code', 'target_unresolved',
          'fieldPath', target_key,
          'message', format('Required target %s is not mapped.', target_key),
          'why', 'The dry-run could not find a source value for a required target field.',
          'recommended_fix', 'Map a source column to this field or provide the missing scope context before approval.'
        )
      ), '[]'::jsonb)
      FROM unnest(v_unresolved_targets) AS target_key
    );
  END IF;

  IF v_source_artifact_id IS NOT NULL THEN
    PERFORM 1
      FROM public.artifacts a
     WHERE a.id = v_source_artifact_id
       AND a.organization_id = v_org_id
       FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'tabular_import_prepare_v1 source artifact is unavailable for this organization'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  INSERT INTO public.tabular_import_runs (
    organization_id,
    client_id,
    sender_id,
    resource_key,
    relation_name,
    write_mode,
    status,
    profile_name,
    header_fingerprint,
    sheet_name,
    source_format,
    source_file_name,
    source_artifact_id,
    summary,
    created_by,
    updated_by
  )
  VALUES (
    v_org_id,
    v_client_id,
    v_sender_id,
    v_resource_key,
    v_relation,
    v_write_mode,
    'prepared',
    NULLIF(btrim(COALESCE(v_profile_match->>'profile_name', '')), ''),
    v_header_fingerprint,
    v_sheet_name,
    v_source_format,
    v_source_file_name,
    v_source_artifact_id,
    jsonb_strip_nulls(jsonb_build_object('rule_source', v_rule_source, 'headers', v_headers)),
    v_user_id,
    v_user_id
  )
  RETURNING id INTO v_run_id;

  IF v_source_artifact_id IS NOT NULL THEN
    INSERT INTO public.artifact_links (
      organization_id,
      artifact_id,
      resource_type,
      resource_id,
      relation_type,
      metadata
    )
    VALUES (
      v_org_id,
      v_source_artifact_id,
      'tabular_import_runs',
      v_run_id,
      'source',
      jsonb_build_object('file_name', v_source_file_name, 'sheet_name', v_sheet_name)
    )
    ON CONFLICT (organization_id, artifact_id, resource_type, resource_id, relation_type) DO NOTHING;
  END IF;

  FOR v_row_item IN
    SELECT value
    FROM jsonb_array_elements(v_rows) AS value
  LOOP
    v_index := v_index + 1;
    IF jsonb_typeof(v_row_item) IS DISTINCT FROM 'object' THEN
      CONTINUE;
    END IF;

    v_total_rows := v_total_rows + 1;
    v_mapped_row := '{}'::jsonb;
    v_diagnostics := COALESCE(v_global_blocking, '[]'::jsonb);
    v_coercions := '[]'::jsonb;

    FOR v_rule IN
      SELECT value
      FROM jsonb_array_elements(v_effective_rules) AS value
    LOOP
      v_source_column := v_rule->>'source_column';
      v_target_field := v_rule->>'target_field';
      v_column := public.tabular_import_resolve_column_v1(v_importable_columns, v_target_field);
      IF v_column IS NULL THEN
        CONTINUE;
      END IF;

      v_value_result := public.tabular_import_coerce_value_v1(v_row_item -> v_source_column, v_column, v_source_column);
      IF v_value_result ? 'diagnostics' THEN
        v_diagnostics := v_diagnostics || COALESCE(v_value_result->'diagnostics', '[]'::jsonb);
      END IF;
      IF v_value_result ? 'coercion' THEN
        v_coercions := v_coercions || jsonb_build_array(v_value_result->'coercion');
      END IF;
      IF v_value_result ? 'value' THEN
        v_mapped_row := jsonb_set(v_mapped_row, ARRAY[v_target_field], COALESCE(v_value_result->'value', 'null'::jsonb), TRUE);
      END IF;
    END LOOP;

    IF v_scope_columns ? 'tenant' AND v_org_id IS NOT NULL THEN
      v_target_field := NULLIF(btrim(COALESCE(v_scope_columns->>'tenant', '')), '');
      IF v_target_field IS NOT NULL AND NOT (v_mapped_row ? v_target_field) THEN
        v_mapped_row := jsonb_set(v_mapped_row, ARRAY[v_target_field], to_jsonb(v_org_id), TRUE);
      END IF;
    END IF;
    IF v_scope_columns ? 'client' AND v_client_id IS NOT NULL THEN
      v_target_field := NULLIF(btrim(COALESCE(v_scope_columns->>'client', '')), '');
      IF v_target_field IS NOT NULL AND NOT (v_mapped_row ? v_target_field) THEN
        v_mapped_row := jsonb_set(v_mapped_row, ARRAY[v_target_field], to_jsonb(v_client_id), TRUE);
      END IF;
    END IF;
    IF v_scope_columns ? 'sender' AND v_sender_id IS NOT NULL THEN
      v_target_field := NULLIF(btrim(COALESCE(v_scope_columns->>'sender', '')), '');
      IF v_target_field IS NOT NULL AND NOT (v_mapped_row ? v_target_field) THEN
        v_mapped_row := jsonb_set(v_mapped_row, ARRAY[v_target_field], to_jsonb(v_sender_id), TRUE);
      END IF;
    END IF;

    v_target_record_id := NULL;
    v_match_count := 0;
    IF array_length(v_identity_columns, 1) IS NOT NULL THEN
      v_identity_signature := NULL;
      IF NOT EXISTS (
        SELECT 1
        FROM unnest(v_identity_columns) AS identity_key
        WHERE NOT (v_mapped_row ? identity_key)
           OR v_mapped_row->identity_key IS NULL
           OR v_mapped_row->identity_key = 'null'::jsonb
      ) THEN
        SELECT string_agg(COALESCE(v_mapped_row->>identity_key, ''), '||' ORDER BY identity_key)
          INTO v_identity_signature
          FROM unnest(v_identity_columns) AS identity_key;
      END IF;

      IF v_identity_signature IS NOT NULL THEN
        IF v_identity_signature = ANY(v_seen_identity_signatures) THEN
          v_diagnostics := v_diagnostics || jsonb_build_array(
            jsonb_build_object(
              'level', 'error',
              'blocking', TRUE,
              'code', 'duplicate_identity_in_file',
              'message', format('Row %s duplicates an earlier identity in the same file.', v_index),
              'why', 'The import file contains multiple rows with the same configured identity columns.',
              'recommended_fix', 'Remove the duplicate row or consolidate the source data before import.'
            )
          );
        ELSE
          v_seen_identity_signatures := array_append(v_seen_identity_signatures, v_identity_signature);
        END IF;
      END IF;

      IF v_diagnostics = '[]'::jsonb OR NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(v_diagnostics) AS diag
        WHERE COALESCE((diag->>'blocking')::boolean, FALSE) IS TRUE
      ) THEN
        v_match := public.tabular_import_match_target_v1(v_relation, v_id_column, v_mapped_row, v_identity_columns);
        BEGIN
          v_match_count := COALESCE(NULLIF(v_match->>'match_count', '')::int, 0);
        EXCEPTION
          WHEN OTHERS THEN
            v_match_count := 0;
        END;
        v_target_record_id := NULLIF(btrim(COALESCE(v_match->>'target_record_id', '')), '');

        IF v_write_mode = 'upsert' THEN
          IF v_match_count > 1 THEN
            v_diagnostics := v_diagnostics || jsonb_build_array(
              jsonb_build_object(
                'level', 'error',
                'blocking', TRUE,
                'code', 'identity_match_ambiguous',
                'message', format('Row %s matched more than one existing record.', v_index),
                'why', 'Configured upsert identity columns resolved to multiple target rows.',
                'recommended_fix', 'Tighten the identity columns or clean the target data before import.'
              )
            );
          END IF;
        ELSIF v_write_mode = 'create' AND v_match_count > 0 THEN
          v_diagnostics := v_diagnostics || jsonb_build_array(
            jsonb_build_object(
              'level', 'warning',
              'blocking', FALSE,
              'code', 'existing_identity_conflict',
              'message', format('Row %s matches an existing record and will be skipped in create mode.', v_index),
              'why', 'Create mode does not overwrite or update rows that already exist.',
              'recommended_fix', 'Switch to upsert for this resource or remove existing duplicates before import.'
            )
          );
        END IF;
      END IF;
    END IF;

    v_row_required_targets := COALESCE(v_required_targets, ARRAY[]::TEXT[]);
    IF v_match_count = 0 THEN
      SELECT ARRAY(
        SELECT target_key
        FROM (
          SELECT DISTINCT NULLIF(btrim(COALESCE(target_key, '')), '') AS target_key
          FROM unnest(COALESCE(v_row_required_targets, ARRAY[]::TEXT[]) || COALESCE(v_relation_required_targets, ARRAY[]::TEXT[])) AS target_key
        ) AS required_targets
        WHERE target_key IS NOT NULL
        ORDER BY target_key
      ) INTO v_row_required_targets;
    END IF;

    FOREACH v_required_target IN ARRAY COALESCE(v_row_required_targets, ARRAY[]::TEXT[])
    LOOP
      IF NOT (v_mapped_row ? v_required_target)
         OR v_mapped_row->v_required_target IS NULL
         OR v_mapped_row->v_required_target = 'null'::jsonb
         OR (jsonb_typeof(v_mapped_row->v_required_target) = 'string' AND NULLIF(btrim(v_mapped_row->>v_required_target), '') IS NULL) THEN
        v_diagnostics := v_diagnostics || jsonb_build_array(
          jsonb_build_object(
            'level', 'error',
            'blocking', TRUE,
            'code', 'required_field_missing',
            'fieldPath', v_required_target,
            'message', format('Required field %s is missing on row %s.', v_required_target, v_index),
            'why', 'The mapped row does not contain a value for a required target column.',
            'recommended_fix', 'Provide a source value for this field or fix the mapping before approval.'
          )
        );
      END IF;
    END LOOP;

    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(v_diagnostics) AS diag
      WHERE COALESCE((diag->>'blocking')::boolean, FALSE) IS TRUE
    ) THEN
      v_action := 'block';
      v_execution_status := 'blocked';
      v_blocked_count := v_blocked_count + 1;
    ELSIF v_write_mode = 'create' AND v_match_count > 0 THEN
      v_action := 'skip';
      v_execution_status := 'skipped';
      v_will_skip := v_will_skip + 1;
    ELSIF v_write_mode = 'upsert' AND v_match_count = 1 THEN
      v_action := 'update';
      v_execution_status := 'queued';
      v_will_update := v_will_update + 1;
    ELSE
      v_action := 'create';
      v_execution_status := 'queued';
      v_will_create := v_will_create + 1;
    END IF;

    SELECT COALESCE(jsonb_agg(diag->>'code'), '[]'::jsonb),
           COALESCE(jsonb_agg(diag->>'message'), '[]'::jsonb)
      INTO v_reason_codes, v_reason_messages
      FROM jsonb_array_elements(v_diagnostics) AS diag;

    INSERT INTO public.tabular_import_run_rows (
      run_id,
      organization_id,
      row_number,
      action,
      execution_status,
      original_row,
      mapped_row,
      diagnostics,
      coercions,
      target_record_id,
      reason_codes,
      reason_messages,
      metadata
    )
    VALUES (
      v_run_id,
      v_org_id,
      v_index,
      v_action,
      v_execution_status,
      v_row_item,
      v_mapped_row,
      v_diagnostics,
      v_coercions,
      v_target_record_id,
      COALESCE(v_reason_codes, '[]'::jsonb),
      COALESCE(v_reason_messages, '[]'::jsonb),
      jsonb_build_object('match_count', v_match_count)
    );

    IF v_index <= 25 THEN
      v_rows_preview := v_rows_preview || jsonb_build_array(
        jsonb_build_object(
          'row_number', v_index,
          'execution_status', v_execution_status,
          'action', v_action,
          'diagnostics', v_diagnostics,
          'coercions', v_coercions,
          'mapped_row', v_mapped_row,
          'target_record_id', v_target_record_id,
          'reason_codes', COALESCE(v_reason_codes, '[]'::jsonb),
          'reason_messages', COALESCE(v_reason_messages, '[]'::jsonb)
        )
      );
    END IF;

    IF jsonb_array_length(v_coercions) > 0 THEN
      v_automatic_corrections := v_automatic_corrections || v_coercions;
    END IF;

    IF jsonb_array_length(v_diagnostics) > 0 THEN
      v_warning_count := v_warning_count + COALESCE((
        SELECT count(*)
        FROM jsonb_array_elements(v_diagnostics) AS diag
        WHERE lower(COALESCE(diag->>'level', '')) = 'warning'
      ), 0);
      v_blocking_diagnostics := v_blocking_diagnostics || COALESCE((
        SELECT jsonb_agg(diag)
        FROM jsonb_array_elements(v_diagnostics) AS diag
        WHERE COALESCE((diag->>'blocking')::boolean, FALSE) IS TRUE
      ), '[]'::jsonb);
      v_warning_diagnostics := v_warning_diagnostics || COALESCE((
        SELECT jsonb_agg(diag)
        FROM jsonb_array_elements(v_diagnostics) AS diag
        WHERE lower(COALESCE(diag->>'level', '')) = 'warning'
      ), '[]'::jsonb);
    END IF;
  END LOOP;

  UPDATE public.tabular_import_runs
     SET total_rows = v_total_rows,
         will_create = v_will_create,
         will_update = v_will_update,
         will_skip = v_will_skip,
         blocked_count = v_blocked_count,
         warning_count = v_warning_count,
         summary = jsonb_strip_nulls(
           COALESCE(summary, '{}'::jsonb) || jsonb_build_object(
             'headers', v_headers,
             'resolved_rules', v_effective_rules,
             'profile_match', v_profile_match,
             'available_profiles', v_available_profiles,
             'unmatched_headers', to_jsonb(COALESCE(v_unmatched_headers, ARRAY[]::TEXT[])),
             'unresolved_targets', to_jsonb(COALESCE(v_unresolved_targets, ARRAY[]::TEXT[])),
             'write_mode', v_write_mode,
             'sheet_name', v_sheet_name,
             'source_file_name', v_source_file_name,
             'source_format', v_source_format
           )
         ),
         updated_at = now(),
         updated_by = v_user_id
   WHERE id = v_run_id;

  RETURN jsonb_build_object(
    'run_id', v_run_id,
    'resource', v_resource_key,
    'write_mode', v_write_mode,
    'source_format', v_source_format,
    'source_file_name', v_source_file_name,
    'header_fingerprint', v_header_fingerprint,
    'sheet_name', v_sheet_name,
    'unmatched_headers', to_jsonb(COALESCE(v_unmatched_headers, ARRAY[]::TEXT[])),
    'unresolved_targets', to_jsonb(COALESCE(v_unresolved_targets, ARRAY[]::TEXT[])),
    'total_rows', v_total_rows,
    'will_create', v_will_create,
    'will_update', v_will_update,
    'will_skip', v_will_skip,
    'blocked_count', v_blocked_count,
    'warning_count', v_warning_count,
    'automatic_corrections', COALESCE(v_automatic_corrections, '[]'::jsonb),
    'blocking_diagnostics', COALESCE(v_blocking_diagnostics, '[]'::jsonb),
    'warning_diagnostics', COALESCE(v_warning_diagnostics, '[]'::jsonb),
    'rows', COALESCE(v_rows_preview, '[]'::jsonb),
    'profile', v_profile_match,
    'available_profiles', COALESCE(v_available_profiles, '[]'::jsonb),
    'resolved_rules', COALESCE(v_effective_rules, '[]'::jsonb)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_start_tabular_import_run_v1(p_run_id uuid, p_save_profile jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_run public.tabular_import_runs%ROWTYPE;
  v_resource JSONB;
  v_capability TEXT;
  v_save_profile JSONB := COALESCE(p_save_profile, '{}'::jsonb);
  v_profile_mode TEXT := lower(COALESCE(NULLIF(btrim(COALESCE(v_save_profile->>'mode', '')), ''), 'none'));
  v_profile_name TEXT := NULLIF(btrim(COALESCE(v_save_profile->>'profile_name', '')), '');
  v_profile_id UUID := public.mapping_studio_try_uuid_v1(v_save_profile->>'profile_id');
  v_profile_slug TEXT;
  v_mapping_key TEXT;
  v_mapping_result JSONB;
  v_summary JSONB := '{}'::jsonb;
  v_resolved_rules JSONB := '[]'::jsonb;
  v_unresolved_targets JSONB := '[]'::jsonb;
  v_task RECORD;
  v_task_context JSONB := '{}'::jsonb;
BEGIN
  IF p_run_id IS NULL THEN
    RAISE EXCEPTION 'ui_start_tabular_import_run_v1 requires run id';
  END IF;

  SELECT *
    INTO v_run
    FROM public.tabular_import_runs
   WHERE id = p_run_id
   FOR UPDATE;

  IF v_run.id IS NULL THEN
    RAISE EXCEPTION 'ui_start_tabular_import_run_v1 run % not found', p_run_id;
  END IF;

  IF NOT public.is_platform_user()
     AND v_run.organization_id IS DISTINCT FROM public.current_user_org_id() THEN
    RAISE EXCEPTION 'ui_start_tabular_import_run_v1 cannot start another organization';
  END IF;

  v_resource := public.tabular_import_resolve_resource_v1(v_run.resource_key);
  PERFORM public.assert_shipment_import_create_permission_v1(v_run.resource_key);

  v_capability := COALESCE(
    NULLIF(btrim(COALESCE(v_resource#>>ARRAY['import','capability'], '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_write', '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_read', '')), ''),
    'system.write'
  );
  PERFORM public.assert_capability_v1(v_capability, 'tenant', v_run.organization_id);

  IF v_run.status IN ('queued', 'processing') THEN
    RETURN public.ui_get_tabular_import_run_v1(v_run.id);
  END IF;
  IF v_run.status IN ('completed', 'completed_with_errors', 'failed', 'canceled') THEN
    RAISE EXCEPTION 'ui_start_tabular_import_run_v1 run % is already terminal (%).', v_run.id, v_run.status;
  END IF;
  IF v_run.total_rows <= 0 THEN
    RAISE EXCEPTION 'ui_start_tabular_import_run_v1 run % has no staged rows', v_run.id;
  END IF;
  IF v_run.blocked_count > 0 THEN
    RAISE EXCEPTION 'ui_start_tabular_import_run_v1 run % still has blocked rows', v_run.id;
  END IF;

  v_summary := COALESCE(v_run.summary, '{}'::jsonb);
  v_resolved_rules := COALESCE(v_summary->'resolved_rules', '[]'::jsonb);
  v_unresolved_targets := COALESCE(v_summary->'unresolved_targets', '[]'::jsonb);

  IF jsonb_typeof(v_unresolved_targets) = 'array' AND jsonb_array_length(v_unresolved_targets) > 0 THEN
    RAISE EXCEPTION 'ui_start_tabular_import_run_v1 run % still has unresolved targets', v_run.id;
  END IF;

  IF v_profile_mode IN ('new', 'update') THEN
    v_profile_name := COALESCE(v_profile_name, v_run.profile_name, format('%s import', v_run.resource_key));
    v_profile_slug := public.tabular_import_slug_v1(v_profile_name);
    v_mapping_key := format(
      'tabular_import::%s::%s::%s',
      public.mapping_studio_normalize_key_v1(v_run.resource_key),
      v_profile_slug,
      v_run.organization_id
    );

    v_mapping_result := public.ui_upsert_mapping_artifact_v1(
      jsonb_strip_nulls(
        jsonb_build_object(
          'artifact', 'tabular_import',
          'organization_id', v_run.organization_id,
          'mapping_config_id', CASE WHEN v_profile_mode = 'update' THEN v_profile_id ELSE NULL END,
          'mapping_key', v_mapping_key,
          'target_resource_key', v_run.resource_key,
          'notes', format('Tabular import profile saved from run %s', v_run.id),
          'mapping_config', jsonb_build_object(
            'resource_key', v_run.resource_key,
            'profile_name', v_profile_name,
            'profile_slug', v_profile_slug,
            'header_fingerprint', v_run.header_fingerprint,
            'sheet_hint', v_run.sheet_name,
            'write_mode', v_run.write_mode,
            'field_rules', COALESCE(v_resolved_rules, '[]'::jsonb)
          )
        )
      )
    );

    UPDATE public.tabular_import_runs
       SET profile_name = v_profile_name,
           updated_at = now()
     WHERE id = v_run.id;
  END IF;

  v_task_context := jsonb_build_object(
    'organization_id', v_run.organization_id,
    'client_id', v_run.client_id,
    'sender_id', v_run.sender_id,
    'resource_key', v_run.resource_key,
    'run_id', v_run.id
  );

  IF auth.uid() IS NULL THEN
    IF NULLIF(btrim(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb->>'role'), '') IS DISTINCT FROM 'service_role' THEN
      RAISE EXCEPTION 'create_task_v1 requires an authenticated user or service_role context';
    END IF;
  ELSIF COALESCE(public.user_can_write(), FALSE) IS NOT TRUE THEN
    RAISE EXCEPTION 'ui_start_tabular_import_run_v1 requires tenant/platform write scope'
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO STRICT v_task
  FROM workflow_handlers.enqueue_system_task_v1(jsonb_build_object(
    'task_type_key', 'tabular_import.process',
    'context', v_task_context,
    'resource_type', 'tabular_import_run',
    'resource_id', v_run.id,
    'queue_key', 'imports',
    'priority', 60,
    'idempotency_key', format('tabular_import_process:%s', v_run.id),
    'actor_system', 'resource_import_studio',
    'metadata', jsonb_build_object(
      'operation_kind', 'tabular_import_execution',
      'profile_name', COALESCE(v_profile_name, v_run.profile_name),
      'resource_key', v_run.resource_key
    )
  ));

  UPDATE public.tabular_import_runs
     SET status = 'queued',
         task_id = v_task.task_id,
         updated_at = now(),
         updated_by = COALESCE(auth.uid(), updated_by)
   WHERE id = v_run.id;

  RETURN public.ui_get_tabular_import_run_v1(v_run.id);
END;
$function$;

REVOKE ALL ON FUNCTION public.ui_tabular_import_profiles_v1(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ui_tabular_import_profiles_v1(TEXT) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.ui_tabular_import_profiles_v1(TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ui_tabular_import_profiles_v1(TEXT, JSONB) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.tabular_import_prepare_base_v1(JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tabular_import_prepare_base_v1(JSONB) TO service_role;
REVOKE ALL ON FUNCTION public.ui_start_tabular_import_run_v1(UUID, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ui_start_tabular_import_run_v1(UUID, JSONB) TO authenticated, service_role;

COMMIT;
