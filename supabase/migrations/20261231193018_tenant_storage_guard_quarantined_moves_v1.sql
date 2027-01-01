BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.tenant_storage_guard_write_v1()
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
REVOKE ALL ON FUNCTION public.tenant_storage_guard_write_v1()
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor, edge_api_caller_role;
GRANT EXECUTE ON FUNCTION public.tenant_storage_guard_write_v1() TO postgres;
COMMIT;
