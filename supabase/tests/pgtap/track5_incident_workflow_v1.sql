BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();
CREATE TEMP TABLE ids (name text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO ids(name) VALUES ('a'), ('b'), ('writer'), ('reader'), ('one'), ('two'), ('foreign'),
  ('other_incident'), ('request');
GRANT SELECT, INSERT ON ids TO authenticated;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM ids WHERE name = $1 $$;
SELECT set_config('app.organization_onboarding_source','provision_demo_accounts_v1',true);
INSERT INTO public.organizations(id,name,slug)
SELECT id,'Incident fixture '||name,'incident-test-'||id FROM ids WHERE name IN ('a','b');
INSERT INTO public.users(id,organization_id,email,full_name,user_type,status,access_scope_type)
SELECT id,pg_temp.i('a'),name||'@incident.example.test','Incident fixture',
  CASE name WHEN 'writer' THEN 'ops_admin' ELSE 'account_manager' END,'active','tenant'
  FROM ids WHERE name IN ('writer','reader');
SELECT public.provision_rbac_roles_from_templates_v1(pg_temp.i('a'),ARRAY['ops_admin','account_manager'],pg_temp.i('writer'));
INSERT INTO public.ops_alerts(id,organization_id,alert_type,severity,message)
SELECT id,pg_temp.i(CASE name WHEN 'foreign' THEN 'b' ELSE 'a' END),'incident','warning',name
  FROM ids WHERE name IN ('one','two','foreign');
INSERT INTO public.incidents(id,organization_id,incident_key,title,severity)
VALUES (pg_temp.i('other_incident'),pg_temp.i('b'),'Other','Other','critical');

SELECT ok(NOT has_function_privilege('anon',
  'api.record_incident_v1(text,uuid,uuid,uuid,text,text,text,timestamptz)','execute'),'no anonymous access');
SELECT ok(NOT has_table_privilege('authenticated','public.incidents','insert,update,delete')
  AND NOT has_table_privilege('authenticated','public.postmortems','insert,update,delete')
  AND NOT has_table_privilege('authenticated','public.incident_timeline','insert,update,delete')
  AND NOT has_table_privilege('authenticated','public.alert_incident_links','insert,update,delete'),'no direct writes');
SELECT set_config('request.jwt.claim.role','authenticated',true);
SELECT set_config('request.jwt.claim.sub',pg_temp.i('reader')::text,true);
SELECT set_config('request.jwt.claims',jsonb_build_object('sub',pg_temp.i('reader'),'role','authenticated')::text,true);
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.record_incident_v1('open',gen_random_uuid(),NULL,pg_temp.i('one'))$$,
  '42501',NULL,'tenant without write denied');
RESET ROLE;
SELECT set_config('request.jwt.claim.sub',pg_temp.i('writer')::text,true);
SELECT set_config('request.jwt.claims',jsonb_build_object('sub',pg_temp.i('writer'),'role','authenticated')::text,true);
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.record_incident_v1('open',gen_random_uuid(),NULL,pg_temp.i('foreign'))$$,
  '23503',NULL,'foreign alert denied');
SELECT throws_ok($$SELECT api.record_incident_v1('open',gen_random_uuid(),NULL,gen_random_uuid())$$,
  '23503',NULL,'missing alert denied');
SELECT throws_ok($$SELECT api.record_incident_v1('note',gen_random_uuid(),pg_temp.i('other_incident'),NULL,'Leak')$$,
  '23503',NULL,'foreign incident denied');
INSERT INTO ids VALUES ('incident', api.record_incident_v1('open',gen_random_uuid(),NULL,pg_temp.i('one')));
SELECT is(api.record_incident_v1('open',gen_random_uuid(),NULL,pg_temp.i('one')),pg_temp.i('incident'),'reopen existing');
SELECT results_eq($$SELECT title,severity,status,owner_user_id FROM public.incidents$$,
  $$SELECT 'one'::text,'warning'::text,'open'::text,pg_temp.i('writer')$$,'only own incident with server-derived values');
SELECT throws_ok($$SELECT api.record_incident_v1('link',gen_random_uuid(),pg_temp.i('incident'),pg_temp.i('foreign'))$$,
  '23503',NULL,'foreign link denied');
SELECT api.record_incident_v1('link',gen_random_uuid(),pg_temp.i('incident'),pg_temp.i('two'));
SELECT api.record_incident_v1('link',gen_random_uuid(),pg_temp.i('incident'),pg_temp.i('two'));
SELECT is((SELECT count(*) FROM public.alert_incident_links WHERE linked_by=pg_temp.i('writer')),2::bigint,'deduplicated links');
SELECT throws_ok($$SELECT api.record_incident_v1('resolved',gen_random_uuid(),pg_temp.i('incident'),NULL,'Skip')$$,
  '22023',NULL,'cannot skip investigation');
SELECT throws_ok($$SELECT api.record_incident_v1('note',gen_random_uuid(),pg_temp.i('incident'),NULL,E' \t\n')$$,
  '22023',NULL,'blank update denied');
SELECT throws_ok($$SELECT api.record_incident_v1('note',gen_random_uuid(),pg_temp.i('incident'),NULL,repeat('a',2001))$$,
  '22023',NULL,'oversized update denied');
SELECT api.record_incident_v1('note',pg_temp.i('request'),pg_temp.i('incident'),NULL,'Notified');
SELECT api.record_incident_v1('note',pg_temp.i('request'),pg_temp.i('incident'),NULL,'Notified');
SELECT throws_ok($$SELECT api.record_incident_v1('note',pg_temp.i('request'),pg_temp.i('incident'),NULL,'Changed')$$,
  '22023',NULL,'changed replay denied');
SELECT api.record_incident_v1('investigating',gen_random_uuid(),pg_temp.i('incident'),NULL,'Checking');
SELECT api.record_incident_v1('mitigated',gen_random_uuid(),pg_temp.i('incident'),NULL,'Reverted');
SELECT api.record_incident_v1('resolved',gen_random_uuid(),pg_temp.i('incident'),NULL,'Recovered');
SELECT throws_ok($$SELECT api.record_incident_v1('published',gen_random_uuid(),pg_temp.i('incident'))$$,
  '22023',NULL,'requires a draft');
SELECT api.record_incident_v1('draft',gen_random_uuid(),pg_temp.i('incident'),NULL,'Recovery');
SELECT throws_ok($$SELECT api.record_incident_v1('published',gen_random_uuid(),pg_temp.i('incident'),
  p_revision => (SELECT updated_at FROM public.postmortems))$$,'22023',NULL,'incomplete report denied');
SELECT throws_ok($$SELECT api.record_incident_v1('draft',gen_random_uuid(),pg_temp.i('incident'),NULL,'Overwrite')$$,
  '40001',NULL,'stale report denied');
SELECT api.record_incident_v1('draft',gen_random_uuid(),pg_temp.i('incident'),NULL,'Recovery','Bad route','Validate',
  (SELECT updated_at FROM public.postmortems));
SELECT api.record_incident_v1('published',gen_random_uuid(),pg_temp.i('incident'),
  p_revision => (SELECT updated_at FROM public.postmortems));
SELECT is(api.list_alert_operations_v1('postmortems',10,0,pg_temp.i('incident'))#>>'{rows,0,corrective_actions,0}',
  'Validate','saved action read back');
SELECT results_eq($$SELECT status,postmortem_status,timeline_event_count,mitigated_at <= resolved_at
  FROM public.v_incident_aggregate$$,$$VALUES ('closed'::text,'published'::text,9,true)$$,'closed after publication');
SELECT throws_ok($$SELECT api.record_incident_v1('draft',gen_random_uuid(),pg_temp.i('incident'),NULL,'Rewrite')$$,
  '22023',NULL,'closed report immutable');
RESET ROLE;
SELECT is((SELECT count(*) FROM public.incident_timeline WHERE incident_id=pg_temp.i('incident')
  AND actor_user_id=pg_temp.i('writer')),9::bigint,'one attributed entry per change');
SELECT * FROM finish();
ROLLBACK;
