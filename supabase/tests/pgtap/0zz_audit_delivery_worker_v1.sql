BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SET LOCAL request.jwt.claims = '{"role":"service_role"}';
SELECT plan(46);

SELECT ok(NOT EXISTS (
  SELECT FROM unnest(ARRAY['anon', 'authenticated', 'edge_webhook_role', 'edge_api_gateway_role']) r
  WHERE has_function_privilege(r, fn, 'EXECUTE')
) AND has_function_privilege('edge_api_caller_role', fn, 'EXECUTE'), fn || ' is restricted to worker access')
FROM unnest(ARRAY['api.prepare_audit_deliveries_v1(integer)', 'api.claim_signed_audit_delivery_v1()',
  'api.confirm_audit_delivery_v1(uuid,uuid,text)', 'api.finish_audit_delivery_v1(uuid,uuid,integer,text)']) fn;
SELECT ok(NOT has_function_privilege('edge_api_caller_role',
  'public.audit_delivery_mac_v1(public.audit_delivery_outbox,public.audit_delivery_destinations)', 'EXECUTE'),
  'the worker cannot supply its own signing inputs');
SELECT throws_ok('SELECT api.prepare_audit_deliveries_v1(11)', '22023', 'invalid_audit_batch', 'signing is bounded');

CREATE TEMP TABLE fixture AS SELECT gen_random_uuid() org, gen_random_uuid() event_id,
  'https://audit.example.test/events' endpoint, encode(gen_random_bytes(32), 'hex') material;
ALTER TABLE fixture ADD COLUMN ref text;
UPDATE fixture SET ref = 'audit-delivery:' || org || ':' || encode(sha256(convert_to(endpoint, 'UTF8')), 'hex');
INSERT INTO public.organizations (id, name, slug) SELECT org, 'Audit fixture', 'audit-' || org FROM fixture;
SELECT vault.create_secret(material, ref) FROM fixture;
SELECT public.upsert_settings_value_v1('edge_dispatch_policy', 'global', NULL,
  '{"enabled":true,"endpoint_url":"https://edge.example.test/functions/v1/api-caller"}', 1, 'Audit test');
SELECT public.upsert_settings_value_v1('outbound_egress_policy', 'tenant', org,
  jsonb_set(public.resolve_settings('outbound_egress_policy', 'global', NULL),
    '{policy,domain_allowlist}', '["audit.example.test"]'), 1, 'Audit test') FROM fixture;
UPDATE public.cron_config SET enabled = true, last_run_at = NULL WHERE worker_name = 'outbound_wake_relay';
UPDATE public.outbound_calls SET scheduled_at = now() + interval '1 day'
  WHERE status IN ('pending_edge', 'failed') AND scheduled_at <= now();
SELECT is(api.try_start_outbound_wake_v1(), false, 'empty queues do not admit a batch');
SELECT public.create_audit_delivery_destination_v1(org, 'siem', endpoint, ref, 2) FROM fixture;
INSERT INTO public.audit_events(id, organization_id, category, action, outcome, actor_type, resource_type, metadata)
SELECT event_id, org, 'security', 'fixture', 'success', 'system', 'fixture', '{"event":"اختبار"}' FROM fixture;
UPDATE public.cron_config SET last_run_at = NULL WHERE worker_name = 'outbound_wake_relay';
SELECT is(api.try_start_outbound_wake_v1(), true, 'an unsigned audit event alone wakes the scheduled batch');
SELECT is(api.try_start_outbound_wake_v1(), false, 'audit still observes relay admission cadence');

UPDATE public.audit_delivery_destinations d SET signing_secret_ref = replace(ref, org::text, gen_random_uuid()::text)
FROM fixture WHERE d.organization_id = org;
SELECT vault.create_secret(encode(gen_random_bytes(32), 'hex'), d.signing_secret_ref)
FROM public.audit_delivery_destinations d JOIN fixture ON d.organization_id = org;
SELECT is(api.prepare_audit_deliveries_v1(1), 1, 'foreign Vault reference refused');
SELECT ok(o.status = 'awaiting_signature' AND o.signature IS NULL AND o.next_attempt_at > now()
  AND o.last_error = 'audit_signing_unavailable', 'unsigned work backs off without becoming claimable')
FROM public.audit_delivery_outbox o JOIN fixture ON o.audit_event_id = event_id;
UPDATE public.audit_delivery_destinations d SET signing_secret_ref = ref FROM fixture WHERE d.organization_id = org;
UPDATE public.audit_delivery_outbox o SET next_attempt_at = now() FROM fixture WHERE o.audit_event_id = event_id;
SELECT is(api.prepare_audit_deliveries_v1(1), 0, 'approved Vault key restores signing');
CREATE TEMP TABLE receipt AS SELECT api.claim_signed_audit_delivery_v1() AS job;
SELECT ok(job#>>'{spec,body}' = o.payload::text AND job#>>'{spec,signature}' =
  'sha256=' || encode(hmac(convert_to(o.payload::text, 'UTF8'), convert_to(material, 'UTF8'), 'sha256'), 'hex')
  AND position(material IN job::text) = 0 AND position(ref IN job::text) = 0,
  'only the exact signed bytes and receipt leave the definer')
FROM receipt, fixture JOIN public.audit_delivery_outbox o ON o.audit_event_id = event_id;
SELECT is(job#>'{spec,policy,domain_allowlist}', '["audit.example.test"]'::jsonb, 'tenant policy wins') FROM receipt;

CREATE FUNCTION pg_temp.authorized() RETURNS boolean LANGUAGE sql AS $$
  SELECT api.confirm_audit_delivery_v1((job->>'id')::uuid, (job->>'lease_token')::uuid, job->>'fence') FROM receipt
$$;
SELECT throws_ok(format('SELECT api.finish_audit_delivery_v1(%L,%L,200,NULL)', job->>'id', job->>'lease_token'),
  '22023', 'invalid_audit_result', 'a receipt requires a confirmed send') FROM receipt;
SELECT is(api.confirm_audit_delivery_v1((job->>'id')::uuid, gen_random_uuid(), job->>'fence'), false,
  'wrong token cannot authorize a send') FROM receipt;
UPDATE public.audit_delivery_destinations d SET enabled = false FROM fixture WHERE d.organization_id = org;
SELECT is(pg_temp.authorized(), false, 'disable after claim revokes authorization');
UPDATE public.audit_delivery_destinations d SET enabled = true, endpoint_url = endpoint || '/other'
FROM fixture WHERE d.organization_id = org;
SELECT is(pg_temp.authorized(), false, 'changed endpoint invalidates key binding');
UPDATE public.audit_delivery_destinations d SET endpoint_url = endpoint FROM fixture WHERE d.organization_id = org;
UPDATE public.audit_delivery_outbox o SET payload = o.payload || '{"tampered":true}'
FROM fixture WHERE o.audit_event_id = event_id;
SELECT is(pg_temp.authorized(), false, 'payload tampering is refused');
UPDATE public.audit_delivery_outbox o SET payload = o.payload - 'tampered', payload_retention_until = now()
FROM fixture WHERE o.audit_event_id = event_id;
SELECT is(pg_temp.authorized(), false, 'expiry during the lease revokes the send');
UPDATE public.audit_delivery_outbox o SET payload_retention_until = now() + interval '1 day'
FROM fixture WHERE o.audit_event_id = event_id;
SELECT is(api.confirm_audit_delivery_v1((job->>'id')::uuid, (job->>'lease_token')::uuid, NULL), false,
  'a missing fence does not reserve an attempt') FROM receipt;
UPDATE public.settings SET cached_value = jsonb_set(cached_value, '{policy,domain_allowlist}', '["audit.example.test","*."]')
FROM fixture WHERE category = 'outbound_egress_policy' AND scope_id = org;
SELECT is(public.audit_delivery_spec_v1((job->>'id')::uuid, (job->>'lease_token')::uuid), NULL::jsonb,
  'a malformed sibling blocks the entire spec despite an exact host') FROM receipt;
SELECT is(pg_temp.authorized(), false, 'invalid policy after claim revokes the fence');
UPDATE public.settings SET cached_value = jsonb_set(cached_value, '{policy,domain_allowlist}', '["audit.example.test"]')
FROM fixture WHERE category = 'outbound_egress_policy' AND scope_id = org;
UPDATE public.audit_delivery_outbox o SET leased_until = now() FROM fixture WHERE o.audit_event_id = event_id;
SELECT is(pg_temp.authorized(), false, 'expired lease revokes authorization before reclaim');
SELECT throws_ok(format('SELECT api.finish_audit_delivery_v1(%L,%L,200,NULL)', job->>'id', job->>'lease_token'),
  '42501', 'stale_audit_lease', 'late success cannot overwrite abandoned work') FROM receipt;
ALTER TABLE receipt ADD COLUMN previous jsonb;
UPDATE receipt SET previous = job, job = api.claim_signed_audit_delivery_v1();
SELECT ok(job->>'lease_token' <> previous->>'lease_token' AND job->>'id' = previous->>'id'
  AND o.attempt_count = 0 AND o.dispatch_token IS NULL, 'pre-send reclaim rotates the lease without charging an attempt')
FROM receipt JOIN public.audit_delivery_outbox o ON o.id = (job->>'id')::uuid;
SELECT ok(pg_temp.authorized(), 'fresh lease and signature authorize the send after pre-send reclaim');
SELECT is(pg_temp.authorized(), false, 'one lease cannot reserve twice');
SELECT is(api.finish_audit_delivery_v1((job->>'id')::uuid, (job->>'lease_token')::uuid, 503, NULL),
  'pending', 'temporary failure uses the upstream backoff') FROM receipt;
SELECT is(api.claim_signed_audit_delivery_v1(), NULL::jsonb, 'retry cannot be claimed early');
UPDATE public.audit_delivery_outbox o SET next_attempt_at = now() FROM fixture WHERE o.audit_event_id = event_id;
UPDATE receipt SET job = api.claim_signed_audit_delivery_v1();
SELECT ok(pg_temp.authorized(), 'the next send can be reserved after recorded backoff');
SELECT is(api.finish_audit_delivery_v1((job->>'id')::uuid, (job->>'lease_token')::uuid, 429, NULL),
  'dead', 'max attempts exhaust through the original recorder') FROM receipt;
SELECT is(array_agg(a.response_code ORDER BY a.attempt_no), ARRAY[503,429], 'both attempts are durable')
FROM public.audit_delivery_attempts a JOIN public.audit_delivery_outbox o ON o.id = a.outbox_id
JOIN fixture ON o.audit_event_id = event_id;

-- Simulate loss of the finish transaction. Advance only the test row, without sleeps.
CREATE FUNCTION pg_temp.new_delivery(budget integer) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE fixture SET event_id = gen_random_uuid();
  UPDATE public.audit_delivery_destinations d SET max_attempts = budget FROM fixture WHERE d.organization_id = org;
  INSERT INTO public.audit_events(id, organization_id, category, action, outcome, actor_type, resource_type)
    SELECT event_id, org, 'security', 'lost-receipt', 'success', 'system', 'fixture' FROM fixture;
  PERFORM api.prepare_audit_deliveries_v1(1);
END;
$$;
SELECT pg_temp.new_delivery(1);
UPDATE receipt SET job = api.claim_signed_audit_delivery_v1();
SELECT ok(pg_temp.authorized(), 'single allowed send reserved');
SELECT is(o.dispatch_token, (job->>'lease_token')::uuid, 'reservation belongs to the confirmed lease')
FROM receipt JOIN public.audit_delivery_outbox o ON o.id = (job->>'id')::uuid;
UPDATE public.audit_delivery_outbox o SET leased_until = now() FROM fixture WHERE o.audit_event_id = event_id;
SELECT is(api.claim_signed_audit_delivery_v1(), NULL::jsonb, 'a lost receipt cannot authorize a second send at limit one');
SELECT ok(o.status = 'dead' AND o.attempt_count = 1 AND o.dispatch_token IS NULL AND o.lease_token IS NULL
  AND a.attempt_no = 1 AND a.error_code = 'audit_receipt_missing' AND a.response_code IS NULL,
  'the abandoned send consumed the only attempt and left durable evidence')
FROM public.audit_delivery_outbox o JOIN fixture ON o.audit_event_id = event_id
JOIN public.audit_delivery_attempts a ON a.outbox_id = o.id;
SELECT throws_ok(format('SELECT api.finish_audit_delivery_v1(%L,%L,200,NULL)', job->>'id', job->>'lease_token'),
  '42501', 'stale_audit_lease', 'a late receipt cannot overwrite reconciliation') FROM receipt;

SELECT pg_temp.new_delivery(2);
UPDATE receipt SET job = api.claim_signed_audit_delivery_v1();
SELECT ok(pg_temp.authorized(), 'first send of two reserved');
UPDATE public.audit_delivery_outbox o SET leased_until = now() FROM fixture WHERE o.audit_event_id = event_id;
ALTER TABLE receipt ADD COLUMN before_reclaim timestamptz DEFAULT clock_timestamp();
SELECT is(api.claim_signed_audit_delivery_v1(), NULL::jsonb, 'reclaim charges the send without immediately resending');
SELECT ok(o.status = 'pending' AND o.attempt_count = 1
  AND o.next_attempt_at BETWEEN before_reclaim + interval '30 seconds' AND clock_timestamp() + interval '30 seconds'
  AND o.last_error = 'audit_receipt_missing', 'lost finish observes the configured 30 second backoff')
FROM receipt, public.audit_delivery_outbox o JOIN fixture ON o.audit_event_id = event_id;
UPDATE public.audit_delivery_outbox o SET next_attempt_at = now() FROM fixture WHERE o.audit_event_id = event_id;
UPDATE receipt SET previous = job, job = api.claim_signed_audit_delivery_v1();
SELECT ok(job#>>'{spec,idempotency_key}' = previous#>>'{spec,idempotency_key}'
  AND job->>'lease_token' <> previous->>'lease_token', 'retry preserves the idempotency key and rotates the token') FROM receipt;
SELECT is(api.confirm_audit_delivery_v1((previous->>'id')::uuid, (previous->>'lease_token')::uuid, previous->>'fence'),
  false, 'prior token cannot reserve the retry') FROM receipt;
SELECT ok(pg_temp.authorized(), 'fresh token can reserve the retry');
SELECT is(api.finish_audit_delivery_v1((job->>'id')::uuid, (job->>'lease_token')::uuid, 204, NULL),
  'succeeded', 'healthy receipt can finish the final allowed attempt') FROM receipt;
SELECT ok(o.attempt_count = 2 AND o.dispatch_token IS NULL AND o.lease_token IS NULL,
  'reservation and receipt charge exactly once per send')
FROM public.audit_delivery_outbox o JOIN fixture ON o.audit_event_id = event_id;

SELECT * FROM finish();
ROLLBACK;
