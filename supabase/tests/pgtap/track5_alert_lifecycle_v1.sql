BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();
CREATE TEMP TABLE ids (name text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO ids(name) VALUES ('a'), ('b'), ('user'), ('policy'), ('incident'), ('alert'), ('other_alert');
GRANT SELECT ON ids TO authenticated;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM ids WHERE name = $1 $$;
SELECT set_config('app.organization_onboarding_source','provision_demo_accounts_v1',true);
INSERT INTO public.organizations(id,name,slug)
SELECT id,'Alert fixture '||name,'alert-test-'||id FROM ids WHERE name IN ('a','b');
INSERT INTO public.users(id,organization_id,email,full_name,user_type,status,access_scope_type)
VALUES (pg_temp.i('user'),pg_temp.i('a'),'lifecycle@example.test','Lifecycle fixture','ops_admin','active','tenant');
SELECT public.provision_rbac_roles_from_templates_v1(pg_temp.i('a'),ARRAY['ops_admin'],pg_temp.i('user'));

INSERT INTO public.alert_silences(organization_id,matcher,reason,starts_at,ends_at)
VALUES (pg_temp.i('a'),'{"service":"test"}','Upgrade',now(),now()+interval '1 hour');
SELECT is((SELECT source FROM alert_is_suppressed_v1(pg_temp.i('a'),'{"service":"test","extra":1}')), 'silence','inclusive start and partial match');
SELECT isnt((SELECT suppressed FROM alert_is_suppressed_v1(pg_temp.i('a'),'{}')),true,'unmatched labels');
SELECT is((SELECT suppressed FROM alert_is_suppressed_v1(pg_temp.i('a'),'{"service":"test"}',now()+interval '1 hour')),false,'exclusive end');
UPDATE public.alert_silences SET revoked_at=now() WHERE organization_id=pg_temp.i('a');
INSERT INTO public.alert_maintenance_windows(organization_id,reason,starts_at,ends_at)
VALUES (pg_temp.i('a'),'Maintenance',now(),now()+interval '1 hour');
SELECT is((SELECT source FROM alert_is_suppressed_v1(pg_temp.i('a'),'{"service":"test"}')), 'maintenance','maintenance after revocation');
UPDATE public.alert_maintenance_windows SET cancelled_at=now() WHERE organization_id=pg_temp.i('a');
SELECT is((SELECT suppressed FROM alert_is_suppressed_v1(pg_temp.i('a'),'{"service":"test"}')),false,'cancellation restores alerts');

INSERT INTO public.alert_escalation_policies(id,organization_id,name,severity) VALUES (pg_temp.i('policy'),pg_temp.i('a'),'Test','critical');
INSERT INTO public.alert_escalation_steps(organization_id,policy_id,step_order,after_seconds,channel)
VALUES (pg_temp.i('a'),pg_temp.i('policy'),1,30,'email'),(pg_temp.i('a'),pg_temp.i('policy'),2,90,'slack');
SELECT is(escalation_due_at_v1(pg_temp.i('policy'),now()),now()+interval '30 seconds','first step wins');
UPDATE public.alert_escalation_policies SET enabled=false WHERE id=pg_temp.i('policy');
SELECT is(escalation_due_at_v1(pg_temp.i('policy'),now()),NULL::timestamptz,'disabled policy has no deadline');

INSERT INTO public.alert_delivery_events(organization_id,channel,status,queued_at,delivered_at) VALUES
  (pg_temp.i('a'),'email','delivered',now()-interval '2 seconds',now()),
  (pg_temp.i('a'),'email','dead_letter',now(),NULL),
  (pg_temp.i('a'),'email','failed',now()-interval '25 hours',NULL),
  (pg_temp.i('b'),'email','dead_letter',now(),NULL);
SELECT results_eq($$SELECT delivery_count,failure_rate_pct,p95_latency_ms FROM v_alert_delivery_slo
  WHERE organization_id=pg_temp.i('a') AND channel='email'$$,$$VALUES(2,50::numeric,2000::numeric)$$,'24-hour channel SLO');

INSERT INTO public.incidents(id,organization_id,incident_key,title,severity)
VALUES (pg_temp.i('incident'),pg_temp.i('a'),'T1','Test incident','critical');
INSERT INTO public.incident_timeline(organization_id,incident_id,event_type,summary)
VALUES (pg_temp.i('a'),pg_temp.i('incident'),'opened','Opened');
SELECT throws_ok($$UPDATE public.incident_timeline SET summary='Changed' WHERE incident_id=pg_temp.i('incident')$$,
  '23514',NULL,'timeline cannot be rewritten');
SELECT throws_ok($$DELETE FROM public.incident_timeline WHERE incident_id=pg_temp.i('incident')$$,
  '23514',NULL,'timeline cannot be deleted');
INSERT INTO public.ops_alerts(id,organization_id,alert_type,severity,message)
VALUES (pg_temp.i('alert'),pg_temp.i('a'),'lifecycle','warning','Local'),
       (pg_temp.i('other_alert'),pg_temp.i('b'),'lifecycle','warning','Other');
INSERT INTO public.alert_incident_links(organization_id,incident_id,ops_alert_id)
VALUES (pg_temp.i('a'),pg_temp.i('incident'),pg_temp.i('alert'));
SELECT throws_ok($$INSERT INTO public.alert_incident_links(organization_id,incident_id,ops_alert_id)
  VALUES(pg_temp.i('a'),pg_temp.i('incident'),pg_temp.i('other_alert'))$$,'23503',NULL,'foreign alert rejected');
SELECT throws_ok($$INSERT INTO public.alert_incident_links(organization_id,incident_id,alert_trigger_id)
  VALUES(pg_temp.i('a'),pg_temp.i('incident'),gen_random_uuid())$$,'23503',NULL,'missing trigger rejected');
SELECT throws_ok($$INSERT INTO public.postmortems(organization_id,incident_id) VALUES(pg_temp.i('b'),pg_temp.i('incident'))$$,
  '23503',NULL,'foreign incident rejected');
INSERT INTO public.postmortems(organization_id,incident_id,summary) VALUES(pg_temp.i('a'),pg_temp.i('incident'),'Reviewed');
UPDATE public.postmortems SET status='in_review' WHERE incident_id=pg_temp.i('incident');
SELECT results_eq($$SELECT timeline_event_count,linked_alert_count,postmortem_status FROM v_incident_aggregate
  WHERE id=pg_temp.i('incident')$$,$$VALUES(1,1,'in_review'::text)$$,'incident timeline, alert link and review');
UPDATE public.postmortems SET status='published',published_at=now() WHERE incident_id=pg_temp.i('incident');
SELECT is((SELECT postmortem_status FROM v_incident_aggregate WHERE id=pg_temp.i('incident')),'published','publication reflected');

SELECT ok(NOT has_function_privilege('anon','api.list_alert_operations_v1(text,integer,integer,uuid)','execute')
  AND NOT has_function_privilege('authenticated','public.alert_is_suppressed_v1(uuid,jsonb,timestamptz)','execute')
  AND NOT has_table_privilege('authenticated','public.alert_delivery_events','insert,update,delete'),'no anonymous or evidence writes');
SELECT ok(NOT has_column_privilege('authenticated','public.alert_escalation_steps','recipient_config','SELECT')
  AND NOT has_column_privilege('authenticated','public.incident_timeline','metadata','SELECT'),'private payloads hidden');
SELECT ok(NOT has_table_privilege('service_role','public.incident_timeline','UPDATE,DELETE,TRUNCATE'),'service can only append history');
SELECT set_config('request.jwt.claims', jsonb_build_object('sub',pg_temp.i('user'),'role','authenticated')::text,true);
SELECT set_config('request.jwt.claim.sub',pg_temp.i('user')::text,true);
SELECT set_config('request.jwt.claim.role','authenticated',true);
SET LOCAL ROLE authenticated;
SELECT is(api.list_alert_operations_v1('alert_delivery_dead_letter',100,0)->>'total','1','only own dead letter');
SELECT is(api.list_alert_operations_v1('incident_aggregate',100,0)#>>'{rows,0,incident_key}','T1','own incident read');
SELECT is(api.list_alert_operations_v1('incident_timeline',10,0,pg_temp.i('incident'))#>>'{rows,0,summary}','Opened','selected history');
SELECT is(api.list_alert_operations_v1('incident_timeline',10,0)->>'total','0','no unscoped timeline');
SELECT is(api.list_alert_operations_v1('alert_incident_links',10,0,pg_temp.i('incident'))#>>'{rows,0,ops_alert_id}',pg_temp.i('alert')::text,'selected links');
SELECT is(api.list_alert_operations_v1('postmortems',10,0,pg_temp.i('incident'))#>>'{rows,0,status}','published','selected report');
SELECT throws_ok($$INSERT INTO public.alert_silences(organization_id,reason,ends_at)
 VALUES(pg_temp.i('b'),'Cross tenant',now()+interval '1 hour')$$,'42501',NULL,'cross-tenant write denied');
RESET ROLE;
SELECT set_config('request.jwt.claim.sub',pg_temp.i('other_alert')::text,true);
SELECT set_config('request.jwt.claims',jsonb_build_object('sub',pg_temp.i('other_alert'),'role','authenticated')::text,true);
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.list_alert_operations_v1('incident_aggregate',10,0)$$,'42501',NULL,'unprovisioned caller denied');
RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
