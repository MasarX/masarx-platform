-- pgTAP: only the organization itself and platform staff hand out roles and permissions. A client account gets the
-- permissions for its own client through the real approval, and every refusal is paired with an account that may.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

CREATE TEMP TABLE f AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS other_org, gen_random_uuid() AS client, gen_random_uuid() AS sender, gen_random_uuid() AS ops, gen_random_uuid() AS second_ops,
  gen_random_uuid() AS staff, gen_random_uuid() AS other_ops, gen_random_uuid() AS client_user, gen_random_uuid() AS sender_user, gen_random_uuid() AS account, gen_random_uuid() AS driver, gen_random_uuid() AS fleet, gen_random_uuid() AS dispatcher, gen_random_uuid() AS role;
GRANT SELECT ON f TO authenticated;
INSERT INTO organizations (id, name, slug) SELECT o, 'Role level', 'role-level-' || o FROM f, unnest(ARRAY[org, other_org]) o;
INSERT INTO clients (id, organization_id, name, slug, status) SELECT client, org, 'Client', 'role-level-' || client, 'active' FROM f;
INSERT INTO senders (id, client_id, name, brand_name, status) SELECT sender, client, 'Sender', 'Sender', 'active' FROM f;
INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT u.id, u.org, u.id || '@example.invalid', u.type, u.type, 'active', u.level, u.level_id FROM f, LATERAL (VALUES
  (ops, org, 'ops_admin', 'tenant', NULL::uuid), (second_ops, org, 'ops_admin', 'tenant', NULL), (staff, org, 'super_admin', 'platform', NULL), (other_ops, other_org, 'ops_admin', 'tenant', NULL),
  (account, org, 'driver', 'tenant', NULL), (driver, org, 'driver', 'tenant', NULL), (fleet, org, 'fleet_manager', 'tenant', NULL), (dispatcher, org, 'dispatcher', 'tenant', NULL), (client_user, org, 'client_admin', 'client', client), (sender_user, org, 'sender_user', 'sender', sender)) AS u(id, org, type, level, level_id);
INSERT INTO rbac_roles (id, organization_id, key, name) SELECT role, org, 'role_level', 'Role level' FROM f;

CREATE FUNCTION pg_temp.act(p_user UUID) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', p_user::text, TRUE), set_config('request.jwt.claim.role', 'authenticated', TRUE),
         set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, TRUE);
$$;
CREATE FUNCTION pg_temp.open_task() RETURNS UUID LANGUAGE sql SECURITY DEFINER AS $$
  SELECT t.id FROM public.manual_review_tasks t, pg_temp.f WHERE t.organization_id = f.org AND t.status <> 'resolved' ORDER BY t.created_at DESC, t.id LIMIT 1;
$$;
-- One operator asks for the access rule and another approves it.
CREATE FUNCTION pg_temp.limited_role(p_user UUID, p_level TEXT, p_id UUID) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_policy JSONB; v_outcome TEXT;
BEGIN
  SELECT jsonb_build_object('assignments', jsonb_build_object('user_id', jsonb_build_object(p_user, jsonb_build_array('access_editor'))),
    'roles', cached_value->'roles' || '[{"key": "access_editor", "label": "Access editor", "capability_keys": ["access_policy.read", "access_policy.request", "access_policy.approve", "users.manage", "manual_review.resolve"]}]')
    INTO v_policy FROM public.settings WHERE category = 'access_control_policy' AND scope_type = 'global';
  PERFORM pg_temp.act(ops) FROM f;
  SET LOCAL ROLE authenticated;
  PERFORM api.ui_request_access_policy_change_v1(v_policy, p_level, p_id, 'Role level test');
  PERFORM pg_temp.act(second_ops) FROM f;
  SELECT resolution_outcome INTO v_outcome FROM api.resolve_manual_review_task_v1(pg_temp.open_task(), 'approved', 'Role level test');
  RESET ROLE;
  RETURN v_outcome;
END;
$$;
SELECT is(pg_temp.limited_role(client_user, 'client', client), 'approved', 'two operators give a client account an access role for its own client') FROM f;
SELECT is(pg_temp.limited_role(sender_user, 'sender', sender), 'approved', 'and a sender account one for its own sender') FROM f;

CREATE TEMP TABLE asked AS SELECT gen_random_uuid() AS id, 'nobody'::text AS who LIMIT 0;
CREATE FUNCTION pg_temp.ask(p_user UUID, p_who TEXT, p_target UUID) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_id UUID := gen_random_uuid();
BEGIN
  INSERT INTO public.capability_grant_requests (id, organization_id, requested_by, target_user_id, capability_key, scope_type, reason, status)
  SELECT v_id, org, p_user, p_target, 'fleet.read', 'tenant', p_who, 'pending' FROM f;
  INSERT INTO asked VALUES (v_id, p_who);
END;
$$;
SELECT pg_temp.ask(client_user, 'client', client_user), pg_temp.ask(ops, 'ops', ops), pg_temp.ask(second_ops, 'for ops', ops), pg_temp.ask(account, 'account', account) FROM f;
GRANT SELECT ON asked TO authenticated;
-- A change of the organization's own access rule that waits for its approval.
SELECT pg_temp.act(ops) FROM f;
SET LOCAL ROLE authenticated;
SELECT lives_ok(format('SELECT api.ui_request_access_policy_change_v1(''{"assignments": {}}'', ''tenant'', %L, ''Role level test'')', org), 'an operator asks for a change that needs a second person') FROM f;
RESET ROLE;

CREATE TEMP TABLE calls AS SELECT c.* FROM f, LATERAL (VALUES
  ('rbac_create_role_v1', jsonb_build_object('key', 'role_level_new', 'name', 'New')),
  ('rbac_update_role_v1', jsonb_build_object('role_id', role, 'name', 'Changed')),
  ('rbac_grant_role_v1', jsonb_build_object('user_id', account, 'role_id', role)),
  ('rbac_revoke_role_v1', jsonb_build_object('user_id', account, 'role_id', role)),
  ('grant_user_role_v1', jsonb_build_object('target_user_id', account, 'role_key', 'role_level')),
  ('revoke_user_role_v1', jsonb_build_object('target_user_id', account, 'role_key', 'role_level')),
  ('provision_rbac_roles_from_templates_v1', jsonb_build_object('template_keys', jsonb_build_array('ops_admin'))),
  ('rbac_delete_role_v1', jsonb_build_object('role_id', role))) AS c(name, args);
GRANT SELECT ON calls TO authenticated;
CREATE TEMP TABLE before AS SELECT (SELECT count(*) FROM rbac_roles, f WHERE organization_id = org) AS roles, (SELECT count(*) FROM rbac_user_role_assignments, f WHERE organization_id = org) AS assignments;

CREATE FUNCTION pg_temp.refused(p_who TEXT, p_user UUID) RETURNS SETOF TEXT LANGUAGE plpgsql AS $$
DECLARE v_call RECORD;
BEGIN
  PERFORM pg_temp.act(p_user);
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(public.user_has_capability_v1('access_policy.approve') AND public.user_has_capability_v1('users.manage') AND public.user_has_capability_v1('manual_review.resolve'), p_who || ' holds the permissions at its own level');
  FOR v_call IN SELECT * FROM calls LOOP
    RETURN NEXT throws_ok(format('SELECT api.%I(%L::jsonb)', v_call.name, v_call.args), '42501', v_call.name || ' requires an account of the organization', format('%s cannot use %s', p_who, v_call.name));
  END LOOP;
  RETURN NEXT throws_ok(format('SELECT api.ui_review_capability_grant_request_v1(%L::jsonb)', jsonb_build_object('request_id', (SELECT id FROM asked WHERE who = 'account'), 'decision', 'approved')), '42501',
    'ui_review_capability_grant_request_v1 requires an account of the organization', p_who || ' cannot approve a permission request');
  RETURN NEXT throws_ok(format('SELECT api.resolve_manual_review_task_v1(%L, ''approved'', ''x'')', pg_temp.open_task()), '42501',
    'resolve_manual_review_task_v1 requires an account of the organization', p_who || ' cannot approve a change of the access rules');
  RESET ROLE;
END;
$$;
SELECT pg_temp.refused('a client account', client_user) FROM f;
SELECT pg_temp.refused('a sender account', sender_user) FROM f;
SELECT ok(b.roles = (SELECT count(*) FROM rbac_roles, f WHERE organization_id = org) AND b.assignments = (SELECT count(*) FROM rbac_user_role_assignments, f WHERE organization_id = org), 'no role and no assignment changed') FROM before b;
SELECT is((SELECT count(*)::int FROM asked a JOIN capability_grant_requests r USING (id) WHERE r.status <> 'pending'), 0, 'and every request still waits');

-- The organization itself.
SELECT pg_temp.act(ops) FROM f;
SET LOCAL ROLE authenticated;
SELECT throws_ok(format('SELECT api.ui_review_capability_grant_request_v1(%L::jsonb)', jsonb_build_object('request_id', id, 'decision', 'approved')), '42501',
  'ui_review_capability_grant_request_v1 cannot approve your own request', 'an operator cannot approve a request ' || CASE who WHEN 'ops' THEN 'of its own' ELSE 'for itself' END) FROM asked WHERE who IN ('ops', 'for ops');
SELECT lives_ok(format('SELECT api.ui_review_capability_grant_request_v1(%L::jsonb)', jsonb_build_object('request_id', id, 'decision', 'denied')), 'but can withdraw it') FROM asked WHERE who = 'ops';
SELECT lives_ok(format('SELECT api.ui_review_capability_grant_request_v1(%L::jsonb)', jsonb_build_object('request_id', id, 'decision', 'approved')), 'and can approve one of somebody else') FROM asked WHERE who = 'account';
SELECT throws_ok(format('SELECT api.provision_rbac_roles_from_templates_v1(%L::jsonb)', jsonb_build_object('template_keys', jsonb_build_array('ops_admin'), 'granted_by_user_id', other_ops)), '23503', NULL,
  'a role cannot be recorded as given by a person of another organization') FROM f;
SELECT lives_ok(format('SELECT api.provision_rbac_roles_from_templates_v1(%L::jsonb)', jsonb_build_object('template_keys', jsonb_build_array('ops_admin'), 'granted_by_user_id', second_ops)), 'but by a colleague') FROM f;
SELECT lives_ok(format('SELECT api.%I(%L::jsonb)', name, args), 'an operator can still use ' || name) FROM calls;
RESET ROLE;
-- The same decision through the queue task: everybody who works on tasks can finish one, but this one decides.
INSERT INTO rbac_user_role_assignments (organization_id, user_id, role_id)
SELECT org, u.id, r.id FROM f, LATERAL (VALUES (driver, 'driver'), (fleet, 'fleet_manager'), (dispatcher, 'warehouse_operator'), (ops, 'ops_admin'), (second_ops, 'ops_admin')) AS u(id, key)
  JOIN rbac_roles r ON r.key = u.key WHERE r.organization_id = f.org ON CONFLICT DO NOTHING;
CREATE FUNCTION pg_temp.queue_task() RETURNS UUID LANGUAGE sql SECURITY DEFINER AS $$
  SELECT t.id FROM public.tasks t JOIN public.task_types y ON y.id = t.task_type_id, pg_temp.f
   WHERE t.organization_id = f.org AND y.key = 'settings_approval' AND (t.metadata->>'manual_review_task_id')::uuid = pg_temp.open_task();
$$;
CREATE FUNCTION pg_temp.review() RETURNS TEXT LANGUAGE sql SECURITY DEFINER AS $$ SELECT status || COALESCE(' ' || resolution_outcome, '') FROM public.manual_review_tasks WHERE id = pg_temp.open_task() $$;
SELECT ok(user_has_permission_v1('tasks.complete', org) AND NOT user_has_capability_v1('manual_review.resolve'), 'a driver finishes tasks but does not review')
  FROM (SELECT pg_temp.act(driver), org FROM f) s;
CREATE FUNCTION pg_temp.finish(p_user UUID, p_who TEXT, p_message TEXT) RETURNS SETOF TEXT LANGUAGE plpgsql AS $$
DECLARE v_status TEXT;
BEGIN
  PERFORM pg_temp.act(p_user);
  SET LOCAL ROLE authenticated;
  FOREACH v_status IN ARRAY ARRAY['completed', 'canceled'] LOOP
    RETURN NEXT throws_ok(format('SELECT api.transition_task_v1(%L, %L, ''Role level test'')', pg_temp.queue_task(), v_status), '42501', p_message, format('%s cannot decide by setting the task to %s', p_who, v_status));
  END LOOP;
  RETURN NEXT is(pg_temp.review(), 'pending', 'and the change still waits');
  RESET ROLE;
END;
$$;
SELECT pg_temp.finish(driver, 'a driver', 'settings_approval_operator_task_resolve_v1 requires manual_review.resolve capability') FROM f;
SELECT pg_temp.finish(dispatcher, 'a dispatcher who works on tasks', 'settings_approval_operator_task_resolve_v1 requires manual_review.resolve capability') FROM f;
SELECT pg_temp.finish(fleet, 'a fleet manager', 'transition_task_v1 requires tasks.complete permission') FROM f;
SELECT pg_temp.finish(client_user, 'a client account', 'transition_task_v1 requires tenant/platform write scope') FROM f;
SELECT pg_temp.finish(ops, 'the operator who asked', 'settings_approval_operator_task_resolve_v1 cannot resolve your own request') FROM f;
SELECT pg_temp.act(second_ops) FROM f;
SET LOCAL ROLE authenticated;
CREATE TEMP TABLE decided AS SELECT pg_temp.open_task() AS id;
SELECT lives_ok(format('SELECT api.transition_task_v1(%L, ''completed'', ''Role level test'')', pg_temp.queue_task()), 'a second operator can decide through the task');
RESET ROLE;
SELECT is((SELECT resolution_outcome || ' ' || (resolved_by = second_ops)::text FROM manual_review_tasks JOIN decided USING (id), f), 'approved true', 'and is recorded as the person who approved');
SELECT pg_temp.act(ops) FROM f;
SET LOCAL ROLE authenticated;
SELECT lives_ok(format('SELECT api.ui_request_access_policy_change_v1(''{"assignments": {}}'', ''tenant'', %L, ''Role level test 2'')', org), 'an operator asks for another change') FROM f;
SELECT pg_temp.act(second_ops) FROM f;
SELECT lives_ok(format('SELECT api.resolve_manual_review_task_v1(%L, ''rejected'', ''x'')', pg_temp.open_task()), 'a second operator still decides about the access rules');
RESET ROLE;

-- The content of a task proves nothing: a workflow step of an organization can create a task of this type with any metadata.
SELECT pg_temp.act(ops) FROM f;
SET LOCAL ROLE authenticated;
SELECT lives_ok(format('SELECT api.ui_request_access_policy_change_v1(''{"assignments": {}}'', ''tenant'', %L, ''Role level test 3'')', org), 'an operator asks for a third change') FROM f;
RESET ROLE;
CREATE TEMP TABLE waiting AS SELECT pg_temp.open_task() AS change, pg_temp.queue_task() AS task, gen_random_uuid() AS other;
INSERT INTO manual_review_tasks (id, organization_id, task_type, reason, status) SELECT other, org, 'zone_override_approval', 'Role level test', 'pending' FROM waiting, f;
CREATE FUNCTION pg_temp.made_task(p_user UUID, p_org UUID, p_review UUID) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE v_template UUID; v_run UUID;
BEGIN
  PERFORM pg_temp.act(p_user);
  SET LOCAL ROLE authenticated;
  v_template := api.ui_create_workflow_template_v1(jsonb_build_object('name', 'role level ' || gen_random_uuid(), 'scope_type', 'tenant', 'scope_id', p_org))->>'workflow_template_id';
  PERFORM api.ui_create_workflow_template_step_v1(jsonb_build_object('workflow_template_id', v_template, 'operation_name', 'make_task', 'transition_condition', 'always', 'handler_key', 'task_enqueue', 'sequence_order', 1,
    'metadata', jsonb_build_object('task_type_key', 'settings_approval', 'task_metadata', jsonb_build_object('manual_review_task_id', p_review))));
  PERFORM api.ui_set_workflow_template_status_v1(v_template, 'active', 'activate');
  v_run := api.ui_start_workflow_run_v1(v_template, jsonb_build_object('organization_id', p_org), TRUE)->>'workflow_run_id';
  PERFORM api.progress_workflow_run_until_wait_v1(v_run, '{}'::jsonb, 1000, 3);
  RESET ROLE;
  RETURN (SELECT id FROM public.tasks WHERE organization_id = p_org AND metadata->>'parent_workflow_run_id' = v_run::text);
END;
$$;
-- The operator of the other organization works on tasks there.
SELECT pg_temp.act(other_ops) FROM f;
SET LOCAL ROLE authenticated;
SELECT lives_ok($$SELECT api.provision_rbac_roles_from_templates_v1('{"template_keys": ["ops_admin"]}')$$, 'another organization has its own operator role');
RESET ROLE;
INSERT INTO rbac_user_role_assignments (organization_id, user_id, role_id) SELECT other_org, other_ops, r.id FROM f JOIN rbac_roles r ON r.organization_id = other_org AND r.key = 'ops_admin' ON CONFLICT DO NOTHING;
CREATE TEMP TABLE made AS SELECT m.* FROM f, waiting, LATERAL (VALUES
  ('another organization', other_ops, pg_temp.made_task(other_ops, other_org, change), change),
  ('a colleague', second_ops, pg_temp.made_task(second_ops, org, change), change),
  ('the same organization for a review of another kind', ops, pg_temp.made_task(ops, org, other), other)) AS m(who, person, task, review);
SELECT is((SELECT count(*)::int FROM made JOIN tasks t ON t.id = made.task WHERE t.metadata->>'manual_review_task_id' = made.review::text), 3, 'three tasks name a review they were not made for');
CREATE FUNCTION pg_temp.finish_made(p_who TEXT, p_status TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_made RECORD;
BEGIN
  SELECT * INTO v_made FROM made WHERE who = p_who;
  PERFORM pg_temp.act(v_made.person);
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM api.transition_task_v1(v_made.task, p_status, 'Role level test');
    RESET ROLE;
    RAISE EXCEPTION USING ERRCODE = 'ZZ001', MESSAGE = (SELECT (SELECT status FROM public.tasks WHERE id = v_made.task) || ' ' || status || COALESCE(' ' || resolution_outcome, '') FROM public.manual_review_tasks WHERE id = v_made.review);
  EXCEPTION WHEN SQLSTATE 'ZZ001' THEN RETURN SQLERRM;
  END;
END;
$$;
SELECT is(pg_temp.finish_made(who, s), s || ' pending', format('%s: setting such a task to %s decides nothing', who, s)) FROM made, unnest(ARRAY['completed', 'canceled']) s;

-- A job without a person can close a change, but not approve it.
SELECT set_config('request.jwt.claim.sub', '', TRUE), set_config('request.jwt.claim.role', 'service_role', TRUE), set_config('request.jwt.claims', '{"role": "service_role"}', TRUE);
SELECT throws_ok(format('UPDATE public.tasks SET status = ''completed'' WHERE id = %L', task), '42501', 'settings_approval_operator_task_resolve_v1 needs a person who approves', 'a job cannot approve a change') FROM waiting;
SELECT is((SELECT status FROM manual_review_tasks WHERE id = change), 'pending', 'so a person can still decide') FROM waiting;
SELECT lives_ok(format('UPDATE public.tasks SET status = ''canceled'' WHERE id = %L', task), 'a job can close the task') FROM waiting;
SELECT is((SELECT status || ' ' || resolution_outcome FROM manual_review_tasks WHERE id = change), 'resolved rejected', 'and that ends the change as rejected') FROM waiting;

SELECT pg_temp.act(staff) FROM f;
SET LOCAL ROLE authenticated;
SELECT lives_ok($$SELECT api.rbac_create_role_v1('{"key": "role_level_staff", "name": "Staff"}')$$, 'platform staff can still add a role');
RESET ROLE;

SELECT ok(NOT has_function_privilege(r, 'public.assert_organization_level_v1(text)', 'EXECUTE'), r || ' cannot call the check itself') FROM unnest(ARRAY['anon', 'authenticated']) r;
SELECT * FROM finish();
ROLLBACK;
