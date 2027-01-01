-- Exercise the real registry, executor, invoker views and assignment RLS.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT ok(NOT has_schema_privilege(caller, 'role_directory_private', 'USAGE'),
          caller || ' cannot name the internal eligibility check')
  FROM unnest(ARRAY['anon','authenticated','service_role','ui_rpc_executor']) caller;
SELECT ok(NOT has_function_privilege(caller, 'role_directory_private.pre_enrollment_home_v1(boolean)', 'EXECUTE'),
          caller || ' cannot execute the private home lookup')
  FROM unnest(ARRAY['anon','authenticated','service_role','ui_rpc_executor']) caller;
SELECT ok(has_table_privilege('authenticated', relation, 'SELECT')
          AND has_table_privilege('service_role', relation, 'SELECT')
          AND has_table_privilege('ui_rpc_executor', relation, 'SELECT')
          AND NOT has_table_privilege('anon', relation, 'SELECT'),
          relation || ' retains the directory grants')
  FROM unnest(ARRAY['public.v_user_directory','public.v_rbac_user_role_assignment_directory']) relation;
SELECT ok(NOT has_table_privilege('ui_rpc_executor', relation, 'SELECT'),
          'no executor table grant on ' || relation)
  FROM unnest(ARRAY['public.organization_memberships','public.hierarchy_nodes']) relation;

CREATE FUNCTION pg_temp.act_as(actor uuid) RETURNS void LANGUAGE plpgsql AS $test$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', actor::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role','authenticated','sub',actor)::text, true);
END;
$test$;

CREATE FUNCTION pg_temp.check_directories() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  home uuid := gen_random_uuid(); away uuid := gen_random_uuid();
  manager uuid := gen_random_uuid(); auditor uuid := gen_random_uuid(); blocked uuid := gen_random_uuid();
  old_manager uuid := gen_random_uuid(); old_approver uuid := gen_random_uuid(); viewer uuid := gen_random_uuid();
  extra_role uuid := gen_random_uuid(); extra_grant uuid;
  target uuid := gen_random_uuid(); legacy uuid := gen_random_uuid(); peer uuid := gen_random_uuid();
  branch uuid := gen_random_uuid(); sibling uuid := gen_random_uuid();
  local_grant uuid := gen_random_uuid(); scoped_grant uuid := gen_random_uuid(); hidden_grant uuid := gen_random_uuid();
  prior_grant uuid := gen_random_uuid(); foreign_grant uuid := gen_random_uuid();
  prior_start timestamptz := now() - interval '1 day';
  deadline timestamptz := now() + interval '1 hour';
  policy jsonb; policy_version integer;
  page jsonb; item jsonb; expected jsonb; expected_local jsonb; receipt jsonb; history jsonb;
BEGIN
  INSERT INTO public.organizations(id, name, slug)
    VALUES (home, 'Directory', 'read-' || home), (away, 'Other', 'read-' || away);
  INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
    SELECT id, org, id || '@example.test', 'Directory fixture', 'ops_admin', 'active', 'tenant'
      FROM (VALUES (manager,home),(auditor,home),(blocked,home),(target,home),(legacy,home),(peer,away),
                   (old_manager,home),(old_approver,home),(viewer,home)) f(id,org);
  -- Neither reader can inspect another user's membership. A secondary
  -- membership does not change the tenant used for the directory.
  INSERT INTO public.organization_memberships(organization_id, user_id)
    VALUES (home,manager),(home,auditor),(home,blocked),(home,target),(away,peer),(away,manager),(away,auditor);
  INSERT INTO public.hierarchy_nodes(id, organization_id, node_type, node_key, label_en, label_ar)
    VALUES (branch,home,'branch','visible','Visible','الفرع'), (sibling,home,'branch','sibling','Sibling','آخر');
  INSERT INTO public.hierarchy_nodes(organization_id, node_type, node_key, label_en, label_ar, source_table, source_id)
    SELECT home, 'user', id::text, 'Reader', 'مستخدم', 'users', id
      FROM unnest(ARRAY[manager,auditor,blocked,target]) id;
  INSERT INTO public.hierarchy_edges(parent_node_id, child_node_id)
    SELECT branch, id FROM public.hierarchy_nodes WHERE organization_id = home AND node_type = 'user';
  INSERT INTO public.hierarchy_edges(parent_node_id, child_node_id)
    SELECT sibling, id FROM public.hierarchy_nodes WHERE organization_id = home AND source_id = target;

  SELECT policy_row.policy INTO STRICT policy
    FROM public.resolve_access_control_policy_v1('tenant', home, false) policy_row;
  SELECT version INTO STRICT policy_version FROM public.schema_registry
   WHERE category = 'access_control_policy' AND is_active ORDER BY version DESC LIMIT 1;
  policy := policy || jsonb_build_object(
    'roles', (policy->'roles') || '[
      {"key":"directory_users","capability_keys":["users.read","users.manage"]},
      {"key":"directory_audit","capability_keys":["access_policy.read"]},
      {"key":"directory_approver","capability_keys":["access_policy.read","access_policy.approve"]},
      {"key":"directory_viewer","capability_keys":["users.read","access_policy.read"]}
    ]'::jsonb,
    'assignments', (policy->'assignments') || jsonb_build_object('user_id', jsonb_build_object(
      manager, jsonb_build_array('directory_users'), auditor, jsonb_build_array('directory_audit'), blocked, '[]'::jsonb,
      old_manager, jsonb_build_array('directory_users'), old_approver, jsonb_build_array('directory_approver'),
      viewer, jsonb_build_array('directory_viewer'))));
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'tenant', home, policy, policy_version,
    'Rollback-only independent directory capability fixtures');

  -- Dispatch already existed at the time of the bogus missing-key receipt.
  INSERT INTO public.rbac_roles(organization_id, key, name, is_active, created_at)
    SELECT home, k, k, k <> 'inactive', prior_start - interval '1 day'
      FROM unnest(ARRAY['base','dispatch','sibling','future','expired','inactive']) k;
  INSERT INTO public.rbac_roles(organization_id, key, name) VALUES (away, 'dispatch', 'Other dispatch');
  INSERT INTO public.rbac_roles(id, organization_id, key, name) VALUES (extra_role, home, 'extra', 'Extra');
  INSERT INTO public.rbac_user_role_assignments
    (id, organization_id, user_id, role_id, scope_node_id, assigned_at, effective_from, effective_to, metadata)
    SELECT CASE r.key WHEN 'base' THEN local_grant WHEN 'dispatch' THEN scoped_grant
             WHEN 'sibling' THEN hidden_grant ELSE gen_random_uuid() END,
           home, target, r.id, CASE r.key WHEN 'base' THEN NULL WHEN 'sibling' THEN sibling ELSE branch END,
           prior_start, CASE r.key WHEN 'future' THEN deadline WHEN 'expired' THEN prior_start ELSE now() END,
           CASE r.key WHEN 'expired' THEN now() WHEN 'dispatch' THEN deadline END,
           '{"internal":"never-project"}'::jsonb
      FROM public.rbac_roles r WHERE r.organization_id = home
       AND r.key IN ('base','dispatch','sibling','future','expired','inactive');
  INSERT INTO public.rbac_user_role_assignments
    (id, organization_id, user_id, role_id, scope_node_id, assigned_at, effective_from, revoked_at)
    SELECT prior_grant, home, target, id, branch, prior_start, prior_start, now()
      FROM public.rbac_roles WHERE organization_id = home AND key = 'dispatch';
  INSERT INTO public.rbac_user_role_assignments(id, organization_id, user_id, role_id)
    SELECT foreign_grant, away, peer, id FROM public.rbac_roles WHERE organization_id = away AND key = 'dispatch';
  INSERT INTO public.rbac_user_role_assignments(organization_id, user_id, role_id, scope_node_id)
    SELECT home, legacy, id, CASE WHEN key = 'dispatch' THEN branch END FROM public.rbac_roles
     WHERE organization_id = home AND key IN ('base','dispatch');
  INSERT INTO public.decision_log(id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, timestamp)
    SELECT gen_random_uuid(), home, 'users.grant_role', 'rbac_user_role_assignment', a.id,
      'grant_user_role_v1', 'granted', jsonb_build_object('target_user_id', target, 'role_id', r.id,
        'role_key', r.key, 'scope_node_id', a.scope_node_id), 'grant_user_role_v1', prior_start
      FROM public.rbac_user_role_assignments a JOIN public.rbac_roles r ON r.id = a.role_id
     WHERE a.id IN (hidden_grant, local_grant);
  -- Vary one part of a well-formed no-assignment receipt at a time. None
  -- may count as evidence, including a valid role from the second tenant.
  INSERT INTO public.decision_log(id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, timestamp, correlation_id)
    SELECT gen_random_uuid(), home, 'users.revoke_role', 'user', target, 'revoke_user_role_v1', 'noop',
      jsonb_build_object('target_user_id',target,'scope_node_id',branch,'role_key','dispatch',
        'role_id',own.id,'idempotent_no_op',true) || bad.patch,
      'revoke_user_role_v1', prior_start, gen_random_uuid()
      FROM public.rbac_roles own
      JOIN public.rbac_roles other ON other.organization_id = away AND other.key = own.key
      CROSS JOIN LATERAL (VALUES
        (jsonb_build_object('scope_node_id',sibling)),
        (jsonb_build_object('target_user_id',legacy)),
        (jsonb_build_object('role_id',other.id)),
        (jsonb_build_object('role_key','base')),
        (jsonb_build_object('reason',jsonb_build_object('nested',true))),
        (jsonb_build_object('reason',NULL)),
        (jsonb_build_object('reason',' padded ')),
        (jsonb_build_object('scope_node_id',replace(branch::text,'-',''))),
        (jsonb_build_object('idempotent_no_op',false)),
        (jsonb_build_object('assignment_id',scoped_grant)),
        (jsonb_build_object('effective_from',now())),
        (jsonb_build_object('noop_reason','role_key_not_found'))
      ) bad(patch)
     WHERE own.organization_id = home AND own.key = 'dispatch';
  INSERT INTO public.decision_log(id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, timestamp, correlation_id)
    SELECT gen_random_uuid(), home, 'users.revoke_role', 'user', target, 'revoke_user_role_v1', 'noop',
      jsonb_build_object('target_user_id',target,'scope_node_id',node,'role_key',role_name,
        'noop_reason','role_key_not_found','idempotent_no_op',true) || patch,
      'revoke_user_role_v1', prior_start, gen_random_uuid()
      FROM (VALUES (sibling,'missing','{}'::jsonb), (branch,'dispatch','{}'::jsonb),
                   (branch,'','{}'::jsonb), (branch,' missing ','{}'::jsonb),
                   (branch,'missing','{"reason":{"nested":true}}'::jsonb),
                   (branch,'missing','{"reason":false}'::jsonb),
                   (branch,'missing','{"role_id":null}'::jsonb)) bad(node,role_name,patch);

  expected_local := jsonb_build_object('id',local_grant,'role_key','base','scope_node_id',NULL);
  expected := jsonb_build_array(expected_local,
    jsonb_build_object('id',scoped_grant,'role_key','dispatch','scope_node_id',branch));
  PERFORM pg_temp.act_as(manager);
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(public.user_has_capability_v1('users.manage')
    AND NOT public.user_has_capability_v1('access_policy.read')
    AND NOT EXISTS (SELECT FROM public.organization_memberships WHERE user_id = target),
    'Users manager lacks Access Control and target membership access');
  page := api.ui_list_resource_v1('user_directory', jsonb_build_object('id',target));
  item := page#>'{items,0}';
  RETURN NEXT is(item->'active_role_assignments', expected,
    'Users list exposes only exact active IDs, keys and scopes at the inclusive start and exclusive end');
  RETURN NEXT ok(page->'keys' ? 'active_role_assignments' AND jsonb_array_length(page->'items') = 1
    AND item @> jsonb_build_object('id',target,'organization_id',home,'active_role_count',2)
    AND item->'active_role_keys' = '["base","dispatch"]'::jsonb, 'legacy rollups match the eligible rows');
  RETURN NEXT is(api.ui_get_resource_v1('user_directory', target), item, 'Users get and list agree');
  RETURN NEXT is(api.ui_get_resource_v1('user_directory', legacy)->'active_role_keys', '["base"]'::jsonb,
    'pre-enrollment home account retains only its unscoped role');
  RETURN NEXT is(api.ui_get_resource_v1('user_directory', peer), NULL::jsonb, 'other tenant user is invisible');
  page := api.ui_list_user_security_actions_v1(target, 5);
  RETURN NEXT ok(page->>'total' = '1' AND page#>>'{rows,0,resource_id}' = local_grant::text,
    'Users history excludes sibling assignments and malformed or foreign no-ops from rows and totals');
  RETURN NEXT throws_ok($q$SELECT api.ui_list_resource_v1('rbac_user_role_assignments')$q$,
    '42501', NULL, 'Users cannot list the assignment resource');
  RETURN NEXT ok(NOT EXISTS (SELECT FROM public.v_rbac_user_role_assignment_directory WHERE id = scoped_grant),
    'direct assignment directory read also respects the independent capability');

  PERFORM pg_temp.act_as(auditor);
  RETURN NEXT throws_ok($q$SELECT api.ui_list_resource_v1('user_directory')$q$,
    '42501', NULL, 'Access Control does not confer Users read access');
  page := api.ui_list_resource_v1('rbac_user_role_assignments', jsonb_build_object('user_id',target));
  RETURN NEXT ok(page->'keys' ?& ARRAY['scope_node_id','effective_from','effective_to']
    AND NOT (page->'keys' ? 'metadata') AND jsonb_array_length(page->'items') = 3
    AND page->'items' @> jsonb_build_array(
      jsonb_build_object('id',local_grant,'scope_node_id',NULL,'effective_to',NULL),
      jsonb_build_object('id',scoped_grant,'scope_node_id',branch,'effective_from',now(),'effective_to',deadline),
      jsonb_build_object('id',prior_grant,'scope_node_id',branch,'revoked_at',now(),'effective_from',prior_start)),
    'Access Control list returns the current pair and the exact previous revoke but no raw metadata');
  item := api.ui_get_resource_v1('rbac_user_role_assignments', scoped_grant);
  RETURN NEXT ok(item @> jsonb_build_object('id',scoped_grant,'role_key','dispatch','scope_node_id',branch,
    'organization_id',home,'user_id',target,'effective_from',now(),'effective_to',deadline,'revoked_at',NULL)
    AND NOT (item ? 'metadata') AND item->>'user_email' IS NULL,
    'assignment get verifies the grant window without exposing target contact data to an RBAC-only reader');
  RETURN NEXT is(api.ui_get_resource_v1('rbac_user_role_assignments', hidden_grant), NULL::jsonb,
    'sibling grant is not addressable by ID');
  RETURN NEXT is(api.ui_get_resource_v1('rbac_user_role_assignments', foreign_grant), NULL::jsonb,
    'secondary membership cannot expose another tenant role');
  PERFORM pg_temp.act_as(blocked);
  RETURN NEXT throws_ok($q$SELECT api.ui_list_resource_v1('user_directory')$q$,
    '42501', NULL, 'unassigned member cannot list Users');
  RETURN NEXT throws_ok($q$SELECT api.ui_list_resource_v1('rbac_user_role_assignments')$q$,
    '42501', NULL, 'unassigned member cannot list Access Control');
  RESET ROLE;

  UPDATE public.hierarchy_nodes SET is_active = false WHERE id = branch;
  PERFORM pg_temp.act_as(manager);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(api.ui_get_resource_v1('user_directory', target)->'active_role_assignments',
    jsonb_build_array(expected_local), 'inactive branch hides only scoped roles');
  RESET ROLE;
  UPDATE public.hierarchy_nodes SET is_active = true WHERE id = branch;
  UPDATE public.organization_memberships SET valid_from = prior_start, valid_to = now()
    WHERE organization_id = home AND user_id = target;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(api.ui_get_resource_v1('user_directory', target)->'active_role_assignments', '[]'::jsonb,
    'invisible lapsed target membership cannot fall back to legacy eligibility');
  RESET ROLE;
  UPDATE public.organization_memberships SET valid_to = NULL WHERE organization_id = home AND user_id = target;
  UPDATE public.users SET status = 'suspended' WHERE id = target;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(api.ui_get_resource_v1('user_directory', target)->'active_role_assignments', '[]'::jsonb,
    'suspended user has no active grants');
  RESET ROLE;
  UPDATE public.users SET status = 'active' WHERE id = target;
  SET LOCAL ROLE authenticated;
  receipt := api.revoke_user_role_v1(jsonb_build_object('organization_id',home,'target_user_id',target,
    'role_key','dispatch','assignment_id',scoped_grant,'scope_node_id',branch,'reason','Exact readback'), branch);
  page := api.ui_list_user_security_actions_v1(target, 5);
  RETURN NEXT ok(receipt->>'action' = 'revoked' AND page->>'total' = '2'
    AND page#>>'{rows,0,id}' = receipt->>'settings_resolution_id'
    AND page#>>'{rows,0,correlation_id}' = receipt->>'correlation_id'
    AND page#>>'{rows,0,resource_id}' = scoped_grant::text
    AND page#>>'{rows,0,decision_inputs,scope_node_id}' = branch::text,
    'Users verifies the scoped revoke through its own correlated security action');
  RETURN NEXT is(api.ui_get_resource_v1('user_directory', target)->'active_role_assignments',
    jsonb_build_array(expected_local), 'exact revoke removes that assignment and leaves the tenant role');
  receipt := api.revoke_user_role_v1(jsonb_build_object('organization_id',home,'target_user_id',target,
    'role_key','dispatch','scope_node_id',branch,'reason','Already absent'), branch);
  page := api.ui_list_user_security_actions_v1(target, 5);
  RETURN NEXT ok(receipt @> '{"action":"noop","rbac_user_role_assignment_id":null}'::jsonb
    AND page->>'total' = '3' AND page->'rows' @> jsonb_build_array(jsonb_build_object(
      'id',receipt->'settings_resolution_id','correlation_id',receipt->'correlation_id',
      'resource_type','user','resource_id',target,'decision_outcome','noop',
      'decision_inputs',jsonb_build_object('scope_node_id',branch,'role_id',receipt->'role_id',
        'role_key','dispatch','reason','Already absent','idempotent_no_op',true))),
    'a second scoped revoke without an assignment ID has its own visible user decision');
  receipt := api.revoke_user_role_v1(jsonb_build_object('organization_id',home,'target_user_id',target,
    'role_key','missing','scope_node_id',branch,'reason','Unknown key'), branch);
  page := api.ui_list_user_security_actions_v1(target, 5);
  RETURN NEXT ok(page->>'total' = '4' AND page->'rows' @> jsonb_build_array(jsonb_build_object(
    'id',receipt->'settings_resolution_id','resource_id',target,'decision_inputs',jsonb_build_object(
      'role_key','missing','scope_node_id',branch,'noop_reason','role_key_not_found'))),
    'an unknown-key decision stays bound to the visible branch');
  RESET ROLE;
  -- Model a previous transaction with the same writer payload. The later
  -- role postdates this receipt and ties the live one (now() is stable).
  INSERT INTO public.decision_log(id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, timestamp, correlation_id)
    SELECT gen_random_uuid(), home, decision_category, resource_type, target,
      decision_point, decision_outcome, decision_inputs, performed_by_system, prior_start, gen_random_uuid()
      FROM public.decision_log
     WHERE organization_id = home AND id = (receipt->>'settings_resolution_id')::uuid;
  SET LOCAL ROLE authenticated;
  history := api.ui_list_user_security_actions_v1(target, 5)->'rows';
  RETURN NEXT is(jsonb_array_length(history), 5, 'both missing-key decisions are visible before creation');
  RESET ROLE;
  INSERT INTO public.rbac_roles(organization_id, key, name) VALUES (home, 'missing', 'Created later');
  SET LOCAL ROLE authenticated;
  page := api.ui_list_user_security_actions_v1(target, 5);
  RETURN NEXT ok(page->>'total' = '5' AND jsonb_array_length(page->'rows') = 5
    AND page->'rows' @> history AND history @> (page->'rows'),
    'creating the key preserves all no-ops and excludes sibling and malformed receipts from rows and totals');
  RETURN NEXT ok(EXISTS (
    SELECT FROM jsonb_array_elements(page->'rows') entry
     WHERE entry->'id' = receipt->'settings_resolution_id' AND entry->'correlation_id' = receipt->'correlation_id'
       AND entry->'decision_inputs' = jsonb_build_object('target_user_id',target,'scope_node_id',branch,
         'role_key','missing','reason','Unknown key','noop_reason','role_key_not_found','idempotent_no_op',true)
  ), 'the original missing-key receipt is unchanged and has no retroactive role ID');
  receipt := api.revoke_user_role_v1(jsonb_build_object('target_user_id',target,
    'role_key','missing','scope_node_id',branch), branch);
  page := api.ui_list_user_security_actions_v1(target, 6);
  RETURN NEXT ok(page->>'total' = '6' AND page->'rows' @> history AND receipt->>'role_id' IS NOT NULL
    AND EXISTS (
      SELECT FROM jsonb_array_elements(page->'rows') entry
       WHERE entry->'id' = receipt->'settings_resolution_id'
         AND entry->'decision_inputs' = jsonb_build_object('target_user_id',target,'scope_node_id',branch,
           'role_key','missing','role_id',receipt->'role_id','idempotent_no_op',true)
    ), 'a later revoke of the now-known role has a separate exact ID and no missing-key reason');
  PERFORM pg_temp.act_as(auditor);
  item := api.ui_get_resource_v1('rbac_user_role_assignments', scoped_grant);
  RETURN NEXT ok(item @> jsonb_build_object('id',scoped_grant,'scope_node_id',branch,'revoked_at',now(),
    'effective_from',now(),'effective_to',deadline), 'the same revoked ID and window remain verifiable');
  page := api.ui_list_resource_v1('rbac_user_role_assignments', jsonb_build_object(
    'organization_id',home,'user_id',target,'role_id',item->'role_id'), 100, 0, NULL);
  RETURN NEXT ok(page @> '{"offset":0,"total":2,"has_more":false}'::jsonb
    AND page->'items' @> jsonb_build_array(jsonb_build_object('id',prior_grant,'revoked_at',now()),
                                          jsonb_build_object('id',scoped_grant,'revoked_at',now())),
    'Access Control can verify the entire revoked history for the absent tuple');
  RESET ROLE;
  UPDATE public.organization_memberships SET valid_to = now() WHERE user_id = target AND organization_id = home;
  PERFORM pg_temp.act_as(manager);
  SET LOCAL ROLE authenticated;
  page := api.ui_list_user_security_actions_v1(target, 5);
  RETURN NEXT ok(page->>'total' = '2' AND page->'rows' @> jsonb_build_array(
    jsonb_build_object('resource_id',scoped_grant,'decision_outcome','revoked'),
    jsonb_build_object('resource_id',local_grant,'decision_outcome','granted')),
    'a lapsed target hides no-assignment decisions while preserving actual revoke history');
  RESET ROLE;
  UPDATE public.organization_memberships SET valid_to = NULL WHERE user_id = target AND organization_id = home;
  UPDATE public.organization_memberships SET is_active = false WHERE user_id IN (auditor,manager) AND organization_id = home;
  PERFORM pg_temp.act_as(auditor);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(api.ui_get_resource_v1('rbac_user_role_assignments', scoped_grant), NULL::jsonb,
    'lapsed reader cannot retrieve even historical evidence');
  PERFORM pg_temp.act_as(manager);
  RETURN NEXT is(api.ui_get_resource_v1('user_directory', target)->'active_role_assignments', '[]'::jsonb,
    'lapsed reader loses even unscoped evidence');
  RETURN NEXT is(api.ui_list_user_security_actions_v1(target, 5)->'rows', '[]'::jsonb,
    'lapsed reader loses tenant and scoped role history');
  RESET ROLE;
  UPDATE public.organization_memberships SET is_active = true WHERE user_id IN (auditor,manager) AND organization_id = home;

  -- Before enrollment the two unscoped write paths still work. Neither can
  -- select a raw assignment, acquire hierarchy access or use the other path.
  PERFORM pg_temp.act_as(old_manager);
  SET LOCAL ROLE authenticated;
  receipt := api.grant_user_role_v1(jsonb_build_object('target_user_id',target,'role_key','extra'));
  extra_grant := (receipt->>'rbac_user_role_assignment_id')::uuid;
  page := api.ui_list_resource_v1('user_directory', jsonb_build_object('id',target));
  item := api.ui_get_resource_v1('user_directory',target);
  RETURN NEXT ok(receipt->>'action' = 'granted' AND item = page#>'{items,0}'
    AND item->'active_role_assignments' = jsonb_build_array(expected_local,
      jsonb_build_object('id',extra_grant,'role_key','extra','scope_node_id',NULL)),
    'pre-enrollment Users manager verifies a new unscoped assignment through list and get');
  RETURN NEXT ok(NOT EXISTS (SELECT FROM public.rbac_user_role_assignments WHERE user_id = target)
    AND api.ui_get_resource_v1('user_directory', peer) IS NULL,
    'Users fallback grants no raw or foreign access');
  RETURN NEXT throws_ok($q$SELECT api.ui_list_resource_v1('rbac_user_role_assignments')$q$,
    '42501', NULL, 'pre-enrollment Users manager has no Access Control read');
  page := api.ui_list_user_security_actions_v1(target, 10);
  RETURN NEXT ok(page->>'total' = '2' AND page->'rows' @> jsonb_build_array(jsonb_build_object(
    'id',receipt->'settings_resolution_id','resource_id',extra_grant)),
    'pre-enrollment Users history contains only unscoped decisions');
  receipt := api.revoke_user_role_v1(jsonb_build_object('target_user_id',target,'role_key','extra',
    'assignment_id',extra_grant));
  RETURN NEXT ok(receipt->>'action' = 'revoked' AND
    api.ui_get_resource_v1('user_directory',target)->'active_role_assignments' = jsonb_build_array(expected_local),
    'pre-enrollment Users revoke removes the exact ID');

  PERFORM pg_temp.act_as(old_approver);
  receipt := api.rbac_grant_role_v1(jsonb_build_object('user_id',target,'role_id',extra_role));
  extra_grant := (receipt->>'rbac_user_role_assignment_id')::uuid;
  item := api.ui_get_resource_v1('rbac_user_role_assignments',extra_grant);
  page := api.ui_list_resource_v1('rbac_user_role_assignments',jsonb_build_object('user_id',target));
  RETURN NEXT ok(receipt->>'action' = 'granted' AND page->>'total' = '3'
    AND page->'items' @> jsonb_build_array(item) AND item @> jsonb_build_object(
      'id',extra_grant,'role_id',extra_role,'organization_id',home,'user_id',target,'scope_node_id',NULL,
      'effective_from',receipt->'effective_from','effective_to',NULL,'revoked_at',NULL,
      'assigned_by_user_id',NULL,'user_email',NULL) AND NOT item ? 'metadata',
    'pre-enrollment approver verifies the exact window with no actor, contact or metadata disclosure');
  RETURN NEXT ok(NOT EXISTS (SELECT FROM public.rbac_user_role_assignments WHERE user_id = target)
    AND api.ui_get_resource_v1('rbac_user_role_assignments',foreign_grant) IS NULL
    AND api.ui_get_resource_v1('rbac_user_role_assignments',hidden_grant) IS NULL
    AND api.ui_get_resource_v1('rbac_user_role_assignments',scoped_grant) IS NULL,
    'approver fallback excludes raw, foreign, sibling and revoked scoped rows');
  RETURN NEXT throws_ok($q$SELECT api.ui_list_resource_v1('user_directory')$q$,
    '42501', NULL, 'pre-enrollment Access Control approver has no Users read');
  receipt := api.rbac_revoke_role_v1(jsonb_build_object('assignment_id',extra_grant));
  item := api.ui_get_resource_v1('rbac_user_role_assignments',extra_grant);
  RETURN NEXT ok(receipt->>'action' = 'revoked' AND item @> jsonb_build_object(
    'id',extra_grant,'revoked_at',now(),'scope_node_id',NULL,'revoked_by_user_id',NULL),
    'pre-enrollment approver verifies the exact revoke');
  PERFORM pg_temp.act_as(viewer);
  RETURN NEXT ok(api.ui_get_resource_v1('user_directory',target)->'active_role_assignments' = '[]'::jsonb
    AND api.ui_get_resource_v1('rbac_user_role_assignments',local_grant) IS NULL,
    'read capabilities alone do not authorize the pre-enrollment write readback');
  RESET ROLE;
  INSERT INTO public.organization_memberships(organization_id,user_id,valid_from,valid_to,is_active) VALUES
    (home,old_manager,prior_start,now(),true), (home,old_approver,prior_start,NULL,false);
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(old_manager);
  RETURN NEXT is(api.ui_get_resource_v1('user_directory',target)->'active_role_assignments','[]'::jsonb,
    'expired home membership cannot use the Users fallback');
  PERFORM pg_temp.act_as(old_approver);
  RETURN NEXT is(api.ui_get_resource_v1('rbac_user_role_assignments',local_grant),NULL::jsonb,
    'revoked home membership cannot use the Access Control fallback');
  RESET ROLE;
  DELETE FROM public.organization_memberships WHERE organization_id = home AND user_id IN (old_manager,old_approver);
  INSERT INTO public.organization_lifecycle(organization_id, status) VALUES (home, 'suspended');
  PERFORM pg_temp.act_as(old_manager);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok($q$SELECT api.ui_list_resource_v1('user_directory')$q$,
    '42501', NULL, 'a suspended tenant loses Users read access');
  PERFORM pg_temp.act_as(old_approver);
  RETURN NEXT throws_ok($q$SELECT api.ui_list_resource_v1('rbac_user_role_assignments')$q$,
    '42501', NULL, 'a suspended tenant loses pre-enrollment assignment readback');
  PERFORM pg_temp.act_as(manager);
  RETURN NEXT throws_ok($q$SELECT api.ui_list_resource_v1('user_directory')$q$,
    '42501', NULL, 'a suspended tenant loses enrolled Users read access');
  PERFORM pg_temp.act_as(auditor);
  RETURN NEXT throws_ok($q$SELECT api.ui_list_resource_v1('rbac_user_role_assignments')$q$,
    '42501', NULL, 'a suspended tenant loses assignment read access');
  RESET ROLE;
END;
$test$;

SELECT * FROM pg_temp.check_directories();
SELECT * FROM finish();
ROLLBACK;
