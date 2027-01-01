-- Exercise both public dispatch contracts and production outcome writers, with no network calls.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();
CREATE TEMP TABLE ids (name text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO ids(name) VALUES ('a'), ('b'), ('provider'), ('auth'), ('map'), ('operation'), ('worker'), ('direct'),
  ('silence'), ('window'), ('ws'), ('wm'), ('ds'), ('dm'), ('direct_ok'), ('retry'), ('terminal'), ('backlog'),
  ('by_channel'), ('unrelated');
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM ids WHERE name = $1 $$;
SELECT set_config('request.jwt.claims','{"role":"service_role"}',true), set_config('request.jwt.claim.role','service_role',true);
SELECT set_config('app.organization_onboarding_source','provision_demo_accounts_v1',true);
INSERT INTO organizations(id,name,slug) SELECT id,'Alert test '||name,'alerts-'||id FROM ids WHERE name IN ('a','b');
SELECT set_config('app.organization_onboarding_source','',true);
INSERT INTO providers(id,organization_id,name,provider_type,enabled,metadata)
VALUES (pg_temp.i('provider'),pg_temp.i('a'),'Dispatch test','comms',true,'{"base_url":"https://example.test"}');
INSERT INTO mapping_configs(id,organization_id,mapping_type,mapping_key,mapping_config)
VALUES (pg_temp.i('map'),pg_temp.i('a'),'provider_response','alert-'||pg_temp.i('map'),
  '{"success_path":"$.messages[0].id","field_mappings":{"message_id":"$.messages[0].id","status":"$.messages[0].status"}}');
INSERT INTO operation_templates(id,provider_id,mapping_config_id,operation_name,handler_key,handler_version,
  call_type,method,url_template,body_template,request_mappings)
VALUES (pg_temp.i('operation'),pg_temp.i('provider'),pg_temp.i('map'),'alert','outbound_http','v1',
  'comms_whatsapp','POST','https://example.test/alert','{"to":"","text":""}',
  '{"body":{"to":"$.payload.to","text":"$.payload.message"}}');
INSERT INTO provider_auth_configs(id,provider_id,auth_type,credentials_vault_id)
VALUES (pg_temp.i('auth'),pg_temp.i('provider'),'api_key',
  vault.create_secret(jsonb_build_object('api_key',gen_random_uuid())::text,'test/alert/'||pg_temp.i('auth'),'Fixture',NULL));
SELECT upsert_settings_value_v1('provider_defaults','resource',pg_temp.i('provider'),
  '{"messaging_product":"whatsapp","whatsapp":{"messages_path":"messages","api_key_header":"x-api-key",
    "headers_template":{},"text_body_template":{"to":"{{recipient}}","text":{"body":"{{message_text}}"}}}}',
  (SELECT max(version) FROM schema_registry WHERE category='provider_defaults' AND is_active),'Test provider');
SELECT upsert_settings_value_v1('whatsapp_compliance_policy','tenant',pg_temp.i('a'),
  '{"version":1,"enforce_text_session":false,"session_window_seconds":86400,"allow_webhook_session_evidence":true,
    "allow_freeform_outside_session_sources":["dispatch_alert_trigger"]}',1,'Test compliance');
SELECT upsert_settings_value_v1('ops_oncall_alerting','tenant',pg_temp.i('a'),
  jsonb_build_object('enabled',true,'min_severity','warning','whatsapp',jsonb_build_object(
    'enabled',true,'to_phone','+12025550123','provider_id',pg_temp.i('provider'),'operation_name','alert','max_retries',2)),
  (SELECT max(version) FROM schema_registry WHERE category='ops_oncall_alerting' AND is_active),'Test on-call');
INSERT INTO alert_rules(id,organization_id,rule_name,trigger_source,trigger_conditions,alert_channels,message_variables)
VALUES (pg_temp.i('worker'),pg_temp.i('a'),'Scheduled '||pg_temp.i('worker'),'synthetic','{}','["whatsapp","whatsapp"]','{}'),
  (pg_temp.i('direct'),pg_temp.i('a'),'Direct '||pg_temp.i('direct'),'synthetic','{}','["comms_whatsapp"]',
    jsonb_build_object('dispatch',jsonb_build_object('auth_config_id',pg_temp.i('auth'),
      'recipients',jsonb_build_array('+12025550124','+12025550125'))));
UPDATE alert_triggers SET notified_at=now() WHERE notified_at IS NULL;
INSERT INTO alert_triggers(id,organization_id,alert_rule_id,resource_type,resource_id,severity,message,context)
SELECT pg_temp.i(k),pg_temp.i('a'),pg_temp.i(r),'unit_test',gen_random_uuid(),'critical','Test alert',labels::jsonb
FROM (VALUES ('ws','worker','{"labels":{"service":"routing","severity":"info"}}'),
  ('ds','direct','{"service":"routing"}'), ('wm','worker','{"service":"ingestion"}'),
  ('dm','direct','{"labels":{"service":"ingestion"}}'), ('direct_ok','direct','{}'),
  ('by_channel','worker','{"channel":"spoof","service":"partial"}'), ('retry','worker','{}'), ('terminal','worker','{}'), ('backlog','worker','{}')) AS f(k,r,labels);
INSERT INTO alert_silences(id,organization_id,matcher,reason,ends_at)
VALUES (pg_temp.i('silence'),pg_temp.i('a'),'{"service":"routing","severity":"critical"}','Test',now()+interval '1 hour'),
  (gen_random_uuid(),pg_temp.i('a'),'{"service":"partial","channel":"whatsapp"}','Single channel',now()+interval '1 hour'),
  (gen_random_uuid(),pg_temp.i('b'),'{}','Other tenant',now()+interval '1 hour');
INSERT INTO alert_maintenance_windows(id,organization_id,matcher,reason,starts_at,ends_at)
VALUES (pg_temp.i('window'),pg_temp.i('a'),'{"service":"ingestion"}','Upgrade',now(),now()+interval '1 hour');

SELECT is(dispatch_alert_trigger(pg_temp.i('ds'))->>'reason','silence','direct dispatch honours silence');
SELECT is(dispatch_alert_trigger(pg_temp.i('dm'))->>'reason','maintenance','direct dispatch honours maintenance');
SELECT is(dispatch_alert_trigger(pg_temp.i('direct_ok'))->>'enqueued','2','two distinct destinations queued');
SELECT is(dispatch_alert_trigger(pg_temp.i('direct_ok'))->>'reason','already_notified','a second claim cannot duplicate');
SELECT is((SELECT count(*) FROM alert_delivery_events WHERE alert_trigger_id=pg_temp.i('direct_ok')
  AND channel='comms_whatsapp' AND status='queued'),2::bigint,'one event per direct outbound call');
UPDATE cron_config SET enabled=true,last_run_at=NULL WHERE worker_name='alert_dispatch_worker';
SELECT is(run_alert_dispatch_worker()->>'error_occurred','false','scheduled dispatcher processes the batch');
SELECT results_eq($$SELECT name,context#>>'{dispatch,reason}',context#>>'{dispatch,record_id}'
  FROM alert_triggers t JOIN ids USING(id) WHERE name IN ('ws','wm') AND t.notified_at IS NOT NULL
  AND context#>>'{dispatch,status}'='suppressed' ORDER BY name$$,
  $$VALUES ('wm'::text,'maintenance'::text,pg_temp.i('window')::text),('ws','silence',pg_temp.i('silence')::text)$$,
  'scheduled suppressions consume the trigger and keep the winning row');
SELECT is((SELECT context#>>'{dispatch,skipped,whatsapp,reason}' FROM alert_triggers WHERE id=pg_temp.i('by_channel')),
  'silence','the actual channel takes precedence over untrusted context');
SELECT is((SELECT count(*) FROM outbound_calls WHERE context->>'alert_trigger_id' IN
  (SELECT id::text FROM ids WHERE name IN ('ws','wm','ds','dm','by_channel'))),0::bigint,'neither dispatcher enqueues suppressed calls');
SELECT is((SELECT count(*) FROM alert_delivery_events WHERE organization_id=pg_temp.i('a')),5::bigint,
  'no suppressed events or duplicate channel sends and no foreign suppression');
CREATE FUNCTION pg_temp.job(text) RETURNS uuid LANGUAGE sql AS $$
  SELECT id FROM outbound_calls WHERE context->>'alert_trigger_id'=pg_temp.i($1)::text
$$;
SELECT results_eq($$SELECT e.channel,e.status,e.attempt_count,e.queued_at=c.created_at,c.body->>'to'
  FROM alert_delivery_events e JOIN outbound_calls c ON c.id=e.outbound_call_id WHERE c.id=pg_temp.job('retry')$$,
  $$VALUES ('whatsapp'::text,'queued'::text,0,true,'+12025550123'::text)$$,'ordinary call preserves destination and queue time');
SELECT ok(NOT EXISTS (SELECT FROM decision_log WHERE resource_id=pg_temp.i('retry')
  AND decision_category='alert_dispatch' AND decision_inputs::text LIKE '%2025550123%'),'no destination in dispatch logs');

SELECT mark_outbound_call_failure_v2(pg_temp.job('retry'),503,'{}','{}','private +12025550123','test',NULL);
SELECT results_eq($$SELECT status,attempt_count,error_code FROM alert_delivery_events
  WHERE outbound_call_id=pg_temp.job('retry')$$,$$VALUES ('queued'::text,1,'http_503'::text)$$,
  'retryable failure stays queued with a sanitized code');
SELECT is((SELECT failed_count FROM v_alert_delivery_slo WHERE organization_id=pg_temp.i('a')
  AND channel='whatsapp'),0,'retries do not count as terminal failures');
SELECT mark_outbound_call_success(pg_temp.job('retry'),200,'{}',
  '{"messages":[{"id":"synthetic-dispatch","status":"accepted","timestamp":"1700000000"}]}',12);
SELECT register_alert_delivery_v1(pg_temp.i('a'),pg_temp.i('retry'),'whatsapp',pg_temp.job('retry'));
SELECT results_eq($$SELECT status,attempt_count,error_code,delivered_at FROM alert_delivery_events
  WHERE outbound_call_id=pg_temp.job('retry')$$,$$VALUES ('delivered'::text,2,NULL::text,now())$$,
  'success includes the final attempt and registration replay cannot reset it');
SELECT mark_outbound_call_failure_v2(pg_temp.job('terminal'),400,'{}','{}','private +12025550123','test',NULL);
SELECT results_eq($$SELECT channel,attempt_count,error_code FROM v_alert_delivery_dead_letter
  WHERE organization_id=pg_temp.i('a') AND alert_trigger_id=pg_temp.i('terminal')$$,
  $$VALUES ('whatsapp'::text,1,'http_400'::text)$$,'policy rejection is terminal even with retry budget left');
SELECT results_eq($$SELECT delivery_count,delivered_count,failed_count,dead_letter_count,failure_rate_pct,p95_latency_ms
  FROM v_alert_delivery_slo WHERE organization_id=pg_temp.i('a') AND channel='whatsapp'$$,
  $$VALUES (3,1,1,1,50::numeric,0::numeric)$$,'one queued call cannot mask a failed delivery or contribute latency');
-- Reproduce a leased worker expiring and then completing. Measure elapsed queue time, not HTTP time.
UPDATE outbound_calls SET status='pending_edge',retry_count=1 WHERE id=pg_temp.job('backlog');
SELECT is((SELECT attempt_count FROM alert_delivery_events WHERE outbound_call_id=pg_temp.job('backlog')),
  1,'lease retry retained on the original delivery');
UPDATE outbound_calls SET status='completed',completed_at=now()+interval '2 seconds',latency_ms=8 WHERE id=pg_temp.job('backlog');
UPDATE outbound_calls SET status='completed',completed_at=now()+interval '1 hour' WHERE id=pg_temp.job('backlog');
SELECT is((SELECT p95_latency_ms FROM v_alert_delivery_slo WHERE organization_id=pg_temp.i('a')
  AND channel='whatsapp'),1900::numeric,'p95 includes all queue delay and repeated completion does not move it');
UPDATE outbound_calls SET status='failed',retry_count=max_retries,error_message='private +12025550125'
WHERE correlation_id=pg_temp.i('direct_ok');
SELECT is((SELECT count(*) FROM v_alert_delivery_dead_letter WHERE organization_id=pg_temp.i('a')
  AND channel='comms_whatsapp' AND attempt_count=2),2::bigint,'exhausted direct calls are individually dead-lettered');
SELECT ok(NOT EXISTS (SELECT FROM alert_delivery_events e WHERE organization_id=pg_temp.i('a')
  AND to_jsonb(e)::text ~ '(202555012[345]|private)'),'delivery records never include recipients or raw errors');

-- Arbitrary job contexts cannot opt in. Workflow tenant and trigger tenant must both match.
SELECT set_config('app.workflow_run_id','',true),set_config('app.workflow_run_step_id','',true);
INSERT INTO outbound_calls(id,call_type,target_type,target_id,method,url,context)
VALUES (pg_temp.i('unrelated'),'comms_whatsapp','provider',pg_temp.i('provider'),'POST','https://example.test/send',
  jsonb_build_object('source','other','organization_id',pg_temp.i('b'),'channel','whatsapp','alert_trigger_id',pg_temp.i('retry')));
UPDATE outbound_calls SET context=context||jsonb_build_object('organization_id',pg_temp.i('a')),
  status='permanently_failed',retry_count=1 WHERE id=pg_temp.i('unrelated');
SELECT is((SELECT count(*) FROM alert_delivery_events WHERE outbound_call_id=pg_temp.i('unrelated')),0::bigint,
  'unrelated jobs with copied context cannot create delivery evidence');
SELECT throws_ok($$SELECT register_alert_delivery_v1(pg_temp.i('a'),pg_temp.i('retry'),'whatsapp',pg_temp.i('unrelated'))$$,
  '23503',NULL,'foreign workflow cannot be attributed by rewriting job context');
SELECT throws_ok($$SELECT register_alert_delivery_v1(pg_temp.i('b'),pg_temp.i('retry'),'whatsapp',pg_temp.job('retry'))$$,
  '23503',NULL,'registration replay cannot change the tenant');
SELECT ok(NOT has_function_privilege('authenticated','public.register_alert_delivery_v1(uuid,uuid,text,uuid)','EXECUTE')
  AND NOT has_function_privilege('anon','public.suppress_alert_dispatch_v1(public.alert_triggers,text)','EXECUTE')
  AND NOT has_function_privilege('authenticated','public.run_alert_dispatch_worker()','EXECUTE')
  AND NOT has_function_privilege('authenticated','public.dispatch_alert_trigger(uuid)','EXECUTE'),
  'dispatch and registration stay private');
SELECT * FROM finish();
ROLLBACK;
