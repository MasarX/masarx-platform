-- pgTAP: a client or sender asks for a pickup and moves its time, for its own shipments and within the pickup policy.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT no_plan();

CREATE FUNCTION pg_temp.act(p_user uuid) RETURNS void LANGUAGE plpgsql AS $act$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
END;
$act$;

-- One tenant with two clients (the first with two senders), and a second tenant.
CREATE TEMP TABLE ids (name text PRIMARY KEY, id uuid NOT NULL DEFAULT gen_random_uuid());
INSERT INTO ids (name) SELECT unnest(ARRAY[
  'org', 'org2', 'client', 'client2', 'client3', 'sender', 'sibling', 'sender2', 'sender3',
  'u_client', 'u_sender', 'u_sibling', 'u_client2', 'u_client3', 'u_ops', 'u_driver']);
CREATE FUNCTION pg_temp.id(p_name text) RETURNS uuid LANGUAGE sql STABLE AS $id$ SELECT id FROM pg_temp.ids WHERE name = p_name $id$;
GRANT SELECT ON ids TO PUBLIC;

INSERT INTO public.organizations (id, name, slug) VALUES
  (pg_temp.id('org'), 'Portal tenant', 'pct-' || pg_temp.id('org')), (pg_temp.id('org2'), 'Other tenant', 'pct-' || pg_temp.id('org2'));
INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
  (pg_temp.id('client'), pg_temp.id('org'), 'Own client', 'pct-' || pg_temp.id('client'), 'active'),
  (pg_temp.id('client2'), pg_temp.id('org'), 'Other client', 'pct-' || pg_temp.id('client2'), 'active'),
  (pg_temp.id('client3'), pg_temp.id('org2'), 'Other tenant client', 'pct-' || pg_temp.id('client3'), 'active');
INSERT INTO public.senders (id, client_id, name, status) VALUES
  (pg_temp.id('sender'), pg_temp.id('client'), 'Own sender', 'active'), (pg_temp.id('sibling'), pg_temp.id('client'), 'Sibling sender', 'active'),
  (pg_temp.id('sender2'), pg_temp.id('client2'), 'Other client sender', 'active'), (pg_temp.id('sender3'), pg_temp.id('client3'), 'Other tenant sender', 'active');
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT pg_temp.id(u.name), pg_temp.id(u.org), pg_temp.id(u.name) || '@example.test', u.name, u.user_type, 'active', u.scope, pg_temp.id(u.scope_name)
  FROM (VALUES
    ('u_client', 'org', 'client_admin', 'client', 'client'), ('u_sender', 'org', 'sender_user', 'sender', 'sender'),
    ('u_sibling', 'org', 'sender_user', 'sender', 'sibling'), ('u_client2', 'org', 'client_admin', 'client', 'client2'),
    ('u_client3', 'org2', 'client_admin', 'client', 'client3'), ('u_ops', 'org', 'ops_admin', 'tenant', NULL),
    ('u_driver', 'org', 'driver', 'tenant', NULL)
  ) AS u(name, org, user_type, scope, scope_name);
CREATE FUNCTION pg_temp.ask(p_patch jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $f$
  SELECT api.portal_pickup_request_v1(jsonb_build_object(
    'window_start_at', now() + interval '1 day', 'window_end_at', now() + interval '1 day 2 hours', 'box_count', 3,
    'origin_address', jsonb_build_object('line1', 'Street 1', 'city', 'Riyadh', 'secret', 'x'), 'idempotency_key', gen_random_uuid()) || p_patch) $f$;
CREATE FUNCTION pg_temp.move(p_id uuid, p_patch jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $f$
  SELECT api.portal_pickup_reschedule_v1(jsonb_build_object('pickup_request_id', p_id,
    'window_start_at', now() + interval '2 days', 'window_end_at', now() + interval '2 days 2 hours', 'reason', 'shop closed', 'idempotency_key', gen_random_uuid()) || p_patch) $f$;
CREATE TEMP TABLE got (step text PRIMARY KEY, value jsonb);
GRANT ALL ON got TO PUBLIC;
CREATE FUNCTION pg_temp.ship(p_step text) RETURNS uuid LANGUAGE sql AS $f$ SELECT (value->>'shipment_id')::uuid FROM pg_temp.got WHERE step = p_step $f$;

-- Sender.
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
INSERT INTO got SELECT 'sender', pg_temp.ask(jsonb_build_object('idempotency_key', 'same-key', 'client_reference_number', 'PCP-REF', 'client_id', pg_temp.id('client2'),
  'organization_id', pg_temp.id('org2'), 'tracking_number', 'FORGED', 'branch_id', gen_random_uuid(), 'metadata', jsonb_build_object('status', 'delivered')));
SELECT is((SELECT value - 'shipment_id' - 'tracking_number' FROM got WHERE step = 'sender'), '{"ok":true,"created":true,"already_processed":false,"status":"pickup_requested"}'::jsonb, 'a sender asks for a pickup');
SELECT is(auth.uid(), pg_temp.id('u_sender'), 'the caller is the same user after the call');
SELECT is(current_setting('request.jwt.claims')::jsonb->>'role', 'authenticated', 'and has the same role');
SELECT is((pg_temp.ask('{"idempotency_key":"same-key","client_reference_number":"PCP-REF"}') - 'status' - 'tracking_number'), (SELECT jsonb_build_object('ok', TRUE, 'created', FALSE, 'already_processed', TRUE, 'shipment_id', value->'shipment_id') FROM got WHERE step = 'sender'), 'a repeat returns the same pickup');
SELECT is(pg_temp.ask('{"client_reference_number":"PCP-REF"}') #>> '{error,code}', 'reference_in_use', 'a used reference is refused, not answered with that shipment');
SELECT is(pg_temp.ask(patch) #>> '{error,code}', code, code) FROM (VALUES
  ('{"window_start_at":null}'::jsonb, 'window_required'),
  (jsonb_build_object('window_end_at', now()), 'window_end_before_start'),
  (jsonb_build_object('window_start_at', now() - interval '1 hour'), 'window_in_past'),
  (jsonb_build_object('window_start_at', now() + interval '20 minutes'), 'notice_too_short'),
  (jsonb_build_object('window_start_at', now() + interval '90 days', 'window_end_at', now() + interval '91 days'), 'too_far_ahead'),
  ('{"window_end_at":"9999-12-31T00:00:00Z"}', 'too_far_ahead'),
  (jsonb_build_object('window_start_at', now() + interval '29 days 23 hours', 'window_end_at', now() + interval '30 days 1 hour'), 'too_far_ahead'),
  (jsonb_build_object('window_end_at', now() + interval '3 days'), 'window_too_long'),
  ('{"idempotency_key":"same-key","client_reference_number":"PCP-REF","box_count":4}', 'idempotency_key_conflict'),
  ('{"idempotency_key":"same-key","client_reference_number":"PCP-REF","origin_address":{"line1":"Street 2","city":"Riyadh"}}', 'idempotency_key_conflict'),
  ('{"box_count":0}', 'box_count_invalid'), ('{"box_count":"x"}', 'invalid_request'), ('{"idempotency_key":""}', 'idempotency_key_required'),
  ('{"origin_address":{"line1":"Street"}}', 'address_required')) v(patch, code);
SELECT throws_ok(format('SELECT pg_temp.ask(%L::jsonb)', jsonb_build_object('sender_id', pg_temp.id('sibling'))), '42501', 'portal_pickup: sender_denied', 'a sender cannot ask for a sibling');
SELECT throws_ok($$SELECT public.create_pickup_request_v1(jsonb_build_object('organization_id', pg_temp.id('org'), 'client_id', pg_temp.id('client')))$$, '42501', NULL, 'the staff function stays closed');
SELECT is((SELECT jsonb_build_array(r->'ok', r->'changed', r->'status') FROM pg_temp.move(pg_temp.ship('sender'), '{"idempotency_key":"move-1"}') r), '[true, true, "pickup_requested"]'::jsonb, 'a sender moves its pickup');
SELECT is(pg_temp.move(pg_temp.ship('sender'), '{"idempotency_key":"move-1"}')->>'already_processed', 'true', 'a repeat changes nothing');
SELECT is(pg_temp.move(pg_temp.ship('sender'), '{"idempotency_key":"move-1","reason":"other"}') #>> '{error,code}', 'idempotency_key_conflict', 'a different change needs its own key');
SELECT is(pg_temp.move(pg_temp.ship('sender'), '{"reason":" "}') #>> '{error,code}', 'reason_required', 'a move needs a reason');
SELECT is(pg_temp.move(pg_temp.ship('sender'), jsonb_build_object('window_start_at', now() + interval '10 minutes')) #>> '{error,code}', 'notice_too_short', 'the notice applies to a move');
SELECT is(pg_temp.move(gen_random_uuid()) #>> '{error,code}', 'pickup_request_not_found', 'a missing pickup is not found');
SELECT is(pg_temp.move(pg_temp.ship('sender'), '{"window_end_at":"9999-12-31T00:00:00Z"}') #>> '{error,code}', 'too_far_ahead', 'the end of a move is limited');
RESET ROLE;
SELECT results_eq($$SELECT organization_id, client_id, sender_id, tracking_number = 'FORGED', metadata->>'source', metadata ? 'status', box_count FROM public.shipments WHERE id = pg_temp.ship('sender')$$,
  $$SELECT pg_temp.id('org'), pg_temp.id('client'), pg_temp.id('sender'), FALSE, 'portal', FALSE, 3$$, 'scope comes from the session, and other fields are ignored');
SELECT is((SELECT metadata #>> '{pickup_request,requested_by_user_id}' FROM public.shipments WHERE id = pg_temp.ship('sender')), pg_temp.id('u_sender')::text, 'the pickup names who asked');
SELECT ok((SELECT raw_input !~ 'secret' FROM public.addresses a JOIN public.shipments s ON s.origin_address_id = a.id WHERE s.id = pg_temp.ship('sender')), 'unknown address fields are dropped');
SELECT is((SELECT count(*) FROM public.decision_log WHERE resource_id = pg_temp.ship('sender') AND decision_point IN ('portal_pickup_request_v1', 'pickup_request_reschedule_v1')), 2::bigint, 'the request and the move are in the decision log');

-- Client and other callers.
SELECT pg_temp.act(pg_temp.id('u_client'));
SET LOCAL ROLE authenticated;
INSERT INTO got SELECT 'client', pg_temp.ask(jsonb_build_object('idempotency_key', 'same-key', 'sender_id', pg_temp.id('sibling')));
SELECT is((SELECT value->>'created' FROM got WHERE step = 'client'), 'true', 'the same key from the client is its own request');
SELECT is((pg_temp.move(pg_temp.ship('sender')))->>'ok', 'true', 'a client moves a pickup of its sender');
SELECT throws_ok(format('SELECT pg_temp.ask(%L::jsonb)', jsonb_build_object('sender_id', pg_temp.id('sender2'))), '42501', 'portal_pickup: sender_denied', 'a client cannot name another client''s sender');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.move(pg_temp.ship('client')) #>> '{error,code}', 'pickup_request_not_found', 'a sender cannot move a sibling''s pickup');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_client2'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.move(pg_temp.ship('sender')) #>> '{error,code}', 'pickup_request_not_found', 'another client cannot move it');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_client3'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.move(pg_temp.ship('sender')) #>> '{error,code}', 'pickup_request_not_found', 'nor another tenant''s client');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_ops'));
SET LOCAL ROLE authenticated;
SELECT throws_ok('SELECT pg_temp.ask()', '42501', 'portal_pickup: client_scope_required', 'staff do not use the portal request');
RESET ROLE;
UPDATE public.users SET user_type = 'billing_viewer' WHERE id = pg_temp.id('u_sibling');
SELECT pg_temp.act(pg_temp.id('u_sibling'));
SET LOCAL ROLE authenticated;
SELECT throws_ok('SELECT pg_temp.ask()', '42501', 'portal_pickup: capability_denied', 'a role without pickups.request is refused');
SELECT throws_ok('SELECT pg_temp.move(gen_random_uuid())', '42501', 'portal_pickup: capability_denied', 'for a move too');
RESET ROLE;
SET LOCAL ROLE anon;
SELECT throws_ok($$SELECT public.portal_pickup_request_v1('{}')$$, '42501', NULL, 'anon cannot ask');
SELECT throws_ok($$SELECT public.portal_pickup_reschedule_v1('{}')$$, '42501', NULL, 'anon cannot move');
RESET ROLE;

-- Suspended sender, then suspended client.
UPDATE public.senders SET status = 'suspended' WHERE id = pg_temp.id('sender');
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.ask() #>> '{error,code}', 'account_inactive', 'a suspended sender asks for no pickup');
SELECT is(pg_temp.move(pg_temp.ship('sender')) #>> '{error,code}', 'account_inactive', 'and moves none');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_client'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.ask(jsonb_build_object('sender_id', pg_temp.id('sender'))) #>> '{error,code}', 'sender_inactive', 'its client cannot ask for it either');
SELECT is(pg_temp.ask()->>'ok', 'true', 'but still asks for itself');
RESET ROLE;
UPDATE public.senders SET status = 'active' WHERE id = pg_temp.id('sender');
UPDATE public.clients SET status = 'suspended' WHERE id = pg_temp.id('client');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.ask() #>> '{error,code}', 'account_inactive', 'a suspended client asks for no pickup');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.ask() #>> '{error,code}', 'account_inactive', 'nor does a sender of a suspended client');
RESET ROLE;
UPDATE public.clients SET status = 'active' WHERE id = pg_temp.id('client');

-- A pickup that is done, and the tenant policy off.
UPDATE public.shipments SET status = 'in_transit' WHERE id = pg_temp.ship('client');
SELECT pg_temp.act(pg_temp.id('u_client'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.move(pg_temp.ship('client')), '{"ok":false,"error":{"code":"pickup_status_not_allowed"}}'::jsonb, 'a collected pickup stays, and the reply has no operator detail');
RESET ROLE;
DO $off$ BEGIN
  PERFORM public.upsert_settings_value_v1('pickup_policy', 'tenant', pg_temp.id('org'),
    public.pickup_policy_default_v1() || '{"portal":{"request_enabled":false,"reschedule_enabled":false}}', 1, 'Rollback-only');
END $off$;
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.ask() #>> '{error,code}', 'pickup_request_disabled', 'a tenant can turn portal requests off');
SELECT is(pg_temp.move(pg_temp.ship('sender')) #>> '{error,code}', 'pickup_reschedule_disabled', 'and portal changes');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
