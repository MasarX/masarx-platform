BEGIN;
SET LOCAL lock_timeout = '30s';

-- The existing scheduled Edge wake supplies the clock. The jobs table is the
-- durable queue, so no credential or export data crosses a SQL HTTP boundary.
INSERT INTO public.worker_registry (worker_name, worker_type, description, schedule)
VALUES ('platform_export_worker', 'maintenance', 'Publish private platform exports via the scheduled Edge wake.', '* * * * *');
INSERT INTO public.cron_config (worker_name, interval_seconds, batch_size, notes)
VALUES ('platform_export_worker', 55, 20, 'Minimum sweep gap and maximum cleanup batch per invocation.');

CREATE FUNCTION api.platform_export_dispatch_v1()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $function$
DECLARE
  v_id uuid;
  v_job jsonb;
  v_cleanup jsonb;
  v_batch integer;
BEGIN
  PERFORM public.platform_export_assert_worker_v1();

  -- Serialize admission across relay instances, including when the queue is empty.
  PERFORM 1 FROM public.cron_config c
    JOIN public.worker_registry w USING (worker_name)
    WHERE c.worker_name = 'platform_export_worker' AND w.is_active
    FOR UPDATE OF c SKIP LOCKED;
  IF NOT FOUND THEN RETURN '{}'::jsonb; END IF;
  SELECT least(t.batch_size, 100) INTO v_batch
    FROM public.check_throttle('platform_export_worker') t WHERE t.should_run;
  IF NOT FOUND THEN RETURN '{}'::jsonb; END IF;
  UPDATE public.cron_config SET last_run_at = statement_timestamp()
    WHERE worker_name = 'platform_export_worker';

  -- An interrupted worker may have uploaded bytes. Never reassign its key or
  -- allow a late completion to win once the job has failed.
  FOR v_id IN
    SELECT id FROM public.platform_export_jobs
    WHERE status = 'processing' AND started_at < statement_timestamp() - interval '5 minutes'
    ORDER BY started_at LIMIT v_batch FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM api.platform_export_fail_v1(jsonb_build_object('job_id', v_id, 'error_code', 'worker_timeout'));
  END LOOP;

  -- Storage is the retry ledger. A cancelled upload that finishes late or a
  -- failed DELETE remains visible for the next sweep. Only consider our exact
  -- upload path, even if the associated job has since been removed.
  SELECT coalesce(jsonb_agg(stale.id), '[]'::jsonb) INTO v_cleanup
  FROM (
    SELECT o.id FROM (
      SELECT created_at, substring(name COLLATE "C" FROM
        '^platform-exports/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/export[.]json$')::uuid AS id
      FROM storage.objects WHERE bucket_id = 'platform-exports'
    ) o
    LEFT JOIN public.platform_export_jobs j ON j.id = o.id
    WHERE o.id IS NOT NULL
      AND (j.id IS NULL OR j.status IN ('failed','cancelled','expired')
        OR (j.status = 'ready' AND j.artifact_expires_at <= statement_timestamp()))
    ORDER BY o.created_at LIMIT v_batch
  ) stale;

  IF EXISTS (SELECT FROM storage.buckets WHERE id = 'platform-exports' AND public IS FALSE) THEN
    FOR v_id IN
      SELECT id FROM public.platform_export_jobs
      WHERE status = 'queued' ORDER BY created_at, id LIMIT v_batch FOR UPDATE SKIP LOCKED
    LOOP
      -- A revoked scope cannot be claimed. Record that decision without
      -- leaving the oldest request at the front of the queue forever.
      IF public.platform_export_scope_open_v1(v_id) IS NOT TRUE THEN
        UPDATE public.platform_export_jobs SET status = 'failed', error_code = 'export_scope_unavailable',
          updated_at = statement_timestamp() WHERE id = v_id;
        INSERT INTO public.platform_export_job_events (job_id, event_type, metadata)
        VALUES (v_id, 'failed', '{"error_code":"export_scope_unavailable"}'::jsonb);
        CONTINUE;
      END IF;
      v_job := api.platform_export_claim_v1(v_id);
      -- Omit ticket, reason, actor and tenant names from the transport.
      v_job := jsonb_build_object('id', v_id, 'status', v_job->'status',
        'tenant_ids', v_job->'tenant_ids', 'datasets', v_job->'datasets');
      EXIT;
    END LOOP;
  ELSIF EXISTS (SELECT FROM public.platform_export_jobs WHERE status = 'queued') THEN
    RAISE EXCEPTION 'private_export_bucket_required' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object('job', v_job, 'cleanup', v_cleanup);
END;
$function$;

-- Recheck after the last page, before sending any bytes to Storage. Completion
-- independently checks the same policy if access changes during the upload.
CREATE FUNCTION api.platform_export_can_upload_v1(p_job_id uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $function$
BEGIN
  PERFORM public.platform_export_assert_worker_v1();
  RETURN EXISTS (
    SELECT FROM public.platform_export_jobs j
    WHERE j.id = p_job_id AND j.status = 'processing'
      AND public.platform_export_scope_open_v1(j.id)
      AND EXISTS (SELECT FROM storage.buckets WHERE id = 'platform-exports' AND public IS FALSE)
  );
END;
$function$;

REVOKE ALL ON FUNCTION api.platform_export_dispatch_v1(), api.platform_export_can_upload_v1(uuid)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor, edge_api_caller_role;
GRANT EXECUTE ON FUNCTION api.platform_export_dispatch_v1(), api.platform_export_can_upload_v1(uuid) TO service_role;

COMMIT;
