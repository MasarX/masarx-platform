BEGIN;
SET LOCAL lock_timeout = '10s';

-- The router and approval guard must agree on every UUID spelling PostgreSQL
-- accepts, even for legacy request paths with no manifest or trailing file.
CREATE FUNCTION public.tenant_storage_driver_request_id_v1(p_name TEXT)
RETURNS UUID LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT CASE WHEN pg_input_is_valid(split_part(p_name,'/',2),'uuid') THEN split_part(p_name,'/',2)::uuid END;
$$;

CREATE OR REPLACE FUNCTION public.tenant_storage_path_tenants_v1(p_name TEXT)
RETURNS UUID[] LANGUAGE plpgsql STABLE SET search_path TO pg_catalog, pg_temp AS $$
DECLARE prefix TEXT := split_part(p_name,'/',1); part TEXT := split_part(p_name,'/',2);
BEGIN
  IF prefix = 'driver-applications' THEN
    RETURN COALESCE((SELECT ARRAY[r.approved_organization_id,r.requested_organization_id]
      FROM public.marketplace_participant_requests r WHERE r.id = public.tenant_storage_driver_request_id_v1(p_name)),'{}');
  END IF;
  IF prefix = 'bundles' THEN prefix := part; END IF;
  RETURN ARRAY[CASE WHEN pg_input_is_valid(prefix,'uuid') THEN prefix::uuid END];
END; $$;

CREATE OR REPLACE FUNCTION public.tenant_storage_guard_approval_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE owners UUID[] := ARRAY[OLD.approved_organization_id,OLD.requested_organization_id,NEW.approved_organization_id,NEW.requested_organization_id];
BEGIN
  -- Serialize approval with enqueue and in-flight removal on the same lifecycle rows.
  PERFORM FROM public.organization_lifecycle WHERE organization_id = ANY(owners) ORDER BY organization_id FOR SHARE;
  IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') OR
    (EXISTS (SELECT FROM public.tenant_storage_requests_v1 WHERE organization_id = ANY(owners)) AND (
      EXISTS (SELECT FROM public.driver_application_document_attempts WHERE request_id = NEW.id) OR
      EXISTS (SELECT FROM storage.objects WHERE name ILIKE 'driver-applications/%'
              AND public.tenant_storage_driver_request_id_v1(name) = NEW.id) OR
      EXISTS (SELECT FROM public.storage_object_ownership_v1 WHERE object_name ILIKE 'driver-applications/%'
              AND public.tenant_storage_driver_request_id_v1(object_name) = NEW.id))) THEN
    RAISE EXCEPTION 'storage_path_reserved_for_erasure' USING ERRCODE = '42501';
  END IF;
  PERFORM public.tenant_storage_reconcile_driver_v1(NEW.id);
  RETURN NEW;
END; $$;

CREATE OR REPLACE FUNCTION public.tenant_storage_guard_write_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  tenants UUID[]; v_name TEXT; v_owner UUID; v_subject UUID;
  v_source TEXT; v_source_id UUID; v_old_owner UUID; v_old_bucket TEXT; v_old_name TEXT;
BEGIN
  -- A lifecycle lock cannot refresh a transaction-wide snapshot after enqueue.
  IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN
    RAISE EXCEPTION 'storage_path_reserved_for_erasure' USING ERRCODE = '42501';
  END IF;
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
             || ARRAY[v_owner,v_old_owner,v_subject]
             -- Legacy names may have no owner or tenant prefix. Include every
             -- quarantined tenant before taking the ordered first-enqueue locks.
             || ARRAY(
               SELECT a.organization_id
               FROM (VALUES (NEW.bucket_id,v_name),(v_old_bucket,v_old_name)) AS path(bucket,name)
               JOIN public.storage_object_ambiguity_v1 a
                 ON a.bucket_hash = extensions.digest(path.bucket,'sha256')
                AND a.name_hash = extensions.digest(path.name,'sha256')
                AND (a.bucket_id,a.object_name) = (path.bucket,path.name)
             );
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

CREATE OR REPLACE FUNCTION public.tenant_storage_guard_delete_v1()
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
    IF current_setting('transaction_isolation') IN ('read committed','read uncommitted')
       AND NOT EXISTS (SELECT FROM public.tenant_storage_requests_v1 WHERE organization_id = ANY(v_orgs)) THEN
      RETURN OLD;
    END IF;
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

REVOKE ALL ON FUNCTION public.tenant_storage_driver_request_id_v1(TEXT), public.tenant_storage_path_tenants_v1(TEXT),
  public.tenant_storage_guard_approval_v1(), public.tenant_storage_guard_write_v1(), public.tenant_storage_guard_delete_v1()
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor, edge_api_caller_role;
GRANT EXECUTE ON FUNCTION public.tenant_storage_driver_request_id_v1(TEXT), public.tenant_storage_path_tenants_v1(TEXT),
  public.tenant_storage_guard_approval_v1(), public.tenant_storage_guard_write_v1(), public.tenant_storage_guard_delete_v1() TO postgres;
COMMIT;
