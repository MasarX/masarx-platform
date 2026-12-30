-- AUD-09: bounded asynchronous audit exports for Console V2 and Portal.
-- Jobs snapshot the authorized filter and produce a short-lived, chain-bound artifact.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE TABLE public.audit_export_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id),
  requested_by UUID NOT NULL REFERENCES public.users(id),
  format TEXT NOT NULL CHECK (format IN ('csv', 'jsonl')),
  filters_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'ready', 'failed', 'expired')),
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  content TEXT,
  checksum_sha256 TEXT,
  manifest JSONB,
  error_code TEXT,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '24 hours'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  downloaded_at TIMESTAMPTZ
);
CREATE INDEX audit_export_jobs_org_created_idx ON public.audit_export_jobs (organization_id, created_at DESC);
CREATE INDEX audit_export_jobs_queue_idx ON public.audit_export_jobs (status, created_at) WHERE status IN ('queued', 'running');
ALTER TABLE public.audit_export_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.audit_export_jobs FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY audit_export_jobs_internal ON public.audit_export_jobs
  FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE FUNCTION public.audit_export_reader_org_v1(p_organization_id UUID)
RETURNS UUID LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required' USING ERRCODE = '42501';
  END IF;
  IF public.is_platform_user() AND p_organization_id IS NOT NULL THEN
    RETURN p_organization_id;
  END IF;
  IF v_org IS NULL OR p_organization_id IS NOT NULL AND p_organization_id <> v_org
     OR NOT COALESCE(public.user_has_capability_v1('audit_log.read', 'tenant', v_org), FALSE) THEN
    RAISE EXCEPTION 'Capability denied: audit_log.read' USING ERRCODE = '42501';
  END IF;
  RETURN v_org;
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_export_reader_org_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.audit_export_csv_cell_v1(p_value TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE SET search_path TO public, pg_temp
AS $function$
  SELECT '"' || replace(CASE WHEN COALESCE(p_value, '') ~ '^[=+\-@\t\r]' THEN '''' || p_value ELSE COALESCE(p_value, '') END, '"', '""') || '"';
$function$;
REVOKE ALL ON FUNCTION public.audit_export_csv_cell_v1(TEXT) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.audit_export_signature_v1(p_payload TEXT, p_chain_hash TEXT DEFAULT '')
RETURNS TEXT LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_key TEXT := NULLIF(current_setting('app.audit_export_signing_key', true), '');
BEGIN
  IF v_key IS NOT NULL THEN
    RETURN encode(extensions.hmac(convert_to(p_payload || '|' || p_chain_hash, 'UTF8'), convert_to(v_key, 'UTF8'), 'sha256'), 'hex');
  END IF;
  RETURN encode(extensions.digest(convert_to(p_payload || '|' || p_chain_hash, 'UTF8'), 'sha256'), 'hex');
END;
$function$;
COMMENT ON FUNCTION public.audit_export_signature_v1(TEXT, TEXT) IS 'Signs an export manifest with the runtime key, falling back to the audit chain digest when no key is configured.';
REVOKE ALL ON FUNCTION public.audit_export_signature_v1(TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.ui_create_audit_export_v1(
  p_filters JSONB DEFAULT '{}'::jsonb, p_format TEXT DEFAULT 'jsonl', p_organization_id UUID DEFAULT NULL,
  p_expires_in_hours INTEGER DEFAULT 24
)
RETURNS JSONB LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.audit_export_reader_org_v1(p_organization_id);
  v_id UUID;
  v_format TEXT := lower(COALESCE(NULLIF(btrim(p_format), ''), 'jsonl'));
  v_ttl INTEGER := LEAST(GREATEST(COALESCE(p_expires_in_hours, 24), 1), 72);
BEGIN
  IF v_format NOT IN ('csv', 'jsonl') THEN
    RAISE EXCEPTION 'Unsupported audit export format' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.audit_export_jobs (organization_id, requested_by, format, filters_snapshot, expires_at)
  VALUES (v_org, auth.uid(), v_format, COALESCE(p_filters, '{}'::jsonb), now() + make_interval(hours => v_ttl))
  RETURNING id INTO v_id;
  PERFORM public.audit_append_v1(v_org, 'audit.export_requested', 'success', 'audit_export', v_id::text, NULL, NULL,
    jsonb_build_object('format', v_format, 'filters', COALESCE(p_filters, '{}'::jsonb), 'expires_at', now() + make_interval(hours => v_ttl)), NULL, NULL);
  RETURN jsonb_build_object('id', v_id, 'organization_id', v_org, 'format', v_format, 'status', 'queued',
    'filters_snapshot', COALESCE(p_filters, '{}'::jsonb), 'expires_at', now() + make_interval(hours => v_ttl));
END;
$function$;
COMMENT ON FUNCTION public.ui_create_audit_export_v1(JSONB, TEXT, UUID, INTEGER) IS 'Queues a bounded CSV or JSONL audit export with an immutable filter snapshot.';

CREATE FUNCTION public.process_audit_export_jobs_v1(p_limit INTEGER DEFAULT 4)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_job public.audit_export_jobs;
  v_page JSONB;
  v_cursor JSONB := NULL;
  v_piece TEXT;
  v_content TEXT;
  v_rows INTEGER := 0;
  v_chunk CONSTANT INTEGER := 1000;
  v_max_rows CONSTANT INTEGER := 250000;
  v_manifest JSONB;
  v_checksum TEXT;
  v_signature TEXT;
  v_done INTEGER := 0;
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
        UPDATE public.audit_export_jobs SET status = 'failed', error_code = 'export_row_limit', completed_at = now() WHERE id = v_job.id;
        CONTINUE job_loop;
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
      manifest = v_manifest, completed_at = now() WHERE id = v_job.id;
    PERFORM public.audit_append_v1(v_job.organization_id, 'audit.export_completed', 'success', 'audit_export', v_job.id::text, NULL, NULL,
      jsonb_build_object('format', v_job.format, 'rows', v_rows, 'checksum_sha256', v_checksum), NULL, NULL);
    v_done := v_done + 1;
  END LOOP;
  RETURN v_done;
END;
$function$;
COMMENT ON FUNCTION public.process_audit_export_jobs_v1(INTEGER) IS 'Claims and renders queued audit exports in 1,000-row chunks.';
SELECT cron.schedule('audit_export_jobs_tick', '* * * * *', 'SELECT public.process_audit_export_jobs_v1(4)');
REVOKE ALL ON FUNCTION public.process_audit_export_jobs_v1(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.process_audit_export_jobs_v1(INTEGER) TO service_role;

CREATE FUNCTION public.ui_get_audit_export_v1(p_id UUID, p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.audit_export_reader_org_v1(p_organization_id);
  v_job public.audit_export_jobs;
BEGIN
  SELECT * INTO v_job FROM public.audit_export_jobs WHERE id = p_id AND organization_id = v_org;
  IF NOT FOUND THEN RAISE EXCEPTION 'Audit export not found' USING ERRCODE = '22023'; END IF;
  IF v_job.expires_at <= now() AND v_job.status <> 'expired' THEN
    UPDATE public.audit_export_jobs SET status = 'expired', content = NULL, manifest = NULL, error_code = 'expired' WHERE id = v_job.id;
    v_job.status := 'expired'; v_job.content := NULL; v_job.manifest := NULL;
  END IF;
  IF v_job.status = 'ready' AND v_job.downloaded_at IS NULL THEN
    UPDATE public.audit_export_jobs SET downloaded_at = now() WHERE id = v_job.id;
    PERFORM public.audit_append_v1(v_org, 'audit.export_downloaded', 'success', 'audit_export', v_job.id::text, NULL, NULL,
      jsonb_build_object('checksum_sha256', v_job.checksum_sha256), NULL, NULL);
  END IF;
  RETURN jsonb_build_object('id', v_job.id, 'organization_id', v_job.organization_id, 'format', v_job.format,
    'status', v_job.status, 'row_count', v_job.row_count, 'filters_snapshot', v_job.filters_snapshot,
    'checksum_sha256', v_job.checksum_sha256, 'manifest', v_job.manifest, 'content', v_job.content,
    'error_code', v_job.error_code, 'expires_at', v_job.expires_at, 'created_at', v_job.created_at,
    'completed_at', v_job.completed_at);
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
CREATE OR REPLACE FUNCTION api.ui_export_audit_events_v1(p_filters JSONB DEFAULT '{}'::jsonb, p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp AS $function$
SELECT public.ui_export_audit_events_v1(p_filters, p_organization_id); $function$;
REVOKE ALL ON FUNCTION api.ui_create_audit_export_v1(JSONB, TEXT, UUID, INTEGER), api.ui_get_audit_export_v1(UUID, UUID), api.ui_export_audit_events_v1(JSONB, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.ui_create_audit_export_v1(JSONB, TEXT, UUID, INTEGER), api.ui_get_audit_export_v1(UUID, UUID), api.ui_export_audit_events_v1(JSONB, UUID) TO authenticated, service_role;

COMMIT;
