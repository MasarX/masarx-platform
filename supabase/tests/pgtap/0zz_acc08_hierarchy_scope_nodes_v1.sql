-- ACC-08 regression: the hierarchy scope RPC must never return a node that is
-- outside the authenticated user's closure, even though it is SECURITY DEFINER.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SET LOCAL app.organization_onboarding_source = 'provision_demo_accounts_v1';
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(20);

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
  reader_role UUID;
  root_id UUID := gen_random_uuid();
  other_org UUID := gen_random_uuid();
  other_user_node UUID := gen_random_uuid();
  org_id UUID := '8a7b1c0d-8810-4810-8810-881088108810';
  user_id UUID := '8a7b1c0d-8820-4820-8820-882088208820';
  visible_id UUID := '8a7b1c0d-8830-4830-8830-883088308830';
  hidden_id UUID := '8a7b1c0d-8840-4840-8840-884088408840';
  user_node_id UUID := '8a7b1c0d-8850-4850-8850-885088508850';
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (org_id, 'ACC08 scope org', 'acc08-scope-org'),
         (other_org, 'ACC08 other org', 'acc08-other-org')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  VALUES (user_id, org_id, 'acc08-scope@example.test', 'ACC08 Scope User', 'ops_admin', 'active', 'tenant', NULL)
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.rbac_roles (organization_id, key, name)
  VALUES (org_id, 'acc08_reader', 'Scope reader') RETURNING id INTO reader_role;
  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  SELECT org_id, reader_role, lv.id FROM public.lookup_values lv
  JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
  WHERE ld.category = 'rbac_permission' AND lv.value = 'organizations.read';
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  VALUES (org_id, user_id, reader_role);
  INSERT INTO public.organization_memberships (organization_id, user_id, role_key)
  VALUES (org_id, user_id, 'member'), (other_org, user_id, 'member');
  INSERT INTO public.hierarchy_nodes (id, organization_id, node_type, node_key, label_en, label_ar, metadata)
  VALUES
    ('8a7b1c0d-8860-4860-8860-886088608860', other_org, 'branch', 'other', 'Other', 'آخر', '{}'),
    (visible_id, org_id, 'branch', 'acc08-visible', 'Visible branch', 'فرع ظاهر', '{}'),
    (hidden_id, org_id, 'branch', 'acc08-hidden', 'Hidden branch', 'فرع مخفي', '{}');
  INSERT INTO public.hierarchy_nodes (id, organization_id, node_type, node_key, label_en, label_ar, source_table, source_id, metadata)
  VALUES
    (root_id, org_id, 'org', 'root', 'Root', 'المؤسسة', 'organizations', org_id, '{}'),
    (other_user_node, other_org, 'user', user_id::text, 'Secondary membership', 'عضوية أخرى', 'users', user_id, '{}'),
    (user_node_id, org_id, 'user', user_id::text, 'ACC08 Scope User', 'مستخدم النطاق', 'users', user_id, '{}')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id)
  VALUES (root_id, visible_id), (visible_id, user_node_id),
         ('8a7b1c0d-8860-4860-8860-886088608860', other_user_node)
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
SELECT ok((api.ui_list_resource_v1('hierarchy_nodes', '{}', 20, 0, NULL)->'items')
  @> '[{"id":"8a7b1c0d-8830-4830-8830-883088308830"}]', 'registry lists the authorized branch');
SELECT ok(NOT ((api.ui_list_resource_v1('hierarchy_nodes', '{}', 20, 0, NULL)->'items')
  @> '[{"id":"8a7b1c0d-8840-4840-8840-884088408840"}]'), 'registry excludes the sibling');
SELECT is(api.organization_switch_v1('8a7b1c0d-8810-4810-8810-881088108810', '8a7b1c0d-8830-4830-8830-883088308830')->>'scope_key',
  'hierarchy:8a7b1c0d-8830-4830-8830-883088308830', 'server issues the canonical branch key');
SELECT throws_ok($$SELECT api.organization_switch_v1('8a7b1c0d-8810-4810-8810-881088108810', '8a7b1c0d-8840-4840-8840-884088408840')$$,
  '42501', 'organization_switch:node_denied', 'membership cannot select a sibling');
SELECT ok(public.is_in_scope_v1('8a7b1c0d-8860-4860-8860-886088608860'),
  'the second branch is authorized in its own organization');
SELECT throws_ok($$SELECT api.organization_switch_v1('8a7b1c0d-8810-4810-8810-881088108810', '8a7b1c0d-8860-4860-8860-886088608860')$$,
  '42501', 'organization_switch:node_denied', 'node must belong to the requested organization');
SELECT is(api.organization_switch_v1('8a7b1c0d-8810-4810-8810-881088108810')->>'organization_id',
  '8a7b1c0d-8810-4810-8810-881088108810', 'active membership accepts the switch');
SELECT throws_ok($$SELECT api.organization_switch_v1('8a7b1c0d-8890-4890-8890-889088908890')$$,
  '42501', 'organization_switch:membership_required', 'nonmembers cannot probe organization existence');
RESET ROLE;
UPDATE public.hierarchy_nodes SET is_active = FALSE WHERE id = '8a7b1c0d-8830-4830-8830-883088308830';
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.organization_switch_v1('8a7b1c0d-8810-4810-8810-881088108810', '8a7b1c0d-8830-4830-8830-883088308830')$$,
  '42501', 'organization_switch:node_denied', 'inactive branch cannot be restored');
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
