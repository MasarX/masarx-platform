BEGIN;
SET LOCAL lock_timeout = '30s';

-- Platform jobs select a subset of the portability registry. Keep authorization
-- and the additional redaction layer here, and keyset traversal in the shared slice.
CREATE FUNCTION api.platform_export_read_page_v2(
  p_job_id uuid, p_organization_id uuid, p_dataset text,
  p_after text DEFAULT NULL, p_limit integer DEFAULT 200
) RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp SET timezone TO 'UTC' AS $function$
DECLARE
  v_policy text;
  v_removed text[];
  v_columns text[];
  v_key jsonb;
  v_rows jsonb;
  v_next text;
BEGIN
  PERFORM public.platform_export_assert_worker_v1();
  SELECT redaction_policy INTO v_policy FROM public.platform_export_jobs
    WHERE id = p_job_id AND status = 'processing';
  IF NOT FOUND THEN RAISE EXCEPTION 'export_job_not_processing' USING ERRCODE = '22023'; END IF;
  IF NOT EXISTS (SELECT FROM public.platform_export_job_tenants WHERE job_id = p_job_id AND organization_id = p_organization_id)
     OR NOT EXISTS (SELECT FROM public.platform_export_job_datasets WHERE job_id = p_job_id AND dataset = p_dataset) THEN
    RAISE EXCEPTION 'export_scope_not_selected' USING ERRCODE = '42501';
  END IF;
  SELECT removed_fields INTO v_removed FROM public.platform_export_redaction_policies
    WHERE policy_key = v_policy AND active;
  IF NOT FOUND THEN RAISE EXCEPTION 'redaction_policy_unknown' USING ERRCODE = '22023'; END IF;
  IF public.platform_export_scope_open_v1(p_job_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'export_scope_unavailable' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'export_page_limit' USING ERRCODE = '22023';
  END IF;

  SELECT key_columns INTO v_columns FROM public.tenant_export_registry_v1
    WHERE dataset_key = p_dataset AND enabled AND manifest_version = 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'export_dataset_unknown' USING ERRCODE = '22023'; END IF;
  IF v_columns && v_removed THEN RAISE EXCEPTION 'export_key_not_safe' USING ERRCODE = '22023'; END IF;

  -- Accept exactly the shared reader's canonical text. In particular, reject
  -- duplicate properties, relative dates, NULL components and foreign tenant keys.
  IF p_after IS NOT NULL THEN
    BEGIN
      IF octet_length(p_after) > 512 THEN
        RAISE EXCEPTION 'export_cursor_invalid' USING ERRCODE = '22023';
      ELSIF cardinality(v_columns) = 1 THEN
        IF p_after::uuid::text <> p_after THEN RAISE EXCEPTION 'export_cursor_invalid' USING ERRCODE = '22023'; END IF;
      ELSE
        SELECT jsonb_strip_nulls(to_jsonb(k)) INTO v_key FROM jsonb_to_record(p_after::jsonb)
          AS k(id uuid, client_id uuid, organization_id uuid, captured_at timestamptz);
        IF v_key::text IS DISTINCT FROM p_after OR NOT (v_key ?& v_columns) OR v_key - v_columns <> '{}'::jsonb
           OR (v_key ? 'organization_id' AND v_key->>'organization_id' <> p_organization_id::text)
           OR (v_key ? 'client_id' AND NOT EXISTS (SELECT FROM public.clients
                WHERE id = (v_key->>'client_id')::uuid AND organization_id = p_organization_id))
           OR (v_key ? 'captured_at' AND NOT isfinite((v_key->>'captured_at')::timestamptz)) THEN
          RAISE EXCEPTION 'export_cursor_invalid' USING ERRCODE = '22023';
        END IF;
      END IF;
    EXCEPTION WHEN data_exception THEN
      RAISE EXCEPTION 'export_cursor_invalid' USING ERRCODE = '22023';
    END;
  END IF;

  SELECT COALESCE(jsonb_agg(public.platform_export_redact_json_v1(s.row_data, v_removed)
           ORDER BY s.ordinality), '[]'::jsonb),
         (array_agg(s.row_cursor ORDER BY s.ordinality))[p_limit]
    INTO v_rows, v_next
    FROM public.tenant_export_slice_v1(p_organization_id, p_dataset, p_after, p_limit, false)
      WITH ORDINALITY AS s;
  IF jsonb_array_length(v_rows) > p_limit OR
     (jsonb_array_length(v_rows) = p_limit AND (v_next IS NULL OR v_next = p_after)) THEN
    RAISE EXCEPTION 'export_cursor_invalid' USING ERRCODE = '22023';
  END IF;
  -- Send the artifact fragment as text. Edge can exclude the private cursor
  -- without reserializing arbitrary-precision numbers through JavaScript.
  RETURN jsonb_build_object('next', v_next, 'page', jsonb_build_object(
    'dataset', p_dataset, 'tenant_id', p_organization_id, 'rows', v_rows)::text);
END;
$function$;

REVOKE ALL ON FUNCTION api.platform_export_read_page_v2(uuid, uuid, text, text, integer)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor, edge_api_caller_role;
GRANT EXECUTE ON FUNCTION api.platform_export_read_page_v2(uuid, uuid, text, text, integer) TO service_role;

COMMIT;
