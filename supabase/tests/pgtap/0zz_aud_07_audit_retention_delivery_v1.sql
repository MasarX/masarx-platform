BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(53);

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

SELECT ok(NOT has_function_privilege('anon', 'api.ui_audit_delivery_health_v1(uuid)', 'EXECUTE'),
  'anonymous callers cannot execute the health wrapper');
SELECT throws_ok('SELECT public.claim_audit_delivery_v1(NULL, 60)', '22023', 'Invalid delivery claim bounds',
  'NULL cannot bypass the batch limit');
SELECT throws_ok('SELECT public.claim_audit_delivery_v1(1, NULL)', '22023', 'Invalid delivery claim bounds',
  'NULL cannot create a lease without an expiry');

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
SELECT ok(position('audit_event_on_legal_hold_at_v1(e, v_now)' IN pg_get_functiondef('public.purge_audit_events_v1()'::regprocedure)) > 0,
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

CREATE TEMP TABLE aud07_delivery_fixture (organization_id UUID, destination_id UUID, outbox_id UUID) ON COMMIT DROP;
INSERT INTO aud07_delivery_fixture VALUES (gen_random_uuid(), gen_random_uuid(), gen_random_uuid());
INSERT INTO public.audit_delivery_destinations (id, organization_id, kind, endpoint_url, signing_secret_ref)
SELECT destination_id, organization_id, 'webhook', 'https://audit.example.test/stream', 'fixture-secret-ref'
FROM aud07_delivery_fixture;
INSERT INTO public.audit_delivery_outbox
  (id, organization_id, destination_id, idempotency_key, payload, payload_sha256, payload_retention_until, signature, status)
SELECT outbox_id, organization_id, destination_id, 'aud07-reclaim-' || outbox_id,
  jsonb_build_object('resource_type', 'fixture'), repeat('a', 64), now() + interval '1 day', repeat('s', 32), 'pending'
FROM aud07_delivery_fixture;
CREATE TEMP TABLE aud07_old_claim AS
SELECT id, lease_token FROM public.claim_audit_delivery_v1(500, 60)
WHERE id = (SELECT outbox_id FROM aud07_delivery_fixture);
SELECT is((SELECT count(*)::integer FROM aud07_old_claim), 1, 'first worker receives a delivery lease');
UPDATE public.audit_delivery_outbox SET leased_until = now() - interval '1 second'
WHERE id = (SELECT id FROM aud07_old_claim);
CREATE TEMP TABLE aud07_new_claim AS
SELECT id, lease_token FROM public.claim_audit_delivery_v1(500, 60)
WHERE id = (SELECT outbox_id FROM aud07_delivery_fixture);
SELECT is((SELECT count(*)::integer FROM aud07_new_claim), 1, 'expired lease is reclaimed with a new claim');
SELECT isnt((SELECT lease_token FROM aud07_new_claim), (SELECT lease_token FROM aud07_old_claim),
  'reclaim rotates the unguessable lease token');
SELECT throws_ok(
  format('SELECT public.record_audit_delivery_attempt_v1(%L::uuid, %L::uuid, ''succeeded'')',
    (SELECT id FROM aud07_old_claim), (SELECT lease_token FROM aud07_old_claim)),
  '42501', 'Outbox lease is missing or stale',
  'a stale worker cannot complete after reclaim');
SELECT is((SELECT status FROM public.audit_delivery_outbox WHERE id = (SELECT id FROM aud07_new_claim)),
  'in_flight', 'stale completion leaves the replacement lease in flight');

SELECT is((SELECT public.record_audit_delivery_attempt_v1(id, lease_token, 'succeeded') FROM aud07_new_claim),
  'succeeded', 'the replacement worker can complete delivery');

INSERT INTO public.audit_trail_heads (organization_id)
SELECT organization_id FROM aud07_delivery_fixture;
CREATE TEMP TABLE aud07_expiry AS
SELECT gen_random_uuid() AS id, cases.* FROM (VALUES
  ('abandoned', 'in_flight', false), ('active', 'in_flight', false),
  ('crossing', 'pending', false), ('held', 'succeeded', true),
  ('held_lease', 'in_flight', true), ('held_pending', 'pending', true),
  ('pending', 'pending', false), ('redact', 'succeeded', false), ('valid', 'pending', false)
) cases(label, state, held);
INSERT INTO public.audit_delivery_outbox
  (id, organization_id, destination_id, idempotency_key, payload, payload_sha256, payload_retention_until,
   signature, status, leased_until, lease_token)
SELECT id, organization_id, destination_id, label || id, jsonb_build_object('resource_type', CASE WHEN held THEN 'held' ELSE 'fixture' END), repeat('b', 64),
  CASE WHEN label IN ('crossing', 'valid') THEN now() + interval '1 day' ELSE now() END, repeat('s', 32), state,
  CASE WHEN label = 'active' THEN now() + interval '1 day' WHEN state = 'in_flight' THEN now() END,
  CASE WHEN state = 'in_flight' THEN id END
FROM aud07_delivery_fixture CROSS JOIN aud07_expiry;
INSERT INTO public.audit_legal_holds (organization_id, scope, reason)
SELECT organization_id, '{"resource_type":"held"}', 'AUD-07 fixture hold' FROM aud07_delivery_fixture;
CREATE TEMP TABLE aud07_due AS
SELECT id, label, lease_token FROM public.claim_audit_delivery_v1(500, 60) JOIN aud07_expiry USING (id);
SELECT is((SELECT array_agg(label ORDER BY label) FROM aud07_due), ARRAY['crossing', 'valid'],
  'expired pending and abandoned deliveries cannot be leased, including held copies');
UPDATE public.audit_delivery_outbox SET payload_retention_until = clock_timestamp() + interval '10 seconds'
WHERE id = (SELECT id FROM aud07_due WHERE label = 'crossing');
SELECT is((SELECT public.record_audit_delivery_attempt_v1(id, lease_token, 'retryable')
  FROM aud07_due WHERE label = 'crossing'), 'dead', '30-second retry would cross retention');
SELECT is((SELECT public.record_audit_delivery_attempt_v1(id, lease_token, 'retryable')
  FROM aud07_due WHERE label = 'valid'), 'pending', 'retry inside retention is scheduled');
SELECT ok((SELECT next_attempt_at >= now() + interval '30 seconds' AND next_attempt_at < payload_retention_until
  FROM public.audit_delivery_outbox JOIN aud07_due USING (id) WHERE label = 'valid'), 'backoff fits before expiry');
UPDATE public.audit_delivery_outbox SET next_attempt_at = now() WHERE id = (SELECT id FROM aud07_due WHERE label = 'valid');
UPDATE public.audit_delivery_outbox SET payload_retention_until = now() WHERE id = (SELECT id FROM aud07_due WHERE label = 'crossing');
SELECT is((SELECT label FROM public.claim_audit_delivery_v1(500, 60) JOIN aud07_expiry USING (id)),
  'valid', 'only the still-valid retry can be claimed');
SELECT public.purge_audit_events_v1();
SELECT results_eq(
  $$SELECT label, status, payload->>'resource_type', payload_redacted_at IS NOT NULL, lease_token = id
    FROM public.audit_delivery_outbox JOIN aud07_expiry USING (id)
    WHERE label <> 'valid' ORDER BY label$$,
  $$VALUES ('abandoned', 'dead', NULL, true, NULL), ('active', 'in_flight', 'fixture', false, true),
    ('crossing', 'dead', NULL, true, NULL), ('held', 'succeeded', 'held', false, NULL),
    ('held_lease', 'dead', 'held', false, NULL),
    ('held_pending', 'dead', 'held', false, NULL), ('pending', 'dead', NULL, true, NULL),
    ('redact', 'succeeded', NULL, true, NULL)$$,
  'purge closes expired work, clears stale tokens and preserves held payloads and live leases');
SELECT is((SELECT redacted_delivery_count FROM public.audit_retention_policy_evidence
  WHERE organization_id = (SELECT organization_id FROM aud07_delivery_fixture)), 4::bigint,
  'retention evidence counts only actual redactions');
SELECT is((SELECT public.record_audit_delivery_attempt_v1(id, id, 'retryable') FROM aud07_expiry WHERE label = 'active'),
  'dead', 'the live worker can report failure after expiry but cannot schedule a retry');
SELECT public.release_audit_legal_hold_v1(id) FROM public.audit_legal_holds
WHERE organization_id = (SELECT organization_id FROM aud07_delivery_fixture);
SELECT public.purge_audit_events_v1();
SELECT is((SELECT count(*) FROM public.audit_delivery_outbox JOIN aud07_expiry USING (id)
  WHERE held AND payload IS NULL AND payload_redacted_at IS NOT NULL), 3::bigint, 'released holds are redacted');
SELECT ok((SELECT pg_get_constraintdef(oid) LIKE '%retention_days >= 1%' FROM pg_constraint
  WHERE conrelid = 'public.audit_retention_policies'::regclass AND conname = 'audit_retention_policies_retention_days_check'),
  'retention policy validates a positive bounded period');
SELECT * FROM finish();
ROLLBACK;
