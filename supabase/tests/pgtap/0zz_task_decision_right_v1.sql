-- pgTAP: who may finish which task. Every task type of the shipped catalog is finished for real by a driver, a warehouse
-- worker and an operator, so a new type shows up here.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

CREATE TEMP TABLE f AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS branch, gen_random_uuid() AS driver, gen_random_uuid() AS other_driver, gen_random_uuid() AS worker, gen_random_uuid() AS fleet,
  gen_random_uuid() AS dispatcher, gen_random_uuid() AS ops, gen_random_uuid() AS staff;
GRANT SELECT ON f TO authenticated;
INSERT INTO organizations (id, name, slug) SELECT org, 'Task right', 'task-right-' || org FROM f;
INSERT INTO branches (id, organization_id, code, name) SELECT branch, org, 'tr-' || left(branch::text, 8), 'Branch' FROM f;
INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT u.id, org, u.id || '@example.invalid', u.type, u.type, 'active', u.level FROM f, LATERAL (VALUES (driver, 'driver', 'tenant'), (other_driver, 'driver', 'tenant'), (worker, 'dispatcher', 'tenant'),
  (fleet, 'fleet_manager', 'tenant'), (dispatcher, 'dispatcher', 'tenant'), (ops, 'ops_admin', 'tenant'), (staff, 'super_admin', 'platform')) AS u(id, type, level);
SELECT count(*) FROM f, provision_rbac_roles_from_templates_v1(org, NULL, NULL);
INSERT INTO rbac_user_role_assignments (organization_id, user_id, role_id)
SELECT org, u.id, r.id FROM f, LATERAL (VALUES (driver, 'driver'), (other_driver, 'driver'), (worker, 'warehouse_operator'), (fleet, 'fleet_manager'), (ops, 'ops_admin')) AS u(id, key)
  JOIN rbac_roles r ON r.key = u.key WHERE r.organization_id = f.org ON CONFLICT DO NOTHING;
SELECT count(ensure_task_type_from_catalog_internal_v1(org, e->>'key', '{}')) FROM f, settings s, jsonb_array_elements(s.cached_value->'task_types') e WHERE s.category = 'task_type_catalog' AND s.scope_type = 'global';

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
SELECT ok(NOT has_function_privilege(r, fn, 'EXECUTE'), format('%s cannot call %s', r, fn)) FROM unnest(ARRAY['anon', 'authenticated']) r, unnest(ARRAY['public.task_decision_right_v1(text)', 'public.guard_task_decision_v1()']) fn;
SELECT * FROM finish();
ROLLBACK;
