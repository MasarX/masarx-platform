-- pgTAP: who may finish which task. Every task type of the shipped catalog is finished for real by a driver, a warehouse
-- worker and an operator, so a new type shows up here.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

CREATE TEMP TABLE f AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS branch, gen_random_uuid() AS driver, gen_random_uuid() AS other_driver, gen_random_uuid() AS worker, gen_random_uuid() AS fleet,
  gen_random_uuid() AS dispatcher, gen_random_uuid() AS ops, gen_random_uuid() AS staff, gen_random_uuid() AS role_ops, gen_random_uuid() AS client, gen_random_uuid() AS sender, gen_random_uuid() AS client_user, gen_random_uuid() AS sender_user;
GRANT SELECT ON f TO authenticated;
INSERT INTO organizations (id, name, slug) SELECT org, 'Task right', 'task-right-' || org FROM f;
INSERT INTO branches (id, organization_id, code, name) SELECT branch, org, 'tr-' || left(branch::text, 8), 'Branch' FROM f;
INSERT INTO clients (id, organization_id, name, slug, status) SELECT client, org, 'Client', 'tr-' || client, 'active' FROM f;
INSERT INTO senders (id, client_id, name, status) SELECT sender, client, 'Sender', 'active' FROM f;
INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT client_user, org, client_user || '@example.invalid', 'Client', 'client_admin', 'active', 'client', client FROM f UNION ALL SELECT sender_user, org, sender_user || '@example.invalid', 'Sender', 'sender_user', 'active', 'sender', sender FROM f;
INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT u.id, org, u.id || '@example.invalid', u.type, u.type, 'active', u.level FROM f, LATERAL (VALUES (driver, 'driver', 'tenant'), (other_driver, 'driver', 'tenant'), (worker, 'dispatcher', 'tenant'),
  (fleet, 'fleet_manager', 'tenant'), (dispatcher, 'dispatcher', 'tenant'), (role_ops, 'dispatcher', 'tenant'), (ops, 'ops_admin', 'tenant'), (staff, 'super_admin', 'platform')) AS u(id, type, level);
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

-- The decision that waits for its time is applied when nobody is signed in. Nothing else is decided without a person.
CREATE FUNCTION pg_temp.job(p_type TEXT, p_status TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_task UUID := pg_temp.task(p_type, gen_random_uuid());
BEGIN
  PERFORM pg_temp.act(NULL);
  PERFORM public.transition_task_system_v1(v_task, p_status);
  RETURN 'done';
EXCEPTION WHEN insufficient_privilege THEN RETURN sqlerrm;
END;
$$;
SELECT is(pg_temp.job(key, 'completed'), CASE WHEN key IN ('dispatch_reattempt_delivery', 'dispatch_reschedule_delivery', 'dispatch_rto_pickup', 'geocoding_manual_review') THEN 'done' ELSE 'task ' || key || ' needs a person who decides' END, 'a job completes ' || key || ' only as a follow-up of a decision')
  FROM decisions WHERE permission IS NOT NULL;
SELECT is(pg_temp.job(key, 'a_later_status'), 'task ' || key || ' needs a person who decides', 'nor does a job set ' || key || ' to an unknown status') FROM decisions WHERE permission IS NOT NULL AND key IN ('cod_manager_approval', 'dispatch_swap_completion');

-- Shipments: what the person may do decides, also when a server function finishes the task for them.
CREATE FUNCTION pg_temp.shipment(p_status TEXT, p_service TEXT) RETURNS UUID LANGUAGE sql AS $$
  INSERT INTO public.shipments (organization_id, client_id, sender_id, tracking_number, status, service_type) SELECT org, client, sender, 'TR-' || gen_random_uuid(), p_status, p_service FROM pg_temp.f RETURNING id;
$$;
CREATE FUNCTION pg_temp.about(p_type TEXT, p_shipment UUID, p_person UUID DEFAULT NULL) RETURNS UUID LANGUAGE sql AS $$
  INSERT INTO public.tasks (organization_id, client_id, sender_id, task_type_id, task_type_key, resource_type, resource_id, status, priority, assigned_to, metadata)
  SELECT org, client, sender, y.id, y.key, 'shipment', p_shipment, 'open', 3, p_person, '{"dispatch_exception_reason": "no_answer", "allowed_ndr_actions": ["reattempt"]}'
    FROM public.task_types y, pg_temp.f WHERE y.organization_id = f.org AND y.key = p_type RETURNING id;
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
SELECT ok(NOT has_function_privilege(r, fn, 'EXECUTE'), format('%s cannot call %s', r, fn)) FROM unnest(ARRAY['anon', 'authenticated']) r, unnest(ARRAY['public.task_decision_right_v1(text)', 'public.guard_task_decision_v1()']) fn;
SELECT * FROM finish();
ROLLBACK;
