BEGIN;
SET LOCAL lock_timeout = '10s';

-- Remove only the erasure exceptions. Keep ordinary own-tenant reads
-- and the shared font and global asset namespaces unchanged.
DROP POLICY tenant_erase_select ON storage.objects;
DROP POLICY tenant_erase_delete ON storage.objects;
ALTER POLICY fieldops_evidence_authenticated_read_restrictive ON storage.objects USING (
  bucket_id <> 'fieldops-evidence'
  OR name LIKE (public.current_user_org_id())::text || '/%');
ALTER POLICY objects_authenticated_restrict_labels ON storage.objects USING (
  bucket_id NOT IN ('labels','label-render-assets')
  OR (bucket_id = 'label-render-assets' AND (
    name LIKE (public.current_user_org_id())::text || '/designer/%' OR name LIKE 'fonts/%' OR name LIKE 'global/%')));
REVOKE ALL ON FUNCTION public.tenant_files_to_erase_v1()
  FROM PUBLIC, anon, authenticated, ui_rpc_executor, service_role;
COMMIT;
