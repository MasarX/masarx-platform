-- Optimize driver_hours_of_service_select_policy for once-per-statement InitPlan
-- evaluation and index-backed driver_id lookup.
--
-- Previously, driver self-reads evaluated a correlated EXISTS subquery against
-- public.driver_profiles with an unwrapped auth.uid() call per candidate row,
-- and repeated organization_id = (SELECT public.current_user_org_id()) across
-- two OR branches.
--
-- public.driver_profiles enforces UNIQUE (organization_id, user_id)
-- (driver_profiles_unique_org_user), and public.driver_hours_of_service indexes
-- (organization_id, driver_id, segment_start DESC)
-- (idx_driver_hos_org_driver_start) and (driver_id)
-- (idx_driver_hours_of_service_driver_id). Replacing the correlated membership
-- EXISTS with a scalar InitPlan lookup wrapping (SELECT auth.uid()) and
-- factoring the shared organization_id = (SELECT public.current_user_org_id())
-- predicate preserves exact access semantics while allowing once-per-statement
-- InitPlan evaluation and index-backed driver reads.
--
-- Policy scope: ALTER POLICY driver_hours_of_service_select_policy ON
-- public.driver_hours_of_service (FOR SELECT TO authenticated, USING only).
-- No grants, roles, commands, or WITH CHECK clauses are changed.
-- Rollback-safe: the previous release works identically with either definition.

BEGIN;
SET LOCAL lock_timeout = '30s';

ALTER POLICY driver_hours_of_service_select_policy
  ON public.driver_hours_of_service
  USING (
    (SELECT public.is_platform_user())
    OR (
      organization_id = (SELECT public.current_user_org_id())
      AND (
        driver_id = (
          SELECT dp.id
          FROM public.driver_profiles dp
          WHERE dp.organization_id = (SELECT public.current_user_org_id())
            AND dp.user_id = (SELECT auth.uid())
        )
        OR (
          (SELECT public.current_user_scope_type()) = 'tenant'::text
          AND (SELECT public.user_has_permission_v1('fleet.read'::text, (SELECT public.current_user_org_id())))
        )
      )
    )
  );

COMMIT;
