-- pgTAP: public.enqueue_comms_attempt_v1 contract — W13-5 OPERATIONS D3 §3.
-- Verifies:
--   1) Public RPC + api wrapper exist with correct signatures
--   2) Capability gate (comms.write) is enforced (function definition checks)
--   3) Policy gate keys are read from communication_policy
--   4) Role-baseline grants (anon revoked, authenticated/service_role granted)
--   5) Operator send insertion writes to public.outbound_calls canonical queue
SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(27);

-- 1) Public RPC exists with the canonical signature
SELECT has_function(
  'public', 'enqueue_comms_attempt_v1', ARRAY['jsonb'],
  'public.enqueue_comms_attempt_v1(jsonb) exists'
);

-- 2) api wrapper exists with the canonical signature
SELECT has_function(
  'api', 'enqueue_comms_attempt_v1', ARRAY['jsonb'],
  'api.enqueue_comms_attempt_v1(jsonb) wrapper exists'
);

-- 3) The RPC body must reference the canonical communication_policy resolver
SELECT matches(
  pg_get_functiondef('public.enqueue_comms_attempt_v1(jsonb)'::regprocedure),
  'resolve_communication_policy',
  'enqueue_comms_attempt_v1 resolves communication_policy via canonical resolver'
);

-- 4) The RPC body must check the operator-initiated send policy gate
SELECT matches(
  pg_get_functiondef('public.enqueue_comms_attempt_v1(jsonb)'::regprocedure),
  'allow_operator_initiated_send',
  'enqueue_comms_attempt_v1 reads policy.allow_operator_initiated_send gate'
);

-- 5) The RPC must insert into the canonical outbound queue
SELECT matches(
  pg_get_functiondef('public.enqueue_comms_attempt_v1(jsonb)'::regprocedure),
  'INSERT INTO public.outbound_calls',
  'enqueue_comms_attempt_v1 inserts into public.outbound_calls canonical queue'
);

-- 6) The RPC must enforce the comms.write capability gate
SELECT matches(
  pg_get_functiondef('public.enqueue_comms_attempt_v1(jsonb)'::regprocedure),
  'user_has_resource_capability_v1',
  'enqueue_comms_attempt_v1 enforces capability gate via user_has_resource_capability_v1'
);

-- 7) anon must NOT be granted execute on the public RPC
SELECT ok(
  NOT has_function_privilege('anon', 'public.enqueue_comms_attempt_v1(jsonb)', 'EXECUTE'),
  'anon has no EXECUTE on public.enqueue_comms_attempt_v1(jsonb)'
);

-- 8) authenticated MUST have execute on the public RPC
SELECT ok(
  has_function_privilege('authenticated', 'public.enqueue_comms_attempt_v1(jsonb)', 'EXECUTE'),
  'authenticated has EXECUTE on public.enqueue_comms_attempt_v1(jsonb)'
);

-- 9) service_role MUST have execute on the public RPC
SELECT ok(
  has_function_privilege('service_role', 'public.enqueue_comms_attempt_v1(jsonb)', 'EXECUTE'),
  'service_role has EXECUTE on public.enqueue_comms_attempt_v1(jsonb)'
);

-- 10) anon must NOT be granted execute on the api wrapper
SELECT ok(
  NOT has_function_privilege('anon', 'api.enqueue_comms_attempt_v1(jsonb)', 'EXECUTE'),
  'anon has no EXECUTE on api.enqueue_comms_attempt_v1(jsonb)'
);

-- Exercise the API wrapper with an operator and a recipient in one synthetic tenant.
SELECT set_config('test.comms.' || key, gen_random_uuid()::text, true)
FROM unnest(ARRAY['org', 'other_org', 'actor', 'other_actor', 'client', 'sender',
                  'recipient', 'shipment', 'provider', 'mapping']) AS fixtures(key);

CREATE FUNCTION pg_temp.comms_id(text) RETURNS uuid LANGUAGE sql AS $$
  SELECT current_setting('test.comms.' || $1)::uuid
$$;
CREATE FUNCTION pg_temp.comms_actor(text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'sub', pg_temp.comms_id($1), 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', pg_temp.comms_id($1)::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
END;
$$;
CREATE FUNCTION pg_temp.operator_message(options jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
  SELECT api.enqueue_comms_attempt_v1(jsonb_build_object(
    'shipment_id', pg_temp.comms_id('shipment')) || options)
$$;

INSERT INTO public.organizations(id, name, slug)
SELECT id, 'Synthetic organization', 'comms-' || id
FROM unnest(ARRAY[pg_temp.comms_id('org'), pg_temp.comms_id('other_org')]) AS tenants(id);
INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT pg_temp.comms_id(actor), pg_temp.comms_id(org), pg_temp.comms_id(actor) || '@example.test',
       'Synthetic operator', 'ops_admin', 'active', 'tenant'
FROM (VALUES ('actor', 'org'), ('other_actor', 'other_org')) AS actors(actor, org);

DO $policies$
DECLARE policy jsonb; schema_version int;
BEGIN
  SELECT v.value, v.schema_version INTO STRICT policy, schema_version
    FROM public.settings s JOIN public.settings_versions v ON v.id = s.settings_version_id
   WHERE s.category = 'access_control_policy'
     AND s.scope_type = public.get_root_scope_type_key_v1() AND s.scope_id IS NULL;
  SELECT jsonb_set(policy, '{roles}', jsonb_agg(CASE WHEN role->>'key' = 'ops_admin'
      THEN jsonb_set(role, '{capability_keys}', '["comms.write"]') ELSE role END ORDER BY n))
    INTO policy FROM jsonb_array_elements(policy->'roles') WITH ORDINALITY AS roles(role, n);
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'tenant', pg_temp.comms_id(org),
    policy, schema_version, 'Synthetic operator policy')
    FROM unnest(ARRAY['org', 'other_org']) AS tenants(org);
  PERFORM public.upsert_settings_value_v1('communication_policy', 'tenant', pg_temp.comms_id('org'),
    '{"version":1,"allow_operator_initiated_send":true,"allowed_channels":["whatsapp","sms","email"],
      "templates":["operator_whatsapp","operator_sms"]}',
    1, 'Synthetic channel policy');
END;
$policies$;

INSERT INTO public.clients(id, organization_id, name, slug, status)
VALUES (pg_temp.comms_id('client'), pg_temp.comms_id('org'), 'Synthetic client',
        'comms-' || pg_temp.comms_id('client'), 'active');
INSERT INTO public.senders(id, client_id, name, brand_name, status)
VALUES (pg_temp.comms_id('sender'), pg_temp.comms_id('client'), 'Synthetic sender', 'Synthetic sender', 'active');
INSERT INTO public.recipients(id, organization_id, client_id, name, phone_number, preferred_comm_channel)
VALUES (pg_temp.comms_id('recipient'), pg_temp.comms_id('org'), pg_temp.comms_id('client'),
        'Synthetic recipient', '+12025550124', 'sms');
INSERT INTO public.shipments(id, organization_id, client_id, sender_id, recipient_id, tracking_number, service_type, status)
VALUES (pg_temp.comms_id('shipment'), pg_temp.comms_id('org'), pg_temp.comms_id('client'), pg_temp.comms_id('sender'),
        pg_temp.comms_id('recipient'), 'comms-' || pg_temp.comms_id('shipment'), 'delivery', 'pending');
INSERT INTO public.message_templates(organization_id, template_name, event_type, channel, language, body_template, urgency_level)
SELECT pg_temp.comms_id('org'), 'operator_' || channel, 'shipment_created', channel, 'en', 'Synthetic ' || channel, 'medium'
FROM unnest(ARRAY['whatsapp', 'sms']) AS channels(channel);
INSERT INTO public.providers(id, organization_id, name, provider_type, enabled)
VALUES (pg_temp.comms_id('provider'), pg_temp.comms_id('org'), 'Synthetic provider', 'comms', true);
INSERT INTO public.mapping_configs(id, mapping_type, mapping_key, mapping_config, mapping_version)
VALUES (pg_temp.comms_id('mapping'), 'provider_response', 'comms-' || pg_temp.comms_id('mapping'),
        '{"success_path":"$.ok","field_mappings":{}}', 1);
INSERT INTO public.operation_templates(provider_id, handler_key, operation_name, method, url_template, mapping_config_id, call_type)
SELECT pg_temp.comms_id('provider'), 'outbound_http', channel, 'POST', 'https://example.invalid/send',
       pg_temp.comms_id('mapping'), 'comms_' || channel
FROM unnest(ARRAY['whatsapp', 'sms']) AS channels(channel);

SELECT pg_temp.comms_actor('other_actor');
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT pg_temp.operator_message('{"dry_run":true}')$$, '42501',
  'enqueue_comms_attempt_v1 forbidden or shipment not found: ' || pg_temp.comms_id('shipment'),
  'another tenant cannot preview the recipient channel');
SELECT throws_ok($$SELECT pg_temp.operator_message()$$, '42501',
  'enqueue_comms_attempt_v1 forbidden or shipment not found: ' || pg_temp.comms_id('shipment'),
  'another tenant cannot send');
RESET ROLE;

SELECT pg_temp.comms_actor('actor');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.operator_message('{"dry_run":true}'),
  jsonb_build_object('ok', true, 'status', 'preview', 'shipment_id', pg_temp.comms_id('shipment'), 'channel', 'sms'),
  'preview prefers the recipient channel and returns no contact details');
SELECT is(pg_temp.operator_message('{"dry_run":"true"}') #>> '{error,code}', 'invalid_request',
  'malformed preview cannot become a send');
RESET ROLE;
SELECT is((SELECT count(*) FROM public.outbound_calls WHERE shipment_id = pg_temp.comms_id('shipment')),
  0::bigint, 'preview and forbidden calls leave the queue untouched');

SET LOCAL ROLE authenticated;
SELECT is(pg_temp.operator_message()->>'channel', 'sms', 'enqueue prefers SMS over the first policy channel');
RESET ROLE;
UPDATE public.recipients SET preferred_comm_channel = 'whatsapp' WHERE id = pg_temp.comms_id('recipient');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.operator_message('{"dry_run":true}')->>'channel', 'whatsapp', 'preview reflects changed preference');
RESET ROLE;
SELECT public.set_recipient_opt_out(pg_temp.comms_id('recipient'), 'whatsapp', true);
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.operator_message('{"channel":"whatsapp","allow_opted_out_send":true}') #>> '{error,code}',
  'comms_no_eligible_channel', 'an explicit channel cannot bypass an opt-out');
SELECT is(pg_temp.operator_message()->>'channel', 'sms', 'send rechecks consent and skips the opted-out first choice');
SELECT is(pg_temp.operator_message('{"channel":"voice"}') #>> '{error,code}', 'comms_channel_not_allowed',
  'explicit choices still require shipment policy approval');
RESET ROLE;
SELECT is((SELECT count(*) FROM public.outbound_calls WHERE shipment_id = pg_temp.comms_id('shipment')
           AND call_type = 'comms_sms' AND context->>'channel' = 'sms' AND body->>'message_text' = 'Synthetic sms'
           AND context->>'recipient_id' = pg_temp.comms_id('recipient')::text),
  2::bigint, 'both successful sends used the selected transport and its template for the scoped recipient');

SELECT public.set_recipient_opt_out(pg_temp.comms_id('recipient'), 'sms', true);
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.operator_message('{"dry_run":true}') #>> '{error,code}', 'comms_no_eligible_channel',
  'two opt-outs and a missing email leave no eligible preview');
SELECT is(pg_temp.operator_message() #>> '{error,code}', 'comms_no_eligible_channel',
  'enqueue rejects a recipient with no eligible channel');
RESET ROLE;
SELECT is((SELECT count(*) FROM public.outbound_calls WHERE shipment_id = pg_temp.comms_id('shipment')),
  2::bigint, 'no rejected or preview request wrote a queue entry');

SELECT public.set_recipient_opt_out(pg_temp.comms_id('recipient'), 'sms', false);
SELECT public.set_recipient_opt_out(pg_temp.comms_id('recipient'), 'whatsapp', false);
UPDATE public.recipients SET preferred_comm_channel = NULL WHERE id = pg_temp.comms_id('recipient');
UPDATE public.recipient_preferences SET is_primary = true
 WHERE recipient_id = pg_temp.comms_id('recipient') AND channel = 'sms';
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.operator_message('{"dry_run":true}')->>'channel', 'sms', 'primary preference breaks policy order');
RESET ROLE;
UPDATE public.recipients SET communication_preferences = '{"sms_opt_in":false}' WHERE id = pg_temp.comms_id('recipient');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.operator_message('{"dry_run":true}')->>'channel', 'whatsapp', 'profile refusal wins over primary preference');
RESET ROLE;

UPDATE public.recipients SET communication_preferences = '{"whatsapp":{"enabled":false}}'
 WHERE id = pg_temp.comms_id('recipient');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.operator_message('{"channel":"whatsapp"}') #>> '{error,code}', 'comms_no_eligible_channel',
  'disabled channel in a provisioned profile cannot be forced');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
