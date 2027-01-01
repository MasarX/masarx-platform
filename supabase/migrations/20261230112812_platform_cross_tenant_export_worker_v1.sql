BEGIN;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.platform_export_assert_worker_v1()
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'export_worker_required' USING ERRCODE = '42501';
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.platform_export_redact_json_v1(p_value jsonb, p_removed_fields text[])
RETURNS jsonb LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path TO pg_catalog, pg_temp AS $function$
  SELECT CASE jsonb_typeof(p_value)
    WHEN 'object' THEN COALESCE((
      SELECT jsonb_object_agg(key, public.platform_export_redact_json_v1(value, p_removed_fields) ORDER BY key)
      FROM jsonb_each(p_value)
      WHERE lower(key) <> ALL (p_removed_fields)
        AND lower(key) !~ '(phone|mobile|email|password|credential|token|secret|api_key|signature|identity|national_id)'
        AND NOT ('name' = ANY (p_removed_fields) AND lower(key) LIKE '%name%')
    ), '{}'::jsonb)
    WHEN 'array' THEN COALESCE((
      SELECT jsonb_agg(public.platform_export_redact_json_v1(value, p_removed_fields) ORDER BY ordinal)
      FROM jsonb_array_elements(p_value) WITH ORDINALITY AS elements(value, ordinal)
    ), '[]'::jsonb)
    ELSE p_value
  END;
$function$;

CREATE OR REPLACE FUNCTION public.platform_export_claim_v1(p_job_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_job public.platform_export_jobs;
BEGIN
  PERFORM public.platform_export_assert_worker_v1();
  UPDATE public.platform_export_jobs SET status = 'processing', started_at = COALESCE(started_at, statement_timestamp()), updated_at = statement_timestamp()
    WHERE id = p_job_id AND status = 'queued' RETURNING * INTO v_job;
  IF v_job.id IS NULL THEN
    SELECT * INTO v_job FROM public.platform_export_jobs WHERE id = p_job_id;
    IF v_job.id IS NULL THEN RAISE EXCEPTION 'export_job_not_found' USING ERRCODE = 'P0002'; END IF;
    IF v_job.status <> 'processing' THEN RAISE EXCEPTION 'export_job_not_claimable' USING ERRCODE = '22023'; END IF;
  ELSE
    INSERT INTO public.platform_export_job_events (job_id, event_type, metadata)
    VALUES (v_job.id, 'started', jsonb_build_object('worker', current_user));
  END IF;
  IF NOT public.platform_export_scope_open_v1(p_job_id) THEN
    RAISE EXCEPTION 'export_scope_unavailable' USING ERRCODE = '42501';
  END IF;
  RETURN public.platform_export_job_json_v1(v_job.id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.platform_export_read_page_v1(p_job_id uuid, p_organization_id uuid, p_dataset text, p_after uuid DEFAULT NULL, p_limit integer DEFAULT 500)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_job public.platform_export_jobs;
  v_policy public.platform_export_redaction_policies;
  v_rows jsonb;
  v_count integer;
  v_last uuid;
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 500), 1), 1000);
BEGIN
  PERFORM public.platform_export_assert_worker_v1();
  SELECT * INTO v_job FROM public.platform_export_jobs WHERE id = p_job_id AND status = 'processing';
  IF v_job.id IS NULL THEN RAISE EXCEPTION 'export_job_not_processing' USING ERRCODE = '22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_export_job_tenants WHERE job_id = p_job_id AND organization_id = p_organization_id)
     OR NOT EXISTS (SELECT 1 FROM public.platform_export_job_datasets WHERE job_id = p_job_id AND dataset = p_dataset) THEN
    RAISE EXCEPTION 'export_scope_not_selected' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_policy FROM public.platform_export_redaction_policies WHERE policy_key = v_job.redaction_policy AND active;
  IF NOT FOUND THEN RAISE EXCEPTION 'redaction_policy_unknown' USING ERRCODE = '22023'; END IF;
  IF NOT public.platform_export_scope_open_v1(p_job_id) THEN
    RAISE EXCEPTION 'export_scope_unavailable' USING ERRCODE = '42501';
  END IF;
  SELECT COALESCE(jsonb_agg(public.platform_export_redact_json_v1(r.row_data, v_policy.removed_fields) ORDER BY r.id), '[]'::jsonb), count(*), (array_agg(r.id ORDER BY r.id DESC))[1]
    INTO v_rows, v_count, v_last
    FROM public.tenant_export_rows_v1(p_organization_id, p_dataset, p_after, v_limit) r;
  RETURN jsonb_build_object('rows', v_rows, 'next', CASE WHEN v_count = v_limit THEN v_last END, 'tenant_id', p_organization_id, 'dataset', p_dataset);
END;
$function$;

CREATE OR REPLACE FUNCTION public.platform_export_complete_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_job public.platform_export_jobs;
  v_bucket text := p_args ->> 'artifact_bucket';
  v_key text := p_args ->> 'artifact_key';
  v_expires timestamptz := NULLIF(p_args ->> 'artifact_expires_at', '')::timestamptz;
  v_rows bigint := GREATEST(COALESCE((p_args ->> 'row_count')::bigint, 0), 0);
BEGIN
  PERFORM public.platform_export_assert_worker_v1();
  SELECT * INTO v_job FROM public.platform_export_jobs WHERE id = NULLIF(p_args ->> 'job_id', '')::uuid FOR UPDATE;
  IF v_job.id IS NULL THEN RAISE EXCEPTION 'export_job_not_found' USING ERRCODE = 'P0002'; END IF;
  IF v_job.status <> 'processing' THEN RAISE EXCEPTION 'export_job_not_processing' USING ERRCODE = '22023'; END IF;
  IF NOT public.platform_export_scope_open_v1(v_job.id) THEN
    RAISE EXCEPTION 'export_scope_unavailable' USING ERRCODE = '42501';
  END IF;
  IF v_expires IS NULL OR v_expires <= clock_timestamp() OR v_expires > clock_timestamp() + interval '24 hours' THEN
    RAISE EXCEPTION 'signed_artifact_invalid' USING ERRCODE = '22023';
  END IF;
  IF v_bucket IS DISTINCT FROM 'platform-exports' OR v_key IS NULL
     OR v_key COLLATE "C" !~ ('^platform-exports/' || v_job.id::text || '/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$')
     OR v_key ~ '/[.]{1,2}(/|$)' THEN
    RAISE EXCEPTION 'signed_artifact_scope_invalid' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.buckets b JOIN storage.objects o ON o.bucket_id = b.id
                 WHERE b.id = v_bucket AND b.public IS FALSE AND o.name = v_key) THEN
    RAISE EXCEPTION 'export_artifact_unavailable' USING ERRCODE = '22023';
  END IF;
  UPDATE public.platform_export_jobs SET status = 'ready', artifact_bucket = v_bucket, artifact_key = v_key,
    artifact_expires_at = v_expires, row_count = v_rows, completed_at = statement_timestamp(), updated_at = statement_timestamp()
    WHERE id = v_job.id;
  INSERT INTO public.platform_export_job_events (job_id, event_type, metadata)
    VALUES (v_job.id, 'completed', jsonb_build_object('row_count', v_rows, 'artifact_bucket', v_bucket, 'artifact_key', v_key, 'artifact_expires_at', v_expires));
  RETURN public.platform_export_job_json_v1(v_job.id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.platform_export_fail_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_job public.platform_export_jobs; v_error text := COALESCE(NULLIF(btrim(p_args ->> 'error_code'), ''), 'worker_failed');
BEGIN
  PERFORM public.platform_export_assert_worker_v1();
  UPDATE public.platform_export_jobs SET status = 'failed', error_code = v_error, updated_at = statement_timestamp()
    WHERE id = NULLIF(p_args ->> 'job_id', '')::uuid AND status = 'processing' RETURNING * INTO v_job;
  IF v_job.id IS NULL THEN RAISE EXCEPTION 'export_job_not_processing' USING ERRCODE = '22023'; END IF;
  INSERT INTO public.platform_export_job_events (job_id, event_type, metadata) VALUES (v_job.id, 'failed', jsonb_build_object('error_code', v_error));
  RETURN public.platform_export_job_json_v1(v_job.id);
END;
$function$;

CREATE FUNCTION api.platform_export_claim_v1(p_job_id uuid)
RETURNS jsonb LANGUAGE sql SET search_path TO public, pg_temp AS $$
  SELECT public.platform_export_claim_v1(p_job_id);
$$;

CREATE FUNCTION api.platform_export_read_page_v1(p_job_id uuid, p_organization_id uuid, p_dataset text, p_after uuid DEFAULT NULL, p_limit integer DEFAULT 500)
RETURNS jsonb LANGUAGE sql SET search_path TO public, pg_temp AS $$
  SELECT public.platform_export_read_page_v1(p_job_id, p_organization_id, p_dataset, p_after, p_limit);
$$;

CREATE FUNCTION api.platform_export_complete_v1(p_args jsonb)
RETURNS jsonb LANGUAGE sql SET search_path TO public, pg_temp AS $$
  SELECT public.platform_export_complete_v1(p_args);
$$;

CREATE FUNCTION api.platform_export_fail_v1(p_args jsonb)
RETURNS jsonb LANGUAGE sql SET search_path TO public, pg_temp AS $$
  SELECT public.platform_export_fail_v1(p_args);
$$;
REVOKE ALL ON FUNCTION
  public.platform_export_assert_worker_v1(),
  public.platform_export_redact_json_v1(jsonb, text[]),
  public.platform_export_claim_v1(uuid),
  public.platform_export_read_page_v1(uuid, uuid, text, uuid, integer),
  public.platform_export_complete_v1(jsonb),
  public.platform_export_fail_v1(jsonb),
  api.platform_export_claim_v1(uuid),
  api.platform_export_read_page_v1(uuid, uuid, text, uuid, integer),
  api.platform_export_complete_v1(jsonb),
  api.platform_export_fail_v1(jsonb)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION
  public.platform_export_claim_v1(uuid),
  public.platform_export_read_page_v1(uuid, uuid, text, uuid, integer),
  public.platform_export_complete_v1(jsonb),
  public.platform_export_fail_v1(jsonb),
  api.platform_export_claim_v1(uuid),
  api.platform_export_read_page_v1(uuid, uuid, text, uuid, integer),
  api.platform_export_complete_v1(jsonb),
  api.platform_export_fail_v1(jsonb)
  TO service_role;

DO $menu$
DECLARE v_row record;
  v_item constant jsonb := '{
    "id":"platform-exports", "key":"platform-exports", "icon":"download",
    "label":"Cross-tenant exports", "label_ar":"تصدير متعدد المستأجرين",
    "href":"/platform/exports", "route":"/platform/exports",
    "capability":"organizations.read", "required_scope_type":"platform"
  }';
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.schema_version,
      jsonb_set(sv.value, '{apps,console,sections}', (
        SELECT jsonb_agg(CASE WHEN section ->> 'id' = 'platform' AND jsonb_typeof(section -> 'items') = 'array'
          AND NOT (section -> 'items' @> '[{"id":"platform-exports"}]'::jsonb)
          THEN jsonb_set(section, '{items}', (section -> 'items') || jsonb_build_array(v_item))
          ELSE section END ORDER BY position)
        FROM jsonb_array_elements(sv.value #> '{apps,console,sections}') WITH ORDINALITY AS sections(section, position))) AS value
    FROM public.settings s JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'ui_navigation'
      AND sv.value #> '{apps,console,sections}' @> '[{"id":"platform","items":[]}]'::jsonb
      AND NOT (sv.value #> '{apps,console,sections}' @> '[{"id":"platform","items":[{"id":"platform-exports"}]}]'::jsonb)
  LOOP
    PERFORM public.upsert_settings_value_v1('ui_navigation', v_row.scope_type, v_row.scope_id, v_row.value,
      'migration:20261230112812_platform_cross_tenant_export_worker_v1.sql', v_row.schema_version,
      'Add audited cross-tenant export workflow to the Console menu');
  END LOOP;
END;
$menu$;
COMMIT;
