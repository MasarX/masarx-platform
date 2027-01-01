BEGIN;
SET LOCAL lock_timeout = '10s';

-- Authorization, the Storage trigger and acknowledgement all use this lock order.
CREATE OR REPLACE FUNCTION public.tenant_storage_lease_v1(p_id UUID, p_token UUID)
RETURNS public.tenant_storage_deletion_ledger_v1
LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
DECLARE d public.tenant_storage_deletion_ledger_v1; r public.tenant_storage_requests_v1; v_org UUID;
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
REVOKE ALL ON FUNCTION public.tenant_storage_lease_v1(UUID,UUID)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor, edge_api_caller_role;
GRANT EXECUTE ON FUNCTION public.tenant_storage_lease_v1(UUID,UUID) TO postgres;
COMMIT;
