-- pgTAP: nobody approves, rejects or posts a settlement about themselves, directly or through a workflow.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

-- ops and second_ops work in one organization. solo is the only operator of another one and has a driver.
CREATE TEMP TABLE f AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS branch, gen_random_uuid() AS ops, gen_random_uuid() AS second_ops, gen_random_uuid() AS owner, gen_random_uuid() AS driver, gen_random_uuid() AS other_driver,
  gen_random_uuid() AS solo_org, gen_random_uuid() AS solo_branch, gen_random_uuid() AS solo, gen_random_uuid() AS solo_driver, gen_random_uuid() AS staff, gen_random_uuid() AS ops_profile, gen_random_uuid() AS client;
GRANT SELECT ON f TO authenticated, service_role;
SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', TRUE);
INSERT INTO organizations (id, name, slug) SELECT o.id, 'Own settlement', 'own-settlement-' || o.id FROM f, unnest(ARRAY[org, solo_org]) AS o(id);
SELECT set_config('app.organization_onboarding_source', '', TRUE);
INSERT INTO clients (id, organization_id, name, slug, status) SELECT client, org, 'Client', 'own-settlement-' || client, 'active' FROM f;
SELECT bootstrap_tenant_onboarding_v1(o.id, 'pgtap:own-settlement') FROM f, unnest(ARRAY[org, solo_org]) AS o(id);
INSERT INTO branches (id, organization_id, code, name, is_active) SELECT b.id, b.org_id, 'os-' || left(b.id::text, 8), 'Branch', TRUE FROM f, LATERAL (VALUES (branch, org), (solo_branch, solo_org)) AS b(id, org_id);
INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT u.id, u.org_id, u.id || '@example.invalid', u.type, u.type, 'active', u.level FROM f, LATERAL (VALUES (ops, org, 'ops_admin', 'tenant'), (second_ops, org, 'ops_admin', 'tenant'), (owner, org, 'super_admin', 'tenant'),
  (driver, org, 'driver', 'tenant'), (other_driver, org, 'driver', 'tenant'), (solo, solo_org, 'ops_admin', 'tenant'), (solo_driver, solo_org, 'driver', 'tenant'), (staff, solo_org, 'super_admin', 'platform')) AS u(id, org_id, type, level);
SELECT provision_rbac_roles_from_templates_v1(o.id, ARRAY['ops_admin', 'driver'], o.by_user) FROM f, LATERAL (VALUES (org, ops), (solo_org, solo)) AS o(id, by_user);
INSERT INTO rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id, metadata)
SELECT u.organization_id, u.id, r.id, u.id, '{}' FROM users u JOIN rbac_roles r ON r.organization_id = u.organization_id AND r.key = u.user_type, f WHERE u.id IN (ops, second_ops, driver, other_driver, solo, solo_driver) ON CONFLICT DO NOTHING;
INSERT INTO driver_profiles (id, organization_id, user_id, status) SELECT ops_profile, org, ops, 'active' FROM f;
SELECT ensure_task_type_from_catalog_v1(o.id, k.key, '{}') FROM f, unnest(ARRAY[org, solo_org]) AS o(id), unnest(ARRAY['cod_cash_handover', 'cod_cashier_count', 'cod_manager_approval', 'bank_deposit_slip_create', 'bank_deposit_bank_match', 'bank_deposit_manager_approval']) AS k(key);
INSERT INTO bank_accounts (id, organization_id, key, name, bank_name, currency, is_active, metadata) SELECT gen_random_uuid(), org, 'main', 'Main', 'Bank', 'SAR', TRUE, '{}' FROM f;

CREATE FUNCTION pg_temp.setting(p_category TEXT, p_value JSONB) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_version UUID; v_org UUID := (SELECT org FROM pg_temp.f);
BEGIN
  SELECT settings_version_id INTO v_version FROM public.settings WHERE category = p_category AND scope_type = 'tenant' AND scope_id = v_org;
  IF v_version IS NULL THEN
    v_version := gen_random_uuid();
    INSERT INTO public.settings_versions (id, category, scope_type, scope_id, version, value, schema_version, approved_at) VALUES (v_version, p_category, 'tenant', v_org, 1, p_value, 1, now());
    INSERT INTO public.settings (category, scope_type, scope_id, settings_version_id, cached_value, last_updated) VALUES (p_category, 'tenant', v_org, v_version, p_value, now());
  ELSE
    UPDATE public.settings_versions SET value = p_value WHERE id = v_version;
    UPDATE public.settings SET cached_value = p_value WHERE category = p_category AND scope_type = 'tenant' AND scope_id = v_org;
  END IF;
END;
$$;
SELECT pg_temp.setting('settlement_policy', '{"version": 1, "enabled": true, "batch_scopes": ["driver_shift", "branch_day", "client_cycle"], "locking": {"require_manager_approval": true, "max_variance_amount": 0}}');
SELECT pg_temp.setting('bank_reconciliation_policy', '{"version": 1, "enabled": true, "default_bank_account_key": "main", "bank_statement_event_type": "bank_statement", "match": {"window_days_before": 2, "window_days_after": 2, "amount_tolerance": 20, "require_unique": true}}');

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
  PERFORM pg_temp.act(NULL);
  RETURN v_result;
END;
$$;
CREATE FUNCTION pg_temp.batch(p_subject UUID, p_status TEXT, p_type TEXT DEFAULT 'driver') RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE v_id UUID := gen_random_uuid();
BEGIN
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.settlement_batches (id, organization_id, kind, scope_type, branch_id, subject_type, subject_id, status)
  SELECT v_id, CASE WHEN p_subject IN (solo, solo_driver) THEN solo_org ELSE org END, 'cod', 'driver_shift', CASE WHEN p_subject IN (solo, solo_driver) THEN solo_branch ELSE branch END, p_type, p_subject, p_status FROM pg_temp.f;
  SET LOCAL session_replication_role = origin;
  RETURN v_id;
END;
$$;
CREATE FUNCTION pg_temp.set_status(p_batch UUID, p_status TEXT) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  SET LOCAL session_replication_role = replica;
  UPDATE public.settlement_batches SET status = p_status WHERE id = p_batch;
  SET LOCAL session_replication_role = origin;
END;
$$;
CREATE FUNCTION pg_temp.status(p_batch UUID) RETURNS TEXT LANGUAGE sql AS $$ SELECT status FROM public.settlement_batches WHERE id = p_batch $$;

-- 1. A person directly.
CREATE TEMP TABLE ways AS SELECT * FROM (VALUES
  ('approve', 'locked', 'approved', 'SELECT api.apply_settlement_v1(jsonb_build_object(''settlement_batch_id'', %L))->>''status'''),
  ('reject', 'locked', 'canceled', 'SELECT api.reject_settlement_v1(jsonb_build_object(''settlement_batch_id'', %L, ''rejection_reason'', ''x''))->>''status'''),
  ('reject before the count', 'open', 'canceled', 'SELECT api.reject_settlement_v1(jsonb_build_object(''settlement_batch_id'', %L, ''rejection_reason'', ''x''))->>''status'''),
  ('post', 'approved', 'posted', 'SELECT api.ui_transition_settlement_batch_v1(jsonb_build_object(''settlement_batch_id'', %L, ''to_status'', ''posted''))->>''status''')) AS w(what, from_status, to_status, call);
CREATE TEMP TABLE direct AS SELECT w.*, p.*, pg_temp.batch(p.subject, w.from_status, p.subject_type) AS batch FROM ways w, f, LATERAL (VALUES
  ('an operator', ops, 'the own settlement', ops, 'driver', FALSE), ('the owner of the organization', owner, 'the own settlement', owner, 'user', FALSE),
  ('an operator', ops, 'the own settlement that names the driver profile', ops_profile, 'driver', FALSE), ('an operator', ops, 'the own settlement that claims to be about a branch', ops, 'branch', FALSE),
  ('platform staff', staff, 'the own settlement', staff, 'user', FALSE), ('an operator', ops, 'the settlement of a driver', driver, 'driver', TRUE), ('a second operator', second_ops, 'the settlement of the first', ops, 'driver', TRUE),
  ('the only operator', solo, 'the settlement of the driver', solo_driver, 'driver', TRUE), ('platform staff', staff, 'the settlement of an operator', ops, 'driver', TRUE),
  ('an operator', ops, 'the settlement of a client', client, 'client', TRUE), ('an operator', ops, 'a settlement without a subject', NULL, NULL, TRUE)) AS p(who, person, about, subject, subject_type, allowed);
SELECT is(pg_temp.as_person(person, format(call, batch)), CASE WHEN allowed THEN to_status ELSE '42501 settlement_own_decision: a settlement is decided by somebody else than the person it is about' END,
          format('%s %s %s %s', who, CASE WHEN allowed THEN 'can' ELSE 'cannot' END, what, about)) FROM direct;
SELECT is((SELECT count(*)::int FROM direct WHERE NOT allowed AND pg_temp.status(batch) IS DISTINCT FROM from_status), 0, 'a refused settlement stays as it was');
CREATE TEMP TABLE opened AS SELECT pg_temp.batch(ops, 'open') AS id FROM f;
SELECT is(pg_temp.as_person(ops, format('SELECT api.ui_transition_settlement_batch_v1(jsonb_build_object(''settlement_batch_id'', %L, ''to_status'', ''locked''))->>''status''', id)), 'locked', 'closing the own settlement for the count is no decision') FROM f, opened;

-- Platform staff in a support session stay the person they are.
INSERT INTO tenant_support_access_requests
  (organization_id, requested_by, approved_by, approved_at, status, reason, ticket_reference, requested_resource_scopes, allow_changes, minutes)
SELECT org, staff, second_ops, statement_timestamp(), 'approved', 'Own settlement test', 'T-18', '["support.read","support.write"]', TRUE, 60 FROM f;
INSERT INTO tenant_support_sessions (organization_id, staff_user_id, reason, allow_changes, expires_at)
SELECT org, staff, 'Own settlement test', TRUE, statement_timestamp() + interval '1 hour' FROM f;
CREATE TEMP TABLE support AS SELECT s.*, pg_temp.batch(s.subject, 'locked') AS batch FROM f, LATERAL (VALUES (ops, TRUE), (staff, FALSE)) AS s(subject, allowed);
SELECT is(pg_temp.as_person(staff, format('SELECT api.apply_settlement_v1(jsonb_build_object(''settlement_batch_id'', %L))->>''status''', batch)),
          CASE WHEN allowed THEN 'approved' ELSE '42501 settlement_own_decision: a settlement is decided by somebody else than the person it is about' END, 'a support session ' || CASE WHEN allowed THEN 'decides for an operator' ELSE 'does not decide about its own person' END) FROM support, f;

-- An Edge Function signs in with a name instead of a user id. It is no person.
SELECT set_config('request.jwt.claims', '{"sub": "edge-function", "role": "service_role"}', TRUE);
CREATE FUNCTION pg_temp.guarded(p_batch UUID) RETURNS TEXT LANGUAGE plpgsql AS $$
BEGIN
  ALTER TABLE public.settlement_batches DISABLE TRIGGER audit_event_capture;
  UPDATE public.settlement_batches SET status = 'approved' WHERE id = p_batch;
  ALTER TABLE public.settlement_batches ENABLE TRIGGER audit_event_capture;
  RETURN pg_temp.status(p_batch);
END;
$$;
SELECT is(pg_temp.guarded(pg_temp.batch(ops, 'locked')), 'approved', 'the check reads the name of an Edge Function without an error') FROM f;
SELECT pg_temp.act(NULL);

-- 2. A workflow that nobody else has worked in.
CREATE FUNCTION pg_temp.workflow(p_builder UUID, p_steps JSONB) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE v_id UUID; v_step JSONB; v_made TEXT; v_place INT := 0;
BEGIN
  v_id := pg_temp.as_person(p_builder, (SELECT format('SELECT api.ui_create_workflow_template_v1(%L::jsonb)->>''workflow_template_id''', jsonb_build_object('name', 'own settlement ' || gen_random_uuid(), 'scope_type', 'tenant', 'scope_id', organization_id)) FROM public.users WHERE id = p_builder));
  FOR v_step IN SELECT * FROM jsonb_array_elements(p_steps) LOOP
    v_place := v_place + 1;
    v_made := pg_temp.as_person(p_builder, format('SELECT api.ui_create_workflow_template_step_v1(%L::jsonb)::text', v_step || jsonb_build_object('workflow_template_id', v_id, 'operation_name', 'step ' || v_place, 'transition_condition', 'always', 'sequence_order', v_place)));
    IF v_made ~ '^[0-9A-Z]{5} ' THEN RAISE EXCEPTION '%', v_made; END IF;
  END LOOP;
  v_made := pg_temp.as_person(p_builder, format('SELECT api.ui_set_workflow_template_status_v1(%L, ''active'', ''x'')::text', v_id));
  IF v_made ~ '^[0-9A-Z]{5} ' THEN RAISE EXCEPTION '%', v_made; END IF;
  RETURN v_id;
END;
$$;
CREATE FUNCTION pg_temp.approve_step(p_to TEXT DEFAULT 'approved') RETURNS JSONB LANGUAGE sql AS $$ SELECT jsonb_build_object('handler_key', 'settlement_batch', 'metadata', jsonb_build_object('action', 'transition', 'to_status', p_to)) $$;
CREATE FUNCTION pg_temp.task_step(p_type TEXT, p_more JSONB DEFAULT '{}') RETURNS JSONB LANGUAGE sql AS $$
  SELECT jsonb_build_object('handler_key', 'task_enqueue', 'metadata', jsonb_build_object('task_type_key', p_type, 'context_key', p_type, 'resource_type', 'settlement_batch', 'resource_id_path', '$.context.settlement_batch_id') || p_more);
$$;
CREATE FUNCTION pg_temp.go(p_run UUID, p_steps INT DEFAULT 1) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_answer JSONB;
BEGIN
  PERFORM pg_temp.act(NULL);
  FOR i IN 1..p_steps LOOP
    UPDATE public.workflow_run_steps SET run_at = now() WHERE workflow_run_id = p_run AND step_status = 'pending';
    v_answer := public.progress_workflow_run(p_run);
    EXIT WHEN v_answer->>'status' = 'failed';
  END LOOP;
  RETURN COALESCE((SELECT failure_reason FROM public.workflow_runs WHERE id = p_run), v_answer->>'status');
END;
$$;
CREATE TEMP TABLE flows AS SELECT pg_temp.workflow(second_ops, jsonb_build_array(pg_temp.approve_step())) AS others, pg_temp.workflow(ops, jsonb_build_array(pg_temp.approve_step())) AS own,
  pg_temp.workflow(second_ops, jsonb_build_array(pg_temp.approve_step('canceled'))) AS cancels, pg_temp.workflow(second_ops, jsonb_build_array(pg_temp.approve_step('posted'))) AS posts,
  pg_temp.workflow(ops, (SELECT jsonb_build_array(jsonb_build_object('handler_key', s.handler_key, 'metadata', s.metadata)) FROM workflow_template_steps s JOIN workflow_templates t ON t.id = s.workflow_template_id WHERE t.name = 'cod_driver_shift_settlement_v2' AND s.sequence_order = 11)) AS shipped_step,
  pg_temp.workflow(second_ops, '[{"handler_key": "workflow_control", "metadata": {}}]') AS harmless FROM f;
-- A copy of the shipped workflow with everything switched off but its last step.
CREATE TEMP TABLE copied AS SELECT (pg_temp.as_person(ops, (SELECT format('SELECT api.ui_create_workflow_template_v1(%L::jsonb)->>''workflow_template_id''', jsonb_build_object('name', 'own settlement copy ' || org, 'scope_type', 'tenant', 'scope_id', org, 'clone_from', (SELECT id FROM workflow_templates WHERE name = 'cod_driver_shift_settlement_v2' AND scope_type = 'global'))))))::uuid AS id FROM f;
SELECT is((SELECT count(*)::int FROM workflow_template_steps, copied WHERE workflow_template_id = copied.id), 11, 'the copy has every step of the shipped workflow');
UPDATE workflow_template_steps SET enabled = FALSE FROM copied WHERE workflow_template_id = copied.id AND sequence_order < 11;
UPDATE workflow_templates SET status = 'active' FROM copied WHERE workflow_templates.id = copied.id;

CREATE TEMP TABLE alone AS SELECT a.*, pg_temp.batch(ops, a.from_status) AS batch, NULL::uuid AS run FROM f, flows, copied, LATERAL (VALUES
  ('a run the person starts', others, 'locked', 'person', '{}'::jsonb), ('a run of the own workflow', own, 'locked', 'colleague', '{}'), ('a workflow with only the last shipped step', shipped_step, 'locked', 'person', '{}'),
  ('a copy with the other steps switched off', copied.id, 'locked', 'person', '{}'), ('a run that rejects', cancels, 'locked', 'colleague', '{}'), ('a run that rejects before the count', cancels, 'open', 'colleague', '{}'), ('a run that posts', posts, 'approved', 'colleague', '{}'),
  ('a run a server starts for nobody', others, 'locked', 'server', '{}'), ('a run that names somebody else as requester', others, 'locked', 'server', jsonb_build_object('requested_by', second_ops, 'actor_user_id', ops)),
  ('a schedule in the name of somebody else', others, 'locked', 'schedule', '{}'), ('a follow-up in the name of somebody else', others, 'locked', 'follow-up', '{}')) AS a(what, workflow, from_status, how, context);
UPDATE alone SET run = pg_temp.as_person(CASE how WHEN 'person' THEN ops ELSE second_ops END, format('SELECT api.ui_start_workflow_run_v1(%L, %L::jsonb, TRUE)->>''workflow_run_id''', workflow, jsonb_build_object('settlement_batch_id', batch)))::uuid FROM f WHERE how IN ('person', 'colleague');
UPDATE alone SET run = start_workflow_run(workflow, context || jsonb_build_object('organization_id', org, 'settlement_batch_id', batch)) FROM f WHERE how = 'server';
CREATE TEMP TABLE schedule AS SELECT gen_random_uuid() AS id;
INSERT INTO workflow_schedule_triggers (id, workflow_template_id, organization_id, scope_type, scope_id, schedule, context_patch, enabled, created_by)
SELECT schedule.id, workflow, org, 'tenant', org, '{"type": "interval", "interval_seconds": 3600, "timezone": "UTC"}', jsonb_build_object('settlement_batch_id', batch), TRUE, second_ops FROM alone, f, schedule WHERE how = 'schedule';
UPDATE alone SET run = (SELECT start_workflow_run(t.workflow_template_id, build_workflow_schedule_trigger_context_v1(t, 'worker', NULL, t.next_run_at, NULL)) FROM workflow_schedule_triggers t JOIN schedule USING (id)) WHERE how = 'schedule';
INSERT INTO workflow_run_triggers (organization_id, scope_type, scope_id, source_workflow_template_id, target_workflow_template_id, source_statuses, context_patch, enabled, last_scanned_completed_at, created_by)
SELECT org, 'tenant', org, harmless, workflow, ARRAY['completed'], jsonb_build_object('settlement_batch_id', batch), TRUE, now() - interval '1 day', second_ops FROM alone, f, flows WHERE how = 'follow-up';
CREATE TEMP TABLE first_run AS SELECT start_workflow_run(harmless, jsonb_build_object('organization_id', org)) AS id FROM f, flows;
UPDATE workflow_runs SET workflow_status = 'completed', completed_at = now() - interval '1 minute' WHERE id = (SELECT id FROM first_run);
SELECT lives_ok('SELECT run_workflow_run_triggers_worker()', 'the follow-up worker runs');
UPDATE alone SET run = (SELECT r.id FROM workflow_runs r WHERE r.workflow_template_id = alone.workflow AND r.context->>'settlement_batch_id' = alone.batch::text) WHERE how = 'follow-up';
SELECT is((SELECT count(run)::int FROM alone), 11, 'every run has started');
SELECT is(pg_temp.go(run, 12), 'settlement_needs_other_person: nobody else than the person the settlement is about has counted, matched or approved it in this run', what || ' ends with the reason') FROM alone;
SELECT is((SELECT count(*)::int FROM alone WHERE pg_temp.status(batch) IS DISTINCT FROM from_status), 0, 'and every one of these settlements waits as it was');
SELECT is(pg_temp.as_person(second_ops, format('SELECT api.apply_settlement_v1(jsonb_build_object(''settlement_batch_id'', %L))->>''status''', batch)), 'approved', 'somebody else can decide it directly after that') FROM alone, f WHERE how = 'server' LIMIT 1;

-- A subject that is no person is decided as before. A driver nobody knows still needs another person.
CREATE TEMP TABLE no_person AS SELECT n.*, pg_temp.batch(n.subject, 'locked', n.subject_type) AS batch FROM f, LATERAL (VALUES ('a client', client, 'client', TRUE), ('a branch', branch, 'branch', TRUE), ('nobody', NULL, NULL, TRUE), ('an unknown driver', gen_random_uuid(), 'driver', FALSE), ('a driver profile', ops_profile, 'driver', FALSE), ('a person said to be a branch', ops, 'branch', FALSE)) AS n(what, subject, subject_type, allowed);
SELECT is(pg_temp.go(start_workflow_run(others, jsonb_build_object('organization_id', org, 'settlement_batch_id', batch))) = 'completed', allowed, format('a workflow %s a settlement about %s', CASE WHEN allowed THEN 'approves' ELSE 'does not approve' END, what)) FROM no_person, f, flows;
SELECT is(pg_temp.status(batch), CASE WHEN allowed THEN 'approved' ELSE 'locked' END, 'the settlement about ' || what || ' shows it') FROM no_person;

-- 3. What counts as the work of another person.
CREATE FUNCTION pg_temp.complete(p_task UUID, p_person UUID, p_how TEXT) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_answer TEXT; v_kind TEXT; v_session TEXT;
BEGIN
  IF p_how IN ('stored', 'born completed') THEN
    -- A completion from before this rule, or one that no function would write today.
    SET LOCAL session_replication_role = replica;
    UPDATE public.tasks SET status = 'completed', completed_at = now(), version = version + 1 WHERE id = p_task;
    INSERT INTO public.task_events (task_id, organization_id, event_type, from_status, to_status, actor_user_id, payload, task_version)
    SELECT id, organization_id, CASE p_how WHEN 'stored' THEN 'status_changed' ELSE 'created' END, 'open', 'completed', p_person, '{"amount": 100, "currency": "SAR"}', version FROM public.tasks WHERE id = p_task;
    SET LOCAL session_replication_role = origin;
    RETURN 'completed';
  ELSIF p_how = 'system' THEN
    -- The task guard of another change may refuse this already. The stored form of it is checked as well.
    BEGIN
      RETURN public.transition_task_system_v1(p_task, 'completed', NULL, '{"amount": 100, "currency": "SAR"}', 'pgtap')->>'status';
    EXCEPTION WHEN insufficient_privilege THEN RETURN pg_temp.complete(p_task, NULL, 'stored');
    END;
  END IF;
  SELECT CASE task_type_key WHEN 'cod_cash_handover' THEN 'driver_shift' WHEN 'bank_deposit_bank_match' THEN NULL WHEN 'cod_manager_approval' THEN NULL WHEN 'bank_deposit_manager_approval' THEN NULL ELSE 'branch_cash_drawer' END INTO v_kind FROM public.tasks WHERE id = p_task;
  IF v_kind IS NOT NULL THEN
    v_session := pg_temp.as_person(p_person, format('SELECT ops_session_id FROM public.open_ops_session_v1(%L::jsonb)', (SELECT jsonb_build_object('session_type', v_kind, 'branch_id', b.branch_id, 'idempotency_key', v_kind || p_person) FROM public.tasks t JOIN public.settlement_batches b ON b.id = t.resource_id WHERE t.id = p_task)));
  END IF;
  v_answer := CASE p_how
    WHEN 'bulk' THEN pg_temp.as_person(p_person, format('SELECT api.bulk_transition_tasks_v1(%L::jsonb)::text', jsonb_build_object('task_ids', jsonb_build_array(p_task), 'to_status', 'completed', 'payload', jsonb_build_object('amount', 100, 'currency', 'SAR', 'ops_session_id', v_session))))
    ELSE pg_temp.as_person(p_person, format('SELECT task_event_id FROM api.transition_task_v1(%L, ''completed'', ''x'', %L::jsonb)', p_task, jsonb_strip_nulls(jsonb_build_object('amount', COALESCE(NULLIF(p_how, 'real')::numeric, 100), 'currency', 'SAR', 'bank_ref', 'B1', 'ops_session_id', v_session)))) END;
  RETURN CASE WHEN (SELECT status FROM public.tasks WHERE id = p_task) = 'completed' THEN 'completed' ELSE v_answer END;
END;
$$;
CREATE TEMP TABLE evidence AS SELECT row_number() OVER () AS place, e.*, NULL::uuid AS batch, NULL::uuid AS run, NULL::uuid AS task, NULL::text AS done FROM f, LATERAL (VALUES
  ('a count by a colleague', 'cod_cashier_count', '{}'::jsonb, second_ops, 'real', NULL::uuid, TRUE), ('a count by a driver', 'cod_cashier_count', '{}', other_driver, 'real', NULL, TRUE),
  ('a manager approval by a colleague', 'cod_manager_approval', '{}', second_ops, 'real', NULL, TRUE), ('a bank match by a colleague', 'bank_deposit_bank_match', '{}', second_ops, 'real', NULL, TRUE),
  ('a deposit approval by a colleague', 'bank_deposit_manager_approval', '{}', second_ops, 'real', NULL, TRUE), ('an approval by a colleague in bulk', 'cod_manager_approval', '{}', second_ops, 'bulk', NULL, TRUE),
  ('an open count', 'cod_cashier_count', '{}', NULL, NULL, NULL, FALSE), ('the own count', 'cod_cashier_count', '{}', ops, 'stored', NULL, FALSE), ('the own approval', 'cod_manager_approval', '{}', ops, 'stored', NULL, FALSE),
  ('the own bank match', 'bank_deposit_bank_match', '{}', ops, 'stored', NULL, FALSE), ('the own deposit approval', 'bank_deposit_manager_approval', '{}', ops, 'stored', NULL, FALSE),
  ('a count that the person completed again', 'cod_cashier_count', '{}', second_ops, 'real', ops, FALSE), ('an approval by a job', 'cod_manager_approval', '{}', NULL, 'system', NULL, FALSE),
  ('a count that was created as completed', 'cod_cashier_count', '{}', second_ops, 'born completed', NULL, FALSE), ('the handover of the cash', 'cod_cash_handover', '{}', second_ops, 'stored', NULL, FALSE),
  ('a deposit slip', 'bank_deposit_slip_create', '{}', second_ops, 'stored', NULL, FALSE), ('a count of another settlement', 'cod_cashier_count', '{"resource_id_path": "$.context.other_batch_id"}', second_ops, 'stored', NULL, FALSE),
  ('a count without a settlement', 'cod_cashier_count', '{"resource_id_path": "$.context.nothing"}', second_ops, 'stored', NULL, FALSE)) AS e(what, type, more, person, how, again, allowed);
UPDATE evidence SET batch = pg_temp.batch(ops, CASE WHEN type IN ('cod_cashier_count', 'cod_cash_handover', 'bank_deposit_slip_create') THEN 'open' ELSE 'locked' END) FROM f;
UPDATE evidence SET run = start_workflow_run(pg_temp.workflow(ops, jsonb_build_array(pg_temp.task_step(type, more), pg_temp.approve_step())), jsonb_build_object('organization_id', org, 'settlement_batch_id', batch, 'other_batch_id', (SELECT pg_temp.batch(second_ops, 'open')))) FROM f;
SELECT is(pg_temp.go(run), 'completed', 'the task is there: ' || what) FROM evidence ORDER BY place;
UPDATE evidence SET task = (SELECT (operation_result->>'task_id')::uuid FROM workflow_run_steps WHERE workflow_run_id = run AND sequence_order = 1);
UPDATE evidence SET done = pg_temp.complete(task, person, how) WHERE how IS NOT NULL;
UPDATE evidence SET done = pg_temp.complete(task, again, 'stored') WHERE again IS NOT NULL;
SELECT is((SELECT string_agg(what || ': ' || COALESCE(done, 'nothing'), ', ') FROM evidence WHERE how IS NOT NULL AND done IS DISTINCT FROM 'completed'), NULL, 'every task that should be completed is');
SELECT pg_temp.set_status(batch, 'locked') FROM evidence;
CREATE TEMP TABLE judged AS SELECT place, pg_temp.go(run) AS answer FROM evidence;
SELECT CASE WHEN allowed THEN is(answer, 'completed', what || ' lets the workflow decide') ELSE matches(answer, '^settlement_needs_other_person: ', what || ' is not enough') END FROM evidence JOIN judged USING (place) ORDER BY place;
SELECT is(pg_temp.status(batch), CASE WHEN allowed THEN 'approved' ELSE 'locked' END, 'the settlement shows it: ' || what) FROM evidence ORDER BY place;

-- Every one of these tasks needs somebody else, not only one of them.
CREATE TEMP TABLE mixed AS SELECT pg_temp.batch(ops, 'open') AS batch, NULL::uuid AS run FROM f;
UPDATE mixed SET run = start_workflow_run(pg_temp.workflow(second_ops, jsonb_build_array(pg_temp.task_step('cod_cashier_count'), pg_temp.task_step('cod_manager_approval'), pg_temp.approve_step())), jsonb_build_object('organization_id', org, 'settlement_batch_id', batch)) FROM f;
SELECT is(pg_temp.go(run, 2), 'completed', 'a run asks for a count and an approval') FROM mixed;
SELECT is(pg_temp.complete((s.operation_result->>'task_id')::uuid, CASE s.sequence_order WHEN 1 THEN second_ops ELSE ops END, 'stored'), 'completed', 'step ' || s.sequence_order || ' has its person') FROM mixed JOIN workflow_run_steps s ON s.workflow_run_id = run AND s.sequence_order < 3, f;
SELECT pg_temp.set_status(batch, 'locked') FROM mixed;
SELECT matches(pg_temp.go(run), '^settlement_needs_other_person: a count, match or approval in this run was not completed by somebody else', 'a count by a colleague does not cover the own approval') FROM mixed;
SELECT is(pg_temp.status(batch), 'locked', 'and the settlement waits') FROM mixed;

-- A task only counts when a step of this run has made it.
CREATE TEMP TABLE planted AS SELECT p.what, p.how, pg_temp.batch(ops, 'locked') AS batch, NULL::uuid AS run FROM f, (VALUES ('a task that only names the run', 'names'), ('an older task that the step finds by its key', 'key'), ('a task of an earlier run', 'earlier')) AS p(what, how);
CREATE FUNCTION pg_temp.plant(p_batch UUID, p_key TEXT, p_metadata JSONB) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_task UUID;
BEGIN
  PERFORM pg_temp.act((SELECT ops FROM pg_temp.f));
  SELECT task_id INTO v_task FROM public.create_task_v1('cod_manager_approval', (SELECT jsonb_build_object('organization_id', org) FROM pg_temp.f), 'settlement_batch', p_batch, NULL, NULL, NULL, p_key, p_metadata);
  RETURN pg_temp.complete(v_task, (SELECT second_ops FROM pg_temp.f), 'real');
END;
$$;
UPDATE planted SET run = start_workflow_run(others, jsonb_build_object('organization_id', org, 'settlement_batch_id', batch)) FROM f, flows WHERE how = 'names';
SELECT is(pg_temp.plant(batch, NULL, jsonb_build_object('parent_workflow_run_id', run)), 'completed', 'a colleague completes a task that names the run') FROM planted WHERE how = 'names';
SELECT is(pg_temp.plant(batch, 'own-settlement-key', '{}'), 'completed', 'a colleague completes a task with a chosen key') FROM planted WHERE how = 'key';
UPDATE planted SET run = start_workflow_run(pg_temp.workflow(ops, jsonb_build_array(pg_temp.task_step('cod_manager_approval', '{"idempotency_key": "own-settlement-key"}'), pg_temp.approve_step())), jsonb_build_object('organization_id', org, 'settlement_batch_id', batch)) FROM f WHERE how = 'key';
CREATE TEMP TABLE earlier AS SELECT start_workflow_run(pg_temp.workflow(ops, jsonb_build_array(pg_temp.task_step('cod_manager_approval'))), jsonb_build_object('organization_id', org, 'settlement_batch_id', batch)) AS run FROM planted, f WHERE how = 'earlier';
SELECT is(pg_temp.go(run), 'completed', 'an earlier run asks for an approval') FROM earlier;
SELECT is(pg_temp.complete((operation_result->>'task_id')::uuid, second_ops, 'real'), 'completed', 'and gets it') FROM earlier JOIN workflow_run_steps s ON s.workflow_run_id = run, f;
UPDATE planted SET run = start_workflow_run(others, jsonb_build_object('organization_id', org, 'settlement_batch_id', batch)) FROM f, flows WHERE how = 'earlier';
SELECT matches(pg_temp.go(run, 2), '^settlement_needs_other_person: nobody else', what || ' is not enough') FROM planted;
SELECT is((SELECT count(*)::int FROM planted WHERE pg_temp.status(batch) = 'locked'), 3, 'and these settlements wait');

-- 4. The shipped workflows from the first to the last step.
CREATE FUNCTION pg_temp.whole(p_name TEXT, p_context JSONB, p_people JSONB) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_run UUID; v_task RECORD; v_org UUID := p_context->>'organization_id'; v_done TEXT;
BEGIN
  PERFORM pg_temp.act(NULL);
  v_run := public.start_workflow_run((SELECT id FROM public.workflow_templates WHERE name = p_name AND scope_type = 'global'), jsonb_build_object('window_start_at', now() - interval '1 day', 'window_end_at', now()) || p_context);
  IF p_context ? 'statement' THEN
    PERFORM public.record_bank_statement_event_v1(jsonb_build_object('organization_id', v_org, 'bank_account_key', 'main', 'event_type', 'bank_statement', 'direction', 'in', 'amount', (p_context->>'statement')::numeric, 'currency', 'SAR', 'idempotency_key', v_run));
  END IF;
  FOR i IN 1..24 LOOP
    PERFORM pg_temp.go(v_run);
    EXIT WHEN (SELECT workflow_status FROM public.workflow_runs WHERE id = v_run) IN ('completed', 'failed');
    FOR v_task IN SELECT t.id, p_people->t.task_type_key AS plan FROM public.tasks t WHERE t.metadata->>'parent_workflow_run_id' = v_run::text AND t.status = 'open' LOOP
      v_done := pg_temp.complete(v_task.id, (v_task.plan->>0)::uuid, v_task.plan->>1);
      IF v_done <> 'completed' THEN RETURN v_done; END IF;
    END LOOP;
  END LOOP;
  RETURN (SELECT concat_ws(' ', r.workflow_status, split_part(r.failure_reason, ':', 1), b.status, (SELECT count(*) FROM public.tasks t WHERE t.metadata->>'parent_workflow_run_id' = v_run::text)) FROM public.workflow_runs r LEFT JOIN public.settlement_batches b ON b.id = (r.context->>'settlement_batch_id')::uuid WHERE r.id = v_run);
END;
$$;
CREATE TEMP TABLE shipped AS SELECT row_number() OVER () AS place, s.* FROM f, LATERAL (VALUES
  ('COD v2 without a difference', 'cod_driver_shift_settlement_v2', driver, 'driver', NULL::numeric, jsonb_build_object('cod_cash_handover', jsonb_build_array(driver, 100), 'cod_cashier_count', jsonb_build_array(ops, 100)), 'completed approved 2'),
  ('COD v2 with a difference', 'cod_driver_shift_settlement_v2', driver, 'driver', NULL, jsonb_build_object('cod_cash_handover', jsonb_build_array(driver, 100), 'cod_cashier_count', jsonb_build_array(ops, 60), 'cod_manager_approval', jsonb_build_array(second_ops, 60)), 'completed approved 3'),
  ('COD v2 of the only operator''s driver', 'cod_driver_shift_settlement_v2', solo_driver, 'driver', NULL, jsonb_build_object('cod_cash_handover', jsonb_build_array(solo_driver, 100), 'cod_cashier_count', jsonb_build_array(solo, 60), 'cod_manager_approval', jsonb_build_array(solo, 60)), 'completed approved 3'),
  ('COD v2 of an operator who drives', 'cod_driver_shift_settlement_v2', ops, 'user', NULL, jsonb_build_object('cod_cash_handover', jsonb_build_array(ops, 100), 'cod_cashier_count', jsonb_build_array(second_ops, 100)), 'completed approved 2'),
  ('COD v2 that the driver has counted alone', 'cod_driver_shift_settlement_v2', driver, 'driver', NULL, jsonb_build_object('cod_cash_handover', jsonb_build_array(driver, 100), 'cod_cashier_count', jsonb_build_array(driver, 'stored')), 'failed settlement_needs_other_person locked 2'),
  ('COD v1 stops before the decision', 'cod_driver_shift_settlement_v1', driver, 'driver', NULL, jsonb_build_object('cod_cash_handover', jsonb_build_array(driver, 100)), 'completed locked 1'),
  ('deposit v1 of a person without a difference', 'bank_deposit_reconciliation_v1', ops, 'user', NULL, jsonb_build_object('bank_deposit_slip_create', jsonb_build_array(ops, 100), 'bank_deposit_bank_match', jsonb_build_array(second_ops, 100)), 'completed approved 2'),
  ('deposit v1 of a person with a difference', 'bank_deposit_reconciliation_v1', ops, 'user', NULL, jsonb_build_object('bank_deposit_slip_create', jsonb_build_array(ops, 100), 'bank_deposit_bank_match', jsonb_build_array(second_ops, 90), 'bank_deposit_manager_approval', jsonb_build_array(second_ops, 90)), 'completed approved 3'),
  ('deposit v2 of a branch without a difference', 'bank_deposit_reconciliation_v2', branch, 'branch', 310, jsonb_build_object('bank_deposit_slip_create', jsonb_build_array(ops, 310)), 'completed approved 1'),
  ('deposit v2 of a person with a difference', 'bank_deposit_reconciliation_v2', ops, 'user', 510, jsonb_build_object('bank_deposit_slip_create', jsonb_build_array(ops, 520), 'bank_deposit_manager_approval', jsonb_build_array(second_ops, 510)), 'completed approved 2'),
  -- Nobody else works in this one: the bank statement is matched by the engine. No shipped screen starts it about a person.
  ('deposit v2 of a person without a difference', 'bank_deposit_reconciliation_v2', ops, 'user', 710, jsonb_build_object('bank_deposit_slip_create', jsonb_build_array(ops, 710)), 'failed settlement_needs_other_person locked 1')
) AS s(what, name, subject, subject_type, statement, people, expected);
SELECT is(pg_temp.whole(name, jsonb_strip_nulls(jsonb_build_object('organization_id', CASE WHEN subject = solo_driver THEN solo_org ELSE org END, 'kind', CASE WHEN name LIKE 'cod%' THEN 'cod' ELSE 'deposit' END, 'scope_type', CASE WHEN name LIKE 'cod%' THEN 'driver_shift' ELSE 'branch_day' END,
  'branch_id', CASE WHEN subject = solo_driver THEN solo_branch ELSE branch END, 'subject_type', subject_type, 'subject_id', subject, 'statement', statement,
  -- One settlement for a driver and a shift.
  'window_start_at', CASE WHEN name LIKE 'cod%' THEN now() - place * interval '2 days' END, 'window_end_at', CASE WHEN name LIKE 'cod%' THEN now() - place * interval '2 days' + interval '8 hours' END)), people), expected, what) FROM shipped, f;

-- A shipped workflow with a new way to decide a settlement has to be added above.
SELECT is((SELECT array_agg(DISTINCT t.name ORDER BY t.name) FROM workflow_templates t JOIN workflow_template_steps s ON s.workflow_template_id = t.id WHERE t.scope_type = 'global' AND s.handler_key = 'settlement_batch' AND s.metadata->>'to_status' IN ('approved', 'canceled', 'posted')),
  ARRAY['bank_deposit_reconciliation_v1', 'bank_deposit_reconciliation_v2', 'cod_driver_shift_settlement_v2'], 'these shipped workflows decide settlements');
SELECT is(has_function_privilege(r.name, 'public.guard_settlement_subject_v1()', 'EXECUTE'), FALSE, r.name || ' cannot call the check') FROM (VALUES ('anon'), ('authenticated'), ('service_role')) AS r(name);

-- Regression coverage for identity, duplicate-ledger membership, lifecycle reopening, and amount freshness.
SET LOCAL ROLE service_role;
SELECT throws_ok(
  format('UPDATE public.driver_profiles SET user_id = %L::uuid WHERE id = %L::uuid', (SELECT second_ops FROM f), (SELECT ops_profile FROM f)),
  '23514', NULL, 'a referenced driver profile cannot change its user identity'
);
SELECT throws_ok(
  format('DELETE FROM public.driver_profiles WHERE id = %L::uuid', (SELECT ops_profile FROM f)),
  '23514', NULL, 'a referenced driver profile cannot be deleted'
);
SELECT throws_ok(
  format($sql$SELECT public.create_settlement_batch_v1(%L::jsonb)$sql$,
    jsonb_build_object('organization_id', (SELECT org FROM f), 'branch_id', (SELECT branch FROM f),
      'kind', 'cod', 'scope_type', 'driver_shift', 'subject_type', 'branch', 'subject_id', (SELECT branch FROM f),
      'idempotency_key', 'p0-driver-shape')),
  '23514', NULL, 'driver-shift batches require a person subject'
);

CREATE FUNCTION pg_temp.p0_finance_membership_regressions() RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  v_at timestamptz := now();
  v_event uuid;
  v_b1 uuid;
  v_b2 uuid;
  v_result text;
BEGIN
  SELECT finance_event_id INTO v_event
    FROM public.record_finance_event_v1(jsonb_build_object(
      'organization_id', (SELECT org FROM f), 'event_type', 'cod_collected', 'direction', 'in',
      'amount', 5, 'currency', 'SAR', 'account_type', 'user', 'account_id', (SELECT ops FROM f),
      'occurred_at', v_at, 'idempotency_key', 'p0-own-settlement-event'))
   LIMIT 1;
  SELECT settlement_batch_id INTO v_b1
    FROM public.create_settlement_batch_v1(jsonb_build_object(
      'organization_id', (SELECT org FROM f), 'branch_id', (SELECT branch FROM f),
      'kind', 'cod', 'scope_type', 'branch_day', 'subject_type', 'branch', 'subject_id', (SELECT branch FROM f),
      'idempotency_key', 'p0-membership-batch-1'))
   LIMIT 1;
  SELECT settlement_batch_id INTO v_b2
    FROM public.create_settlement_batch_v1(jsonb_build_object(
      'organization_id', (SELECT org FROM f), 'branch_id', (SELECT branch FROM f),
      'kind', 'cod', 'scope_type', 'branch_day', 'subject_type', 'branch', 'subject_id', (SELECT branch FROM f),
      'idempotency_key', 'p0-membership-batch-2'))
   LIMIT 1;
  PERFORM public.attach_finance_event_to_settlement_v1(jsonb_build_object(
    'settlement_batch_id', v_b1, 'finance_event_id', v_event, 'finance_occurred_at', v_at,
    'idempotency_key', 'p0-membership-attach-1'));
  RETURN NEXT throws_ok(
    format($sql$SELECT public.attach_finance_event_to_settlement_v1(%L::jsonb)$sql$,
      jsonb_build_object('settlement_batch_id', v_b2, 'finance_event_id', v_event,
        'finance_occurred_at', v_at, 'idempotency_key', 'p0-membership-attach-2')),
    '23505', NULL, 'a finance event cannot be attached to two active settlements'
  );
  PERFORM public.transition_settlement_batch_v1(jsonb_build_object(
    'settlement_batch_id', v_b1, 'to_status', 'locked', 'idempotency_key', 'p0-membership-lock'));
  v_result := pg_temp.as_person((SELECT ops FROM f), format('SELECT api.apply_settlement_v1(jsonb_build_object(''settlement_batch_id'', %L))->>''status''', v_b1));
  RETURN NEXT is(v_result,
    '42501 settlement_own_decision: a settlement is decided by somebody else than the person it is about',
    'a branch batch linked to a person finance event cannot be decided by that person');
  RETURN NEXT throws_ok(
    format('UPDATE public.settlement_batches SET metadata = jsonb_build_object(''expected_amount'', 99) WHERE id = %L::uuid', v_b1),
    '23514', NULL, 'a locked settlement amount cannot be rewritten'
  );
  RETURN NEXT throws_ok(
    format('UPDATE public.settlement_batches SET id = gen_random_uuid() WHERE id = %L::uuid', v_b1),
    '23514', NULL, 'a settlement batch id cannot be rewritten');
  RETURN NEXT throws_ok(
    format('UPDATE public.settlement_batches SET organization_id = %L::uuid WHERE id = %L::uuid', (SELECT solo_org FROM f), v_b1),
    '23514', NULL, 'a settlement batch organization cannot be rewritten');
  RETURN NEXT throws_ok(
    format('UPDATE public.settlement_batch_finance_events SET organization_id = %L::uuid WHERE settlement_batch_id = %L::uuid AND finance_event_id = %L::uuid AND finance_occurred_at = %L::timestamptz',
      (SELECT solo_org FROM f), v_b1, v_event, v_at),
    '23514', NULL, 'a settlement ledger membership organization cannot be rewritten');
END;
$$;
SELECT * FROM pg_temp.p0_finance_membership_regressions();

CREATE TEMP TABLE reopen_target AS SELECT task FROM evidence WHERE type = 'cod_cashier_count' AND allowed LIMIT 1;
GRANT SELECT ON reopen_target TO authenticated;
SELECT pg_temp.act((SELECT ops FROM f));
SET LOCAL ROLE authenticated;
SELECT throws_ok(
  format($sql$SELECT api.transition_task_v1(%L::uuid, 'open', 'reopen', '{}'::jsonb, 'p0-reopen')$sql$,
    (SELECT task FROM reopen_target)),
  '42501', NULL, 'completed settlement evidence cannot be reopened'
);
RESET ROLE;

SELECT has_trigger('public', 'route_runs', 'trg_guard_route_run_settlement_lineage_v1',
  'route-run settlement lineage guard is installed');
SELECT has_trigger('public', 'route_stops', 'trg_guard_route_stop_settlement_lineage_v1',
  'route-stop settlement lineage guard is installed');
CREATE FUNCTION pg_temp.route_lineage_regression() RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  v_run uuid := gen_random_uuid();
  v_other_run uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_sender uuid := gen_random_uuid();
  v_shipment uuid := gen_random_uuid();
  v_stop uuid := gen_random_uuid();
  v_profile uuid := gen_random_uuid();
  v_paid_run uuid := gen_random_uuid();
  v_paid_stop uuid := gen_random_uuid();
  v_paid_shipment uuid := gen_random_uuid();
  v_nested_run uuid := gen_random_uuid();
  v_nested_stop uuid := gen_random_uuid();
  v_nested_shipment uuid := gen_random_uuid();
  v_other_branch uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.route_runs (id, organization_id, driver_user_id, status)
  VALUES (v_run, (SELECT org FROM f), (SELECT ops FROM f), 'completed');
  RETURN NEXT throws_ok(
    format('UPDATE public.route_runs SET driver_user_id = %L::uuid WHERE id = %L::uuid',
      (SELECT driver FROM f), v_run),
    '23514', NULL, 'completed route driver reassignment is blocked');
  RETURN NEXT throws_ok(
    format('UPDATE public.route_runs SET status = ''planned'' WHERE id = %L::uuid', v_run),
    '23514', NULL, 'completed route status downgrade is blocked');
  RETURN NEXT throws_ok(
    format('DELETE FROM public.route_runs WHERE id = %L::uuid', v_run),
    '23514', NULL, 'completed route deletion is blocked');

  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, (SELECT org FROM f), 'Settlement lineage client', 'settlement-lineage-' || left(v_client::text, 8), 'active');
  INSERT INTO public.senders (id, client_id, name, brand_name, auto_provisioned, status)
  VALUES (v_sender, v_client, 'Settlement lineage sender', 'Settlement lineage sender', TRUE, 'active');
  INSERT INTO public.shipments (id, organization_id, client_id, sender_id, service_type, tracking_number, status)
  VALUES (v_shipment, (SELECT org FROM f), v_client, v_sender, 'delivery', 'settlement-lineage-' || left(v_shipment::text, 8), 'created');
  INSERT INTO public.route_runs (id, organization_id, driver_user_id, status)
  VALUES (v_other_run, (SELECT org FROM f), (SELECT driver FROM f), 'planned');
  INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order)
  VALUES (v_stop, (SELECT org FROM f), v_run, v_client, v_shipment, 'delivery', 1);
  RETURN NEXT throws_ok(
    format('UPDATE public.route_stops SET route_run_id = %L::uuid WHERE id = %L::uuid', v_other_run, v_stop),
    '23514', NULL, 'stops on completed routes cannot be reparented');
  RETURN NEXT throws_ok(
    format('DELETE FROM public.route_stops WHERE id = %L::uuid', v_stop),
    '23514', NULL, 'stops on completed routes cannot be deleted');

  INSERT INTO public.branches (id, organization_id, name, code, is_active)
  VALUES (v_other_branch, (SELECT org FROM f), 'Settlement lineage alternate', 'os-alt-' || left(v_other_branch::text, 8), TRUE);
  INSERT INTO public.shipments (id, organization_id, client_id, sender_id, service_type, tracking_number, status)
  VALUES (v_paid_shipment, (SELECT org FROM f), v_client, v_sender, 'delivery', 'settlement-lineage-paid-' || left(v_paid_shipment::text, 8), 'created');
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status)
  VALUES (v_paid_run, (SELECT org FROM f), (SELECT branch FROM f), (SELECT driver FROM f), 'planned');
  INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order)
  VALUES (v_paid_stop, (SELECT org FROM f), v_paid_run, v_client, v_paid_shipment, 'delivery', 1);
  INSERT INTO public.shipment_actions (
    organization_id, client_id, shipment_id, action_type, action_category,
    canonical_status, action_data, timestamp
  ) VALUES (
    (SELECT org FROM f), v_client, v_paid_shipment, 'status_change', 'operational', 'delivered',
    jsonb_build_object('route_stop_id', v_paid_stop, 'delivery_completion',
      jsonb_build_object('payment_collection', jsonb_build_object('outcome', 'collected', 'expected_amount', 1, 'collected_amount', 1, 'currency', 'SAR'))),
    now()
  );
  RETURN NEXT throws_ok(
    format('UPDATE public.route_stops SET id = gen_random_uuid() WHERE id = %L::uuid', v_paid_stop),
    '23514', NULL, 'a paid route stop cannot change its id');
  RETURN NEXT throws_ok(
    format('UPDATE public.route_runs SET branch_id = %L::uuid WHERE id = %L::uuid', v_other_branch, v_paid_run),
    '23514', NULL, 'a route run with paid evidence cannot change its branch');

  INSERT INTO public.shipments (id, organization_id, client_id, sender_id, service_type, tracking_number, status)
  VALUES (v_nested_shipment, (SELECT org FROM f), v_client, v_sender, 'delivery', 'settlement-lineage-nested-' || left(v_nested_shipment::text, 8), 'created');
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status)
  VALUES (v_nested_run, (SELECT org FROM f), (SELECT branch FROM f), (SELECT driver FROM f), 'planned');
  INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order)
  VALUES (v_nested_stop, (SELECT org FROM f), v_nested_run, v_client, v_nested_shipment, 'delivery', 1);
  INSERT INTO public.shipment_actions (
    organization_id, client_id, shipment_id, action_type, action_category,
    canonical_status, action_data, timestamp
  ) VALUES (
    (SELECT org FROM f), v_client, v_nested_shipment, 'status_change', 'operational', 'delivered',
    jsonb_build_object('delivery_completion', jsonb_build_object('route_stop_id', v_nested_stop,
      'payment_collection', jsonb_build_object('outcome', 'collected', 'expected_amount', 1, 'collected_amount', 1, 'currency', 'SAR'))),
    now()
  );
  RETURN NEXT throws_ok(
    format('UPDATE public.route_stops SET shipment_id = %L::uuid WHERE id = %L::uuid', v_shipment, v_nested_stop),
    '23514', NULL, 'nested delivery completion evidence locks route stop shipment lineage');

  INSERT INTO public.driver_profiles (id, organization_id, user_id, status)
  VALUES (v_profile, (SELECT org FROM f), (SELECT other_driver FROM f), 'active');
  PERFORM public.record_finance_event_v1(jsonb_build_object(
    'organization_id', (SELECT org FROM f), 'event_type', 'cod_collected', 'direction', 'in',
    'amount', 1, 'currency', 'SAR', 'account_type', 'driver', 'account_id', v_profile,
    'idempotency_key', 'p0-unattached-profile-ledger'));
  RETURN NEXT throws_ok(
    format('UPDATE public.driver_profiles SET user_id = %L::uuid WHERE id = %L::uuid',
      (SELECT driver FROM f), v_profile),
    '23514', NULL, 'a driver profile referenced by an unattached finance event cannot change identity');
  RETURN NEXT throws_ok(
    format('UPDATE public.driver_profiles SET id = gen_random_uuid() WHERE id = %L::uuid', v_profile),
    '23514', NULL, 'a driver profile referenced by an unattached finance event cannot change its id');
  RETURN NEXT throws_ok(
    format('UPDATE public.driver_profiles SET organization_id = %L::uuid WHERE id = %L::uuid',
      (SELECT solo_org FROM f), v_profile),
    '23514', NULL, 'a driver profile referenced by an unattached finance event cannot change organization');
END;
$$;
SELECT * FROM pg_temp.route_lineage_regression();

SELECT * FROM finish();
ROLLBACK;
