-- AUD-09 follow-up: close export authorization and queue poison-pill gaps.
-- Keep this append-only so the original export migration remains an audit record.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE OR REPLACE FUNCTION public.audit_export_reader_org_v1(p_organization_id UUID)
RETURNS UUID LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.audit_reader_org_v1(p_organization_id);
$function$;
COMMENT ON FUNCTION public.audit_export_reader_org_v1(UUID) IS
  'Compatibility adapter for audit exports. Authorization is owned by audit_reader_org_v1.';
REVOKE ALL ON FUNCTION public.audit_export_reader_org_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.audit_export_validate_filters_v1(p_filters JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB LANGUAGE plpgsql IMMUTABLE SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_key TEXT;
  v_value JSONB;
  v_text TEXT;
BEGIN
  IF p_filters IS NULL THEN
    RETURN '{}'::jsonb;
  END IF;
  IF jsonb_typeof(p_filters) <> 'object' THEN
    RAISE EXCEPTION 'Audit export filters must be an object' USING ERRCODE = '22023';
  END IF;

  FOR v_key, v_value IN SELECT key, value FROM jsonb_each(p_filters) LOOP
    IF v_key NOT IN ('from', 'to', 'category', 'action', 'outcome', 'resource_type', 'resource_id',
                     'actor_user_id', 'correlation_id', 'q') THEN
      RAISE EXCEPTION 'Unsupported audit export filter: %', v_key USING ERRCODE = '22023';
    END IF;
    IF jsonb_typeof(v_value) <> 'string' THEN
      RAISE EXCEPTION 'Audit export filter must be a string: %', v_key USING ERRCODE = '22023';
    END IF;
    v_text := v_value #>> '{}';

    IF v_key IN ('from', 'to') AND NULLIF(v_text, '') IS NOT NULL THEN
      BEGIN
        PERFORM v_text::TIMESTAMPTZ;
      EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION 'Invalid audit export filter: %', v_key USING ERRCODE = '22023';
      END;
    ELSIF v_key IN ('actor_user_id', 'correlation_id') AND NULLIF(v_text, '') IS NOT NULL THEN
      BEGIN
        PERFORM v_text::UUID;
      EXCEPTION WHEN OTHERS THEN
        RAISE EXCEPTION 'Invalid audit export filter: %', v_key USING ERRCODE = '22023';
      END;
    END IF;
  END LOOP;

  RETURN p_filters;
END;
$function$;
COMMENT ON FUNCTION public.audit_export_validate_filters_v1(JSONB) IS
  'Validates the versioned audit export filter object before it enters or leaves the queue.';
REVOKE ALL ON FUNCTION public.audit_export_validate_filters_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_create_audit_export_v1(
  p_filters JSONB DEFAULT '{}'::jsonb, p_format TEXT DEFAULT 'jsonl', p_organization_id UUID DEFAULT NULL,
  p_expires_in_hours INTEGER DEFAULT 24
)
RETURNS JSONB LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.audit_export_reader_org_v1(p_organization_id);
  v_filters JSONB := public.audit_export_validate_filters_v1(p_filters);
  v_id UUID;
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
  RETURNING id INTO v_id;
  PERFORM public.audit_append_v1(v_org, 'audit.export_requested', 'success', 'audit_export', v_id::text, NULL, NULL,
    jsonb_build_object('format', v_format, 'filters', v_filters, 'expires_at', now() + make_interval(hours => v_ttl)), NULL, NULL);
  RETURN jsonb_build_object('id', v_id, 'organization_id', v_org, 'format', v_format, 'status', 'queued',
    'filters_snapshot', v_filters, 'expires_at', now() + make_interval(hours => v_ttl));
END;
$function$;
COMMENT ON FUNCTION public.ui_create_audit_export_v1(JSONB, TEXT, UUID, INTEGER) IS
  'Queues a bounded CSV or JSONL audit export after validating its immutable filter snapshot.';

CREATE OR REPLACE FUNCTION public.process_audit_export_jobs_v1(p_limit INTEGER DEFAULT 4)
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
  v_done INTEGER := 0;
  v_error_code TEXT;
BEGIN
  IF NOT public.request_role_is_service_v1() AND current_user <> 'postgres' THEN
    RAISE EXCEPTION 'Service role required' USING ERRCODE = '42501';
  END IF;
  UPDATE public.audit_export_jobs SET status = 'expired', content = NULL, manifest = NULL, error_code = 'expired'
    WHERE expires_at <= now() AND status IN ('queued', 'running', 'ready');

  job_loop: FOR v_job IN
    SELECT * FROM public.audit_export_jobs WHERE status = 'queued' AND expires_at > now()
    ORDER BY created_at, id LIMIT LEAST(GREATEST(COALESCE(p_limit, 4), 1), 20) FOR UPDATE SKIP LOCKED
  LOOP
    BEGIN
      -- Validate again so a legacy or manually inserted poison row cannot abort the batch.
      v_job.filters_snapshot := public.audit_export_validate_filters_v1(v_job.filters_snapshot);
      v_cursor := NULL;
      v_rows := 0;
      UPDATE public.audit_export_jobs SET status = 'running', started_at = now() WHERE id = v_job.id;
      v_content := CASE WHEN v_job.format = 'csv' THEN chr(65279) || 'created_at,category,action,outcome,actor_type,actor_user_id,actor_name,source_app,resource_type,resource_id,resource_label,reason,changes,metadata,correlation_id,organization_id,id,seq,hash' || chr(13) || chr(10) ELSE '' END;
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
          v_piece := (SELECT string_agg(public.audit_export_csv_cell_v1(value->>'created_at') || ',' || public.audit_export_csv_cell_v1(value->>'category') || ',' || public.audit_export_csv_cell_v1(value->>'action') || ',' || public.audit_export_csv_cell_v1(value->>'outcome') || ',' || public.audit_export_csv_cell_v1(value->>'actor_type') || ',' || public.audit_export_csv_cell_v1(value->>'actor_user_id') || ',' || public.audit_export_csv_cell_v1(value->>'actor_name') || ',' || public.audit_export_csv_cell_v1(value->>'source_app') || ',' || public.audit_export_csv_cell_v1(value->>'resource_type') || ',' || public.audit_export_csv_cell_v1(value->>'resource_id') || ',' || public.audit_export_csv_cell_v1(value->>'resource_label') || ',' || public.audit_export_csv_cell_v1(value->>'reason') || ',' || public.audit_export_csv_cell_v1(value->>'changes') || ',' || public.audit_export_csv_cell_v1(value->>'metadata') || ',' || public.audit_export_csv_cell_v1(value->>'correlation_id') || ',' || public.audit_export_csv_cell_v1(value->>'organization_id') || ',' || public.audit_export_csv_cell_v1(value->>'id') || ',' || public.audit_export_csv_cell_v1(value->>'seq') || ',' || public.audit_export_csv_cell_v1(value->>'hash'), E'\r\n') FROM jsonb_array_elements(v_page));
        END IF;
        v_content := v_content || COALESCE(v_piece, '') || CASE WHEN v_cursor IS NOT NULL THEN CASE WHEN v_job.format = 'jsonl' THEN E'\n' ELSE E'\r\n' END ELSE '' END;
        EXIT WHEN v_cursor IS NULL;
      END LOOP;
      v_checksum := encode(extensions.digest(convert_to(v_content, 'UTF8'), 'sha256'), 'hex');
      v_manifest := jsonb_build_object('version', 1, 'job_id', v_job.id, 'organization_id', v_job.organization_id,
        'format', v_job.format, 'row_count', v_rows, 'filters_snapshot', v_job.filters_snapshot,
        'checksum_sha256', v_checksum, 'expires_at', v_job.expires_at, 'algorithm', 'SHA-256');
      SELECT public.audit_export_signature_v1(v_manifest::text, COALESCE(h.last_hash, ''))
        INTO v_signature FROM public.audit_trail_heads h WHERE h.organization_id = v_job.organization_id;
      v_signature := COALESCE(v_signature, public.audit_export_signature_v1(v_manifest::text, ''));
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

COMMIT;
