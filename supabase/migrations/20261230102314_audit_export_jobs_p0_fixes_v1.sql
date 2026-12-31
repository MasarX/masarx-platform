-- AUD-09: authorize requests and downloads through the audit reader, isolate worker failures.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE FUNCTION public.audit_export_response_v1(p_job public.audit_export_jobs)
RETURNS JSONB LANGUAGE sql STABLE SET search_path TO public, pg_temp
AS $function$
  SELECT jsonb_build_object('id', (p_job).id, 'organization_id', (p_job).organization_id, 'format', (p_job).format,
    'status', (p_job).status, 'row_count', (p_job).row_count, 'filters_snapshot', (p_job).filters_snapshot,
    'checksum_sha256', (p_job).checksum_sha256, 'manifest', (p_job).manifest, 'content', (p_job).content,
    'error_code', (p_job).error_code, 'expires_at', (p_job).expires_at, 'created_at', (p_job).created_at,
    'completed_at', (p_job).completed_at);
$function$;
REVOKE ALL ON FUNCTION public.audit_export_response_v1(public.audit_export_jobs) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.ui_create_audit_export_v1(
  p_filters JSONB DEFAULT '{}'::jsonb, p_format TEXT DEFAULT 'jsonl', p_organization_id UUID DEFAULT NULL,
  p_expires_in_hours INTEGER DEFAULT 24
)
RETURNS JSONB LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.audit_reader_org_v1(p_organization_id);
  v_filters JSONB := public.audit_export_validate_filters_v1(p_filters);
  v_job public.audit_export_jobs;
  v_format TEXT := lower(COALESCE(NULLIF(btrim(p_format), ''), 'jsonl'));
  v_ttl INTEGER := LEAST(GREATEST(COALESCE(p_expires_in_hours, 24), 1), 72);
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'Organization is required for an audit export' USING ERRCODE = '22023';
  END IF;
  IF v_format NOT IN ('csv', 'jsonl') THEN
    RAISE EXCEPTION 'Unsupported audit export format' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.audit_export_jobs (organization_id, requested_by, format, filters_snapshot, expires_at)
  VALUES (v_org, auth.uid(), v_format, v_filters, now() + make_interval(hours => v_ttl))
  RETURNING * INTO v_job;
  PERFORM public.audit_append_v1(v_org, 'audit.export_requested', 'success', 'audit_export', v_job.id::text, NULL, NULL,
    jsonb_build_object('format', v_format, 'filters', v_filters, 'expires_at', v_job.expires_at), NULL, NULL);
  RETURN public.audit_export_response_v1(v_job);
END;
$function$;
COMMENT ON FUNCTION public.ui_create_audit_export_v1(JSONB, TEXT, UUID, INTEGER) IS
  'Queues a bounded CSV or JSONL audit export after validating its immutable filter snapshot.';

CREATE FUNCTION public.process_audit_export_jobs_v1(p_limit INTEGER DEFAULT 4)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_job public.audit_export_jobs;
  v_page JSONB;
  v_cursor JSONB;
  v_piece TEXT;
  v_content TEXT;
  v_rows INTEGER;
  v_chunk CONSTANT INTEGER := 1000;
  v_max_rows CONSTANT INTEGER := 250000;
  v_manifest JSONB;
  v_checksum TEXT;
  v_signature TEXT;
  v_chain_hash TEXT;
  v_columns CONSTANT TEXT[] := ARRAY[
    'created_at','category','action','outcome','actor_type','actor_user_id','actor_name','source_app',
    'resource_type','resource_id','resource_label','reason','changes','metadata','correlation_id',
    'organization_id','id','seq','hash'
  ];
  v_done INTEGER := 0;
  v_error_code TEXT;
BEGIN
  IF NOT public.request_role_is_service_v1() AND current_user <> 'postgres' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  UPDATE public.audit_export_jobs SET status = 'expired', content = NULL, manifest = NULL, error_code = 'expired'
    WHERE expires_at <= now() AND status IN ('queued', 'running', 'ready');

  FOR v_job IN
    SELECT * FROM public.audit_export_jobs WHERE status = 'queued' AND expires_at > now()
    ORDER BY created_at, id LIMIT LEAST(GREATEST(COALESCE(p_limit, 4), 1), 20) FOR UPDATE SKIP LOCKED
  LOOP
    BEGIN
      -- Validate again so a legacy or manually inserted poison row cannot abort the batch.
      v_job.filters_snapshot := public.audit_export_validate_filters_v1(v_job.filters_snapshot);
      v_cursor := NULL;
      v_rows := 0;
      UPDATE public.audit_export_jobs SET status = 'running', started_at = now() WHERE id = v_job.id;
      v_content := CASE WHEN v_job.format = 'csv' THEN chr(65279) || array_to_string(v_columns, ',') || chr(13) || chr(10) ELSE '' END;
      LOOP
        SELECT COALESCE(jsonb_agg(p.event ORDER BY p.created_at DESC, p.id DESC), '[]'::jsonb) INTO v_page
        FROM public.audit_events_page_v1(v_job.organization_id, FALSE, v_job.filters_snapshot, v_chunk + 1,
          (v_cursor->>'created_at')::timestamptz, (v_cursor->>'id')::uuid) p;
        EXIT WHEN jsonb_array_length(v_page) = 0;
        IF jsonb_array_length(v_page) > v_chunk THEN
          v_cursor := jsonb_build_object('created_at', v_page->(v_chunk - 1)->>'created_at', 'id', v_page->(v_chunk - 1)->>'id');
          v_page := v_page - v_chunk;
        ELSE
          v_cursor := NULL;
        END IF;
        v_rows := v_rows + jsonb_array_length(v_page);
        IF v_rows > v_max_rows THEN
          RAISE EXCEPTION 'Audit export row limit exceeded' USING ERRCODE = '54000';
        END IF;
        IF v_job.format = 'jsonl' THEN
          v_piece := (SELECT string_agg(value::text, E'\n') FROM jsonb_array_elements(v_page));
        ELSE
          SELECT string_agg(array_to_string(ARRAY(
            SELECT public.audit_export_csv_cell_v1(value->>field) FROM unnest(v_columns) field
          ), ','), E'\r\n' ORDER BY ordinality) INTO v_piece
          FROM jsonb_array_elements(v_page) WITH ORDINALITY;
        END IF;
        v_content := v_content || COALESCE(v_piece, '') || CASE WHEN v_cursor IS NOT NULL THEN CASE WHEN v_job.format = 'jsonl' THEN E'\n' ELSE E'\r\n' END ELSE '' END;
        EXIT WHEN v_cursor IS NULL;
      END LOOP;
      v_checksum := encode(extensions.digest(convert_to(v_content, 'UTF8'), 'sha256'), 'hex');
      v_manifest := jsonb_build_object('version', 1, 'job_id', v_job.id, 'organization_id', v_job.organization_id,
        'format', v_job.format, 'row_count', v_rows, 'filters_snapshot', v_job.filters_snapshot,
        'checksum_sha256', v_checksum, 'expires_at', v_job.expires_at, 'algorithm', 'SHA-256');
      SELECT last_hash INTO v_chain_hash FROM public.audit_trail_heads WHERE organization_id = v_job.organization_id;
      v_chain_hash := COALESCE(v_chain_hash, '');
      v_manifest := v_manifest || jsonb_build_object('chain_hash', v_chain_hash);
      v_signature := public.audit_export_signature_v1(v_manifest::text, v_chain_hash);
      v_manifest := v_manifest || jsonb_build_object('signature', v_signature,
        'signature_algorithm', CASE WHEN NULLIF(current_setting('app.audit_export_signing_key', true), '') IS NULL THEN 'SHA-256-chain' ELSE 'HMAC-SHA256' END);
      UPDATE public.audit_export_jobs SET status = 'ready', row_count = v_rows, content = v_content, checksum_sha256 = v_checksum,
        manifest = v_manifest, completed_at = now(), error_code = NULL WHERE id = v_job.id;
      PERFORM public.audit_append_v1(v_job.organization_id, 'audit.export_completed', 'success', 'audit_export', v_job.id::text, NULL, NULL,
        jsonb_build_object('format', v_job.format, 'rows', v_rows, 'checksum_sha256', v_checksum), NULL, NULL);
      v_done := v_done + 1;
    EXCEPTION WHEN OTHERS THEN
      -- Never expose SQL details or poison the remaining queue. Stable codes are safe for clients and logs.
      v_error_code := CASE
        WHEN SQLSTATE LIKE '22%' THEN 'invalid_filter'
        WHEN SQLSTATE = '54000' THEN 'export_row_limit'
        ELSE 'export_failed'
      END;
      UPDATE public.audit_export_jobs SET status = 'failed', content = NULL, manifest = NULL,
        checksum_sha256 = NULL, error_code = v_error_code, completed_at = now() WHERE id = v_job.id;
    END;
  END LOOP;
  RETURN v_done;
END;
$function$;
COMMENT ON FUNCTION public.process_audit_export_jobs_v1(INTEGER) IS
  'Claims and renders queued audit exports in 1,000-row chunks, isolating failures per job.';
REVOKE ALL ON FUNCTION public.process_audit_export_jobs_v1(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_audit_export_jobs_v1(INTEGER) TO service_role;

SELECT cron.schedule('audit_export_jobs_tick', '* * * * *', 'SELECT public.process_audit_export_jobs_v1(4)');

CREATE FUNCTION public.ui_get_audit_export_v1(p_id UUID, p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.audit_reader_org_v1(p_organization_id);
  v_job public.audit_export_jobs;
BEGIN
  SELECT * INTO v_job FROM public.audit_export_jobs WHERE id = p_id AND organization_id = v_org AND requested_by = auth.uid() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Audit export not found' USING ERRCODE = '22023'; END IF;
  IF v_job.expires_at <= now() AND v_job.status <> 'expired' THEN
    UPDATE public.audit_export_jobs SET status = 'expired', content = NULL, manifest = NULL, error_code = 'expired' WHERE id = v_job.id
      RETURNING * INTO v_job;
  END IF;
  IF v_job.status = 'ready' AND v_job.downloaded_at IS NULL THEN
    UPDATE public.audit_export_jobs SET downloaded_at = now() WHERE id = v_job.id;
    PERFORM public.audit_append_v1(v_org, 'audit.export_downloaded', 'success', 'audit_export', v_job.id::text, NULL, NULL,
      jsonb_build_object('checksum_sha256', v_job.checksum_sha256), NULL, NULL);
  END IF;
  RETURN public.audit_export_response_v1(v_job);
END;
$function$;
COMMENT ON FUNCTION public.ui_get_audit_export_v1(UUID, UUID) IS 'Reads an authorized short-lived audit export job and its signed manifest.';

CREATE OR REPLACE FUNCTION public.ui_export_audit_events_v1(p_filters JSONB DEFAULT '{}'::jsonb, p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.ui_create_audit_export_v1(p_filters, 'jsonl', p_organization_id, 24);
$function$;
COMMENT ON FUNCTION public.ui_export_audit_events_v1(JSONB, UUID) IS 'Compatibility alias that queues a JSONL audit export. Use ui_create_audit_export_v1.';

REVOKE ALL ON FUNCTION public.ui_create_audit_export_v1(JSONB, TEXT, UUID, INTEGER) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ui_get_audit_export_v1(UUID, UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.ui_export_audit_events_v1(JSONB, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_create_audit_export_v1(JSONB, TEXT, UUID, INTEGER) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_get_audit_export_v1(UUID, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_export_audit_events_v1(JSONB, UUID) TO authenticated, service_role;

CREATE FUNCTION api.ui_create_audit_export_v1(p_filters JSONB DEFAULT '{}'::jsonb, p_format TEXT DEFAULT 'jsonl', p_organization_id UUID DEFAULT NULL, p_expires_in_hours INTEGER DEFAULT 24)
RETURNS JSONB LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp AS $function$
SELECT public.ui_create_audit_export_v1(p_filters, p_format, p_organization_id, p_expires_in_hours); $function$;
CREATE FUNCTION api.ui_get_audit_export_v1(p_id UUID, p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp AS $function$
SELECT public.ui_get_audit_export_v1(p_id, p_organization_id); $function$;
REVOKE ALL ON FUNCTION api.ui_create_audit_export_v1(JSONB, TEXT, UUID, INTEGER), api.ui_get_audit_export_v1(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.ui_create_audit_export_v1(JSONB, TEXT, UUID, INTEGER), api.ui_get_audit_export_v1(UUID, UUID) TO authenticated, service_role;

COMMIT;
