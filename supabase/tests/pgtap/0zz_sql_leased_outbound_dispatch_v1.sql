BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(17);
SELECT public.create_next_partitions();

CREATE TEMP TABLE sql_dispatch_fixture AS SELECT
  concat('https', '://', gen_random_uuid(), '.', 'invalid', '/leased-sql') AS url,
  jsonb_build_object('accept', 'application/json', 'x-request-id', 'fixture') AS headers,
  jsonb_build_object('fixture', true) AS body;
CREATE TEMP TABLE sql_dispatch_receipts (lane text, receipt jsonb);
GRANT SELECT ON sql_dispatch_fixture TO service_role;
GRANT INSERT ON sql_dispatch_receipts TO service_role;

-- The wrapper contracts previously exposed an Edge envelope only when this policy was enabled.
UPDATE public.settings SET cached_value = jsonb_set(cached_value, '{enabled}', 'false')
WHERE category = 'edge_dispatch_policy' AND scope_type = 'global' AND scope_id IS NULL;
UPDATE public.outbound_calls SET scheduled_at = now() + interval '1 day'
WHERE status IN ('pending', 'pending_edge', 'failed') AND scheduled_at <= now();

SET LOCAL ROLE service_role;
INSERT INTO sql_dispatch_receipts
SELECT 'call', public.call_api(url, 'PATCH', headers, body, 2) FROM sql_dispatch_fixture
UNION ALL
SELECT 'wait', public.call_api_wait(url, 'PUT', headers, body, 3, 4) FROM sql_dispatch_fixture;
SELECT throws_ok(format('SELECT public.dispatch_api_request_v1(%L)', concat('comms', '://', 'fixture')),
  '22023', 'outbound_url_invalid', 'standalone SQL dispatch refuses an unrendered destination');
SELECT throws_ok(format('SELECT public.dispatch_api_request_v1(%L)', url || '?token=' || gen_random_uuid()),
  '22023', 'outbound_url_invalid', 'standalone SQL dispatch refuses a credential-bearing destination')
FROM sql_dispatch_fixture;
RESET ROLE;

SELECT ok(receipt @> '{"status":202,"completed":false,"headers":{}}'::jsonb
  AND (receipt->>'request_id')::bigint < 0
  AND receipt#>'{body,request_id}' = receipt->'request_id'
  AND receipt#>>'{body,poll_sql}' = format('SELECT * FROM check_async_response(%s);', receipt->>'request_id')
  AND receipt ?& ARRAY['latency_ms','poll_iterations']
  AND (CASE lane WHEN 'wait' THEN receipt @> '{"wait_seconds":4,"wait_poll_iterations":1}'::jsonb
         ELSE NOT (receipt ? 'wait_seconds') END),
  lane || ' preserves the pending receipt with the project-owned request ID')
FROM sql_dispatch_receipts ORDER BY lane;

SELECT is(count(*), 2::bigint, 'a blocked wake leaves both requests durably queued without sending')
FROM public.outbound_calls o JOIN sql_dispatch_receipts r ON o.sql_request_id = (r.receipt->>'request_id')::bigint
WHERE o.status = 'pending_edge' AND o.edge_lease_token IS NULL
  AND NOT (o.context ? 'async_request_id') AND o.max_retries = 1;
SELECT ok(to_regnamespace('net') IS NULL AND NOT EXISTS (
  SELECT FROM public.outbound_calls o
  WHERE o.url=f.url AND NOT EXISTS (
    SELECT FROM sql_dispatch_receipts r WHERE o.sql_request_id = (r.receipt->>'request_id')::bigint
  )
), 'the wrappers add no requests except the two leased jobs') FROM sql_dispatch_fixture f;

SELECT is(count(*), 0::bigint, 'the SQL worker cannot claim the leased requests')
FROM public.claim_pending_jobs(10) c JOIN public.outbound_calls o ON c.job_id = o.id
JOIN sql_dispatch_receipts r ON o.sql_request_id = (r.receipt->>'request_id')::bigint;

CREATE TEMP TABLE sql_dispatch_jobs AS
SELECT o.id, r.lane, o.sql_request_id AS request_id, f.url, f.headers, f.body
FROM public.outbound_calls o JOIN sql_dispatch_receipts r ON o.sql_request_id = (r.receipt->>'request_id')::bigint
CROSS JOIN sql_dispatch_fixture f;
CREATE TEMP TABLE sql_dispatch_leases (job_id uuid, lease_token uuid);
CREATE TEMP TABLE sql_dispatch_edge_results (name text, result jsonb);
GRANT SELECT ON sql_dispatch_jobs TO edge_api_caller_role;
GRANT SELECT, INSERT ON sql_dispatch_leases TO edge_api_caller_role;
GRANT INSERT ON sql_dispatch_edge_results TO edge_api_caller_role;

SELECT public.upsert_settings_value_v1('edge_dispatch_policy', 'global', NULL,
  jsonb_build_object('enabled', true, 'endpoint_url', replace(url, '/leased-sql', '/functions/v1/api-caller')),
  1, 'Synthetic leased SQL dispatch fixture')
FROM sql_dispatch_fixture;
UPDATE public.cron_config SET enabled = true, last_run_at = NULL WHERE worker_name = 'outbound_wake_relay';

SET LOCAL ROLE edge_api_caller_role;
INSERT INTO sql_dispatch_edge_results VALUES ('admission', to_jsonb(api.try_start_outbound_wake_v1()));
INSERT INTO sql_dispatch_leases SELECT * FROM api.claim_pending_edge_job_ids_v1(1);
INSERT INTO sql_dispatch_leases SELECT * FROM api.claim_pending_edge_job_ids_v1(1);
RESET ROLE;
SELECT is(result, 'true'::jsonb, 'the scheduled relay admits the queued jobs')
FROM sql_dispatch_edge_results WHERE name = 'admission';
SELECT is((SELECT array_agg(job_id ORDER BY job_id) FROM sql_dispatch_leases WHERE lease_token IS NOT NULL),
  (SELECT array_agg(id ORDER BY id) FROM sql_dispatch_jobs), 'the Edge role leases both exact jobs');

SET LOCAL ROLE edge_api_caller_role;
INSERT INTO sql_dispatch_edge_results
SELECT j.lane, api.get_claimed_edge_job_call_spec_v1(l.job_id, l.lease_token)
FROM sql_dispatch_leases l JOIN sql_dispatch_jobs j ON j.id = l.job_id;
INSERT INTO sql_dispatch_edge_results
SELECT 'egress', api.resolve_effective_outbound_egress_policy_v1(l.job_id)
FROM sql_dispatch_leases l JOIN sql_dispatch_jobs j ON j.id = l.job_id WHERE j.lane = 'call';
SELECT api.mark_claimed_edge_job_success_v1(l.job_id, l.lease_token, 201, '{"content-type":"application/json"}',
  '{"worker":"complete"}', 1)
FROM sql_dispatch_leases l JOIN sql_dispatch_jobs j ON j.id = l.job_id WHERE j.lane = 'call';
SELECT api.mark_claimed_edge_job_failure_v1(l.job_id, l.lease_token, 503, '{"content-type":"application/json"}',
  '{"worker":"failed"}', 'fixture_failure', 1)
FROM sql_dispatch_leases l JOIN sql_dispatch_jobs j ON j.id = l.job_id WHERE j.lane = 'wait';
RESET ROLE;

SELECT is(r.result,
  jsonb_build_object('url', j.url, 'method', CASE j.lane WHEN 'call' THEN 'PATCH' ELSE 'PUT' END,
    'headers', j.headers, 'body', j.body, 'timeout_seconds', CASE j.lane WHEN 'call' THEN 2 ELSE 3 END),
  j.lane || ' resolves the exact credential-free spec under its lease')
FROM sql_dispatch_edge_results r JOIN sql_dispatch_jobs j ON r.name = j.lane ORDER BY j.lane;
SELECT ok(result @> '{"enforce":true}'::jsonb, 'standalone SQL work still resolves the guarded egress policy')
FROM sql_dispatch_edge_results WHERE name = 'egress';

GRANT SELECT ON sql_dispatch_jobs TO service_role;
SET LOCAL ROLE service_role;
SELECT is(public.check_async_response(request_id),
  '{"completed":true,"status":201,"headers":{"content-type":"application/json"},"body":{"worker":"complete"}}'::jsonb,
  'a successful leased result preserves the polling receipt shape')
FROM sql_dispatch_jobs WHERE lane = 'call';
SELECT is(public.check_async_response(request_id),
  '{"completed":true,"status":503,"headers":{"content-type":"application/json"},"body":{"worker":"failed"}}'::jsonb,
  'a failed leased result settles the receipt without retrying the request')
FROM sql_dispatch_jobs WHERE lane = 'wait';
RESET ROLE;

SELECT ok(o.status IN ('completed', 'permanently_failed') AND o.lease_expires_at IS NULL AND o.edge_lease_token IS NULL,
  j.lane || ' is terminal and has no lease')
FROM sql_dispatch_jobs j JOIN public.outbound_calls o ON o.id = j.id ORDER BY j.lane;

SELECT ok(NOT EXISTS (
  SELECT FROM unnest(ARRAY['anon','authenticated','ui_rpc_executor','edge_api_caller_role']) AS r(role)
  WHERE has_function_privilege(role, 'public.dispatch_api_request_v1(text,text,jsonb,jsonb,integer)', 'EXECUTE')
     OR has_function_privilege(role, 'public.check_async_response(bigint)', 'EXECUTE')
), 'caller and worker identities cannot use the standalone dispatch or polling functions');

SELECT * FROM finish();
ROLLBACK;
