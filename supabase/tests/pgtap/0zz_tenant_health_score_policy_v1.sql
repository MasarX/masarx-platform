-- pgTAP: Track 2 PR 2B / SYS-10 tenant health policy contract.
SET search_path TO public, pgtap, extensions, pg_temp;
BEGIN;
SELECT no_plan();

SELECT ok(
  EXISTS (SELECT 1 FROM public.settings_category_registry WHERE category = 'tenant_health_score_policy' AND requires_schema),
  'tenant health score policy is registered as schema-required'
);
SELECT ok(
  EXISTS (SELECT 1 FROM public.schema_registry WHERE category = 'tenant_health_score_policy' AND version = 1 AND is_active),
  'tenant health score policy has an active schema contract'
);
SELECT is(
  (SELECT cached_value #>> '{thresholds,good_min}' FROM public.settings WHERE category = 'tenant_health_score_policy' AND scope_type = 'global' AND scope_id IS NULL),
  '83',
  'global policy seeds the good threshold'
);
SELECT is(
  (SELECT cached_value #>> '{dimensions,failed_work,reason_code}' FROM public.settings WHERE category = 'tenant_health_score_policy' AND scope_type = 'global' AND scope_id IS NULL),
  'failed_work_high',
  'global policy seeds a reason code'
);
SELECT throws_ok(
  $$ INSERT INTO public.settings_versions (category, scope_type, scope_id, version, value, schema_version, approved_at)
     VALUES ('tenant_health_score_policy', 'tenant', gen_random_uuid(), 1,
       '{"dimensions":{"access":{"weight":101,"reason_code":"bad"}}}'::jsonb, 1, now()) $$,
  '23514', NULL,
  'health policy rejects an out-of-range weight'
);
SELECT lives_ok(
  $$ INSERT INTO public.settings_versions (category, scope_type, scope_id, version, value, schema_version, approved_at)
     VALUES ('tenant_health_score_policy', 'tenant', gen_random_uuid(), 1,
       '{"dimensions":{"failed_work":{"weight":40,"reason_code":"tenant_failed_work"}}}'::jsonb, 1, now()) $$,
  'tenant health policy accepts a valid partial override'
);
SELECT ok(NOT has_function_privilege('authenticated', 'public.platform_tenant_health_v1(uuid[],boolean)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.platform_tenant_health_v1(uuid[],boolean)', 'EXECUTE'),
  'only guarded RPCs may expose the health projection');
SELECT is((SELECT count(*) FROM public.platform_tenant_batch_v1('{}', NULL)), 0::bigint,
  'an empty page does not fall back to the full directory');

CREATE FUNCTION pg_temp.act_as(actor uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', actor::text, true),
    set_config('request.jwt.claim.role', 'authenticated', true),
    set_config('request.jwt.claims', jsonb_build_object('sub', actor, 'role', 'authenticated', 'aal', 'aal2')::text, true);
$$;

CREATE FUNCTION pg_temp.apply_health(org uuid, policy jsonb) RETURNS boolean LANGUAGE sql AS $$
  SELECT (api.ui_apply_settings_value_v1('tenant_health_score_policy',
    CASE WHEN org IS NULL THEN 'global' ELSE 'tenant' END, org, policy, 'Health test')->>'applied')::boolean;
$$;

CREATE FUNCTION pg_temp.remove_health(org uuid) RETURNS text LANGUAGE sql AS $$
  SELECT api.remove_settings_override_v1(jsonb_build_object('category', 'tenant_health_score_policy',
    'scope_type', 'tenant', 'scope_id', org, 'reason', 'Return to defaults'))->>'outcome';
$$;

CREATE FUNCTION pg_temp.health_contract() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  a uuid := gen_random_uuid();
  b uuid := gen_random_uuid();
  staff uuid := gen_random_uuid();
  writer uuid := gen_random_uuid();
  reader uuid := gen_random_uuid();
  other_writer uuid := gen_random_uuid();
  defaults jsonb;
  failure_limit integer := public.tenant_lifecycle_policy_v1('attention_failed_work_7d');
  volume_only jsonb;
  invalid jsonb;
  baseline jsonb;
  detail jsonb;
  tenants jsonb;
  term text := 'health-' || gen_random_uuid();
  first_page jsonb;
  second_page jsonb;
  attention jsonb;
  patch jsonb := '{"dimensions":{"access":{"reason_code":"custom_closed"},"failed_work":{"weight":40}},
    "thresholds":{"good_min":60}}';
  disabled jsonb := '{"dimensions":{"access":{"enabled":false},"volume":{"enabled":false},
    "failed_work":{"enabled":false},"exceptions":{"enabled":false}}}';
BEGIN
  SELECT cached_value INTO STRICT defaults FROM public.settings
    WHERE category = 'tenant_health_score_policy' AND scope_type = 'global';
  RETURN NEXT is((defaults #>> '{dimensions,failed_work,count_limit}')::integer, failure_limit,
    'the initial health policy carries over the configured lifecycle threshold');
  volume_only := public.deep_merge_jsonb(defaults, jsonb_set(disabled, '{dimensions,volume,enabled}', 'true'));
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations(id, name, slug) VALUES
    (a, term || ' 2', 'health-' || a), (b, term || ' 1', 'health-' || b);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO auth.users (id, email)
    SELECT id, id || '@example.test' FROM unnest(ARRAY[staff, writer, reader, other_writer]) AS id;
  INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
    SELECT id, org, id || '@example.test', 'Synthetic staff', kind, 'active', level
    FROM (VALUES (staff, b, 'ops_admin', 'platform'), (writer, a, 'ops_admin', 'tenant'),
      (reader, a, 'driver', 'tenant'), (other_writer, b, 'ops_admin', 'tenant')) u(id, org, kind, level)
    ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_type = EXCLUDED.user_type,
      status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;

  -- Grant the original read capability explicitly, so a denial proves a write check.
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'tenant', a,
    jsonb_build_object('roles', (cached_value->'roles') ||
      '[{"key":"health_reader","label":"Health reader","capability_keys":["organizations.read"]}]'::jsonb,
      'assignments', jsonb_build_object('user_id', jsonb_build_object(reader, '["health_reader"]'::jsonb))),
    1, 'Synthetic health reader')
  FROM public.settings WHERE category = 'access_control_policy' AND scope_type = 'global';

  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(staff);
  tenants := api.ui_platform_tenants_v1()->'tenants';
  baseline := api.ui_platform_tenant_detail_v1(b)->'tenant';
  RETURN NEXT is(api.ui_platform_tenants_v1(term, p_group => 'attention')->'tenants', '[]'::jsonb,
    'neither tenant needs attention before the override');
  RETURN NEXT ok(baseline @> '{"health":"good","health_score":100,"health_policy_scope":"global","health_reason_codes":[]}'
    AND baseline->'health_reason_codes' = '[]' AND tenants @> jsonb_build_array(baseline), 'B is healthy under the global default');
  detail := api.ui_platform_tenant_detail_v1(a)->'tenant';
  RETURN NEXT ok(detail @> '{"health_score":100,"health_policy_scope":"global"}'
    AND tenants @> jsonb_build_array(detail), 'list and detail agree on A before an override');
  RETURN NEXT throws_ok('SELECT pg_temp.apply_health(NULL, ''{}'')', '23514', NULL, 'empty global defaults are refused');
  RETURN NEXT throws_ok(format('SELECT pg_temp.apply_health(NULL, %L)', defaults #- '{dimensions,volume,ratio_min}'),
    '23514', NULL, 'defaults must include dimension parameters');

  PERFORM pg_temp.act_as(writer);
  RETURN NEXT throws_ok(format('SELECT pg_temp.apply_health(NULL, %L)', defaults), '42501', NULL, 'a tenant writer cannot change defaults');
  RETURN NEXT throws_ok('SELECT api.ui_platform_tenants_v1()', '42501', NULL, 'a tenant writer cannot read the registry');
  RETURN NEXT throws_ok(format('SELECT api.ui_platform_tenant_detail_v1(%L)', b), '42501', NULL, 'a tenant writer cannot open B');
  FOREACH invalid IN ARRAY ARRAY[
    '{"unknown":true}'::jsonb, '{"dimensions":[]}', '{"dimensions":{"extra":{}}}', '{"dimensions":{"volume":{"other":0}}}',
    '{"dimensions":{"access":{"enabled":"invalid"}}}', '{"dimensions":{"access":{"enabled":null}}}',
    '{"dimensions":{"access":{"weight":"10"}}}', '{"dimensions":{"volume":{"weight":-1}}}',
    '{"dimensions":{"volume":{"ratio_min":1.1}}}', '{"dimensions":{"volume":{"ratio_min":"0.5"}}}',
    '{"dimensions":{"failed_work":{"count_limit":0}}}', '{"dimensions":{"exceptions":{"count_limit":1000001}}}',
    '{"dimensions":{"access":{"reason_code":null}}}', '{"dimensions":{"access":{"reason_code":12}}}',
    '{"dimensions":{"access":{"reason_code":"  "}}}', jsonb_set(patch, '{dimensions,access,reason_code}', to_jsonb(repeat('x', 81))),
    '{"thresholds":{"other":20}}', '{"thresholds":{"good_min":"90"}}', '{"thresholds":{"good_min":101}}',
    '{"thresholds":{"good_min":40}}', '{"thresholds":{"attention_min":84}}', disabled,
    '{"dimensions":{"access":{"weight":0},"volume":{"weight":0},"failed_work":{"weight":0},"exceptions":{"weight":0}}}'
  ] LOOP
    RETURN NEXT throws_ok(format('SELECT pg_temp.apply_health(%L, %L)', a, invalid), '23514', NULL, 'refuse ' || invalid::text);
  END LOOP;
  RETURN NEXT ok(pg_temp.apply_health(a, patch), 'a scoped writer applies the partial policy');

  PERFORM pg_temp.act_as(reader);
  RETURN NEXT ok(public.user_has_capability_v1('organizations.read', 'tenant', a)
    AND NOT public.user_has_capability_v1('organizations.write', 'tenant', a), 'reader has read access only');
  RETURN NEXT throws_ok(format('SELECT pg_temp.apply_health(%L, %L)', a, '{}'), '42501', NULL, 'reader cannot apply');
  RETURN NEXT throws_ok(format('SELECT pg_temp.remove_health(%L)', a), '42501', NULL, 'reader cannot remove');
  PERFORM pg_temp.act_as(other_writer);
  RETURN NEXT ok(public.user_has_capability_v1('organizations.write', 'tenant', b), 'B has a writer');
  RETURN NEXT throws_ok(format('SELECT pg_temp.apply_health(%L, %L)', a, '{}'), '42501', NULL, 'B cannot apply to A');
  RETURN NEXT throws_ok(format('SELECT pg_temp.remove_health(%L)', a), '42501', NULL, 'B cannot remove from A');

  PERFORM pg_temp.act_as(staff);
  RETURN NEXT throws_ok(format('SELECT pg_temp.apply_health(NULL, %L)', jsonb_set(defaults, '{thresholds,attention_min}', '70')),
    '23514', NULL, 'a global change cannot invert inherited thresholds for A');
  PERFORM api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', a, 'action', 'suspend', 'reason', 'Test score'));
  tenants := api.ui_platform_tenants_v1()->'tenants';
  detail := api.ui_platform_tenant_detail_v1(a)->'tenant';
  RETURN NEXT ok(detail @> '{"health":"attention","health_score":54,"health_policy_scope":"tenant",
    "health_dimensions":[{"key":"access","score":0,"weight":60,"triggered":true},{"key":"failed_work","weight":40}]}'
    AND detail->'health_reason_codes' = '["custom_closed"]' AND tenants @> jsonb_build_array(detail),
    'list and detail show round(7000/130), the tenant reason and the inherited access weight');
  first_page := api.ui_platform_tenants_v1(term, p_limit => 1, p_group => 'total');
  RETURN NEXT is(first_page->'counts', '{"total":2,"active":1,"stopped":1,"attention":1}'::jsonb,
    'the first page counts the configured attention tenant beyond the cursor');
  RETURN NEXT ok(first_page->'tenants' = jsonb_build_array(baseline) AND (first_page->>'has_more')::boolean
    AND first_page#>>'{next_cursor,id}' = b::text, 'only the unaffected tenant is on page one');
  second_page := api.ui_platform_tenants_v1(term, p_cursor => first_page->'next_cursor', p_limit => 1, p_group => 'total');
  RETURN NEXT is(second_page->'tenants', jsonb_build_array(detail),
    'page two matches detail including status, score, scope, all dimensions and reason codes');
  RETURN NEXT ok(second_page->'counts' = 'null' AND second_page->'next_cursor' = 'null',
    'the final page repeats neither counts nor cursor');
  attention := api.ui_platform_tenants_v1(term, p_group => 'attention');
  RETURN NEXT is(attention->'counts', first_page->'counts', 'filtering preserves the search-wide configured counts');
  RETURN NEXT is(attention->'tenants', second_page->'tenants', 'only the overridden tenant is in the attention group');
  RETURN NEXT is(api.ui_platform_tenant_detail_v1(b)->'tenant', baseline, 'A did not change B');
  RETURN NEXT ok(tenants @> jsonb_build_array(baseline), 'the list retains B with global settings');
  PERFORM api.tenant_lifecycle_change_v1(jsonb_build_object('organization_id', a, 'action', 'reactivate', 'reason', 'Test reset'));

  PERFORM pg_temp.act_as(writer);
  RETURN NEXT ok(pg_temp.apply_health(a, '{"dimensions":{"volume":{"enabled":false}}}'), 'one disabled dimension is valid');
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT throws_ok(format('SELECT pg_temp.apply_health(NULL, %L)',
    volume_only),
    '23514', NULL, 'the only positive global weight cannot be disabled by an existing override');
  detail := api.ui_platform_tenant_detail_v1(a)->'tenant';
  RETURN NEXT ok(jsonb_array_length(detail->'health_dimensions') = 3
    AND NOT (detail->'health_dimensions' @> '[{"key":"volume"}]'), 'disabled dimensions are excluded from the denominator');
  PERFORM pg_temp.act_as(writer);
  RETURN NEXT is(pg_temp.remove_health(a), 'removed', 'a scoped writer may remove the override');
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT is(api.ui_platform_tenant_detail_v1(a) #>> '{tenant,health_policy_scope}', 'global', 'removal restores inheritance');
  RETURN NEXT ok(pg_temp.apply_health(NULL, defaults), 'platform staff can apply valid defaults');

  -- Synthetic failures across both sources. No workflow or webhook is dispatched.
  RESET ROLE;
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.workflow_runs (workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
  SELECT gen_random_uuid(), 1, 'manual', 'failed', jsonb_build_object('organization_id', a)
  FROM generate_series(1, failure_limit - 1);
  SET LOCAL session_replication_role = origin;
  SET LOCAL ROLE authenticated;
  detail := api.ui_platform_tenant_detail_v1(a)->'tenant';
  RETURN NEXT ok((detail->>'failed_runs_7d')::integer = failure_limit - 1
    AND detail @> '{"health":"good","health_score":100}' AND detail->'health_reason_codes' = '[]',
    'one below the carried limit is still healthy without a failed-work reason');
  RESET ROLE;
  SET LOCAL session_replication_role = replica;
  INSERT INTO public.webhook_inbox (organization_id, webhook_source_id, provider_type, raw_payload, processing_status, correlation_id)
  VALUES (a, gen_random_uuid(), 'generic', '{}', 'failed', gen_random_uuid());
  SET LOCAL session_replication_role = origin;
  SET LOCAL ROLE authenticated;
  detail := api.ui_platform_tenant_detail_v1(a)->'tenant';
  attention := api.ui_platform_tenants_v1(term, p_group => 'attention');
  RETURN NEXT ok(detail @> '{"health":"attention","health_score":82,"failed_webhooks_7d":1,
    "health_dimensions":[{"key":"failed_work","score":0,"triggered":true}]}'
    AND detail->'health_reason_codes' = '["failed_work_high"]', 'the combined failures trigger at the carried limit');
  RETURN NEXT ok(attention#>>'{counts,attention}' = '1' AND attention->'tenants' = jsonb_build_array(detail),
    'the attention count, filtered page and detail agree at the limit');
  RETURN NEXT ok(pg_temp.apply_health(NULL, jsonb_set(defaults, '{dimensions,failed_work,count_limit}', to_jsonb(failure_limit + 1))),
    'platform staff can raise the inherited failure limit');
  RETURN NEXT is(api.ui_platform_tenants_v1(term, p_group => 'attention')->'tenants', '[]'::jsonb,
    'the health setting supersedes the original lifecycle threshold');
  PERFORM pg_temp.act_as(writer);
  RETURN NEXT ok(pg_temp.apply_health(a, '{"dimensions":{"failed_work":{"count_limit":1}}}'),
    'a tenant override can lower the global failure limit');
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT is(api.ui_platform_tenant_detail_v1(a)#>>'{tenant,health}', 'attention',
    'the tenant limit wins over the raised default');

  -- Simulate an old, unscorable snapshot only in this rolled-back synthetic fixture.
  RESET ROLE;
  PERFORM public.upsert_settings_value_v1('tenant_health_score_policy', 'tenant', a, patch, 1, 'Synthetic snapshot');
  SET LOCAL session_replication_role = replica;
  UPDATE public.settings SET cached_value = disabled WHERE category = 'tenant_health_score_policy' AND scope_type = 'tenant' AND scope_id = a;
  SET LOCAL session_replication_role = origin;
  SET LOCAL ROLE authenticated;
  detail := api.ui_platform_tenant_detail_v1(a)->'tenant';
  tenants := api.ui_platform_tenants_v1()->'tenants';
  RETURN NEXT ok(detail @> '{"health":"attention","health_score":null}' AND detail->'health_dimensions' = '[]'
    AND tenants @> jsonb_build_array(detail), 'A remains visible without any scorable dimensions');
  RETURN NEXT is(api.ui_platform_tenants_v1(term, p_group => 'attention')->'tenants', jsonb_build_array(detail),
    'the fallback status also drives the attention filter');
  RETURN NEXT ok(tenants @> jsonb_build_array(baseline), 'A missing a score does not change B');
  RETURN NEXT is((SELECT count(*) FROM jsonb_array_elements(tenants) t WHERE t->>'id' IN (a::text,b::text)),
    2::bigint, 'both tenants remain in the list');
  RESET ROLE;
END;
$test$;
SELECT * FROM pg_temp.health_contract();
SELECT * FROM finish();
ROLLBACK;
