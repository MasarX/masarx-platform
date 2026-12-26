-- Staff with tasks.write create tasks by hand and put them back in the queue, in their own tenant only.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(48);

CREATE FUNCTION pg_temp.act_as(p_user uuid, p_role text DEFAULT 'authenticated')
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true);
  PERFORM set_config('request.jwt.claim.role', p_role, true);
  PERFORM set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', p_user, 'role', p_role))::text, true);
END;
$$;

CREATE TEMP TABLE f AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS other_org, gen_random_uuid() AS client,
  gen_random_uuid() AS ops, gen_random_uuid() AS driver, gen_random_uuid() AS outsider, gen_random_uuid() AS client_user,
  gen_random_uuid() AS sender, gen_random_uuid() AS sender_user, gen_random_uuid() AS suspended, gen_random_uuid() AS peer, NULL::uuid AS task;
GRANT SELECT, UPDATE ON f TO authenticated;
INSERT INTO public.organizations(id, name, slug)
  SELECT org, 'Manual task fixture', 'pgt-mt-' || org FROM f UNION ALL SELECT other_org, 'Other fixture', 'pgt-mt-' || other_org FROM f;
INSERT INTO public.clients(id, organization_id, name, slug, sla_tier, status, settings_override)
  SELECT client, org, 'Fixture client', 'pgt-mt-' || left(client::text, 8), 'standard', 'active', '{}' FROM f;
INSERT INTO public.senders(id, client_id, name, status) SELECT sender, client, 'Fixture sender', 'active' FROM f;
INSERT INTO public.users(id, organization_id, access_scope_id, email, full_name, user_type, status, access_scope_type)
  SELECT u.id, u.o, u.c, u.id || '@example.test', 'Fixture user', u.kind, CASE WHEN u.id = f.suspended THEN 'suspended' ELSE 'active' END, u.scope
  FROM f, LATERAL (VALUES (ops, org, NULL::uuid, 'ops_admin', 'tenant'), (driver, org, NULL, 'driver', 'tenant'),
    (outsider, other_org, NULL, 'ops_admin', 'tenant'), (client_user, org, client, 'client_admin', 'client'),
    (sender_user, org, sender, 'sender_user', 'sender'), (suspended, org, NULL, 'ops_admin', 'tenant'), (peer, org, NULL, 'ops_admin', 'tenant')) u(id, o, c, kind, scope);
INSERT INTO public.rbac_user_role_assignments(organization_id, user_id, role_id)
  SELECT u.o, u.id, r.role_id FROM f, LATERAL (VALUES (ops, org, 'ops_admin'), (driver, org, 'driver'), (outsider, other_org, 'ops_admin')) u(id, o, role),
  LATERAL public.provision_rbac_roles_from_templates_v1(u.o, ARRAY[u.role], NULL) r ON CONFLICT DO NOTHING;

SELECT ok(has_function_privilege('authenticated', sig, 'EXECUTE') AND NOT has_function_privilege('anon', sig, 'EXECUTE'), sig || ' is for signed-in callers only')
FROM unnest(ARRAY['api.create_manual_task_v1(text,text,text,text,text,text,integer,timestamptz,uuid)',
  'api.ui_get_manual_task_options_v1()', 'api.unassign_task_v1(uuid,text,text)']) sig;
SELECT ok(to_regprocedure('api.create_task_v1(text,jsonb,text,uuid,text,integer,integer,text,jsonb)') IS NULL, 'the unrestricted create stays out of the browser schema');

SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(ops) FROM f;
SELECT is((SELECT jsonb_agg(t->>'key' ORDER BY t->>'key') FROM jsonb_array_elements(api.ui_get_manual_task_options_v1()->'task_types') t),
  '["general_task","manual_review"]'::jsonb, 'only types marked manual_create are offered');
SELECT ok(api.ui_get_manual_task_options_v1()->'queues' ? 'dispatch', 'queues come from the catalog');
SELECT throws_ok(format('SELECT api.create_manual_task_v1(%L, ''x'', ''t'')', kind), '22023', 'manual_task_type_not_allowed', kind || ' cannot be made by hand')
FROM unnest(ARRAY['wallet_withdrawal_request', 'settings_approval', 'route_stop_execute', 'nope']) kind;
SELECT throws_ok('SELECT api.create_manual_task_v1(''general_task'', ''  '', ''s'')', '22023', 'manual_task_subject_invalid', 'a title is required');
SELECT throws_ok('SELECT api.create_manual_task_v1(''general_task'', ''x'', '''')', '22023', 'manual_task_idempotency_key_invalid', 'a retry key is required');
SELECT throws_ok('SELECT api.create_manual_task_v1(''general_task'', ''x'', ''q'', NULL, NULL, ''made_up'')', '22023', 'manual_task_queue_not_allowed', 'an unknown queue is refused');
SELECT throws_ok('SELECT api.create_manual_task_v1(''general_task'', ''x'', ''d'', NULL, NULL, NULL, NULL, now() - interval ''1 hour'')', '22023', 'manual_task_due_in_past', 'a past due time is refused');
SELECT throws_ok(format('SELECT api.create_manual_task_v1(''general_task'', ''x'', ''a'', NULL, NULL, NULL, NULL, NULL, %L)', outsider), '42501', 'manual_task_assignee_forbidden', 'nobody outside the tenant can be given a task') FROM f;
SELECT throws_ok(format('SELECT api.create_manual_task_v1(''general_task'', ''x'', %L, NULL, NULL, NULL, NULL, NULL, %L)', who, id), '42501', 'manual_task_assignee_forbidden', who || ' cannot be given a task')
FROM f, LATERAL (VALUES ('client', client_user), ('sender', sender_user), ('suspended', suspended)) v(who, id);

UPDATE f SET task = (api.create_manual_task_v1('general_task', 'Call the depot', 'one', 'Ask about the gate', 'GATE-7', 'dispatch', 20,
  now() + interval '2 hours', driver)->>'task_id')::uuid;
SELECT is(api.create_manual_task_v1('general_task', 'Call the depot', 'one', 'Ask about the gate', 'GATE-7', 'dispatch', 20,
  now() + interval '2 hours', driver)->>'status', 'existing', 'a retry makes one task') FROM f;
SELECT throws_ok('SELECT api.create_manual_task_v1(''general_task'', ''Another title'', ''one'')', '23505', 'manual_task_idempotency_conflict', 'a changed retry is a conflict');
SELECT is(row_to_json(t)::jsonb - 'id', jsonb_build_object('subject', 'Call the depot', 'description', 'Ask about the gate', 'reference', 'GATE-7',
  'queue_key', 'dispatch', 'priority', 20, 'sla_minutes', 120, 'assigned_to', f.driver, 'client_id', NULL, 'resource_type', NULL,
  'allowed_actions', '["resolve","escalate","snooze"]'::jsonb), 'the queue reads back everything the person wrote')
FROM f, LATERAL (SELECT id, subject, description, reference, queue_key, priority, sla_minutes, assigned_to, client_id, resource_type, allowed_actions
  FROM api.tasks_controls_v1 v WHERE v.id = f.task) t;
SELECT is(api.ui_get_resource_v1('tasks', task)->>'description', 'Ask about the gate', 'the shared read returns the note') FROM f;
SELECT is((SELECT e.actor_user_id FROM public.task_events e WHERE e.task_id = f.task AND e.event_type = 'created'), f.ops, 'the task says who made it') FROM f;

-- Giving a task that exists to someone
SELECT throws_ok(format('SELECT * FROM api.assign_task_v1(%L, %L, %L)', task, id, 'give-' || who), '42501', NULL, who || ' cannot be given an open task')
FROM f, LATERAL (VALUES ('client', client_user), ('sender', sender_user), ('suspended', suspended), ('outsider', outsider)) v(who, id);
SELECT is((SELECT v.assigned_to FROM api.tasks_controls_v1 v WHERE v.id = f.task), f.driver, 'a refused change keeps the driver') FROM f;
SELECT lives_ok(format('SELECT * FROM api.assign_task_v1(%L, %L, ''give-peer'')', task, peer), 'a colleague can be given it') FROM f;
SELECT lives_ok(format('SELECT * FROM api.assign_task_v1(%L, %L, ''give-driver'')', task, driver), 'and a driver') FROM f;
RESET ROLE;
UPDATE public.users SET status = 'suspended' FROM f WHERE users.id = f.peer;
SET LOCAL ROLE authenticated;
SELECT lives_ok(format('SELECT * FROM api.assign_task_v1(%L, %L, ''give-peer'')', task, peer), 'a repeated call stays harmless after the person left') FROM f;
SELECT is((SELECT v.assigned_to FROM api.tasks_controls_v1 v WHERE v.id = f.task), f.driver, 'and changes nothing') FROM f;
RESET ROLE;
SELECT is(public.resolve_task_assignee_user_v1(org, NULL, jsonb_build_object('assigned_to_user_id', id)), expected, who || ' as the default person of a task type')
FROM f, LATERAL (VALUES ('driver', driver, driver), ('client', client_user, NULL::uuid), ('suspended', suspended, NULL)) v(who, id, expected);
SET LOCAL ROLE authenticated;

-- Return to queue
SELECT pg_temp.act_as(driver) FROM f;
SELECT throws_ok('SELECT api.ui_get_manual_task_options_v1()', '42501', 'manual_task_forbidden', 'a driver cannot see the form');
SELECT throws_ok('SELECT api.create_manual_task_v1(''general_task'', ''x'', ''drv'')', '42501', 'manual_task_forbidden', 'a driver cannot create a task');
SELECT throws_ok(format('SELECT * FROM api.unassign_task_v1(%L, ''drv'')', task), NULL, NULL, 'a driver cannot return a task') FROM f;
SELECT pg_temp.act_as(outsider) FROM f;
SELECT throws_ok(format('SELECT * FROM api.unassign_task_v1(%L, ''out'')', task), '42501', NULL, 'another tenant cannot return it') FROM f;
SELECT is((SELECT count(*) FROM api.tasks_controls_v1 v WHERE v.id = f.task), 0::bigint, 'nor see it') FROM f;
SELECT pg_temp.act_as(client_user) FROM f;
SELECT throws_ok('SELECT api.create_manual_task_v1(''general_task'', ''x'', ''cl'')', '42501', 'manual_task_forbidden', 'a client cannot create a task');
SELECT throws_ok(format('SELECT * FROM api.unassign_task_v1(%L, ''cl'')', task), NULL, NULL, 'a client cannot return a task') FROM f;
SELECT is((SELECT count(*) FROM api.tasks_controls_v1 v WHERE v.id = f.task), 0::bigint, 'nor see it') FROM f;
SELECT pg_temp.act_as(NULL, 'anon');
SELECT throws_ok('SELECT api.create_manual_task_v1(''general_task'', ''x'', ''an'')', '42501', 'manual_task_forbidden', 'a caller without a user is refused');
SELECT pg_temp.act_as(ops) FROM f;
SELECT ok((SELECT u.task_event_id IS NOT NULL FROM api.unassign_task_v1(f.task, 'back') u), 'ops returns the task') FROM f;
SELECT ok((SELECT v.assigned_to IS NULL FROM api.tasks_controls_v1 v WHERE v.id = f.task), 'it has no owner again') FROM f;
SELECT lives_ok(format('SELECT * FROM api.unassign_task_v1(%L, ''back'')', task), 'a retry is harmless') FROM f;
SELECT is((SELECT count(*) FROM public.task_events e WHERE e.task_id = f.task AND e.event_type = 'unassigned'), 1::bigint, 'and recorded once') FROM f;

SELECT * FROM finish();
ROLLBACK;
