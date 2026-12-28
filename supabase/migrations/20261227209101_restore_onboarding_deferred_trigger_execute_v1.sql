-- The organizations constraint trigger evaluates its WHEN predicate with the
-- rights of the row writer. Keep the read-only timing predicate executable for
-- both client roles so direct staff writes do not fail with 42501.
BEGIN;
SET LOCAL lock_timeout = '30s';

GRANT EXECUTE ON FUNCTION public.organization_onboarding_deferred_v1() TO anon, authenticated;

COMMIT;
