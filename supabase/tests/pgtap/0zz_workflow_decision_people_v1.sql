-- pgTAP: nobody decides about their own settlement, on any way, and nobody builds into a workflow what they may not do.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

CREATE TEMP TABLE f AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS client, gen_random_uuid() AS branch, gen_random_uuid() AS ops, gen_random_uuid() AS second_ops, gen_random_uuid() AS manager, gen_random_uuid() AS client_user, gen_random_uuid() AS driver, gen_random_uuid() AS staff;
GRANT SELECT ON f TO authenticated;
INSERT INTO organizations (id, name, slug) SELECT org, 'Decision people', 'decision-people-' || org FROM f;
INSERT INTO clients (id, organization_id, name, slug, status) SELECT client, org, 'Client', 'decision-people-' || client, 'active' FROM f;
INSERT INTO branches (id, organization_id, code, name) SELECT branch, org, 'dp-' || left(branch::text, 8), 'Branch' FROM f;
INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT u.id, org, u.id || '@example.invalid', u.type, u.type, 'active', u.level, u.level_id FROM f, LATERAL (VALUES (ops, 'ops_admin', 'tenant', NULL::uuid), (second_ops, 'ops_admin', 'tenant', NULL), (manager, 'account_manager', 'tenant', NULL),
  (driver, 'driver', 'tenant', NULL), (staff, 'super_admin', 'platform', NULL), (client_user, 'client_admin', 'client', client)) AS u(id, type, level, level_id);

CREATE FUNCTION pg_temp.act(p_user UUID) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), TRUE), set_config('request.jwt.claim.role', CASE WHEN p_user IS NULL THEN 'service_role' ELSE 'authenticated' END, TRUE),
         set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', p_user, 'role', CASE WHEN p_user IS NULL THEN 'service_role' ELSE 'authenticated' END))::text, TRUE);
$$;
CREATE FUNCTION pg_temp.as_person(p_user UUID, p_query TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_result TEXT;
BEGIN
  PERFORM pg_temp.act(p_user);
  BEGIN
    SET LOCAL ROLE authenticated;
    EXECUTE p_query INTO v_result;
  EXCEPTION WHEN OTHERS THEN
    v_result := sqlstate || ' ' || sqlerrm;
  END;
  RESET ROLE;
  RETURN v_result;
END;
$$;
CREATE FUNCTION pg_temp.batch(p_subject UUID, p_status TEXT) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE v_id UUID := gen_random_uuid();
BEGIN
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.settlement_batches (id, organization_id, kind, scope_type, branch_id, subject_type, subject_id, status) SELECT v_id, org, 'cod', 'driver_shift', branch, 'driver', p_subject, p_status FROM pg_temp.f;
  SET LOCAL session_replication_role = origin;
  RETURN v_id;
END;
$$;
CREATE FUNCTION pg_temp.status(p_batch UUID) RETURNS TEXT LANGUAGE sql AS $$ SELECT status FROM public.settlement_batches WHERE id = p_batch $$;

-- The direct functions.
CREATE TEMP TABLE ways AS SELECT w.*, pg_temp.batch(ops, w.from_status) AS own, pg_temp.batch(driver, w.from_status) AS other FROM f, (VALUES
  ('approve', 'locked', 'approved', 'SELECT api.apply_settlement_v1(jsonb_build_object(''settlement_batch_id'', %L))->>''status'''),
  ('reject', 'locked', 'canceled', 'SELECT api.reject_settlement_v1(jsonb_build_object(''settlement_batch_id'', %L, ''rejection_reason'', ''x''))->>''status'''),
  ('post', 'approved', 'posted', 'SELECT api.ui_transition_settlement_batch_v1(jsonb_build_object(''settlement_batch_id'', %L, ''to_status'', ''posted''))->>''status''')) AS w(what, from_status, to_status, call);
SELECT is(pg_temp.as_person(ops, format(call, own)), '42501 settlement_own_decision: a settlement is decided by somebody else than the person it is about', format('an operator cannot %s the own settlement', what)) FROM ways, f;
SELECT is(pg_temp.status(own), from_status, 'and it stays as it was') FROM ways;
SELECT is(pg_temp.as_person(ops, format(call, other)), to_status, format('but can %s one of somebody else', what)) FROM ways, f;
SELECT is(pg_temp.as_person(second_ops, format(call, own)), to_status, format('and a second operator can %s it', what)) FROM ways, f;
CREATE TEMP TABLE opened AS SELECT pg_temp.batch(ops, 'open') AS id FROM f;
SELECT is(pg_temp.as_person(ops, format('SELECT api.ui_transition_settlement_batch_v1(jsonb_build_object(''settlement_batch_id'', %L, ''to_status'', ''locked''))->>''status''', id)), 'locked', 'closing the own settlement for the count is no decision') FROM f, opened;

-- Through a workflow. People behind it: who starts, who changed it last, who activated it.
CREATE FUNCTION pg_temp.workflow(p_builder UUID, p_activator UUID) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE v_id UUID;
BEGIN
  v_id := pg_temp.as_person(p_builder, (SELECT format('SELECT api.ui_create_workflow_template_v1(%L::jsonb)->>''workflow_template_id''', jsonb_build_object('name', 'decision people ' || gen_random_uuid(), 'scope_type', 'tenant', 'scope_id', org)) FROM pg_temp.f));
  PERFORM pg_temp.as_person(p_builder, format('SELECT api.ui_create_workflow_template_step_v1(%L::jsonb)::text', jsonb_build_object('workflow_template_id', v_id, 'operation_name', 'x', 'transition_condition', 'always', 'handler_key', 'settlement_batch', 'sequence_order', 1, 'metadata', jsonb_build_object('action', 'transition', 'to_status', 'approved'))));
  PERFORM pg_temp.as_person(p_activator, format('SELECT api.ui_set_workflow_template_status_v1(%L, ''active'', ''x'')::text', v_id));
  RETURN v_id;
END;
$$;
CREATE FUNCTION pg_temp.outcome(p_run UUID) RETURNS TEXT LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.act(NULL);
  FOR i IN 1..3 LOOP
    BEGIN
      EXIT WHEN public.progress_workflow_run(p_run)->>'status' = 'failed';
    EXCEPTION WHEN insufficient_privilege THEN EXIT;
    END;
  END LOOP;
  RETURN (SELECT concat_ws(' ', workflow_status, failure_reason) FROM public.workflow_runs WHERE id = p_run);
END;
$$;
CREATE TEMP TABLE flows AS SELECT pg_temp.workflow(second_ops, second_ops) AS others, pg_temp.workflow(ops, second_ops) AS built, pg_temp.workflow(second_ops, ops) AS activated FROM f;
SELECT is((SELECT count(*)::int FROM workflow_templates t, flows WHERE t.id IN (others, built, activated) AND t.status = 'active'), 3, 'three workflows of the organization are active');
SELECT is(steps_changed_by, second_ops, 'the workflow knows who changed it') FROM workflow_templates t, flows, f WHERE t.id = others;
CREATE TEMP TABLE runs AS SELECT r.*, pg_temp.batch(r.subject, 'locked') AS batch FROM f, flows, LATERAL (VALUES
  ('somebody who starts it', others, ops, ops, FALSE), ('somebody who built it', built, second_ops, ops, FALSE), ('somebody who activated it', activated, second_ops, ops, FALSE), ('somebody without a part in it', others, second_ops, ops, TRUE), ('a driver', built, ops, driver, TRUE)) AS r(who, workflow, starter, subject, allowed);
CREATE TEMP TABLE started AS SELECT r.*, pg_temp.as_person(starter, format('SELECT api.ui_start_workflow_run_v1(%L, %L::jsonb, TRUE)->>''workflow_run_id''', workflow, jsonb_build_object('settlement_batch_id', batch)))::uuid AS run FROM runs r;
SELECT is(w.started_by, s.starter, 'the run knows who started it') FROM started s JOIN workflow_runs w ON w.id = s.run;
SELECT is(pg_temp.outcome(run) = 'completed', allowed, format('a workflow %s the settlement of %s', CASE WHEN allowed THEN 'approves' ELSE 'does not approve' END, who)) FROM started;
SELECT is(pg_temp.status(batch), CASE WHEN allowed THEN 'approved' ELSE 'locked' END, 'the settlement shows it') FROM started;
SELECT matches((SELECT concat(w.failure_reason, w.last_error, (SELECT string_agg(s.last_error, ' ') FROM workflow_run_steps s WHERE s.workflow_run_id = w.id)) FROM workflow_runs w WHERE w.id = started.run), 'settlement_own_decision', 'and the reason stands on the run') FROM started WHERE NOT allowed;

-- A workflow from before the new columns: its last recorded activation counts, or else its creator.
CREATE TEMP TABLE older AS SELECT k.who, gen_random_uuid() AS workflow FROM (VALUES ('activated'), ('created')) AS k(who);
SELECT pg_temp.act(NULL);
INSERT INTO workflow_templates (id, name, version, status, scope_type, scope_id, created_by) SELECT workflow, 'decision people ' || workflow, 1, 'active', 'tenant', org, CASE who WHEN 'created' THEN ops ELSE second_ops END FROM older, f;
INSERT INTO workflow_template_status_changes (organization_id, workflow_template_id, prior_status, next_status, changed_by, correlation_id, decision_log_id) SELECT org, workflow, 'draft', 'active', ops, gen_random_uuid(), gen_random_uuid() FROM older, f WHERE who = 'activated';
CREATE TEMP TABLE older_run AS SELECT who, start_workflow_run(workflow, jsonb_build_object('organization_id', org)) AS run FROM older, f;
SELECT is(workflow_run_people_v1(run), ARRAY[ops], format('an older workflow belongs to who %s it', who)) FROM older_run, f;

-- An Edge Function signs in with a name instead of a user id. It is no person, and its work goes on.
SELECT set_config('request.jwt.claim.sub', '', TRUE), set_config('request.jwt.claim.role', 'service_role', TRUE), set_config('request.jwt.claims', '{"sub": "edge-function", "role": "service_role"}', TRUE);
SELECT lives_ok(format('SELECT start_workflow_run(%L, %L::jsonb)', others, jsonb_build_object('organization_id', org)), 'an Edge Function starts a workflow') FROM flows, f;
SELECT is((SELECT count(*)::int FROM workflow_runs r, f WHERE r.context->>'organization_id' = org::text AND r.started_by IS NULL), 3, 'and its run has no person');
SELECT lives_ok(format('UPDATE workflow_template_steps SET sequence_order = 5 WHERE workflow_template_id = %L', built), 'and changes a step') FROM flows;
SELECT is((SELECT steps_changed_by = ops AND activated_by = second_ops FROM workflow_templates, flows, f WHERE workflow_templates.id = built), TRUE, 'the people behind the workflow stay the same');

-- Nobody hides behind it: the person it acts for counts, and without one the people behind the workflow still do.
CREATE TEMP TABLE hidden AS SELECT h.*, pg_temp.batch(ops, 'locked') AS batch FROM f, flows, LATERAL (VALUES
  ('requested by the person', others, jsonb_build_object('requested_by', ops), ops), ('with the person as actor', others, jsonb_build_object('actor', jsonb_build_object('user_id', ops)), ops),
  ('without a person, in a workflow the person built', built, '{}'::jsonb, NULL::uuid), ('without a person, in a workflow the person activated', activated, '{}', NULL)) AS h(how, workflow, context, person);
CREATE TEMP TABLE hidden_run AS SELECT h.*, start_workflow_run(workflow, context || jsonb_build_object('organization_id', org, 'settlement_batch_id', batch)) AS run FROM hidden h, f;
SELECT is(r.started_by, h.person, 'a run ' || how || ' has the right starter') FROM hidden_run h JOIN workflow_runs r ON r.id = h.run;
SELECT isnt(pg_temp.outcome(run), 'completed', 'a run ' || how || ' does not approve the own settlement') FROM hidden_run;
SELECT is(pg_temp.status(batch), 'locked', 'and the settlement waits') FROM hidden_run;
SELECT pg_temp.act(ops) FROM f;
CREATE TEMP TABLE claimed AS SELECT start_workflow_run(others, jsonb_build_object('organization_id', org, 'requested_by', second_ops)) AS run FROM f, flows;
SELECT is((SELECT started_by FROM workflow_runs JOIN claimed ON run = id), ops, 'a signed-in person cannot name somebody else as the starter') FROM f;
SELECT pg_temp.act(NULL);

-- Nor through a schedule, or by changing what the run says about its start.
CREATE TEMP TABLE scheduled AS SELECT pg_temp.batch(ops, 'locked') AS batch FROM f;
CREATE TEMP TABLE schedule AS SELECT pg_temp.as_person(ops, format('SELECT api.ui_create_workflow_schedule_trigger_v1(%L, ''{"type": "interval", "interval_seconds": 3600, "timezone": "UTC"}'', %L::jsonb, TRUE, ''x'')->>''workflow_schedule_trigger_id''', others, jsonb_build_object('settlement_batch_id', batch)))::uuid AS id FROM f, flows, scheduled;
SELECT pg_temp.act(NULL);
CREATE TEMP TABLE scheduled_run AS SELECT start_workflow_run(t.workflow_template_id, build_workflow_schedule_trigger_context_v1(t, 'worker', NULL, t.next_run_at, NULL)) AS id FROM workflow_schedule_triggers t JOIN schedule USING (id);
UPDATE workflow_runs SET started_by = second_ops FROM f WHERE workflow_runs.id = (SELECT id FROM scheduled_run);
SELECT is((SELECT started_by FROM workflow_runs JOIN scheduled_run USING (id)), ops, 'a run of a schedule belongs to who set it up, and that stays') FROM f;
SELECT isnt(pg_temp.outcome(id), 'completed', 'so it does not approve the own settlement either') FROM scheduled_run;
SELECT is(pg_temp.status(batch), 'locked', 'and the settlement waits') FROM scheduled;

-- The shipped settlement workflow has its own count and approval by other people.
CREATE TEMP TABLE shipped AS SELECT pg_temp.batch(driver, 'locked') AS batch FROM f;
SELECT pg_temp.act(NULL);
CREATE TEMP TABLE shipped_run AS SELECT start_workflow_run((SELECT id FROM workflow_templates WHERE name = 'cod_driver_shift_settlement_v2' AND scope_type = 'global'), jsonb_build_object('organization_id', org, 'settlement_batch_id', batch, 'kind', 'cod', 'scope_type', 'driver_shift', 'branch_id', branch, 'subject_type', 'driver', 'subject_id', driver,
  'window_start_at', now() - interval '8 hours', 'window_end_at', now(), 'currency', 'SAR')) AS id FROM f, shipped;
SET LOCAL session_replication_role = replica;
UPDATE workflow_run_steps SET step_status = 'completed' WHERE workflow_run_id = (SELECT id FROM shipped_run) AND sequence_order < 11;
UPDATE workflow_runs SET started_by = driver, context = context || jsonb_build_object('settlement_batch_id', (SELECT batch FROM shipped)) FROM f WHERE workflow_runs.id = (SELECT id FROM shipped_run);
SET LOCAL session_replication_role = origin;
SELECT is(pg_temp.outcome(id), 'completed', 'the shipped workflow finishes the settlement of the driver who started the shift') FROM shipped_run;
SELECT is(pg_temp.status(batch), 'approved', 'as before') FROM shipped;

-- Building: each step needs its direct permission, on every way into the table.
CREATE FUNCTION pg_temp.draft(p_user UUID, p_handler TEXT, p_level TEXT, p_level_id UUID) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_id TEXT := pg_temp.as_person(p_user, format('SELECT api.ui_create_workflow_template_v1(%L::jsonb)->>''workflow_template_id''', jsonb_build_object('name', 'decision people ' || gen_random_uuid(), 'scope_type', p_level, 'scope_id', p_level_id)));
BEGIN
  RETURN pg_temp.as_person(p_user, format('SELECT CASE WHEN api.ui_create_workflow_template_step_v1(%L::jsonb) IS NOT NULL THEN ''added'' END', jsonb_build_object('workflow_template_id', v_id, 'operation_name', 'x', 'transition_condition', 'always', 'handler_key', p_handler, 'sequence_order', 1)));
END;
$$;
SELECT is(pg_temp.draft(p.id, h.key, p.level, p.level_id), CASE WHEN h.key = 'workflow_control' THEN 'added' WHEN p.level = 'tenant' THEN format('42501 Capability denied: %s for the step %s', h.permission, h.key) ELSE '42501 workflow_step_not_allowed: a client or sender cannot use the step ' || h.key END, format('%s and the step %s', p.who, h.key))
  FROM f, LATERAL (VALUES (manager, 'an account manager', 'tenant', org), (client_user, 'a client administrator', 'client', client)) AS p(id, who, level, level_id),
  (VALUES ('settlement_batch', 'settlements.write'), ('finance_transfer', 'finance.write'), ('settings_apply', 'settings.approve'), ('warehouse_transfer', 'warehouse_transfers.write'), ('shipment_delete', 'shipments.write'), ('workflow_control', NULL)) AS h(key, permission);
SELECT is(pg_temp.draft(ops, h.handler_key, 'tenant', org), 'added', 'an operator can add ' || h.handler_key) FROM f, operation_handlers h WHERE h.is_active AND h.handler_key IN ('settlement_batch', 'finance_transfer', 'settings_apply', 'warehouse_transfer', 'shipment_delete');
SELECT is(pg_temp.as_person(manager, format('SELECT api.ui_create_workflow_template_v1(%L::jsonb)::text', jsonb_build_object('name', 'decision people copy', 'scope_type', 'tenant', 'scope_id', org, 'clone_from', (SELECT id FROM workflow_templates WHERE name = 'cod_driver_shift_settlement_v1')))),
  '42501 Capability denied: settlements.write for the step settlement_batch', 'copying a shipped workflow asks the same') FROM f;
-- Somebody with system.write but without the permission of a step cannot switch the workflow on.
CREATE TEMP TABLE waiting AS SELECT pg_temp.as_person(ops, format('SELECT api.ui_create_workflow_template_v1(%L::jsonb)->>''workflow_template_id''', jsonb_build_object('name', 'decision people waiting', 'scope_type', 'tenant', 'scope_id', org)))::uuid AS id FROM f;
INSERT INTO workflow_template_steps (workflow_template_id, sequence_order, operation_name, transition_condition, handler_key) SELECT id, 1, 'x', 'always', 'finance_transfer' FROM waiting;
SELECT pg_temp.act(manager) FROM f;
SELECT throws_ok(format('UPDATE workflow_templates SET status = ''active'' WHERE id = %L', id), '42501', 'Capability denied: finance.write for the step finance_transfer', 'activating asks for the permission of every step') FROM waiting;
SELECT pg_temp.act(ops) FROM f;
SELECT lives_ok(format('UPDATE workflow_templates SET status = ''active'' WHERE id = %L', id), 'an operator can activate it') FROM waiting;

SELECT ok(NOT has_function_privilege(r, fn, 'EXECUTE'), format('%s cannot call %s', r, fn)) FROM unnest(ARRAY['anon', 'authenticated']) r, unnest(ARRAY['public.workflow_runs_record_starter_v1()', 'public.workflow_run_people_v1(uuid)', 'public.guard_own_settlement_v1()', 'public.workflow_step_edit_refusal_v1(text,jsonb)', 'public.guard_workflow_activation_v1()']) fn;
SELECT * FROM finish();
ROLLBACK;
