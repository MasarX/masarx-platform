-- pgTAP: who may finish which task. Every task type of the shipped catalog is finished for real by a driver, a warehouse
-- worker and an operator, so a new type shows up here.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

CREATE TEMP TABLE f AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS branch, gen_random_uuid() AS driver, gen_random_uuid() AS other_driver, gen_random_uuid() AS worker, gen_random_uuid() AS fleet,
  gen_random_uuid() AS dispatcher, gen_random_uuid() AS ops, gen_random_uuid() AS staff, gen_random_uuid() AS role_ops, gen_random_uuid() AS client, gen_random_uuid() AS sender, gen_random_uuid() AS client_user, gen_random_uuid() AS sender_user, gen_random_uuid() AS other_client, gen_random_uuid() AS account;
GRANT SELECT ON f TO authenticated;
INSERT INTO organizations (id, name, slug) SELECT org, 'Task right', 'task-right-' || org FROM f;
INSERT INTO branches (id, organization_id, code, name) SELECT branch, org, 'tr-' || left(branch::text, 8), 'Branch' FROM f;
INSERT INTO clients (id, organization_id, name, slug, status) SELECT c, org, 'Client', 'tr-' || c, 'active' FROM f, unnest(ARRAY[client, other_client]) c;
INSERT INTO senders (id, client_id, name, status) SELECT sender, client, 'Sender', 'active' FROM f;
INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT client_user, org, client_user || '@example.invalid', 'Client', 'client_admin', 'active', 'client', client FROM f UNION ALL SELECT sender_user, org, sender_user || '@example.invalid', 'Sender', 'sender_user', 'active', 'sender', sender FROM f;
INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT u.id, org, u.id || '@example.invalid', u.type, u.type, 'active', u.level FROM f, LATERAL (VALUES (driver, 'driver', 'tenant'), (other_driver, 'driver', 'tenant'), (worker, 'dispatcher', 'tenant'),
  (fleet, 'fleet_manager', 'tenant'), (dispatcher, 'dispatcher', 'tenant'), (role_ops, 'dispatcher', 'tenant'), (account, 'account_manager', 'tenant'), (ops, 'ops_admin', 'tenant'), (staff, 'super_admin', 'platform')) AS u(id, type, level);
SELECT count(*) FROM f, provision_rbac_roles_from_templates_v1(org, NULL, NULL);
INSERT INTO rbac_user_role_assignments (organization_id, user_id, role_id)
SELECT org, u.id, r.id FROM f, LATERAL (VALUES (driver, 'driver'), (other_driver, 'driver'), (worker, 'warehouse_operator'), (fleet, 'fleet_manager'), (ops, 'ops_admin'), (role_ops, 'ops_admin')) AS u(id, key)
  JOIN rbac_roles r ON r.key = u.key WHERE r.organization_id = f.org ON CONFLICT DO NOTHING;
SELECT count(ensure_task_type_from_catalog_internal_v1(org, e->>'key', '{}')) FROM f, settings s, jsonb_array_elements(s.cached_value->'task_types') e WHERE s.category = 'task_type_catalog' AND s.scope_type = 'global';

CREATE TEMP TABLE working(status TEXT PRIMARY KEY);
INSERT INTO working VALUES ('open'), ('pending'), ('assigned'), ('in_progress'), ('awaiting_input'), ('snoozed'), ('escalated');

CREATE FUNCTION pg_temp.act(p_user UUID) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), TRUE), set_config('request.jwt.claim.role', CASE WHEN p_user IS NULL THEN 'service_role' ELSE 'authenticated' END, TRUE),
         set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', p_user, 'role', CASE WHEN p_user IS NULL THEN 'service_role' ELSE 'authenticated' END))::text, TRUE);
$$;
-- A task as its workflow leaves it. A settlement is about p_subject and is in the state in which the task can end.
CREATE FUNCTION pg_temp.task(p_type TEXT, p_subject UUID) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE v_task UUID := gen_random_uuid(); v_batch UUID;
BEGIN
  SET LOCAL session_replication_role = replica;
  IF p_type ~ '^(cod_|bank_deposit)' THEN
    v_batch := gen_random_uuid();
    INSERT INTO public.settlement_batches (id, organization_id, kind, scope_type, branch_id, subject_type, subject_id, status)
    SELECT v_batch, org, CASE WHEN p_type ~ '^cod' THEN 'cod' ELSE 'deposit' END, 'driver_shift', branch, 'driver', p_subject, CASE WHEN p_type ~ '_approval$' THEN 'locked' ELSE 'open' END FROM pg_temp.f;
  END IF;
  INSERT INTO public.tasks (id, organization_id, task_type_id, task_type_key, resource_type, resource_id, status, priority, metadata)
  SELECT v_task, y.organization_id, y.id, y.key, CASE WHEN v_batch IS NULL THEN 'manual' ELSE 'settlement_batch' END, COALESCE(v_batch, v_task), 'open', 3, '{}'
    FROM public.task_types y, pg_temp.f WHERE y.organization_id = f.org AND y.key = p_type;
  SET LOCAL session_replication_role = origin;
  RETURN v_task;
END;
$$;
-- Finishes a task the way the apps do, with the work session the task asks for. Returns the new status or why not.
CREATE FUNCTION pg_temp.finish(p_user UUID, p_task UUID, p_status TEXT DEFAULT 'completed') RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_type TEXT; v_session TEXT; v_payload JSONB := '{"amount": 100, "currency": "SAR"}'; v_result TEXT;
BEGIN
  SELECT task_type_key INTO v_type FROM public.tasks WHERE id = p_task;
  v_session := CASE v_type WHEN 'cod_cash_handover' THEN 'driver_shift' WHEN 'cod_cashier_count' THEN 'branch_cash_drawer' WHEN 'bank_deposit_slip_create' THEN 'branch_cash_drawer' END;
  PERFORM pg_temp.act(p_user);
  BEGIN
    SET LOCAL ROLE authenticated;
    IF v_session IS NOT NULL THEN
      SELECT v_payload || jsonb_build_object('ops_session_id', to_jsonb(s)->>'ops_session_id') INTO v_payload
        FROM api.open_ops_session_v1((SELECT jsonb_build_object('session_type', v_session, 'idempotency_key', p_task || p_user::text, 'branch_id', branch) FROM f)) s;
    END IF;
    PERFORM api.transition_task_v1(p_task, p_status, 'Task right test', v_payload);
    v_result := 'done';
  EXCEPTION WHEN OTHERS THEN
    v_result := sqlstate || ' ' || sqlerrm;
  END;
  RESET ROLE;
  RETURN v_result;
END;
$$;

-- What a person without a decision permission can finish. Everything that is not named here is work and stays open to all.
CREATE TEMP TABLE decisions(key TEXT PRIMARY KEY, permission TEXT, guard TEXT);
INSERT INTO decisions VALUES
  ('cod_manager_approval', 'settlements.write', NULL), ('bank_deposit_manager_approval', 'settlements.write', NULL), ('bank_deposit_bank_match', 'finance.write', NULL),
  ('warehouse_supervisor_approval', 'warehouse.write', NULL), ('warehouse_scan_supervisor_approval', 'warehouse.write', NULL), ('geocoding_manual_review', 'manual_review.resolve', NULL),
  ('dispatch_swap_completion', 'shipments.write', NULL), ('dispatch_pickup_escalation_review', 'shipments.write', NULL), ('dispatch_rto_pickup', 'shipments.write', NULL), ('dispatch_return_pickup', 'shipments.write', NULL),
  ('dispatch_reattempt_delivery', 'shipments.write', NULL), ('dispatch_reschedule_delivery', 'shipments.write', NULL), ('dispatch_reschedule_pickup', 'shipments.write', NULL),
  ('wallet_withdrawal_request', NULL, '42501 driver_withdrawal_finance_decision_required'), ('route_stop_incident_review', NULL, '55000 route_stop_incident_resolution_unavailable');
CREATE TEMP TABLE types AS SELECT y.key FROM task_types y, f WHERE y.organization_id = f.org;
SELECT is_empty('SELECT key FROM decisions EXCEPT SELECT key FROM types', 'every listed decision is a type of the catalog');
SELECT set_eq('SELECT key, permission FROM decisions WHERE permission IS NOT NULL', 'SELECT key, public.task_decision_right_v1(key) FROM types WHERE public.task_decision_right_v1(key) IS NOT NULL', 'the list of the guard is the list of this test');

SELECT is(pg_temp.finish(p.id, pg_temp.task(t.key, p.id)),
    CASE WHEN d.guard IS NOT NULL THEN d.guard WHEN d.permission IS NOT NULL AND t.key ~ '^(cod_|bank_deposit)' THEN '42501 task ' || t.key || ' cannot be decided by the person it is about'
         WHEN d.permission IS NOT NULL THEN '42501 task ' || t.key || ' requires ' || d.permission || ' capability'
         WHEN t.key = 'cod_cashier_count' THEN '42501 task cod_cashier_count cannot be decided by the person it is about' ELSE 'done' END,
    p.who || ': ' || t.key || CASE WHEN d.key IS NULL AND t.key <> 'cod_cashier_count' THEN ' is work' ELSE ' is a decision' END)
  FROM types t LEFT JOIN decisions d USING (key), f, LATERAL (VALUES (driver, 'a driver'), (worker, 'a warehouse worker')) AS p(id, who)
 WHERE t.key <> 'settings_approval' ORDER BY p.who, t.key;
SELECT is(pg_temp.finish(p.id, pg_temp.task(t.key, driver)), '42501 task ' || t.key || ' requires ' || t.permission || ' capability', p.who || ' without the permission cannot decide about somebody else: ' || t.key)
  FROM decisions t, f, LATERAL (VALUES (other_driver, 'another driver'), (worker, 'a warehouse worker')) AS p(id, who) WHERE t.permission IS NOT NULL;
SELECT is(pg_temp.finish(p.id, pg_temp.task('cod_manager_approval', driver)), '42501 transition_task_v1 requires tasks.complete permission', p.who || ' cannot finish tasks at all')
  FROM f, LATERAL (VALUES (fleet, 'a fleet manager'), (dispatcher, 'a dispatcher')) AS p(id, who);
SELECT is(pg_temp.finish(driver, pg_temp.task('cod_manager_approval', other_driver), s), '42501 task cod_manager_approval requires settlements.write capability', 'nor is ' || s || ' open to a driver') FROM f, unnest(ARRAY['rejected', 'canceled']) s;
SELECT is(pg_temp.finish(worker, pg_temp.task('cod_cashier_count', driver)), 'done', 'somebody else counts the cash of a driver') FROM f;

SELECT is(pg_temp.finish(p.id, pg_temp.task(d.key, driver)), 'done', p.who || ' decides: ' || d.key) FROM decisions d, f, LATERAL (VALUES (ops, 'an operator'), (staff, 'platform staff')) AS p(id, who) WHERE d.permission IS NOT NULL;
SELECT is(pg_temp.finish(ops, pg_temp.task('cod_manager_approval', driver), 'rejected'), 'done', 'and can reject') FROM f;
SELECT is(pg_temp.finish(ops, pg_temp.task(key, ops)), '42501 task ' || key || ' cannot be decided by the person it is about', 'an operator does not decide about its own: ' || key)
  FROM f, unnest(ARRAY['cod_manager_approval', 'bank_deposit_manager_approval', 'cod_cashier_count']) key;
SELECT is(pg_temp.finish(role_ops, pg_temp.task(d.key, driver)), CASE d.permission WHEN 'shipments.write' THEN 'done' ELSE '42501 task ' || d.key || ' requires ' || d.permission || ' capability' END,
    'a dispatcher with the role permission for shipments decides about shipments only: ' || d.key) FROM decisions d, f WHERE d.permission IS NOT NULL;

-- Every status that ends a task is checked, also one that does not exist yet. The statuses of the work itself stay free.
CREATE TEMP TABLE final AS
SELECT DISTINCT lower(s) AS status FROM (
  SELECT v.value FROM lookup_values v JOIN lookup_definitions d ON d.id = v.lookup_definition_id WHERE d.category = 'task_status'
  UNION ALL SELECT o.key FROM settings c, jsonb_array_elements(c.cached_value->'task_types') e, jsonb_path_query(e, '$.**.terminal_status_outcomes') t, jsonb_each(t) o
             WHERE c.category = 'task_type_catalog' AND c.scope_type = 'global'
  UNION ALL SELECT unnest(ARRAY['approved', 'a_later_status'])) x(s) WHERE lower(s) NOT IN (SELECT status FROM working);
SELECT ok('exception' IN (SELECT status FROM final), 'the outcomes of the catalog are among the checked statuses');
SELECT is(pg_temp.finish(other_driver, pg_temp.task(d.key, driver), status), '42501 task ' || d.key || ' requires ' || d.permission || ' capability', 'a driver cannot set ' || d.key || ' to ' || status)
  FROM decisions d, final, f WHERE d.permission IS NOT NULL ORDER BY 1, d.key, status;
SELECT is(pg_temp.finish(driver, pg_temp.task('cod_cashier_count', driver), status), '42501 task cod_cashier_count cannot be decided by the person it is about', 'nor the count of the own cash to ' || status) FROM final, f;
CREATE FUNCTION pg_temp.work(p_user UUID, p_task UUID) RETURNS TEXT LANGUAGE sql AS $$
  SELECT string_agg(status || ' ' || pg_temp.finish(p_user, p_task, status), ', ' ORDER BY n) FROM unnest(ARRAY['assigned', 'in_progress', 'snoozed', 'escalated', 'awaiting_input', 'pending', 'open']) WITH ORDINALITY w(status, n);
$$;
SELECT is(pg_temp.work(driver, pg_temp.task(d.key, other_driver)), 'assigned done, in_progress done, snoozed done, escalated done, awaiting_input done, pending done, open done', 'whoever works on tasks can still claim, start, snooze, escalate, wait and reopen: ' || d.key)
  FROM decisions d, f WHERE d.permission IS NOT NULL;
CREATE TEMP TABLE ended AS SELECT pg_temp.task('dispatch_rto_pickup', driver) AS id FROM f;
SELECT is(pg_temp.finish(ops, id, 'rejected') || ', ' || pg_temp.finish(driver, id, 'open'), 'done, done', 'a rejected task can be opened again') FROM ended, f;

-- An address review stays undecided when somebody without the permission ends its task.
CREATE TEMP TABLE review AS SELECT gen_random_uuid() AS id, pg_temp.task('geocoding_manual_review', driver) AS task FROM f;
INSERT INTO manual_review_tasks (id, organization_id, task_type, status, queue_assignment, metadata) SELECT r.id, org, 'geocoding', 'pending', 'geocoding', '{}' FROM review r, f;
UPDATE tasks t SET metadata = t.metadata || jsonb_build_object('manual_review_task_id', r.id, 'source', 'manual_review_tasks') FROM review r WHERE t.id = r.task;
SELECT is(pg_temp.finish(driver, task, 'exception'), '42501 task geocoding_manual_review requires manual_review.resolve capability', 'a driver cannot reject an address review') FROM review, f;
SELECT is((SELECT m.status FROM manual_review_tasks m JOIN review r USING (id)), 'pending', 'and it stays open');

-- Other ways to the same end.
CREATE TEMP TABLE waiting AS SELECT pg_temp.task('cod_manager_approval', driver) AS id FROM f;
GRANT SELECT ON waiting TO authenticated;
CREATE FUNCTION pg_temp.other_way(p_user UUID, p_call TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.act(p_user);
  BEGIN
    SET LOCAL ROLE authenticated;
    EXECUTE p_call;
  EXCEPTION WHEN OTHERS THEN NULL;
  END;
  RESET ROLE;
  RETURN (SELECT status FROM public.tasks t JOIN waiting w USING (id));
END;
$$;
SELECT isnt(pg_temp.other_way(driver, format(c.call, id)), 'completed', c.what) FROM f, waiting, (VALUES
  ('SELECT api.assign_task_v1(%L, auth.uid())', 'taking the task over does not finish it'),
  ('SELECT api.bulk_transition_tasks_v1(jsonb_build_object(''task_ids'', jsonb_build_array(%L), ''to_status'', ''completed''))', 'nor does finishing many tasks at once'),
  ('SELECT api.ui_execute_command_v1(''tasks.complete'', ''tasks'', NULL, %L, 1, ''{}'')', 'nor the action the driver app sends'),
  ('UPDATE api.tasks SET status = ''completed'' WHERE id = %L', 'the view cannot be written')) AS c(call, what);
SELECT pg_temp.act(NULL);
SELECT throws_ok(format('UPDATE tasks SET status = ''completed'' WHERE id = %L', id), '42501', 'task cod_manager_approval needs a person who decides', 'a job without a person does not approve') FROM waiting;
SELECT lives_ok(format('UPDATE tasks SET status = ''canceled'' WHERE id = %L', id), 'but can close the task') FROM waiting;

-- Without a person nothing is decided. A job can only cancel, and not even that where it is an answer.
CREATE FUNCTION pg_temp.job(p_type TEXT, p_status TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_task UUID := pg_temp.task(p_type, gen_random_uuid());
BEGIN
  PERFORM pg_temp.act(NULL);
  PERFORM public.transition_task_system_v1(v_task, p_status);
  RETURN 'done';
EXCEPTION WHEN OTHERS THEN RETURN sqlerrm;
END;
$$;
SELECT is(pg_temp.job(key, status), CASE WHEN status IN ('canceled', 'cancelled') AND key <> 'geocoding_manual_review' THEN 'done' ELSE 'task ' || key || ' needs a person who decides' END, 'a job sets ' || key || ' to ' || status || ' only to cancel it')
  FROM (SELECT key FROM decisions WHERE permission IS NOT NULL UNION SELECT 'cod_cashier_count') k, final ORDER BY key, status;

-- Shipments: what the person may do decides, also when a server function finishes the task for them.
CREATE FUNCTION pg_temp.shipment(p_status TEXT, p_service TEXT, p_other BOOLEAN DEFAULT FALSE) RETURNS UUID LANGUAGE sql AS $$
  INSERT INTO public.shipments (organization_id, client_id, sender_id, tracking_number, status, service_type)
  SELECT org, CASE WHEN p_other THEN other_client ELSE client END, CASE WHEN p_other THEN NULL ELSE sender END, 'TR-' || gen_random_uuid(), p_status, p_service FROM pg_temp.f RETURNING id;
$$;
CREATE FUNCTION pg_temp.about(p_type TEXT, p_shipment UUID, p_person UUID DEFAULT NULL) RETURNS UUID LANGUAGE sql AS $$
  INSERT INTO public.tasks (organization_id, client_id, sender_id, task_type_id, task_type_key, resource_type, resource_id, status, priority, assigned_to, metadata)
  SELECT org, s.client_id, s.sender_id, y.id, y.key, 'shipment', p_shipment, 'open', 3, p_person, '{"dispatch_exception_reason": "no_answer", "allowed_ndr_actions": ["reattempt"]}'
    FROM public.task_types y, pg_temp.f, public.shipments s WHERE y.organization_id = f.org AND y.key = p_type AND s.id = p_shipment RETURNING id;
$$;
SELECT pg_temp.act(NULL);
CREATE TEMP TABLE swap AS SELECT s.id AS shipment, pg_temp.about('dispatch_swap_completion', s.id) AS task FROM (SELECT pg_temp.shipment('in_transit', 'delivery') AS id) s;
SELECT is(pg_temp.finish(driver, task), '42501 task dispatch_swap_completion requires shipments.write capability', 'a driver does not close a swap') FROM swap, f;
SELECT is((SELECT count(*)::int FROM domain_events e, swap WHERE e.resource_id = swap.shipment AND e.event_type = 'task.completed.dispatch_swap_completion'), 0, 'so nothing changes the shipment');
SELECT is(pg_temp.finish(ops, task), 'done', 'an operator does') FROM swap, f;
SELECT is((SELECT count(*)::int FROM domain_events e, swap WHERE e.resource_id = swap.shipment AND e.event_type = 'task.completed.dispatch_swap_completion'), 1, 'and the shipment follows');

CREATE FUNCTION pg_temp.reattempt(p_user UUID) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_shipment UUID; v_review UUID; v_result TEXT;
BEGIN
  PERFORM pg_temp.act(NULL);
  v_shipment := pg_temp.shipment('delivery_failed', 'delivery');
  v_review := pg_temp.about('dispatch_exception_review', v_shipment, p_user);
  PERFORM pg_temp.act(p_user);
  BEGIN
    SET LOCAL ROLE authenticated;
    v_result := api.ui_execute_dispatch_exception_resolution_v1('dispatch_exception_review.complete', 'tasks', ARRAY[v_review::text], v_review::text, 1, '{"resolution_action": "reattempt"}')->>'status';
  EXCEPTION WHEN insufficient_privilege THEN v_result := sqlerrm;
  END;
  RESET ROLE;
  RETURN v_result || ', shipment ' || (SELECT status FROM public.shipments WHERE id = v_shipment);
END;
$$;
SELECT is(pg_temp.reattempt(driver), 'task dispatch_reattempt_delivery requires shipments.write capability, shipment delivery_failed', 'a driver does not put a shipment back through an exception review') FROM f;
SELECT is(pg_temp.reattempt(ops), 'completed, shipment pending', 'an operator does') FROM f;

-- A decision that is applied later, by a run. Nobody is signed in then, so the run has to be the one the decision started.
CREATE FUNCTION pg_temp.unattended(p_run UUID) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_result JSONB;
BEGIN
  PERFORM pg_temp.act(NULL);
  UPDATE public.workflow_run_steps SET run_at = now() - interval '1 minute' WHERE workflow_run_id = p_run AND run_at > now();
  FOR i IN 1..4 LOOP v_result := public.progress_workflow_run(p_run); EXIT WHEN v_result->>'status' = 'failed'; END LOOP;
  RETURN concat_ws(' ', v_result->>'status', (SELECT failure_reason FROM public.workflow_runs WHERE id = p_run));
END;
$$;
CREATE FUNCTION pg_temp.after(p_review UUID) RETURNS TEXT LANGUAGE sql AS $$
  SELECT concat_ws(', ', 'shipment ' || s.status, (SELECT string_agg(x.task_type_key || ' ' || x.status, ', ') FROM public.tasks x WHERE x.resource_id = s.id AND x.id <> t.id))
    FROM public.tasks t JOIN public.shipments s ON s.id = t.resource_id WHERE t.id = p_review;
$$;
CREATE FUNCTION pg_temp.new_review(p_other BOOLEAN DEFAULT FALSE) RETURNS UUID LANGUAGE sql AS $$
  SELECT pg_temp.act(NULL); SELECT pg_temp.about('dispatch_exception_review', pg_temp.shipment('delivery_failed', 'delivery', p_other));
$$;
CREATE TEMP TABLE tpl AS SELECT DISTINCT ON (name) name, id FROM workflow_templates WHERE name IN ('dispatch_reattempt_delivery_schedule_v1', 'task_completion_effects_v1') AND status = 'active' ORDER BY name, version DESC;
GRANT SELECT ON tpl TO authenticated;
CREATE FUNCTION pg_temp.tpl(p_name TEXT) RETURNS UUID LANGUAGE sql AS $$ SELECT id FROM pg_temp.tpl WHERE name = p_name $$;

-- Somebody who may start workflows points the shipped run at a review of their choice. The outcome counts: the start or the run is refused.
CREATE FUNCTION pg_temp.point_run(p_user UUID, p_way TEXT, p_task UUID) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_patch JSONB := jsonb_build_object('dispatch_exception_review_task_id', p_task, 'resolution_action', 'reattempt'); v_trigger JSONB; v_run UUID; v_note TEXT := p_way || p_task;
BEGIN
  DELETE FROM public.workflow_run_triggers t USING pg_temp.f WHERE t.organization_id = f.org;
  UPDATE public.cron_config SET last_run_at = NULL WHERE worker_name IN ('workflow_schedule_triggers_worker', 'workflow_run_triggers_worker');
  PERFORM pg_temp.act(p_user);
  BEGIN
    SET LOCAL ROLE authenticated;
    IF p_way = 'run trigger' THEN
      PERFORM api.ui_create_workflow_run_trigger_v1(pg_temp.tpl('task_completion_effects_v1'), pg_temp.tpl('dispatch_reattempt_delivery_schedule_v1'), ARRAY['completed'], v_patch, TRUE, v_note);
    ELSE
      PERFORM api.ui_create_workflow_schedule_trigger_v1(pg_temp.tpl('dispatch_reattempt_delivery_schedule_v1'), '{"type": "interval", "interval_seconds": 300}', v_patch, TRUE, v_note);
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RESET ROLE;
  IF p_way = 'run now' AND EXISTS (SELECT 1 FROM public.workflow_schedule_triggers WHERE notes = v_note) THEN
    v_run := (public.ui_run_workflow_schedule_trigger_v1((SELECT id FROM public.workflow_schedule_triggers WHERE notes = v_note))->>'workflow_run_id')::uuid;
  END IF;
  PERFORM pg_temp.act(NULL);
  IF p_way = 'schedule' THEN
    UPDATE public.workflow_schedule_triggers SET next_run_at = now() - interval '1 minute' WHERE notes = v_note;
    PERFORM public.run_workflow_schedule_triggers_worker();
  ELSIF p_way = 'run trigger' THEN
    v_run := public.start_workflow_run(pg_temp.tpl('task_completion_effects_v1'), (SELECT jsonb_build_object('organization_id', org, 'client_id', client) FROM pg_temp.f));
    UPDATE public.workflow_runs SET workflow_status = 'completed', completed_at = now() + interval '1 second' WHERE id = v_run;
    v_run := NULL;
    PERFORM public.run_workflow_run_triggers_worker();
  END IF;
  v_run := COALESCE(v_run, (SELECT r.id FROM public.workflow_runs r WHERE r.workflow_template_id = pg_temp.tpl('dispatch_reattempt_delivery_schedule_v1') AND r.context::text LIKE '%' || p_task || '%' LIMIT 1));
  IF v_run IS NOT NULL THEN PERFORM pg_temp.unattended(v_run); END IF;
  -- A trigger without a run would prove nothing.
  RETURN CASE WHEN v_run IS NULL AND EXISTS (SELECT 1 FROM public.workflow_schedule_triggers WHERE notes = v_note UNION ALL SELECT 1 FROM public.workflow_run_triggers WHERE notes = v_note)
    THEN 'the worker started no run, ' ELSE '' END || pg_temp.after(p_task);
END;
$$;
CREATE TEMP TABLE pointed AS SELECT p.who, w.way, pg_temp.point_run(p.id, w.way, pg_temp.new_review(p.other)) AS result
  FROM f, LATERAL (VALUES (account, 'an account manager', FALSE), (client_user, 'a client', FALSE), (client_user, 'a client at another client', TRUE)) AS p(id, who, other), (VALUES ('schedule'), ('run now'), ('run trigger')) AS w(way);
SELECT is(result, 'shipment delivery_failed', who || ' changes no shipment by a ' || way) FROM pointed;
CREATE FUNCTION pg_temp.start(p_task UUID, p_patch JSONB DEFAULT '{}') RETURNS UUID LANGUAGE sql AS $$
  SELECT public.start_workflow_run(pg_temp.tpl('dispatch_reattempt_delivery_schedule_v1'), jsonb_build_object('organization_id', org, 'dispatch_exception_review_task_id', p_task, 'resolution_action', 'reattempt') || p_patch) FROM pg_temp.f;
$$;
CREATE TEMP TABLE foreign_run AS SELECT pg_temp.new_review() AS review;
SELECT is(pg_temp.unattended(pg_temp.start(review)), 'failed apply_dispatch_exception_resolution_v1 workflow run was not started for the decision of task ' || review, 'a run that no decision started is refused') FROM foreign_run;
SELECT is(pg_temp.after(review), 'shipment delivery_failed', 'and leaves nothing behind') FROM foreign_run;
CREATE TEMP TABLE other_tasks AS SELECT key, pg_temp.task(key, gen_random_uuid()) AS id FROM decisions WHERE permission IS NOT NULL UNION ALL SELECT 'cod_cashier_count', pg_temp.task('cod_cashier_count', gen_random_uuid());
SELECT matches(pg_temp.unattended(pg_temp.start(id)) || ' / ' || (SELECT status FROM tasks t WHERE t.id = o.id), '^failed .* / open$', 'such a run does not reach a task of another kind: ' || key) FROM other_tasks o;
SELECT is_empty($$WITH RECURSIVE fn AS (SELECT p.oid, p.proname, n.nspname, p.prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ('public', 'workflow_handlers')),
  edge AS MATERIALIZED (SELECT DISTINCT c.oid AS caller, t.oid AS callee FROM (SELECT f.oid, lower(m[1]) AS name FROM fn f, regexp_matches(f.prosrc, '([a-z_0-9]+)\s*\(', 'gi') m) c JOIN fn t ON t.proname = c.name AND t.oid <> c.oid),
  reach AS (SELECT h.handler_key, f.oid FROM operation_handlers h JOIN fn f ON f.proname = h.handler_name AND f.nspname = h.handler_schema UNION SELECT r.handler_key, e.callee FROM reach r JOIN edge e ON e.caller = r.oid)
  SELECT r.handler_key, f.proname FROM reach r JOIN fn f USING (oid) WHERE f.prosrc ~* 'update\s+(only\s+)?(public\.)?tasks\y[^;]*\mstatus\s*=' AND r.handler_key <> 'dispatch_exception_resolution_apply'$$, 'no other workflow step can end a task');

-- The link between a review and its run comes from the decision. A new task cannot bring one along.
SELECT throws_ok(format('SELECT create_task_system_v1(%L)', jsonb_build_object('task_type_key', 'dispatch_exception_review', 'context', jsonb_build_object('organization_id', org), 'metadata', jsonb_build_object('resolution_workflow_run_id', gen_random_uuid()))),
  '42501', 'a new task cannot name the workflow run of its decision', 'a new task cannot name a run') FROM f;

-- Decisions that count: approved from the second attempt on, and scheduled.
CREATE FUNCTION pg_temp.decide(p_review UUID) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE v_result JSONB;
BEGIN
  PERFORM pg_temp.act(ops) FROM pg_temp.f;
  SET LOCAL ROLE authenticated;
  v_result := api.ui_execute_dispatch_exception_resolution_v1('dispatch_exception_review.complete', 'tasks', ARRAY[p_review::text], p_review::text, 1, '{"resolution_action": "reattempt"}')->'items'->0;
  RESET ROLE;
  PERFORM pg_temp.act(NULL);
  RETURN v_result;
END;
$$;
CREATE FUNCTION pg_temp.second_attempt() RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE v_review UUID := pg_temp.new_review();
BEGIN
  INSERT INTO public.shipment_actions (shipment_id, organization_id, client_id, action_type, action_category, timestamp, action_data)
  SELECT s.id, s.organization_id, s.client_id, 'exception', 'exception', now(), jsonb_build_object('stop_kind', 'delivery', 'route_stop_id', gen_random_uuid()) FROM public.shipments s, generate_series(1, 2) WHERE s.id = (SELECT resource_id FROM public.tasks WHERE id = v_review);
  RETURN v_review;
END;
$$;
CREATE TEMP TABLE approval AS SELECT way, review, pg_temp.decide(review) AS decision FROM (SELECT way, pg_temp.second_attempt() AS review FROM unnest(ARRAY['at once', 'by the worker', 'without an approval', 'with the approval of something else', 'rejected']) way) r;
SELECT is(decision->>'status', 'pending_review', 'a second attempt waits for an approval: ' || way) FROM approval;
-- The worker, not the person who approves, goes on with these.
UPDATE manual_review_tasks m SET metadata = m.metadata || '{"workflow_resume_on_resolve": false}' FROM approval a WHERE m.id = (a.decision->>'manual_review_task_id')::uuid AND a.way <> 'at once';
CREATE FUNCTION pg_temp.answer(p_review UUID, p_outcome TEXT) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.act(ops) FROM pg_temp.f;
  PERFORM public.resolve_manual_review_task_v1(p_review, p_outcome, 'Task right test');
  PERFORM pg_temp.act(NULL);
END;
$$;
SELECT pg_temp.answer((decision->>'manual_review_task_id')::uuid, CASE way WHEN 'rejected' THEN 'rejected' ELSE 'approved' END) FROM approval WHERE way IN ('at once', 'by the worker', 'rejected');
SELECT is(pg_temp.after(review), 'shipment pending, dispatch_reattempt_delivery completed', 'an approved second attempt goes ahead at once') FROM approval WHERE way = 'at once';
SELECT is(split_part(pg_temp.unattended((decision->>'workflow_run_id')::uuid), ' ', 1) || ', ' || pg_temp.after(review), 'completed, shipment pending, dispatch_reattempt_delivery completed', 'and also when the worker applies it later') FROM approval WHERE way = 'by the worker';
SELECT pg_temp.unattended((decision->>'workflow_run_id')::uuid) FROM approval WHERE way IN ('rejected', 'without an approval');
SELECT is(pg_temp.after(review), 'shipment delivery_failed', 'nothing happens: ' || way) FROM approval WHERE way IN ('rejected', 'without an approval');
SELECT is(pg_temp.unattended(pg_temp.start(review)) || ', ' || pg_temp.after(review), 'failed apply_dispatch_exception_resolution_v1 workflow run was not started for the decision of task ' || review || ', shipment delivery_failed', 'nor by another run for a review that waits') FROM approval WHERE way = 'without an approval';

-- A client that may continue its runs hands the waiting run an approval that was given for something else.
CREATE TEMP TABLE unrelated AS SELECT gen_random_uuid() AS id;
INSERT INTO manual_review_tasks (id, organization_id, client_id, task_type, status, queue_assignment, metadata) SELECT u.id, org, client, 'geocoding', 'pending', 'geocoding', '{}' FROM unrelated u, f;
UPDATE manual_review_tasks m SET status = 'resolved', resolution_outcome = 'approved', resolved_by = ops, resolved_at = now() FROM unrelated u, f WHERE m.id = u.id;
CREATE FUNCTION pg_temp.push(p_user UUID, p_run UUID, p_result JSONB) RETURNS TEXT LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.act(p_user);
  BEGIN
    SET LOCAL ROLE authenticated;
    PERFORM api.progress_workflow_run_until_wait_v1(p_run, p_result, 1000, 1);
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RESET ROLE;
  RETURN pg_temp.unattended(p_run);
END;
$$;
SELECT matches(pg_temp.push(client_user, (decision->>'workflow_run_id')::uuid, jsonb_build_object('manual_review_task_id', u.id)), '^(failed .*was not started for the decision|waiting|pending)', 'a run is not approved by the approval of something else') FROM approval a, unrelated u, f WHERE way = 'with the approval of something else';
SELECT is(pg_temp.after(review), 'shipment delivery_failed', 'and changes nothing') FROM approval WHERE way = 'with the approval of something else';

CREATE FUNCTION pg_temp.delay(p_minutes INT) RETURNS void LANGUAGE sql AS $$
  SELECT count(*) FROM pg_temp.f, public.settings s, LATERAL public.upsert_settings_value_v1('ndr_policy', 'client', f.client, public.jsonb_deep_merge(s.cached_value, jsonb_build_object('action_map', jsonb_build_object('reattempt', jsonb_build_object('schedule_delay_minutes', p_minutes)))), 1, 'Task right test') WHERE s.category = 'ndr_policy' AND s.scope_type = 'global';
$$;
SELECT pg_temp.delay(30);
CREATE TEMP TABLE later AS SELECT way, review, pg_temp.decide(review) AS decision FROM (SELECT way, pg_temp.new_review() AS review FROM unnest(ARRAY['same policy', 'no delay any more', 'another action']) way) r;
SELECT is(decision->>'status', 'scheduled', 'a decision can be scheduled: ' || way) FROM later;
SELECT is(split_part(pg_temp.unattended((decision->>'workflow_run_id')::uuid), ' ', 1) || ', ' || pg_temp.after(review), 'completed, shipment delivery_failed, dispatch_reattempt_delivery open', 'its run opens the follow-up when the time has come') FROM later WHERE way = 'same policy';
SELECT pg_temp.act(NULL), pg_temp.delay(0);
SELECT is(split_part(pg_temp.unattended((decision->>'workflow_run_id')::uuid), ' ', 1) || ', ' || pg_temp.after(review), 'completed, shipment pending, dispatch_reattempt_delivery completed', 'a run that was scheduled before a change of the policy still goes ahead') FROM later WHERE way = 'no delay any more';
SELECT matches(public.progress_workflow_run((decision->>'workflow_run_id')::uuid, '{"resolution_action": "return_to_sender"}')::text || pg_temp.after(review), 'was not started for the decision.*shipment delivery_failed$', 'but only with the action that was decided') FROM later WHERE way = 'another action';
SELECT is(current_setting('app.dispatch_followup_task_id', TRUE), '', 'no follow-up stays named');

-- A client or sender that moves its own pickup finishes the follow-up that asked for a new time, and only that one.
CREATE FUNCTION pg_temp.move(p_user UUID) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_pickup UUID; v_ask UUID; v_other UUID; v_review UUID; v_result JSONB;
BEGIN
  PERFORM pg_temp.act(NULL);
  v_pickup := pg_temp.shipment('pickup_failed', 'pickup');
  v_ask := pg_temp.about('dispatch_reschedule_pickup', v_pickup);
  v_review := pg_temp.about('dispatch_pickup_escalation_review', v_pickup);
  v_other := pg_temp.about('dispatch_reschedule_pickup', pg_temp.shipment('pickup_failed', 'pickup'));
  PERFORM pg_temp.act(p_user);
  SET LOCAL ROLE authenticated;
  v_result := api.portal_pickup_reschedule_v1(jsonb_build_object('pickup_request_id', v_pickup, 'window_start_at', now() + interval '2 days', 'window_end_at', now() + interval '2 days 2 hours', 'reason', 'Shop closed', 'idempotency_key', gen_random_uuid()));
  RESET ROLE;
  RETURN concat_ws(', ', v_result->>'ok', v_result #>> '{error,code}', (SELECT string_agg(t.status, ', ' ORDER BY x.n) FROM unnest(ARRAY[v_ask, v_review, v_other]) WITH ORDINALITY x(id, n) JOIN public.tasks t USING (id)),
    'left ' || quote_literal(current_setting('app.pickup_reschedule_task_id', TRUE)), pg_temp.finish(p_user, v_other));
END;
$$;
SELECT is(pg_temp.move(p.id), 'true, completed, open, open, left '''', 42501 transition_task_v1 requires tenant/platform write scope', p.who || ' moves its pickup and gets no further') FROM f, LATERAL (VALUES (client_user, 'a client'), (sender_user, 'a sender')) AS p(id, who);

-- The setting that names the follow-up is out of reach for a caller, and names one task of one type.
SELECT set_eq($$SELECT p.oid::regprocedure::text FROM pg_proc p WHERE p.prosrc LIKE '%app.pickup_reschedule_task_id%' AND p.pronamespace <> pg_my_temp_schema()$$, ARRAY['pickup_request_reschedule_v1(jsonb)', 'guard_task_decision_v1()'], 'only the pickup function sets it and only the guard reads it');
SELECT set_eq($$SELECT p.oid::regprocedure::text FROM pg_proc p WHERE p.prosrc LIKE '%app.dispatch_followup_task_id%' AND p.pronamespace <> pg_my_temp_schema()$$,
  ARRAY['apply_dispatch_exception_resolution_v1(jsonb)', 'ui_accept_route_stop_reschedule_v1(text,text,text[],text,integer,jsonb)', 'guard_task_decision_v1()'], 'only the two functions for dispatch follow-ups set the other one');
SELECT is_empty($$SELECT p.oid::regprocedure FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang, unnest(ARRAY['anon', 'authenticated']) r
  WHERE n.nspname IN ('api', 'public', 'workflow_handlers') AND l.lanname IN ('sql', 'plpgsql') AND has_schema_privilege(r, n.oid, 'USAGE') AND has_function_privilege(r, p.oid, 'EXECUTE')
    AND (p.prosrc ~* 'set_config\s*\(\s*[^''\s]' OR p.prosrc ~* 'execute[^;]*\mset\s+(local|session)')$$, 'no function a caller can use sets a setting by a computed name');
CREATE TEMP TABLE named AS SELECT pg_temp.task('dispatch_reschedule_pickup', driver) AS ask, pg_temp.task('dispatch_reschedule_pickup', driver) AS other, pg_temp.task('dispatch_swap_completion', driver) AS swap FROM f;
SELECT set_config('app.pickup_reschedule_task_id', ask::text, TRUE) FROM named;
SELECT is(pg_temp.finish(driver, other), '42501 task dispatch_reschedule_pickup requires shipments.write capability', 'naming one task does not open another') FROM named, f;
SELECT is(pg_temp.finish(driver, ask, 'canceled'), '42501 task dispatch_reschedule_pickup requires shipments.write capability', 'nor another end of the same task') FROM named, f;
SELECT set_config('app.pickup_reschedule_task_id', swap::text, TRUE) FROM named;
SELECT is(pg_temp.finish(driver, swap), '42501 task dispatch_swap_completion requires shipments.write capability', 'nor another type') FROM named, f;
SELECT set_config('app.pickup_reschedule_task_id', '', TRUE);
CREATE FUNCTION pg_temp.named_job(p_type TEXT, p_status TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_task UUID := pg_temp.task(p_type, gen_random_uuid());
BEGIN
  PERFORM pg_temp.act(NULL), set_config('app.dispatch_followup_task_id', v_task::text, TRUE);
  PERFORM public.transition_task_system_v1(v_task, p_status);
  RETURN 'done';
EXCEPTION WHEN insufficient_privilege THEN RETURN sqlerrm;
END;
$$;
SELECT is(pg_temp.named_job(key, 'completed'), CASE WHEN key IN ('dispatch_reattempt_delivery', 'dispatch_reschedule_delivery', 'dispatch_rto_pickup') THEN 'done' ELSE 'task ' || key || ' needs a person who decides' END, 'a named follow-up is of a known type: ' || key) FROM decisions WHERE permission IS NOT NULL;
SELECT is(pg_temp.named_job('dispatch_reattempt_delivery', s), 'task dispatch_reattempt_delivery needs a person who decides', 'and is completed, not ' || s) FROM unnest(ARRAY['rejected', 'exception']) s;
SELECT set_config('app.dispatch_followup_task_id', pg_temp.task('dispatch_rto_pickup', driver)::text, TRUE) FROM f;
SELECT is(pg_temp.finish(driver, current_setting('app.dispatch_followup_task_id')::uuid), '42501 task dispatch_rto_pickup requires shipments.write capability', 'and never helps a person who lacks the permission') FROM f;
SELECT set_config('app.dispatch_followup_task_id', '', TRUE);

-- A shipped workflow that waits for a task and then does something needs a permission for that task, or a reason why not.
CREATE TEMP TABLE no_right(key TEXT PRIMARY KEY, reason TEXT NOT NULL);
INSERT INTO no_right VALUES
  ('cod_cash_handover', 'the driver hands the cash over; somebody else counts it'), ('cod_cashier_count', 'whoever runs the cash drawer counts, except the driver it is about'),
  ('bank_deposit_slip_create', 'records the deposit; the bank match and an approval follow'), ('warehouse_transfer_dispatch', 'records work that was done'),
  ('warehouse_transfer_receive', 'records work that was done'), ('warehouse_transfer_reconcile', 'records the count; a difference needs the supervisor');
CREATE TEMP TABLE waits AS
WITH steps AS (
  SELECT t.name, s.sequence_order AS n, s.handler_key AS handler, s.metadata FROM workflow_templates t JOIN workflow_template_steps s ON s.workflow_template_id = t.id
   WHERE t.scope_type = 'global' AND t.status = 'active' AND s.enabled IS NOT FALSE
), pairs AS (
  SELECT w.name, w.n, (SELECT e.metadata->>'task_type_key' FROM steps e WHERE e.name = w.name AND e.n < w.n AND e.handler LIKE 'task_enqueue%' ORDER BY e.n DESC LIMIT 1) AS key,
         (SELECT min(x.n) FROM steps x WHERE x.name = w.name AND x.n > w.n AND x.handler LIKE 'task_wait%') AS next_wait
    FROM steps w WHERE w.handler LIKE 'task_wait%'
)
SELECT p.name, p.n, p.key, string_agg(x.handler, ',' ORDER BY x.n) AS effects FROM pairs p JOIN steps x ON x.name = p.name AND x.n > p.n AND x.n < COALESCE(p.next_wait, 1000)
 WHERE x.handler NOT LIKE 'task_%' AND x.handler NOT IN ('variance_gate', 'workflow_control') GROUP BY p.name, p.n, p.key;
SELECT cmp_ok((SELECT count(*)::int FROM waits), '>=', 8, 'shipped workflows wait for tasks before they act');
SELECT is_empty($$SELECT name, n, COALESCE(key, 'unknown task type'), effects FROM waits WHERE task_decision_right_v1(key) IS NULL AND NOT EXISTS (SELECT 1 FROM no_right r WHERE r.key = waits.key)$$,
  'no shipped workflow acts on a finished task without a permission or a reason');

-- The same for the effects that follow a finished task without a workflow that waits for it.
CREATE TEMP TABLE open_effects(key TEXT PRIMARY KEY, reason TEXT NOT NULL);
INSERT INTO open_effects VALUES
  ('route_stop_execute', 'the driver finishes the own stop; the proof rules of the stop decide what the shipment becomes'), ('warehouse_receive', 'the warehouse worker received the parcel'),
  ('warehouse_load_vehicle', 'the warehouse worker loaded the parcel'), ('warehouse_sort', 'records a scan, the shipment keeps its status'),
  ('warehouse_stage', 'records a scan, the shipment keeps its status'), ('warehouse_exception_hold', 'records a problem, the shipment keeps its status');
CREATE TEMP TABLE effects AS
SELECT substr(e.key, length('task.completed.') + 1) AS key FROM settings s, jsonb_each(s.cached_value->'events') e WHERE s.category = 'domain_event_policy' AND s.scope_type = 'global' AND e.key LIKE 'task.completed.%'
UNION SELECT m.key FROM settings s, jsonb_each(s.cached_value->'task_type_map') m WHERE s.category = 'task_completion_effects_policy' AND s.scope_type = 'global';
SELECT cmp_ok((SELECT count(*)::int FROM effects), '>=', 13, 'finished tasks have effects of their own');
SELECT is_empty('SELECT key FROM effects WHERE task_decision_right_v1(key) IS NULL AND key NOT IN (SELECT key FROM open_effects)', 'no shipped effect follows a finished task without a permission or a reason');
SELECT is_empty('SELECT key FROM open_effects WHERE key NOT IN (SELECT key FROM effects) OR task_decision_right_v1(key) IS NOT NULL', 'and the reasons name only effects that are open');
SELECT ok(NOT has_function_privilege(r, fn, 'EXECUTE'), format('%s cannot call %s', r, fn)) FROM unnest(ARRAY['anon', 'authenticated']) r, unnest(ARRAY['public.task_decision_right_v1(text)', 'public.guard_task_decision_v1()', 'public.guard_task_run_link_v1()']) fn;
SELECT * FROM finish();
ROLLBACK;
