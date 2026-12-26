-- Shared label images can only be written through label-designer-assets, and evidence only by organization accounts.
--
-- Three policies let any signed-in account write, replace and delete objects under <organization>/designer/ straight
-- through the storage service, past the permission and image content checks of label-designer-assets. No app writes
-- there directly and that function stores with the service key, so the policies go.
--
-- fieldops-evidence is written directly by the driver app and by the Console, both used by organization accounts.
-- Client and sender accounts have no upload there, so they lose the right to add objects.
BEGIN;
SET LOCAL lock_timeout = '10s';

DROP POLICY IF EXISTS label_designer_assets_insert ON storage.objects;
DROP POLICY IF EXISTS label_designer_assets_update ON storage.objects;
DROP POLICY IF EXISTS label_designer_assets_delete ON storage.objects;

ALTER POLICY fieldops_evidence_insert ON storage.objects
WITH CHECK (
  bucket_id = 'fieldops-evidence'
  AND owner = auth.uid()
  AND (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
  AND name LIKE (SELECT public.current_user_org_id())::text || '/%'
);

COMMIT;
