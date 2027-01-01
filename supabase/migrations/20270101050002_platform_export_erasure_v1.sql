-- SYS-02. The job is the sole write reservation and cleanup ledger. Mixed
-- objects never enter a tenant's file list or single-owner deletion queue.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.platform_export_jobs
  ADD COLUMN upload_reserved_at timestamptz,
  ADD COLUMN upload_object_id uuid,
  ADD COLUMN upload_object_version text,
  -- Payload only. Storage does not confirm removal of resumable metadata.
  ADD COLUMN storage_deleted_at timestamptz;

REVOKE INSERT, UPDATE, DELETE ON public.platform_export_job_events
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor, edge_api_caller_role;

CREATE FUNCTION public.platform_export_key_v1(p_job_id uuid)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path TO pg_catalog, pg_temp AS $$
  SELECT 'platform-exports/' || p_job_id::text || '/export.json';
$$;

-- Rollout is before activation. If an older writer ran, adopt only its
-- exact canonical object. Never infer a completed delete from missing data.
UPDATE public.platform_export_jobs j SET
  upload_reserved_at = coalesce(j.started_at, j.created_at),
  (upload_object_id, upload_object_version) = (SELECT id, version FROM storage.objects WHERE bucket_id = 'platform-exports'
    AND name = public.platform_export_key_v1(j.id))
WHERE j.started_at IS NOT NULL OR j.artifact_key IS NOT NULL;

-- A partial association list must not authorize deleting a held tenant's
-- data. Enqueue writes this count in the same transaction as the scope.
CREATE FUNCTION public.platform_export_scope_intact_v1(p_job_id uuid)
RETURNS boolean LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT n BETWEEN 1 AND 50 AND EXISTS (
    SELECT FROM public.platform_export_job_events e
    WHERE e.job_id = p_job_id AND e.event_type = 'requested'
      AND e.metadata->'tenant_count' = to_jsonb(n)
  ) FROM (SELECT count(*) n FROM public.platform_export_job_tenants WHERE job_id = p_job_id) scope;
$$;

-- Reserve before the HTTP request. Storage first rolls back a permissions
-- probe, streams bytes, then commits the final object in another transaction.
-- Neither a worker timeout nor cancellation proves that stream has ended.
CREATE OR REPLACE FUNCTION api.platform_export_begin_upload_v1(p_job_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  PERFORM public.platform_export_assert_worker_v1();
  UPDATE public.platform_export_jobs SET upload_reserved_at = clock_timestamp()
   WHERE id = p_job_id AND status = 'processing' AND upload_reserved_at IS NULL
     AND public.platform_export_scope_open_v1(id)
     AND public.platform_export_scope_intact_v1(id)
     AND EXISTS (SELECT FROM storage.buckets WHERE id = 'platform-exports' AND public IS FALSE);
  RETURN FOUND;
END;
$$;

-- Dispatch uses the same predicate before limiting its batch. The delete
-- trigger calls it again under the job lock, in Storage's own transaction.
CREATE OR REPLACE FUNCTION public.platform_export_cleanup_allowed_v1(p_job_id uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF to_regprocedure('public.tenant_storage_clear_v1(uuid)') IS NULL
     OR public.platform_export_scope_intact_v1(p_job_id) IS NOT TRUE
     -- A privacy regression must not strand exposed terminal objects.
     -- Require the original bucket and the exact committed object identity.
     OR NOT EXISTS (
       SELECT FROM public.platform_export_jobs j
       JOIN storage.objects o ON o.id = j.upload_object_id AND o.name = public.platform_export_key_v1(j.id)
         AND o.version IS NOT DISTINCT FROM j.upload_object_version
       JOIN storage.buckets b ON b.id = o.bucket_id AND b.id = 'platform-exports'
       WHERE j.id = p_job_id AND j.upload_reserved_at IS NOT NULL
         AND j.upload_object_id IS NOT NULL AND j.storage_deleted_at IS NULL
         AND (j.artifact_key IS NULL OR j.artifact_key = public.platform_export_key_v1(j.id))
         AND (j.status IN ('cancelled','failed','expired')
           OR (j.status = 'ready' AND j.artifact_expires_at <= statement_timestamp()))
     ) THEN RETURN false; END IF;
  -- This guard locks the hold table until commit and rejects stale snapshot
  -- isolation levels, missing OPS-01 evidence, and applicable unscoped holds.
  RETURN NOT EXISTS (
    SELECT FROM public.platform_export_job_tenants t WHERE t.job_id = p_job_id
      AND public.tenant_storage_clear_v1(t.organization_id) IS NOT TRUE
  );
END;
$$;

CREATE FUNCTION public.platform_export_guard_object_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  v_name text := CASE WHEN TG_OP = 'DELETE' THEN OLD.name ELSE NEW.name END;
  v_job public.platform_export_jobs;
BEGIN
  IF TG_OP = 'UPDATE' OR current_setting('request.jwt.claim.role',true) IS DISTINCT FROM 'service_role'
     OR split_part(v_name,'/',2) COLLATE "C" !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'platform_export_storage_denied' USING ERRCODE = '42501';
  END IF;

  -- The close trigger, cancellation, expiry and erasure all serialize on
  -- this row. Re-read after any wait before consulting scope or legal holds.
  SELECT * INTO v_job FROM public.platform_export_jobs
    WHERE id = split_part(v_name,'/',2)::uuid FOR UPDATE;
  IF NOT FOUND OR v_name IS DISTINCT FROM public.platform_export_key_v1(v_job.id) THEN
    RAISE EXCEPTION 'platform_export_storage_denied' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' AND current_setting('request.method',true) = 'POST'
     -- The permission probe uses version '1'. Enforce the stored response
     -- policy on the actual version as well as in the publishing worker.
     AND (NEW.version IS NULL OR NEW.version = '1'
       OR lower(NEW.metadata->>'cacheControl') IN ('no-store','private, no-store'))
     AND v_job.status = 'processing' AND v_job.upload_reserved_at IS NOT NULL
     AND v_job.upload_object_id IS NULL AND v_job.storage_deleted_at IS NULL
     AND public.platform_export_scope_intact_v1(v_job.id)
     AND public.platform_export_scope_open_v1(v_job.id)
     AND EXISTS (SELECT FROM storage.buckets WHERE id = NEW.bucket_id AND public IS FALSE) THEN
    UPDATE public.platform_export_jobs SET upload_object_id = NEW.id, upload_object_version = NEW.version WHERE id = v_job.id;
    RETURN NEW;
  END IF;

  -- Single-object DELETE waits for the backing store in this transaction.
  -- A bulk response can hide per-key errors, so it cannot authorize a receipt.
  IF TG_OP = 'DELETE' AND current_setting('request.method',true) = 'DELETE'
     AND current_setting('storage.operation',true) = 'storage.object.delete'
     AND OLD.id = v_job.upload_object_id AND OLD.version IS NOT DISTINCT FROM v_job.upload_object_version
     AND public.platform_export_cleanup_allowed_v1(v_job.id) THEN
    UPDATE public.platform_export_jobs SET storage_deleted_at = clock_timestamp() WHERE id = v_job.id;
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'platform_export_storage_denied' USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER platform_export_guard_insert BEFORE INSERT ON storage.objects
  FOR EACH ROW WHEN (NEW.bucket_id = 'platform-exports')
  EXECUTE FUNCTION public.platform_export_guard_object_v1();
CREATE TRIGGER platform_export_guard_update BEFORE UPDATE ON storage.objects
  FOR EACH ROW WHEN (NEW.bucket_id = 'platform-exports' OR OLD.bucket_id = 'platform-exports')
  EXECUTE FUNCTION public.platform_export_guard_object_v1();
CREATE TRIGGER platform_export_guard_delete BEFORE DELETE ON storage.objects
  FOR EACH ROW WHEN (OLD.bucket_id = 'platform-exports')
  EXECUTE FUNCTION public.platform_export_guard_object_v1();

-- Preserve the signing upper bound even if the job is later expired early.
-- The signer refuses to return a token whose exp exceeds this exact deadline.
CREATE FUNCTION public.platform_export_capture_deadline_v1()
RETURNS trigger LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
DECLARE v_deadline timestamptz;
BEGIN
  SELECT j.artifact_expires_at INTO STRICT v_deadline FROM public.platform_export_jobs j
    JOIN storage.objects o ON o.id = j.upload_object_id AND o.bucket_id = j.artifact_bucket AND o.name = j.artifact_key
    WHERE j.id = NEW.job_id AND j.status = 'ready' AND j.artifact_key = public.platform_export_key_v1(j.id)
      AND j.storage_deleted_at IS NULL AND j.artifact_expires_at > clock_timestamp() FOR SHARE OF j;
  NEW.metadata := NEW.metadata || jsonb_build_object('expires_at',v_deadline);
  RETURN NEW;
END;
$$;
CREATE TRIGGER platform_export_capture_deadline BEFORE INSERT ON public.platform_export_job_events
  FOR EACH ROW WHEN (NEW.event_type = 'download_authorized')
  EXECUTE FUNCTION public.platform_export_capture_deadline_v1();

-- No production verifier is installed. Only the database owner can record
-- independent backend observations in the existing restricted job journal.
-- Neither Storage HTTP responses nor worker arguments populate these events.
-- The disposable file verifier checks the payload and its .json companion.
-- No S3 verifier exists, including for delete markers and .info companions.
CREATE FUNCTION public.platform_export_absence_verified_v1(j public.platform_export_jobs)
RETURNS boolean LANGUAGE sql VOLATILE SET search_path TO pg_catalog, pg_temp AS $$
  WITH observations AS (
    SELECT id, event_type, metadata, created_at FROM public.platform_export_job_events
    WHERE job_id = $1.id AND event_type IN ('storage_version_observed','storage_absence_verified')
  )
  SELECT (SELECT count(*) FROM observations) = 2 AND EXISTS (
    SELECT FROM observations seen CROSS JOIN observations gone
    WHERE seen.event_type = 'storage_version_observed' AND gone.event_type = 'storage_absence_verified'
      AND seen.id < gone.id AND seen.created_at >= $1.upload_reserved_at AND seen.created_at < $1.storage_deleted_at
      AND gone.created_at >= $1.storage_deleted_at AND gone.created_at <= clock_timestamp()
      AND $1.upload_object_id IS NOT NULL
      AND $1.upload_object_version COLLATE "C" ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      AND (seen.metadata->>'backend_id') COLLATE "C" ~ '^[a-f0-9]{64}$'
      AND seen.metadata = gone.metadata AND seen.metadata = jsonb_build_object(
        'backend','file','backend_id',seen.metadata->>'backend_id','bucket','platform-exports',
        'key',public.platform_export_key_v1($1.id),'object_id',$1.upload_object_id,
        'version',$1.upload_object_version,'companion',$1.upload_object_version || '.json')
  );
$$;

-- Do not orphan the scope while a stream, object, ambiguous cleanup or
-- signed URL can still exist. The same predicate gates tenant finalization.
CREATE FUNCTION public.platform_export_storage_pending_v1(j public.platform_export_jobs)
RETURNS boolean LANGUAGE sql VOLATILE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT (($1.upload_reserved_at IS NOT NULL OR $1.upload_object_id IS NOT NULL
           OR $1.upload_object_version IS NOT NULL OR $1.storage_deleted_at IS NOT NULL)
          AND public.platform_export_absence_verified_v1($1) IS NOT TRUE)
    OR ($1.artifact_key IS NOT NULL AND ($1.artifact_key <> public.platform_export_key_v1($1.id)
      OR $1.storage_deleted_at IS NULL))
    OR EXISTS (SELECT FROM storage.objects o WHERE o.bucket_id = 'platform-exports'
      AND o.name = public.platform_export_key_v1($1.id))
    OR EXISTS (SELECT FROM public.platform_export_job_events e WHERE e.job_id = $1.id
      AND e.event_type = 'download_authorized'
      AND coalesce((e.metadata->>'expires_at')::timestamptz, 'infinity') >= clock_timestamp());
$$;

CREATE FUNCTION public.platform_export_retain_scope_v1()
RETURNS trigger LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
DECLARE j public.platform_export_jobs;
BEGIN
  IF TG_TABLE_NAME = 'platform_export_job_tenants' THEN
    SELECT * INTO j FROM public.platform_export_jobs WHERE id = OLD.job_id FOR UPDATE;
    IF NOT FOUND THEN RETURN OLD; END IF; -- cascade after guarded job removal
  ELSE
    j := OLD;
  END IF;
  IF public.platform_export_storage_pending_v1(j) OR (j.upload_object_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM storage.buckets WHERE id = 'platform-exports' AND public IS FALSE FOR SHARE
  )) THEN
    RAISE EXCEPTION 'platform_export_storage_pending' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'UPDATE' THEN RETURN NEW; END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER platform_export_retain_scope BEFORE DELETE ON public.platform_export_jobs
  FOR EACH ROW EXECUTE FUNCTION public.platform_export_retain_scope_v1();
CREATE TRIGGER platform_export_retain_tenant BEFORE DELETE OR UPDATE ON public.platform_export_job_tenants
  FOR EACH ROW EXECUTE FUNCTION public.platform_export_retain_scope_v1();

CREATE FUNCTION public.platform_export_erasure_ready_v1(p_organization_id uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF p_organization_id IS NULL OR current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted')
     OR NOT EXISTS (SELECT FROM public.organization_lifecycle
       WHERE organization_id = p_organization_id AND status = 'closed' FOR UPDATE) THEN RETURN false; END IF;

  PERFORM j.id FROM public.platform_export_jobs j
    JOIN public.platform_export_job_tenants t ON t.job_id = j.id
    WHERE t.organization_id = p_organization_id ORDER BY j.id FOR UPDATE OF j;
  IF NOT FOUND THEN RETURN true; END IF;
  IF NOT EXISTS (SELECT FROM storage.buckets WHERE id = 'platform-exports' AND public IS FALSE FOR SHARE)
    THEN RETURN false; END IF;

  RETURN NOT EXISTS (
    SELECT FROM public.platform_export_job_tenants t JOIN public.platform_export_jobs j ON j.id = t.job_id
    WHERE t.organization_id = p_organization_id AND (
      j.status NOT IN ('failed','cancelled','expired')
      OR public.platform_export_scope_intact_v1(j.id) IS NOT TRUE
      OR public.platform_export_storage_pending_v1(j)
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.platform_export_key_v1(uuid), public.platform_export_scope_intact_v1(uuid),
  public.platform_export_cleanup_allowed_v1(uuid), public.platform_export_guard_object_v1(),
  public.platform_export_capture_deadline_v1(), public.platform_export_erasure_ready_v1(uuid),
  public.platform_export_absence_verified_v1(public.platform_export_jobs),
  public.platform_export_storage_pending_v1(public.platform_export_jobs), public.platform_export_retain_scope_v1(),
  api.platform_export_begin_upload_v1(uuid)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor, edge_api_caller_role;
GRANT EXECUTE ON FUNCTION api.platform_export_begin_upload_v1(uuid) TO service_role;
COMMIT;
