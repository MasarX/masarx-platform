-- Rollback-only functional checks with the actual on-call resolver, templates,
-- outbound guard and workflow binding. No network calls or wall-clock waits.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();
SELECT set_config('request.jwt.claims','{"role":"service_role"}',true),
       set_config('request.jwt.claim.role','service_role',true),
       set_config('request.jwt.claim.sub','',true);

SELECT ok(NOT has_function_privilege('authenticated','public.run_alert_escalation_worker()','EXECUTE')
  AND NOT has_function_privilege('anon','public.run_alert_escalation_worker()','EXECUTE')
  AND has_function_privilege('service_role','public.run_alert_escalation_worker()','EXECUTE')
  AND NOT has_function_privilege('service_role','public.schedule_alert_escalations_v1(uuid[])','EXECUTE')
  AND NOT has_table_privilege('service_role','public.alert_escalation_jobs','INSERT,UPDATE,DELETE')
  AND NOT has_table_privilege('authenticated','public.alert_escalation_jobs','SELECT,INSERT,UPDATE,DELETE')
  AND (SELECT relrowsecurity FROM pg_class WHERE oid='public.alert_escalation_jobs'::regclass),
  'only the worker can change escalation state');
SELECT is((SELECT count(*) FROM cron.job j JOIN worker_registry w ON w.schedule=j.schedule
  WHERE w.worker_name='alert_escalation_worker' AND j.jobname='alert_escalation_tick'
    AND j.active AND w.is_active AND j.command='SELECT public.run_alert_escalation_worker();'),
  1::bigint,'one scheduled worker tick');

CREATE TEMP TABLE ids (k text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO ids(k) SELECT k||o FROM unnest(ARRAY['org','provider','map','template','policy','rule','first','later','alert']) k
  CROSS JOIN unnest(ARRAY['a','b']) o;
INSERT INTO ids(k) VALUES ('ack'),('resolved'),('notes'),('hidden'),('silence'),('maintenance'),('wrong_rule'),
  ('retry'),('disabled'),('changed'),('blocked'),('wrong_channel'),('bad_recipient'),('wrong_severity'),('closed');
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM ids WHERE k=$1 $$;

SELECT set_config('app.organization_onboarding_source','provision_demo_accounts_v1',true);
INSERT INTO organizations(id,name,slug)
SELECT pg_temp.i('org'||o),'Escalation '||o,'escalation-'||pg_temp.i('org'||o) FROM unnest(ARRAY['a','b']) o;
SELECT set_config('app.organization_onboarding_source','',true);
INSERT INTO providers(id,organization_id,name,provider_type,enabled,metadata)
SELECT pg_temp.i('provider'||o),pg_temp.i('org'||o),'Escalation provider','comms',true,'{"base_url":"https://example.test"}'
  FROM unnest(ARRAY['a','b']) o;
INSERT INTO mapping_configs(id,organization_id,mapping_type,mapping_key,mapping_config)
SELECT pg_temp.i('map'||o),pg_temp.i('org'||o),'webhook_inbound','esc-'||pg_temp.i('map'||o),'{}'
  FROM unnest(ARRAY['a','b']) o;
INSERT INTO operation_templates(id,provider_id,mapping_config_id,operation_name,handler_key,handler_version,
  call_type,method,url_template,body_template,request_mappings)
SELECT pg_temp.i('template'||o),pg_temp.i('provider'||o),pg_temp.i('map'||o),'escalate','outbound_http','v1',
  'comms_whatsapp','POST','https://example.test/escalate','{"to":"","text":""}',
  '{"body":{"to":"$.payload.to","text":"$.payload.message"}}' FROM unnest(ARRAY['a','b']) o;
CREATE FUNCTION pg_temp.route(o text, provider_org text, enabled boolean DEFAULT true) RETURNS void LANGUAGE sql AS $$
  SELECT public.upsert_settings_value_v1('ops_oncall_alerting','tenant',pg_temp.i('org'||o),
    jsonb_build_object('enabled',true,'min_severity','warning','whatsapp',jsonb_build_object(
      'enabled',enabled,'to_phone','+99900001','recipients',jsonb_build_object('secondary','+99900002'),
      'provider_id',pg_temp.i('provider'||provider_org),'operation_name','escalate','max_retries',2)),
    (SELECT max(version) FROM public.schema_registry WHERE category='ops_oncall_alerting' AND is_active),
    'Synthetic escalation fixture');
$$;
SELECT pg_temp.route('a','a'), pg_temp.route('b','b');
INSERT INTO alert_rules(id,organization_id,rule_name,enabled,trigger_source,trigger_conditions,alert_channels)
SELECT pg_temp.i('rule'||o),pg_temp.i('org'||o),'Test '||pg_temp.i('rule'||o),true,'synthetic','{}','["whatsapp"]'
  FROM unnest(ARRAY['a','b']) o;
INSERT INTO alert_escalation_policies(id,organization_id,name,severity,repeat_after_seconds)
SELECT pg_temp.i('policy'||o),pg_temp.i('org'||o),'After hours','critical',120 FROM unnest(ARRAY['a','b']) o;
INSERT INTO alert_escalation_steps(id,organization_id,policy_id,step_order,after_seconds,channel,recipient_config)
SELECT pg_temp.i(k||o),pg_temp.i('org'||o),pg_temp.i('policy'||o),n,delay,'whatsapp',cfg
  FROM unnest(ARRAY['a','b']) o CROSS JOIN (VALUES
    ('first',1,60,'{}'::jsonb),('later',2,180,'{"recipient_key":"secondary"}'::jsonb)) s(k,n,delay,cfg);
INSERT INTO alert_escalation_steps(organization_id,policy_id,step_order,after_seconds,channel)
VALUES (pg_temp.i('orga'),pg_temp.i('policya'),3,0,'email');
CREATE FUNCTION pg_temp.fire(k text, o text DEFAULT 'a') RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.alert_triggers(id,organization_id,alert_rule_id,resource_type,resource_id,severity,message,
    context,"timestamp",notified_at,acknowledged_at)
  VALUES (pg_temp.i(k),pg_temp.i('org'||o),pg_temp.i('rule'||CASE WHEN k='wrong_rule' THEN 'b' ELSE o END),
    'shipment',gen_random_uuid(),CASE WHEN k='wrong_severity' THEN 'info' ELSE 'critical' END,'Test alert',
    jsonb_build_object('labels',jsonb_build_object('service',k,'severity','spoofed')),
    now()-interval '60 seconds',now(),CASE WHEN k='closed' THEN now() END);
$$;

SELECT pg_temp.fire('alerta'),pg_temp.fire('alertb','b');
SELECT pg_temp.fire(k) FROM unnest(ARRAY['wrong_rule','wrong_severity','closed']) k;
SELECT public.schedule_alert_escalations_v1(ARRAY[pg_temp.i('alerta')]);
SELECT results_eq($$SELECT j.organization_id,j.step_id,j.due_at FROM alert_escalation_jobs j
  WHERE j.alert_trigger_id IN (SELECT id FROM ids) ORDER BY j.due_at,j.organization_id$$,
  $$SELECT pg_temp.i('org'||o),pg_temp.i(k||o),now()+make_interval(secs=>delay)
    FROM unnest(ARRAY['a','b']) o CROSS JOIN (VALUES ('first',0),('later',120)) s(k,delay)
    ORDER BY 3,1$$,'policy, channel, tenant and severity match once per open alert, with absolute step offsets');

UPDATE cron_config SET enabled=false,last_run_at=NULL WHERE worker_name='alert_escalation_worker';
SELECT is(run_alert_escalation_worker()->>'status','throttled','disabled cadence blocks claims');
UPDATE cron_config SET enabled=true,batch_size=1 WHERE worker_name='alert_escalation_worker';
SELECT is(run_alert_escalation_worker()->>'enqueued','1','claim respects batch size');
SELECT is(run_alert_escalation_worker()->>'status','throttled','tick updates the throttle');
UPDATE cron_config SET batch_size=100 WHERE worker_name='alert_escalation_worker';
SELECT set_config('app.force_worker','alert_escalation_worker',true);
SELECT is(run_alert_escalation_worker()->>'enqueued','1','the next tick processes the other tenant');
SELECT is(run_alert_escalation_worker()->>'items_processed','0','no duplicate enqueue or early second step');
SELECT is((SELECT count(*) FROM alert_escalation_jobs j JOIN outbound_calls c ON c.id=j.outbound_call_id
  JOIN providers p ON p.id=c.target_id JOIN workflow_run_steps s ON s.id=c.workflow_run_step_id
  JOIN workflow_runs r ON r.id=s.workflow_run_id
  WHERE j.alert_trigger_id IN (pg_temp.i('alerta'),pg_temp.i('alertb')) AND p.organization_id=j.organization_id
    AND r.context->>'organization_id'=j.organization_id::text AND c.context->>'organization_id'=j.organization_id::text
    AND c.context->>'channel'='whatsapp' AND c.context->>'alert_trigger_id'=j.alert_trigger_id::text
    AND c.context->>'escalation_step_id'=j.step_id::text AND c.correlation_id=j.alert_trigger_id
    AND c.max_retries=2 AND c.body->>'to'='+99900001' AND j.attempt_count=1),
  2::bigint,'each enqueue uses the right provider, workflow, trigger, channel and delivery retry policy');
UPDATE alert_triggers SET acknowledged_at=now() WHERE id=pg_temp.i('alerta');
UPDATE alert_escalation_jobs SET due_at=now() WHERE alert_trigger_id=pg_temp.i('alertb') AND step_id=pg_temp.i('laterb');
SELECT is(run_alert_escalation_worker()->>'enqueued','0','a stale earlier claim cannot bypass the live step offset');
UPDATE alert_triggers SET "timestamp"=now()-interval '180 seconds' WHERE id=pg_temp.i('alertb');
UPDATE alert_escalation_jobs SET due_at=now() WHERE alert_trigger_id=pg_temp.i('alertb') AND step_id=pg_temp.i('laterb');
SELECT is(run_alert_escalation_worker()->>'enqueued','1','only the unacknowledged tenant escalates again');
SELECT is((SELECT c.context#>>'{payload,to}' FROM alert_escalation_jobs j JOIN outbound_calls c ON c.id=j.outbound_call_id
  WHERE j.alert_trigger_id=pg_temp.i('alertb') AND j.step_id=pg_temp.i('laterb')),'+99900002',
  'later step resolves its named recipient from tenant settings');
SELECT is((SELECT count(*) FROM alert_escalation_jobs WHERE alert_trigger_id=pg_temp.i('alerta')
  AND cancelled_at IS NOT NULL AND step_id=pg_temp.i('latera')),1::bigint,'ack preserves the already-enqueued step');

SELECT pg_temp.fire(k) FROM unnest(ARRAY['ack','resolved','notes','hidden']) k;
UPDATE alert_triggers SET acknowledged_at=now() WHERE id=pg_temp.i('ack');
UPDATE alert_triggers SET context=context||jsonb_build_object('resolved_at',now()) WHERE id=pg_temp.i('resolved');
UPDATE alert_triggers SET resolution_notes='Resolved' WHERE id=pg_temp.i('notes');
UPDATE alert_triggers SET context=context||jsonb_build_object('silenced_at',now()) WHERE id=pg_temp.i('hidden');
SELECT is((SELECT count(*) FROM alert_escalation_jobs WHERE alert_trigger_id IN
  (SELECT id FROM ids WHERE k IN ('ack','resolved','notes','hidden')) AND cancelled_at IS NOT NULL AND attempt_count=0),
  8::bigint,'all closed trigger states cancel both pending steps immediately');

SELECT pg_temp.fire('silence'),pg_temp.fire('maintenance');
UPDATE alert_triggers SET context='{"service":"maintenance","labels":null}' WHERE id=pg_temp.i('maintenance');
INSERT INTO alert_silences(organization_id,matcher,reason,ends_at)
VALUES (pg_temp.i('orga'),'{"severity":"critical","service":"silence"}','Mute',now()+interval '1 hour');
INSERT INTO alert_maintenance_windows(organization_id,matcher,reason,ends_at)
VALUES (pg_temp.i('orga'),'{"channel":"whatsapp","service":"maintenance"}','Maintenance',now()+interval '1 hour');
SELECT is(run_alert_escalation_worker()->>'enqueued','0','late suppressions override due steps including spoofed labels');
SELECT is((SELECT count(*) FROM alert_escalation_jobs WHERE alert_trigger_id IN (pg_temp.i('silence'),pg_temp.i('maintenance'))
  AND step_id=pg_temp.i('firsta') AND attempt_count=0 AND due_at>now()),2::bigint,'suppression defers without retry burn');
UPDATE alert_silences SET revoked_at=now() WHERE organization_id=pg_temp.i('orga');
UPDATE alert_maintenance_windows SET cancelled_at=now() WHERE organization_id=pg_temp.i('orga');
UPDATE alert_escalation_jobs SET due_at=now() WHERE alert_trigger_id IN (pg_temp.i('silence'),pg_temp.i('maintenance'))
  AND step_id=pg_temp.i('firsta');
SELECT is(run_alert_escalation_worker()->>'enqueued','2','revocation allows both steps on their next due tick');

SELECT pg_temp.fire('disabled');
UPDATE alert_escalation_policies SET enabled=false WHERE id=pg_temp.i('policya');
SELECT is(run_alert_escalation_worker()->>'enqueued','0','policy disable is rechecked at claim time');
UPDATE alert_escalation_policies SET enabled=true WHERE id=pg_temp.i('policya');
SELECT pg_temp.fire('changed');
UPDATE alert_rules SET alert_channels='[]' WHERE id=pg_temp.i('rulea');
SELECT is(run_alert_escalation_worker()->>'enqueued','0','channel removal is rechecked at claim time');
UPDATE alert_rules SET alert_channels='["whatsapp"]' WHERE id=pg_temp.i('rulea');
SELECT is((SELECT count(*) FROM alert_escalation_jobs WHERE alert_trigger_id IN (pg_temp.i('disabled'),pg_temp.i('changed'))
  AND step_id=pg_temp.i('firsta') AND cancelled_at IS NOT NULL),2::bigint,'ineligible jobs are terminal');

SELECT pg_temp.route('a','b');
SELECT pg_temp.fire('retry');
SELECT is(run_alert_escalation_worker()->>'failed','1','foreign provider rejected at the real enqueue boundary');
SELECT results_eq($$SELECT attempt_count,last_error_code,due_at,exhausted_at FROM alert_escalation_jobs
  WHERE alert_trigger_id=pg_temp.i('retry') AND step_id=pg_temp.i('firsta')$$,
  $$VALUES (1,'P0002'::text,now()+interval '120 seconds',NULL::timestamptz)$$,'retry uses policy delay and safe error code');
SELECT is(run_alert_escalation_worker()->>'items_processed','0','no early retry');
SELECT pg_temp.route('a','a');
UPDATE alert_escalation_jobs SET due_at=now() WHERE alert_trigger_id=pg_temp.i('retry') AND step_id=pg_temp.i('firsta');
SELECT is(run_alert_escalation_worker()->>'enqueued','1','corrected tenant route recovers');
SELECT is((SELECT count(*) FROM outbound_calls WHERE context->>'alert_trigger_id'=pg_temp.i('retry')::text
  AND target_id=pg_temp.i('providera')),1::bigint,'recovery queues one call for the owning tenant');

SELECT pg_temp.route('a','a',false);
SELECT pg_temp.fire('blocked');
SELECT is(run_alert_escalation_worker()->>'failed','1','disabled channel fails closed');
SELECT pg_temp.route('a','a');
UPDATE operation_templates SET call_type='comms_email' WHERE id=pg_temp.i('templatea');
SELECT pg_temp.fire('wrong_channel');
SELECT is(run_alert_escalation_worker()->>'failed','1','mismatched template cannot change the delivery channel');
UPDATE operation_templates SET call_type='comms_whatsapp' WHERE id=pg_temp.i('templatea');
UPDATE alert_escalation_steps SET recipient_config='{"to":"+99900003"}' WHERE id=pg_temp.i('firsta');
UPDATE worker_registry SET config=config||'{"max_enqueue_attempts":2}' WHERE worker_name='alert_escalation_worker';
SELECT pg_temp.fire('bad_recipient');
SELECT is(run_alert_escalation_worker()->>'failed','1','step cannot inject its own recipient');
UPDATE alert_escalation_jobs SET due_at=now() WHERE alert_trigger_id=pg_temp.i('bad_recipient') AND step_id=pg_temp.i('firsta');
SELECT is(run_alert_escalation_worker()->>'failed','1','one last retry');
SELECT ok((SELECT exhausted_at IS NOT NULL AND last_error_code='22023' AND attempt_count=2
  FROM alert_escalation_jobs WHERE alert_trigger_id=pg_temp.i('bad_recipient') AND step_id=pg_temp.i('firsta')),
  'exhaustion is durable and bounded by worker config');
UPDATE alert_escalation_jobs SET due_at=now() WHERE alert_trigger_id=pg_temp.i('bad_recipient') AND step_id=pg_temp.i('firsta');
SELECT is(run_alert_escalation_worker()->>'items_processed','0','exhausted work stays terminal');
SELECT is((SELECT count(*) FROM outbound_calls WHERE context->>'alert_trigger_id' IN
  (SELECT id::text FROM ids WHERE k IN ('wrong_channel','bad_recipient','blocked','changed','disabled','ack','notes','hidden','resolved'))),
  0::bigint,'no queued calls for closed alerts or invalid routes');
-- The independent delivery migration supplies the registrar and outcome trigger.
-- Read through JSON so the standalone lifecycle stack can run the same test.
SELECT is((SELECT count(*) FROM public.alert_delivery_events e JOIN public.alert_escalation_jobs j
  ON to_jsonb(e)->>'outbound_call_id'=j.outbound_call_id::text AND e.organization_id=j.organization_id
  AND e.alert_trigger_id=j.alert_trigger_id AND e.channel='whatsapp' AND e.status='queued'
  WHERE j.alert_trigger_id IN (pg_temp.i('alerta'),pg_temp.i('alertb'))),
  CASE WHEN to_regprocedure('public.register_alert_delivery_v1(uuid,uuid,text,uuid)') IS NULL THEN 0 ELSE 3 END::bigint,
  'on the combined stack every successful escalation is bound to delivery evidence');
SELECT * FROM finish();
ROLLBACK;
