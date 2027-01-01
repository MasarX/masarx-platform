-- Synthetic rows only. Route the scheduler through its real policy and handler lookup.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SET LOCAL timezone TO 'UTC';
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(45);

SET LOCAL ROLE postgres;
SELECT is((SELECT count(*) FROM cron.job WHERE jobname = 'ops_maintenance_tick'
  AND command = 'SELECT public.run_ops_maintenance_worker();' AND username = current_user),
  1::bigint, 'the existing scheduler owns the maintenance tick');
SELECT ok(NOT EXISTS (SELECT FROM cron.job WHERE command ILIKE '%retention_maintenance%'
  OR command ILIKE '%ops_maintenance_retention%'), 'no separate retention job');
SELECT ok(NOT EXISTS (SELECT FROM public.retention_policy_rules WHERE maintenance_enabled),
  'no rule gains scheduling authority on upgrade');
SELECT ok(NOT EXISTS (
  SELECT FROM (VALUES ('anon'), ('authenticated'), ('service_role')) r(name)
  WHERE has_function_privilege(name, 'public.ops_maintenance_retention_v1(jsonb)', 'EXECUTE')
    OR has_table_privilege(name, 'public.retention_maintenance_checkpoint', 'INSERT,UPDATE,DELETE,TRUNCATE')
), 'application roles cannot dispatch directly or rewind the cursor');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.retention_maintenance_checkpoint'::regclass)
  AND NOT has_table_privilege('authenticated','public.retention_maintenance_checkpoint','SELECT')
  AND NOT has_table_privilege('anon','public.retention_maintenance_checkpoint','SELECT'),
  'checkpoint and metrics are private');

CREATE TEMP TABLE synthetic_policy AS
  SELECT s.cached_value AS policy, public.retention_maintenance_task_v1(s.cached_value) AS task
  FROM public.settings s JOIN public.settings_versions sv
    ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
  WHERE s.category = 'ops_maintenance_policy' AND s.scope_type = 'global' AND s.scope_id IS NULL
    AND sv.approved_at IS NOT NULL AND sv.effective_until IS NULL AND sv.value = s.cached_value
    AND sv.system_actor IS NOT NULL AND sv.schema_version = 1;
SELECT is((SELECT task->'enabled' FROM synthetic_policy), 'false'::jsonb,
  'approved and attributed global policy seeds a disabled task');
SELECT is((SELECT policy #> '{tasks,-1}' FROM synthetic_policy), (SELECT task FROM synthetic_policy),
  'the new task follows existing maintenance tasks');
SELECT is((SELECT schema #> '{properties,tasks,items,then}' FROM public.schema_registry
  WHERE category = 'ops_maintenance_policy' AND version = 1 AND is_active),
  public.retention_maintenance_schema_v1(), 'registry and SQL use the same task contract');
SELECT is(public.ops_maintenance_retention_v1((SELECT task FROM synthetic_policy)),
  '{"status":"disabled"}'::jsonb, 'direct owner invocation honors the disabled switch');

-- No other task can process unrelated fixtures. Use the versioned writer, including
-- for negative tests, and let the next statement observe its server-side timestamps.
CREATE FUNCTION pg_temp.publish_retention(p_tasks JSONB, p_enabled BOOLEAN DEFAULT TRUE)
RETURNS VOID LANGUAGE plpgsql AS $test$
BEGIN
  PERFORM public.upsert_settings_value_v1('ops_maintenance_policy', 'global', NULL,
    jsonb_build_object('enabled', p_enabled, 'tasks', p_tasks),
    'test:retention_dispatch', 1, 'Synthetic maintenance policy');
END;
$test$;
UPDATE synthetic_policy SET task = task || '{"enabled":true,"arguments":{"rule_budget":2,"row_budget":3}}';
SELECT throws_ok($$SELECT pg_temp.publish_retention(jsonb_build_array(task,task)) FROM synthetic_policy$$,
  '22023', 'Invalid or duplicate retention maintenance task', 'duplicate tasks cannot multiply the budget');
SELECT throws_ok($$SELECT pg_temp.publish_retention(jsonb_build_array(task || '{"now":"infinity"}')) FROM synthetic_policy$$,
  '22023', 'Invalid or duplicate retention maintenance task', 'caller clock rejected on the task');
SELECT throws_ok($$SELECT pg_temp.publish_retention(jsonb_build_array(
  jsonb_set(task,'{arguments,p_now}','"2099-01-01"'))) FROM synthetic_policy$$,
  '22023', 'Invalid or duplicate retention maintenance task', 'caller clock rejected in arguments');
SELECT throws_ok($$SELECT pg_temp.publish_retention(jsonb_build_array(
  jsonb_set(task,'{enabled}','"true"'))) FROM synthetic_policy$$,
  '22023', 'Invalid or duplicate retention maintenance task', 'a truthy string cannot activate deletion');
SELECT throws_ok($$SELECT pg_temp.publish_retention(jsonb_build_array(
  jsonb_set(task,'{arguments,rule_budget}','17'))) FROM synthetic_policy$$,
  '22023', 'Invalid retention maintenance rule_budget', 'rule fanout has a hard maximum');
SELECT throws_ok($$SELECT pg_temp.publish_retention(jsonb_build_array(
  jsonb_set(task,'{arguments,row_budget}','1001'))) FROM synthetic_policy$$,
  '22023', 'Invalid retention maintenance row_budget', 'aggregate row budget has a hard maximum');
SELECT throws_ok($$SELECT pg_temp.publish_retention(jsonb_build_array(
  jsonb_set(task,'{arguments,row_budget}','0'))) FROM synthetic_policy$$,
  '22023', 'Invalid retention maintenance row_budget', 'zero cannot fall through to a default');
SELECT throws_ok($$SELECT pg_temp.publish_retention(jsonb_build_array(
  jsonb_set(task,'{arguments,rule_budget}','1.5'))) FROM synthetic_policy$$,
  '22023', 'Invalid retention maintenance rule_budget', 'fractional limits are rejected');
SELECT throws_ok($$SELECT pg_temp.publish_retention(jsonb_build_array(
  jsonb_set(task,'{arguments,row_budget}','"3"'))) FROM synthetic_policy$$,
  '22023', 'Invalid retention maintenance row_budget', 'string limits are rejected');

SET LOCAL ROLE service_role;
SELECT throws_ok($$SELECT public.ops_maintenance_retention_v1('{}')$$,
  '42501', 'permission denied for function ops_maintenance_retention_v1', 'service caller cannot enter the handler');
SELECT throws_ok($$SELECT public.upsert_settings_value_v1('ops_maintenance_policy','global',NULL,
  '{"enabled":true,"tasks":[{"task_key":"retention_dispatch","handler_key":"ops_maintenance_retention_v1",
  "enabled":true,"arguments":{"rule_budget":1,"row_budget":1}}]}'::jsonb,
  'test:untrusted',1,'Synthetic service write')$$,
  '42501', 'Retention maintenance requires a trusted publisher', 'service cannot impersonate the publisher');
SET LOCAL ROLE postgres;

CREATE TABLE public.synthetic_retention_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL DEFAULT gen_random_uuid(),
  cohort TEXT NOT NULL,
  due_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX ON public.synthetic_retention_queue (cohort, due_at, id);
-- A pre-upgrade writer can still register an enabled manual rule without
-- supplying the new column. It must never join the scheduler's page.
INSERT INTO public.retention_policy_rules
  (rule_key, category, relation_name, timestamp_column, retention_days, enabled)
VALUES ('legacy_manual', 'synthetic', 'public.synthetic_retention_queue', 'due_at', 0, TRUE);
SELECT ok((SELECT enabled AND NOT maintenance_enabled FROM public.retention_policy_rules
  WHERE rule_key = 'legacy_manual'), 'legacy writes retain manual access without scheduling');
SELECT throws_ok($$UPDATE public.retention_policy_rules SET maintenance_enabled = TRUE
  WHERE rule_key = 'shipment_records'$$, '23514',
  'new row for relation "retention_policy_rules" violates check constraint "retention_maintenance_target_ck"',
  'a disabled catalog-only rule cannot preauthorize scheduled deletion');
INSERT INTO public.synthetic_retention_queue(cohort, due_at)
SELECT cohort, statement_timestamp() - make_interval(days => n)
FROM unnest(ARRAY['aa','bb','cc','dd','ee','ff']) cohort CROSS JOIN generate_series(1,4) n;
INSERT INTO public.synthetic_retention_queue(cohort, due_at) VALUES ('bb', statement_timestamp() + interval '1 day');
CREATE TEMP TABLE expected_queue AS SELECT * FROM public.synthetic_retention_queue;
INSERT INTO public.retention_policy_rules
  (rule_key, category, relation_name, timestamp_column, retention_days, state_column, state_values,
   enabled, maintenance_enabled)
SELECT 'synthetic_' || cohort, 'synthetic', 'public.synthetic_retention_queue', 'due_at', 0,
  'cohort', ARRAY[cohort], cohort <> 'ee', cohort <> 'ff'
FROM unnest(ARRAY['aa','bb','cc','dd','ee','ff']) cohort;
INSERT INTO public.retention_legal_holds(relation_name, record_id, organization_id, reason)
SELECT 'public.synthetic_retention_queue', id, organization_id, 'synthetic tenant hold'
FROM expected_queue WHERE cohort = 'bb' ORDER BY due_at LIMIT 1;
INSERT INTO public.retention_legal_holds(relation_name, record_id, organization_id, reason)
SELECT 'public.synthetic_retention_queue', id, gen_random_uuid(), 'synthetic different tenant'
FROM expected_queue WHERE cohort = 'aa' ORDER BY due_at LIMIT 1;

-- Fail one batch after selection. Neither its exception text nor its keys may be returned.
CREATE FUNCTION public.fail_synthetic_retention()
RETURNS TRIGGER LANGUAGE plpgsql AS $test$
BEGIN
  RAISE EXCEPTION 'synthetic private failure %', OLD.id;
END;
$test$;
CREATE TRIGGER fail_synthetic_retention BEFORE DELETE ON public.synthetic_retention_queue
  FOR EACH ROW WHEN (OLD.cohort = 'cc') EXECUTE FUNCTION public.fail_synthetic_retention();

INSERT INTO public.address_code_registry(country_code, code_type, code_value, coordinates, resolved_at, expires_at)
VALUES ('ZZ','dispatch','CACHE',ST_SetSRID(ST_MakePoint(46.7,24.7),4326)::geography,'2000-01-01Z','2000-01-02Z');
SELECT throws_ok($$UPDATE public.retention_policy_rules SET maintenance_enabled = TRUE
  WHERE rule_key = 'address_code_registry'$$, '23514',
  'new row for relation "retention_policy_rules" violates check constraint "retention_maintenance_target_ck"',
  'the cache worker retains exclusive expiry ownership');
SELECT throws_ok($$INSERT INTO public.retention_policy_rules
  (rule_key,category,relation_name,timestamp_column,retention_days,enabled,maintenance_enabled)
  VALUES ('synthetic_alias','synthetic','public.address_code_registry','expires_at',0,TRUE,TRUE)$$,
  '23514', 'new row for relation "retention_policy_rules" violates check constraint "retention_maintenance_target_ck"',
  'another rule cannot schedule the cache relation');

UPDATE public.cron_config SET enabled = TRUE, last_run_at = NULL WHERE worker_name = 'ops_maintenance_worker';
SET LOCAL app.force_worker = 'ops_maintenance_worker';
SELECT pg_temp.publish_retention(jsonb_build_array(task), FALSE) FROM synthetic_policy;
SELECT is(public.run_ops_maintenance_worker()->>'status', 'disabled', 'global kill switch stops the real worker');
SELECT pg_temp.publish_retention(jsonb_build_array(task || '{"enabled":false}')) FROM synthetic_policy;
SELECT is(public.run_ops_maintenance_worker()->>'tasks_executed', '0', 'disabled task cannot run under a forced tick');
SELECT pg_temp.publish_retention(jsonb_build_array(task)) FROM synthetic_policy;
UPDATE public.cron_config SET enabled = FALSE WHERE worker_name = 'ops_maintenance_worker';
SELECT is(public.run_ops_maintenance_worker()->>'status', 'throttled', 'disabled scheduler overrides forced ticks');
UPDATE public.cron_config SET enabled = TRUE WHERE worker_name = 'ops_maintenance_worker';
UPDATE public.operation_handlers SET is_active = FALSE WHERE handler_key = 'ops_maintenance_retention_v1';
SELECT is(public.run_ops_maintenance_worker()::jsonb #>> '{results,0,reason}', 'handler_not_registered',
  'the maintenance registry can suspend dispatch');
UPDATE public.operation_handlers SET is_active = TRUE WHERE handler_key = 'ops_maintenance_retention_v1';
SELECT is(public.ops_maintenance_retention_v1((SELECT task || '{"as_of":"infinity"}' FROM synthetic_policy)),
  '{"status":"rejected","reason":"invalid_policy"}'::jsonb, 'direct execution rejects a forged clock');
UPDATE public.settings SET cached_value = jsonb_set(cached_value, '{tasks,0,arguments,row_budget}', '99')
  WHERE category = 'ops_maintenance_policy' AND scope_type = 'global';
SELECT is(public.run_ops_maintenance_worker()::jsonb #> '{results,0,result}',
  '{"status":"rejected","reason":"invalid_policy"}'::jsonb, 'a stale cache cannot change the approved budget');
SELECT pg_temp.publish_retention(jsonb_build_array(task)) FROM synthetic_policy;
UPDATE public.settings_versions SET approved_at = statement_timestamp() + interval '1 day'
  WHERE category = 'ops_maintenance_policy' AND scope_type = 'global' AND effective_until IS NULL;
SELECT is(public.run_ops_maintenance_worker()::jsonb #> '{results,0,result}',
  '{"status":"rejected","reason":"invalid_policy"}'::jsonb, 'future approval cannot authorize the current turn');
SELECT ok((SELECT last_dispatch_at IS NULL FROM public.retention_maintenance_checkpoint)
  AND NOT EXISTS (SELECT FROM public.retention_erasure_replay WHERE root_relation_name = 'public.synthetic_retention_queue'),
  'disabled or invalid dispatch leaves the cursor and replay untouched');

SELECT pg_temp.publish_retention(jsonb_build_array(task)) FROM synthetic_policy;
SELECT is(public.run_ops_maintenance_worker()::jsonb #> '{results,0,result}',
  '{"status":"completed","attempted":2,"reserved":3,"deleted":3,"errors":0}'::jsonb,
  'the real tick shares three rows across two busy rules');
SELECT ok((SELECT last_rule_key = 'synthetic_bb' AND attempted = 2 AND reserved = 3 AND deleted = 3
   AND settings_version_id = (SELECT settings_version_id FROM public.settings
     WHERE category = 'ops_maintenance_policy' AND scope_type = 'global')
   FROM public.retention_maintenance_checkpoint),
  'cursor and metrics identify the winning version');
SELECT is(public.run_ops_maintenance_worker()::jsonb #> '{results,0,result}',
  '{"status":"throttled"}'::jsonb, 'forced duplicate cannot spend the same cadence budget twice');
SELECT is((SELECT count(*) FROM public.retention_erasure_replay e JOIN expected_queue q ON e.record_id = q.id
  WHERE e.organization_id = q.organization_id AND e.record_key = jsonb_build_object('id',q.id)
    AND e.root_relation_name = 'public.synthetic_retention_queue' AND e.relation_name = e.root_relation_name),
  3::bigint, 'one exact tenant replay event per erased record');
SELECT ok(EXISTS (SELECT FROM public.synthetic_retention_queue q JOIN public.retention_legal_holds h
    ON h.record_id = q.id AND h.organization_id = q.organization_id WHERE q.cohort = 'bb')
  AND NOT EXISTS (SELECT FROM public.synthetic_retention_queue q JOIN public.retention_legal_holds h
    ON h.record_id = q.id WHERE q.cohort = 'aa')
  AND EXISTS (SELECT FROM public.synthetic_retention_queue WHERE due_at > statement_timestamp()),
  'server cutoff preserves future rows and holds affect only their own tenant');

UPDATE public.retention_maintenance_checkpoint SET last_dispatch_at = NULL;
SELECT is(public.run_ops_maintenance_worker()::jsonb #> '{results,0,result}',
  '{"status":"partial","attempted":2,"reserved":3,"deleted":2,"errors":1}'::jsonb,
  'a failure spends its share, emits counts only and leaves room for the next rule');
SELECT is((SELECT last_rule_key FROM public.retention_maintenance_checkpoint), 'synthetic_dd',
  'second turn reaches later rules despite hot earlier cohorts');
UPDATE public.retention_maintenance_checkpoint SET last_dispatch_at = NULL;
SELECT pg_temp.publish_retention(jsonb_build_array(jsonb_set(task,'{arguments,row_budget}','1'))) FROM synthetic_policy;
SELECT is(public.run_ops_maintenance_worker()::jsonb #> '{results,0,result}',
  '{"status":"completed","attempted":1,"reserved":1,"deleted":1,"errors":0}'::jsonb,
  'a row budget smaller than the rule budget still progresses');
SELECT ok((SELECT last_rule_key = 'synthetic_aa' FROM public.retention_maintenance_checkpoint)
  AND (SELECT count(*) = 12 FROM public.synthetic_retention_queue WHERE cohort IN ('cc','ee','ff'))
  AND EXISTS (SELECT FROM public.address_code_registry WHERE country_code = 'ZZ'
    AND code_type = 'dispatch' AND code_value = 'CACHE'),
  'cursor wraps once, skipping failed deletes, inactive rules, manual-only rules and the cache');

-- Start just before bb, with enough capacity to reach both the hold and future row.
UPDATE public.retention_maintenance_checkpoint SET last_dispatch_at = NULL;
SELECT pg_temp.publish_retention(jsonb_build_array(task || '{"arguments":{"rule_budget":1,"row_budget":10}}'))
FROM synthetic_policy;
SELECT is(public.run_ops_maintenance_worker()::jsonb #> '{results,0,result}',
  '{"status":"completed","attempted":1,"reserved":10,"deleted":1,"errors":0}'::jsonb,
  'an oversized share still respects the hold and the server cutoff');
SELECT ok((SELECT count(*) = 2 AND bool_and(q.due_at > statement_timestamp() OR h.id IS NOT NULL)
  FROM public.synthetic_retention_queue q LEFT JOIN public.retention_legal_holds h
    ON h.record_id = q.id AND h.organization_id = q.organization_id WHERE q.cohort = 'bb'),
  'only the future and same-tenant held rows remain in the drained cohort');
UPDATE public.retention_maintenance_checkpoint SET last_dispatch_at = NULL, last_rule_key = 'synthetic_aa';
SELECT is(public.run_ops_maintenance_worker()::jsonb #> '{results,0,result}',
  '{"status":"completed","attempted":1,"reserved":10,"deleted":0,"errors":0}'::jsonb,
  'an empty turn consumes one bounded share without replaying old deletions');
SELECT is((SELECT count(*) FROM public.retention_erasure_replay
  WHERE root_relation_name = 'public.synthetic_retention_queue'), 7::bigint,
  'failed, repeated and empty turns append no extra replay events');

SELECT * FROM finish();
ROLLBACK;
