-- pgTAP: Track 5 metric rollup P0 authorization and alert dedupe contracts.
BEGIN;
SET LOCAL search_path TO pg_catalog, public, extensions, pgtap, pg_temp;
SELECT plan(18);

DO $$
DECLARE
  v_org uuid := '00000000-0000-0000-0000-00000000f5a1';
  v_other_org uuid := '00000000-0000-0000-0000-00000000f5a2';
  v_ops uuid := '00000000-0000-0000-0000-00000000f5b1';
  v_denied uuid := '00000000-0000-0000-0000-00000000f5b2';
  v_platform uuid := '00000000-0000-0000-0000-00000000f5b3';
BEGIN
  EXECUTE 'SET LOCAL ROLE postgres';
  INSERT INTO public.organizations (id, name, slug, billing_status)
  VALUES
    (v_org, 'Metric Rollup P0 Org', 'metric-rollup-p0-org', 'active'),
    (v_other_org, 'Metric Rollup P0 Other Org', 'metric-rollup-p0-other-org', 'active')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.users (
    id, organization_id, email, full_name, user_type, status,
    access_scope_type, access_scope_id
  )
  VALUES
    (v_ops, v_org, 'metric-rollup-p0-ops@example.test', 'Metric Rollup Ops', 'ops_admin', 'active', 'tenant', NULL),
    (v_denied, v_org, 'metric-rollup-p0-denied@example.test', 'Metric Rollup Denied', 'client_admin', 'active', 'tenant', NULL),
    (v_platform, v_org, 'metric-rollup-p0-platform@example.test', 'Metric Rollup Platform', 'super_admin', 'active', 'platform', NULL);

  INSERT INTO public.ops_metric_rollup_config
    (organization_id, metric_key, window_seconds, warn_threshold, critical_threshold, threshold_field)
  VALUES (NULL, 'noisy_test_metric', 600, 1, 5, 'max_value'),
         (v_org, 'noisy_test_metric', 300, 10, 20, 'max_value');
  INSERT INTO public.ops_metric_observations (organization_id, metric_key, value, dimensions, source)
  VALUES (v_org, 'noisy_test_metric', 25, '{"resource_key":"resource-a"}', 'pgtap'),
         (v_org, 'noisy_test_metric', 12, '{"resource_key":"resource-b"}', 'pgtap'),
         (v_other_org, 'noisy_test_metric', 12, '{"resource_key":"resource-b"}', 'pgtap');

  PERFORM set_config('test.track5_other_org', v_other_org::text, true);
  PERFORM set_config('test.track5_metric_org', v_org::text, true);
  PERFORM set_config('test.track5_metric_ops', v_ops::text, true);
  PERFORM set_config('test.track5_metric_denied', v_denied::text, true);
  PERFORM set_config('test.track5_metric_platform', v_platform::text, true);
  EXECUTE 'RESET ROLE';
END $$;

SET LOCAL ROLE service_role;
SELECT throws_ok($$SELECT api.record_ops_metric_observation_v1('request_latency', 1, NULL, 'ok', '{"email":"x"}')$$,
  '23514', NULL, 'rejects arbitrary dimensions');
SELECT throws_ok($$SELECT public.record_ops_metric_observation_v1('request_latency', 1, NULL, 'ok',
  jsonb_build_object('resource_key', repeat('a',129)))$$, '23514', NULL, 'rejects oversized resource keys');
SELECT ok(api.record_ops_metric_observation_v1('request_latency', 1, NULL, 'ok', '{"resource_key":"users.active"}') IS NOT NULL,
  'service can record a bounded resource');
SELECT lives_ok($$SELECT public.run_ops_metric_rollup_worker_v1()$$, 'worker rolls up the noisy-neighbor fixtures');
SELECT lives_ok($$SELECT public.run_ops_metric_rollup_worker_v1()$$, 'repeating the worker is idempotent');
RESET ROLE;

SELECT set_config('request.jwt.claim.sub', current_setting('test.track5_metric_denied'), true);
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', current_setting('test.track5_metric_denied'), 'role', 'authenticated')::text, true);
SET LOCAL ROLE authenticated;
SELECT throws_ok(
  $$SELECT count(*) FROM public.get_ops_metric_owner_rollups_v1(NULL, NULL, 60)$$,
  '42501', NULL,
  'tenant user without observability.read is denied by the owner RPC'
);
SELECT throws_ok(
  $$SELECT count(*) FROM api.get_ops_metric_owner_rollups_v1(NULL, NULL, 60)$$,
  '42501', NULL,
  'tenant user without observability.read is denied by the API wrapper'
);
RESET ROLE;

SELECT set_config('request.jwt.claim.sub', current_setting('test.track5_metric_ops'), true);
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', current_setting('test.track5_metric_ops'), 'role', 'authenticated')::text, true);
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.record_ops_metric_observation_v1('request_latency', 1)$$,
  '42501', NULL, 'authorized readers cannot write through the API');
SELECT throws_ok($$SELECT public.record_ops_metric_observation_v1('request_latency', 1)$$,
  '42501', NULL, 'authorized readers cannot write directly');
SELECT results_eq(
  $$SELECT resource_key, alert_severity FROM public.get_ops_metric_owner_rollups_v1('noisy_test_metric') ORDER BY 1$$,
  $$VALUES ('resource-a','critical'), ('resource-b','warning')$$, 'tenant sees only its own resource alerts at its thresholds');
SELECT is_empty(
  $$SELECT * FROM api.get_ops_metric_owner_rollups_v1('noisy_test_metric', current_setting('test.track5_other_org')::uuid)$$,
  'tenant cannot request another organization');
SELECT results_eq(
  $$SELECT resource_key, sample_count FROM api.get_ops_metric_owner_rollups_v1('noisy_test_metric') ORDER BY 1$$,
  $$VALUES ('resource-a',1), ('resource-b',1)$$, 'API returns one latest rollup per tenant resource');
RESET ROLE;

SELECT set_config('request.jwt.claim.sub', current_setting('test.track5_metric_platform'), true);
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', current_setting('test.track5_metric_platform'), 'role', 'authenticated')::text, true);
SET LOCAL ROLE authenticated;
SELECT results_eq(
  $$SELECT resource_key, alert_severity FROM api.get_ops_metric_owner_rollups_v1('noisy_test_metric', current_setting('test.track5_other_org')::uuid)$$,
  $$VALUES ('resource-b','critical')$$, 'platform can select the tenant inheriting global thresholds');
RESET ROLE;

SELECT is((SELECT count(*) FROM public.ops_metric_rollups WHERE metric_key = 'noisy_test_metric'), 3::bigint,
  'tenant settings replace global windows without duplicate rollups');
SELECT is(
  (SELECT count(*)::integer FROM public.ops_metric_alerts
   WHERE organization_id = current_setting('test.track5_metric_org')::uuid
     AND metric_key = 'noisy_test_metric'),
  2,
  'same-minute resource dimensions retain two independent alerts'
);
SELECT is(
  (SELECT severity FROM public.ops_metric_alerts
   WHERE organization_id = current_setting('test.track5_metric_org')::uuid
     AND metric_key = 'noisy_test_metric'
     AND dedupe_key LIKE '%resource-a%'
   LIMIT 1),
  'critical',
  'resource-a retains its critical severity'
);
SELECT is(
  (SELECT severity FROM public.ops_metric_alerts
   WHERE organization_id = current_setting('test.track5_metric_org')::uuid
     AND metric_key = 'noisy_test_metric'
     AND dedupe_key LIKE '%resource-b%'
   LIMIT 1),
  'warning',
  'resource-b retains its warning severity'
);
SELECT is(
  (SELECT count(DISTINCT dedupe_key)::integer FROM public.ops_metric_alerts
   WHERE organization_id = current_setting('test.track5_metric_org')::uuid
     AND metric_key = 'noisy_test_metric'),
  2,
  'resource dimensions are part of the alert dedupe identity'
);

SELECT * FROM finish();
ROLLBACK;
