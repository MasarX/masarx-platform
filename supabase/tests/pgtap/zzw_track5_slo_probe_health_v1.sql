BEGIN;
SELECT plan(17);

SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.ops_probe_samples'::regclass), 'samples use RLS');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.ops_slo_alert_events'::regclass), 'events use RLS');
SELECT ok(NOT has_table_privilege('authenticated', 'public.ops_probe_samples', 'INSERT')
      AND NOT has_table_privilege('anon', 'public.ops_slo_alert_events', 'SELECT'), 'no client access');
SELECT ok(NOT has_function_privilege('authenticated', 'public.evaluate_service_slo_burn_rate(jsonb,timestamptz)', 'EXECUTE')
      AND has_function_privilege('service_role', 'public.evaluate_service_slo_burn_rate(jsonb,timestamptz)', 'EXECUTE'),
      'only service workers may evaluate');
SELECT throws_ok('DELETE FROM public.ops_probe_samples', 'P0001', 'ops probe records are append-only', 'samples cannot be deleted');
SELECT throws_ok('UPDATE public.ops_slo_alert_events SET state = ''ok''', 'P0001', 'ops probe records are append-only', 'events cannot change');

-- Compress time to one minute per slot. The fast rule needs 2/4 and 1/1 failures,
-- the slow rule needs 2/8 and 1/2. Include a service with the opposite outcome.
CREATE FUNCTION pg_temp.evaluate_at(t integer) RETURNS void LANGUAGE sql AS $$
  SELECT public.evaluate_service_slo_burn_rate('[{
    "id":"tap-slo","availability_slo_pct":99,"uptime_check_interval_s":60,
    "burn_rate_alerts":{
      "fast_page":{"burn_rate":50,"long_window_minutes":4,"short_window_minutes":1},
      "slow_ticket":{"burn_rate":25,"long_window_minutes":8,"short_window_minutes":2}
    }
  }]'::jsonb, to_timestamp(t * 60));
$$;
SET LOCAL ROLE service_role;
INSERT INTO public.ops_probe_samples(service_id, sampled_at, success)
SELECT 'tap-slo', to_timestamp(t * 60), t NOT IN (4, 6, 7, 8, 9) FROM generate_series(1, 9) t;
INSERT INTO public.ops_probe_samples(service_id, sampled_at, success)
SELECT 'tap-other', to_timestamp(t * 60), true FROM generate_series(1, 15) t;
RESET ROLE;
CREATE TEMP VIEW tap_events AS SELECT * FROM public.ops_slo_alert_events WHERE service_id = 'tap-slo';

SELECT pg_temp.evaluate_at(4);
SELECT is((SELECT count(*) FROM tap_events), 0::bigint, 'bad short window alone cannot fire');
SELECT pg_temp.evaluate_at(6);
SELECT is((SELECT alert_kind FROM tap_events), 'fast_page', 'fast fires at threshold while slow has insufficient history');
SELECT is((SELECT burn_rate FROM tap_events), 50::numeric, 'future samples and start boundary excluded');
SELECT is((SELECT short_burn_rate FROM tap_events), 100::numeric, 'short window evaluated separately');
SELECT pg_temp.evaluate_at(8);
SELECT pg_temp.evaluate_at(8);
SELECT pg_temp.evaluate_at(9);
SELECT is((SELECT count(*) FROM tap_events WHERE event_type = 'fire'), 2::bigint, 'one fire per rule across repeated and adjacent ticks');
SELECT is((SELECT long_samples FROM tap_events WHERE alert_kind = 'slow_ticket'), 8, 'slow rule uses full long window');
SELECT pg_temp.evaluate_at(11);
SELECT is((SELECT count(*) FROM tap_events), 2::bigint, 'stale telemetry cannot recover either rule');

INSERT INTO public.ops_probe_samples(service_id, sampled_at, success)
SELECT 'tap-slo', to_timestamp(t * 60), true FROM generate_series(11, 18) t;
INSERT INTO public.ops_probe_samples(service_id, sampled_at, success) VALUES ('tap-slo', to_timestamp(601), true);
SELECT pg_temp.evaluate_at(11);
SELECT is((SELECT count(*) FROM tap_events), 2::bigint, 'off-cadence row cannot mask a missing slot');
INSERT INTO public.ops_probe_samples(service_id, sampled_at, success) VALUES ('tap-slo', to_timestamp(600), true);
SELECT pg_temp.evaluate_at(11);
SELECT is((SELECT count(*) FROM tap_events WHERE event_type = 'recovery'), 2::bigint, 'healthy short windows recover despite long burn');
SELECT pg_temp.evaluate_at(18);
SELECT is((SELECT count(*) FROM tap_events), 4::bigint, 'no repeated recoveries');
SELECT throws_ok($$INSERT INTO public.ops_probe_samples(service_id, sampled_at, success)
  VALUES ('tap-slo', to_timestamp(600), false)$$, '23505', NULL, 'one observation per service and slot');

SELECT * FROM finish();
ROLLBACK;
