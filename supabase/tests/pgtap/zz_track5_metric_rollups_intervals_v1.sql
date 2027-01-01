BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pgtap, pg_temp;
SELECT plan(28);

-- Synthetic cumulative counters start above the critical threshold.
SELECT is(public.ops_metric_interval_v1('test_wal',now(),now(),200000000), NULL::numeric, 'first WAL sample is only a baseline');
SELECT is(public.ops_metric_interval_v1('test_wal',now()+'1 min'::interval,now(),200000000), 0::numeric, 'idle WAL is zero');
SELECT is(public.ops_metric_interval_v1('test_wal',now()+'2 min'::interval,now(),200000009), 9::numeric, 'WAL is the interval change');
SELECT is(public.ops_metric_interval_v1('test_wal',now()+'3 min'::interval,now()+'1 min'::interval,300000000),
  NULL::numeric, 'reset invalidates even a higher counter');
SELECT is(public.ops_metric_interval_v1('test_wal',now()+'4 min'::interval,now()+'1 min'::interval,3),
  NULL::numeric, 'a counter decrease also rebaselines');
SELECT is(public.ops_metric_interval_v1('test_query',now(),now(),50000,20,0), NULL::numeric, 'no historical latency');
SELECT is(public.ops_metric_interval_v1('test_query',now()+'1 min'::interval,now(),50000,20,0),
  NULL::numeric, 'idle interval contributes no latency sample');
-- Nine 1 ms calls and one 91 ms call, on top of unrelated historical load.
SELECT is(public.ops_metric_interval_v1('test_query',now()+'2 min'::interval,now(),50100,30,0),
  10::numeric, 'execution time delta is weighted by new calls');
SELECT is(public.ops_metric_interval_v1('test_query',now()+'3 min'::interval,now(),50200,31,1),
  NULL::numeric, 'statement eviction invalidates the aggregate');
SELECT is(public.ops_metric_interval_v1('test_query',now()+'4 min'::interval,now()+'2 min'::interval,50500,32,1),
  NULL::numeric, 'statement reset invalidates the aggregate');
SELECT is(public.ops_metric_interval_v1('test_query',now()+'5 min'::interval,now()+'2 min'::interval,50530,35,1),
  10::numeric, 'sampling resumes from the new baseline');

CREATE TEMP TABLE fixture AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS other_org,
  gen_random_uuid() AS client, gen_random_uuid() AS shipment, gen_random_uuid() AS provider,
  gen_random_uuid() AS mapping, gen_random_uuid() AS source, gen_random_uuid() AS plan_id,
  gen_random_uuid() AS version_id, gen_random_uuid() AS sent, gen_random_uuid() AS failed,
  gen_random_uuid() AS rejected, gen_random_uuid() AS conflict, gen_random_uuid() AS hook_ok, gen_random_uuid() AS hook_fail;
SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations(id, name, slug)
SELECT org, 'Metric A', 'a-' || org FROM fixture UNION ALL SELECT other_org, 'Metric B', 'b-' || other_org FROM fixture;
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO public.clients(id, organization_id, name, slug, status) SELECT client, org, 'Metric client', 'c-' || client, 'active' FROM fixture;
INSERT INTO public.shipments(id, organization_id, client_id, tracking_number, service_type, status)
SELECT shipment, org, client, 'METRIC-5D', 'delivery', 'pending' FROM fixture;
INSERT INTO public.providers(id, organization_id, name, provider_type)
SELECT provider, other_org, 'Other provider', 'comms' FROM fixture;

-- Shipment-only ownership, a misleading organization claim and a real shipment/target conflict.
INSERT INTO public.outbound_calls(id, call_type, target_type, target_id, method, url, shipment_id, context, status, created_at, scheduled_at)
SELECT j.id, 'comms_sms', 'provider', j.target, 'POST', 'https://example.test/send', shipment, j.ctx, j.state,
  now() - interval '90 seconds', now() - interval '40 seconds'
FROM fixture CROSS JOIN LATERAL (VALUES
  (sent, gen_random_uuid(), '{}'::jsonb, 'pending'),
  (failed, gen_random_uuid(), jsonb_build_object('organization_id',other_org), 'in_progress_edge'),
  (conflict, provider, '{}'::jsonb, 'pending_edge')) j(id,target,ctx,state);
INSERT INTO public.mapping_configs(id,mapping_type,mapping_key,mapping_config,mapping_version)
SELECT mapping,'webhook_inbound','metric-' || mapping,'{}',1 FROM fixture;
INSERT INTO public.webhook_sources(id,organization_id,source_identifier,name,provider_type,auth_token,mapping_config_id)
SELECT source,org,'metric-' || source,'Metric source','provider',gen_random_uuid()::text,mapping FROM fixture;
INSERT INTO public.webhook_inbox(id,webhook_source_id,organization_id,provider_type,raw_payload,correlation_id,processing_status,created_at)
SELECT h.id,source,org,'provider','{}',gen_random_uuid(),h.state,now() - h.age
FROM fixture CROSS JOIN LATERAL (VALUES (hook_ok,'pending',interval '1 minute'),(hook_fail,'in_progress',interval '2 days')) h(id,state,age);

INSERT INTO public.webhook_inbox(id,webhook_source_id,organization_id,provider_type,raw_payload,correlation_id,processing_status)
SELECT rejected,source,org,'provider','{}',gen_random_uuid(),'failed' FROM fixture;
INSERT INTO public.decision_log(id,organization_id,decision_category,resource_type,resource_id,decision_point,
  decision_outcome,decision_inputs,performed_by_system,correlation_id,"timestamp")
SELECT gen_random_uuid(),org,'http_response_emitted','webhook_inbox',rejected,'intake_ack','response_failed',
  '{"status":400}','pgtap',gen_random_uuid(),now()-interval '5 seconds' FROM fixture;

INSERT INTO public.saas_plans(id, plan_key, name_en, name_ar) SELECT plan_id,'metric_test','Metric','مقياس' FROM fixture;
INSERT INTO public.saas_plan_versions(id,plan_id,version,entitlements,published_at)
SELECT version_id,plan_id,1,'{"clients.active":100,"users.active":50,"drivers.active":null}',now() FROM fixture;
INSERT INTO public.saas_subscriptions(organization_id,plan_version_id,status,billing_interval,period_anchor,current_period_start,current_period_end)
SELECT org,version_id,'active','month',now(),now(),now() + interval '1 month' FROM fixture;
SELECT public.upsert_settings_value_v1('saas_entitlements_policy', 'tenant', org,
  '{"version":1,"enabled":true,"enforcement_mode":"log_only","limits":[{"metric_key":"clients.active","period":"month","max":1},
     {"metric_key":"shipments.created","period":"month","max":0}]}', 'metric_test', 1, 'Agreed caps') FROM fixture;

SELECT set_config('app.force_worker','',true);
UPDATE public.cron_config SET enabled=false, last_run_at=NULL, interval_seconds=600 WHERE worker_name='ops_metric_rollup_worker';
SELECT is(public.run_ops_metric_rollup_worker_v1()->>'status','skipped','disabled worker returns before ingestion');
SELECT ok((SELECT last_run_at IS NULL FROM public.cron_config WHERE worker_name='ops_metric_rollup_worker'),
  'disabled run did not advance the clock');
SELECT is_empty($$SELECT FROM public.ops_metric_observations o, fixture f WHERE o.organization_id IN (f.org,f.other_org)$$,
  'disabled worker wrote no tenant observations');
UPDATE public.cron_config SET enabled=true WHERE worker_name='ops_metric_rollup_worker';
UPDATE public.worker_registry SET is_active=false WHERE worker_name='ops_metric_rollup_worker';
SELECT is(public.run_ops_metric_rollup_worker_v1()->>'status','skipped','inactive registry blocks ingestion');
UPDATE public.worker_registry SET is_active=true WHERE worker_name='ops_metric_rollup_worker';
SELECT is(public.run_ops_metric_rollup_worker_v1()->>'status','ok','first enabled run executes');
SELECT results_eq(
  $$SELECT organization_id,outcome,observed_at FROM public.ops_metric_observations,fixture WHERE dedupe_key='webhook_inbox:' || rejected$$,
  $$SELECT org,'error'::text,now()-interval '5 seconds' FROM fixture$$,'failed intake uses the recorded acknowledgement time');
SELECT ok(NOT has_function_privilege('authenticated','public.ops_metric_interval_v1(text,timestamptz,timestamptz,numeric,numeric,bigint)','EXECUTE')
  AND NOT has_table_privilege('authenticated','public.ops_metric_counter_state','SELECT'),'readers cannot see or change worker counters');
SELECT is_empty($$SELECT FROM public.ops_metric_observations o, fixture f WHERE o.dedupe_key IN
  ('webhook_inbox:' || hook_ok,'webhook_inbox:' || hook_fail,'outbound_dwell:' || sent,'outbound_dwell:' || failed)$$,
  'pending and in-progress work consumes no terminal dedupe keys');
SELECT results_eq(
  $$SELECT split_part(dedupe_key,':',2)::uuid,organization_id,value FROM public.ops_metric_observations, fixture
    WHERE metric_key='queue_lag' AND split_part(dedupe_key,':',2) IN (sent::text,failed::text,conflict::text) ORDER BY 1$$,
  $$SELECT id,owner,40000::numeric FROM fixture CROSS JOIN LATERAL (VALUES (sent,org),(failed,org),(conflict,NULL::uuid)) j(id,owner) ORDER BY 1$$,
  'current lag uses the shipment, ignores claims and keeps ownership conflicts platform-only');
SELECT results_eq(
  $$SELECT dimensions->>'resource_key',value,outcome FROM public.ops_metric_observations,fixture
    WHERE organization_id=org AND metric_key='tenant_resource_usage' ORDER BY 1$$,
  $$VALUES ('clients.active',1::numeric,'ok'),('shipments.created',1::numeric,'error'),('users.active',0::numeric,'ok')$$,
  'agreed caps override the plan, zero caps flag usage, unlimited resources are absent and idle usage is healthy');
SELECT results_eq(
  $$SELECT r.dimensions->>'resource_key',a.severity FROM public.ops_metric_rollups r JOIN public.ops_metric_alerts a ON a.rollup_id=r.id, fixture
    WHERE r.organization_id=org AND r.metric_key='tenant_resource_usage' ORDER BY 1$$,
  $$VALUES ('clients.active','critical'),('shipments.created','critical')$$,'exhausted and exceeded caps alert independently');

UPDATE public.webhook_inbox SET processing_status=CASE WHEN id=hook_ok THEN 'succeeded' ELSE 'failed' END,
  processed_at=now()-interval '10 seconds' FROM fixture WHERE id IN (hook_ok,hook_fail);
UPDATE public.outbound_calls SET status=CASE WHEN id=sent THEN 'completed' ELSE 'permanently_failed' END,
  completed_at=now()-interval '15 seconds' FROM fixture WHERE id IN (sent,failed,conflict);
UPDATE public.cron_config SET last_run_at=now()-interval '2 minutes' WHERE worker_name='ops_metric_rollup_worker';
SELECT is(public.run_ops_metric_rollup_worker_v1()->>'status','skipped','operator interval exceeds the default minute');
SELECT is_empty($$SELECT FROM public.ops_metric_observations,fixture WHERE organization_id=org AND metric_key='queue_dwell'$$,
  'throttled run did not ingest the completions');
UPDATE public.cron_config SET last_run_at=now()-interval '11 minutes' WHERE worker_name='ops_metric_rollup_worker';
SELECT is(public.run_ops_metric_rollup_worker_v1()->>'status','ok','elapsed interval permits the next tick');
SELECT set_config('app.force_worker','ops_metric_rollup_worker',true);
SELECT is(public.run_ops_metric_rollup_worker_v1()->>'status','ok','forced replay executes');
SELECT results_eq(
  $$SELECT dedupe_key,organization_id,outcome,observed_at FROM public.ops_metric_observations,fixture
    WHERE dedupe_key IN ('webhook_inbox:' || hook_ok,'webhook_inbox:' || hook_fail) ORDER BY 1$$,
  $$SELECT 'webhook_inbox:' || id,org,result,now()-interval '10 seconds' FROM fixture
    CROSS JOIN LATERAL (VALUES (hook_ok,'ok'),(hook_fail,'error')) h(id,result) ORDER BY 1$$,
  'each webhook outcome lands once at processing time, including late completions');
SELECT results_eq(
  $$SELECT dedupe_key,organization_id,outcome,value,observed_at FROM public.ops_metric_observations,fixture
    WHERE dedupe_key IN ('outbound_dwell:' || sent,'outbound_dwell:' || failed,'outbound_dwell:' || conflict) ORDER BY 1$$,
  $$SELECT 'outbound_dwell:' || id,owner,result,75000::numeric,now()-interval '15 seconds' FROM fixture
    CROSS JOIN LATERAL (VALUES (sent,org,'ok'),(failed,org,'error'),(conflict,NULL::uuid,'error')) j(id,owner,result) ORDER BY 1$$,
  'final dwell uses completion time, actual outcome and the same trusted owner exactly once');

SELECT * FROM finish();
ROLLBACK;
