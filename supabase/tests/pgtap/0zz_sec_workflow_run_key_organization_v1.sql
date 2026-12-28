-- pgTAP: the key that makes a workflow start only once counts inside one organization. On a template that several organizations
-- use, each organization has its own run for the same key, and a repeated start finds the run of its own organization.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(79);

CREATE TEMP TABLE rko(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO rko(key) SELECT unnest(ARRAY['org_a', 'org_b', 'ops_a', 'ops_b', 'staff', 'client_a', 'client_b', 'client_other', 'shipment', 'tpl_a', 'record']);
INSERT INTO rko(key, id) VALUES ('org_platform', '00000000-0000-0000-0000-000000000000');
GRANT SELECT ON rko TO authenticated;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM rko WHERE key = $1 $$;
CREATE FUNCTION pg_temp.act(p_key text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', pg_temp.i(p_key),
           'role', CASE WHEN p_key IS NULL THEN 'service_role' ELSE 'authenticated' END))::text, true),
         set_config('request.jwt.claim.sub', COALESCE(pg_temp.i(p_key)::text, ''), true),
         set_config('request.jwt.claim.role', CASE WHEN p_key IS NULL THEN 'service_role' ELSE 'authenticated' END, true);
$$;

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO organizations(id, name, slug) SELECT id, 'Key ' || key, 'rko-' || id FROM rko WHERE key IN ('org_a', 'org_b');
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT pg_temp.i('ops_' || o), pg_temp.i('org_' || o), 'ops-' || pg_temp.i('ops_' || o) || '@example.test', 'Ops', 'ops_admin', 'active', 'tenant'
  FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
VALUES (pg_temp.i('staff'), pg_temp.i('org_platform'), 'staff-' || pg_temp.i('staff') || '@example.test', 'Staff', 'super_admin', 'active', 'platform');
INSERT INTO clients(id, organization_id, name, slug, status) SELECT pg_temp.i('client_' || o), pg_temp.i('org_' || o), 'Client ' || o, 'rko-' || pg_temp.i('client_' || o), 'active' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO workflow_templates(id, name, version, status, scope_type, scope_id) VALUES (pg_temp.i('tpl_a'), 'rko tenant', 1, 'active', 'tenant', pg_temp.i('org_a'));
INSERT INTO rko(key, id) SELECT 'shared', id FROM workflow_templates WHERE name = 'manual_review_v1' AND scope_type = 'global' AND status = 'active' LIMIT 1;
SELECT pg_temp.act(NULL);

-- Start as somebody, for an organization or without naming one, and say whose run it is. The database role stays the owner, as in the
-- functions through which signed-in people start a workflow. pg_temp.start_directly below also takes their role.
CREATE FUNCTION pg_temp.start(p_context jsonb, p_org text DEFAULT NULL, p_as text DEFAULT NULL, p_template text DEFAULT 'shared') RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_run uuid;
BEGIN
  PERFORM pg_temp.act(p_as);
  v_run := public.start_workflow_run(pg_temp.i(p_template), p_context || jsonb_strip_nulls(jsonb_build_object('organization_id', pg_temp.i(p_org))));
  PERFORM pg_temp.act(NULL);
  RETURN v_run;
END;
$$;
CREATE FUNCTION pg_temp.org_of(uuid) RETURNS text LANGUAGE sql AS $$
  SELECT (SELECT k.key FROM rko k WHERE k.id::text = r.context->>'organization_id') FROM public.workflow_runs r WHERE r.id = $1;
$$;

-- Every form of the key. A starts first, then B, then both again.
CREATE TEMP TABLE rko_key(form text, context jsonb, a uuid, b uuid, a2 uuid, b2 uuid);
INSERT INTO rko_key(form, context) VALUES
  ('explicit key', jsonb_build_object('idempotency_key', 'rko-' || pg_temp.i('record'))),
  ('resource', jsonb_build_object('resource_type', 'shipment', 'resource_id', pg_temp.i('record'))),
  ('domain event', jsonb_build_object('domain_event_id', gen_random_uuid())),
  ('shipment', jsonb_build_object('shipment_id', pg_temp.i('record'))),
  ('address', jsonb_build_object('address_id', pg_temp.i('record')));
UPDATE rko_key SET a = pg_temp.start(context, 'org_a');
UPDATE rko_key SET b = pg_temp.start(context, 'org_b');
UPDATE rko_key SET a2 = pg_temp.start(context, 'org_a'), b2 = pg_temp.start(context, 'org_b');
SELECT is(pg_temp.org_of(b), 'org_b', form || ': the second organization gets its own run') FROM rko_key;
SELECT is(ARRAY[a2, b2], ARRAY[a, b], form || ': a repeated start finds the run of its organization') FROM rko_key;
SELECT is((SELECT array_agg(DISTINCT r.idempotency_key) FROM workflow_runs r WHERE r.id IN (k.a, k.b)), ARRAY[compute_workflow_idempotency_key(pg_temp.i('shared'), k.context)], k.form || ': the key itself does not change') FROM rko_key k;
SELECT is((SELECT count(*) FROM workflow_run_steps s WHERE s.workflow_run_id = k.b), (SELECT count(DISTINCT sequence_order) FROM workflow_template_steps WHERE workflow_template_id = pg_temp.i('shared') AND enabled), 'the run of the second organization has every step') FROM rko_key k WHERE k.form = 'shipment';
SELECT ok(pg_temp.start('{}', 'org_a') <> pg_temp.start('{}', 'org_a'), 'without a key every start is a new run');

-- The organization that a start does not name is the one that the new run gets.
CREATE FUNCTION pg_temp.key(text) RETURNS jsonb LANGUAGE sql AS $$ SELECT jsonb_build_object('idempotency_key', 'rko-' || $1) $$;
SELECT is(pg_temp.start(pg_temp.key('user'), 'org_a'), pg_temp.start(pg_temp.key('user'), NULL, 'ops_a'), 'a user who names no organization finds the run of the own organization');
SELECT is(pg_temp.org_of(pg_temp.start(pg_temp.key('user'), NULL, 'ops_b')), 'org_b', 'and never that of another one');
SELECT is(pg_temp.start(pg_temp.key('client') || jsonb_build_object('client_id', pg_temp.i('client_a'))), pg_temp.start(pg_temp.key('client'), 'org_a'), 'a start that names only a client belongs to the organization of the client');
SELECT is(pg_temp.start(pg_temp.key('template'), NULL, NULL, 'tpl_a'), pg_temp.start(pg_temp.key('template'), 'org_a', NULL, 'tpl_a'), 'a template of one organization gives its organization');
SELECT is(pg_temp.start(pg_temp.key('template'), NULL, 'ops_a', 'tpl_a'), pg_temp.start(pg_temp.key('template'), NULL, NULL, 'tpl_a'), 'to a user too');
SELECT is(pg_temp.start(pg_temp.key('staff'), NULL, 'staff'), pg_temp.start(pg_temp.key('staff'), 'org_platform'), 'platform staff who name no organization find the run of the platform');
SELECT is(pg_temp.org_of(pg_temp.start(pg_temp.key('staff'), 'org_a')), 'org_a', 'and an organization has its own run next to it');
SELECT is(pg_temp.start(pg_temp.key('staff'), 'org_a', 'staff'), pg_temp.start(pg_temp.key('staff'), 'org_a'), 'platform staff who name an organization find its run');
SELECT is(pg_temp.start(pg_temp.key('server')), pg_temp.start(pg_temp.key('server')), 'a start of the server for no organization is repeatable');
SELECT is(pg_temp.org_of(pg_temp.start(pg_temp.key('user'))), NULL, 'and does not get the run of an organization');

-- Runs from before a run had to have an organization.
CREATE FUNCTION pg_temp.earlier(p_key text, p_context jsonb) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_run uuid := gen_random_uuid();
BEGIN
  PERFORM set_config('app.workflow_run_id', v_run::text, true);
  INSERT INTO public.workflow_runs(id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context, metadata, idempotency_key)
  VALUES (v_run, pg_temp.i('shared'), 1, 'test', 'pending', p_context, '{}', 'rko-' || p_key);
  RETURN v_run;
END;
$$;
ALTER TABLE workflow_runs DISABLE TRIGGER USER;
SELECT set_config('x.old_client', pg_temp.earlier('old-client', jsonb_build_object('client_id', pg_temp.i('client_a')))::text, true);
ALTER TABLE workflow_runs ENABLE TRIGGER USER;
SELECT is(pg_temp.org_of(pg_temp.start(pg_temp.key('old-client'), 'org_a')), 'org_a', 'an earlier run that names only a client is not found by the organization of the client');
SELECT is(pg_temp.org_of(pg_temp.start(pg_temp.key('old-client'), 'org_b')), 'org_b', 'and not by another one');
SELECT is(pg_temp.start(pg_temp.key('old-client'))::text, current_setting('x.old_client'), 'a start that has no organization either finds it');

-- The index decides when two starts meet.
SELECT throws_ok($$SELECT pg_temp.earlier('user', jsonb_build_object('organization_id', pg_temp.i('org_a')))$$, '23505', NULL, 'one organization cannot have two runs with one key');
SELECT throws_ok($$SELECT pg_temp.earlier('server', '{}')$$, '23505', NULL, 'nor can the server have two for no organization');
SELECT throws_ok($$SELECT pg_temp.act('ops_b'), pg_temp.earlier('user', '{}')$$, '23505', NULL, 'the run has its organization before the index checks it');
SELECT pg_temp.act(NULL);
SELECT is((SELECT string_agg(i.relname, ',') FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid WHERE x.indrelid = 'public.workflow_runs'::regclass AND x.indisunique AND x.indisvalid AND NOT x.indisprimary),
  'idx_workflow_runs_unique_template_key_org', 'one unique index holds the keys');

-- One organization has one spelling, whoever writes it and however it was stored before.
SELECT is(pg_temp.start(pg_temp.key('spelling') || jsonb_build_object('organization_id', '  ' || upper(pg_temp.i('org_a')::text) || ' ')), pg_temp.start(pg_temp.key('spelling'), 'org_a'), 'a start that spells the organization differently finds its run');
UPDATE workflow_runs SET context = context || jsonb_build_object('organization_id', '  ' || upper(pg_temp.i('org_a')::text) || ' ') WHERE id = pg_temp.start(pg_temp.key('spelling'), 'org_a');
SELECT is((SELECT context->>'organization_id' FROM workflow_runs WHERE id = pg_temp.start(pg_temp.key('spelling'), 'org_a')), pg_temp.i('org_a')::text, 'a step that spells it differently stores the one spelling');
SELECT throws_ok($$SELECT pg_temp.earlier('spelling', jsonb_build_object('organization_id', pg_temp.i('org_a')))$$, '23505', NULL, 'so the key still counts once');
SELECT throws_ok(format($$UPDATE workflow_runs SET context = context || '{"organization_id":%s}' WHERE id = %L$$, to_json(v), pg_temp.start(pg_temp.key('spelling'), 'org_a')), '42501', 'workflow_run_organization_mismatch', 'a step cannot replace it with ' || quote_literal(v)) FROM unnest(ARRAY['not-a-uuid', '  ']) v;
SELECT is(pg_temp.start(pg_temp.key('server') || jsonb_build_object('organization_id', v)), pg_temp.start(pg_temp.key('server')), 'for the server, an organization of ' || length(v) || ' blanks is none') FROM unnest(ARRAY['', '  ', '   ']) v;
SELECT set_config('x.blank', pg_temp.start(pg_temp.key('blank') || '{"organization_id":"  "}')::text, true);
SELECT is((SELECT context ? 'organization_id' FROM workflow_runs WHERE id::text = current_setting('x.blank')), false, 'and is not stored');
UPDATE workflow_runs SET context = context || '{"organization_id":"   "}' WHERE id = pg_temp.start(pg_temp.key('blank'));
SELECT is((SELECT context ? 'organization_id' FROM workflow_runs WHERE id = pg_temp.start(pg_temp.key('blank'))), false, 'nor by a step');
SELECT throws_ok(format('SELECT pg_temp.start(pg_temp.key(%L) || %L, NULL, %L, %L)', 'invalid', '{"organization_id":"not-a-uuid"}', w, t), '42501', NULL, COALESCE(w, 'the server') || ' cannot start a run of ' || t || ' for an organization that is no id')
  FROM (VALUES (NULL, 'shared'), (NULL, 'tpl_a'), ('staff', 'shared'), ('staff', 'tpl_a')) x(w, t);
SELECT throws_ok($$SELECT pg_temp.start(pg_temp.key('server') || '{"organization_id":"not-a-uuid"}')$$, '42501', 'workflow_run_organization_mismatch', 'also when a run without an organization already has the key');
-- Rows from before this rule can have any spelling. The index reads them the same way, and they can still change.
ALTER TABLE workflow_runs DISABLE TRIGGER USER;
SELECT set_config('x.odd', pg_temp.earlier('odd', jsonb_build_object('organization_id', ' ' || upper(pg_temp.i('org_a')::text)))::text, true), set_config('x.odd_none', pg_temp.earlier('odd-none', '{"organization_id":"not-a-uuid"}')::text, true);
SELECT throws_ok(format('SELECT pg_temp.earlier(%L, %L)', k, c), '23505', NULL, 'an earlier row is unique: ' || k)
  FROM (VALUES ('odd', jsonb_build_object('organization_id', pg_temp.i('org_a'))), ('odd-none', '{}'), ('odd-none', '{"organization_id":" "}')) x(k, c);
ALTER TABLE workflow_runs ENABLE TRIGGER USER;
SELECT is(pg_temp.start(pg_temp.key('odd'), 'org_a')::text, current_setting('x.odd'), 'its organization finds it');
SELECT lives_ok(format('UPDATE workflow_runs SET context = context || %L WHERE id = %L', '{"n":1}', current_setting('x.odd_none')), 'and a row with a value that is no id can still take a result');

-- A step that starts a workflow marks only a run of its organization as its child.
CREATE FUNCTION pg_temp.child(p_org text) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  v_step public.workflow_run_steps;
  v_run public.workflow_runs;
  v_answer public.workflow_handler_response;
BEGIN
  v_run.id := pg_temp.start(jsonb_build_object('n', gen_random_uuid()), p_org);
  SELECT * INTO STRICT v_run FROM public.workflow_runs WHERE id = v_run.id;
  SELECT * INTO v_step FROM public.workflow_run_steps WHERE workflow_run_id = v_run.id ORDER BY sequence_order LIMIT 1;
  v_step.metadata := jsonb_build_object('workflow_template_id', pg_temp.i('shared'), 'context_patch', pg_temp.key('child'));
  v_answer := workflow_handlers.execute_start_workflow_v1(v_step, v_run, '{}');
  PERFORM set_config('search_path', 'public,pgtap,extensions,pg_temp', true);
  RETURN (v_answer.operation_result->>'child_workflow_run_id')::uuid;
END;
$$;
SELECT set_config('x.child_b', pg_temp.start(pg_temp.key('child'), 'org_b')::text, true);
SELECT is(pg_temp.org_of(pg_temp.child('org_a')), 'org_a', 'the step of an organization starts a run of that organization');
SELECT is((SELECT metadata ? 'started_by_run_id' FROM workflow_runs WHERE id::text = current_setting('x.child_b')), false, 'and leaves the run of another organization as it was');
SELECT is(pg_temp.child('org_b')::text, current_setting('x.child_b'), 'the step of the other organization finds its run');

-- A step that starts a follow-up takes only a run of its organization for one that it already started.
CREATE FUNCTION pg_temp.followup(p_parent uuid) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_step public.workflow_run_steps;
  v_run public.workflow_runs;
  v_answer public.workflow_handler_response;
BEGIN
  SELECT * INTO STRICT v_run FROM public.workflow_runs WHERE id = p_parent;
  -- As after a stop before the run stored its follow-up.
  v_run.context := v_run.context - 'followup_workflow_run_id';
  SELECT * INTO v_step FROM public.workflow_run_steps WHERE workflow_run_id = p_parent ORDER BY sequence_order LIMIT 1;
  v_answer := workflow_handlers.dispatch_followup_workflow_v1(v_step, v_run, '{}');
  PERFORM set_config('search_path', 'public,pgtap,extensions,pg_temp', true);
  RETURN v_answer.operation_result;
END;
$$;
SELECT set_config('x.parent', pg_temp.start(jsonb_build_object('workflow', jsonb_build_object('template_id', pg_temp.i('shared'))), 'org_a', NULL, 'tpl_a')::text, true);
SELECT set_config('x.other', pg_temp.start(jsonb_build_object('started_by_run_id', current_setting('x.parent')), 'org_b')::text, true);
SELECT set_config('x.first', pg_temp.followup(current_setting('x.parent')::uuid)::text, true);
SELECT is(current_setting('x.first')::jsonb->>'workflow_enqueued', 'true', 'a run of another organization does not count as the follow-up');
SELECT is(pg_temp.org_of((current_setting('x.first')::jsonb->>'followup_workflow_run_id')::uuid), 'org_a', 'the follow-up belongs to the organization of the run');
SELECT is(pg_temp.followup(current_setting('x.parent')::uuid), jsonb_build_object('workflow_enqueued', false, 'skipped', 'followup_already_started', 'followup_workflow_run_id', current_setting('x.first')::jsonb->'followup_workflow_run_id'), 'a repeated step finds it');

-- A print takes over inputs from the run that started it, and its webhook source, only inside its organization.
-- Each source has the id of its client. One source is of another client of A, and the shipment is of client A.
INSERT INTO clients(id, organization_id, name, slug, status) VALUES (pg_temp.i('client_other'), pg_temp.i('org_a'), 'Client other', 'rko-' || pg_temp.i('client_other'), 'active');
INSERT INTO senders(id, client_id, name, status) SELECT pg_temp.i('client_' || o), pg_temp.i('client_' || o), 'Sender ' || o, 'active' FROM unnest(ARRAY['a', 'b', 'other']) o;
INSERT INTO shipments(id, organization_id, client_id, sender_id, service_type, tracking_number, status, box_count)
VALUES (pg_temp.i('shipment'), pg_temp.i('org_a'), pg_temp.i('client_a'), pg_temp.i('client_a'), 'delivery', 'RKO' || left(pg_temp.i('shipment')::text, 8), 'pending', 1);
INSERT INTO webhook_sources(id, organization_id, source_identifier, name, provider_type, auth_token, mapping_config_id, rate_limit_per_hour, enabled, sender_id)
SELECT pg_temp.i('client_' || o), pg_temp.i(CASE o WHEN 'b' THEN 'org_b' ELSE 'org_a' END), 'rko-' || pg_temp.i('client_' || o), 'Source ' || o, 'logestechs_3pl', encode(gen_random_bytes(16), 'hex'), (SELECT m.id FROM mapping_configs m ORDER BY m.id LIMIT 1), 1000, true, pg_temp.i('client_' || o)
  FROM unnest(ARRAY['a', 'b', 'other']) o;
CREATE FUNCTION pg_temp.prepare(p_link text, p_id uuid) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  v_step public.workflow_run_steps;
  v_run public.workflow_runs;
  v_answer text;
BEGIN
  v_run.id := pg_temp.start(jsonb_build_object('n', gen_random_uuid(), p_link, p_id, 'payload', jsonb_build_object('shipments', jsonb_build_array(jsonb_build_object('shipment_id', pg_temp.i('shipment'))))), 'org_a');
  SELECT * INTO STRICT v_run FROM public.workflow_runs WHERE id = v_run.id;
  SELECT * INTO v_step FROM public.workflow_run_steps WHERE workflow_run_id = v_run.id ORDER BY sequence_order LIMIT 1;
  v_answer := to_jsonb(workflow_handlers.execute_label_print_prepare_v1(v_step, v_run, '{}'))::text;
  PERFORM set_config('search_path', 'public,pgtap,extensions,pg_temp', true);
  RETURN replace(replace(v_answer, v_run.id::text, 'run'), v_step.id::text, 'step');
END;
$$;
CREATE TEMP TABLE rko_parent AS SELECT o, pg_temp.start(jsonb_build_object('payload', jsonb_build_object('options', jsonb_build_object('note', 'options of ' || o))), o) AS run FROM unnest(ARRAY['org_a', 'org_b']) o;
SELECT ok(pg_temp.prepare('started_by_run_id', run) LIKE '%options of org_a%', 'a print takes over the options of the run that started it') FROM rko_parent WHERE o = 'org_a';
SELECT is(pg_temp.prepare('started_by_run_id', run), pg_temp.prepare('started_by_run_id', gen_random_uuid()), 'a run of another organization counts as missing') FROM rko_parent WHERE o = 'org_b';
SELECT ok((pg_temp.prepare('webhook_source_id', pg_temp.i('client_' || o)) LIKE '%"out_of_scope": 1%') = (o = 'other'), 'source of client ' || o || ': a print keeps to the client of its webhook source') FROM unnest(ARRAY['a', 'other']) o;
SELECT is(pg_temp.prepare('webhook_source_id', pg_temp.i('client_b')), pg_temp.prepare('webhook_source_id', gen_random_uuid()), 'a webhook source of another organization counts as missing');

-- What an earlier run without an organization names was never checked, so no organization gets it back.
CREATE TEMP TABLE rko_old(key text, context jsonb);
INSERT INTO rko_old VALUES ('names nothing', '{}'), ('names a shipment', jsonb_build_object('shipment_id', pg_temp.i('shipment'))),
  ('names a shipment, and another organization in its payload', jsonb_build_object('shipment_id', pg_temp.i('shipment'), 'payload', jsonb_build_object('organization_id', pg_temp.i('org_b')))),
  ('names a shipment, and a client of another organization', jsonb_build_object('shipment_id', pg_temp.i('shipment'), 'client_id', pg_temp.i('client_b')));
ALTER TABLE workflow_runs DISABLE TRIGGER USER;
CREATE TEMP TABLE rko_old_run AS SELECT o.*, pg_temp.earlier(key, context) AS run FROM rko_old o;
ALTER TABLE workflow_runs ENABLE TRIGGER USER;
SELECT is((SELECT array_agg(o ORDER BY o) FROM unnest(ARRAY['org_a', 'org_b']) o WHERE pg_temp.start(pg_temp.key(r.key), o) <> r.run), ARRAY['org_a', 'org_b'], 'an earlier run that ' || r.key || ' is found by no organization') FROM rko_old_run r;
SELECT is((SELECT count(*)::int FROM rko_old_run r WHERE pg_temp.start(pg_temp.key(r.key)) = r.run), 4, 'a start that has no organization either finds each of them');

-- A direct call with the role of signed-in people. It finds a run that they may see. The table lets only the server add one, and an
-- earlier run changes nothing about that.
CREATE FUNCTION pg_temp.start_directly(p_context jsonb, p_as text) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_run uuid;
BEGIN
  PERFORM pg_temp.act(p_as);
  SET LOCAL ROLE authenticated;
  v_run := public.start_workflow_run(pg_temp.i('shared'), p_context);
  RESET ROLE;
  PERFORM pg_temp.act(NULL);
  RETURN v_run;
END;
$$;
SELECT is(pg_temp.start_directly(pg_temp.key('staff'), 'staff'), pg_temp.start(pg_temp.key('staff'), 'org_platform'), 'platform staff find the run of the platform');
SELECT is(pg_temp.start_directly(pg_temp.key('user'), 'ops_' || o), pg_temp.start(pg_temp.key('user'), 'org_' || o), 'a user of organization ' || o || ' finds the run of it') FROM unnest(ARRAY['a', 'b']) o;
SELECT throws_ok(format('SELECT pg_temp.start_directly(pg_temp.key(%L) || %L, %L)', k, c, 'staff'), '42501', 'new row violates row-level security policy for table "workflow_runs"', 'platform staff, ' || n)
  FROM (VALUES ('fresh', '{}', 'a direct first start'), ('names nothing', '{}', 'the same start with an earlier run'), ('names nothing', jsonb_build_object('organization_id', pg_temp.i('org_a'))::text, 'and for an organization')) x(k, c, n);

-- A failed request counts as ended only when the work of its own organization ended.
SELECT upsert_tenant_domain_event_policy(pg_temp.i('org_b'), jsonb_build_object('key.synthetic', jsonb_build_object('workflow_template_id', pg_temp.i('shared'))));
INSERT INTO domain_events(id, organization_id, event_type, resource_type, resource_id, status, payload) SELECT gen_random_uuid(), pg_temp.i('org_b'), 'key.synthetic', 'shipment', gen_random_uuid(), 'failed', '{}';
CREATE FUNCTION pg_temp.ended() RETURNS uuid LANGUAGE sql AS $$ SELECT public.domain_event_ended_run_v1(e) FROM public.domain_events e WHERE e.organization_id = pg_temp.i('org_b') AND e.event_type = 'key.synthetic' $$;
CREATE TEMP TABLE rko_ended AS SELECT o, pg_temp.start(jsonb_build_object('resource_type', 'shipment', 'resource_id', e.resource_id), o) AS run FROM domain_events e, unnest(ARRAY['org_a', 'org_b']) o WHERE e.organization_id = pg_temp.i('org_b') AND e.event_type = 'key.synthetic';
UPDATE workflow_runs SET workflow_status = 'failed', failure_reason = 'x' WHERE id = (SELECT run FROM rko_ended WHERE o = 'org_a');
SELECT is(pg_temp.ended(), NULL, 'the ended run of another organization does not end a request');
ALTER TABLE workflow_runs DISABLE TRIGGER USER;
UPDATE workflow_runs SET context = jsonb_build_object('payload', jsonb_build_object('organization_id', pg_temp.i('org_b')), 'client_id', pg_temp.i('client_b')) WHERE id = (SELECT run FROM rko_ended WHERE o = 'org_a');
ALTER TABLE workflow_runs ENABLE TRIGGER USER;
SELECT is(pg_temp.ended(), NULL, 'nor does an earlier run without an organization');
UPDATE workflow_runs SET workflow_status = 'failed', failure_reason = 'x' WHERE id = (SELECT run FROM rko_ended WHERE o = 'org_b');
SELECT is(pg_temp.ended(), (SELECT run FROM rko_ended WHERE o = 'org_b'), 'the ended run of its organization does');

SELECT * FROM finish();
ROLLBACK;
