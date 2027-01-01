-- pgTAP: workflow configuration and runs stay in their own scope. Tenant A has two clients, tenant B has one. Every
-- negative case is paired with the same call on the caller's own data.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

CREATE TEMP TABLE wcs(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO wcs(key) SELECT unnest(ARRAY[
  'org_a', 'org_b', 'client_a', 'client_a2', 'client_b', 'sender_a', 'ops_a', 'ops_b', 'admin_a', 'shop_a', 'platform',
  'tpl_a', 'tpl_b', 'tpl_client_a', 'tpl_client_a2', 'map_a', 'map_b', 'map_shared', 'src_a', 'trace']);
GRANT SELECT ON wcs TO authenticated;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM wcs WHERE key = $1 $$;
CREATE FUNCTION pg_temp.act(text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.i($1), 'role', 'authenticated')::text, true),
         set_config('request.jwt.claim.sub', pg_temp.i($1)::text, true),
         set_config('request.jwt.claim.role', 'authenticated', true);
$$;

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO organizations(id, name, slug) SELECT id, 'Scope ' || key, 'wcs-' || id FROM wcs WHERE key LIKE 'org\__';
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO clients(id, organization_id, name, slug, status) VALUES
  (pg_temp.i('client_a'), pg_temp.i('org_a'), 'Client A', 'wcs-' || pg_temp.i('client_a'), 'active'),
  (pg_temp.i('client_a2'), pg_temp.i('org_a'), 'Client A2', 'wcs-' || pg_temp.i('client_a2'), 'active'),
  (pg_temp.i('client_b'), pg_temp.i('org_b'), 'Client B', 'wcs-' || pg_temp.i('client_b'), 'active');
INSERT INTO senders(id, client_id, name, status) VALUES (pg_temp.i('sender_a'), pg_temp.i('client_a'), 'Sender A', 'active');
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT pg_temp.i(k), pg_temp.i(o), k || '-' || pg_temp.i(k) || '@example.test', k, t, 'active', s, pg_temp.i(sid)
  FROM (VALUES
    ('ops_a', 'org_a', 'ops_admin', 'tenant', NULL),
    ('ops_b', 'org_b', 'ops_admin', 'tenant', NULL),
    ('admin_a', 'org_a', 'client_admin', 'client', 'client_a'),
    ('shop_a', 'org_a', 'sender_user', 'sender', 'sender_a'),
    ('platform', 'org_b', 'super_admin', 'platform', NULL)) v(k, o, t, s, sid);
SELECT provision_rbac_roles_from_templates_v1(pg_temp.i('org_a'), ARRAY['ops_admin'], pg_temp.i('ops_a'));
SELECT provision_rbac_roles_from_templates_v1(pg_temp.i('org_b'), ARRAY['ops_admin'], pg_temp.i('ops_b'));
INSERT INTO rbac_user_role_assignments(organization_id, user_id, role_id, assigned_by_user_id)
SELECT r.organization_id, u.id, r.id, u.id
  FROM users u JOIN rbac_roles r ON r.organization_id = u.organization_id AND r.key = 'ops_admin'
 WHERE u.id IN (pg_temp.i('ops_a'), pg_temp.i('ops_b'))
ON CONFLICT DO NOTHING;

INSERT INTO workflow_templates(id, name, version, status, scope_type, scope_id) VALUES
  (pg_temp.i('tpl_a'), 'wcs own', 1, 'active', 'tenant', pg_temp.i('org_a')),
  (pg_temp.i('tpl_b'), 'wcs private to B', 9, 'active', 'tenant', pg_temp.i('org_b')),
  (pg_temp.i('tpl_client_a'), 'wcs client A', 1, 'active', 'client', pg_temp.i('client_a')),
  (pg_temp.i('tpl_client_a2'), 'wcs client A2', 1, 'active', 'client', pg_temp.i('client_a2'));
INSERT INTO workflow_template_steps(workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled, metadata)
SELECT pg_temp.i(k), 1, 'binding_marketing_lead_review_task', 'success', 'task_enqueue_dynamic', 'v1', true,
       '{"task_path":"$.context.binding_payload.task","context_key":"task"}'::jsonb
  FROM unnest(ARRAY['tpl_a', 'tpl_b']) k;
-- A workflow of a client only has steps that touch no record of the organization.
INSERT INTO workflow_template_steps(workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled)
SELECT pg_temp.i(k), 1, 'noop', 'success', 'workflow_binding_noop', 'v1', true FROM unnest(ARRAY['tpl_client_a', 'tpl_client_a2']) k;
INSERT INTO workflow_template_start_policy(workflow_template_id, required_capability)
SELECT pg_temp.i(k), 'workflow_runs.write' FROM unnest(ARRAY['tpl_a', 'tpl_b']) k;
INSERT INTO mapping_configs(id, organization_id, mapping_type, mapping_key, mapping_config)
SELECT pg_temp.i(k), pg_temp.i(o), 'webhook_inbound', 'wcs-' || pg_temp.i(k), '{}'::jsonb
  FROM (VALUES ('map_a', 'org_a'), ('map_b', 'org_b'), ('map_shared', NULL)) v(k, o);
INSERT INTO webhook_sources(id, organization_id, source_identifier, name, provider_type, mapping_config_id, auth_token_hash)
VALUES (pg_temp.i('src_a'), pg_temp.i('org_a'), 'wcs-' || pg_temp.i('src_a'), 'Source A', 'generic', pg_temp.i('map_a'), md5(random()::text));

-- 1. Bindings -------------------------------------------------------------------------------------------------------
CREATE FUNCTION pg_temp.bind(p_scope text, p_id uuid, p_tpl uuid, p_enabled boolean, p_note text, p_stage text DEFAULT 'one')
RETURNS text LANGUAGE sql AS $$
  SELECT api.register_workflow_binding_v1(jsonb_build_object(
    'binding_key', 'wcs.binding', 'stage_key', p_stage, 'scope_type', p_scope, 'scope_id', p_id,
    'workflow_template_id', p_tpl, 'enabled', p_enabled, 'priority', 5, 'condition', jsonb_build_object('note', p_note)))->>'ok';
$$;
CREATE FUNCTION pg_temp.sim(p_scope text, p_id uuid) RETURNS text LANGUAGE sql AS $$
  SELECT api.simulate_binding_dispatch_v1(jsonb_build_object(
    'binding_key', 'wcs.binding', 'stage_key', 'one', 'scope_type', p_scope, 'scope_id', p_id))#>>'{stage_payload,condition,note}';
$$;
CREATE FUNCTION pg_temp.listed() RETURNS text LANGUAGE sql AS $$
  SELECT concat_ws(' ', status, condition->>'note', workflow_template_id, priority)
    FROM public.workflow_bindings_console_v1 WHERE binding_key = 'wcs.binding';
$$;

SELECT pg_temp.act('ops_b');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.bind('client', pg_temp.i('client_b'), NULL, true, 'secret of B client'), 'true', 'an operator binds for a client of the organization');
SELECT is(pg_temp.bind('tenant', pg_temp.i('org_b'), pg_temp.i('tpl_b'), true, 'secret of B'), 'true', 'an operator binds for the organization');
SELECT is(pg_temp.listed(), concat_ws(' ', 'active', 'secret of B', pg_temp.i('tpl_b'), 5), 'the operator reads the saved values back in the list');

RESET ROLE;
SELECT pg_temp.act('admin_a');
SET LOCAL ROLE authenticated;
SELECT throws_ok(format('SELECT pg_temp.bind(''client'', %L, NULL, true, ''x'')', id), '42501', NULL, 'a client admin cannot bind for ' || key)
  FROM wcs WHERE key IN ('client_b', 'client_a2');
SELECT throws_ok(format('SELECT pg_temp.bind(''client'', %L, NULL, true, ''x'')', gen_random_uuid()), '42501',
  'register_workflow_binding_v1 scope_id outside caller scope', 'an unknown client answers the same');
SELECT throws_ok(format('SELECT pg_temp.bind(''tenant'', %L, NULL, true, ''x'')', pg_temp.i('org_a')), '42501', NULL, 'a client admin cannot bind for the organization');
SELECT throws_ok(format('SELECT pg_temp.bind(''client'', %L, %L, true, ''x'')', pg_temp.i('client_a'), pg_temp.i('tpl_client_a2')), '42501', NULL, 'a client admin cannot bind a sibling''s template');
SELECT is(pg_temp.bind('client', pg_temp.i('client_a'), pg_temp.i('tpl_client_a'), true, 'of A client'), 'true', 'a client admin binds for its own client');
SELECT is(pg_temp.bind('sender', pg_temp.i('sender_a'), NULL, true, 'of A sender'), 'true', 'a client admin binds for its own sender');
SELECT throws_ok(format('SELECT pg_temp.sim(''client'', %L)', id), '42501', NULL, 'a client admin cannot simulate ' || key)
  FROM wcs WHERE key IN ('client_b', 'client_a2');
SELECT is(pg_temp.sim('client', pg_temp.i('client_a')), 'of A client', 'a client admin simulates its own binding');
SELECT lives_ok('SELECT pg_temp.sim(''global'', NULL)', 'the global default can still be simulated');

RESET ROLE;
SELECT pg_temp.act('ops_a');
SET LOCAL ROLE authenticated;
SELECT throws_ok(format('SELECT pg_temp.bind(''client'', %L, NULL, true, ''x'')', pg_temp.i('client_b')), '42501', NULL, 'an operator cannot bind for another tenant''s client');
SELECT throws_ok(format('SELECT pg_temp.bind(''tenant'', NULL, %L, true, ''x'')', pg_temp.i('tpl_b')), '42501', NULL, 'an operator cannot bind another tenant''s template');
SELECT throws_ok(format('SELECT pg_temp.sim(''client'', %L)', pg_temp.i('client_b')), '42501', NULL, 'an operator cannot read another tenant''s condition');
SELECT is(pg_temp.listed(), 'active 5', 'another tenant''s template and condition are not in the list');
SELECT is(pg_temp.bind('tenant', NULL, pg_temp.i('tpl_a'), false, 'off for A'), 'true', 'an operator switches the stage off for its organization');
SELECT is(pg_temp.bind('tenant', NULL, NULL, true, 'first?', 'zero'), 'true', 'an operator adds a stage to a known binding');
SELECT is(pg_temp.listed(), concat_ws(' ', 'disabled', 'off for A', pg_temp.i('tpl_a'), 5), 'the operator sees the stage off');
RESET ROLE;
SELECT is((SELECT concat_ws(' ', is_enabled, workflow_template_id, condition) FROM workflow_binding_stage_registry WHERE binding_key = 'wcs.binding' AND stage_key = 'one'),
  't {}', 'the shared registry keeps the stage on and holds no tenant values');
SELECT is((SELECT enabled FROM resolve_workflow_binding_v1('wcs.binding', 'one', jsonb_build_object('organization_id', pg_temp.i('org_a')))), false, 'the dispatcher skips the stage for tenant A');
SELECT is((SELECT enabled FROM resolve_workflow_binding_v1('wcs.binding', 'one', jsonb_build_object('organization_id', pg_temp.i('org_b')))), true, 'the dispatcher still runs the stage for tenant B');
SELECT pg_temp.act('ops_b');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.listed(), concat_ws(' ', 'active', 'secret of B', pg_temp.i('tpl_b'), 5), 'tenant B keeps its stage and values');
RESET ROLE;
-- Copying and resetting an override follow the same scope rule as registering one.
CREATE FUNCTION pg_temp.override(p_action text, p_scope text, p_id uuid) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_result jsonb;
BEGIN
  EXECUTE format('SELECT api.ui_workflow_binding_%s_override_v1(%L, %L, %L, %L)', p_action, 'wcs.binding', 'one', p_scope, p_id)
    INTO v_result;
  RETURN v_result->>'ok';
END;
$$;
CREATE FUNCTION pg_temp.versions(text) RETURNS integer LANGUAGE sql AS $$
  SELECT count(*)::int FROM settings_versions WHERE category = 'workflow_binding_policy' AND scope_id = pg_temp.i($1);
$$;
CREATE TEMP TABLE wcs_versions AS SELECT pg_temp.versions('org_a') AS org_a;
SELECT pg_temp.act('admin_a');
SELECT ok(user_has_capability_v1('workflow_runs.write', 'client', pg_temp.i('client_a')), 'a client admin holds the permission that both calls ask for, for its own client');
SELECT ok(NOT user_has_capability_v1('workflow_runs.write', 'tenant', pg_temp.i('org_a')), 'and not for the organization');
SET LOCAL ROLE authenticated;
SELECT throws_ok(format('SELECT pg_temp.override(%L, ''tenant'', %L)', a, pg_temp.i('org_a')), '42501',
  format('ui_workflow_binding_%s_override_v1 scope_id outside caller scope', a), format('a client admin cannot %s the organization''s binding', a))
  FROM unnest(ARRAY['clone', 'reset']) a;
SELECT throws_ok(format('SELECT pg_temp.override(%L, ''tenant'', NULL)', a), '42501', NULL, format('leaving the organization out does not help to %s it', a))
  FROM unnest(ARRAY['clone', 'reset']) a;
SELECT throws_ok(format('SELECT pg_temp.override(%L, ''organization'', %L)', a, pg_temp.i('org_a')), '42501',
  format('ui_workflow_binding_%s_override_v1 scope_id outside caller scope', a), format('nor does the other name of that level help to %s it', a))
  FROM unnest(ARRAY['clone', 'reset']) a;
SELECT throws_ok(format('SELECT pg_temp.override(%L, ''client'', %L)', a, pg_temp.i('client_a2')), '42501', NULL, format('a client admin cannot %s a sibling''s binding', a))
  FROM unnest(ARRAY['clone', 'reset']) a;
SELECT is(pg_temp.override(a, 'client', pg_temp.i('client_a')), 'true', format('a client admin can %s its own binding', a))
  FROM unnest(ARRAY['clone', 'reset']) a;
RESET ROLE;
-- The organization gives one sender account the permission.
SELECT ok(settings_id IS NOT NULL, 'an access rule of the organization names the sender account') FROM upsert_settings_value_v1('access_control_policy', 'tenant', pg_temp.i('org_a'),
  jsonb_build_object('assignments', jsonb_build_object('user_id', jsonb_build_object(pg_temp.i('shop_a'), jsonb_build_array('client_admin')))), 1, 'Scope test');
SELECT pg_temp.act('shop_a');
SET LOCAL ROLE authenticated;
SELECT throws_ok(format('SELECT pg_temp.override(%L, ''tenant'', %L)', a, pg_temp.i('org_a')), '42501',
  format('ui_workflow_binding_%s_override_v1 scope_id outside caller scope', a), format('a sender account with the permission cannot %s the organization''s binding', a))
  FROM unnest(ARRAY['clone', 'reset']) a;
SELECT throws_ok(format('SELECT pg_temp.override(%L, ''client'', %L)', a, pg_temp.i('client_a')), '42501', NULL, format('nor %s the binding of its client', a))
  FROM unnest(ARRAY['clone', 'reset']) a;
-- Its own binding names no workflow yet, so it takes over the one of its client before it can copy it.
SELECT is(pg_temp.override(a, 'sender', pg_temp.i('sender_a')), 'true', format('but it can %s its own binding', a))
  FROM unnest(ARRAY['reset', 'clone']) a;
RESET ROLE;
SELECT is(pg_temp.versions('org_a'), (SELECT org_a FROM wcs_versions), 'the organization''s binding did not change');
SELECT pg_temp.act('ops_a');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.override(a, 'tenant', pg_temp.i('org_a')), 'true', format('an operator can %s the organization''s binding', a))
  FROM unnest(ARRAY['clone', 'reset']) a;
SELECT throws_ok(format('SELECT pg_temp.override(%L, ''tenant'', %L)', a, pg_temp.i('org_b')), '42501', NULL, format('an operator cannot %s another tenant''s binding', a))
  FROM unnest(ARRAY['clone', 'reset']) a;
RESET ROLE;
SELECT pg_temp.act('platform');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.override(a, 'tenant', pg_temp.i('org_a')), 'true', format('a platform account can %s an organization''s binding', a))
  FROM unnest(ARRAY['clone', 'reset']) a;
RESET ROLE;
SELECT pg_temp.act('platform');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.bind('global', NULL, NULL, false, 'platform'), 'true', 'a platform account changes the shared binding');
RESET ROLE;
SELECT is((SELECT concat_ws(' ', is_enabled, condition->>'note') FROM workflow_binding_stage_registry WHERE binding_key = 'wcs.binding' AND stage_key = 'one'),
  'f platform', 'a global registration writes the shared registry');

-- 2. Schedules, copies and start rules ------------------------------------------------------------------------------
CREATE FUNCTION pg_temp.schedule(uuid) RETURNS uuid LANGUAGE sql AS $$
  SELECT (api.ui_create_workflow_schedule_trigger_v1($1, '{"type":"interval","interval_seconds":3600}'::jsonb)->>'workflow_schedule_trigger_id')::uuid;
$$;
CREATE FUNCTION pg_temp.copy(p_from uuid, p_args jsonb DEFAULT '{}') RETURNS boolean LANGUAGE sql AS $$
  SELECT api.ui_create_workflow_template_v1(jsonb_build_object('name', 'wcs copy ' || gen_random_uuid(), 'clone_from_template_id', p_from) || p_args)->>'workflow_template_id' IS NOT NULL;
$$;
CREATE TEMP TABLE wcs_schedule(owner text, id uuid);
GRANT ALL ON wcs_schedule TO authenticated;

SELECT pg_temp.act('ops_b');
SET LOCAL ROLE authenticated;
INSERT INTO wcs_schedule SELECT 'b', pg_temp.schedule(pg_temp.i('tpl_b'));
RESET ROLE;
SELECT pg_temp.act('ops_a');
SET LOCAL ROLE authenticated;
INSERT INTO wcs_schedule SELECT 'a', pg_temp.schedule(pg_temp.i('tpl_a'));
SELECT ok((SELECT id IS NOT NULL FROM wcs_schedule WHERE owner = 'a'), 'an operator schedules an own template');
SELECT throws_ok(format('SELECT pg_temp.schedule(%L)', id), '42501', NULL, 'an operator cannot schedule: ' || label)
  FROM (VALUES ('another tenant''s template', pg_temp.i('tpl_b')), ('an unknown template', gen_random_uuid())) v(label, id);
SELECT throws_ok(format('SELECT api.ui_run_workflow_schedule_trigger_v1(%L)', id), NULL, NULL, 'an operator cannot run: ' || label)
  FROM (SELECT 'another tenant''s schedule', id FROM wcs_schedule WHERE owner = 'b' UNION ALL SELECT 'an unknown schedule', gen_random_uuid()) v(label, id);
SELECT is(api.ui_run_workflow_schedule_trigger_v1(id)->>'status', 'preflight_failed', 'an own schedule still runs its checks') FROM wcs_schedule WHERE owner = 'a';
SELECT throws_ok(format('UPDATE api.workflow_schedule_triggers SET workflow_template_id = %L WHERE id = %L', pg_temp.i('tpl_b'), id), '42501', NULL, 'an own schedule cannot be pointed at another tenant''s template')
  FROM wcs_schedule WHERE owner = 'a';
SELECT lives_ok(format('UPDATE api.workflow_schedule_triggers SET enabled = false WHERE id = %L', id), 'an own schedule can be switched off') FROM wcs_schedule WHERE owner = 'a';
SELECT ok(pg_temp.copy(pg_temp.i('tpl_client_a2')), 'an operator copies a template of a client');
SELECT throws_ok(format('SELECT pg_temp.copy(%L)', pg_temp.i('tpl_b')), NULL, NULL, 'an operator cannot copy another tenant''s template');
SELECT is((SELECT array_agg(k.key) FROM api.workflow_template_start_policy p JOIN wcs k ON k.id = p.workflow_template_id), ARRAY['tpl_a'], 'start rules of another tenant''s templates are hidden');
RESET ROLE;
SELECT pg_temp.act('admin_a');
SET LOCAL ROLE authenticated;
SELECT ok(pg_temp.copy(pg_temp.i('tpl_client_a')), 'a client admin copies its own template');
SELECT throws_ok(format('SELECT pg_temp.copy(%L)', id), NULL, NULL, 'a client admin cannot copy: ' || label)
  FROM (VALUES ('a sibling''s template', pg_temp.i('tpl_client_a2')), ('an unknown template', gen_random_uuid())) v(label, id);
SELECT throws_ok(format('SELECT pg_temp.copy(NULL, %L)', jsonb_build_object('scope_type', s, 'scope_id', pg_temp.i(k))), '42501', NULL, 'a client admin cannot create a template for ' || k)
  FROM (VALUES ('client', 'client_a2'), ('tenant', 'org_a')) v(s, k);
SELECT ok(pg_temp.copy(id), 'a client admin copies a shared template')
  FROM (SELECT id FROM api.workflow_templates WHERE scope_type = 'global' AND name = 'three_day_whatsapp_reminder_v1') g;
SELECT throws_ok(format('SELECT pg_temp.copy(%L)', id), '42501', 'workflow_step_not_allowed: a client or sender cannot use the step settlement_batch', 'but not one with a step of the organization')
  FROM (SELECT id FROM api.workflow_templates WHERE scope_type = 'global' AND name = 'cod_driver_shift_settlement_v1') g;
SELECT ok(pg_temp.schedule(pg_temp.i('tpl_client_a')) IS NOT NULL, 'a client admin schedules its own template');
SELECT throws_ok(format('SELECT pg_temp.schedule(%L)', pg_temp.i('tpl_client_a2')), '42501', NULL, 'a client admin cannot schedule a sibling''s template');
RESET ROLE;

-- 3. Webhook rules --------------------------------------------------------------------------------------------------
CREATE FUNCTION pg_temp.rule(p_map uuid, p_tpl uuid, p_rule uuid DEFAULT NULL) RETURNS uuid LANGUAGE sql AS $$
  SELECT (api.ui_upsert_webhook_rule_v1(jsonb_build_object('rule_id', p_rule, 'webhook_source_id', pg_temp.i('src_a'),
    'event_type', 'wcs.' || gen_random_uuid(), 'name', 'wcs rule', 'domain_category', 'shipment',
    'mapping_config_id', p_map, 'workflow_template_id', p_tpl))->>'webhook_rule_id')::uuid;
$$;
CREATE TEMP TABLE wcs_rule(id uuid);
GRANT ALL ON wcs_rule TO authenticated;
SELECT pg_temp.act('ops_a');
SET LOCAL ROLE authenticated;
INSERT INTO wcs_rule SELECT pg_temp.rule(pg_temp.i('map_a'), pg_temp.i('tpl_a'));
SELECT ok((SELECT id IS NOT NULL FROM wcs_rule), 'a rule uses the organization''s mapping and template');
SELECT ok(pg_temp.rule(pg_temp.i('map_shared'), (SELECT t.id FROM api.workflow_templates t WHERE scope_type = 'global' ORDER BY name LIMIT 1)) IS NOT NULL, 'a rule uses a shared mapping and template');
SELECT throws_ok(format('SELECT pg_temp.rule(%L, %L, %L)', m, t, r), '23503', 'ui_upsert_webhook_rule_v1 mapping_config_id or workflow_template_id not found', label)
  FROM (VALUES
    (pg_temp.i('map_b'), pg_temp.i('tpl_a'), NULL::uuid, 'a new rule cannot use another tenant''s mapping'),
    (pg_temp.i('map_a'), pg_temp.i('tpl_b'), NULL, 'a new rule cannot use another tenant''s template'),
    (gen_random_uuid(), pg_temp.i('tpl_a'), NULL, 'an unknown mapping answers the same'),
    (pg_temp.i('map_b'), NULL, (SELECT id FROM wcs_rule), 'an existing rule cannot move to another tenant''s mapping'),
    (NULL, pg_temp.i('tpl_b'), (SELECT id FROM wcs_rule), 'an existing rule cannot move to another tenant''s template')) v(m, t, r, label);
SELECT is(pg_temp.rule(pg_temp.i('map_shared'), NULL, (SELECT id FROM wcs_rule)), (SELECT id FROM wcs_rule), 'an existing rule moves to a shared mapping');
RESET ROLE;

-- 4. Runs without an organization, and traces -----------------------------------------------------------------------
-- A worker starts these runs, so there is no signed-in user.
SELECT set_config(claim, '', true) FROM unnest(ARRAY['request.jwt.claims', 'request.jwt.claim.sub', 'request.jwt.claim.role']) claim;
CREATE TEMP TABLE wcs_run AS
SELECT label, start_workflow_run(pg_temp.i(CASE label WHEN 'b' THEN 'tpl_b' ELSE 'tpl_a' END), ctx || jsonb_build_object('n', label)) AS id
  FROM (VALUES
    ('a', jsonb_build_object('organization_id', pg_temp.i('org_a'))),
    ('b', jsonb_build_object('organization_id', pg_temp.i('org_b'))),
    ('none', '{}'::jsonb)) v(label, ctx);
-- A new run always gets one. An earlier release stored runs without.
SET LOCAL session_replication_role = replica;
UPDATE workflow_runs SET context = context - 'organization_id' WHERE id = (SELECT id FROM wcs_run WHERE label = 'none');
SET LOCAL session_replication_role = origin;
UPDATE workflow_runs SET triggered_by_request_id = pg_temp.i('trace') WHERE id IN (SELECT id FROM wcs_run);
GRANT SELECT ON wcs_run TO authenticated;
CREATE FUNCTION pg_temp.seen() RETURNS text LANGUAGE sql AS $$
  SELECT concat_ws(' | ',
    (SELECT string_agg(k.label, ',' ORDER BY k.label) FROM wcs_run k JOIN api.workflow_runs r USING (id)),
    (SELECT string_agg(DISTINCT k.label, ',') FROM wcs_run k JOIN api.workflow_run_steps s ON s.workflow_run_id = k.id),
    (SELECT string_agg(k.label, ',' ORDER BY k.label) FROM wcs_run k
      JOIN jsonb_array_elements(api.ui_get_trace_v1(pg_temp.i('trace'))->'workflow_runs') t ON t->>'id' = k.id::text),
    (SELECT string_agg(k.label, ',' ORDER BY k.label) FROM wcs_run k
      JOIN jsonb_array_elements(api.ui_get_trace_v2(jsonb_build_object('correlation_id', pg_temp.i('trace')))#>'{trace,workflow_runs}') t ON t->>'id' = k.id::text));
$$;
SELECT pg_temp.act('ops_a');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.seen(), 'a | a | a | a', 'tenant A reads its own run in the table, the steps and both traces');
RESET ROLE;
SELECT pg_temp.act('ops_b');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.seen(), 'b | b | b | b', 'tenant B reads its own run in the table, the steps and both traces');
RESET ROLE;
SELECT pg_temp.act('platform');
SET LOCAL ROLE authenticated;
SELECT is((SELECT string_agg(k.label, ',' ORDER BY k.label) FROM wcs_run k JOIN api.workflow_runs r USING (id)), 'b,none', 'a platform account still sees a run without an organization');
RESET ROLE;

SELECT set_config('request.jwt.claims', '', true), set_config('request.jwt.claim.sub', '', true), set_config('request.jwt.claim.role', '', true);
INSERT INTO providers(id, organization_id, name, provider_type)
VALUES (pg_temp.i('trace'), pg_temp.i('org_a'), 'Workflow trace provider', 'http');
INSERT INTO outbound_calls(call_type, target_type, target_id, method, url, context)
VALUES ('provider_api', 'provider', pg_temp.i('trace'), 'POST', 'https://example.test/', jsonb_build_object('organization_id', pg_temp.i('org_a'), 'client_id', pg_temp.i('client_a')));
SELECT is((SELECT concat_ws(' ', r.context->>'organization_id', r.context->>'client_id')
             FROM outbound_calls c JOIN workflow_run_steps s ON s.id = c.workflow_run_step_id JOIN workflow_runs r ON r.id = s.workflow_run_id
            WHERE c.target_id = pg_temp.i('trace')),
  concat_ws(' ', pg_temp.i('org_a'), pg_temp.i('client_a')), 'the wrapper run of an outbound call names its organization and client');

-- 5. Plugins and templates chosen by name ---------------------------------------------------------------------------
CREATE TEMP TABLE wcs_plugin AS
SELECT label, binding, gen_random_uuid() AS plugin, gen_random_uuid() AS version
  FROM (VALUES
    ('own', '{"template_name":"wcs own"}'::jsonb),
    ('foreign name', '{"template_name":"wcs private to B"}'),
    ('foreign id', jsonb_build_object('template_id', pg_temp.i('tpl_b'))),
    ('own id', jsonb_build_object('template_id', pg_temp.i('tpl_a')))) v(label, binding);
GRANT SELECT ON wcs_plugin TO authenticated;
INSERT INTO integration_plugins(id, organization_id, plugin_key, name, plugin_kind)
SELECT plugin, pg_temp.i('org_a'), 'wcs-' || plugin, 'wcs plugin', 'webhook' FROM wcs_plugin;
INSERT INTO integration_plugin_versions(id, plugin_id, organization_id, version_no, status, workflow_binding)
SELECT version, plugin, pg_temp.i('org_a'), 1, 'approved', binding FROM wcs_plugin;
SELECT pg_temp.act('ops_a');
SET LOCAL ROLE authenticated;
SELECT is(api.integration_plugin_validate_v1(version)->>'ok', CASE WHEN label LIKE 'own%' THEN 'true' ELSE 'false' END, 'plugin validation, ' || label) FROM wcs_plugin;
SELECT ok(api.integration_plugin_validate_v1(version)::text NOT LIKE '%private to B%', 'validation does not name another tenant''s template') FROM wcs_plugin WHERE label = 'foreign id';
SELECT throws_ok(format('SELECT api.integration_plugin_activate_v1(%L::uuid)', version), 'P0001', NULL, 'plugin activation refused, ' || label) FROM wcs_plugin WHERE label LIKE 'foreign%';
SELECT is(api.integration_plugin_activate_v1(version)->>'ok', 'true', 'plugin activation, ' || label) FROM wcs_plugin WHERE label LIKE 'own%';
RESET ROLE;

-- 6. Task type catalog ----------------------------------------------------------------------------------------------
CREATE FUNCTION pg_temp.catalog(text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('version', 1, 'task_types', jsonb_agg(CASE WHEN e->>'key' = k THEN e || jsonb_build_object('default_priority', $1::int) ELSE e END))
    FROM settings s, jsonb_array_elements(s.cached_value->'task_types') e,
         (SELECT metadata#>>'{workflow_schedule_task_payload_defaults,task_type_key}' AS k FROM operation_templates WHERE operation_name = 'binding_marketing_lead_review_task') o
   WHERE s.category = 'task_type_catalog' AND s.scope_type = 'global';
$$;
UPDATE operation_templates SET metadata = metadata #- '{workflow_schedule_task_payload_defaults,priority}' WHERE operation_name = 'binding_marketing_lead_review_task';
SELECT upsert_settings_value_v1('task_type_catalog', 'tenant', pg_temp.i('org_a'), pg_temp.catalog('11'), 1, 'pgTAP');
SELECT upsert_settings_value_v1('task_type_catalog', 'tenant', pg_temp.i('org_b'), pg_temp.catalog('77'), 1, 'pgTAP');
UPDATE settings SET last_updated = now() + interval '1 day' WHERE category = 'task_type_catalog' AND scope_id = pg_temp.i('org_b');
SELECT pg_temp.act('ops_a');
SET LOCAL ROLE authenticated;
SELECT is(api.ui_repair_workflow_schedule_task_payload_v1(id)->>'priority', '11', 'the repair reads the organization''s task type, not another tenant''s') FROM wcs_schedule WHERE owner = 'a';
RESET ROLE;

-- 7. Approval template of a dispatch exception ----------------------------------------------------------------------
-- The preview is replaced for this transaction: only the choice of the template is under test.
INSERT INTO shipments(id, organization_id, client_id, sender_id, service_type, tracking_number, status)
VALUES (pg_temp.i('trace'), pg_temp.i('org_a'), pg_temp.i('client_a'), pg_temp.i('sender_a'), 'delivery', 'WCS' || upper(substr(md5(random()::text), 1, 9)), 'created');
INSERT INTO task_types(organization_id, key, name) VALUES (pg_temp.i('org_a'), 'dispatch_exception_review', 'Dispatch exception review')
ON CONFLICT DO NOTHING;
CREATE TEMP TABLE wcs_task AS SELECT t.id
  FROM create_task_v1('dispatch_exception_review', jsonb_build_object('organization_id', pg_temp.i('org_a'), 'client_id', pg_temp.i('client_a')), 'shipment', pg_temp.i('trace')) t(id);
GRANT SELECT ON wcs_task TO authenticated;
CREATE OR REPLACE FUNCTION public.preview_dispatch_exception_resolution_v1(p_task_id uuid, p_resolution_action text, p_params jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
  SELECT jsonb_build_object('decision_status', 'manual_review_required', 'approval_workflow_template_name', p_params->>'template');
$$;
SELECT pg_temp.act('ops_a');
SET LOCAL ROLE authenticated;
SELECT throws_ok(format('SELECT api.ui_execute_dispatch_exception_resolution_v1(''dispatch_exception_review.complete'', ''dispatch_exception_review'', ARRAY[%L], NULL, 1, %L)',
    id, jsonb_build_object('resolution_action', 'reattempt', 'template', 'wcs private to B')),
  '23503', 'ui_execute_dispatch_exception_resolution_v1 workflow template missing wcs private to B', 'a dispatch exception does not start another tenant''s approval') FROM wcs_task;
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
