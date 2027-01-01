-- ACC-08 regression: the hierarchy scope RPC must never return a node that is
-- outside the authenticated user's closure, even though it is SECURITY DEFINER.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(13);

SELECT ok(to_regprocedure('public.hierarchy_scope_nodes_v1()') IS NOT NULL,
  'hierarchy scope RPC exists');
SELECT ok((SELECT prosecdef FROM pg_proc WHERE oid = 'public.hierarchy_scope_nodes_v1()'::regprocedure),
  'hierarchy scope RPC remains SECURITY DEFINER');
SELECT ok(has_function_privilege('authenticated', 'public.hierarchy_scope_nodes_v1()', 'EXECUTE'),
  'authenticated can execute hierarchy scope RPC');
SELECT ok(NOT has_function_privilege('anon', 'public.hierarchy_scope_nodes_v1()', 'EXECUTE'),
  'anonymous cannot execute hierarchy scope RPC');
SELECT ok(EXISTS (
  SELECT 1
    FROM jsonb_array_elements(public.resolve_settings_merged('ui_read_registry', public.get_root_scope_type_key_v1(), NULL)->'resources') r
   WHERE r->>'key' = 'hierarchy_nodes'
     AND r->>'relation' = 'public.hierarchy_scope_read_v1'
     AND r->>'capability_read' = 'organizations.read'
), 'live ui_read_registry exposes hierarchy_nodes');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.hierarchy_nodes'::regclass),
  'hierarchy node RLS remains enabled');

SELECT ok(has_table_privilege('ui_rpc_executor', 'public.hierarchy_scope_read_v1', 'SELECT')
  AND has_function_privilege('ui_rpc_executor', 'public.hierarchy_scope_rows_v1()', 'EXECUTE')
  AND NOT has_table_privilege('ui_rpc_executor', 'public.hierarchy_nodes', 'SELECT,INSERT,UPDATE,DELETE')
  AND NOT has_function_privilege('ui_rpc_executor', 'public.organization_membership_is_active_v1(uuid,uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.hierarchy_scope_rows_v1()', 'EXECUTE'),
  'registry reads only the scoped projection and preserves private helpers');

DO $fixture$
DECLARE
  org_id UUID := '8a7b1c0d-8810-4810-8810-881088108810';
  user_id UUID := '8a7b1c0d-8820-4820-8820-882088208820';
  visible_id UUID := '8a7b1c0d-8830-4830-8830-883088308830';
  hidden_id UUID := '8a7b1c0d-8840-4840-8840-884088408840';
  user_node_id UUID := '8a7b1c0d-8850-4850-8850-885088508850';
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (org_id, 'ACC08 scope org', 'acc08-scope-org')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  VALUES (user_id, org_id, 'acc08-scope@example.test', 'ACC08 Scope User', 'ops_admin', 'active', 'tenant', NULL)
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.organization_memberships (organization_id, user_id, role_key)
  VALUES (org_id, user_id, 'member');
  INSERT INTO public.hierarchy_nodes (id, organization_id, node_type, node_key, label_en, label_ar, metadata)
  VALUES
    (visible_id, org_id, 'branch', 'acc08-visible', 'Visible branch', 'فرع ظاهر', '{}'),
    (hidden_id, org_id, 'branch', 'acc08-hidden', 'Hidden branch', 'فرع مخفي', '{}');
  INSERT INTO public.hierarchy_nodes (id, organization_id, node_type, node_key, label_en, label_ar, source_table, source_id, metadata)
  VALUES
    (user_node_id, org_id, 'user', user_id::text, 'ACC08 Scope User', 'مستخدم النطاق', 'users', user_id, '{}')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id)
  VALUES (visible_id, user_node_id)
  ON CONFLICT DO NOTHING;
END;
$fixture$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', jsonb_build_object(
  'sub', '8a7b1c0d-8820-4820-8820-882088208820', 'role', 'authenticated'
)::text, true);
SELECT ok(EXISTS (
  SELECT 1 FROM jsonb_array_elements(public.hierarchy_scope_nodes_v1()->'nodes') n
   WHERE n->>'id' = '8a7b1c0d-8830-4830-8830-883088308830'
), 'scope RPC returns a branch in the user closure');
SELECT ok(NOT EXISTS (
  SELECT 1 FROM jsonb_array_elements(public.hierarchy_scope_nodes_v1()->'nodes') n
   WHERE n->>'id' = '8a7b1c0d-8840-4840-8840-884088408840'
), 'scope RPC omits a same-organization branch outside the user closure');
SELECT is(api.organization_switch_v1('8a7b1c0d-8810-4810-8810-881088108810')->>'organization_id',
  '8a7b1c0d-8810-4810-8810-881088108810', 'active membership accepts the switch');
SELECT throws_ok($$SELECT api.organization_switch_v1('8a7b1c0d-8890-4890-8890-889088908890')$$,
  '42501', 'organization_switch:membership_required', 'nonmembers cannot probe organization existence');
RESET ROLE;
UPDATE public.organization_memberships SET is_active = FALSE
 WHERE user_id = '8a7b1c0d-8820-4820-8820-882088208820' AND organization_id = '8a7b1c0d-8810-4810-8810-881088108810';
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.organization_switch_v1('8a7b1c0d-8810-4810-8810-881088108810')$$,
  '42501', 'organization_switch:membership_required', 'revoked membership prevents switching');
SELECT throws_ok($$SELECT api.hierarchy_scope_nodes_v1()$$,
  '42501', 'hierarchy_scope:membership_required', 'revoked membership prevents hierarchy reads');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
