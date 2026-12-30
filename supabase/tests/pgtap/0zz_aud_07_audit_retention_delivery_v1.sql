BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(34);

SELECT has_table('public', 'audit_retention_policies', 'tenant retention policy table exists');
SELECT has_table('public', 'audit_legal_holds', 'legal holds table exists');
SELECT has_table('public', 'audit_retention_policy_evidence', 'policy evidence table exists');
SELECT has_table('public', 'audit_delivery_outbox', 'durable audit delivery outbox exists');
SELECT has_table('public', 'audit_delivery_attempts', 'delivery monitoring table exists');
SELECT has_function('public', 'audit_retention_policy_v1', ARRAY['uuid'], 'policy resolver exists');
SELECT has_function('public', 'purge_audit_events_v1', ARRAY[]::text[], 'audit purge exists');
SELECT has_function('public', 'claim_audit_delivery_v1', ARRAY['integer', 'integer'], 'bounded claim function exists');
SELECT has_function('public', 'record_audit_delivery_attempt_v1', ARRAY['uuid', 'uuid', 'text', 'integer', 'text', 'text'], 'token-bound attempt recorder exists');
SELECT has_function('public', 'record_audit_delivery_attempt_v1', ARRAY['uuid', 'text', 'integer', 'text', 'text'], 'tokenless compatibility function exists');
SELECT has_function('public', 'ui_audit_delivery_health_v1', ARRAY['uuid'], 'delivery health readback exists');

SELECT is((SELECT retention_days FROM public.audit_retention_policy_v1(NULL)), 90,
  'global policy is the explicit 90-day default row');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.audit_delivery_outbox'::regclass),
  'delivery outbox has row-level security enabled');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.audit_legal_holds'::regclass),
  'legal holds have row-level security enabled');
SELECT ok(NOT has_table_privilege('authenticated', 'public.audit_delivery_outbox', 'SELECT'),
  'authenticated cannot read raw delivery payloads');
SELECT ok(NOT has_function_privilege('anon', 'public.purge_audit_events_v1()', 'EXECUTE'),
  'anon cannot execute audit purge');
SELECT ok(has_function_privilege('service_role', 'public.purge_audit_events_v1()', 'EXECUTE'),
  'service role can execute audit purge');
SELECT ok(has_function_privilege('service_role', 'public.claim_audit_delivery_v1(integer,integer)', 'EXECUTE'),
  'service role can claim deliveries');
SELECT ok(NOT has_function_privilege('authenticated', 'public.claim_audit_delivery_v1(integer,integer)', 'EXECUTE'),
  'authenticated cannot claim deliveries');

SELECT ok(position('ON CONFLICT (idempotency_key)' IN pg_get_functiondef('public.audit_delivery_enqueue_trigger_v1()'::regprocedure)) > 0,
  'audit event enqueue is idempotent');
SELECT ok((SELECT COALESCE(bool_or(pg_get_constraintdef(oid) LIKE '%awaiting_signature%'), false)
  FROM pg_constraint WHERE conrelid = 'public.audit_delivery_outbox'::regclass),
  'outbox requires signature before pending state');
SELECT ok(position('FOR UPDATE SKIP LOCKED' IN pg_get_functiondef('public.claim_audit_delivery_v1(integer,integer)'::regprocedure)) > 0,
  'delivery claim uses a concurrent-safe lease');
SELECT ok(position('gen_random_uuid' IN pg_get_functiondef('public.claim_audit_delivery_v1(integer,integer)'::regprocedure)) > 0,
  'delivery claim issues an unguessable lease token');
SELECT ok(position('LEAST(3600' IN pg_get_functiondef('public.record_audit_delivery_attempt_v1(uuid,uuid,text,integer,text,text)'::regprocedure)) > 0,
  'retry delay is bounded');
SELECT ok(position('audit_retention_policy_evidence' IN pg_get_functiondef('public.purge_audit_events_v1()'::regprocedure)) > 0,
  'purge records policy evidence');
SELECT ok(position('audit_event_on_legal_hold_v1' IN pg_get_functiondef('public.purge_audit_events_v1()'::regprocedure)) > 0,
  'purge checks legal holds');
SELECT ok(position('retention_days' IN pg_get_functiondef('public.ui_verify_audit_trail_v1(uuid)'::regprocedure)) > 0,
  'verification reports resolved retention days');
SELECT ok(position('حالة تسليم سجل التدقيق' IN pg_get_functiondef('public.ui_audit_delivery_health_v1(uuid)'::regprocedure)) > 0,
  'operator readback includes Arabic copy');
SELECT ok(position('Audit delivery health' IN pg_get_functiondef('public.ui_audit_delivery_health_v1(uuid)'::regprocedure)) > 0,
  'operator readback includes English copy');
SELECT ok(position('signing_secret_ref' IN pg_get_functiondef('public.create_audit_delivery_destination_v1(uuid,text,text,text,integer,integer,integer)'::regprocedure)) > 0,
  'destination setup stores only an external signing secret reference');
SELECT ok(position('max_attempts' IN pg_get_functiondef('public.record_audit_delivery_attempt_v1(uuid,uuid,text,integer,text,text)'::regprocedure)) > 0,
  'retry exhaustion is bounded by destination policy');
SELECT ok(position('lease_token = p_lease_token' IN pg_get_functiondef('public.record_audit_delivery_attempt_v1(uuid,uuid,text,integer,text,text)'::regprocedure)) > 0,
  'completion is fenced to the current lease token');
SELECT throws_ok(
  $$SELECT public.record_audit_delivery_attempt_v1(gen_random_uuid(), 'succeeded')$$,
  '42501', 'A delivery lease token is required to complete an outbox attempt',
  'tokenless completion is rejected');
SELECT ok(position('lease token is required' IN lower(pg_get_functiondef('public.record_audit_delivery_attempt_v1(uuid,text,integer,text,text)'::regprocedure))) > 0,
  'tokenless completion fails closed');
SELECT ok((SELECT pg_get_constraintdef(oid) LIKE '%retention_days >= 1%' FROM pg_constraint
  WHERE conrelid = 'public.audit_retention_policies'::regclass AND conname = 'audit_retention_policies_retention_days_check'),
  'retention policy validates a positive bounded period');
SELECT * FROM finish();
ROLLBACK;
