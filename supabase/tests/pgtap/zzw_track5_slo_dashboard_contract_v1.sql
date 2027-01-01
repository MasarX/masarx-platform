-- Track 5 PR 5B: SLO dashboard API view and registry contract.
BEGIN;
SELECT plan(24);

SELECT ok(to_regclass('api.ops_probe_samples') IS NOT NULL,
  'api.ops_probe_samples view exists');
SELECT ok(to_regclass('api.ops_slo_alert_events') IS NOT NULL,
  'api.ops_slo_alert_events view exists');
SELECT ok((SELECT bool_and(opt.option_name = 'security_invoker' AND opt.option_value = 'true')
  FROM pg_class c CROSS JOIN LATERAL pg_options_to_table(c.reloptions) opt
  WHERE c.oid IN ('api.ops_probe_samples'::regclass, 'api.ops_slo_alert_events'::regclass)),
  'SLO dashboard API views use security invoker');
SELECT ok(has_table_privilege('authenticated', 'api.ops_probe_samples', 'SELECT'),
  'authenticated can invoke the probe samples API contract');
SELECT ok(has_table_privilege('authenticated', 'api.ops_slo_alert_events', 'SELECT'),
  'authenticated can invoke the alert events API contract');
SELECT ok(has_table_privilege('ui_rpc_executor', 'api.ops_probe_samples', 'SELECT'),
  'the UI executor can invoke the probe samples API contract');
SELECT ok(has_table_privilege('ui_rpc_executor', 'api.ops_slo_alert_events', 'SELECT'),
  'the UI executor can invoke the alert events API contract');
SELECT ok(has_table_privilege('ui_rpc_executor', 'public.ops_probe_samples', 'SELECT'),
  'the UI executor has least-privilege probe source access');
SELECT ok(has_table_privilege('ui_rpc_executor', 'public.ops_slo_alert_events', 'SELECT'),
  'the UI executor has least-privilege alert source access');
SELECT ok((SELECT count(*) FROM public.settings s JOIN public.settings_versions sv ON sv.id = s.settings_version_id,
  LATERAL jsonb_array_elements(sv.value->'resources') resource
  WHERE s.category = 'ui_read_registry' AND s.scope_type = 'global' AND s.scope_id IS NULL
    AND resource->>'key' IN ('ops_probe_samples', 'ops_slo_alert_events')) = 2,
  'both SLO dashboard resources are registered');
SELECT ok(has_table_privilege('anon', 'api.ops_probe_samples', 'SELECT') = false,
  'anonymous access to probe samples is denied');
SELECT ok(has_table_privilege('anon', 'api.ops_slo_alert_events', 'SELECT') = false,
  'anonymous access to alert events is denied');

SELECT ok(NOT has_table_privilege('authenticated', 'public.ops_probe_samples', 'SELECT')
       AND NOT has_table_privilege('authenticated', 'public.ops_slo_alert_events', 'SELECT'),
  'direct reads cannot bypass the UI executor');
SELECT ok((SELECT count(*) = 2 AND bool_and(
    resource->'read_scope_types' = '["platform"]'::jsonb AND resource->>'capability_read' = 'observability.read'
    AND 'service_id' = ANY(public.ui_read_projection_columns_v1(resource, (resource->>'relation')::regclass)))
  FROM jsonb_array_elements(public.ui_rpc_registry_v1('platform', NULL)->'resources') resource
  WHERE resource->>'key' IN ('ops_probe_samples', 'ops_slo_alert_events')),
  'both list projections resolve for platform observability readers');
SELECT ok(jsonb_path_exists(public.resolve_settings_merged('ui_navigation','platform',NULL),
  '$.apps.console.sections[*].items[*] ? (@.route == "/platform/slo" && @.required_scope_type == "platform" && @.capability == "observability.read")'),
  'the live platform menu exposes the capability-gated dashboard');
INSERT INTO public.ops_probe_samples(service_id, success) VALUES ('qa-dashboard', true);
INSERT INTO public.ops_slo_alert_events(service_id, alert_kind, event_type, state, burn_rate,
  short_burn_rate, long_samples, short_samples, dedupe_key)
VALUES ('qa-dashboard', 'fast_page', 'fire', 'firing', 20, 20, 60, 5, 'qa-dashboard-fire');
GRANT ui_rpc_executor TO postgres WITH INHERIT FALSE, SET TRUE;
DO $$
DECLARE
  v_org uuid := gen_random_uuid();
  v_actor uuid := gen_random_uuid();
  v_count bigint;
  v_platform uuid := gen_random_uuid();
  v_policy jsonb;
  v_schema integer;
  v_role text := 'qa_slo_' || replace(v_platform::text,'-','');
BEGIN
  INSERT INTO public.organizations(id,name,slug,billing_status)
    VALUES (v_org,'Dashboard fixture','dashboard-'||v_org,'active');
  INSERT INTO public.users(id,organization_id,email,full_name,user_type,status,access_scope_type)
    VALUES(v_actor,v_org,'dashboard-'||v_actor||'@example.test','Dashboard reader','sender_user','active','tenant');
  INSERT INTO public.users(id,organization_id,email,full_name,user_type,status,access_scope_type)
    VALUES(v_platform,v_org,'slo-'||v_platform||'@example.test','Platform reader','super_admin','active','platform');
  SELECT policy INTO STRICT v_policy FROM public.resolve_access_control_policy_v1('global',NULL,FALSE);
  SELECT version INTO STRICT v_schema FROM public.schema_registry WHERE category='access_control_policy'
    AND is_active ORDER BY version DESC LIMIT 1;
  v_policy := jsonb_set(v_policy,'{roles}',v_policy->'roles'||jsonb_build_array(
    jsonb_build_object('key',v_role,'capability_keys',jsonb_build_array('observability.read'))));
  v_policy := jsonb_set(v_policy,'{assignments}',COALESCE(v_policy->'assignments','{}')||jsonb_build_object(
    'user_id',COALESCE(v_policy#>'{assignments,user_id}','{}')||jsonb_build_object(v_platform::text,jsonb_build_array(v_role))));
  PERFORM public.upsert_settings_value_v1('access_control_policy','global',NULL,v_policy,v_schema,'Rollback-only SLO reader');
  SET CONSTRAINTS ALL IMMEDIATE;
  PERFORM set_config('request.jwt.claim.sub',v_actor::text,true);
  PERFORM set_config('request.jwt.claim.role','authenticated',true);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',v_actor,'role','authenticated')::text,true);
  SET LOCAL ROLE ui_rpc_executor;
  SELECT count(*) INTO v_count FROM api.ops_probe_samples WHERE service_id = 'qa-dashboard';
  PERFORM set_config('qa.dashboard_probes',v_count::text,true);
  SELECT count(*) INTO v_count FROM api.ops_slo_alert_events WHERE service_id = 'qa-dashboard';
  PERFORM set_config('qa.dashboard_events',v_count::text,true);
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM api.ui_slo_windows_v1('[{"id":"qa-dashboard","step":30,"spans":[300]}]');
    RAISE EXCEPTION 'Tenant read the SLO aggregate';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub',v_platform::text,true);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('sub',v_platform,'role','authenticated','aal','aal2')::text,true);
END $$;
SET LOCAL ROLE authenticated;
SELECT is(api.ui_list_resource_v1('ops_probe_samples','{"service_id":"qa-dashboard"}',10,0,NULL)#>>'{items,0,service_id}',
  'qa-dashboard', 'a platform reader can list probe samples through the UI API');
SELECT is(api.ui_list_resource_v1('ops_slo_alert_events','{"service_id":"qa-dashboard"}',10,0,NULL)#>>'{items,0,state}',
  'firing', 'a platform reader can list alert transitions through the UI API');
RESET ROLE;
SELECT is(current_setting('qa.dashboard_probes'), '0', 'RLS hides probes from tenant readers');
SELECT is(current_setting('qa.dashboard_events'), '0', 'RLS hides alert events from tenant readers');
SELECT throws_ok(format('SELECT public.ui_assert_resource_read_scope_v1(%L::jsonb, %L, NULL)', resource, 'tenant'),
  '42501', 'Resource read scope denied', 'tenant readers cannot list platform telemetry')
FROM jsonb_array_elements(public.ui_rpc_registry_v1('platform', NULL)->'resources') resource
WHERE resource->>'key' = 'ops_probe_samples';

-- Pin generation and the read to one statement, including at a slot boundary.
DO $$
BEGIN
  INSERT INTO public.ops_probe_samples(service_id, sampled_at, success)
  SELECT name, date_bin('1 hour', statement_timestamp(), 'epoch') - n * interval '1 hour'
    + CASE WHEN n = gap THEN interval '1 second' ELSE interval '0' END, n <> 1
  FROM (VALUES ('complete',-1),('gap',500),('stale',0)) fixture(name,gap), generate_series(0,719) n;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('qa.windows',api.ui_slo_windows_v1('[
    {"id":"complete","step":3600,"spans":[3600,259200,2592000]},
    {"id":"gap","step":3600,"spans":[259200,2592000]},
    {"id":"stale","step":3600,"spans":[259200,2592000]}]')::text,true);
  RESET ROLE;
END $$;
SELECT is(jsonb_array_length(current_setting('qa.windows')::jsonb#>'{0,samples}'), 12, 'history is bounded');
SELECT is(current_setting('qa.windows')::jsonb#>'{0,failures}', '{"3600":0,"259200":1,"2592000":1}'::jsonb,
  'one failure in 30 days counts only in spans containing it');
SELECT is(current_setting('qa.windows')::jsonb#>'{1,failures}', '{"259200":1,"2592000":null}'::jsonb,
  'an off-grid point cannot fill the budget gap even with a complete burn window');
SELECT is(current_setting('qa.windows')::jsonb#>'{2,failures}', '{"259200":null,"2592000":null}'::jsonb,
  'a stale latest slot invalidates both windows');

SELECT * FROM finish();
ROLLBACK;
