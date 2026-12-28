-- Test Suite: Outbound Worker behaviour

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

-- Increase statement timeout to avoid cancellation in cloud during worker execution
SET LOCAL statement_timeout TO '120s';

SELECT plan(22);

SELECT has_role('edge_api_caller_role');
SELECT ok(
    NOT has_function_privilege('edge_api_caller_role', 'public.log_api_call_event(uuid,jsonb,jsonb,int,int,text)', 'EXECUTE'),
    'edge_api_caller_role cannot execute public.log_api_call_event'
);
SELECT ok(
    NOT has_function_privilege('edge_api_caller_role', 'api.log_api_call_event(uuid,jsonb,jsonb,int,int,text)', 'EXECUTE'),
    'edge_api_caller_role cannot execute api.log_api_call_event'
);
SELECT ok(
    NOT has_function_privilege('anon', 'public.log_api_call_event(uuid,jsonb,jsonb,int,int,text)', 'EXECUTE'),
    'anon cannot execute public.log_api_call_event'
);
SELECT ok(
    NOT has_function_privilege('anon', 'api.log_api_call_event(uuid,jsonb,jsonb,int,int,text)', 'EXECUTE'),
    'anon cannot execute api.log_api_call_event'
);
SELECT ok(
    NOT has_function_privilege('authenticated', 'public.log_api_call_event(uuid,jsonb,jsonb,int,int,text)', 'EXECUTE'),
    'authenticated cannot execute public.log_api_call_event'
);
SELECT ok(
    NOT has_function_privilege('authenticated', 'api.log_api_call_event(uuid,jsonb,jsonb,int,int,text)', 'EXECUTE'),
    'authenticated cannot execute api.log_api_call_event'
);

-- Reset throttle so worker can run immediately
UPDATE cron_config SET last_run_at = NULL WHERE worker_name = 'outbound_worker';

SELECT is(
    (SELECT (run_outbound_worker())->>'status'),
    'completed',
    'Outbound worker executes successfully with empty queue'
);

-- Set up a pending outbound call (the request can remain pending until the Edge worker has leased it)
-- This fixture owns client/sender setup itself. Defer the organization insert
-- bootstrap until that source-binding context exists, then run the canonical
-- onboarding bootstrap explicitly.
SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO organizations (id, name, slug)
VALUES ('aaaaaaaa-0000-0000-0000-000000000001', 'Outbound Org', 'outbound-org')
ON CONFLICT (id) DO NOTHING;
SELECT set_config('app.organization_onboarding_source', '', true);

INSERT INTO clients (id, organization_id, name, slug, status)
VALUES (
  'ffffffff-0000-0000-0000-000000000020',
  'aaaaaaaa-0000-0000-0000-000000000001',
  'Outbound Worker Fixture Client',
  'outbound-worker-fixture-client',
  'active'
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO senders (id, client_id, name, brand_name, auto_provisioned, auto_recreate, status)
VALUES (
  'ffffffff-0000-0000-0000-000000000021',
  'ffffffff-0000-0000-0000-000000000020',
  'Outbound Worker Fixture Sender',
  'Outbound Worker Fixture Sender',
  false,
  true,
  'active'
)
ON CONFLICT (id) DO NOTHING;

SELECT public.bootstrap_tenant_onboarding_v1(
  'aaaaaaaa-0000-0000-0000-000000000001',
  'pgtap:outbound-worker-fixture-bootstrap'
);

INSERT INTO providers (id, organization_id, name, provider_type)
VALUES (
    'ffffffff-0000-0000-0000-000000000001',
    'aaaaaaaa-0000-0000-0000-000000000001',
    'Outbound Test Provider',
    'http'
)
ON CONFLICT (id) DO NOTHING;

-- Seed a workflow run/step so outbound_calls inserts satisfy engine guards.
SELECT set_config('app.workflow_run_id', 'ffffffff-0000-0000-0000-000000000100', true);
INSERT INTO workflow_templates (id, name, description, version, status, scope_type)
VALUES (
  'ffffffff-0000-0000-0000-000000000102',
  'pgtap_outbound_worker_template',
  'pgTAP outbound worker guard context',
  1,
  'active',
  'global'
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO workflow_template_steps (
  id,
  workflow_template_id,
  sequence_order,
  operation_name,
  transition_condition,
  handler_key,
  handler_version,
  enabled
)
VALUES (
  'ffffffff-0000-0000-0000-000000000103',
  'ffffffff-0000-0000-0000-000000000102',
  1,
  'workflow_control',
  'always',
  'workflow_control',
  'v1',
  TRUE
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO workflow_runs (
  id,
  workflow_template_id,
  workflow_template_version,
  entry_point,
  workflow_status,
  context
)
VALUES (
  'ffffffff-0000-0000-0000-000000000100',
  'ffffffff-0000-0000-0000-000000000102',
  (SELECT version FROM workflow_templates WHERE id = 'ffffffff-0000-0000-0000-000000000102'),
  'test',
  'pending',
  '{}'::jsonb
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO workflow_run_steps (
  id,
  workflow_run_id,
  workflow_template_step_id,
  sequence_order,
  step_status,
  operation_name,
  handler_key,
  handler_version,
  max_retries,
  enqueued_at,
  created_at,
  updated_at
)
VALUES (
  'ffffffff-0000-0000-0000-000000000101',
  'ffffffff-0000-0000-0000-000000000100',
  'ffffffff-0000-0000-0000-000000000103',
  1,
  'pending',
  'workflow_control',
  'workflow_control',
  'v1',
  1,
  now(),
  now(),
  now()
)
ON CONFLICT (id) DO NOTHING;

SELECT set_config('app.workflow_run_step_id', 'ffffffff-0000-0000-0000-000000000101', true);
SELECT set_config('platform.workflow_engine', '1', true);
SELECT set_config('platform.workflow_run_step_id', 'ffffffff-0000-0000-0000-000000000101', true);

INSERT INTO outbound_calls (
    id,
    call_type,
    target_type,
    target_id,
    method,
    url,
    headers,
    body,
    status,
    priority,
    retry_count,
    max_retries,
    scheduled_at,
    created_at,
    workflow_run_step_id
) VALUES (
    'ffffffff-0000-0000-0000-000000000002',
    'provider_api',
    'provider',
    'ffffffff-0000-0000-0000-000000000001',
    'POST',
    'https://example.test/api',
    '{"Content-Type": "application/json"}'::jsonb,
    '{"payload": true}'::jsonb,
    'pending',
    100,
    0,
    2,
    now(),
    now(),
    'ffffffff-0000-0000-0000-000000000101'
) ON CONFLICT (id) DO NOTHING;

-- Isolate the due credential-free fixture from other runnable jobs.
UPDATE outbound_calls SET scheduled_at = now() + interval '100 years'
WHERE id <> 'ffffffff-0000-0000-0000-000000000002' AND status IN ('pending', 'pending_edge', 'failed')
  AND scheduled_at <= now();
UPDATE cron_config SET last_run_at = NULL WHERE worker_name = 'outbound_worker';
CREATE TEMP TABLE pgtap_outbound_worker_result AS SELECT run_outbound_worker() AS result;
SELECT ok(
    (SELECT result->>'status' = 'completed' AND result->>'items_processed' = '1' FROM pgtap_outbound_worker_result)
    AND EXISTS (SELECT 1 FROM outbound_calls WHERE id = 'ffffffff-0000-0000-0000-000000000002'
      AND status = 'pending_edge' AND edge_lease_token IS NULL AND NOT (context ? 'async_request_id')),
    'Outbound worker hands off the exact credential-free fixture'
);

CREATE TEMP TABLE pgtap_outbound_worker_claim AS SELECT * FROM public.claim_pending_edge_job_ids_v1(1);
SELECT public.mark_claimed_edge_job_success_v1(job_id, lease_token, 200, '{}', '{"ok":true}', 1)
FROM pgtap_outbound_worker_claim;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT ok(
    EXISTS (SELECT FROM pgtap_outbound_worker_claim
      WHERE job_id = 'ffffffff-0000-0000-0000-000000000002' AND lease_token IS NOT NULL)
    AND EXISTS (SELECT FROM outbound_calls WHERE id = 'ffffffff-0000-0000-0000-000000000002'
      AND status = 'completed' AND response_status_code = 200 AND edge_lease_token IS NULL),
    'The exact credential-free job completes through its Edge lease'
);

\ir ../../../scripts/deploy/pg-net-drain-status.sql
SET LOCAL statement_timeout TO '120s';
SELECT :'pg_net_drain_report'::jsonb AS pg_net_before \gset
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;

-- Poll a completed leased response inside the transaction. The worker must not resend it.
CREATE TEMP TABLE pgtap_async_req AS
SELECT public.dispatch_api_request_v1('https://example.test/leased-result') AS id;
UPDATE public.outbound_calls
SET status = 'completed', response_status_code = 404,
    response_headers = '{}', response_body = '{"meta":{"success":false,"http_code":404,"developer_message":"Not Found"}}'
WHERE sql_request_id = (SELECT id FROM pgtap_async_req);

SELECT ok(
  COALESCE((public.check_async_response((SELECT id FROM pgtap_async_req LIMIT 1))->>'completed')::BOOLEAN, FALSE),
  'leased result is available for async polling'
);

INSERT INTO outbound_calls (
    id,
    call_type,
    target_type,
    target_id,
    method,
    url,
    headers,
    body,
    status,
    priority,
    retry_count,
    max_retries,
    scheduled_at,
    created_at,
    context,
    workflow_run_step_id
) VALUES (
    'ffffffff-0000-0000-0000-000000000003',
    'provider_api',
    'provider',
    'ffffffff-0000-0000-0000-000000000001',
    'GET',
    'https://invalid.invalid/should-not-be-called',
    '{}'::jsonb,
    '{}'::jsonb,
    'pending',
    999,
    0,
    1,
    now(),
    now(),
    jsonb_build_object('async_request_id', (SELECT id FROM pgtap_async_req LIMIT 1)),
    'ffffffff-0000-0000-0000-000000000101'
);

-- An unsettled positive receipt is still counted if the provider already removed the extension.
UPDATE public.outbound_calls SET context = jsonb_set(context, '{async_request_id}', '1')
WHERE id = 'ffffffff-0000-0000-0000-000000000003';
\ir ../../../scripts/deploy/pg-net-drain-status.sql
SET LOCAL statement_timeout TO '120s';
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT ok(NOT :'pg_net_drain_clear'::boolean, 'an unsettled legacy request holds retirement');
SELECT is((:'pg_net_drain_report'::jsonb->>'unsettled_jobs')::bigint,
  (:'pg_net_before'::jsonb->>'unsettled_jobs')::bigint + 1,
  'one outbound job still has a legacy request ID to settle');
SELECT is((:'pg_net_drain_report'::jsonb->>'retained_responses')::bigint, 0::bigint,
  'the retired schema retains no legacy responses');
UPDATE public.outbound_calls SET context = jsonb_build_object('async_request_id', (SELECT id FROM pgtap_async_req))
WHERE id = 'ffffffff-0000-0000-0000-000000000003';

-- Reset throttle and execute worker to poll the async_request_id and complete the job.
UPDATE cron_config SET last_run_at = NULL WHERE worker_name = 'outbound_worker';
SELECT run_outbound_worker();

SELECT is(
  (SELECT status FROM outbound_calls WHERE id = 'ffffffff-0000-0000-0000-000000000003'),
  'permanently_failed',
  'Outbound worker finalizes job by polling async_request_id (no duplicate send)'
);

SELECT is(
  (SELECT response_status_code FROM outbound_calls WHERE id = 'ffffffff-0000-0000-0000-000000000003'),
  404,
  'Outbound worker uses the leased result for async_request_id polling'
);

SELECT ok(
  NOT COALESCE((SELECT (context ? 'async_request_id') FROM outbound_calls WHERE id = 'ffffffff-0000-0000-0000-000000000003'), FALSE),
  'Outbound worker clears async_request_id after completion'
);

\ir ../../../scripts/deploy/pg-net-drain-status.sql
SET LOCAL statement_timeout TO '120s';
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT is((:'pg_net_drain_report'::jsonb->>'unsettled_jobs')::bigint,
  (:'pg_net_before'::jsonb->>'unsettled_jobs')::bigint,
  'polling settles the job and removes its dependency on the legacy request');
SELECT is(:'pg_net_drain_clear'::boolean,
  (:'pg_net_before'::jsonb = '{"queued_or_sending":0,"retained_responses":0,"unsettled_jobs":0}'),
  'a fully retired transport stays clear after the job settles');

-- Response processing (SSOT): on successful completion, worker must invoke orchestrate_api_response_processing()
-- which records comms_attempts (and provider_usage_tracking) for comms_* call types.
CREATE TEMP TABLE pgtap_async_req_success AS
SELECT public.dispatch_api_request_v1('https://example.test/leased-comms-result') AS id;
UPDATE public.outbound_calls
SET status = 'completed', response_status_code = 200,
    response_headers = '{}', response_body = '{"messages":[{"id":"wamid.pgtap.success"}]}'
WHERE sql_request_id = (SELECT id FROM pgtap_async_req_success);

INSERT INTO providers (id, organization_id, name, provider_type, metadata)
VALUES (
  'ffffffff-0000-0000-0000-000000000004',
  'aaaaaaaa-0000-0000-0000-000000000001',
  'Outbound Test WhatsApp Provider',
  'comms',
  jsonb_build_object('channel', 'whatsapp')
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO mapping_configs (id, mapping_type, mapping_key, mapping_config, mapping_version, notes, created_at, updated_at)
VALUES (
  'ffffffff-0000-0000-0000-000000000010',
  'provider_response',
  'pgtap::comms_whatsapp::v1',
  jsonb_build_object(
    'success_path', '$.messages[0].id',
    'field_mappings', jsonb_build_object(
      'message_id', '$.messages[0].id'
    )
  ),
  1,
  'pgTAP provider_response mapping for comms_whatsapp outbound worker processing',
  now(),
  now()
)
ON CONFLICT (mapping_type, mapping_key) DO UPDATE
SET mapping_config = EXCLUDED.mapping_config,
    mapping_version = EXCLUDED.mapping_version,
    notes = EXCLUDED.notes,
    updated_at = now();

INSERT INTO operation_templates (
  id,
  provider_id,
  operation_name,
  call_type,
  handler_key,
  method,
  url_template,
  mapping_config_id,
  timeout_seconds,
  created_at,
  updated_at
)
VALUES (
  'ffffffff-0000-0000-0000-000000000011',
  'ffffffff-0000-0000-0000-000000000004',
  'pgtap_send_whatsapp',
  'comms_whatsapp',
  'outbound_http',
  'POST',
  'https://example.test/whatsapp',
  'ffffffff-0000-0000-0000-000000000010',
  30,
  now(),
  now()
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO outbound_calls (
  id,
  call_type,
  target_type,
  target_id,
  method,
  url,
  headers,
  body,
  status,
  priority,
  retry_count,
  max_retries,
  scheduled_at,
  created_at,
  context,
  workflow_run_step_id
)
VALUES (
  'ffffffff-0000-0000-0000-000000000005',
  'comms_whatsapp',
  'provider',
  'ffffffff-0000-0000-0000-000000000004',
  'POST',
  'https://example.test/whatsapp',
  '{}'::jsonb,
  jsonb_build_object('to', '555000000000', 'type', 'text', 'text', jsonb_build_object('body', 'hello')),
  'pending',
  9999,
  0,
  1,
  now(),
  now(),
  jsonb_build_object(
    'async_request_id', (SELECT id FROM pgtap_async_req_success LIMIT 1),
    'operation_template_id', 'ffffffff-0000-0000-0000-000000000011',
    'organization_id', 'aaaaaaaa-0000-0000-0000-000000000001'
  ),
  'ffffffff-0000-0000-0000-000000000101'
);

UPDATE cron_config SET last_run_at = NULL WHERE worker_name = 'outbound_worker';
SELECT run_outbound_worker();

SELECT is(
  (SELECT status FROM outbound_calls WHERE id = 'ffffffff-0000-0000-0000-000000000005'),
  'completed',
  'Outbound worker finalizes comms_whatsapp job and marks completed'
);

SELECT ok(
  EXISTS (
    SELECT 1
    FROM comms_attempts
    WHERE outbound_call_id = 'ffffffff-0000-0000-0000-000000000005'
      AND attempt_number = 1
      AND status = 'sent'
  ),
  'Outbound worker processes comms response and records comms_attempts (SSOT)'
);

SELECT is(
  (
    SELECT provider_message_id
    FROM comms_attempts
    WHERE outbound_call_id = 'ffffffff-0000-0000-0000-000000000005'
      AND attempt_number = 1
  ),
  'wamid.pgtap.success',
  'Comms attempt captures provider_message_id via mapping_config (row-driven)'
);

SELECT finish();

ROLLBACK;
