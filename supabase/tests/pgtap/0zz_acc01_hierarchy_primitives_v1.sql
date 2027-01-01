-- ACC-01 part 1: multi-organization membership and hierarchy security contract.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(43);

SELECT ok(to_regclass('public.organization_memberships') IS NOT NULL, 'organization memberships table exists');
SELECT ok(to_regclass('public.hierarchy_nodes') IS NOT NULL, 'hierarchy nodes table exists');
SELECT ok(to_regclass('public.hierarchy_edges') IS NOT NULL, 'hierarchy parent-edge table exists');
SELECT ok(to_regclass('public.hierarchy_closure') IS NOT NULL, 'hierarchy closure table exists');
SELECT ok(to_regprocedure('public.is_in_scope_v1(uuid,uuid)') IS NOT NULL, 'is_in_scope_v1 scope predicate exists');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.organization_memberships'::regclass), 'membership RLS is enabled');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.hierarchy_nodes'::regclass), 'node RLS is enabled');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.hierarchy_edges'::regclass), 'edge RLS is enabled');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.hierarchy_closure'::regclass), 'closure RLS is enabled');
SELECT ok(NOT has_table_privilege('anon', 'public.organization_memberships', 'SELECT')
          AND NOT has_table_privilege('anon', 'public.hierarchy_nodes', 'INSERT'),
          'anonymous users have no hierarchy privileges');
SELECT ok(NOT has_table_privilege('ui_rpc_executor', 'public.hierarchy_edges', 'SELECT,INSERT,UPDATE,DELETE')
          AND NOT has_function_privilege('ui_rpc_executor', 'public.is_in_scope_v1(uuid,uuid)', 'EXECUTE')
          AND NOT has_table_privilege('authenticated', 'public.hierarchy_closure', 'INSERT,UPDATE,DELETE'),
          'unregistered executor access and direct closure writes are denied');

DO $fixture$
DECLARE
  a UUID := '8a7b1c0d-1111-4111-8111-111111111111';
  b UUID := '8a7b1c0d-2222-4222-8222-222222222222';
  ua UUID := '8a7b1c0d-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  ub UUID := '8a7b1c0d-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
BEGIN
  INSERT INTO public.organizations (id, name, slug) VALUES
    (a, 'ACC01 Org A', 'acc01-org-a'), (b, 'ACC01 Org B', 'acc01-org-b')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  VALUES
    (ua, a, 'acc01-a@example.test', 'ACC01 A', 'ops_admin', 'active', 'tenant', NULL),
    (ub, b, 'acc01-b@example.test', 'ACC01 B', 'ops_admin', 'active', 'tenant', NULL)
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.organization_memberships (organization_id, user_id, role_key, metadata)
  VALUES (a, ua, 'owner', jsonb_build_object('source', 'pgtap')),
         (b, ub, 'member', jsonb_build_object('source', 'pgtap'))
  ON CONFLICT (organization_id, user_id) DO UPDATE SET role_key = EXCLUDED.role_key, is_active = TRUE;
  INSERT INTO public.hierarchy_nodes (id, organization_id, node_type, node_key, label_en, label_ar, source_table, source_id, metadata)
  -- Stable IDs keep the boundary assertions independent of RLS visibility.
  VALUES
    ('8a7b1c0d-3010-4310-8310-300000000010', a, 'org', 'acc01-org-a', 'Org A', 'المنظمة أ', 'organizations', a, '{}'),
    ('8a7b1c0d-3011-4311-8311-300000000011', b, 'org', 'acc01-org-b', 'Org B', 'المنظمة ب', 'organizations', b, '{}'),
    ('8a7b1c0d-3001-4301-8301-300000000001', a, 'region', 'acc01-region-a', 'Region A', 'المنطقة أ', NULL, NULL, '{}'),
    ('8a7b1c0d-3002-4302-8302-300000000002', b, 'region', 'acc01-region-b', 'Region B', 'المنطقة ب', NULL, NULL, '{}'),
    ('8a7b1c0d-3003-4303-8303-300000000003', a, 'branch', 'acc01-branch-a', 'Branch A', 'الفرع أ', NULL, NULL, '{}'),
    ('8a7b1c0d-3004-4304-8304-300000000004', b, 'branch', 'acc01-branch-b', 'Branch B', 'الفرع ب', NULL, NULL, '{}'),
    ('8a7b1c0d-3005-4305-8305-300000000005', a, 'user', ua::text, 'ACC01 A', 'ACC01 A', 'users', ua, '{}'),
    ('8a7b1c0d-3006-4306-8306-300000000006', b, 'user', ub::text, 'ACC01 B', 'ACC01 B', 'users', ub, '{}')
  ON CONFLICT DO NOTHING;
  INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id)
  SELECT p.id, c.id FROM public.hierarchy_nodes p JOIN public.hierarchy_nodes c
    ON (p.node_type, p.organization_id, c.node_type, c.organization_id, p.node_key, c.node_key) IN
       (('org', a, 'region', a, 'acc01-org-a', 'acc01-region-a'),
        ('org', b, 'region', b, 'acc01-org-b', 'acc01-region-b'),
        ('region', a, 'branch', a, 'acc01-region-a', 'acc01-branch-a'),
        ('region', b, 'branch', b, 'acc01-region-b', 'acc01-branch-b'),
        ('branch', a, 'user', a, 'acc01-branch-a', ua::text),
        ('branch', b, 'user', b, 'acc01-branch-b', ub::text))
  ON CONFLICT DO NOTHING;
  INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id)
  SELECT p.id, o.id FROM public.hierarchy_nodes p CROSS JOIN public.hierarchy_nodes o
  WHERE p.node_type = 'platform' AND o.node_type = 'org' AND o.organization_id IN (a, b);
END;
$fixture$;

SELECT ok((SELECT count(*) FROM public.hierarchy_closure c JOIN public.hierarchy_nodes p ON p.id = c.ancestor_node_id
           JOIN public.hierarchy_nodes d ON d.id = c.descendant_node_id
           WHERE p.node_key = 'acc01-region-a' AND d.node_key = '8a7b1c0d-aaaa-4aaa-8aaa-aaaaaaaaaaaa' AND c.depth = 2) = 1,
          'closure stores transitive region-to-user reachability');

-- Check the rows as the fixture owner before applying RLS. Never resolve a
-- forbidden endpoint by looking it up through the caller's filtered nodes.
SELECT is((SELECT count(*) FROM public.hierarchy_edges
           WHERE parent_node_id = (SELECT id FROM public.hierarchy_nodes WHERE node_type = 'platform')
             AND child_node_id = '8a7b1c0d-3011-4311-8311-300000000011'), 1::bigint, 'platform to B edge exists');
SELECT ok((SELECT e.parent_scope = p.edge_scope AND e.child_scope = c.edge_scope
           FROM public.hierarchy_edges e JOIN public.hierarchy_nodes p ON p.id = e.parent_node_id
           JOIN public.hierarchy_nodes c ON c.id = e.child_node_id
           WHERE p.node_type = 'platform' AND c.id = '8a7b1c0d-3011-4311-8311-300000000011'),
          'platform links have two non-null scope keys even though the root has no tenant');
SELECT is((SELECT count(*) FROM public.hierarchy_closure
           WHERE ancestor_node_id = (SELECT id FROM public.hierarchy_nodes WHERE node_type = 'platform')
             AND descendant_node_id IN ('8a7b1c0d-3011-4311-8311-300000000011', '8a7b1c0d-3006-4306-8306-300000000006')),
          2::bigint, 'both direct and transitive platform paths into B exist');
SELECT is((SELECT count(*) FROM public.hierarchy_edges
           WHERE parent_node_id = '8a7b1c0d-3011-4311-8311-300000000011'
             AND child_node_id = '8a7b1c0d-3002-4302-8302-300000000002'),
          1::bigint, 'the sibling region edge in B exists');
SELECT throws_ok(
  $$UPDATE public.hierarchy_nodes SET organization_id = '8a7b1c0d-1111-4111-8111-111111111111'
    WHERE id = '8a7b1c0d-3002-4302-8302-300000000002'$$,
  '23514', 'detach hierarchy node before changing organization or type',
  'a connected region cannot move across tenants behind the edge validator');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', '8a7b1c0d-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'role', 'authenticated')::text, true);
WITH edited AS (
  UPDATE public.hierarchy_edges SET parent_scope = 'forged', child_scope = 'forged', metadata = '{"verified":true}'
  WHERE parent_node_id = '8a7b1c0d-3001-4301-8301-300000000001' AND child_node_id = '8a7b1c0d-3003-4303-8303-300000000003'
  RETURNING *
)
SELECT ok((SELECT e.parent_scope = p.edge_scope AND e.child_scope = c.edge_scope AND e.metadata = '{"verified":true}'::jsonb
           FROM edited e JOIN public.hierarchy_nodes p ON p.id = e.parent_node_id
           JOIN public.hierarchy_nodes c ON c.id = e.child_node_id),
          'an owner can edit an edge but cannot supply either scope key');
SELECT ok(public.is_in_scope_v1((SELECT id FROM public.hierarchy_nodes WHERE node_key = 'acc01-branch-a'), '8a7b1c0d-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), 'user A is in branch A scope');
SELECT ok(NOT public.is_in_scope_v1('8a7b1c0d-3004-4304-8304-300000000004', '8a7b1c0d-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), 'user A is outside branch B scope');
SELECT is((SELECT count(*) FROM public.hierarchy_edges
           WHERE parent_node_id = (SELECT id FROM public.hierarchy_nodes WHERE node_type = 'platform')
             AND child_node_id = '8a7b1c0d-3010-4310-8310-300000000010'), 1::bigint, 'A sees platform to A edge');
SELECT is((SELECT count(*) FROM public.hierarchy_edges
           WHERE child_node_id = '8a7b1c0d-3011-4311-8311-300000000011'), 0::bigint, 'A cannot see platform to B edge');
SELECT is((SELECT count(*) FROM public.hierarchy_closure
           WHERE ancestor_node_id = (SELECT id FROM public.hierarchy_nodes WHERE node_type = 'platform')
             AND descendant_node_id = '8a7b1c0d-3005-4305-8305-300000000005' AND depth = 4),
          1::bigint, 'A sees its own transitive platform path');
SELECT is((SELECT count(*) FROM public.hierarchy_closure
           WHERE descendant_node_id IN ('8a7b1c0d-3011-4311-8311-300000000011', '8a7b1c0d-3006-4306-8306-300000000006')),
          0::bigint, 'A cannot see direct or transitive paths into B');
SELECT results_eq(
  $$SELECT child_node_id FROM api.hierarchy_edges
    WHERE child_node_id IN ('8a7b1c0d-3010-4310-8310-300000000010', '8a7b1c0d-3011-4311-8311-300000000011')$$,
  $$VALUES ('8a7b1c0d-3010-4310-8310-300000000010'::uuid)$$,
  'the API exposes only the platform edge into A');
SELECT results_eq(
  $$SELECT descendant_node_id FROM api.hierarchy_closure
    WHERE depth = 4 AND descendant_node_id IN ('8a7b1c0d-3005-4305-8305-300000000005', '8a7b1c0d-3006-4306-8306-300000000006')$$,
  $$VALUES ('8a7b1c0d-3005-4305-8305-300000000005'::uuid)$$,
  'the API exposes only the transitive platform path into A');
SELECT ok(NOT public.is_in_scope_v1('8a7b1c0d-3011-4311-8311-300000000011', '8a7b1c0d-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
          'A cannot substitute B as the scope subject');

-- A second membership gives A one direct path in B, not B's sibling subtree.
RESET ROLE;
INSERT INTO public.organization_memberships (organization_id, user_id)
VALUES ('8a7b1c0d-2222-4222-8222-222222222222', '8a7b1c0d-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
INSERT INTO public.hierarchy_nodes (id, organization_id, node_type, node_key, label_en, label_ar, source_table, source_id)
VALUES ('8a7b1c0d-3007-4307-8307-300000000007', '8a7b1c0d-2222-4222-8222-222222222222', 'user',
        '8a7b1c0d-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'ACC01 A', 'ACC01 A', 'users', '8a7b1c0d-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id)
VALUES ('8a7b1c0d-3011-4311-8311-300000000011', '8a7b1c0d-3007-4307-8307-300000000007');
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*) FROM public.hierarchy_edges WHERE child_node_id = '8a7b1c0d-3011-4311-8311-300000000011'),
          1::bigint, 'A now sees platform to B after joining B');
SELECT is((SELECT count(*) FROM public.hierarchy_closure WHERE depth = 2 AND descendant_node_id = '8a7b1c0d-3007-4307-8307-300000000007'),
          1::bigint, 'A sees the transitive platform path to its second membership');
SELECT is((SELECT count(*) FROM public.hierarchy_edges WHERE parent_node_id = '8a7b1c0d-3011-4311-8311-300000000011'
           AND child_node_id = '8a7b1c0d-3007-4307-8307-300000000007'), 1::bigint, 'A sees its direct edge in B');
SELECT is((SELECT count(*) FROM public.hierarchy_edges WHERE child_node_id = '8a7b1c0d-3002-4302-8302-300000000002'),
          0::bigint, 'A cannot see the sibling region edge in B');
SELECT is((SELECT count(*) FROM public.hierarchy_closure WHERE ancestor_node_id = '8a7b1c0d-3011-4311-8311-300000000011'
           AND descendant_node_id = '8a7b1c0d-3007-4307-8307-300000000007'), 1::bigint, 'A sees its direct path in B');
SELECT is((SELECT count(*) FROM public.hierarchy_closure WHERE descendant_node_id = '8a7b1c0d-3006-4306-8306-300000000006'),
          0::bigint, 'A cannot see sibling paths through B or platform');
SELECT ok(NOT has_function_privilege('authenticated', 'public.organization_membership_is_active_v1(uuid,uuid)', 'EXECUTE'),
          'authenticated callers cannot probe another user membership');
SELECT ok(public.is_in_scope_v1((SELECT id FROM public.hierarchy_nodes WHERE node_key = 'acc01-org-b'), '8a7b1c0d-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), 'user A can be a member of a second organization');
SELECT is((SELECT count(*)::integer FROM public.hierarchy_nodes WHERE node_key IN ('acc01-branch-a', 'acc01-branch-b')), 1, 'RLS hides the other tenant branch');
SELECT is((SELECT count(*)::integer FROM public.organization_memberships), 2, 'RLS exposes only user A memberships across organizations');
SELECT throws_ok(
  $$INSERT INTO public.hierarchy_nodes (organization_id, node_type, node_key, label_en, label_ar)
    VALUES ('8a7b1c0d-2222-4222-8222-222222222222', 'team', 'forged-team', 'Forged', 'مزور')$$,
  '42501', NULL, 'tenant owner cannot create a node in another organization');
SELECT throws_ok(
  $$INSERT INTO public.organization_memberships (organization_id, user_id, role_key)
    VALUES ('8a7b1c0d-2222-4222-8222-222222222222', '8a7b1c0d-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'owner')$$,
  '42501', NULL, 'tenant owner cannot grant a cross-organization membership');
SELECT throws_ok(
  $$INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id)
    VALUES ('8a7b1c0d-3003-4303-8303-300000000003', '8a7b1c0d-3006-4306-8306-300000000006')$$,
  '42501', NULL, 'cross-tenant parent edge is rejected');

-- Revoking a membership must immediately close its path even while the graph remains.
RESET ROLE;
UPDATE public.organization_memberships SET is_active = FALSE
WHERE organization_id = '8a7b1c0d-2222-4222-8222-222222222222' AND user_id = '8a7b1c0d-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*) FROM public.hierarchy_edges
           WHERE child_node_id IN ('8a7b1c0d-3011-4311-8311-300000000011', '8a7b1c0d-3007-4307-8307-300000000007')),
          0::bigint, 'A loses the platform and direct edges in B after revocation');
SELECT is((SELECT count(*) FROM public.hierarchy_closure WHERE descendant_node_id = '8a7b1c0d-3007-4307-8307-300000000007'),
          0::bigint, 'A loses all paths to its revoked membership');
SELECT is((SELECT count(*) FROM public.hierarchy_closure WHERE depth = 4 AND descendant_node_id = '8a7b1c0d-3005-4305-8305-300000000005'),
          1::bigint, 'A retains the platform path to its active membership');

RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
