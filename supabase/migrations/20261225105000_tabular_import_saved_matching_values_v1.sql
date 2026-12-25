-- A saved matching applies its same-value fields and related records.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.tabular_import_prepare_v1(p_payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
 SET statement_timeout TO '30s'
AS $function$
DECLARE
  v_payload JSONB := COALESCE(p_payload, '{}'::jsonb);
  v_original_headers JSONB := COALESCE(v_payload->'headers', '[]'::jsonb);
  v_candidate_rules JSONB := COALESCE(v_payload->'rules', '[]'::jsonb);
  v_selected_rules JSONB := '[]'::jsonb;
  v_profile_match JSONB := NULL;
  v_rule_source TEXT := lower(COALESCE(NULLIF(btrim(COALESCE(v_payload->>'rule_source', '')), ''), 'auto'));
  v_effective_rule_source TEXT := CASE WHEN v_rule_source = 'manual' THEN 'manual' ELSE 'auto' END;
  v_resource_key TEXT := NULLIF(btrim(COALESCE(v_payload->>'resource_key', '')), '');
  v_header_fingerprint TEXT := NULLIF(btrim(COALESCE(v_payload->>'header_fingerprint', '')), '');
  v_scope_resolution JSONB := public.ui_resolve_import_scope_context_v1(v_payload);
  v_row_override_count INT := 0;
  v_registry JSONB;
  v_resource JSONB;
  v_node_contracts JSONB := '[]'::jsonb;
  v_materialized_payload JSONB;
  v_primary_rules JSONB := '[]'::jsonb;
  v_node_rules JSONB := '[]'::jsonb;
  v_rule JSONB;
  v_parse JSONB;
  v_base_result JSONB;
  v_run_id UUID;
  v_run_summary JSONB := '{}'::jsonb;
  v_run_preview JSONB := '{}'::jsonb;
BEGIN
  -- tabular_import_prepare_v1.timeout_window_v1: keep browser-backed import preparation bounded but above the shared edge timeout.
  PERFORM set_config('statement_timeout', '30000', true);

  IF jsonb_typeof(v_candidate_rules) = 'array' AND jsonb_array_length(v_candidate_rules) > 0 THEN
    v_selected_rules := v_candidate_rules;
  END IF;

  IF v_rule_source <> 'manual' AND v_resource_key IS NOT NULL THEN
    IF v_header_fingerprint IS NULL THEN
      SELECT string_agg(normalized_header, '|' ORDER BY normalized_header)
        INTO v_header_fingerprint
        FROM (
          SELECT regexp_replace(lower(btrim(value)), '[^a-z0-9]+', '_', 'g') AS normalized_header
          FROM jsonb_array_elements_text(COALESCE(v_original_headers, '[]'::jsonb)) AS value
          WHERE NULLIF(btrim(value), '') IS NOT NULL
        ) normalized;
    END IF;

    -- tabular_import_prepare_v1.profile_match_fast_path_v1: avoid listing every profile before the run row exists.
    SELECT public.ui_match_tabular_import_profile_v1(
      v_resource_key,
      COALESCE(v_scope_resolution->'scope_context', '{}'::jsonb),
      v_header_fingerprint
    )
      INTO v_profile_match;

    IF v_profile_match IS NOT NULL
       AND jsonb_typeof(v_profile_match#>'{mapping_config,field_rules}') = 'array'
       AND jsonb_array_length(v_profile_match#>'{mapping_config,field_rules}') > 0 THEN
      v_selected_rules := COALESCE(v_profile_match#>'{mapping_config,field_rules}', '[]'::jsonb);
      v_effective_rule_source := 'profile';
    END IF;
  END IF;

  IF jsonb_typeof(v_selected_rules) IS DISTINCT FROM 'array' THEN
    v_selected_rules := '[]'::jsonb;
  END IF;

  IF jsonb_typeof(v_payload->'row_overrides') = 'object' THEN
    SELECT count(*)
      INTO v_row_override_count
      FROM jsonb_each(v_payload->'row_overrides') AS row_entry(row_key, row_value)
      CROSS JOIN LATERAL jsonb_each(
        CASE
          WHEN jsonb_typeof(row_entry.row_value) = 'object' THEN row_entry.row_value
          ELSE '{}'::jsonb
        END
      ) AS field_entry(key, value);
  END IF;

  v_payload := jsonb_set(v_payload, '{rules}', v_selected_rules, TRUE);
  v_payload := jsonb_set(
    v_payload,
    '{scope_context}',
    COALESCE(v_scope_resolution->'scope_context', '{}'::jsonb),
    TRUE
  );
  IF v_header_fingerprint IS NOT NULL THEN
    v_payload := jsonb_set(v_payload, '{header_fingerprint}', to_jsonb(v_header_fingerprint), TRUE);
  END IF;

  v_registry := public.ui_read_registry_v1();
  -- tabular_import_prepare_v1.reuse_registry_v1: avoid a second full registry enrichment during prepare.
  SELECT value
    INTO v_resource
    FROM jsonb_array_elements(COALESCE(v_registry->'resources', '[]'::jsonb)) AS value
   WHERE value->>'key' = COALESCE(v_resource_key, '')
   LIMIT 1;
  v_node_contracts := public.tabular_import_resolve_inline_node_contracts_v1(v_resource, v_registry);
  IF public.shipment_import_create_only_v1(v_resource_key) THEN
    SELECT COALESCE(jsonb_agg(contract.value || jsonb_build_object(
             'create_mode', 'create_only', 'match_fields', '[]'::jsonb, 'required_targets', '[]'::jsonb
           )), '[]'::jsonb)
      INTO v_node_contracts
      FROM jsonb_array_elements(v_node_contracts) AS contract
     WHERE contract.value->>'node_key' IN ('recipient', 'destination_address');
  END IF;

  v_materialized_payload := public.tabular_import_materialize_row_overrides_v1(
    public.tabular_import_materialize_fixed_rules_v1(v_payload)
  );

  IF jsonb_typeof(v_materialized_payload->'rules') = 'array' THEN
    FOR v_rule IN
      SELECT value
      FROM jsonb_array_elements(v_materialized_payload->'rules') AS value
    LOOP
      v_parse := public.tabular_import_parse_target_field_v1(v_rule->>'target_field');
      IF COALESCE((v_parse->>'is_related')::boolean, FALSE) IS TRUE THEN
        v_node_rules := v_node_rules || jsonb_build_array(v_rule);
      ELSE
        v_primary_rules := v_primary_rules || jsonb_build_array(v_rule);
      END IF;
    END LOOP;
  END IF;

  v_materialized_payload := jsonb_set(v_materialized_payload, '{rules}', COALESCE(v_primary_rules, '[]'::jsonb), TRUE);
  IF v_effective_rule_source = 'profile' THEN
    -- These rules already are the saved matching, with its same-value columns filled in and its
    -- related records set apart. The base step must use them, not load the saved matching again.
    v_materialized_payload := jsonb_set(v_materialized_payload, '{rule_source}', '"manual"'::jsonb, TRUE);
  END IF;
  v_base_result := public.tabular_import_prepare_base_v1(v_materialized_payload);
  v_run_id := public.mapping_studio_try_uuid_v1(v_base_result->>'run_id');

  IF v_run_id IS NOT NULL THEN
    UPDATE public.tabular_import_runs
       SET summary = jsonb_strip_nulls(
             COALESCE(summary, '{}'::jsonb) || jsonb_build_object(
               'headers', COALESCE(v_original_headers, '[]'::jsonb),
               'resolved_rules', COALESCE(v_selected_rules, '[]'::jsonb),
               'rule_source', v_effective_rule_source,
               'row_override_count', v_row_override_count,
               'scope_context', COALESCE(v_scope_resolution->'scope_context', '{}'::jsonb),
               'available_related_nodes', COALESCE(v_node_contracts, '[]'::jsonb),
               'related_node_rules', COALESCE(v_node_rules, '[]'::jsonb),
               'profile_match', v_profile_match
             )
           ),
           updated_at = now()
     WHERE id = v_run_id;

    PERFORM public.tabular_import_stage_related_nodes_v1(
      v_run_id,
      COALESCE(v_node_contracts, '[]'::jsonb),
      COALESCE(v_node_rules, '[]'::jsonb)
    );
    IF public.shipment_import_create_only_v1(v_resource_key) THEN
      PERFORM public.shipment_import_check_own_rows_v1(v_run_id);
    END IF;

    -- tabular_import_prepare_v1.fast_prepare_readback_v1: keep prepare bounded by returning the run row summary here.
    -- Console performs the canonical backend readback immediately after prepare, so the heavier drawer projection does not belong in this RPC.
    SELECT jsonb_build_object(
      'id', r.id,
      'resource_key', r.resource_key,
      'write_mode', r.write_mode,
      'source_format', r.source_format,
      'source_file_name', r.source_file_name,
      'header_fingerprint', r.header_fingerprint,
      'sheet_name', r.sheet_name,
      'status', r.status,
      'total_rows', r.total_rows,
      'will_create', r.will_create,
      'will_update', r.will_update,
      'will_skip', r.will_skip,
      'blocked_count', r.blocked_count,
      'warning_count', r.warning_count,
      'summary', COALESCE(r.summary, '{}'::jsonb),
      'rows', COALESCE(r.summary->'rows_preview', '[]'::jsonb)
    )
      INTO v_run_preview
      FROM public.tabular_import_runs r
     WHERE r.id = v_run_id;

    v_run_summary := COALESCE(v_run_preview->'summary', '{}'::jsonb);

    RETURN COALESCE(v_base_result, '{}'::jsonb) || jsonb_strip_nulls(
      jsonb_build_object(
        'run_id', v_run_preview->>'id',
        'id', v_run_preview->>'id',
        'resource', v_run_preview->>'resource_key',
        'resource_key', v_run_preview->>'resource_key',
        'write_mode', v_run_preview->>'write_mode',
        'source_format', v_run_preview->>'source_format',
        'source_file_name', v_run_preview->>'source_file_name',
        'header_fingerprint', v_run_preview->>'header_fingerprint',
        'sheet_name', v_run_preview->>'sheet_name',
        'unmatched_headers', COALESCE(v_run_summary->'unmatched_headers', '[]'::jsonb),
        'unresolved_targets', COALESCE(v_run_summary->'unresolved_targets', '[]'::jsonb),
        'total_rows', COALESCE((v_run_preview->>'total_rows')::int, 0),
        'will_create', COALESCE((v_run_preview->>'will_create')::int, 0),
        'will_update', COALESCE((v_run_preview->>'will_update')::int, 0),
        'will_skip', COALESCE((v_run_preview->>'will_skip')::int, 0),
        'blocked_count', COALESCE((v_run_preview->>'blocked_count')::int, 0),
        'warning_count', COALESCE((v_run_preview->>'warning_count')::int, 0),
        'automatic_corrections', COALESCE(v_run_summary->'automatic_corrections', '[]'::jsonb),
        'blocking_diagnostics', COALESCE(v_run_summary->'blocking_diagnostics', '[]'::jsonb),
        'warning_diagnostics', COALESCE(v_run_summary->'warning_diagnostics', '[]'::jsonb),
        'rows', COALESCE(v_run_preview->'rows', '[]'::jsonb),
        'profile', COALESCE(v_run_summary->'profile_match', v_base_result->'profile'),
        'available_profiles', COALESCE(v_run_summary->'available_profiles', v_base_result->'available_profiles', '[]'::jsonb),
        'resolved_rules', COALESCE(v_selected_rules, '[]'::jsonb),
        'related_nodes', COALESCE(v_run_summary->'related_node_summary', '[]'::jsonb),
        'available_related_nodes', COALESCE(v_node_contracts, '[]'::jsonb)
      )
    );
  END IF;

  RETURN v_base_result;
END;
$function$;

COMMIT;
