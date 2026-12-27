-- Bounded RLS planner optimization for marketplace memberships.
-- The capability lookup is request-stable and independent of the membership row.
-- Wrapping it in a scalar subquery lets PostgreSQL evaluate it once as an initPlan.
-- The profile ownership EXISTS remains correlated and continues to use the
-- marketplace_participant_profiles primary-key index plus the existing org guard.
BEGIN;

ALTER POLICY marketplace_participant_memberships_read_policy
  ON public.marketplace_participant_memberships
  USING (
    (SELECT public.user_has_resource_capability_v1('marketplace_participants', 'read'))
    AND EXISTS (
      SELECT 1
      FROM public.marketplace_participant_profiles AS p
      WHERE p.id = participant_profile_id
        AND public.marketplace_org_match_v1(p.organization_id)
    )
  );

COMMENT ON POLICY marketplace_participant_memberships_read_policy
  ON public.marketplace_participant_memberships IS
  'Authenticated membership reads cache the request-stable capability check as an initPlan; profile ownership remains an indexed PK lookup with the existing organization guard.';

COMMIT;
