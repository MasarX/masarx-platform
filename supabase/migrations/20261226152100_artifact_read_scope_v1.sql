-- Client, sender and driver accounts see only the artifact rows they uploaded.
--
-- artifacts and artifact_links hold the storage key, uploader and metadata of every file of the organization: delivery
-- evidence, identity documents, vehicle papers, imports. Their row policies checked the organization alone. No screen
-- reads these tables directly: proof of delivery, documents and imports go through functions that do their own checks,
-- so nothing linked to a shipment has to be opened here, where it would also bypass the evidence visibility settings.
-- Organization staff and platform accounts keep the access they have.
--
-- Effective grants: EXECUTE on the new function to authenticated, for the two row policies. Nothing else changes.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.current_user_reads_all_artifacts_v1()
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public.users u
     WHERE u.id = auth.uid()
       AND public.current_user_scope_type() IN ('tenant', 'organization', 'platform')
       AND u.user_type IS DISTINCT FROM 'driver'
  );
$function$;

REVOKE ALL ON FUNCTION public.current_user_reads_all_artifacts_v1() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.current_user_reads_all_artifacts_v1() TO authenticated;

ALTER POLICY artifacts_select ON public.artifacts
USING (
  (SELECT public.is_platform_user())
  OR (
    organization_id = (SELECT public.current_user_org_id())
    AND (
      (SELECT public.current_user_reads_all_artifacts_v1())
      OR created_by_user_id = (SELECT auth.uid())
    )
  )
);

-- The inner read of artifacts follows the policy above.
ALTER POLICY artifact_links_select ON public.artifact_links
USING (
  (SELECT public.is_platform_user())
  OR (
    organization_id = (SELECT public.current_user_org_id())
    AND (
      (SELECT public.current_user_reads_all_artifacts_v1())
      OR artifact_id IN (SELECT a.id FROM public.artifacts a WHERE a.created_by_user_id = (SELECT auth.uid()))
    )
  )
);

COMMIT;
