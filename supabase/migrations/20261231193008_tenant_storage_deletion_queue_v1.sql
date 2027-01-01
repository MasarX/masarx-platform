BEGIN;
SET LOCAL lock_timeout = '10s';
-- Bind each explicit enqueue to this closure so a later close cannot revive it.
CREATE TABLE public.tenant_storage_requests_v1 (
  organization_id UUID PRIMARY KEY REFERENCES public.organizations(id),
  closed_at TIMESTAMPTZ NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  scan_complete BOOLEAN NOT NULL DEFAULT FALSE
);
-- Reserve names permanently because a timed-out DELETE may outlive its lease.
CREATE TABLE public.tenant_storage_deletion_ledger_v1 (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.tenant_storage_requests_v1,
  bucket_id TEXT NOT NULL, object_name TEXT NOT NULL, object_id UUID,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 8),
  lease_token UUID, lease_until TIMESTAMPTZ,
  delete_authorized_at TIMESTAMPTZ, deleted_at TIMESTAMPTZ,
  last_error TEXT,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (bucket_id, object_name),
  CHECK (public.valid_storage_location_v1(bucket_id,object_name)),
  CHECK ((status = 'processing') = (lease_token IS NOT NULL)),
  CHECK ((status = 'processing') = (lease_until IS NOT NULL)),
  CHECK (delete_authorized_at IS NULL OR status = 'processing'),
  CHECK ((status = 'deleted') = (deleted_at IS NOT NULL))
);
INSERT INTO public.lookup_definitions(category,description)
VALUES ('tenant_storage_deletion_status','Progress of a tenant Storage deletion') ON CONFLICT DO NOTHING;
INSERT INTO public.lookup_values(lookup_definition_id,value,label,description,sort_order,is_default,status)
SELECT d.id,v.value,v.label,v.description,v.sort_order,v.value = 'pending','active'
FROM public.lookup_definitions d CROSS JOIN (VALUES
  ('pending','Pending','Awaiting a worker',10),
  ('processing','Processing','A worker holds the lease',20),
  ('failed','Failed','Waiting to retry',30),
  ('dead','Blocked','Needs investigation',40),
  ('deleted','Deleted','Confirmed absent from Storage',50)
) v(value,label,description,sort_order)
WHERE d.category = 'tenant_storage_deletion_status'
ON CONFLICT (lookup_definition_id,value) DO NOTHING;
INSERT INTO public.lookup_column_contracts(table_schema,table_name,column_name,lookup_category)
VALUES ('public','tenant_storage_deletion_ledger_v1','status','tenant_storage_deletion_status')
ON CONFLICT ON CONSTRAINT lookup_column_contracts_unique DO NOTHING;
CREATE TRIGGER trg_lookup_contract_tenant_storage_deletion_ledger_v1
BEFORE INSERT OR UPDATE OF status ON public.tenant_storage_deletion_ledger_v1
FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();

CREATE INDEX tenant_storage_queue_due_v1 ON public.tenant_storage_deletion_ledger_v1
  (next_attempt_at, id) WHERE status IN ('pending','failed','processing');
CREATE INDEX tenant_storage_queue_org_v1 ON public.tenant_storage_deletion_ledger_v1 (organization_id, status);

ALTER TABLE public.tenant_storage_requests_v1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_storage_deletion_ledger_v1 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tenant_storage_requests_v1, public.tenant_storage_deletion_ledger_v1
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
-- A legacy request identifies a tenant to protect, never authority to delete.
CREATE FUNCTION public.tenant_storage_path_tenants_v1(p_name TEXT)
RETURNS UUID[] LANGUAGE plpgsql STABLE SET search_path TO pg_catalog, pg_temp AS $$
DECLARE prefix TEXT := split_part(p_name,'/',1); part TEXT := split_part(p_name,'/',2);
BEGIN
  IF prefix = 'driver-applications' THEN
    RETURN COALESCE((SELECT ARRAY[r.approved_organization_id,r.requested_organization_id]
      FROM public.marketplace_participant_requests r WHERE r.id = CASE WHEN pg_input_is_valid(part,'uuid') THEN part::uuid END),'{}');
  END IF;
  IF prefix = 'bundles' THEN prefix := part; END IF;
  RETURN ARRAY[CASE WHEN pg_input_is_valid(prefix,'uuid') THEN prefix::uuid END];
END; $$;
CREATE FUNCTION public.tenant_storage_path_safe_v1(p_org UUID, p_bucket TEXT, p_name TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT p_bucket <> 'platform-exports' AND public.valid_storage_location_v1(p_bucket,p_name) AND (
    public.is_organization_storage_key_v1(p_org,p_name)
    OR (p_bucket = 'labels' AND p_name LIKE 'bundles/' || p_org || '/%'));
$$;
-- Historical references may predate the ownership triggers and conflict classification.
CREATE FUNCTION public.tenant_storage_reference_conflict_v1(p_org UUID,p_bucket TEXT,p_name TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.storage_artifact_references_v1() r JOIN public.artifacts a ON a.id = r.artifact_id
    WHERE r.organization_id IS DISTINCT FROM a.organization_id AND a.storage_bucket <> 'external_url'
      AND ((p_bucket IS NULL AND r.organization_id = p_org)
        OR (a.organization_id,a.storage_bucket,a.storage_key) = (p_org,p_bucket,p_name)));
$$;
-- Use the foundation's bounded index and confirm the exact path.
CREATE FUNCTION public.tenant_storage_ambiguous_v1(p_bucket TEXT,p_name TEXT,p_org UUID DEFAULT NULL)
RETURNS BOOLEAN LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.storage_object_ambiguity_v1 a
     WHERE a.bucket_hash = extensions.digest(p_bucket,'sha256') AND a.name_hash = extensions.digest(p_name,'sha256')
       AND (a.bucket_id,a.object_name) = (p_bucket,p_name) AND (p_org IS NULL OR a.organization_id = p_org));
$$;

CREATE FUNCTION public.tenant_storage_exclusive_v1(p_org UUID, p_bucket TEXT, p_name TEXT, p_deleted BOOLEAN DEFAULT FALSE)
RETURNS BOOLEAN LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT public.tenant_storage_path_safe_v1(p_org,p_bucket,p_name)
    AND NOT public.tenant_storage_ambiguous_v1(p_bucket,p_name)
    AND NOT public.tenant_storage_reference_conflict_v1(p_org,p_bucket,p_name)
    -- Relational erasure retires immutable manifests only after a confirmed receipt.
    AND (p_deleted OR split_part(p_name,'/',2) <> 'driver-applications' OR EXISTS (
      SELECT FROM public.driver_application_document_attempts a JOIN public.marketplace_participant_requests r ON r.id=a.request_id
       WHERE r.id = CASE WHEN pg_input_is_valid(split_part(p_name,'/',3),'uuid') THEN split_part(p_name,'/',3)::uuid END
         AND COALESCE(r.approved_organization_id,r.requested_organization_id) = p_org
         AND a.manifest @> jsonb_build_array(jsonb_build_object('storage_bucket',p_bucket,'storage_key',p_name))));
$$;
-- AFTER triggers serialize writes with enqueue and readiness, including same-owner upserts.
CREATE FUNCTION public.tenant_storage_guard_write_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  tenants UUID[]; v_name TEXT; v_owner UUID; v_subject UUID;
  v_source TEXT; v_source_id UUID; v_old_owner UUID; v_old_bucket TEXT; v_old_name TEXT;
BEGIN
  IF TG_TABLE_SCHEMA = 'storage' THEN
    IF TG_OP = 'UPDATE' AND (OLD.bucket_id,OLD.name) IS DISTINCT FROM (NEW.bucket_id,NEW.name) THEN
      v_old_bucket := OLD.bucket_id; v_old_name := OLD.name;
      SELECT organization_id INTO v_old_owner FROM public.storage_object_ownership_v1
       WHERE (bucket_id,object_name) = (v_old_bucket,v_old_name);
    END IF;
    v_name := NEW.name;
  ELSE
    v_name := NEW.object_name;
    v_subject := NEW.organization_id; v_owner := v_subject;
    v_source := NEW.source_table; v_source_id := NEW.source_id;
  END IF;
  IF v_owner IS NULL OR TG_TABLE_NAME = 'storage_object_ambiguity_v1' THEN
    SELECT organization_id INTO v_owner FROM public.storage_object_ownership_v1
      WHERE bucket_id = NEW.bucket_id AND object_name = v_name;
  END IF;
  tenants := public.tenant_storage_path_tenants_v1(v_name) || public.tenant_storage_path_tenants_v1(v_old_name)
             || ARRAY[v_owner,v_old_owner,v_subject];
  PERFORM FROM public.organization_lifecycle WHERE organization_id = ANY(tenants) ORDER BY organization_id FOR SHARE;
  IF TG_TABLE_NAME = 'storage_object_ambiguity_v1' THEN
    UPDATE public.tenant_storage_deletion_ledger_v1
       SET status = 'dead', last_error = 'ambiguous', lease_token = NULL, lease_until = NULL,
           delete_authorized_at = NULL
     WHERE bucket_id = NEW.bucket_id AND object_name = v_name AND status <> 'deleted';
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT FROM public.tenant_storage_deletion_ledger_v1
             WHERE (bucket_id,object_name) IN ((NEW.bucket_id,v_name),(v_old_bucket,v_old_name)))
     OR (EXISTS (SELECT FROM public.tenant_storage_requests_v1 WHERE organization_id = ANY(tenants))
         AND (TG_TABLE_SCHEMA = 'storage' OR TG_OP = 'UPDATE'
           OR v_source IS DISTINCT FROM 'storage.objects'
           OR NOT EXISTS (SELECT FROM storage.objects s WHERE (s.bucket_id,s.name) = (NEW.bucket_id,v_name)
                          AND s.id = v_source_id))) THEN
    RAISE EXCEPTION 'storage_path_reserved_for_erasure' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER tenant_storage_guard_object_v1 AFTER INSERT OR UPDATE ON storage.objects
  FOR EACH ROW EXECUTE FUNCTION public.tenant_storage_guard_write_v1();
CREATE TRIGGER tenant_storage_guard_owner_v1 AFTER INSERT OR UPDATE ON public.storage_object_ownership_v1
  FOR EACH ROW EXECUTE FUNCTION public.tenant_storage_guard_write_v1();
CREATE TRIGGER tenant_storage_guard_ambiguity_v1 AFTER INSERT OR UPDATE ON public.storage_object_ambiguity_v1
  FOR EACH ROW EXECUTE FUNCTION public.tenant_storage_guard_write_v1();
-- Approval can change the effective tenant without changing an immutable
-- manifest. Reconcile older approvals once, then only the changed request.
CREATE FUNCTION public.tenant_storage_reconcile_driver_v1(p_request UUID)
RETURNS VOID LANGUAGE sql SET search_path TO pg_catalog, pg_temp AS $$
  INSERT INTO public.storage_object_ambiguity_v1(bucket_id,object_name,organization_id,source_table,source_id)
  SELECT COALESCE(d->>'storage_bucket',''),COALESCE(d->>'storage_key',''),org,'driver_application_document_attempts',a.id
    FROM public.driver_application_document_attempts a
    JOIN public.marketplace_participant_requests r ON r.id = a.request_id
    CROSS JOIN LATERAL jsonb_array_elements(a.manifest) d
    LEFT JOIN public.storage_object_ownership_v1 o ON (o.bucket_id,o.object_name) = (d->>'storage_bucket',d->>'storage_key')
    CROSS JOIN LATERAL (VALUES (COALESCE(r.approved_organization_id,r.requested_organization_id,public.marketplace_system_org_id_v1()))) t(tenant)
    CROSS JOIN LATERAL unnest(ARRAY[o.organization_id,t.tenant]) org
   WHERE (p_request IS NULL OR r.id = p_request) AND org IS NOT NULL AND o.organization_id IS DISTINCT FROM t.tenant
  ON CONFLICT DO NOTHING;
$$;
CREATE FUNCTION public.tenant_storage_guard_approval_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE owners UUID[] := ARRAY[OLD.approved_organization_id,OLD.requested_organization_id,NEW.approved_organization_id,NEW.requested_organization_id];
BEGIN
  -- Serialize approval with enqueue and in-flight removal on the same lifecycle rows.
  PERFORM FROM public.organization_lifecycle WHERE organization_id = ANY(owners) ORDER BY organization_id FOR SHARE;
  IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') OR
    (EXISTS (SELECT FROM public.tenant_storage_requests_v1 WHERE organization_id = ANY(owners)) AND (
      EXISTS (SELECT FROM public.driver_application_document_attempts WHERE request_id = NEW.id) OR
      EXISTS (SELECT FROM storage.objects WHERE name ILIKE 'driver-applications/' || NEW.id || '/%') OR
      EXISTS (SELECT FROM public.storage_object_ownership_v1 WHERE object_name ILIKE 'driver-applications/' || NEW.id || '/%'))) THEN
    RAISE EXCEPTION 'storage_path_reserved_for_erasure' USING ERRCODE = '42501';
  END IF;
  PERFORM public.tenant_storage_reconcile_driver_v1(NEW.id);
  RETURN NEW;
END; $$;
CREATE TRIGGER tenant_storage_guard_approval_v1 AFTER UPDATE ON public.marketplace_participant_requests
  FOR EACH ROW WHEN (OLD.requested_organization_id IS DISTINCT FROM NEW.requested_organization_id
    OR COALESCE(OLD.approved_organization_id,OLD.requested_organization_id)
    IS DISTINCT FROM COALESCE(NEW.approved_organization_id,NEW.requested_organization_id))
  EXECUTE FUNCTION public.tenant_storage_guard_approval_v1();
SELECT public.tenant_storage_reconcile_driver_v1(NULL);
-- Page actual tenant objects still missing an owner or quarantine entry.
CREATE FUNCTION public.tenant_storage_unclassified_v1(p_org UUID, p_limit INTEGER)
RETURNS TABLE(bucket_id TEXT, object_name TEXT, object_id UUID, owner_id UUID, unsafe BOOLEAN)
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT s.bucket_id, s.name, s.id, o.organization_id,
    o.organization_id IS NOT NULL OR public.tenant_storage_ambiguous_v1(s.bucket_id,s.name)
      OR NOT public.tenant_storage_path_safe_v1(p_org,s.bucket_id,s.name)
  FROM storage.objects s
  LEFT JOIN public.storage_object_ownership_v1 o ON (o.bucket_id,o.object_name) = (s.bucket_id,s.name)
  WHERE (s.name ILIKE p_org || '/%' OR s.name ILIKE 'bundles/' || p_org || '/%'
      OR (s.name LIKE 'driver-applications/%' AND p_org = ANY(public.tenant_storage_path_tenants_v1(s.name))))
    AND (o.organization_id IS DISTINCT FROM p_org OR s.name LIKE 'driver-applications/%' OR public.tenant_storage_ambiguous_v1(s.bucket_id,s.name))
    AND NOT public.tenant_storage_ambiguous_v1(s.bucket_id,s.name,p_org)
  ORDER BY s.bucket_id, s.name LIMIT p_limit;
$$;

CREATE FUNCTION public.tenant_storage_orphan_scan_v1(p_organization_id UUID, p_limit INTEGER DEFAULT 500)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE v_count INTEGER;
BEGIN
  IF p_organization_id IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 5000 THEN
    RAISE EXCEPTION 'invalid_storage_scan' USING ERRCODE = '22023';
  END IF;
  PERFORM FROM public.organization_lifecycle WHERE organization_id = p_organization_id
    AND status = 'closed' AND organization_id NOT IN (public.marketplace_system_org_id_v1(),'00000000-0000-0000-0000-000000000000') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant_not_closed' USING ERRCODE = '22023'; END IF;
  WITH page AS MATERIALIZED (
    SELECT * FROM public.tenant_storage_unclassified_v1(p_organization_id, p_limit)
  ), quarantine AS (
    INSERT INTO public.storage_object_ambiguity_v1(bucket_id,object_name,organization_id,source_table,source_id)
    SELECT p.bucket_id,p.object_name,org,'storage.objects',p.object_id
      FROM page p CROSS JOIN LATERAL unnest(ARRAY[p_organization_id,p.owner_id]) org
      WHERE p.unsafe AND org IS NOT NULL
      ON CONFLICT DO NOTHING
  ), registered AS (
    INSERT INTO public.storage_object_ownership_v1(bucket_id,object_name,organization_id,source_table,source_id)
    SELECT bucket_id,object_name,p_organization_id,'storage.objects',object_id
      FROM page WHERE NOT unsafe ON CONFLICT DO NOTHING
  )
  SELECT count(*) INTO v_count FROM page;
  UPDATE public.tenant_storage_requests_v1
     SET scan_complete = NOT EXISTS (SELECT FROM public.tenant_storage_unclassified_v1(p_organization_id,1))
   WHERE organization_id = p_organization_id;
  RETURN v_count;
END; $$;
-- Check tenant and unscoped holds since registration can mask earlier sources.
CREATE FUNCTION public.tenant_storage_clear_v1(p_org UUID)
RETURNS BOOLEAN LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF to_regprocedure('public.tenant_assert_erasure_unheld_v1(uuid)') IS NULL OR
     to_regclass('public.retention_legal_holds') IS NULL OR
     to_regprocedure('public.retention_is_held_v1(text,uuid,uuid,timestamptz)') IS NULL THEN RETURN FALSE; END IF;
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

CREATE FUNCTION public.tenant_storage_enqueue_v1(p_organization_id UUID, p_limit INTEGER DEFAULT 500)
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
  -- Preserve move protection during a hold or dependency outage without creating work.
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
    (organization_id,bucket_id,object_name,object_id,status,last_error)
  SELECT o.organization_id,o.bucket_id,o.object_name,s.id,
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

CREATE FUNCTION public.tenant_storage_dispatchable_v1(r public.tenant_storage_requests_v1)
RETURNS BOOLEAN LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$ SELECT r.scan_complete $$;

CREATE FUNCTION public.tenant_storage_claim_deletions_v1(p_limit INTEGER DEFAULT 100)
RETURNS TABLE(id UUID, organization_id UUID, bucket_id TEXT, object_name TEXT, attempts INTEGER, lease_token UUID)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid_storage_limit' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  WITH due AS (
    SELECT d.id FROM public.tenant_storage_deletion_ledger_v1 d
    JOIN public.tenant_storage_requests_v1 r ON r.organization_id = d.organization_id
    JOIN public.organization_lifecycle l ON l.organization_id = r.organization_id
    WHERE d.status IN ('pending','failed','processing') AND d.next_attempt_at <= v_now
      AND (d.lease_until IS NULL OR d.lease_until <= v_now)
      AND l.status = 'closed' AND l.changed_at = r.closed_at AND public.tenant_storage_dispatchable_v1(r)
      AND public.tenant_storage_clear_v1(r.organization_id)
    ORDER BY d.next_attempt_at,d.id LIMIT p_limit FOR UPDATE OF d SKIP LOCKED
  ), claimed AS (
    UPDATE public.tenant_storage_deletion_ledger_v1 d
       SET status = CASE WHEN d.attempts = 8 THEN 'dead' ELSE 'processing' END,
           attempts = LEAST(8,d.attempts + 1),
           last_error = CASE WHEN d.attempts = 8 THEN 'lease_expired' ELSE d.last_error END,
           lease_token = CASE WHEN d.attempts < 8 THEN gen_random_uuid() END,
           lease_until = CASE WHEN d.attempts < 8 THEN v_now + interval '2 minutes' END,
           next_attempt_at = v_now + interval '2 minutes', delete_authorized_at = NULL
      FROM due WHERE d.id = due.id RETURNING d.*
  )
  SELECT c.id,c.organization_id,c.bucket_id,c.object_name,c.attempts,c.lease_token
    FROM claimed c WHERE c.status = 'processing';
END; $$;
-- Recheck ownership after acquiring lifecycle and lease locks at both ends of a Storage request.
CREATE FUNCTION public.tenant_storage_lease_v1(p_id UUID, p_token UUID)
RETURNS public.tenant_storage_deletion_ledger_v1
LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
DECLARE d public.tenant_storage_deletion_ledger_v1; v_org UUID;
BEGIN
  SELECT l.organization_id INTO v_org FROM public.organization_lifecycle l
    JOIN public.tenant_storage_requests_v1 r ON r.organization_id = l.organization_id
    JOIN public.tenant_storage_deletion_ledger_v1 q ON q.organization_id = l.organization_id
   WHERE q.id = p_id AND q.lease_token = p_token AND l.status = 'closed'
     AND r.closed_at = l.changed_at AND public.tenant_storage_dispatchable_v1(r) FOR UPDATE OF l;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO d FROM public.tenant_storage_deletion_ledger_v1
    WHERE id = p_id AND status = 'processing' AND lease_token = p_token FOR UPDATE;
  IF NOT FOUND OR d.lease_until <= clock_timestamp() OR NOT public.tenant_storage_clear_v1(v_org)
    THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT FROM public.storage_object_ownership_v1 o
        WHERE (o.bucket_id,o.object_name,o.organization_id) = (d.bucket_id,d.object_name,v_org)
          AND (o.source_table <> 'storage.objects' OR o.source_id = d.object_id))
    OR NOT public.tenant_storage_exclusive_v1(v_org,d.bucket_id,d.object_name)
    OR EXISTS (SELECT FROM storage.objects s WHERE (s.bucket_id,s.name) = (d.bucket_id,d.object_name)
                 AND s.id IS DISTINCT FROM d.object_id) THEN
    UPDATE public.tenant_storage_deletion_ledger_v1 SET status = 'dead', last_error = 'ownership_changed',
      lease_token = NULL, lease_until = NULL, delete_authorized_at = NULL WHERE id = p_id;
    RETURN NULL;
  END IF;
  RETURN d;
END; $$;

CREATE FUNCTION public.tenant_storage_authorize_deletion_v1(p_id UUID, p_lease_token UUID)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE d public.tenant_storage_deletion_ledger_v1;
BEGIN
  d := public.tenant_storage_lease_v1(p_id,p_lease_token);
  IF d.id IS NULL OR d.delete_authorized_at IS NOT NULL THEN RETURN FALSE; END IF;
  -- Missing metadata cannot prove the backing store removed the bytes.
  IF NOT EXISTS (SELECT FROM storage.objects s WHERE (s.bucket_id,s.name) = (d.bucket_id,d.object_name)) THEN
    UPDATE public.tenant_storage_deletion_ledger_v1 SET status = 'dead', last_error = 'unverified_absence',
      lease_until = NULL, lease_token = NULL
      WHERE id = p_id AND lease_until > clock_timestamp();
    RETURN FALSE;
  END IF;
  UPDATE public.tenant_storage_deletion_ledger_v1 SET delete_authorized_at = clock_timestamp()
   WHERE id = p_id AND lease_until > clock_timestamp();
  RETURN FOUND;
END; $$;
-- Storage v1.70.3 awaits the single-object backend delete under these
-- locks. A bulk delete can acknowledge names despite per-key failures.
CREATE FUNCTION public.tenant_storage_guard_delete_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  v_token TEXT := NULLIF(current_setting('request.headers',TRUE),'')::jsonb->>'x-tenant-storage-lease';
  v_id UUID; v_orgs UUID[];
  d public.tenant_storage_deletion_ledger_v1;
BEGIN
  SELECT id INTO v_id FROM public.tenant_storage_deletion_ledger_v1
    WHERE (bucket_id,object_name) = (OLD.bucket_id,OLD.name);
  IF v_id IS NULL AND v_token IS NULL THEN
    -- Wait for a racing first enqueue before checking the request table.
    v_orgs := ARRAY(SELECT unnest(public.tenant_storage_path_tenants_v1(OLD.name))
      UNION ALL SELECT organization_id FROM public.storage_object_ownership_v1
        WHERE (bucket_id,object_name) = (OLD.bucket_id,OLD.name)
      UNION ALL SELECT organization_id FROM public.storage_object_ambiguity_v1
        WHERE bucket_hash = extensions.digest(OLD.bucket_id,'sha256') AND name_hash = extensions.digest(OLD.name,'sha256')
          AND (bucket_id,object_name) = (OLD.bucket_id,OLD.name));
    PERFORM FROM public.organization_lifecycle WHERE organization_id = ANY(v_orgs) ORDER BY organization_id FOR SHARE;
    IF NOT EXISTS (SELECT FROM public.tenant_storage_requests_v1 WHERE organization_id = ANY(v_orgs)) THEN RETURN OLD; END IF;
  ELSIF v_id IS NOT NULL AND current_setting('request.jwt.claim.role',TRUE) = 'service_role'
      AND current_setting('request.method',TRUE) = 'DELETE'
      AND current_setting('storage.operation',TRUE) = 'storage.object.delete'
      AND v_token ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
    d := public.tenant_storage_lease_v1(v_id,v_token::uuid);
    IF d.delete_authorized_at IS NOT NULL AND d.object_id = OLD.id
       AND (d.bucket_id,d.object_name) = (OLD.bucket_id,OLD.name)
       AND d.lease_until > clock_timestamp() THEN RETURN OLD; END IF;
  END IF;
  RAISE EXCEPTION 'storage_delete_permit_invalid' USING ERRCODE = '42501';
END; $$;
CREATE TRIGGER tenant_storage_guard_delete_v1 BEFORE DELETE ON storage.objects
  FOR EACH ROW EXECUTE FUNCTION public.tenant_storage_guard_delete_v1();

CREATE FUNCTION public.tenant_storage_record_deletion_v1(
  p_id UUID, p_lease_token UUID, p_success BOOLEAN, p_error TEXT DEFAULT NULL
) RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE d public.tenant_storage_deletion_ledger_v1;
BEGIN
  d := public.tenant_storage_lease_v1(p_id,p_lease_token);
  IF d.delete_authorized_at IS NULL OR p_success IS NULL THEN RETURN FALSE; END IF;
  IF p_success AND EXISTS (SELECT FROM storage.objects s
       WHERE (s.bucket_id,s.name) = (d.bucket_id,d.object_name)) THEN RETURN FALSE; END IF;
  UPDATE public.tenant_storage_deletion_ledger_v1
     SET status = CASE WHEN p_success THEN 'deleted' WHEN attempts = 8 THEN 'dead' ELSE 'failed' END,
         deleted_at = CASE WHEN p_success THEN clock_timestamp() END,
         lease_token = NULL, lease_until = NULL, delete_authorized_at = NULL,
         next_attempt_at = clock_timestamp() + make_interval(mins => LEAST(60,1 << attempts)),
         last_error = CASE WHEN NOT p_success THEN CASE WHEN p_error IN ('timeout','rate_limited','forbidden')
                            THEN p_error ELSE 'storage_delete_failed' END END
   WHERE id = p_id AND lease_until > clock_timestamp();
  RETURN FOUND;
END; $$;

CREATE FUNCTION public.tenant_storage_ready_v1(p_organization_id UUID)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  PERFORM FROM public.organization_lifecycle l JOIN public.tenant_storage_requests_v1 r USING (organization_id)
   WHERE l.organization_id = p_organization_id AND l.status = 'closed' AND l.changed_at = r.closed_at
     AND r.scan_complete FOR UPDATE OF l;
  IF NOT FOUND OR NOT public.tenant_storage_clear_v1(p_organization_id) THEN RETURN FALSE; END IF;
  -- Mixed exports belong to Track 2. Recheck its proof under its own locks on every call.
  IF to_regclass('public.platform_export_job_tenants') IS NOT NULL THEN
    IF to_regprocedure('public.platform_export_erasure_ready_v1(uuid)') IS NULL THEN RETURN FALSE; END IF;
    BEGIN
      IF public.platform_export_erasure_ready_v1(p_organization_id) IS NOT TRUE THEN RETURN FALSE; END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'platform_export_readiness_failed (%)', SQLSTATE;
      RETURN FALSE;
    END;
  END IF;
  RETURN NOT EXISTS (SELECT FROM public.storage_object_ambiguity_v1 WHERE organization_id = p_organization_id)
    AND NOT public.tenant_storage_reference_conflict_v1(p_organization_id,NULL,NULL)
    AND NOT EXISTS (SELECT FROM public.tenant_storage_unclassified_v1(p_organization_id,1))
    AND NOT EXISTS (
      SELECT FROM public.storage_object_ownership_v1 o
      FULL JOIN public.tenant_storage_deletion_ledger_v1 d USING (organization_id,bucket_id,object_name)
      LEFT JOIN storage.objects s ON (s.bucket_id,s.name) = (d.bucket_id,d.object_name)
      WHERE COALESCE(o.organization_id,d.organization_id) = p_organization_id
        AND (d.status IS DISTINCT FROM 'deleted' OR o.organization_id IS NULL
          OR s.id IS NOT NULL
          OR NOT public.tenant_storage_exclusive_v1(p_organization_id,d.bucket_id,d.object_name,d.status = 'deleted')));
END; $$;
-- PostgREST exposes only api. The lifecycle helpers stay SQL-only.
CREATE FUNCTION api.tenant_storage_claim_deletions_v1(p_limit INTEGER DEFAULT 100)
RETURNS TABLE(id UUID, organization_id UUID, bucket_id TEXT, object_name TEXT, attempts INTEGER, lease_token UUID)
LANGUAGE sql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT * FROM public.tenant_storage_claim_deletions_v1(p_limit);
$$;
CREATE FUNCTION api.tenant_storage_authorize_deletion_v1(p_id UUID, p_lease_token UUID)
RETURNS BOOLEAN LANGUAGE sql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT public.tenant_storage_authorize_deletion_v1(p_id,p_lease_token);
$$;
CREATE FUNCTION api.tenant_storage_record_deletion_v1(
  p_id UUID, p_lease_token UUID, p_success BOOLEAN, p_error TEXT DEFAULT NULL
) RETURNS BOOLEAN LANGUAGE sql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT public.tenant_storage_record_deletion_v1(p_id,p_lease_token,p_success,p_error);
$$;

REVOKE ALL ON FUNCTION public.tenant_storage_path_tenants_v1(TEXT), public.tenant_storage_guard_write_v1(),
  public.tenant_storage_ambiguous_v1(TEXT,TEXT,UUID), public.tenant_storage_path_safe_v1(UUID,TEXT,TEXT),
  public.tenant_storage_reference_conflict_v1(UUID,TEXT,TEXT), public.tenant_storage_exclusive_v1(UUID,TEXT,TEXT,BOOLEAN),
  public.tenant_storage_unclassified_v1(UUID,INTEGER), public.tenant_storage_clear_v1(UUID),
  public.tenant_storage_dispatchable_v1(public.tenant_storage_requests_v1),
  public.tenant_storage_reconcile_driver_v1(UUID), public.tenant_storage_guard_approval_v1(),
  public.tenant_storage_lease_v1(UUID,UUID), public.tenant_storage_guard_delete_v1()
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
REVOKE ALL ON FUNCTION public.tenant_storage_enqueue_v1(UUID,INTEGER),
  public.tenant_storage_orphan_scan_v1(UUID,INTEGER), public.tenant_storage_ready_v1(UUID),
  public.tenant_storage_claim_deletions_v1(INTEGER), public.tenant_storage_authorize_deletion_v1(UUID,UUID),
  public.tenant_storage_record_deletion_v1(UUID,UUID,BOOLEAN,TEXT),
  api.tenant_storage_claim_deletions_v1(INTEGER), api.tenant_storage_authorize_deletion_v1(UUID,UUID),
  api.tenant_storage_record_deletion_v1(UUID,UUID,BOOLEAN,TEXT)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.tenant_storage_enqueue_v1(UUID,INTEGER),
  public.tenant_storage_orphan_scan_v1(UUID,INTEGER), public.tenant_storage_ready_v1(UUID),
  public.tenant_storage_claim_deletions_v1(INTEGER), public.tenant_storage_authorize_deletion_v1(UUID,UUID),
  public.tenant_storage_record_deletion_v1(UUID,UUID,BOOLEAN,TEXT),
  api.tenant_storage_claim_deletions_v1(INTEGER), api.tenant_storage_authorize_deletion_v1(UUID,UUID),
  api.tenant_storage_record_deletion_v1(UUID,UUID,BOOLEAN,TEXT) TO service_role;
COMMIT;
