BEGIN;
SET LOCAL lock_timeout = '10s';

-- Storage v1.70.3 uses nullable text. A captured NULL selects the bare
-- backend key. A pre-upgrade NULL proves nothing, even if the ID still matches.
ALTER TABLE public.tenant_storage_deletion_ledger_v1
  ADD COLUMN object_version TEXT COLLATE "C",
  ADD COLUMN object_version_captured BOOLEAN NOT NULL DEFAULT FALSE;

-- Never infer a previous payload from today's metadata. Retire outstanding
-- permits and preserve terminal evidence, including the original deleted_at.
UPDATE public.tenant_storage_deletion_ledger_v1
   SET status = 'dead', last_error = 'unverified_version',
       lease_token = NULL, lease_until = NULL, delete_authorized_at = NULL
 WHERE NOT object_version_captured AND status IN ('pending','processing','failed');

CREATE INDEX tenant_storage_unverified_receipts_v1
  ON public.tenant_storage_deletion_ledger_v1 (organization_id)
  WHERE status = 'deleted' AND NOT object_version_captured;

CREATE OR REPLACE FUNCTION public.tenant_storage_clear_v1(p_org UUID)
RETURNS BOOLEAN LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF to_regprocedure('public.tenant_assert_erasure_unheld_v1(uuid)') IS NULL OR
     to_regclass('public.retention_legal_holds') IS NULL OR
     to_regprocedure('public.retention_is_held_v1(text,uuid,uuid,timestamptz)') IS NULL THEN RETURN FALSE; END IF;
  -- A legacy success remains on record, but cannot prove which bytes were erased.
  IF EXISTS (SELECT FROM public.tenant_storage_deletion_ledger_v1
             WHERE organization_id = p_org AND status = 'deleted' AND NOT object_version_captured)
    THEN RETURN FALSE; END IF;
  -- Include holds committed while this worker waited for its lease.
  IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN RETURN FALSE; END IF;
  LOCK TABLE public.retention_legal_holds IN SHARE MODE;
  -- Reuse the relational preflight for archived copies and outstanding reconciliation.
  BEGIN
    PERFORM public.tenant_assert_erasure_unheld_v1(p_org);
  EXCEPTION WHEN SQLSTATE '55000' THEN
    IF SQLERRM IN ('tenant_erasure_legal_hold','tenant_address_reconciliation_required',
                   'tenant_erasure_requires_current_snapshot') THEN RETURN FALSE; END IF;
    RAISE;
  END;
  RETURN NOT EXISTS (
    SELECT FROM public.retention_legal_holds h
    WHERE (h.organization_id IS NULL OR h.organization_id = p_org)
      -- Check every recorded relation, including physical partition names.
      -- OPS-01 owns both the release instant and statement-time protection.
      AND public.retention_is_held_v1(h.relation_name,h.record_id,p_org,clock_timestamp()) IS NOT FALSE);
END; $$;

CREATE OR REPLACE FUNCTION public.tenant_storage_enqueue_v1(p_organization_id UUID, p_limit INTEGER DEFAULT 500)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE v_closed TIMESTAMPTZ; v_count INTEGER; v_clear BOOLEAN;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 5000 THEN
    RAISE EXCEPTION 'invalid_storage_limit' USING ERRCODE = '22023';
  END IF;
  SELECT changed_at INTO v_closed FROM public.organization_lifecycle
   WHERE organization_id = p_organization_id AND status = 'closed'
     AND organization_id NOT IN (public.marketplace_system_org_id_v1(),'00000000-0000-0000-0000-000000000000') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant_not_closed' USING ERRCODE = '22023'; END IF;
  -- Preserve the request (and both sides of the move fence) during a
  -- hold or dependency outage, but create no deletion work until cleared.
  v_clear := public.tenant_storage_clear_v1(p_organization_id);
  INSERT INTO public.tenant_storage_requests_v1(organization_id,closed_at) VALUES (p_organization_id,v_closed)
    ON CONFLICT DO NOTHING;
  IF NOT EXISTS (SELECT FROM public.tenant_storage_requests_v1
                 WHERE organization_id = p_organization_id AND closed_at = v_closed) THEN
    RAISE EXCEPTION 'storage_closure_changed' USING ERRCODE = '22023';
  END IF;
  IF v_clear IS NOT TRUE THEN RETURN 0; END IF;
  PERFORM public.tenant_storage_orphan_scan_v1(p_organization_id,p_limit);
  INSERT INTO public.tenant_storage_deletion_ledger_v1
    (organization_id,bucket_id,object_name,object_id,object_version,object_version_captured,status,last_error)
  SELECT o.organization_id,o.bucket_id,o.object_name,s.id,s.version,s.id IS NOT NULL,
         CASE WHEN s.id IS NULL THEN 'dead' ELSE 'pending' END,
         CASE WHEN s.id IS NULL THEN 'unverified_absence' END
    FROM public.storage_object_ownership_v1 o
    LEFT JOIN storage.objects s ON (s.bucket_id,s.name) = (o.bucket_id,o.object_name)
   WHERE o.organization_id = p_organization_id
     AND (s.id IS NULL OR o.source_table <> 'storage.objects' OR o.source_id = s.id)
     AND public.tenant_storage_exclusive_v1(o.organization_id,o.bucket_id,o.object_name)
     AND NOT EXISTS (SELECT FROM public.tenant_storage_deletion_ledger_v1 d
                      WHERE (d.bucket_id,d.object_name) = (o.bucket_id,o.object_name))
   ORDER BY o.bucket_id,o.object_name LIMIT p_limit ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END; $$;

CREATE OR REPLACE FUNCTION public.tenant_storage_lease_v1(p_id UUID, p_token UUID)
RETURNS public.tenant_storage_deletion_ledger_v1
LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
DECLARE d public.tenant_storage_deletion_ledger_v1; r public.tenant_storage_requests_v1; v_org UUID;
  v_object_id UUID; v_version TEXT; v_error TEXT;
BEGIN
  -- Match the tick's request-before-lifecycle order. Evaluate the locked row
  -- after any wait and hold it against retry suspension until transaction end.
  SELECT req.* INTO r FROM public.tenant_storage_requests_v1 req
    JOIN public.tenant_storage_deletion_ledger_v1 q ON q.organization_id = req.organization_id
   WHERE q.id = p_id AND q.lease_token = p_token FOR SHARE OF req;
  IF NOT FOUND OR public.tenant_storage_dispatchable_v1(r) IS NOT TRUE THEN RETURN NULL; END IF;
  SELECT l.organization_id INTO v_org FROM public.organization_lifecycle l
   WHERE l.organization_id = r.organization_id AND l.status = 'closed' AND l.changed_at = r.closed_at FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO d FROM public.tenant_storage_deletion_ledger_v1
    WHERE id = p_id AND organization_id = v_org AND status = 'processing' AND lease_token = p_token FOR UPDATE;
  IF NOT FOUND OR d.lease_until <= clock_timestamp() OR NOT public.tenant_storage_clear_v1(v_org)
    THEN RETURN NULL; END IF;
  -- Storage's single-object path holds the row FOR UPDATE. Its BEFORE DELETE
  -- trigger calls this function while the exact row is still visible. Only an
  -- already authorized acknowledgement may succeed once metadata is gone.
  SELECT s.id,s.version INTO v_object_id,v_version FROM storage.objects s
    WHERE (s.bucket_id,s.name) = (d.bucket_id,d.object_name);
  IF NOT d.object_version_captured OR d.object_id IS NULL THEN
    v_error := 'unverified_version';
  ELSIF v_object_id IS NOT NULL AND v_version COLLATE "C" IS DISTINCT FROM d.object_version THEN
    v_error := 'object_version_changed';
  ELSIF NOT EXISTS (SELECT FROM public.storage_object_ownership_v1 o
        WHERE (o.bucket_id,o.object_name,o.organization_id) = (d.bucket_id,d.object_name,v_org)
          AND (o.source_table <> 'storage.objects' OR o.source_id = d.object_id))
    OR NOT public.tenant_storage_exclusive_v1(v_org,d.bucket_id,d.object_name)
    OR (v_object_id IS NOT NULL AND v_object_id IS DISTINCT FROM d.object_id) THEN
    v_error := 'ownership_changed';
  END IF;
  IF v_error IS NOT NULL THEN
    UPDATE public.tenant_storage_deletion_ledger_v1 SET status = 'dead', last_error = v_error,
      lease_token = NULL, lease_until = NULL, delete_authorized_at = NULL WHERE id = p_id;
    RETURN NULL;
  END IF;
  RETURN d;
END; $$;

REVOKE ALL ON FUNCTION public.tenant_storage_clear_v1(UUID),
  public.tenant_storage_enqueue_v1(UUID,INTEGER), public.tenant_storage_lease_v1(UUID,UUID)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor, edge_api_caller_role;
GRANT EXECUTE ON FUNCTION public.tenant_storage_clear_v1(UUID),
  public.tenant_storage_enqueue_v1(UUID,INTEGER), public.tenant_storage_lease_v1(UUID,UUID) TO postgres;
COMMIT;
