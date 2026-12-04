BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL TIME ZONE 'UTC';
SELECT plan(7);

CREATE TEMP TABLE wake_readback_fixture AS
SELECT gen_random_uuid() AS org_id, gen_random_uuid() AS provider_id,
  gen_random_uuid() AS relay_id, gen_random_uuid() AS inline_id, gen_random_uuid() AS lease_token;
\set probe_run '880000-1'

INSERT INTO organizations (id, name, slug)
SELECT org_id, 'DEV outbound probe', 'dev-outbound-probe-' || :'probe_run' FROM wake_readback_fixture;
INSERT INTO providers (id, organization_id, name, provider_type)
SELECT provider_id, org_id, 'dev-outbound-probe', 'http' FROM wake_readback_fixture;
INSERT INTO outbound_calls (id, call_type, target_type, target_id, method, url, status,
  context, created_at, scheduled_at, completed_at)
SELECT j.id, 'provider_api', 'provider', f.provider_id, 'GET', 'https://example.invalid', 'completed',
  jsonb_build_object('probe_marker', 'dev-outbound-probe', 'probe_run', :'probe_run',
    'probe_lane', j.lane, 'organization_id', f.org_id),
  now() - j.age, now() - j.age, now() - interval '1 minute'
FROM wake_readback_fixture f
CROSS JOIN LATERAL (VALUES
  (f.relay_id, 'relay', interval '10 minutes'),
  (f.inline_id, 'inline', interval '10 minutes'),
  (gen_random_uuid(), 'relay', interval '2 hours')
) j(id, lane, age);

UPDATE cron_config
SET enabled = false, interval_seconds = 55, last_run_at = now() - interval '3 minutes'
WHERE worker_name = 'outbound_wake_relay';

INSERT INTO audit_table_changes (organization_id, schema_name, table_name, op, pk, row_old, row_new, created_at)
SELECT f.org_id, 'public', 'outbound_calls', 'UPDATE', jsonb_build_object('id', a.job),
  jsonb_build_object('status', a.prior_status, 'edge_lease_token', a.prior_token,
    'scheduled_at', now() - interval '10 minutes'),
  jsonb_build_object('status', a.status, 'edge_lease_token', a.token),
  now() - a.age
FROM wake_readback_fixture f
CROSS JOIN LATERAL (VALUES
  (f.relay_id, 'in_progress_edge', f.lease_token, 'completed', NULL, interval '1 minute'),
  (f.relay_id, 'pending_edge', NULL, 'in_progress_edge', f.lease_token, interval '2 minutes'),
  (f.inline_id, 'pending_edge', NULL, 'in_progress_edge', f.lease_token, interval '2 minutes')
) a(job, prior_status, prior_token, status, token, age);

-- Roll back the duplicate and the read-only setting together before checking the saved report.
SAVEPOINT readback;
INSERT INTO outbound_calls (call_type, target_type, target_id, method, url, status, context)
SELECT o.call_type, o.target_type, o.target_id, o.method, o.url, o.status, o.context
FROM outbound_calls o JOIN wake_readback_fixture f ON f.relay_id = o.id;
SET LOCAL transaction_read_only = on;
\ir ../../../scripts/deploy/dev-outbound-wake-readback.sql
ROLLBACK TO SAVEPOINT readback;
RELEASE SAVEPOINT readback;
SELECT ok(:'outbound_wake_readback_report'::jsonb @> '{"matching_jobs":2,"job":null}'
  AND :'outbound_wake_readback_report'::jsonb->'transitions' = '[]'::jsonb, 'duplicate matches emit no job evidence');

SAVEPOINT readback;
SET LOCAL transaction_read_only = on;
\ir ../../../scripts/deploy/dev-outbound-wake-readback.sql
ROLLBACK TO SAVEPOINT readback;
RELEASE SAVEPOINT readback;
SELECT is(jsonb_typeof(:'outbound_wake_readback_report'::jsonb->'scheduler'), 'object',
  'reports a scheduler object when the relay is configured');
SELECT is(:'outbound_wake_readback_report'::jsonb->'scheduler', jsonb_build_object(
  'enabled', false, 'interval_seconds', 55, 'last_run_at', now() - interval '3 minutes'
), 'reports the fixture admission stamp and cadence');
SELECT is(:'outbound_wake_readback_report'::jsonb->'matching_jobs', '1'::jsonb,
  'selects only the recent relay job for the exact probe run');
SELECT is(:'outbound_wake_readback_report'::jsonb->'job', jsonb_build_object(
  'status', 'completed', 'created_at', now() - interval '10 minutes', 'scheduled_at', now() - interval '10 minutes',
  'completed_at', now() - interval '1 minute', 'lease_expires_at', NULL, 'has_lease', false
), 'reports only the allowed job fields');
SELECT is(:'outbound_wake_readback_report'::jsonb->'transitions', jsonb_build_array(
  jsonb_build_object('created_at', now() - interval '2 minutes', 'prior_status', 'pending_edge',
    'status', 'in_progress_edge', 'prior_scheduled_at', now() - interval '10 minutes', 'had_lease', false, 'has_lease', true),
  jsonb_build_object('created_at', now() - interval '1 minute', 'prior_status', 'in_progress_edge',
    'status', 'completed', 'prior_scheduled_at', now() - interval '10 minutes', 'had_lease', true, 'has_lease', false)
), 'reports the exact job lease and completion in order without raw audit values');

\set probe_run '880000-2'
SAVEPOINT readback;
SET LOCAL transaction_read_only = on;
\ir ../../../scripts/deploy/dev-outbound-wake-readback.sql
ROLLBACK TO SAVEPOINT readback;
RELEASE SAVEPOINT readback;
SELECT ok(:'outbound_wake_readback_report'::jsonb @> '{"matching_jobs":0,"job":null}'
  AND :'outbound_wake_readback_report'::jsonb->'transitions' = '[]'::jsonb, 'a different run emits no job evidence');

SELECT * FROM finish();
ROLLBACK;
