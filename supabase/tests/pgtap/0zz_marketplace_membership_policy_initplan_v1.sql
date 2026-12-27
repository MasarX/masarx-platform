-- Focused catalog and isolation checks for the marketplace membership RLS initPlan.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT ok(
  (SELECT pg_get_expr(polqual, polrelid)
     FROM pg_policy
    WHERE polrelid = 'public.marketplace_participant_memberships'::regclass
      AND polname = 'marketplace_participant_memberships_read_policy')
    LIKE '%SELECT public.user_has_resource_capability_v1%'
    AND (SELECT pg_get_expr(polqual, polrelid)
           FROM pg_policy
          WHERE polrelid = 'public.marketplace_participant_memberships'::regclass
            AND polname = 'marketplace_participant_memberships_read_policy')
    NOT LIKE 'public.user_has_resource_capability_v1%',
  'membership capability predicate is wrapped as a scalar initPlan expression'
);

SELECT ok(
  (SELECT pg_get_expr(polqual, polrelid)
     FROM pg_policy
    WHERE polrelid = 'public.marketplace_participant_memberships'::regclass
      AND polname = 'marketplace_participant_memberships_read_policy')
    LIKE '%p.id = %participant_profile_id%'
    AND (SELECT pg_get_expr(polqual, polrelid)
           FROM pg_policy
          WHERE polrelid = 'public.marketplace_participant_memberships'::regclass
            AND polname = 'marketplace_participant_memberships_read_policy')
    LIKE '%marketplace_org_match_v1%'
    AND (SELECT pg_get_expr(polqual, polrelid)
           FROM pg_policy
          WHERE polrelid = 'public.marketplace_participant_memberships'::regclass
            AND polname = 'marketplace_participant_memberships_read_policy')
    LIKE '%EXISTS%'
  , 'membership policy retains the correlated profile and organization isolation guard'
);

SELECT is(
  (SELECT p.provolatile FROM pg_proc p
    WHERE p.oid = 'public.user_has_resource_capability_v1(text,text,text,uuid)'::regprocedure),
  's',
  'capability helper is STABLE before initPlan caching'
);

SELECT ok(
  EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = 'public.marketplace_participant_profiles'::regclass
       AND i.indisprimary
  ),
  'profile ownership lookup retains the existing primary-key index'
);

SELECT ok(
  has_table_privilege('authenticated', 'public.marketplace_participant_memberships', 'SELECT')
  AND NOT has_table_privilege('anon', 'public.marketplace_participant_memberships', 'SELECT'),
  'authenticated has the read grant while anon remains denied by default'
);

SELECT * FROM finish();
ROLLBACK;
