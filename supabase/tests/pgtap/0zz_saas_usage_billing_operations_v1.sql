BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();
SET LOCAL TIME ZONE 'Asia/Riyadh';

CREATE FUNCTION pg_temp.uid(n INTEGER) RETURNS UUID LANGUAGE sql IMMUTABLE AS
  $$ SELECT ('00000000-0000-4000-8000-5aa700000' || lpad(n::text, 3, '0'))::uuid $$;
CREATE FUNCTION pg_temp.act_as(n INTEGER) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.uid(n), 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', pg_temp.uid(n)::text, true);
  SET LOCAL ROLE authenticated;
END $$;
GRANT EXECUTE ON FUNCTION pg_temp.uid(INTEGER), pg_temp.act_as(INTEGER) TO authenticated;
INSERT INTO organizations (id, name, slug) VALUES
  (pg_temp.uid(1), 'Usage A', 'usage-test-a'), (pg_temp.uid(2), 'Usage B', 'usage-test-b');
INSERT INTO users (id, organization_id, email, full_name, user_type, access_scope_type) VALUES
  (pg_temp.uid(11), pg_temp.uid(1), 'usage-a@example.test', 'Admin A', 'ops_admin', 'tenant'),
  (pg_temp.uid(12), pg_temp.uid(2), 'usage-b@example.test', 'Admin B', 'ops_admin', 'tenant'),
  (pg_temp.uid(13), pg_temp.uid(1), 'usage-f@example.test', 'Finance A', 'finance_viewer', 'tenant'),
  (pg_temp.uid(14), pg_temp.uid(1), 'usage-d@example.test', 'Driver A', 'driver', 'tenant');

SELECT is_empty($$SELECT v.value FROM lookup_values v JOIN lookup_definitions d ON d.id = v.lookup_definition_id
  WHERE d.category = 'usage_metric' AND v.status = 'active' AND NOT EXISTS (
    SELECT FROM saas_entitlement_catalog c WHERE c.operation_key = v.value AND c.unit = v.metadata->>'default_unit'
      AND c.period = 'month' AND c.is_active)$$, 'all active usage metrics have monthly catalog rows');
SELECT throws_ok($$UPDATE saas_entitlement_catalog SET period = 'unknown' WHERE operation_key = 'api.requests'$$,
  '23514', NULL, 'unknown periods fail the lookup contract');
SELECT throws_ok($$UPDATE saas_entitlement_catalog SET name_ar = ' ' WHERE operation_key = 'api.requests'$$,
  '23514', NULL, 'both labels are required');
INSERT INTO saas_entitlement_overrides (catalog_id, organization_id, enabled, multiplier)
SELECT id, org, enabled, multiplier FROM saas_entitlement_catalog
CROSS JOIN (VALUES (NULL::uuid, FALSE, 2), (pg_temp.uid(1), TRUE, 3)) t(org, enabled, multiplier)
WHERE operation_key = 'api.requests';
SELECT ok(enabled AND multiplier = 3, 'organization overrides system')
  FROM resolve_saas_entitlement_v1(pg_temp.uid(1), 'API.requests', 'api_request', 'count', 'month');
SELECT ok(NOT enabled AND multiplier = 2, 'another organization sees only the system choice')
  FROM resolve_saas_entitlement_v1(pg_temp.uid(2), 'api.requests', 'api_request', 'count', 'month');
SELECT ok(NOT has_function_privilege('authenticated', 'public.resolve_saas_entitlement_v1(uuid,text,text,text,text)', 'EXECUTE')
  AND NOT has_table_privilege('authenticated', 'public.saas_entitlement_overrides', 'SELECT'), 'catalog internals are private');
SELECT ok(NOT has_function_privilege('anon', 'api.saas_usage_history_v1(integer,jsonb,text)', 'EXECUTE'), 'no anonymous reads');

-- Use the provisioned ledger partition, fixing every instant relative to its UTC boundary.
CREATE TEMP TABLE window_start AS SELECT date_trunc('month', now(), 'UTC') AS t;
INSERT INTO usage_events (id, organization_id, metric_key, unit, quantity, occurred_at)
SELECT pg_temp.uid(n), pg_temp.uid(org), 'shipments.created', unit, amount, t + delta
FROM window_start CROSS JOIN (VALUES
  (21, 1, 'count', 2, interval '0'), (22, 1, 'count', 4, interval '0'),
  (23, 1, 'count', 8, interval '1 day'), (24, 1, 'count', 16, interval '2 days'),
  (25, 1, 'bytes', 11, interval '12 hours'), (26, 2, 'count', 99, interval '0')
) e(n, org, unit, amount, delta);
INSERT INTO saas_billing_run_receipts
  (organization_id, run_key, subscription_period_end, status, attempt_count, completed_at, last_error_detail)
SELECT pg_temp.uid(1), 'usage-test-' || n, t + n * interval '1 day', status, 1,
  CASE WHEN n = 1 THEN t + interval '1 day 30 seconds' END, 'private detail'
FROM window_start CROSS JOIN (VALUES (1, 'succeeded'), (2, 'retry'), (3, 'dead_letter')) r(n, status);
CREATE TEMP TABLE issued_invoice AS SELECT public.saas_issue_invoice_v1(pg_temp.uid(1),
  (SELECT id FROM saas_plan_versions WHERE currency = 'SAR' ORDER BY id LIMIT 1),
  'subscription', 10, now(), now() + interval '1 month', now()) AS id;
GRANT SELECT ON window_start, issued_invoice TO authenticated;
UPDATE saas_invoices SET due_at = now() WHERE id = (SELECT id FROM issued_invoice);
INSERT INTO saas_payment_dunning (organization_id, invoice_id, provider_key, state, attempt_no, next_attempt_at)
SELECT pg_temp.uid(1), id, 'synthetic', 'retrying', 1, now() + interval '1 hour' FROM issued_invoice;

SELECT pg_temp.act_as(11);
SELECT is(api.saas_billing_operations_dashboard_v1()#>>'{dunning,0,can_replay}', 'false', 'future retry is not actionable');
SELECT throws_ok('SELECT api.saas_billing_dunning_replay_v1((SELECT id FROM issued_invoice), 1)', 'P0002', NULL, 'cannot accelerate a future retry');
RESET ROLE;
SELECT is((SELECT next_attempt_at FROM saas_payment_dunning WHERE invoice_id = (SELECT id FROM issued_invoice)), now() + interval '1 hour', 'schedule preserved');
UPDATE saas_payment_dunning SET next_attempt_at = now() WHERE invoice_id = (SELECT id FROM issued_invoice);
UPDATE saas_payment_adapters SET enabled = false WHERE provider_key = 'synthetic';
SELECT pg_temp.act_as(11);
SELECT is(api.saas_billing_operations_dashboard_v1()#>>'{dunning,0,can_replay}', 'false', 'disabled adapter hides replay');
SELECT throws_ok('SELECT api.saas_billing_dunning_replay_v1((SELECT id FROM issued_invoice), 1)', 'P0002', NULL, 'disabled adapter blocks replay');
RESET ROLE;
UPDATE saas_payment_adapters SET enabled = true, max_retries = 1 WHERE provider_key = 'synthetic';
SELECT pg_temp.act_as(11);
SELECT is(api.saas_billing_operations_dashboard_v1()#>>'{dunning,0,can_replay}', 'false', 'lowered retry cap hides the existing policy step');
SELECT throws_ok('SELECT api.saas_billing_dunning_replay_v1((SELECT id FROM issued_invoice), 1)', 'P0002', NULL, 'attempt cap exhausted');
RESET ROLE;
UPDATE saas_payment_adapters SET max_retries = 3 WHERE provider_key = 'synthetic';
UPDATE saas_payment_dunning SET grace_until = now() + interval '1 day' WHERE invoice_id = (SELECT id FROM issued_invoice);
SELECT pg_temp.act_as(11);
SELECT throws_ok('SELECT api.saas_billing_dunning_replay_v1((SELECT id FROM issued_invoice), 1)', 'P0002', NULL, 'grace blocks even a retrying row');
RESET ROLE;
UPDATE saas_payment_dunning SET state = 'suspended', grace_until = NULL WHERE invoice_id = (SELECT id FROM issued_invoice);
SELECT pg_temp.act_as(11);
SELECT is(api.saas_billing_operations_dashboard_v1()#>>'{dunning,0,can_replay}', 'false', 'suspended is terminal even with a due timestamp');
SELECT throws_ok('SELECT api.saas_billing_dunning_replay_v1((SELECT id FROM issued_invoice), 1)', 'P0002', NULL, 'cannot restart terminal collection');
RESET ROLE;
UPDATE saas_payment_dunning SET state = 'retrying' WHERE invoice_id = (SELECT id FROM issued_invoice);
UPDATE saas_invoices SET due_at = now() + interval '1 day' WHERE id = (SELECT id FROM issued_invoice);
SELECT pg_temp.act_as(11);
SELECT throws_ok('SELECT api.saas_billing_dunning_replay_v1((SELECT id FROM issued_invoice), 1)', 'P0002', NULL, 'future invoice blocks replay');
RESET ROLE;
UPDATE saas_invoices SET due_at = now() WHERE id = (SELECT id FROM issued_invoice);
SELECT pg_temp.act_as(14);
SELECT throws_ok('SELECT api.saas_usage_history_v1()', '42501', NULL, 'driver cannot read usage');
SELECT throws_ok('SELECT api.saas_usage_projection_v1()', '42501', NULL, 'driver cannot forecast');
SELECT throws_ok('SELECT api.saas_billing_operations_dashboard_v1()', '42501', NULL, 'driver cannot see receipts');
SELECT pg_temp.act_as(12);
SELECT is(api.saas_usage_history_v1()->'rows'->0->>'id', pg_temp.uid(26)::text, 'only own ledger');
SELECT is(api.saas_billing_operations_dashboard_v1()->'renewals', '[]'::jsonb, 'no foreign receipts');
SELECT is(api.saas_billing_operations_dashboard_v1()->'dunning', '[]'::jsonb, 'no foreign payment state');
SELECT throws_ok('SELECT api.saas_billing_dunning_replay_v1((SELECT id FROM issued_invoice), 1)', 'P0002', NULL, 'no foreign replay');
SELECT pg_temp.act_as(13);
SELECT is(api.saas_billing_operations_dashboard_v1()#>>'{dunning,0,can_replay}', 'false', 'readers see no action on a due retry');
SELECT throws_ok('SELECT api.saas_billing_dunning_replay_v1((SELECT id FROM issued_invoice), 1)', '42501', NULL, 'readers cannot replay');
SELECT pg_temp.act_as(11);
SELECT throws_ok($$SELECT api.saas_usage_history_v1(1, '{"id":"bad"}')$$, '22023', 'usage_cursor_invalid', 'invalid id');
SELECT throws_ok($$SELECT api.saas_usage_history_v1(1, jsonb_build_object('id', pg_temp.uid(22)))$$, '22023', 'usage_cursor_invalid', 'missing time');
SELECT throws_ok($$SELECT api.saas_usage_history_v1(1, jsonb_build_object('occurred_at', now()))$$, '22023', 'usage_cursor_invalid', 'missing id');
CREATE TEMP TABLE page AS SELECT api.saas_usage_history_v1(4) AS first_page;
SELECT is(first_page#>>'{cursor,id}', pg_temp.uid(22)::text, 'tie breaks on descending id') FROM page;
SELECT is(api.saas_usage_history_v1(4, first_page->'cursor')#>>'{rows,0,id}', pg_temp.uid(21)::text, 'continuation skips no tie') FROM page;
SELECT is(api.saas_usage_history_v1(4, first_page->'cursor')->'cursor', 'null'::jsonb, 'final page has no cursor') FROM page;
SELECT is(api.saas_usage_projection_v1(t, t + interval '2 days', t)->'rows', '[]'::jsonb, 'no elapsed time') FROM window_start;
SELECT is((api.saas_usage_projection_v1(t, t + interval '2 days', t + interval '1 day')#>>'{rows,1,projected_quantity}')::numeric,
  12::numeric, 'UTC halfway doubles only own count units before cutoff') FROM window_start;
SELECT is((api.saas_usage_projection_v1(t, t + interval '2 days', t + interval '1 day')#>>'{rows,0,projected_quantity}')::numeric,
  22::numeric, 'bytes for the same metric are projected separately') FROM window_start;
SELECT is((api.saas_usage_projection_v1(t, t + interval '2 days', t + interval '3 days')#>>'{rows,1,projected_quantity}')::numeric,
  14::numeric, 'completed period excludes end and returns actual') FROM window_start;
SELECT is((api.saas_usage_projection_v1('2024-02-01T00:00:00Z', NULL, '2024-02-01T00:00:00Z')->>'period_end')::timestamptz,
  '2024-03-01T00:00:00Z'::timestamptz, 'leap month ends at UTC midnight');
SELECT throws_ok($$SELECT api.saas_usage_projection_v1(now(), now(), now())$$, '22023', 'usage_period_invalid', 'zero duration rejected');
SELECT is(api.saas_billing_operations_dashboard_v1()->'metrics',
  '{"runs":3,"succeeded":1,"retry":1,"dead_letter":1,"p95_delay_seconds":30}'::jsonb, 'real receipt outcomes and lag');
SELECT ok(api.saas_billing_operations_dashboard_v1()::text NOT LIKE '%private detail%', 'private errors stay internal');
SELECT is(api.saas_billing_operations_dashboard_v1()#>>'{dunning,0,can_replay}', 'true', 'retry becomes actionable at the due instant');
SELECT throws_ok('SELECT api.saas_billing_dunning_replay_v1((SELECT id FROM issued_invoice), 0)', 'P0002', NULL, 'stale retry rejected');
SELECT is(api.saas_billing_dunning_replay_v1((SELECT id FROM issued_invoice), 1)->>'state', 'due', 'release retry for the worker');
SELECT throws_ok('SELECT api.saas_billing_dunning_replay_v1((SELECT id FROM issued_invoice), 1)', 'P0002', NULL, 'cannot release twice');
RESET ROLE;
SELECT is((SELECT attempt_no::int FROM saas_payment_dunning WHERE invoice_id = (SELECT id FROM issued_invoice)), 1, 'only worker increments attempt');
SELECT is(saas_payment_dunning_tick_v1(now()), 1, 'the existing scheduler consumes the queued attempt');
SELECT is(saas_payment_dunning_tick_v1(now()), 0, 'a second tick cannot consume it twice');
SELECT ok((SELECT state = 'retrying' AND attempt_no = 2 AND next_attempt_at = now() + interval '6 hours'
  FROM saas_payment_dunning WHERE invoice_id = (SELECT id FROM issued_invoice)), 'the adapter policy controls the next retry');
UPDATE saas_payment_dunning SET next_attempt_at = now() WHERE invoice_id = (SELECT id FROM issued_invoice);
UPDATE saas_invoices SET status = 'paid', paid_at = now() WHERE id = (SELECT id FROM issued_invoice);
SELECT pg_temp.act_as(11);
SELECT is(api.saas_billing_operations_dashboard_v1()->'dunning', '[]'::jsonb, 'paid invoice hidden even with outstanding retry');
SELECT throws_ok('SELECT api.saas_billing_dunning_replay_v1((SELECT id FROM issued_invoice), 2)', 'P0002', NULL, 'paid invoice blocks due retry');
RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
