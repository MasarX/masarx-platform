BEGIN;
SET LOCAL lock_timeout = '30s';

-- The existing scheduled Edge wake supplies the clock. The jobs table is the
-- durable queue, so no credential or export data crosses a SQL HTTP boundary.
INSERT INTO public.worker_registry (worker_name, worker_type, description, schedule)
VALUES ('platform_export_worker', 'maintenance', 'Publish private platform exports via the scheduled Edge wake.', '* * * * *');
INSERT INTO public.cron_config (worker_name, interval_seconds, batch_size, enabled, notes)
VALUES ('platform_export_worker', 55, 20, false, 'Minimum sweep gap and maximum cleanup batch per invocation.');

-- The follow-up erasure migration installs the reservations, hold checks and
-- Storage triggers. Configuration alone must never enable an unfenced writer.
CREATE FUNCTION public.platform_export_worker_enabled_v1()
RETURNS boolean LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.cron_config c JOIN public.worker_registry w USING (worker_name)
    WHERE c.worker_name = 'platform_export_worker' AND c.enabled AND w.is_active
  ) AND to_regprocedure('public.platform_export_erasure_ready_v1(uuid)') IS NOT NULL
    AND to_regprocedure('public.tenant_storage_clear_v1(uuid)') IS NOT NULL
    AND to_regprocedure('api.platform_export_begin_upload_v1(uuid)') IS NOT NULL
    AND to_regprocedure('public.platform_export_cleanup_allowed_v1(uuid)') IS NOT NULL
    AND to_regprocedure('public.platform_export_key_v1(uuid)') IS NOT NULL
    AND (SELECT count(DISTINCT tgtype) = 3 FROM pg_trigger
      WHERE tgrelid = 'storage.objects'::regclass AND tgenabled IN ('O','A')
        AND tgfoid = to_regprocedure('public.platform_export_guard_object_v1()')
        AND tgtype IN (7,11,19)); -- BEFORE ROW insert, delete, update
$$;
REVOKE ALL ON FUNCTION public.platform_export_worker_enabled_v1()
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor, edge_api_caller_role;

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
    WHERE c.worker_name = 'platform_export_worker' AND c.enabled
    FOR UPDATE SKIP LOCKED;
  IF NOT FOUND OR public.platform_export_worker_enabled_v1() IS NOT TRUE THEN RETURN '{}'::jsonb; END IF;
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

  -- Filter held objects before limiting. The Storage trigger repeats the
  -- check under lock. Missing job scope cannot prove permission to delete.
  SELECT coalesce(jsonb_agg(stale.id), '[]'::jsonb) INTO v_cleanup
  FROM (
    SELECT j.id FROM public.platform_export_jobs j
    JOIN storage.objects o ON o.bucket_id = 'platform-exports'
      AND o.name = public.platform_export_key_v1(j.id)
    WHERE (j.status IN ('failed','cancelled','expired')
      OR (j.status = 'ready' AND j.artifact_expires_at <= statement_timestamp()))
      AND public.platform_export_cleanup_allowed_v1(j.id) IS TRUE
    ORDER BY o.created_at, j.id LIMIT v_batch
  ) stale;
  -- Return drift as data so timeout failures commit and exposed terminal
  -- files can still be deleted. A SQL exception would undo both decisions.
  IF NOT EXISTS (SELECT FROM storage.buckets WHERE id = 'platform-exports' AND public IS FALSE) THEN
    RETURN jsonb_build_object('cleanup', v_cleanup, 'bucket_blocked', true);
  END IF;
  -- A failed or ambiguous delete must not race publication on the same wake.
  IF jsonb_array_length(v_cleanup) > 0 THEN
    RETURN jsonb_build_object('cleanup', v_cleanup);
  END IF;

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
  RETURN jsonb_build_object('job', v_job, 'cleanup', v_cleanup);
END;
$function$;

-- Reserve exactly once before streaming. Do not enter a missing dependency
-- during the interval between the consumer and erasure migrations.
CREATE FUNCTION api.platform_export_reserve_v1(p_job_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  PERFORM public.platform_export_assert_worker_v1();
  IF public.platform_export_worker_enabled_v1() IS NOT TRUE THEN RETURN false; END IF;
  RETURN api.platform_export_begin_upload_v1(p_job_id);
END;
$$;

-- Recheck the deadline in the database even if the HTTP response arrives
-- after the worker's abort signal. The backend owns scope and object checks.
CREATE FUNCTION api.platform_export_publish_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE v_deadline timestamptz; v_result jsonb;
BEGIN
  PERFORM public.platform_export_assert_worker_v1();
  SELECT started_at + interval '55 seconds' INTO v_deadline FROM public.platform_export_jobs
    WHERE id = (p_args->>'job_id')::uuid AND status = 'processing' FOR UPDATE;
  IF NOT FOUND OR public.platform_export_worker_enabled_v1() IS NOT TRUE
     OR v_deadline IS NULL OR v_deadline <= clock_timestamp() THEN
    RAISE EXCEPTION 'export_publication_refused' USING ERRCODE = '42501';
  END IF;
  v_result := api.platform_export_complete_v1(p_args);
  -- Roll back both publication and its event if completion itself stalled.
  IF v_deadline <= clock_timestamp() THEN
    RAISE EXCEPTION 'export_publication_refused' USING ERRCODE = '42501';
  END IF;
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION api.platform_export_dispatch_v1(), api.platform_export_reserve_v1(uuid),
  api.platform_export_publish_v1(jsonb)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor, edge_api_caller_role;
GRANT EXECUTE ON FUNCTION api.platform_export_dispatch_v1(), api.platform_export_reserve_v1(uuid),
  api.platform_export_publish_v1(jsonb) TO service_role;

COMMIT;
