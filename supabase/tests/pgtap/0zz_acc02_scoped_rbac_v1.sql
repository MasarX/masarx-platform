-- ACC-01 part 2 / ACC-02: hierarchical scope and canonical scoped RBAC.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(20);

SELECT ok(to_regclass('public.rbac_scoped_assignments_v1') IS NOT NULL,
          'canonical scoped RBAC projection exists');
SELECT ok(to_regprocedure('public.user_has_scoped_permission_v1(text,uuid,uuid)') IS NOT NULL,
          'scoped permission predicate exists');
SELECT ok(to_regprocedure('public.user_has_scoped_role_v1(text,uuid,uuid)') IS NOT NULL,
          'scoped role-key predicate exists');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.branch_memberships'::regclass),
          'branch memberships retain RLS');
SELECT ok(has_column('public', 'rbac_user_role_assignments', 'scope_node_id'),
          'RBAC assignments carry a hierarchy scope');
SELECT ok(NOT has_table_privilege('anon', 'public.rbac_user_role_assignments', 'SELECT'),
          'anonymous users cannot read RBAC assignments');

DO $fixture$
DECLARE
  v_org UUID := '8a7b1c0d-4400-4440-8440-000000000001';
  v_user UUID := '8a7b1c0d-4400-4440-8440-000000000002';
  v_ops UUID := '8a7b1c0d-4400-4440-8440-000000000003';
  v_role UUID := '8a7b1c0d-4400-4440-8440-000000000004';
  v_permission UUID;
  v_org_node UUID := '8a7b1c0d-4400-4440-8440-000000000005';
  v_region_node UUID := '8a7b1c0d-4400-4440-8440-000000000006';
  v_branch_node UUID := '8a7b1c0d-4400-4440-8440-000000000007';
  v_user_node UUID := '8a7b1c0d-4400-4440-8440-000000000008';
  v_other_org UUID := '8a7b1c0d-4400-4440-8440-000000000010';
  v_other_node UUID := '8a7b1c0d-4400-4440-8440-000000000011';
  v_org_role UUID := '8a7b1c0d-4400-4440-8440-000000000012';
  v_branch UUID := '8a7b1c0d-4400-4440-8440-000000000009';
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'ACC02 Scoped Org', 'acc02-scoped-org') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_other_org, 'ACC02 Other Org', 'acc02-other-org') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES
    (v_user, v_org, 'acc02-user@example.test', 'ACC02 User', 'ops_admin', 'active', 'tenant'),
    (v_ops, v_org, 'acc02-ops@example.test', 'ACC02 Ops', 'ops_admin', 'active', 'tenant')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.organization_memberships (organization_id, user_id, role_key)
  VALUES (v_org, v_user, 'member'), (v_org, v_ops, 'org_admin')
  ON CONFLICT (organization_id, user_id) DO UPDATE SET is_active = TRUE, valid_to = NULL;
  INSERT INTO public.hierarchy_nodes (id, organization_id, node_type, node_key, label_en, label_ar, source_table, source_id)
  VALUES (v_other_node, v_other_org, 'org', 'acc02-other-org', 'Other Org', 'منظمة أخرى', 'organizations', v_other_org)
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.branches (id, organization_id, name, code)
  VALUES (v_branch, v_org, 'ACC02 Branch', 'acc02-branch') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.hierarchy_nodes (id, organization_id, node_type, node_key, label_en, label_ar, source_table, source_id)
  VALUES
    (v_org_node, v_org, 'org', 'acc02-org', 'ACC02 Org', 'منظمة ACC02', 'organizations', v_org),
    (v_region_node, v_org, 'region', 'acc02-region', 'ACC02 Region', 'منطقة ACC02', NULL, NULL),
    (v_branch_node, v_org, 'branch', 'acc02-branch', 'ACC02 Branch', 'فرع ACC02', 'branches', v_branch),
    (v_user_node, v_org, 'user', v_user::text, 'ACC02 User', 'مستخدم ACC02', 'users', v_user)
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id)
  VALUES (v_org_node, v_region_node), (v_region_node, v_branch_node), (v_branch_node, v_user_node)
  ON CONFLICT DO NOTHING;
  PERFORM public.hierarchy_rebuild_closure_v1();

  INSERT INTO public.rbac_roles (id, organization_id, key, name)
  VALUES (v_role, v_org, 'acc02_scoped_operator', 'ACC02 Scoped Operator')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.rbac_roles (id, organization_id, key, name)
  VALUES (v_org_role, v_org, 'acc02_org_operator', 'ACC02 Organization Operator')
  ON CONFLICT (id) DO NOTHING;
  SELECT lv.id INTO v_permission
    FROM public.lookup_values lv
    JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
   WHERE ld.category = 'rbac_permission' AND lv.value = 'shipments.read'
   LIMIT 1;
  IF v_permission IS NULL THEN RAISE EXCEPTION 'shipments.read seed is required'; END IF;
  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  VALUES (v_org, v_role, v_permission), (v_org, v_org_role, v_permission)
  ON CONFLICT DO NOTHING;
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, scope_node_id)
  VALUES (v_org, v_user, v_role, v_region_node) ON CONFLICT DO NOTHING;
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, scope_node_id)
  VALUES (v_org, v_user, v_org_role, NULL) ON CONFLICT DO NOTHING;

  INSERT INTO public.branch_memberships (branch_id, user_id, role_key)
  VALUES (v_branch, v_user, 'acc02_scoped_operator') ON CONFLICT DO NOTHING;
END;
$fixture$;

SELECT ok(public.is_in_scope_v1('8a7b1c0d-4400-4440-8440-000000000007'::uuid,
                               '8a7b1c0d-4400-4440-8440-000000000002'::uuid) IS FALSE,
          'subject substitution is denied without a caller identity');
SELECT set_config('request.jwt.claim.sub', '8a7b1c0d-4400-4440-8440-000000000002', true);
SET LOCAL ROLE authenticated;
SELECT ok(public.is_in_scope_v1('8a7b1c0d-4400-4440-8440-000000000006'::uuid),
          'active member reaches an ancestor region scope');
SELECT ok(public.is_in_scope_v1('8a7b1c0d-4400-4440-8440-000000000007'::uuid),
          'active member reaches the branch scope');
SELECT ok(public.user_has_scoped_permission_v1('shipments.read', '8a7b1c0d-4400-4440-8440-000000000007'::uuid),
          'ancestor-scoped RBAC grants permission to a descendant branch');
SELECT ok(public.user_has_scoped_role_v1('acc02_scoped_operator', '8a7b1c0d-4400-4440-8440-000000000007'::uuid),
          'canonical role-key projection includes branch_memberships.role_key');
SELECT ok(public.user_has_scoped_role_v1('acc02_org_operator', '8a7b1c0d-4400-4440-8440-000000000005'::uuid),
          'same-tenant organization-wide assignment applies at the organization scope');
SELECT ok(NOT public.user_has_scoped_role_v1('acc02_org_operator', NULL),
          'a NULL requested scope is denied instead of inheriting an organization-wide role');
SELECT ok(NOT public.user_has_scoped_role_v1('acc02_org_operator', '8a7b1c0d-4400-4440-8440-000000000011'::uuid),
          'an organization-wide role cannot cross the requested tenant boundary');
SELECT ok(NOT public.user_has_scoped_permission_v1('shipments.read', '8a7b1c0d-4400-4440-8440-000000000005'::uuid),
          'scope checks fail closed for an org node without an org-scoped assignment');
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '8a7b1c0d-4400-4440-8440-000000000003', true);
SET LOCAL ROLE authenticated;
SELECT ok(NOT public.is_in_scope_v1('8a7b1c0d-4400-4440-8440-000000000007'::uuid),
          'a different tenant user cannot enter the branch scope');
RESET ROLE;

SELECT is((SELECT count(*) FROM public.rbac_scoped_assignments_v1
            WHERE organization_id = '8a7b1c0d-4400-4440-8440-000000000001'::uuid
              AND role_key = 'acc02_scoped_operator'), 2::bigint,
          'canonical projection returns RBAC and branch role-key rows');
SELECT throws_ok(
  $$INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, scope_node_id)
    VALUES ('8a7b1c0d-4400-4440-8440-000000000001',
            '8a7b1c0d-4400-4440-8440-000000000002',
            '8a7b1c0d-4400-4440-8440-000000000004',
            '8a7b1c0d-4400-4440-8440-000000000011')$$,
  '23514', NULL, 'cross-tenant RBAC scope is rejected');
SELECT ok(NOT has_function_privilege('anon', 'public.user_has_scoped_permission_v1(text,uuid,uuid)', 'EXECUTE'),
          'anonymous users cannot execute scoped permission helper');
SELECT ok(has_function_privilege('authenticated', 'public.user_has_scoped_permission_v1(text,uuid,uuid)', 'EXECUTE'),
          'authenticated users can execute scoped permission helper');

SELECT * FROM finish();
ROLLBACK;
