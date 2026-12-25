-- pgTAP: a client or sender asks to cancel or return its own shipment, and only a reviewer changes the shipment.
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
INSERT INTO ids (name) SELECT unnest(ARRAY['new1', 'new2', 'new3', 'new4', 'old', 'moving', 'done', 'done2', 'sib', 'oth', 'ten', 'r', 'r2', 'r3', 'u_support']);
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
VALUES (pg_temp.id('u_support'), pg_temp.id('org'), pg_temp.id('u_support') || '@example.test', 'u_support', 'ops_admin', 'active', 'tenant');
INSERT INTO public.recipients (id, organization_id, client_id, name, phone_number) VALUES
  (pg_temp.id('r'), pg_temp.id('org'), pg_temp.id('client'), 'Recipient', '+966500000201'),
  (pg_temp.id('r2'), pg_temp.id('org'), pg_temp.id('client2'), 'Recipient', '+966500000202'),
  (pg_temp.id('r3'), pg_temp.id('org2'), pg_temp.id('client3'), 'Recipient', '+966500000203');
INSERT INTO public.shipments (id, organization_id, client_id, sender_id, recipient_id, service_type, tracking_number, status, box_count, created_at)
SELECT pg_temp.id(v.name), pg_temp.id(v.org), pg_temp.id(v.client), pg_temp.id(v.sender), pg_temp.id(v.r), 'delivery', 'PCR' || upper(v.name), v.status, 1, now() - v.age::interval
  FROM (VALUES
    ('new1', 'org', 'client', 'sender', 'r', 'pending', '1 hour'), ('new2', 'org', 'client', 'sender', 'r', 'pending', '1 hour'),
    ('new3', 'org', 'client', 'sender', 'r', 'pending', '1 hour'), ('new4', 'org', 'client', NULL, 'r', 'pending', '1 hour'), ('old', 'org', 'client', 'sender', 'r', 'pending', '3 days'),
    ('moving', 'org', 'client', 'sender', 'r', 'in_transit', '1 hour'), ('done', 'org', 'client', 'sender', 'r', 'delivered', '3 days'), ('done2', 'org', 'client', 'sender', 'r', 'delivered', '3 days'),
    ('sib', 'org', 'client', 'sibling', 'r', 'pending', '1 hour'), ('oth', 'org', 'client2', 'sender2', 'r2', 'pending', '1 hour'), ('ten', 'org2', 'client3', 'sender3', 'r3', 'pending', '1 hour')
  ) v(name, org, client, sender, r, status, age);
CREATE FUNCTION pg_temp.ask(p_ship text, p_type text, p_reason text, p_key uuid DEFAULT gen_random_uuid()) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT api.shipment_change_request_submit_v1(jsonb_build_object('shipment_id', pg_temp.id(p_ship), 'client_request_id', p_key,
    'request_type', p_type, 'payload', jsonb_strip_nulls(jsonb_build_object('reason', p_reason)))) $f$;
CREATE FUNCTION pg_temp.kind(p_ship text, p_type text) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT item FROM jsonb_array_elements(api.shipment_change_request_status_v1(pg_temp.id(p_ship))->'request_types') item WHERE item->>'request_type' = p_type $f$;
CREATE FUNCTION pg_temp.review(p_ship text, p_type text, p_decision text, p_reason text DEFAULT NULL) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT public.public_tracking_review_request_v1(jsonb_build_object('decision', p_decision, 'reason', p_reason, 'support_case_id',
    (SELECT id FROM public.support_cases WHERE resource_id = pg_temp.id(p_ship) AND request_type_key = p_type ORDER BY created_at DESC LIMIT 1))) $f$;

-- Sender asks.
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.kind('new1', 'cancel'), '{"request_type":"cancel","allowed":true}'::jsonb, 'a new shipment can be asked to cancel');
SELECT is(pg_temp.kind('new1', 'return')->>'reason', 'shipment_status_not_allowed', 'but not to return');
SELECT is(pg_temp.kind('old', 'cancel')->>'reason', 'shipment_delete_window_expired', 'the staff cancellation window applies');
SELECT is(pg_temp.kind('done', 'return')->>'allowed', 'true', 'a delivered shipment can be asked to return');
SELECT is(pg_temp.ask('new1', 'cancel', NULL) #>> '{error,code}', 'reason_required', 'a cancellation needs a reason');
SELECT is(pg_temp.ask('new1', 'cancel', '  ') #>> '{error,code}', 'reason_required', 'an empty reason is no reason');
SELECT is(pg_temp.ask('moving', 'cancel', 'late') #>> '{error,code}', 'operation_not_allowed', 'a moving shipment is refused');
SELECT is(pg_temp.ask('new1', 'delete', 'x') #>> '{error,code}', 'invalid_request', 'an unknown kind is refused');
SELECT is((SELECT jsonb_build_array(r->'ok', r->'submitted', r->'outcome') FROM pg_temp.ask('new1', 'cancel', 'ordered twice', pg_temp.id('org')) r), '[true, true, "pending_review"]'::jsonb, 'the request is saved for review');
SELECT is((SELECT jsonb_build_array(r->'ok', r->'deduped') FROM pg_temp.ask('new1', 'cancel', 'ordered twice', pg_temp.id('org')) r), '[true, true]'::jsonb, 'a repeat saves nothing new');
SELECT is(pg_temp.ask('new1', 'cancel', 'again') #>> '{error,code}', 'request_already_pending', 'one open request per kind');
SELECT is((SELECT status FROM public.shipments WHERE id = pg_temp.id('new1')), 'pending', 'asking changes no shipment');
SELECT is((SELECT jsonb_build_array(r->'request_type', r->'requested_by', r->'state', r #> '{requested_value,reason}') FROM jsonb_array_elements(api.shipment_change_request_status_v1(pg_temp.id('new1'))->'requests') r),
  '["cancel", "sender", "pending_review", "ordered twice"]'::jsonb, 'the sender reads its request back');
SELECT is(pg_temp.ask(ship, 'cancel', 'x') #>> '{error,code}', 'request_not_found', 'a sender cannot ask for ' || ship) FROM unnest(ARRAY['sib', 'new4', 'oth', 'ten', 'org']) ship;
SELECT ok((pg_temp.ask('done', 'return', 'wrong item')->>'ok')::boolean, 'a sender asks for a return');
SELECT throws_ok($$SELECT pg_temp.review('new1', 'cancel', 'approved')$$, '42501', NULL, 'the requester cannot approve');
SELECT throws_ok($$SELECT public.shipment_amend_cancel_v1(jsonb_build_object('shipment_id', pg_temp.id('new1'), 'operation', 'cancel'))$$, '42501', NULL, 'nor cancel it directly');
RESET ROLE;

-- Client asks.
SELECT pg_temp.act(pg_temp.id('u_client'));
SET LOCAL ROLE authenticated;
SELECT ok((pg_temp.ask('new2', 'cancel', 'client reason')->>'ok')::boolean, 'a client asks to cancel a shipment of its sender');
SELECT ok((pg_temp.ask('new4', 'cancel', 'no sender')->>'ok')::boolean, 'and one with no sender');
SELECT is((SELECT requester_channel FROM public.support_cases WHERE resource_id = pg_temp.id('new2')), 'portal_client', 'the request names the client channel');
SELECT is(pg_temp.ask(ship, 'cancel', 'x') #>> '{error,code}', 'request_not_found', 'a client cannot ask for ' || ship) FROM unnest(ARRAY['oth', 'ten']) ship;
SELECT is((SELECT r #>> '{requested_value,reason}' FROM jsonb_array_elements(api.shipment_change_request_status_v1(pg_temp.id('new1'))->'requests') r), 'ordered twice', 'a client reads its sender''s request');
SELECT throws_ok($$SELECT pg_temp.review('new2', 'cancel', 'approved')$$, '42501', NULL, 'a client cannot approve');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
SELECT is((SELECT r - 'support_case_id' - 'created_at' FROM jsonb_array_elements(api.shipment_change_request_status_v1(pg_temp.id('new2'))->'requests') r),
  '{"request_type":"cancel","requested_by":"client","state":"pending_review"}'::jsonb, 'a sender sees that its client asked, not why');
RESET ROLE;

-- The recipient page does not report the request.
INSERT INTO public.tracking_sessions (organization_id, client_id, sender_id, shipment_id, status, token, expires_at)
VALUES (pg_temp.id('org'), pg_temp.id('client'), pg_temp.id('sender'), pg_temp.id('new1'), 'active', 'pcr-token', now() + interval '1 day');
SELECT is((SELECT jsonb_build_array(r->'ok', r #> '{tracking,request}') FROM public.public_tracking_session_v1('{"session_token":"pcr-token","ip_hash":"pcr"}') r), '[true, null]'::jsonb, 'the recipient is not shown the cancellation request');

-- A reviewer without shipments.write.
DO $scope$
DECLARE v_policy jsonb; v_schema int;
BEGIN
  SELECT policy INTO STRICT v_policy FROM public.resolve_access_control_policy_v1('tenant', pg_temp.id('org'), FALSE);
  SELECT version INTO STRICT v_schema FROM public.schema_registry WHERE category = 'access_control_policy' AND is_active ORDER BY version DESC LIMIT 1;
  v_policy := jsonb_set(v_policy, '{roles}', v_policy->'roles' || '[{"key":"pcr_reviewer","capability_keys":["customer_shipment_changes.write","manual_review.resolve","shipments.read"]}]'::jsonb);
  v_policy := jsonb_set(v_policy, '{assignments}', COALESCE(v_policy->'assignments', '{}') || jsonb_build_object('user_id', jsonb_build_object(pg_temp.id('u_support')::text, '["pcr_reviewer"]'::jsonb)));
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'tenant', pg_temp.id('org'), v_policy, v_schema, 'Rollback-only reviewer');
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'access_control_policy:%';
END;
$scope$;
SELECT pg_temp.act(pg_temp.id('u_support'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.review('new1', 'cancel', 'approved') #>> '{error,code}', 'shipment_write_required', 'approving a cancellation needs shipments.write');
RESET ROLE;
SELECT is((SELECT jsonb_build_array(s.status, c.status, c.status_reason) FROM public.shipments s JOIN public.support_cases c ON c.resource_id = s.id WHERE s.id = pg_temp.id('new1')),
  '["pending", "open", "apply_failed_pending_review"]'::jsonb, 'the shipment and the request stay as they were');

-- Staff decide.
SELECT pg_temp.act(pg_temp.id('u_ops'));
SET LOCAL ROLE authenticated;
SELECT is((SELECT jsonb_build_array(r->'ok', r->'outcome') FROM pg_temp.review('new1', 'cancel', 'approved') r), '[true, "applied"]'::jsonb, 'staff approve the cancellation');
SELECT is((SELECT status FROM public.shipments WHERE id = pg_temp.id('new1')), 'cancelled', 'and the shipment is cancelled');
SELECT is((SELECT jsonb_build_array(r->'ok', r->'already_processed') FROM pg_temp.review('new1', 'cancel', 'approved') r), '[true, true]'::jsonb, 'a second approval changes nothing');
SELECT is(pg_temp.review('new2', 'cancel', 'rejected', 'already packed')->>'outcome', 'rejected', 'staff reject another');
SELECT is((SELECT status FROM public.shipments WHERE id = pg_temp.id('new2')), 'pending', 'and that shipment stays');
SELECT is((SELECT jsonb_build_array(r->'ok', r->'outcome', r->'error') FROM pg_temp.review('done', 'return', 'approved') r), '[true, "applied", null]'::jsonb, 'staff approve the return');
RESET ROLE;
SELECT is((SELECT count(*) FROM public.shipments WHERE client_id = pg_temp.id('client') AND metadata->>'original_shipment_id' = pg_temp.id('done')::text), 1::bigint, 'one return shipment is created');
SELECT ok(EXISTS (SELECT 1 FROM public.support_case_events e JOIN public.support_cases c ON c.id = e.support_case_id WHERE c.resource_id = pg_temp.id('new1') AND e.event_type = 'applied' AND e.actor_user_id = pg_temp.id('u_ops') AND e.payload ? 'shipment_action_id'), 'the case records who approved and the shipment action');
SELECT pg_temp.act(pg_temp.id('u_client'));
SET LOCAL ROLE authenticated;
SELECT is((SELECT r->>'decision_reason' FROM jsonb_array_elements(api.shipment_change_request_status_v1(pg_temp.id('new2'))->'requests') r), 'already packed', 'the client reads why it was rejected');
RESET ROLE;

-- The shipment moved on after the request: approval is refused by the shipment policy.
UPDATE public.shipments SET status = 'in_transit' WHERE id = pg_temp.id('new4');
SELECT pg_temp.act(pg_temp.id('u_ops'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.review('new4', 'cancel', 'approved') #>> '{error,code}', 'shipment_status_not_allowed', 'a shipment that moved on is not cancelled');
RESET ROLE;

-- A closed request stays closed, and a staff comment on a failed approval is not the client's rejection reason.
INSERT INTO ids (name) SELECT unnest(ARRAY['shut', 'void', 'busy', 'fail', 'secret']);
INSERT INTO public.shipments (id, organization_id, client_id, sender_id, recipient_id, service_type, tracking_number, status, box_count, created_at)
SELECT pg_temp.id(name), pg_temp.id('org'), pg_temp.id('client'), pg_temp.id('sender'), pg_temp.id('r'), 'delivery', 'PCR' || upper(name), 'pending', 1, now()
  FROM unnest(ARRAY['shut', 'void', 'busy', 'fail', 'secret']) name;
CREATE FUNCTION pg_temp.case_of(p_ship text) RETURNS uuid LANGUAGE sql SECURITY DEFINER AS $f$ SELECT id FROM public.support_cases WHERE resource_id = pg_temp.id(p_ship) $f$;
CREATE FUNCTION pg_temp.ship_status(p_ship text) RETURNS text LANGUAGE sql SECURITY DEFINER AS $f$ SELECT status FROM public.shipments WHERE id = pg_temp.id(p_ship) $f$;
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
SELECT ok((pg_temp.ask(ship, 'cancel', 'sender words')->>'ok')::boolean, 'a request to work with: ' || ship) FROM unnest(ARRAY['shut', 'void', 'busy', 'fail']) ship;
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_client'));
SET LOCAL ROLE authenticated;
SELECT ok((pg_temp.ask('secret', 'cancel', 'private client words')->>'ok')::boolean, 'and one of the client');
RESET ROLE;
UPDATE public.support_cases SET status = 'canceled' WHERE id = pg_temp.case_of('void');
UPDATE public.support_cases SET status = 'in_progress' WHERE id = pg_temp.case_of('busy');
SELECT pg_temp.act(pg_temp.id('u_ops'));
SET LOCAL ROLE authenticated;
SELECT is(public.resolve_support_case_v1(jsonb_build_object('support_case_id', pg_temp.case_of('shut'), 'close', TRUE, 'resolution', 'client is on our watch list'))->>'status', 'closed', 'staff close a request without a decision');
SELECT is(pg_temp.review(ship, 'cancel', decision) #>> '{error,code}', 'request_closed', format('a %s request cannot be %s', ship, decision))
  FROM (VALUES ('shut', 'approved'), ('shut', 'rejected'), ('void', 'approved')) v(ship, decision);
SELECT is(pg_temp.ship_status(ship), 'pending', ship || ' leaves the shipment as it was') FROM unnest(ARRAY['shut', 'void']) ship;
RESET ROLE;
SELECT is(public.public_tracking_apply_support_case_v1(jsonb_build_object('support_case_id', pg_temp.case_of('shut'))) #>> '{error,code}', 'request_closed', 'nor can it be applied directly');
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.kind('busy', 'cancel')->>'reason', 'request_already_pending', 'a request in progress is still pending for the sender');
SELECT is(pg_temp.ask('busy', 'cancel', 'again') #>> '{error,code}', 'request_already_pending', 'so it cannot ask twice');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_ops'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.review('busy', 'cancel', 'approved')->>'outcome', 'applied', 'and staff can still approve it');
SELECT is(public.resolve_support_case_v1(jsonb_build_object('support_case_id', pg_temp.case_of('busy'), 'close', TRUE, 'resolution', 'done'))->>'status', 'closed', 'closing it afterwards');
SELECT is((SELECT jsonb_build_array(r->'ok', r->'outcome', r->'already_processed') FROM pg_temp.review('busy', 'cancel', 'approved') r), '[true, "applied", true]'::jsonb, 'keeps the answer that it was applied');
RESET ROLE;
UPDATE public.shipments SET status = 'in_transit' WHERE id = pg_temp.id('fail');
SELECT pg_temp.act(pg_temp.id('u_ops'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.review('fail', 'cancel', 'approved', 'they always complain') #>> '{error,code}', 'shipment_status_not_allowed', 'an approval with a staff comment does not work');
SELECT is(pg_temp.review('fail', 'cancel', 'rejected')->>'outcome', 'rejected', 'and the request is rejected without a reason');
RESET ROLE;
SELECT ok(EXISTS (SELECT 1 FROM public.support_case_events WHERE support_case_id = pg_temp.case_of('fail') AND event_type = 'apply_failed' AND payload->>'reason' = 'they always complain'), 'the comment stays in the staff history');

-- What the client and the sender read of all this, through every way in.
CREATE FUNCTION pg_temp.reads(p_resource text, p_case uuid) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT api.ui_list_resource_v1(p_resource, jsonb_build_object('type', 'group', 'op', 'and', 'rules', jsonb_build_array(
    jsonb_build_object('type', 'rule', 'key', 'support_case_id', 'op', 'eq', 'value', p_case))), 100, 0, NULL)->'items' $f$;
CREATE FUNCTION pg_temp.everything() RETURNS text LANGUAGE sql AS $f$
  SELECT concat_ws(' ', (SELECT jsonb_agg(to_jsonb(c)) FROM api.support_cases c), (SELECT jsonb_agg(to_jsonb(m)) FROM api.support_messages m),
    (SELECT jsonb_agg(to_jsonb(e)) FROM api.support_case_events e), api.ui_list_resource_v1('support_cases', NULL, 100), api.ui_list_resource_v1('customer_shipment_changes', NULL, 100),
    api.ui_list_resource_v1('support_case_events', NULL, 100), api.ui_list_resource_v1('support_messages', NULL, 100),
    api.ui_list_resource_v1('support_case_directory', NULL, 100), api.ui_list_resource_v1('support_message_directory', NULL, 100)) $f$;
UPDATE public.support_cases SET assigned_to = pg_temp.id('u_ops'), assigned_at = now(), tags = ARRAY['watch-tag'] WHERE id IN (pg_temp.case_of('shut'), pg_temp.case_of('secret'));
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
SELECT is((SELECT r - 'support_case_id' - 'created_at' - 'resolved_at' - 'requested_value' FROM jsonb_array_elements(api.shipment_change_request_status_v1(pg_temp.id('fail'))->'requests') r),
  '{"request_type":"cancel","requested_by":"sender","state":"rejected"}'::jsonb, 'the staff comment is not given as the reason');
SELECT ok(pg_temp.everything() ~ 'sender words', 'a sender reads its own requests');
SELECT ok(pg_temp.everything() !~ 'private client words', 'but not its client''s reason');
SELECT is((SELECT count(*) FROM api.support_cases WHERE id = pg_temp.case_of('secret')), 0::bigint, 'nor that request');
SELECT is((SELECT count(*) FROM api.support_messages WHERE support_case_id = pg_temp.case_of('secret')) + (SELECT count(*) FROM api.support_case_events WHERE support_case_id = pg_temp.case_of('secret')), 0::bigint, 'nor its messages and events');
SELECT is(api.ui_get_resource_v1('customer_shipment_changes', pg_temp.case_of('secret')), NULL, 'nor by its address');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_client'));
SET LOCAL ROLE authenticated;
SELECT ok(pg_temp.everything() ~ 'private client words' AND pg_temp.everything() ~ 'sender words', 'a client reads its own and its senders'' requests');
SELECT is((SELECT jsonb_build_array(assigned_to, assigned_at, status_reason, tags) FROM api.support_cases WHERE id = pg_temp.case_of('shut')), '[null, null, null, []]'::jsonb, 'without who handles it, why it was closed and staff tags');
SELECT is((SELECT count(*) FROM api.support_case_events WHERE payload <> '{}' OR actor_user_id NOT IN (pg_temp.id('u_client'))), 0::bigint, 'case events carry no payload and no staff user');
SELECT ok(jsonb_array_length(pg_temp.reads('support_case_events', pg_temp.case_of('shut'))) >= 2, 'but the history itself is there');
SELECT is((SELECT count(*) FROM public.support_case_tags), 0::bigint, 'tag history is for staff');
SELECT is((api.ui_get_resource_v1('customer_shipment_changes', pg_temp.case_of('secret')) #>> '{metadata,notes}'), 'private client words', 'the change screen still has the client''s words');
SELECT ok(api.ui_get_resource_v1('customer_shipment_changes', pg_temp.case_of('secret')) #> '{metadata}' ?& ARRAY['before_snapshot', 'requested_snapshot', 'current_snapshot', 'changed_fields'], 'and the values it compares');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_client'));
SET LOCAL ROLE authenticated;
SELECT ok(pg_temp.everything() !~ concat_ws('|', pg_temp.id('u_ops'), 'watch list', 'always complain', 'watch-tag', 'review_task', 'policy_versions'), 'a client finds no staff detail anywhere');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
SELECT ok(pg_temp.everything() !~ concat_ws('|', pg_temp.id('u_ops'), 'watch list', 'always complain', 'watch-tag', 'review_task', 'policy_versions'), 'a sender finds no staff detail anywhere');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_ops'));
SET LOCAL ROLE authenticated;
SELECT ok(pg_temp.everything() ~ 'watch list' AND pg_temp.everything() ~ 'watch-tag' AND pg_temp.everything() ~ pg_temp.id('u_ops')::text AND pg_temp.everything() ~ 'private client words', 'staff read all of it as before');
RESET ROLE;

-- Tenant policy off.
DO $off$
DECLARE v_policy jsonb;
BEGIN
  v_policy := public.resolve_shipment_operation_policy_v1(jsonb_build_object('organization_id', pg_temp.id('org')));
  PERFORM public.upsert_settings_value_v1('shipment_operation_policy', 'tenant', pg_temp.id('org'),
    jsonb_set(v_policy, '{delete,customer_request,enabled}', 'false'), 1, 'Rollback-only');
END;
$off$;
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.kind('new3', 'cancel')->>'reason', 'request_type_disabled', 'a tenant can turn cancellation requests off');
SELECT is(pg_temp.ask('new3', 'cancel', 'x') #>> '{error,code}', 'request_type_disabled', 'and then they are refused');
SELECT is(pg_temp.kind('done2', 'return')->>'allowed', 'true', 'while returns stay on');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_ops'));
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT pg_temp.ask('new3', 'cancel', 'x')$$, '42501', NULL, 'staff do not use the client request');
RESET ROLE;
UPDATE public.users SET user_type = 'billing_viewer' WHERE id = pg_temp.id('u_client');
SELECT pg_temp.act(pg_temp.id('u_client'));
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT pg_temp.ask('new3', 'cancel', 'x')$$, '42501', 'shipment change request requires customer_shipment_changes.request capability', 'a client user without the capability is refused');
RESET ROLE;
SET LOCAL ROLE anon;
SELECT throws_ok($$SELECT public.shipment_change_request_submit_v1('{}')$$, '42501', NULL, 'anon cannot ask');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
