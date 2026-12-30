-- Track 3 PR 3G contract, isolation, redaction, and bounded replay checks.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(42);

SELECT has_table('public', 'client_delivery_replay_jobs', 'replay jobs table exists');
SELECT has_table('public', 'client_delivery_replay_job_items', 'replay item table exists');
SELECT ok((SELECT rowsecurity FROM pg_tables WHERE schemaname = 'public' AND tablename = 'client_delivery_replay_jobs'), 'replay jobs have RLS');
SELECT ok((SELECT rowsecurity FROM pg_tables WHERE schemaname = 'public' AND tablename = 'client_delivery_replay_job_items'), 'replay items have RLS');
SELECT ok(NOT has_table_privilege('authenticated', 'public.outbound_calls', 'SELECT'), 'authenticated cannot read raw outbound queue');
SELECT ok(NOT has_table_privilege('authenticated', 'public.webhook_inbox', 'SELECT'), 'authenticated cannot read raw inbound queue');
SELECT ok(NOT has_table_privilege('authenticated', 'public.client_delivery_replay_jobs', 'INSERT'), 'authenticated cannot write replay ledger directly');
SELECT ok(NOT has_table_privilege('authenticated', 'public.client_delivery_replay_job_items', 'UPDATE'), 'authenticated cannot mutate replay outcomes directly');
SELECT ok((SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('client_delivery_replay_jobs', 'client_delivery_replay_job_items') AND roles @> ARRAY['service_role']::name[]) = 2, 'replay ledgers have service-role policies');
SELECT has_view('public', 'v_client_delivery_detail_v1', 'delivery detail projection exists');
SELECT has_function('public', 'ui_get_client_delivery_detail_v1', ARRAY['jsonb'], 'detail RPC exists');
SELECT has_function('public', 'client_delivery_replay_enqueue_v1', ARRAY['jsonb'], 'enqueue RPC exists');
SELECT has_function('public', 'client_delivery_replay_process_v1', ARRAY['uuid', 'integer'], 'bounded worker RPC exists');
SELECT has_function('public', 'ui_get_client_delivery_replay_job_v1', ARRAY['jsonb'], 'job read RPC exists');

SELECT is(
  public.client_delivery_redact_json_v1('{"Authorization":"Bearer secret","API_KEY":"api-secret","Access_Token":"access-secret","Password":"password-secret","safe":"ok"}'::jsonb),
  '{"API_KEY":"[redacted]","Access_Token":"[redacted]","Authorization":"[redacted]","Password":"[redacted]","safe":"ok"}'::jsonb,
  'redaction is case-insensitive for equivalent credential keys'
);
SELECT is(
  public.client_delivery_redact_json_v1('{"nested":{"credential":"credential-secret","private-key":"private-secret"},"array":[{"pWd":"password-secret"}]}'::jsonb),
  '{"array":[{"pWd":"[redacted]"}],"nested":{"credential":"[redacted]","private-key":"[redacted]"}}'::jsonb,
  'redaction recursively closes nested credential bypasses'
);
SELECT is(
  public.client_delivery_redact_json_v1('"Authorization: Bearer bearer-secret api_key=api-secret password=password-secret"'::jsonb),
  '"Authorization: [redacted] api_key=[redacted] password=[redacted]"'::jsonb,
  'redaction closes credential values embedded in strings'
);
SELECT ok(
  pg_get_viewdef('public.v_client_delivery_detail_v1'::regclass, true) ~ 'redact_sensitive_url'
    AND pg_get_viewdef('public.v_client_delivery_detail_v1'::regclass, true) ~* 'client_secret'
    AND pg_get_viewdef('public.v_client_delivery_detail_v1'::regclass, true) ~* 'x-api-key',
  'URL projection uses the canonical redactor for credential query keys'
);
SELECT ok(
  pg_get_functiondef('public.ui_get_client_delivery_detail_v1(jsonb)'::regprocedure) ~ 'd.organization_id = v_org'
    AND pg_get_functiondef('public.ui_get_client_delivery_detail_v1(jsonb)'::regprocedure) ~ 'd.client_id = v_scope_id',
  'detail RPC enforces organization and client scope server-side'
);
SELECT ok(
  pg_get_functiondef('public.ui_get_client_delivery_replay_job_v1(jsonb)'::regprocedure) ~ 'j.organization_id=public.current_user_org_id\\(\\)'
    AND pg_get_functiondef('public.ui_get_client_delivery_replay_job_v1(jsonb)'::regprocedure) ~ 'j.client_id=public.current_user_scope_id\\(\\)',
  'replay job read enforces organization and client scope server-side'
);
SELECT ok(
  pg_get_functiondef('public.client_delivery_replay_enqueue_v1(jsonb)'::regprocedure) ~ 'v_item_org <> v_org'
    AND pg_get_functiondef('public.client_delivery_replay_enqueue_v1(jsonb)'::regprocedure) ~ 'v_client <> v_scope_id',
  'replay enqueue rejects cross-tenant and cross-client items'
);
SELECT ok(
  pg_get_functiondef('public.client_delivery_replay_process_v1(uuid, integer)'::regprocedure) ~ 'outbound_calls oc'
    AND pg_get_functiondef('public.client_delivery_replay_process_v1(uuid, integer)'::regprocedure) ~ 'webhook_inbox wi'
    AND pg_get_functiondef('public.client_delivery_replay_process_v1(uuid, integer)'::regprocedure) ~ 'FOR UPDATE',
  'replay reset locks each raw queue row before inspecting or mutating it'
);
SELECT ok(pg_get_functiondef('public.client_delivery_replay_process_v1(uuid, integer)'::regprocedure) ~ 'FOR UPDATE SKIP LOCKED', 'replay claims ledger items without duplicate workers');
SELECT ok(pg_get_functiondef('public.client_delivery_replay_process_v1(uuid, integer)'::regprocedure) ~ 'p_max_items NOT BETWEEN 1 AND 25', 'replay worker enforces the 25-item bound');
SELECT ok(pg_get_functiondef('public.client_delivery_replay_enqueue_v1(jsonb)'::regprocedure) ~ 'jsonb_array_length\\(v_items\\) NOT BETWEEN 1 AND 100', 'replay enqueue enforces the 100-item bound');
SELECT ok(pg_get_functiondef('public.client_delivery_replay_enqueue_v1(jsonb)'::regprocedure) ~ 'idempotency_key_sha256', 'enqueue audit stores only an idempotency-key digest');
SELECT ok(NOT (pg_get_functiondef('public.client_delivery_replay_enqueue_v1(jsonb)'::regprocedure) ~ 'idempotency_key.*v_key'), 'enqueue audit does not store the raw idempotency key');
SELECT ok(NOT (pg_get_functiondef('public.client_delivery_replay_process_v1(uuid, integer)'::regprocedure) ~ 'raw_payload'), 'replay audit path never records the raw inbound payload');
SELECT ok(NOT (pg_get_viewdef('public.v_client_delivery_detail_v1'::regclass, true) ~ 'auth_token|raw_payload[^)]*::text'), 'delivery projection has no raw token or payload bypass');
SELECT ok(
  EXISTS (
    SELECT 1 FROM public.audit_redaction_rules
    WHERE table_schema = 'public' AND table_name = 'client_delivery_replay_jobs'
      AND mode = 'denylist' AND columns @> ARRAY['idempotency_key']::text[]
  ),
  'replay job audit snapshots denylist the idempotency key'
);
SELECT is(
  public.audit_redact_row(
    'public', 'client_delivery_replay_jobs',
    '{"idempotency_key":"raw-replay-secret","status":"queued"}'::jsonb
  ),
  '{"idempotency_key":"[REDACTED]","status":"queued"}'::jsonb,
  'audit-safe row projection redacts the replay idempotency key'
);
SELECT is(
  public.client_delivery_redact_json_v1(
    '{"idempotency_key":"raw-replay-secret","safe":"ok"}'::jsonb
  ),
  '{"idempotency_key":"[redacted]","safe":"ok"}'::jsonb,
  'delivery redaction helper removes idempotency key values from nested audit payloads'
);

-- Synthetic rows exercise URL redaction and deterministic replay outcomes.
INSERT INTO public.organizations (id, name, slug)
VALUES ('d3044000-0000-4000-8000-000000000001', 'Delivery Inspector Org', 'delivery-inspector-org')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.clients (id, organization_id, name, slug)
VALUES ('d3044000-0000-4000-8000-000000000002', 'd3044000-0000-4000-8000-000000000001', 'Delivery Inspector Client', 'delivery-inspector-client')
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.outbound_calls (id, call_type, target_type, target_id, method, url, status, context)
VALUES
  ('d3044000-0000-4000-8000-000000000011', 'client_webhook', 'client', 'd3044000-0000-4000-8000-000000000002', 'POST',
   'https://client.example.test/hook?API_KEY=api-secret&safe=keep&Access-Token=access-secret&Password=password-secret&client%5Fsecret=client-secret&x%2Dapi%2Dkey=x-api-secret', 'failed', '{}'),
  ('d3044000-0000-4000-8000-000000000012', 'client_webhook', 'client', 'd3044000-0000-4000-8000-000000000002', 'POST', 'https://client.example.test/hook?safe=keep', 'pending', '{}'),
  ('d3044000-0000-4000-8000-000000000013', 'client_webhook', 'client', 'd3044000-0000-4000-8000-000000000002', 'POST', 'https://client.example.test/hook?safe=keep', 'completed', '{}')
ON CONFLICT (id) DO NOTHING;

SELECT is(
  (SELECT request_url FROM public.v_client_delivery_detail_v1 WHERE delivery_id = 'd3044000-0000-4000-8000-000000000011'),
  'https://client.example.test/hook?API_KEY=REDACTED&safe=keep&Access-Token=REDACTED&Password=REDACTED&client%5Fsecret=REDACTED&x%2Dapi%2Dkey=REDACTED',
  'delivery projection redacts mixed-case credential query values and preserves safe query values'
);
SELECT ok(
  (SELECT request_url FROM public.v_client_delivery_detail_v1 WHERE delivery_id = 'd3044000-0000-4000-8000-000000000011') LIKE '%safe=keep%',
  'delivery projection preserves non-credential query values'
);

INSERT INTO public.client_delivery_replay_jobs (id, organization_id, client_id, idempotency_key, total_items)
VALUES ('d3044000-0000-4000-8000-000000000021', 'd3044000-0000-4000-8000-000000000001', 'd3044000-0000-4000-8000-000000000002', 'pgtap-replay-idempotency-secret', 3)
ON CONFLICT (id) DO NOTHING;
INSERT INTO public.client_delivery_replay_job_items (id, job_id, organization_id, client_id, direction, delivery_id)
VALUES
  ('d3044000-0000-4000-8000-000000000031', 'd3044000-0000-4000-8000-000000000021', 'd3044000-0000-4000-8000-000000000001', 'd3044000-0000-4000-8000-000000000002', 'outbound', 'd3044000-0000-4000-8000-000000000011'),
  ('d3044000-0000-4000-8000-000000000032', 'd3044000-0000-4000-8000-000000000021', 'd3044000-0000-4000-8000-000000000001', 'd3044000-0000-4000-8000-000000000002', 'outbound', 'd3044000-0000-4000-8000-000000000012'),
  ('d3044000-0000-4000-8000-000000000033', 'd3044000-0000-4000-8000-000000000021', 'd3044000-0000-4000-8000-000000000001', 'd3044000-0000-4000-8000-000000000002', 'outbound', 'd3044000-0000-4000-8000-000000000013')
ON CONFLICT (id) DO NOTHING;

SELECT set_config('request.jwt.claim.role', 'service_role', true);
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
SELECT is((public.client_delivery_replay_process_v1('d3044000-0000-4000-8000-000000000021', 2)->>'processed')::integer, 2, 'replay worker processes at most the requested bounded batch');
SELECT is((SELECT success_count FROM public.client_delivery_replay_jobs WHERE id = 'd3044000-0000-4000-8000-000000000021'), 1, 'replay records one atomic raw-queue reset success');
SELECT is((SELECT conflict_count FROM public.client_delivery_replay_jobs WHERE id = 'd3044000-0000-4000-8000-000000000021'), 1, 'replay records an already-queued conflict deterministically');
SELECT is((SELECT outcome FROM public.client_delivery_replay_job_items WHERE id = 'd3044000-0000-4000-8000-000000000033'), NULL, 'bounded replay leaves later items unclaimed');
SELECT is((public.client_delivery_replay_process_v1('d3044000-0000-4000-8000-000000000021', 25)->>'processed')::integer, 1, 'second replay claim handles the remaining item');
SELECT is((SELECT skipped_count FROM public.client_delivery_replay_jobs WHERE id = 'd3044000-0000-4000-8000-000000000021'), 1, 'replay records terminal rows as skipped');
SELECT ok(NOT EXISTS (
  SELECT 1 FROM public.decision_log
   WHERE resource_id = 'd3044000-0000-4000-8000-000000000021'
     AND COALESCE(decision_inputs::text, '') LIKE '%pgtap-replay-idempotency-secret%'
), 'replay audit payload does not contain the raw idempotency key');
SELECT is(
  (SELECT row_new->>'idempotency_key'
     FROM public.audit_table_changes
    WHERE table_name = 'client_delivery_replay_jobs'
      AND pk->>'id' = 'd3044000-0000-4000-8000-000000000021'
      AND op = 'INSERT'
    ORDER BY created_at DESC
    LIMIT 1),
  '[REDACTED]',
  'replay job audit row does not contain the raw idempotency key'
);

SELECT * FROM finish();
ROLLBACK;
