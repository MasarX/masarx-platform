-- location_pings_select resolved auth.uid() again for every ping it checked. As (SELECT
-- auth.uid()) the caller is resolved once per statement. Who can read which row does not
-- change: the platform, organization and actor conditions, command and role stay.
-- Rollback-safe: only the USING expression changes.

BEGIN;
SET LOCAL lock_timeout = '30s';

ALTER POLICY location_pings_select ON public.location_pings USING (
  (SELECT public.is_platform_user())
  OR (
    organization_id = (SELECT public.current_user_org_id())
    AND actor_user_id = (SELECT auth.uid())
  )
);

COMMIT;
