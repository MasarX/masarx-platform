-- pgTAP: a client or sender cannot ask to change or cancel a shipment whose delivery route is final.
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
  'org', 'org2', 'client', 'client2', 'client3', 'sender', 'sibling', 'sender2', 'sender3', 'r', 'plan', 'key',
  'u_sender', 'u_sibling', 'u_client', 'u_client2', 'u_sender3', 'u_ops', 'held', 'asked', 'done', 'free', 'legacy', 'legacy_asked']);
CREATE FUNCTION pg_temp.id(p_name text) RETURNS uuid LANGUAGE sql STABLE AS $id$ SELECT id FROM pg_temp.ids WHERE name = p_name $id$;
GRANT SELECT ON ids TO PUBLIC;

INSERT INTO public.organizations (id, name, slug) VALUES
  (pg_temp.id('org'), 'Freeze tenant', 'pcf-' || pg_temp.id('org')), (pg_temp.id('org2'), 'Other tenant', 'pcf-' || pg_temp.id('org2'));
INSERT INTO public.clients (id, organization_id, name, slug, status)
SELECT pg_temp.id(c.name), pg_temp.id(c.org), c.name, 'pcf-' || pg_temp.id(c.name), 'active'
  FROM (VALUES ('client', 'org'), ('client2', 'org'), ('client3', 'org2')) c(name, org);
INSERT INTO public.senders (id, client_id, name, status)
SELECT pg_temp.id(s.name), pg_temp.id(s.client), s.name, 'active'
  FROM (VALUES ('sender', 'client'), ('sibling', 'client'), ('sender2', 'client2'), ('sender3', 'client3')) s(name, client);
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT pg_temp.id(u.name), pg_temp.id(u.org), pg_temp.id(u.name) || '@example.test', u.name, u.user_type, 'active', u.scope, pg_temp.id(u.scope_name)
  FROM (VALUES
    ('u_sender', 'org', 'sender_user', 'sender', 'sender'), ('u_sibling', 'org', 'sender_user', 'sender', 'sibling'),
    ('u_client', 'org', 'client_admin', 'client', 'client'), ('u_client2', 'org', 'client_admin', 'client', 'client2'),
    ('u_sender3', 'org2', 'sender_user', 'sender', 'sender3'), ('u_ops', 'org', 'ops_admin', 'tenant', NULL)
  ) AS u(name, org, user_type, scope, scope_name);
INSERT INTO public.recipients (id, organization_id, client_id, name, phone_number)
VALUES (pg_temp.id('r'), pg_temp.id('org'), pg_temp.id('client'), 'Recipient', '+966500000301');
INSERT INTO public.shipments (id, organization_id, client_id, sender_id, recipient_id, service_type, tracking_number, status, box_count, created_at)
SELECT pg_temp.id(v.name), pg_temp.id('org'), pg_temp.id('client'), pg_temp.id('sender'), pg_temp.id('r'), 'delivery', 'PCF' || upper(v.name), v.status, 1, now() - interval '1 hour'
  FROM (VALUES ('held', 'pending'), ('asked', 'pending'), ('done', 'delivered'), ('free', 'pending')) v(name, status);

-- The sibling sender's policy was saved before amend_lock_after existed, so it must inherit the root rule.
SELECT public.upsert_settings_value_v1('shipment_operation_policy', 'sender', pg_temp.id('sibling'), '{
  "version":1,
  "modify":{"allowed_statuses":["pending"],"allowed_fields":["special_instructions"],"workflow_template_name":"shipment_modify_v1"},
  "delete":{"allowed_statuses":["pending"],"mode":"soft_cancel","target_status":"cancelled","window_hours":24,"workflow_template_name":"shipment_delete_v1"},
  "address":{"allowed_statuses":["pending"]},
  "reschedule":{"allowed_statuses":["pending"]},
  "return":{"allowed_statuses":["pending"]}
}'::jsonb, 1, 'Policy saved before the route freeze rule');
INSERT INTO public.shipments (id, organization_id, client_id, sender_id, recipient_id, service_type, tracking_number, status, box_count, created_at)
SELECT pg_temp.id(name), pg_temp.id('org'), pg_temp.id('client'), pg_temp.id('sibling'), pg_temp.id('r'), 'delivery', 'PCF' || upper(name), 'pending', 1, now() - interval '1 hour'
  FROM unnest(ARRAY['legacy', 'legacy_asked']) name;
SELECT ok(NOT policy ? 'amend_lock_after' AND policy #>> '{delete,window_hours}' = '24', 'the sender policy that wins has no route freeze rule of its own')
  FROM public.resolve_shipment_operation_policy_v1(jsonb_build_object('organization_id', pg_temp.id('org'), 'client_id', pg_temp.id('client'),
    'sender_id', pg_temp.id('sibling'), 'shipment_id', pg_temp.id('legacy'))) policy;

-- The plan is still open, and another tenant's final plan names the same shipment.
INSERT INTO public.route_plans (id, organization_id, status, inputs)
SELECT pg_temp.id('plan'), pg_temp.id('org'), 'solved', jsonb_build_object('stops', jsonb_agg(jsonb_build_object('shipment_id', pg_temp.id(name))))
  FROM unnest(ARRAY['held', 'asked', 'done', 'legacy', 'legacy_asked']) name;
INSERT INTO public.route_plans (organization_id, status, inputs)
VALUES (pg_temp.id('org2'), 'frozen', jsonb_build_object('stops', jsonb_build_array(jsonb_build_object('shipment_id', pg_temp.id('held')))));

CREATE FUNCTION pg_temp.ask(p_ship text, p_type text, p_key uuid DEFAULT gen_random_uuid()) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT api.shipment_change_request_submit_v1(jsonb_build_object('shipment_id', pg_temp.id(p_ship), 'client_request_id', p_key, 'request_type', p_type,
    'payload', jsonb_build_object('reason', 'ordered twice', 'requested_date', current_date + 1, 'address_text', 'Synthetic street',
      'short_national_address', 'RHNJ7781', 'map_pin', '{"lat":24.7136,"lng":46.6753}'::jsonb))) $f$;
CREATE FUNCTION pg_temp.kind(p_ship text, p_type text) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT item FROM jsonb_array_elements(api.shipment_change_request_status_v1(pg_temp.id(p_ship))->'request_types') item WHERE item->>'request_type' = p_type $f$;
CREATE FUNCTION pg_temp.cases(p_ship text) RETURNS bigint LANGUAGE sql SECURITY DEFINER AS $f$ SELECT count(*) FROM public.support_cases WHERE resource_id = pg_temp.id(p_ship) $f$;

-- Before the route is final.
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.kind('held', kind)->>'allowed', 'true', kind || ' is open while the route can still change, whatever another tenant plans')
  FROM unnest(ARRAY['reschedule_date', 'location_change', 'cancel']) kind;
SELECT is(pg_temp.ask('asked', 'cancel', pg_temp.id('key'))->>'submitted', 'true', 'a sender asks to cancel before the route is final');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_sibling'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.kind('legacy', kind)->>'allowed', 'true', kind || ' is open under a policy without a route freeze rule')
  FROM unnest(ARRAY['reschedule_date', 'location_change', 'cancel']) kind;
SELECT is(pg_temp.ask('legacy_asked', 'cancel')->>'submitted', 'true', 'a sender can ask under a policy without a route freeze rule');
RESET ROLE;

UPDATE public.route_plans SET status = 'frozen' WHERE id = pg_temp.id('plan');

-- A sender and its client get the same answer, and nothing is saved.
CREATE FUNCTION pg_temp.check_refused(p_who text) RETURNS SETOF text LANGUAGE plpgsql AS $f$
DECLARE
  v_kind text;
  v_answer jsonb;
BEGIN
  FOREACH v_kind IN ARRAY ARRAY['reschedule_date', 'location_change', 'cancel'] LOOP
    RETURN NEXT is(pg_temp.kind('held', v_kind), jsonb_build_object('request_type', v_kind, 'allowed', FALSE, 'reason', 'shipment_route_frozen'),
      format('%s is told that %s is closed because the route is final', p_who, v_kind));
    v_answer := pg_temp.ask('held', v_kind);
    RETURN NEXT is(v_answer, '{"ok":false,"error":{"code":"operation_not_allowed","reason":"shipment_route_frozen"}}'::jsonb,
      format('%s cannot ask for %s from a form opened earlier', p_who, v_kind));
  END LOOP;
  RETURN NEXT is(pg_temp.cases('held'), 0::bigint, format('nothing %s asked reaches the review queue', p_who));
  RETURN NEXT is(pg_temp.kind('held', 'return')->>'reason', 'shipment_status_not_allowed', format('%s still reads the status reason for a return', p_who));
  RETURN NEXT is(pg_temp.kind('done', 'return')->>'allowed', 'true', format('%s can ask to return a delivered shipment of that route', p_who));
  RETURN NEXT is(pg_temp.kind('free', 'cancel')->>'allowed', 'true', format('%s can ask to cancel a shipment outside the route', p_who));
END;
$f$;
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
SELECT * FROM pg_temp.check_refused('a sender');
SELECT is((SELECT jsonb_build_array(r->'ok', r->'deduped') FROM pg_temp.ask('asked', 'cancel', pg_temp.id('key')) r), '[true, true]'::jsonb, 'sending the earlier request again returns its first answer');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_client'));
SET LOCAL ROLE authenticated;
SELECT * FROM pg_temp.check_refused('a client');
RESET ROLE;

-- A policy without a route freeze rule still closes when the route is final.
SELECT pg_temp.act(pg_temp.id('u_sibling'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.kind('legacy', kind)->>'reason', 'shipment_route_frozen', kind || ' is closed by the inherited route freeze rule')
  FROM unnest(ARRAY['reschedule_date', 'location_change', 'cancel']) kind;
SELECT is(pg_temp.ask('legacy', kind), '{"ok":false,"error":{"code":"operation_not_allowed","reason":"shipment_route_frozen"}}'::jsonb, kind || ' is refused by the inherited route freeze rule')
  FROM unnest(ARRAY['reschedule_date', 'location_change', 'cancel']) kind;
SELECT is(pg_temp.cases('legacy'), 0::bigint, 'nothing refused by the inherited rule reaches the review queue');
RESET ROLE;

-- Nobody else learns that the route is final.
CREATE FUNCTION pg_temp.check_unseen(p_who text) RETURNS SETOF text LANGUAGE plpgsql AS $f$
BEGIN
  RETURN NEXT is(api.shipment_change_request_status_v1(pg_temp.id('held')), '{"ok":false,"error":{"code":"request_not_found"}}'::jsonb, p_who || ' reads only not found');
  RETURN NEXT is(pg_temp.ask('held', 'cancel'), '{"ok":false,"error":{"code":"request_not_found"}}'::jsonb, p_who || ' is refused with the same answer');
END;
$f$;
SELECT pg_temp.act(pg_temp.id('u_sibling'));
SET LOCAL ROLE authenticated;
SELECT * FROM pg_temp.check_unseen('another sender of the client');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_client2'));
SET LOCAL ROLE authenticated;
SELECT * FROM pg_temp.check_unseen('another client');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_sender3'));
SET LOCAL ROLE authenticated;
SELECT * FROM pg_temp.check_unseen('a sender of another tenant');
RESET ROLE;

-- A request from before the freeze cannot cancel the shipment after it.
SELECT pg_temp.act(pg_temp.id('u_ops'));
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT pg_temp.ask('held', 'cancel')$$, '42501', NULL, 'staff do not use the client request');
SELECT is(public.public_tracking_review_request_v1(jsonb_build_object('decision', 'approved', 'support_case_id',
  (SELECT id FROM public.support_cases WHERE resource_id = pg_temp.id('asked')))) #>> '{error,code}', 'shipment_route_frozen', 'staff cannot approve it');
RESET ROLE;
SELECT is((SELECT jsonb_build_array(s.status, c.status) FROM public.shipments s JOIN public.support_cases c ON c.resource_id = s.id WHERE s.id = pg_temp.id('asked')),
  '["pending", "open"]'::jsonb, 'the shipment and the request stay as they were');

-- The route is called off.
UPDATE public.route_plans SET status = 'canceled' WHERE id = pg_temp.id('plan');
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.ask('held', 'cancel')->>'submitted', 'true', 'a sender can ask again once the route is called off');
RESET ROLE;

-- Execute rights stay as they were.
SELECT is(has_function_privilege(role, fn, 'EXECUTE'), role = 'authenticated', format('%s: execute on %s', role, fn))
  FROM unnest(ARRAY['authenticated', 'anon', 'service_role']) role,
       unnest(ARRAY['public.shipment_change_request_submit_v1(jsonb)', 'public.shipment_change_request_status_v1(uuid)']) fn;

SELECT * FROM finish();
ROLLBACK;
