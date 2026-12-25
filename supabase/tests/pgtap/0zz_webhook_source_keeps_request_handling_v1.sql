-- Saving a webhook source keeps the reply, request ID and create workflow chosen under Request handling.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations (id, name, slug) VALUES
  ('5a170630-0a00-4000-8000-000000000001', 'Fixture A source-keeps', 'source-keeps-a'),
  ('5a170630-0a00-4000-8000-000000000002', 'Fixture B source-keeps', 'source-keeps-b');
INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
  ('5a170630-0a00-4000-8000-000000000011', '5a170630-0a00-4000-8000-000000000001', 'Client one', 'source-keeps-c1', 'active'),
  ('5a170630-0a00-4000-8000-000000000012', '5a170630-0a00-4000-8000-000000000001', 'Client two', 'source-keeps-c2', 'active'),
  ('5a170630-0a00-4000-8000-000000000013', '5a170630-0a00-4000-8000-000000000002', 'Client other', 'source-keeps-c3', 'active');
INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id, status) VALUES
  ('5a170630-0a00-4000-8000-0000000000a1', '5a170630-0a00-4000-8000-000000000001', 'source-keeps-a1@example.test', 'Ops One', 'ops_admin', 'tenant', NULL, 'active'),
  ('5a170630-0a00-4000-8000-0000000000a2', '5a170630-0a00-4000-8000-000000000001', 'source-keeps-a2@example.test', 'Ops Two', 'ops_admin', 'tenant', NULL, 'active'),
  ('5a170630-0a00-4000-8000-0000000000a3', '5a170630-0a00-4000-8000-000000000001', 'source-keeps-a3@example.test', 'Finance Viewer', 'finance_viewer', 'tenant', NULL, 'active'),
  ('5a170630-0a00-4000-8000-0000000000c1', '5a170630-0a00-4000-8000-000000000001', 'source-keeps-c1@example.test', 'Client Admin One', 'client_admin', 'client', '5a170630-0a00-4000-8000-000000000011', 'active'),
  ('5a170630-0a00-4000-8000-0000000000c2', '5a170630-0a00-4000-8000-000000000001', 'source-keeps-c2@example.test', 'Client Admin Two', 'client_admin', 'client', '5a170630-0a00-4000-8000-000000000012', 'active'),
  ('5a170630-0a00-4000-8000-0000000000b1', '5a170630-0a00-4000-8000-000000000002', 'source-keeps-b1@example.test', 'Other Ops', 'ops_admin', 'tenant', NULL, 'active');

-- Runs one statement as a signed-in person, or as anon, and gives back its JSON or the refusal.
CREATE FUNCTION pg_temp.ask(p_who text, p_sql text) RETURNS jsonb LANGUAGE plpgsql AS $f$
DECLARE v_result jsonb; v_id text := '5a170630-0a00-4000-8000-0000000000' || p_who;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', CASE WHEN p_who = 'anon' THEN '' ELSE v_id END, true);
  PERFORM set_config('request.jwt.claims', CASE WHEN p_who = 'anon' THEN '{"role":"anon"}'
    ELSE json_build_object('sub', v_id, 'role', 'authenticated')::text END, true);
  EXECUTE 'SET LOCAL ROLE ' || CASE WHEN p_who = 'anon' THEN 'anon' ELSE 'authenticated' END;
  BEGIN
    EXECUTE p_sql INTO v_result;
  EXCEPTION WHEN OTHERS THEN
    v_result := jsonb_build_object('error', SQLERRM, 'code', SQLSTATE);
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  RETURN v_result;
END $f$;

INSERT INTO public.senders (id, client_id, name, brand_name, auto_provisioned, status) VALUES
  ('5a170630-0a00-4000-8000-000000000031', '5a170630-0a00-4000-8000-000000000011', 'Sender one', 'Sender one', FALSE, 'active');
INSERT INTO public.mapping_configs (id, organization_id, mapping_type, mapping_key, mapping_config, mapping_version, managed_by, managed_metadata) VALUES
  ('5a170630-0a00-4000-8000-000000000041', '5a170630-0a00-4000-8000-000000000001', 'webhook_inbound', 'source.keeps', '{"target":"shipments.create","enabled":true}', 1, 'platform', '{}');

CREATE FUNCTION pg_temp.save(p_who text, p_more jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $f$
  SELECT pg_temp.ask(p_who, format('SELECT to_jsonb(public.ui_upsert_webhook_source_v1(%L::jsonb))', '{
    "organization_id":"5a170630-0a00-4000-8000-000000000001","source_identifier":"source-keeps","name":"Store",
    "provider_type":"generic","mapping_config_id":"5a170630-0a00-4000-8000-000000000041",
    "sender_id":"5a170630-0a00-4000-8000-000000000031","rate_limit_per_hour":1000,"enabled":true}'::jsonb || p_more
    || jsonb_strip_nulls(jsonb_build_object('source_id', (SELECT id FROM public.webhook_sources WHERE source_identifier = 'source-keeps')))));
$f$;
CREATE FUNCTION pg_temp.policy(p_path text) RETURNS text LANGUAGE sql AS $f$
  SELECT p.policy #>> p_path::text[] FROM public.webhook_sources s CROSS JOIN LATERAL public.resolve_webhook_ingest_policy(s.id) p
   WHERE s.source_identifier = 'source-keeps';
$f$;

SELECT is(pg_temp.save('a1')->>'error', NULL, 'an ops admin adds a source');
SELECT is(pg_temp.policy('{ack,mode}'), 'accepted_async', 'a new source gets the default reply');
SELECT is(pg_temp.policy('{validation,idempotency,header}'), 'Idempotency-Key', 'and the default request ID');

-- What the Request handling form changes.
UPDATE public.settings s SET cached_value = jsonb_set(jsonb_set(s.cached_value, '{ack,mode}', '"validated_sync"'), '{validation,idempotency}',
  '{"header":"X-Request-Id","body_path":"order.ref","required":true}')
 WHERE s.category = 'webhook_ingest_policy' AND s.scope_type = 'source'
   AND s.scope_id = (SELECT id FROM public.webhook_sources WHERE source_identifier = 'source-keeps');
CREATE TEMP TABLE before AS SELECT pg_temp.policy('{workflow}')::jsonb - 'notes' AS workflow;

SELECT is(pg_temp.save('a1', '{"name":"Store renamed"}')->>'error', NULL, 'the name alone is changed');
SELECT is((SELECT name FROM public.webhook_sources WHERE source_identifier = 'source-keeps'), 'Store renamed', 'the name is saved');
SELECT is(pg_temp.policy('{ack,mode}'), 'validated_sync', 'the chosen reply is kept');
SELECT is(pg_temp.policy('{validation,idempotency,header}'), 'X-Request-Id', 'the chosen request ID header is kept');
SELECT is(pg_temp.policy('{validation,idempotency,body_path}'), 'order.ref', 'the chosen request ID field is kept');
SELECT is(pg_temp.policy('{workflow}')::jsonb - 'notes', (SELECT workflow FROM before), 'the workflow is kept');
SELECT is(pg_temp.save('a1', '{"name":"Store renamed"}')->>'error', NULL, 'saving the same again works');
SELECT is(pg_temp.policy('{ack,mode}'), 'validated_sync', 'and still keeps the reply');

-- A workflow that no longer exists is replaced, so the source keeps working.
UPDATE public.settings s SET cached_value = jsonb_set(s.cached_value, '{workflow}',
  '{"mode":"start","intent":"shipment.create","template_name":"no_such_workflow","templates_by_intent":{"shipment.create":{"template_name":"no_such_workflow"}}}')
 WHERE s.category = 'webhook_ingest_policy' AND s.scope_type = 'source'
   AND s.scope_id = (SELECT id FROM public.webhook_sources WHERE source_identifier = 'source-keeps');
SELECT pg_temp.save('a1');
SELECT is((pg_temp.policy('{workflow}')::jsonb)->'templates_by_intent', (SELECT workflow->'templates_by_intent' FROM before), 'a missing workflow goes back to the default');
SELECT is(pg_temp.policy('{validation,idempotency,header}'), 'X-Request-Id', 'without touching the rest');

-- A workflow of the organization's own that creates shipments.
INSERT INTO public.workflow_templates (id, name, scope_type, scope_id, status, version) VALUES
  ('5a170630-0a00-4000-8000-000000000051', 'source_keeps_own_create', 'tenant', '5a170630-0a00-4000-8000-000000000001', 'active', 1),
  ('5a170630-0a00-4000-8000-000000000052', 'source_keeps_far_create', 'tenant', '5a170630-0a00-4000-8000-000000000002', 'active', 1),
  ('5a170630-0a00-4000-8000-000000000053', 'source_keeps_no_create', 'tenant', '5a170630-0a00-4000-8000-000000000001', 'active', 1);
INSERT INTO public.workflow_template_steps (workflow_template_id, sequence_order, operation_name, handler_key, transition_condition)
SELECT ('5a170630-0a00-4000-8000-0000000000' || n)::uuid, 1, h, h, 'always' FROM (VALUES ('51', 'shipment_create'), ('52', 'shipment_create'), ('53', 'workflow_control')) v(n, h);
-- Chooses a workflow the way the Request handling form stores it.
CREATE FUNCTION pg_temp.choose(p_template text) RETURNS void LANGUAGE sql AS $f$
  SELECT public.upsert_settings_value_v1('webhook_ingest_policy', 'source', s.scope_id, jsonb_set(jsonb_set(s.cached_value,
    '{workflow,templates_by_intent,shipment.create}', jsonb_build_object('template_id', p_template)), '{workflow,template_id}', to_jsonb(p_template)), 'pgtap', 1, 'choice')
    FROM public.settings s WHERE s.category = 'webhook_ingest_policy' AND s.scope_type = 'source'
     AND s.scope_id = (SELECT id FROM public.webhook_sources WHERE source_identifier = 'source-keeps');
$f$;
SELECT pg_temp.choose('5a170630-0a00-4000-8000-000000000051');
SELECT is(pg_temp.save('a1', '{"name":"Own workflow"}')->>'error', NULL, 'a source with its own workflow is saved');
SELECT is(pg_temp.policy(p), '5a170630-0a00-4000-8000-000000000051', 'and keeps it at ' || p)
FROM unnest(ARRAY['{workflow,template_id}', '{workflow,templates_by_intent,shipment.create,template_id}']) p;
SELECT pg_temp.choose('5a170630-0a00-4000-8000-000000000052');
SELECT pg_temp.save('a1');
SELECT is((pg_temp.policy('{workflow}')::jsonb)->'templates_by_intent', (SELECT workflow->'templates_by_intent' FROM before), 'a workflow of another organization is not kept');
SELECT pg_temp.choose('5a170630-0a00-4000-8000-000000000053');
SELECT is((pg_temp.policy('{workflow}')::jsonb)->'templates_by_intent', (SELECT workflow->'templates_by_intent' FROM before), 'one that makes no shipment is replaced when it is chosen, not by saving the source');

-- Who may save did not change.
SELECT ok(pg_temp.save(who, '{"name":"Taken"}') ? 'error', who || ' cannot save the source') FROM unnest(ARRAY['a3', 'c1', 'c2', 'b1', 'anon']) who;
SELECT is((SELECT name FROM public.webhook_sources WHERE source_identifier = 'source-keeps'), 'Store', 'a refused save changes nothing');
SELECT is(has_function_privilege(r, 'public.webhook_source_keep_policy_v1(uuid,jsonb,text)', 'EXECUTE'), FALSE, r || ' cannot call the helper')
FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r;

SELECT * FROM finish();
ROLLBACK;
