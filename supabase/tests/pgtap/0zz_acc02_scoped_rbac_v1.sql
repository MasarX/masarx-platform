-- ACC-01 part 2 / ACC-02: hierarchical scope and canonical scoped RBAC.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(110);

SELECT ok(to_regclass('public.rbac_scoped_assignments_v1') IS NOT NULL,
          'canonical scoped RBAC projection exists');
SELECT ok(to_regprocedure('public.user_has_scoped_permission_v1(text,uuid,uuid)') IS NOT NULL,
          'scoped permission predicate exists');
SELECT ok(to_regprocedure('public.user_has_scoped_role_v1(text,uuid,uuid)') IS NOT NULL,
          'scoped role-key predicate exists');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.branch_memberships'::regclass),
          'branch memberships retain RLS');
SELECT has_column('public', 'rbac_user_role_assignments', 'scope_node_id',
          'RBAC assignments carry a hierarchy scope');
SELECT ok(NOT has_table_privilege('anon', 'public.rbac_user_role_assignments', 'SELECT'),
          'anonymous users cannot read RBAC assignments');

SELECT ok(NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.is_in_scope_v1(uuid)'::regprocedure)
          AND NOT has_function_privilege('authenticated', 'public.organization_membership_is_active_v1(uuid,uuid)', 'EXECUTE')
          AND NOT has_function_privilege('ui_rpc_executor', 'public.is_in_scope_v1(uuid,uuid)', 'EXECUTE'),
          'hierarchy wrapper stays invoker and private probes stay private');
SELECT ok(NOT has_function_privilege('anon', 'public.user_has_permission_v1(text,uuid)', 'EXECUTE')
          AND NOT has_table_privilege('authenticated', 'public.rbac_effective_assignments_v1', 'SELECT'),
          'the tenant permission helper and internal projection have no anonymous or direct read path');

DO $fixture$
DECLARE
  v_org UUID := '8a7b1c0d-4400-4440-8440-000000000001';
  v_user UUID := '8a7b1c0d-4400-4440-8440-000000000002';
  v_ops UUID := '8a7b1c0d-4400-4440-8440-000000000003';
  v_role UUID := '8a7b1c0d-4400-4440-8440-000000000004';
  v_org_node UUID := '8a7b1c0d-4400-4440-8440-000000000005';
  v_region_node UUID := '8a7b1c0d-4400-4440-8440-000000000006';
  v_branch_node UUID := '8a7b1c0d-4400-4440-8440-000000000007';
  v_user_node UUID := '8a7b1c0d-4400-4440-8440-000000000008';
  v_other_org UUID := '8a7b1c0d-4400-4440-8440-000000000010';
  v_other_node UUID := '8a7b1c0d-4400-4440-8440-000000000011';
  v_org_role UUID := '8a7b1c0d-4400-4440-8440-000000000012';
  v_sibling UUID := '8a7b1c0d-4400-4440-8440-000000000013';
  v_branch UUID := '8a7b1c0d-4400-4440-8440-000000000009';
  v_hidden_branch UUID := '8a7b1c0d-4400-4440-8440-000000000014';
  v_hidden_node UUID := '8a7b1c0d-4400-4440-8440-000000000015';
  v_hidden_role UUID := '8a7b1c0d-4400-4440-8440-000000000016';
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'ACC02 Scoped Org', 'acc02-scoped-org'), (v_other_org, 'ACC02 Other Org', 'acc02-other-org');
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
  VALUES (v_branch, v_org, 'ACC02 Branch', 'acc02-branch'),
         (v_hidden_branch, v_org, 'ACC02 Hidden Branch', 'acc02-hidden');
  INSERT INTO public.hierarchy_nodes (id, organization_id, node_type, node_key, label_en, label_ar, source_table, source_id)
  VALUES
    (v_org_node, v_org, 'org', 'acc02-org', 'ACC02 Org', 'منظمة ACC02', 'organizations', v_org),
    (v_region_node, v_org, 'region', 'acc02-region', 'ACC02 Region', 'منطقة ACC02', NULL, NULL),
    (v_branch_node, v_org, 'branch', 'acc02-branch', 'ACC02 Branch', 'فرع ACC02', 'branches', v_branch),
    (v_sibling, v_org, 'branch', 'acc02-sibling', 'Other branch', 'فرع آخر', NULL, NULL),
    (v_hidden_node, v_org, 'branch', 'acc02-hidden', 'Hidden branch', 'فرع مخفي', 'branches', v_hidden_branch),
    (v_user_node, v_org, 'user', v_user::text, 'ACC02 User', 'مستخدم ACC02', 'users', v_user)
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id)
  VALUES (v_org_node, v_region_node), (v_region_node, v_branch_node), (v_branch_node, v_user_node),
         (v_org_node, v_sibling), (v_sibling, v_user_node), (v_org_node, v_hidden_node)
  ON CONFLICT DO NOTHING;


  INSERT INTO public.rbac_roles (id, organization_id, key, name)
  VALUES (v_role, v_org, 'acc02_scoped_operator', 'ACC02 Scoped Operator'),
         (v_org_role, v_org, 'acc02_org_operator', 'ACC02 Organization Operator'),
         (v_hidden_role, v_org, 'acc02_hidden_operator', 'ACC02 Hidden Operator');
  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  SELECT v_org, CASE WHEN lv.value = 'shipments.read' THEN v_role ELSE v_org_role END, lv.id
    FROM public.lookup_values lv JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
   WHERE ld.category = 'rbac_permission' AND lv.value IN ('shipments.read','shipments.write');
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, scope_node_id)
  VALUES (v_org, v_user, v_role, v_region_node), (v_org, v_user, v_org_role, NULL),
         (v_org, v_user, v_hidden_role, v_hidden_node);
  INSERT INTO public.branch_memberships (branch_id, user_id, role_key)
  VALUES (v_branch, v_user, 'acc02_branch_member'), (v_hidden_branch, v_user, 'acc02_hidden_member');
END;
$fixture$;

SELECT ok(public.is_in_scope_v1('8a7b1c0d-4400-4440-8440-000000000007'::uuid,
                               '8a7b1c0d-4400-4440-8440-000000000002'::uuid) IS FALSE,
          'subject substitution is denied without a caller identity');
SELECT set_config('request.jwt.claim.sub', '8a7b1c0d-4400-4440-8440-000000000002', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SELECT set_config('request.jwt.claims', '{"role":"authenticated","sub":"8a7b1c0d-4400-4440-8440-000000000002"}', true);
SET LOCAL ROLE authenticated;
SELECT ok(public.is_in_scope_v1('8a7b1c0d-4400-4440-8440-000000000005'::uuid),
          'the caller reaches the organization root through the user node');
SELECT ok(NOT public.is_in_scope_v1('8a7b1c0d-4400-4440-8440-000000000015'::uuid),
          'a branch membership alone does not create a hierarchy path to the hidden sibling');
SELECT ok(public.is_in_scope_v1('8a7b1c0d-4400-4440-8440-000000000006'::uuid),
          'active member reaches an ancestor region scope');
SELECT ok(public.is_in_scope_v1('8a7b1c0d-4400-4440-8440-000000000007'::uuid),
          'active member reaches the branch scope');
SELECT ok(public.user_has_scoped_permission_v1('shipments.read', '8a7b1c0d-4400-4440-8440-000000000007'::uuid),
          'ancestor-scoped RBAC grants permission to a descendant branch');
SELECT ok(public.user_has_scoped_role_v1('acc02_branch_member', '8a7b1c0d-4400-4440-8440-000000000007'::uuid),
          'canonical role-key projection includes branch_memberships.role_key');
SELECT ok(public.user_has_scoped_role_v1('acc02_org_operator', '8a7b1c0d-4400-4440-8440-000000000005'::uuid),
          'same-tenant organization-wide assignment applies at the organization scope');
SELECT ok(NOT public.user_has_scoped_role_v1('acc02_org_operator', NULL),
          'a NULL requested scope is denied instead of inheriting an organization-wide role');
SELECT ok(NOT public.user_has_scoped_role_v1('acc02_org_operator', '8a7b1c0d-4400-4440-8440-000000000011'::uuid),
          'an organization-wide role cannot cross the requested tenant boundary');
SELECT ok(NOT public.user_has_scoped_permission_v1('shipments.read', '8a7b1c0d-4400-4440-8440-000000000005'::uuid),
          'scope checks fail closed for an org node without an org-scoped assignment');
SELECT ok(public.user_has_permission_v1('shipments.read', '8a7b1c0d-4400-4440-8440-000000000001',
                                       '8a7b1c0d-4400-4440-8440-000000000007'),
          'the explicit overload accepts the descendant');
SELECT ok(NOT public.user_has_permission_v1('shipments.read', '8a7b1c0d-4400-4440-8440-000000000001')
          AND NOT public.user_has_permission_v1('shipments.read'),
          'a node role cannot grant a tenant permission with explicit or inferred organization');
SELECT ok(public.is_in_scope_v1('8a7b1c0d-4400-4440-8440-000000000013'),
          'the caller independently reaches the sibling branch');
SELECT ok(NOT public.user_has_permission_v1('shipments.read', '8a7b1c0d-4400-4440-8440-000000000001',
                                            '8a7b1c0d-4400-4440-8440-000000000013')
          AND NOT public.user_has_scoped_role_v1('acc02_scoped_operator', '8a7b1c0d-4400-4440-8440-000000000013'),
          'a reachable sibling cannot inherit the region role or permission');
SELECT ok(public.user_has_permission_v1('shipments.write', '8a7b1c0d-4400-4440-8440-000000000001')
          AND public.user_has_scoped_permission_v1('shipments.write', '8a7b1c0d-4400-4440-8440-000000000013'),
          'the separate tenant role authorizes tenant and descendant access');
SELECT ok(public.user_has_permission_v1('shipments.write', '8a7b1c0d-4400-4440-8440-000000000001',
                                       '8a7b1c0d-4400-4440-8440-000000000013'),
          'the open-ended tenant grant also authorizes the reachable sibling via the scoped overload');
SELECT ok(NOT public.user_has_permission_v1('shipments.write', '8a7b1c0d-4400-4440-8440-000000000010')
          AND NOT public.user_has_permission_v1('shipments.write', '8a7b1c0d-4400-4440-8440-000000000010',
                                                '8a7b1c0d-4400-4440-8440-000000000007'),
          'a mismatched tenant is denied on both predicates');
SELECT is((SELECT count(*) FROM public.rbac_user_role_assignments
            WHERE user_id = '8a7b1c0d-4400-4440-8440-000000000002'
              AND role_id IN ('8a7b1c0d-4400-4440-8440-000000000004', '8a7b1c0d-4400-4440-8440-000000000012')),
          2::bigint, 'assignment RLS allows the current member without granting the private probe');
SELECT is((SELECT count(*) FROM public.branch_memberships WHERE branch_id = '8a7b1c0d-4400-4440-8440-000000000009'),
          1::bigint, 'a reachable branch is readable under RLS');
SELECT throws_ok(
  $$INSERT INTO public.branch_memberships (branch_id, user_id, role_key)
    VALUES ('8a7b1c0d-4400-4440-8440-000000000009', '8a7b1c0d-4400-4440-8440-000000000002', 'acc02_other')$$,
  '42501', NULL, 'branch visibility alone cannot authorize a write');
RESET ROLE;

-- Only the test runner can switch roles. The grant rolls back with the fixture.
GRANT ui_rpc_executor TO postgres WITH INHERIT FALSE, SET TRUE;

-- One statement keeps statement_timestamp() fixed for the membership update
-- and both policy reads. The underlying role grants are still open-ended.
CREATE FUNCTION pg_temp.acc02_membership_reads() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v_user CONSTANT uuid := '8a7b1c0d-4400-4440-8440-000000000002';
  v_org CONSTANT uuid := '8a7b1c0d-4400-4440-8440-000000000001';
  v_node CONSTANT uuid := '8a7b1c0d-4400-4440-8440-000000000007';
  v_region CONSTANT uuid := '8a7b1c0d-4400-4440-8440-000000000006';
  v_branch CONSTANT uuid := '8a7b1c0d-4400-4440-8440-000000000009';
  v_at CONSTANT timestamptz := statement_timestamp();
  v_window record;
  v_reader text;
  v_scopes uuid[];
  v_branches uuid[];
BEGIN
  FOR v_window IN
    SELECT * FROM (VALUES
      ('before valid_from', v_at + interval '1 microsecond', NULL, FALSE),
      ('at valid_from', v_at, v_at + interval '1 microsecond', TRUE),
      ('at valid_to', v_at - interval '1 hour', v_at, FALSE),
      ('inactive membership', v_at, NULL, FALSE),
      ('suspended account', v_at, NULL, FALSE),
      ('suspended organization', v_at, NULL, FALSE)
    ) AS windows(label, starts_at, ends_at, visible)
  LOOP
    UPDATE public.organization_memberships
       SET valid_from = v_window.starts_at, valid_to = v_window.ends_at, is_active = v_window.label <> 'inactive membership'
     WHERE user_id = v_user AND organization_id = v_org;
    IF NOT FOUND THEN RAISE EXCEPTION 'ACC02 requires a membership'; END IF;
    UPDATE public.users SET status = CASE WHEN v_window.label = 'suspended account' THEN 'suspended' ELSE 'active' END WHERE id = v_user;
    UPDATE public.organizations SET billing_status = CASE WHEN v_window.label = 'suspended organization' THEN 'suspended' ELSE 'active' END WHERE id = v_org;
    SET LOCAL ROLE authenticated;
    RETURN NEXT is(public.user_has_permission_v1('shipments.write', v_org), v_window.visible, v_window.label || ' tenant grant');
    RETURN NEXT is(public.user_has_permission_v1('shipments.read', v_org, v_node), v_window.visible, v_window.label || ' scoped read');
    RETURN NEXT is(public.user_has_scoped_role_v1('acc02_scoped_operator', v_node), v_window.visible, v_window.label || ' scoped role');
    RESET ROLE;
    FOREACH v_reader IN ARRAY ARRAY['authenticated', 'ui_rpc_executor'] LOOP
      IF v_reader = 'ui_rpc_executor' THEN
        SET LOCAL ROLE ui_rpc_executor;
      ELSE
        SET LOCAL ROLE authenticated;
      END IF;
      SELECT ARRAY(SELECT scope_node_id FROM public.rbac_user_role_assignments
                    WHERE user_id = v_user ORDER BY scope_node_id NULLS LAST) INTO v_scopes;
      SELECT ARRAY(SELECT branch_id FROM public.branch_memberships
                    WHERE user_id = v_user ORDER BY branch_id) INTO v_branches;
      RESET ROLE;

      RETURN NEXT is(v_scopes, CASE WHEN v_window.visible THEN ARRAY[v_region, NULL] ELSE '{}'::uuid[] END,
                     format('%s %s sees only eligible region and NULL-scope assignments', v_reader, v_window.label));
      RETURN NEXT is(v_branches, CASE WHEN v_window.visible THEN ARRAY[v_branch] ELSE '{}'::uuid[] END,
                     format('%s %s sees only eligible branches and never the hidden sibling', v_reader, v_window.label));
    END LOOP;
  END LOOP;
  UPDATE public.organizations SET billing_status = 'active' WHERE id = v_org;
  DELETE FROM public.organization_memberships WHERE user_id = v_user AND organization_id = v_org;
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(public.user_has_permission_v1('shipments.write', v_org)
    AND NOT public.user_has_permission_v1('shipments.read', v_org, v_node), 'legacy home access alone grants no hierarchy rights');
  RESET ROLE;
  INSERT INTO public.organization_memberships (organization_id,user_id) VALUES (v_org,v_user);
END;
$test$;
SELECT * FROM pg_temp.acc02_membership_reads();

CREATE FUNCTION pg_temp.acc02_writes() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  home uuid := '8a7b1c0d-4400-4440-8440-000000000001';
  actor uuid := '8a7b1c0d-4400-4440-8440-000000000002';
  admin_id uuid := '8a7b1c0d-4400-4440-8440-000000000003';
  local_branch uuid := '8a7b1c0d-4400-4440-8440-000000000009';
  other_org uuid := '8a7b1c0d-4400-4440-8440-000000000010';
  node_role uuid := '8a7b1c0d-4400-4440-8440-000000000004';
  tenant_role uuid := '8a7b1c0d-4400-4440-8440-000000000012';
  other_user uuid := gen_random_uuid(); other_branch uuid := gen_random_uuid();
  other_node uuid := gen_random_uuid(); actor_node uuid := gen_random_uuid();
  scoped_id uuid; tenant_id uuid; request_id uuid; changed int;
BEGIN
  INSERT INTO users (id,organization_id,email,full_name,user_type,status,access_scope_type)
    VALUES (other_user,other_org,'acc02-peer@example.test','Other user','ops_admin','active','tenant');
  INSERT INTO organization_memberships (organization_id,user_id) VALUES (other_org,actor);
  INSERT INTO branches (id,organization_id,name,code) VALUES (other_branch,other_org,'Other branch','acc02-other');
  INSERT INTO hierarchy_nodes (id,organization_id,node_type,node_key,label_en,label_ar,source_table,source_id)
    VALUES (other_node,other_org,'branch','other','Other','آخر','branches',other_branch),
           (actor_node,other_org,'user',actor::text,'Member','عضو','users',actor);
  INSERT INTO hierarchy_edges (parent_node_id,child_node_id) VALUES (other_node,actor_node);
  INSERT INTO branch_memberships (branch_id,user_id,role_key) VALUES (other_branch,other_user,'member');
  INSERT INTO rbac_role_permissions (organization_id,role_id,permission_id)
    SELECT home,tenant_role,lv.id FROM lookup_values lv JOIN lookup_definitions ld ON ld.id=lv.lookup_definition_id
    WHERE ld.category='rbac_permission' AND lv.value='agreements.write';
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(public.is_in_scope_v1(other_node) AND EXISTS (SELECT FROM branch_memberships WHERE branch_id=other_branch),
    'the caller can read both tenants through independent memberships');
  UPDATE branch_memberships SET metadata='{"local":true}' WHERE branch_id=local_branch;
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN NEXT is(changed,1,'the home organization permits writes');
  UPDATE branch_memberships SET metadata='{"foreign":true}' WHERE branch_id=other_branch;
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN NEXT is(changed,0,'home rights cannot update a reachable foreign branch');
  RETURN NEXT throws_ok(format('UPDATE branch_memberships SET branch_id=%L,user_id=%L WHERE branch_id=%L',
    other_branch,other_user,local_branch),'42501',NULL,'reassignment cannot move a local membership into another tenant');
  RESET ROLE;
  UPDATE organizations SET billing_status='suspended' WHERE id=other_org;
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(public.is_in_scope_v1(other_node) AND NOT EXISTS (SELECT FROM branch_memberships WHERE branch_id=other_branch)
    AND EXISTS (SELECT FROM branch_memberships WHERE branch_id=local_branch),'suspension denies only the target tenant');
  RESET ROLE;

  SELECT id INTO STRICT scoped_id FROM rbac_user_role_assignments WHERE user_id=actor AND role_id=node_role;
  SELECT id INTO STRICT tenant_id FROM rbac_user_role_assignments WHERE user_id=actor AND role_id=tenant_role;
  PERFORM set_config('request.jwt.claim.sub',admin_id::text,true);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('role','authenticated','sub',admin_id)::text,true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT public.rbac_grant_role_v1(%L::jsonb)',jsonb_build_object('user_id',actor,'role_id',node_role)),
    '42501','rbac_grant_role_v1 requires an unscoped assignment','tenant grant by ID rejects a node assignment');
  RETURN NEXT throws_ok(format('SELECT public.grant_user_role_v1(%L::jsonb)',jsonb_build_object('target_user_id',actor,'role_key','acc02_scoped_operator')),
    '42501','grant_user_role_v1 requires an unscoped assignment','tenant grant by key rejects a node assignment');
  RETURN NEXT is(public.rbac_grant_role_v1(jsonb_build_object('user_id',actor,'role_id',tenant_role))->>'rbac_user_role_assignment_id',
    tenant_id::text,'tenant grant by ID reuses the unscoped assignment');
  RETURN NEXT is(public.grant_user_role_v1(jsonb_build_object('target_user_id',actor,'role_key','acc02_org_operator'))->>'rbac_user_role_assignment_id',
    tenant_id::text,'tenant grant by key reuses the unscoped assignment');
  RESET ROLE;
  INSERT INTO capability_grant_requests (organization_id,requested_by,target_user_id,capability_key,metadata)
    VALUES (home,admin_id,actor,'shipments.read','{"duration_hours":4}') RETURNING id INTO request_id;
  RETURN NEXT throws_ok(format($q$UPDATE capability_grant_requests SET status='approved',
    metadata=metadata||jsonb_build_object('approved_assignment_id',%L) WHERE id=%L$q$,scoped_id,request_id),
    '42501','capability_grant_requests: duration requires an unscoped assignment','a tenant renewal cannot retime a node grant');
  RETURN NEXT ok((SELECT status='pending' FROM capability_grant_requests WHERE id=request_id)
    AND (SELECT effective_to IS NULL AND revoked_at IS NULL FROM rbac_user_role_assignments WHERE id=scoped_id),'denial is atomic');
  UPDATE capability_grant_requests SET status='approved',capability_key='shipments.write',
    metadata=metadata||jsonb_build_object('approved_assignment_id',tenant_id) WHERE id=request_id;
  RETURN NEXT is((SELECT effective_to FROM rbac_user_role_assignments WHERE id=tenant_id),now()+interval '4 hours','tenant renewal is effective');
  UPDATE rbac_user_role_assignments SET effective_from=now()-interval '1 hour',effective_to=now() WHERE id=tenant_id;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(public.grant_user_role_v1(jsonb_build_object('target_user_id',actor,'role_key','acc02_org_operator',
    'reason','renewal'))->>'action','granted','grant by key creates a fresh assignment after expiry');
  RESET ROLE;
  RETURN NEXT ok((SELECT revoked_at=now() AND effective_to=now() FROM rbac_user_role_assignments WHERE id=tenant_id)
    AND (SELECT count(*)=1 FROM domain_events WHERE resource_id=tenant_id AND event_type='rbac_user_role_assignment.expired')
    AND EXISTS (SELECT FROM rbac_user_role_assignments WHERE user_id=actor AND role_id=tenant_role AND id<>tenant_id
      AND revoked_at IS NULL AND scope_node_id IS NULL AND metadata->>'grant_reason'='renewal'),'renewal preserves history and reason');
  PERFORM set_config('request.jwt.claim.sub',actor::text,true);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('role','authenticated','sub',actor)::text,true);
END;
$test$;
SELECT * FROM pg_temp.acc02_writes();

-- now() is fixed for this transaction. Move both grant windows around that instant.
UPDATE public.rbac_user_role_assignments SET effective_from = now() + interval '1 microsecond'
 WHERE user_id = '8a7b1c0d-4400-4440-8440-000000000002'
   AND revoked_at IS NULL AND role_id IN ('8a7b1c0d-4400-4440-8440-000000000004', '8a7b1c0d-4400-4440-8440-000000000012');
SET LOCAL ROLE authenticated;
SELECT ok(NOT public.user_has_permission_v1('shipments.write', '8a7b1c0d-4400-4440-8440-000000000001'),
          'before the start the explicit tenant check denies the tenant grant');
SELECT ok(NOT public.user_has_permission_v1('shipments.write', '8a7b1c0d-4400-4440-8440-000000000001',
                                           '8a7b1c0d-4400-4440-8440-000000000013'),
          'before the start the scoped overload denies the tenant grant on the sibling');
SELECT ok(NOT public.user_has_permission_v1('shipments.read', '8a7b1c0d-4400-4440-8440-000000000001',
                                           '8a7b1c0d-4400-4440-8440-000000000007'),
          'before the start the scoped overload denies the region grant on its descendant');
SELECT ok(NOT public.user_has_permission_v1('shipments.write')
          AND NOT public.user_has_scoped_permission_v1('shipments.read', '8a7b1c0d-4400-4440-8440-000000000007')
          AND NOT public.user_has_scoped_role_v1('acc02_scoped_operator', '8a7b1c0d-4400-4440-8440-000000000007'),
          'future assignments cannot grant tenant or scoped access');
RESET ROLE;
UPDATE public.rbac_user_role_assignments SET effective_from = now(), effective_to = now() + interval '1 microsecond'
 WHERE user_id = '8a7b1c0d-4400-4440-8440-000000000002'
   AND revoked_at IS NULL AND role_id IN ('8a7b1c0d-4400-4440-8440-000000000004', '8a7b1c0d-4400-4440-8440-000000000012');
SET LOCAL ROLE authenticated;
SELECT ok(public.user_has_permission_v1('shipments.write', '8a7b1c0d-4400-4440-8440-000000000001'),
          'at the start the explicit tenant check accepts the tenant grant');
SELECT ok(public.user_has_permission_v1('shipments.write', '8a7b1c0d-4400-4440-8440-000000000001',
                                       '8a7b1c0d-4400-4440-8440-000000000013'),
          'at the start the tenant grant reaches the sibling');
SELECT ok(NOT public.user_has_permission_v1('shipments.read', '8a7b1c0d-4400-4440-8440-000000000001'),
          'at the start the region grant still cannot authorize tenant-wide reads');
SELECT ok(public.user_has_permission_v1('shipments.read', '8a7b1c0d-4400-4440-8440-000000000001',
                                       '8a7b1c0d-4400-4440-8440-000000000007'),
          'at the start the region grant authorizes its descendant');
SELECT ok(NOT public.user_has_permission_v1('shipments.read', '8a7b1c0d-4400-4440-8440-000000000001',
                                           '8a7b1c0d-4400-4440-8440-000000000013'),
          'at the start the region grant excludes the reachable sibling');
SELECT ok(public.user_has_permission_v1('shipments.write')
          AND public.user_has_scoped_permission_v1('shipments.read', '8a7b1c0d-4400-4440-8440-000000000007'),
          'the start is inclusive and the instant before expiry remains authorized');
RESET ROLE;
UPDATE public.rbac_user_role_assignments SET effective_from = now() - interval '1 hour', effective_to = now()
 WHERE user_id = '8a7b1c0d-4400-4440-8440-000000000002'
   AND revoked_at IS NULL AND role_id IN ('8a7b1c0d-4400-4440-8440-000000000004', '8a7b1c0d-4400-4440-8440-000000000012');
SELECT is((SELECT count(*) FROM public.rbac_user_role_assignments
            WHERE user_id = '8a7b1c0d-4400-4440-8440-000000000002'
              AND role_id IN ('8a7b1c0d-4400-4440-8440-000000000004', '8a7b1c0d-4400-4440-8440-000000000012')
              AND effective_to = now() AND revoked_at IS NULL),
          2::bigint, 'both grants expire at this instant and remain unrevoked before the sweep');
SET LOCAL ROLE authenticated;
SELECT ok(NOT public.user_has_permission_v1('shipments.write', '8a7b1c0d-4400-4440-8440-000000000001'),
          'at expiry the explicit tenant check denies the tenant grant');
SELECT ok(NOT public.user_has_permission_v1('shipments.write', '8a7b1c0d-4400-4440-8440-000000000001',
                                           '8a7b1c0d-4400-4440-8440-000000000013'),
          'at expiry the scoped overload denies the tenant grant on the sibling');
SELECT ok(NOT public.user_has_permission_v1('shipments.read', '8a7b1c0d-4400-4440-8440-000000000001',
                                           '8a7b1c0d-4400-4440-8440-000000000007'),
          'at expiry the scoped overload denies the region grant on its descendant');
SELECT ok(NOT public.user_has_permission_v1('shipments.write')
          AND NOT public.user_has_scoped_permission_v1('shipments.read', '8a7b1c0d-4400-4440-8440-000000000007')
          AND NOT public.user_has_scoped_role_v1('acc02_scoped_operator', '8a7b1c0d-4400-4440-8440-000000000007'),
          'expiry is exclusive before the revocation sweep');
RESET ROLE;
UPDATE public.organization_memberships SET is_active = FALSE
 WHERE user_id = '8a7b1c0d-4400-4440-8440-000000000002';
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*) FROM public.rbac_user_role_assignments
            WHERE user_id = '8a7b1c0d-4400-4440-8440-000000000002'), 0::bigint,
          'inactive membership removes assignment visibility immediately');
SELECT ok(NOT public.user_has_scoped_role_v1('acc02_branch_member', '8a7b1c0d-4400-4440-8440-000000000007'),
          'inactive membership blocks even an unexpired branch role');
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '8a7b1c0d-4400-4440-8440-000000000003', true);
SELECT set_config('request.jwt.claims', '{"role":"authenticated","sub":"8a7b1c0d-4400-4440-8440-000000000003"}', true);
SET LOCAL ROLE authenticated;
SELECT ok(NOT public.is_in_scope_v1('8a7b1c0d-4400-4440-8440-000000000007'::uuid),
          'a user in the same organization without a hierarchy path cannot enter the branch scope');
RESET ROLE;

SELECT is((SELECT count(*) FROM public.rbac_scoped_assignments_v1
            WHERE organization_id = '8a7b1c0d-4400-4440-8440-000000000001'::uuid
              AND role_key IN ('acc02_scoped_operator', 'acc02_branch_member')), 2::bigint,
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

-- A detached node remains bound to the tenant of its assignments even without an edge.
DELETE FROM hierarchy_edges WHERE child_node_id='8a7b1c0d-4400-4440-8440-000000000015';
SELECT throws_ok($$UPDATE hierarchy_nodes SET organization_id='8a7b1c0d-4400-4440-8440-000000000010',
  source_table=NULL,source_id=NULL WHERE id='8a7b1c0d-4400-4440-8440-000000000015'$$,
  '23503',NULL,'a referenced hierarchy node cannot move to a different organization');
SELECT ok(EXISTS (SELECT FROM hierarchy_edges e JOIN hierarchy_nodes n ON n.id=e.parent_node_id
  JOIN hierarchy_nodes u ON u.id=e.child_node_id WHERE n.id='8a7b1c0d-4400-4440-8440-000000000007'
    AND e.parent_scope=n.edge_scope AND e.child_scope=u.edge_scope),'the hierarchy binds both endpoint scopes');
SELECT * FROM finish();
ROLLBACK;
