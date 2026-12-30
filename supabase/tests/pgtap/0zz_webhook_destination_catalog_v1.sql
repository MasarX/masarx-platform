BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(27);

SELECT has_table('public', 'webhook_destinations', 'destination rows exist');
SELECT has_table('public', 'webhook_subscriptions', 'subscription rows exist');
SELECT has_table('public', 'webhook_event_schema_catalog', 'versioned event catalog exists');
SELECT has_table('public', 'webhook_destination_state_transitions', 'append-only circuit ledger exists');
SELECT has_table('public', 'webhook_test_events', 'idempotent test-event ledger exists');
SELECT has_column('public', 'webhook_destinations', 'auth_config_id', 'destination references Vault-backed auth config');
SELECT has_column('public', 'webhook_destinations', 'failure_threshold', 'destination threshold is configurable');
SELECT has_column('public', 'webhook_event_schema_catalog', 'sample_payload', 'event schemas include safe samples');
SELECT has_function('public', 'upsert_webhook_destination_v1', ARRAY['jsonb'], 'destination write seam exists');
SELECT has_function('public', 'resolve_webhook_destinations_v1', ARRAY['uuid', 'uuid', 'text'], 'destination resolver seam exists');
SELECT has_function('public', 'send_webhook_test_event_v1', ARRAY['uuid', 'text', 'jsonb', 'text'], 'test sender write seam exists');
SELECT has_function('public', 'claim_webhook_destination_probe_v1', ARRAY['uuid'], 'recovery probe seam exists');
SELECT has_function('public', 'record_webhook_delivery_result_v1', ARRAY['uuid', 'boolean', 'text', 'text'], 'circuit result seam exists');
SELECT has_function('public', 'webhook_destination_safe_headers_v1', ARRAY['jsonb'], 'destination header sanitizer exists');
SELECT is(
  public.webhook_destination_safe_headers_v1('{"content-type":"application/json","authorization":"Bearer secret","x-api-key":"secret"}'::jsonb),
  '{"content-type":"application/json"}'::jsonb,
  'credential-bearing headers are excluded from the persisted projection'
);
SELECT ok(
  position('assert_capability_v1(' IN pg_get_functiondef('public.resolve_webhook_destinations_v1(uuid,uuid,text)'::regprocedure)) > 0,
  'destination resolver asserts the webhooks.read capability'
);
SELECT ok(
  position('enqueue_detached_outbound_call_v1' IN pg_get_functiondef('public.send_webhook_test_event_v1(uuid,text,jsonb,text)'::regprocedure)) > 0,
  'test sender uses the normal detached outbound enqueue seam'
);
SELECT ok(
  position('''auth''' IN pg_get_functiondef('public.send_webhook_test_event_v1(uuid,text,jsonb,text)'::regprocedure)) > 0
  AND position('''auth_config_id''' IN pg_get_functiondef('public.send_webhook_test_event_v1(uuid,text,jsonb,text)'::regprocedure)) > 0
  AND position('''mode''' IN pg_get_functiondef('public.send_webhook_test_event_v1(uuid,text,jsonb,text)'::regprocedure)) > 0
  AND position('credentials' IN lower(pg_get_functiondef('public.send_webhook_test_event_v1(uuid,text,jsonb,text)'::regprocedure))) = 0,
  'test sender carries only a non-secret Vault auth reference and resolver mode in dispatch context'
);
SELECT ok(
  position('INSERT INTO public.outbound_calls' IN pg_get_functiondef('public.send_webhook_test_event_v1(uuid,text,jsonb,text)'::regprocedure)) = 0,
  'test sender does not bypass outbound workflow guards with a direct insert'
);
SELECT ok(
  position('webhook_destination_safe_headers_v1' IN pg_get_functiondef('public.claim_webhook_destination_probe_v1(uuid)'::regprocedure)) > 0,
  'recovery probe returns the sanitized header projection'
);
SELECT ok(
  position('probe_in_flight_at' IN pg_get_functiondef('public.record_webhook_delivery_result_v1(uuid,boolean,text,text)'::regprocedure)) > 0
  AND position('recovery_probe_after_seconds' IN pg_get_functiondef('public.record_webhook_delivery_result_v1(uuid,boolean,text,text)'::regprocedure)) > 0,
  'delivery success only re-enables a current recovery probe, never a stale in-flight result'
);
SELECT ok((SELECT relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'webhook_destinations'), 'destination rows require RLS');
SELECT ok(
  (SELECT count(*) = 4
     FROM pg_policies
    WHERE schemaname = 'public'
      AND policyname IN ('webhook_destinations_read', 'webhook_subscriptions_read', 'webhook_destination_transitions_read', 'webhook_test_events_read')
      AND roles @> ARRAY['authenticated']::name[]
      AND qual LIKE '%current_user_org_id%')
  AND has_table_privilege('authenticated', 'public.webhook_destinations', 'SELECT')
  AND has_table_privilege('authenticated', 'public.webhook_subscriptions', 'SELECT')
  AND has_table_privilege('authenticated', 'public.webhook_destination_state_transitions', 'SELECT')
  AND has_table_privilege('authenticated', 'public.webhook_test_events', 'SELECT'),
  'authenticated retains SELECT grants and tenant/client-scoped RLS reads without the revoked scope helper'
);
SELECT ok(
  EXISTS (
    SELECT 1
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public'
       AND t.relname = 'webhook_test_events'
       AND c.contype = 'u'
       AND pg_get_constraintdef(c.oid) LIKE '%(destination_id, idempotency_key)%'
  ),
  'test-event idempotency is unique per destination'
);
SELECT ok(
  position('WHERE destination_id = v_dest.id AND idempotency_key = p_idempotency_key' IN pg_get_functiondef('public.send_webhook_test_event_v1(uuid,text,jsonb,text)'::regprocedure)) > 0
  AND position('v_existing.event_key IS DISTINCT FROM v_sub.event_key' IN pg_get_functiondef('public.send_webhook_test_event_v1(uuid,text,jsonb,text)'::regprocedure)) > 0,
  'test-event deduplication is destination-scoped and rejects event-key mismatches'
);
SELECT ok(NOT public.outbound_url_allowed_v1('http://127.0.0.1/callback', NULL), 'private IPv4 webhook target is rejected');
SELECT ok(EXISTS (SELECT 1 FROM public.webhook_event_schema_catalog WHERE event_key = 'shipment.status_changed' AND version = 1 AND sample_payload ? 'shipment'), 'seed event contract has a sample payload');
SELECT * FROM finish();
ROLLBACK;
