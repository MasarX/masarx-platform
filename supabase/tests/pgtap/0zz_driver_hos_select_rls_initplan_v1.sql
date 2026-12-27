-- Focused pgTAP isolation and InitPlan verification for
-- driver_hours_of_service_select_policy on public.driver_hours_of_service.
--
-- Verifies:
--   1. Catalog policy definition wraps auth.uid() in (SELECT auth.uid()) and
--      replaces the correlated EXISTS membership check with an InitPlan scalar
--      lookup backed by driver_profiles_unique_org_user and
--      idx_driver_hos_org_driver_start.
--   2. EXPLAIN (ANALYZE, VERBOSE, FORMAT JSON) for an authenticated driver
--      evaluates the driver_profiles InitPlan at most once and emits zero
--      correlated SubPlan nodes.
--   3. Multi-tenant and role isolation (driver self-read, same-org peer driver
--      denial, unprivileged tenant denial, fleet.read tenant manager, cross-org
--      denial, client-scope denial, unauthenticated denial, platform read).

SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(18);

CREATE OR REPLACE FUNCTION pg_temp.test_driver_hos_select_rls_initplan_v1()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $function$
DECLARE
  v_org1 UUID := '0fb00000-0000-0000-0000-000000000001'::uuid;
  v_org2 UUID := '0fb00000-0000-0000-0000-000000000002'::uuid;
  v_client1 UUID := '0fb00000-0000-0000-0000-000000000101'::uuid;

  v_fleet_mgr1 UUID := '0fb00000-0000-0000-0000-000000000401'::uuid;
  v_plain_user1 UUID := '0fb00000-0000-0000-0000-000000000402'::uuid;
  v_client_user1 UUID := '0fb00000-0000-0000-0000-000000000403'::uuid;
  v_platform_user UUID := '0fb00000-0000-0000-0000-000000000404'::uuid;

  v_driver_user1 UUID := '0fb00000-0000-0000-0000-000000000501'::uuid;
  v_driver_user2 UUID := '0fb00000-0000-0000-0000-000000000502'::uuid;
  v_driver_user3 UUID := '0fb00000-0000-0000-0000-000000000503'::uuid;

  v_dp1 UUID := '0fb00000-0000-0000-0000-000000000601'::uuid;
  v_dp2 UUID := '0fb00000-0000-0000-0000-000000000602'::uuid;
  v_dp3 UUID := '0fb00000-0000-0000-0000-000000000603'::uuid;

  v_seg1a UUID := '0fb00000-0000-0000-0000-000000000701'::uuid;
  v_seg1b UUID := '0fb00000-0000-0000-0000-000000000702'::uuid;
  v_seg2a UUID := '0fb00000-0000-0000-0000-000000000703'::uuid;
  v_seg2b UUID := '0fb00000-0000-0000-0000-000000000704'::uuid;
  v_seg3a UUID := '0fb00000-0000-0000-0000-000000000705'::uuid;
  v_seg3b UUID := '0fb00000-0000-0000-0000-000000000706'::uuid;

  v_fixture_ids UUID[];
  v_dp1_ids UUID[];
  v_dp2_ids UUID[];
  v_dp3_ids UUID[];

  v_policy_qual TEXT;
  v_policy_cmd TEXT;
  v_policy_roles NAME[];
  v_plan JSONB;
  v_subplan_count INTEGER;
  v_dp_initplan_count INTEGER;
BEGIN
  v_dp1_ids := ARRAY[v_seg1a, v_seg1b];
  v_dp2_ids := ARRAY[v_seg2a, v_seg2b];
  v_dp3_ids := ARRAY[v_seg3a, v_seg3b];
  v_fixture_ids := v_dp1_ids || v_dp2_ids || v_dp3_ids;

  SELECT p.qual, p.cmd, p.roles
    INTO v_policy_qual, v_policy_cmd, v_policy_roles
    FROM pg_policies p
   WHERE p.schemaname = 'public'
     AND p.tablename = 'driver_hours_of_service'
     AND p.policyname = 'driver_hours_of_service_select_policy';

  RETURN NEXT ok(
    v_policy_qual IS NOT NULL
      AND v_policy_cmd = 'SELECT'
      AND v_policy_roles @> ARRAY['authenticated', 'ui_rpc_executor']::name[]
      AND v_policy_roles <@ ARRAY['authenticated', 'ui_rpc_executor']::name[],
    'driver_hours_of_service_select_policy exists for SELECT to exactly authenticated and ui_rpc_executor'
  );

  RETURN NEXT ok(
    v_policy_qual ~* '\(\s*SELECT\s+auth\.uid\(\)'
      AND v_policy_qual !~* '=\s*auth\.uid\(\)',
    'policy wraps auth.uid() in a scalar SELECT InitPlan with no bare auth.uid() comparison'
  );

  RETURN NEXT ok(
    v_policy_qual ~* 'driver_id\s*=\s*\(\s*SELECT\s+dp\.id'
      AND v_policy_qual !~* '\bEXISTS\b',
    'policy replaces correlated EXISTS membership subquery with scalar driver_profiles InitPlan lookup'
  );

  RETURN NEXT ok(
    EXISTS (
      SELECT 1 FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename = 'driver_hours_of_service'
         AND indexname = 'idx_driver_hos_org_driver_start'
    )
    AND EXISTS (
      SELECT 1 FROM pg_indexes
       WHERE schemaname = 'public'
         AND tablename = 'driver_profiles'
         AND indexname = 'driver_profiles_unique_org_user'
    ),
    'backing indexes idx_driver_hos_org_driver_start and driver_profiles_unique_org_user exist'
  );

  -- Seed isolated multi-tenant fixtures
  EXECUTE 'SET LOCAL ROLE postgres';

  INSERT INTO public.organizations (id, name, slug)
  VALUES
    (v_org1, 'HOS InitPlan Org 1', 'hos-ip-org-' || right(replace(v_org1::text, '-', ''), 12)),
    (v_org2, 'HOS InitPlan Org 2', 'hos-ip-org-' || right(replace(v_org2::text, '-', ''), 12));

  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES
    (v_client1, v_org1, 'HOS InitPlan Client 1', 'hos-ip-client-' || right(replace(v_client1::text, '-', ''), 12), 'active');

  INSERT INTO public.users (id, organization_id, email, full_name, status, access_scope_type, access_scope_id)
  VALUES
    (v_fleet_mgr1,    v_org1, 'hos-ip-fm1-' || left(v_fleet_mgr1::text, 8) || '@example.test',    'HOS Fleet Mgr 1',   'active', 'tenant',   NULL),
    (v_plain_user1,   v_org1, 'hos-ip-pu1-' || left(v_plain_user1::text, 8) || '@example.test',   'HOS Plain User 1',  'active', 'tenant',   NULL),
    (v_client_user1,  v_org1, 'hos-ip-cu1-' || left(v_client_user1::text, 8) || '@example.test',  'HOS Client User 1', 'active', 'client',   v_client1),
    (v_platform_user, v_org1, 'hos-ip-pl1-' || left(v_platform_user::text, 8) || '@example.test', 'HOS Platform User', 'active', 'platform', NULL),
    (v_driver_user1,  v_org1, 'hos-ip-du1-' || left(v_driver_user1::text, 8) || '@example.test',  'HOS Driver 1',      'active', 'tenant',   NULL),
    (v_driver_user2,  v_org1, 'hos-ip-du2-' || left(v_driver_user2::text, 8) || '@example.test',  'HOS Driver 2',      'active', 'tenant',   NULL),
    (v_driver_user3,  v_org2, 'hos-ip-du3-' || left(v_driver_user3::text, 8) || '@example.test',  'HOS Driver 3',      'active', 'tenant',   NULL);

  INSERT INTO public.driver_profiles (id, organization_id, user_id, status)
  VALUES
    (v_dp1, v_org1, v_driver_user1, 'active'),
    (v_dp2, v_org1, v_driver_user2, 'active'),
    (v_dp3, v_org2, v_driver_user3, 'active');

  PERFORM public.provision_rbac_roles_from_templates_v1(v_org1, ARRAY['fleet_manager'], v_fleet_mgr1);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id, metadata)
  SELECT v_org1, v_fleet_mgr1, r.id, v_fleet_mgr1,
         jsonb_build_object('seed', TRUE, 'source', 'pgtap', 'template_key', r.key)
    FROM public.rbac_roles r
   WHERE r.organization_id = v_org1
     AND r.key = 'fleet_manager'
  ON CONFLICT DO NOTHING;

  INSERT INTO public.driver_hours_of_service (id, organization_id, driver_id, segment_start, duty_status)
  VALUES
    (v_seg1a, v_org1, v_dp1, now() - interval '4 hours', 'driving'),
    (v_seg1b, v_org1, v_dp1, now() - interval '2 hours', 'on_duty'),
    (v_seg2a, v_org1, v_dp2, now() - interval '3 hours', 'driving'),
    (v_seg2b, v_org1, v_dp2, now() - interval '1 hour',  'off_duty'),
    (v_seg3a, v_org2, v_dp3, now() - interval '5 hours', 'driving'),
    (v_seg3b, v_org2, v_dp3, now() - interval '2 hours', 'sleeper');

  -- 1. Driver 1 (org1, no fleet.read): plan verification + self-read isolation
  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claim.sub', v_driver_user1::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', v_driver_user1::text)::text, true);

  EXECUTE $q$
    EXPLAIN (ANALYZE, VERBOSE, FORMAT JSON)
    SELECT id, driver_id, segment_start
      FROM public.driver_hours_of_service
  $q$ INTO v_plan;

  SELECT count(*)::int
    INTO v_subplan_count
    FROM jsonb_path_query(v_plan, 'strict $.**') AS n(node)
   WHERE node->>'Parent Relationship' = 'SubPlan';

  RETURN NEXT is(
    v_subplan_count,
    0,
    'driver self-read plan has zero correlated SubPlan nodes'
  );

  SELECT count(*)::int
    INTO v_dp_initplan_count
    FROM jsonb_path_query(v_plan, 'strict $.**') AS n(node)
   WHERE node->>'Parent Relationship' = 'InitPlan'
     AND COALESCE((node->>'Actual Loops')::numeric, 0) <= 1
     AND node::text LIKE '%driver_profiles%';

  RETURN NEXT ok(
    v_dp_initplan_count >= 1,
    'driver self-read plan evaluates driver_profiles lookup as a once-per-statement InitPlan'
  );

  RETURN NEXT is(
    (SELECT count(*)::int FROM public.driver_hours_of_service WHERE id = ANY(v_fixture_ids)),
    2,
    'driver1 sees exactly its own 2 HOS segments'
  );

  RETURN NEXT is(
    (SELECT count(*)::int FROM public.driver_hours_of_service WHERE id = ANY(v_dp2_ids)),
    0,
    'driver1 cannot see same-org peer driver2 HOS segments'
  );

  RETURN NEXT is(
    (SELECT count(*)::int FROM public.driver_hours_of_service WHERE id = ANY(v_dp3_ids)),
    0,
    'driver1 cannot see cross-org driver3 HOS segments'
  );

  -- 2. Driver 2 (org1, no fleet.read): sees only own 2 segments
  PERFORM set_config('request.jwt.claim.sub', v_driver_user2::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', v_driver_user2::text)::text, true);

  RETURN NEXT is(
    (SELECT count(*)::int FROM public.driver_hours_of_service WHERE id = ANY(v_fixture_ids)),
    2,
    'driver2 sees exactly its own 2 HOS segments'
  );

  RETURN NEXT is(
    (SELECT count(*)::int FROM public.driver_hours_of_service WHERE id = ANY(v_dp1_ids)),
    0,
    'driver2 cannot see same-org peer driver1 HOS segments'
  );

  -- 3. Unprivileged tenant user (org1, no driver profile, no fleet.read): 0 rows
  PERFORM set_config('request.jwt.claim.sub', v_plain_user1::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', v_plain_user1::text)::text, true);

  RETURN NEXT is(
    (SELECT count(*)::int FROM public.driver_hours_of_service WHERE id = ANY(v_fixture_ids)),
    0,
    'unprivileged tenant user without driver profile or fleet.read sees 0 HOS segments'
  );

  -- 4. Fleet manager (org1, fleet.read): sees all 4 org1 rows and 0 org2 rows
  PERFORM set_config('request.jwt.claim.sub', v_fleet_mgr1::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', v_fleet_mgr1::text)::text, true);

  RETURN NEXT is(
    (SELECT count(*)::int FROM public.driver_hours_of_service WHERE organization_id = v_org1 AND id = ANY(v_fixture_ids)),
    4,
    'tenant fleet_manager (fleet.read) sees all 4 org1 HOS segments'
  );

  RETURN NEXT is(
    (SELECT count(*)::int FROM public.driver_hours_of_service WHERE organization_id = v_org2 AND id = ANY(v_fixture_ids)),
    0,
    'tenant fleet_manager (fleet.read) cannot see cross-org org2 HOS segments'
  );

  -- 5. Cross-org driver (org2): sees only org2 rows and 0 org1 rows
  PERFORM set_config('request.jwt.claim.sub', v_driver_user3::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', v_driver_user3::text)::text, true);

  RETURN NEXT is(
    (SELECT count(*)::int FROM public.driver_hours_of_service WHERE id = ANY(v_fixture_ids)),
    2,
    'org2 driver3 sees only its own 2 org2 HOS segments'
  );

  -- 6. Client-scoped user (org1): 0 rows
  PERFORM set_config('request.jwt.claim.sub', v_client_user1::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', v_client_user1::text)::text, true);

  RETURN NEXT is(
    (SELECT count(*)::int FROM public.driver_hours_of_service WHERE id = ANY(v_fixture_ids)),
    0,
    'client-scoped user sees 0 HOS segments'
  );

  -- 7. Unauthenticated caller (NULL auth.uid()): 0 rows
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'authenticated')::text, true);

  RETURN NEXT is(
    (SELECT count(*)::int FROM public.driver_hours_of_service WHERE id = ANY(v_fixture_ids)),
    0,
    'unauthenticated caller with NULL auth.uid() sees 0 HOS segments'
  );

  -- 8. Platform user: sees all 6 fixture segments across both organizations
  PERFORM set_config('request.jwt.claim.sub', v_platform_user::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', v_platform_user::text)::text, true);

  RETURN NEXT is(
    (SELECT count(*)::int FROM public.driver_hours_of_service WHERE id = ANY(v_fixture_ids)),
    6,
    'platform user sees HOS segments across all organizations'
  );

  RETURN;
END;
$function$;

SELECT * FROM pg_temp.test_driver_hos_select_rls_initplan_v1();

SELECT * FROM finish();

ROLLBACK;
