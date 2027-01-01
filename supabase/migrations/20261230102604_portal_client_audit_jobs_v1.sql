-- AUD-06/09. Requires portal_client_audit_explorer_v1 and audit_export_jobs_p0_fixes_v1.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '10s';

-- NULL identifies existing organization-wide jobs. Never infer scope from the
-- requester's later role, a filter, or the service session running the queue.
ALTER TABLE public.audit_export_jobs ADD COLUMN client_id UUID;
CREATE FUNCTION public.guard_audit_export_snapshot_v1()
RETURNS trigger LANGUAGE plpgsql SET search_path TO public, pg_temp AS $function$
BEGIN
  IF (NEW.organization_id, NEW.client_id, NEW.requested_by, NEW.format, NEW.filters_snapshot)
    IS DISTINCT FROM (OLD.organization_id, OLD.client_id, OLD.requested_by, OLD.format, OLD.filters_snapshot) THEN
    RAISE EXCEPTION 'Immutable audit export snapshot' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.guard_audit_export_snapshot_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER audit_export_snapshot_guard BEFORE UPDATE OF organization_id, client_id, requested_by, format, filters_snapshot
ON public.audit_export_jobs FOR EACH ROW EXECUTE FUNCTION public.guard_audit_export_snapshot_v1();

-- One projection for interactive pages and background jobs, including actor masking.
CREATE FUNCTION public.portal_client_audit_scoped_page_v1(p_org UUID, p_client UUID, p_filters JSONB, p_limit INTEGER,
  p_before_at TIMESTAMPTZ DEFAULT NULL, p_before_id UUID DEFAULT NULL)
RETURNS TABLE(created_at TIMESTAMPTZ, id UUID, event JSONB)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
SET plan_cache_mode TO force_custom_plan
AS $function$
  SELECT e.created_at, e.id, jsonb_build_object(
    'id', e.id, 'created_at', e.created_at, 'category', e.category, 'action', e.action,
    'outcome', e.outcome, 'actor_type', e.actor_type,
    'actor_user_id', CASE WHEN e.actor_type <> 'platform'
      AND (u.access_scope_type IS DISTINCT FROM 'client' OR u.access_scope_id = p_client) THEN e.actor_user_id END,
    'actor_name', CASE WHEN e.actor_type <> 'platform' AND u.organization_id = e.organization_id
      AND (u.access_scope_type IS DISTINCT FROM 'client' OR u.access_scope_id = p_client) THEN u.full_name END,
    'source_app', e.source_app, 'resource_type', e.resource_type, 'resource_id', e.resource_id,
    'resource_label', e.resource_label, 'reason', e.reason, 'changes', e.changes,
    'metadata', e.metadata, 'correlation_id', e.correlation_id, 'seq', e.seq, 'hash', e.hash)
  FROM public.audit_events e LEFT JOIN public.users u ON u.id = e.actor_user_id
  WHERE e.organization_id = p_org
    AND public.portal_audit_client_id_v1(e) = p_client
    AND (NULLIF(p_filters->>'from', '') IS NULL OR e.created_at >= (p_filters->>'from')::timestamptz)
    AND (NULLIF(p_filters->>'to', '') IS NULL OR e.created_at < (p_filters->>'to')::timestamptz)
    AND (NULLIF(p_filters->>'category', '') IS NULL OR e.category = p_filters->>'category')
    AND (NULLIF(p_filters->>'action', '') IS NULL OR e.action = p_filters->>'action')
    AND (NULLIF(p_filters->>'outcome', '') IS NULL OR e.outcome = p_filters->>'outcome')
    AND (NULLIF(p_filters->>'resource_type', '') IS NULL OR e.resource_type = p_filters->>'resource_type')
    AND (NULLIF(p_filters->>'correlation_id', '') IS NULL OR e.correlation_id = (p_filters->>'correlation_id')::uuid)
    AND (NULLIF(p_filters->>'q', '') IS NULL OR e.action ILIKE '%' || (p_filters->>'q') || '%'
      OR e.resource_type ILIKE '%' || (p_filters->>'q') || '%' OR e.resource_id ILIKE '%' || (p_filters->>'q') || '%'
      OR e.resource_label ILIKE '%' || (p_filters->>'q') || '%' OR e.reason ILIKE '%' || (p_filters->>'q') || '%')
    AND (p_before_at IS NULL OR (e.created_at, e.id) < (p_before_at, p_before_id))
  ORDER BY e.created_at DESC, e.id DESC LIMIT p_limit;
$function$;
REVOKE ALL ON FUNCTION public.portal_client_audit_scoped_page_v1(UUID, UUID, JSONB, INTEGER, TIMESTAMPTZ, UUID) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.portal_client_audit_page_v1(p_client UUID, p_filters JSONB, p_limit INTEGER,
  p_before_at TIMESTAMPTZ DEFAULT NULL, p_before_id UUID DEFAULT NULL)
RETURNS TABLE(created_at TIMESTAMPTZ, id UUID, event JSONB)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT * FROM public.portal_client_audit_scoped_page_v1(
    public.current_user_org_id(), p_client, p_filters, p_limit, p_before_at, p_before_id);
$function$;

CREATE FUNCTION public.portal_audit_export_actor_v1()
RETURNS UUID LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE c UUID := public.portal_client_audit_actor_v1();
BEGIN
  IF NOT EXISTS (SELECT FROM public.clients WHERE id = c AND organization_id = public.current_user_org_id() AND status = 'active') THEN
    RAISE EXCEPTION 'Inactive client' USING ERRCODE = '42501';
  END IF;
  RETURN c;
END;
$function$;
REVOKE ALL ON FUNCTION public.portal_audit_export_actor_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.ui_create_portal_audit_export_v1(p_filters JSONB, p_format TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  c UUID := public.portal_audit_export_actor_v1();
  f JSONB := public.audit_export_validate_filters_v1(p_filters);
  j public.audit_export_jobs;
BEGIN
  IF p_format IS NULL OR p_format NOT IN ('csv','jsonl') OR f ?| ARRAY['actor_user_id','resource_id'] THEN
    RAISE EXCEPTION 'Invalid client audit export' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.audit_export_jobs (organization_id, client_id, requested_by, format, filters_snapshot)
  VALUES (public.current_user_org_id(), c, auth.uid(), p_format, f) RETURNING * INTO j;
  PERFORM public.audit_append_v1(j.organization_id, 'audit.export_requested', 'success', 'audit_export', j.id::text, NULL, NULL,
    jsonb_build_object('client_id', c, 'format', j.format, 'filters', f, 'expires_at', j.expires_at), NULL, NULL);
  RETURN public.audit_export_response_v1(j);
END;
$function$;

-- Keep the original RPC callable, without a synchronous export bypass.
CREATE OR REPLACE FUNCTION public.ui_export_portal_client_audit_v1(p_filters JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT public.ui_create_portal_audit_export_v1(p_filters, 'jsonl');
$function$;

-- Evaluate the stored person, never the cron/service actor. The person evaluator
-- checks active status, exact client membership and the current client policy.
CREATE FUNCTION public.assert_portal_audit_export_requester_v1(p_job public.audit_export_jobs)
RETURNS VOID LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.clients c
    WHERE c.id = p_job.client_id AND c.organization_id = p_job.organization_id AND c.status = 'active'
      AND public.organization_access_open_v1(c.organization_id)
      AND public.client_api_keys_person_may_v1(p_job.requested_by, c.id, 'client_audit.read')
  ) THEN
    RAISE EXCEPTION 'Audit export permission revoked' USING ERRCODE = 'PAX03';
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.assert_portal_audit_export_requester_v1(public.audit_export_jobs)
  FROM PUBLIC, anon, authenticated, service_role;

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
  v_chain_hash TEXT;
  v_columns TEXT[];
  v_all_columns CONSTANT TEXT[] := ARRAY[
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
      v_columns := v_all_columns;
      IF v_job.client_id IS NOT NULL THEN
        PERFORM public.assert_portal_audit_export_requester_v1(v_job);
        v_columns := array_remove(v_columns, 'organization_id');
      END IF;
      v_cursor := NULL;
      v_rows := 0;
      UPDATE public.audit_export_jobs SET status = 'running', started_at = now() WHERE id = v_job.id;
      v_content := CASE WHEN v_job.format = 'csv' THEN chr(65279) || array_to_string(v_columns, ',') || chr(13) || chr(10) ELSE '' END;
      LOOP
        IF v_job.client_id IS NULL THEN
          SELECT COALESCE(jsonb_agg(p.event ORDER BY p.created_at DESC, p.id DESC), '[]'::jsonb) INTO v_page
          FROM public.audit_events_page_v1(v_job.organization_id, FALSE, v_job.filters_snapshot, v_chunk + 1,
            (v_cursor->>'created_at')::timestamptz, (v_cursor->>'id')::uuid) p;
        ELSE
          SELECT COALESCE(jsonb_agg(p.event ORDER BY p.created_at DESC, p.id DESC), '[]'::jsonb) INTO v_page
          FROM public.portal_client_audit_scoped_page_v1(v_job.organization_id, v_job.client_id,
            v_job.filters_snapshot, v_chunk + 1, (v_cursor->>'created_at')::timestamptz, (v_cursor->>'id')::uuid) p;
        END IF;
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
      IF v_job.client_id IS NOT NULL THEN
        v_manifest := v_manifest || jsonb_build_object('client_id', v_job.client_id, 'requested_by', v_job.requested_by);
      END IF;
      SELECT last_hash INTO v_chain_hash FROM public.audit_trail_heads WHERE organization_id = v_job.organization_id;
      v_chain_hash := COALESCE(v_chain_hash, '');
      v_manifest := v_manifest || jsonb_build_object('chain_hash', v_chain_hash);
      -- A long render can outlive an assignment or an organization suspension.
      IF v_job.client_id IS NOT NULL THEN
        PERFORM public.assert_portal_audit_export_requester_v1(v_job);
      END IF;
      v_signature := public.audit_export_signature_v1(v_manifest::text, v_chain_hash);
      v_manifest := v_manifest || jsonb_build_object('signature', v_signature,
        'signature_algorithm', 'HMAC-SHA256');
      IF v_job.expires_at <= clock_timestamp() THEN
        UPDATE public.audit_export_jobs SET status = 'expired', content = NULL, manifest = NULL, error_code = 'expired'
          WHERE id = v_job.id;
        CONTINUE;
      END IF;
      UPDATE public.audit_export_jobs SET status = 'ready', row_count = v_rows, content = v_content, checksum_sha256 = v_checksum,
        manifest = v_manifest, completed_at = now(), error_code = NULL WHERE id = v_job.id;
      PERFORM public.audit_append_v1(v_job.organization_id, 'audit.export_completed', 'success', 'audit_export', v_job.id::text, NULL, NULL,
        jsonb_strip_nulls(jsonb_build_object('client_id', v_job.client_id, 'format', v_job.format,
          'rows', v_rows, 'checksum_sha256', v_checksum)), NULL, NULL);
      v_done := v_done + 1;
    EXCEPTION WHEN OTHERS THEN
      -- Never expose SQL details or poison the remaining queue. Stable codes are safe for clients and logs.
      v_error_code := CASE
        WHEN SQLSTATE = 'PAX01' THEN 'signing_unavailable'
        WHEN SQLSTATE = 'PAX03' THEN 'access_revoked'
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

-- Resolve identity in the two public entry points. Even a requester who changes
-- scope cannot fetch a client job through the organization endpoint or vice versa.
CREATE FUNCTION public.audit_export_fetch_v1(p_id UUID, p_org UUID, p_client UUID)
RETURNS JSONB LANGUAGE plpgsql SET search_path TO public, extensions, pg_temp AS $function$
DECLARE j public.audit_export_jobs;
BEGIN
  SELECT * INTO j FROM public.audit_export_jobs
    WHERE id = p_id AND organization_id = p_org AND client_id IS NOT DISTINCT FROM p_client AND requested_by = auth.uid();
  IF NOT FOUND THEN RAISE EXCEPTION 'Audit export not found' USING ERRCODE = '22023'; END IF;
  IF j.expires_at <= clock_timestamp() AND j.status <> 'expired' THEN
    UPDATE public.audit_export_jobs SET status = 'expired', content = NULL, manifest = NULL, error_code = 'expired'
      WHERE id = j.id RETURNING * INTO j;
  END IF;
  IF j.status = 'ready' AND p_client IS NOT NULL THEN
    IF j.content IS NULL OR j.manifest IS NULL OR j.checksum_sha256 IS NULL
      OR j.manifest->>'job_id' IS DISTINCT FROM j.id::text
      OR j.manifest->>'client_id' IS DISTINCT FROM p_client::text
      OR j.manifest->>'organization_id' IS DISTINCT FROM p_org::text
      OR j.manifest->>'requested_by' IS DISTINCT FROM j.requested_by::text
      OR j.manifest->>'format' IS DISTINCT FROM j.format
      OR j.manifest->>'signature' IS NULL OR j.manifest->>'chain_hash' IS NULL
      OR j.manifest->>'signature_algorithm' IS DISTINCT FROM 'HMAC-SHA256'
      OR (j.manifest->>'expires_at')::timestamptz IS DISTINCT FROM j.expires_at
      OR j.manifest->'filters_snapshot' IS DISTINCT FROM j.filters_snapshot
      OR j.manifest->>'row_count' IS DISTINCT FROM j.row_count::text
      OR j.manifest->>'checksum_sha256' IS DISTINCT FROM j.checksum_sha256
      OR j.checksum_sha256 <> encode(extensions.digest(convert_to(j.content, 'UTF8'), 'sha256'), 'hex')
      OR j.manifest->>'signature' IS DISTINCT FROM public.audit_export_signature_v1(
        (j.manifest - 'signature' - 'signature_algorithm')::text, j.manifest->>'chain_hash') THEN
      RAISE EXCEPTION 'Invalid audit export artifact' USING ERRCODE = 'PAX02';
    END IF;
  END IF;
  IF j.status = 'ready' AND j.downloaded_at IS NULL THEN
    UPDATE public.audit_export_jobs SET downloaded_at = clock_timestamp() WHERE id = j.id AND downloaded_at IS NULL;
    IF FOUND THEN
      PERFORM public.audit_append_v1(p_org, 'audit.export_downloaded', 'success', 'audit_export', j.id::text, NULL, NULL,
        jsonb_strip_nulls(jsonb_build_object('client_id', p_client, 'checksum_sha256', j.checksum_sha256)), NULL, NULL);
    END IF;
  END IF;
  RETURN public.audit_export_response_v1(j);
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_export_fetch_v1(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_get_audit_export_v1(p_id UUID, p_organization_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT public.audit_export_fetch_v1(p_id, public.audit_reader_org_v1(p_organization_id), NULL);
$function$;

CREATE FUNCTION public.ui_get_portal_audit_export_v1(p_id UUID)
RETURNS JSONB LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT public.audit_export_fetch_v1(p_id, public.current_user_org_id(), public.portal_audit_export_actor_v1());
$function$;

CREATE FUNCTION api.ui_create_portal_audit_export_v1(p_filters JSONB, p_format TEXT)
RETURNS JSONB LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT public.ui_create_portal_audit_export_v1(p_filters, p_format);
$function$;
CREATE FUNCTION api.ui_get_portal_audit_export_v1(p_id UUID)
RETURNS JSONB LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT public.ui_get_portal_audit_export_v1(p_id);
$function$;
REVOKE ALL ON FUNCTION public.ui_create_portal_audit_export_v1(JSONB, TEXT), api.ui_create_portal_audit_export_v1(JSONB, TEXT),
  public.ui_get_portal_audit_export_v1(UUID), api.ui_get_portal_audit_export_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_create_portal_audit_export_v1(JSONB, TEXT), api.ui_create_portal_audit_export_v1(JSONB, TEXT),
  public.ui_get_portal_audit_export_v1(UUID), api.ui_get_portal_audit_export_v1(UUID) TO authenticated, service_role;
COMMIT;
