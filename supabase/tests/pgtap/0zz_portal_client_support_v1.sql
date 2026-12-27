-- pgTAP: default client and sender roles use support for their own cases only.
-- The case and message writes accept no field that steers a workflow, reads as staff or attaches a file.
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
CREATE TEMP TABLE seen (step text PRIMARY KEY, value jsonb);
GRANT ALL ON seen TO PUBLIC;
INSERT INTO public.shipments (id, organization_id, client_id, sender_id, service_type, tracking_number, status)
SELECT gen_random_uuid(), pg_temp.id(v.org), pg_temp.id(v.client), pg_temp.id(v.sender), 'delivery', v.tracking, 'pending'
  FROM (VALUES ('org', 'client', 'sender', 'PCSOWN1'), ('org', 'client', 'sibling', 'PCSSIB1'), ('org', 'client2', 'sender2', 'PCSOTH1')) v(org, client, sender, tracking);
INSERT INTO public.support_cases (organization_id, client_id, sender_id, status, priority, subject)
SELECT pg_temp.id(v.org), pg_temp.id(v.client), pg_temp.id(v.sender), 'open', 'medium', v.subject
  FROM (VALUES ('org', 'client', 'sender', 'case sender'), ('org', 'client', 'sibling', 'case sibling'), ('org', 'client', NULL, 'case client'),
    ('org', 'client2', 'sender2', 'case other client'), ('org2', 'client3', 'sender3', 'case other tenant')) v(org, client, sender, subject);
INSERT INTO public.support_messages (support_case_id, organization_id, direction, channel, body)
SELECT id, organization_id, 'outbound', 'in_app', 'reply on ' || subject FROM public.support_cases WHERE subject LIKE 'case %';
INSERT INTO public.support_messages (support_case_id, organization_id, direction, channel, body)
SELECT id, organization_id, 'internal', 'internal', 'internal on ' || subject FROM public.support_cases WHERE subject = 'case sender';

-- Client.
SELECT pg_temp.act(pg_temp.id('u_client'));
SET LOCAL ROLE authenticated;
SELECT ok(public.user_has_capability_v1('support.read') AND public.user_has_capability_v1('support.write'), 'the default client role holds support.read and support.write');
SELECT is((SELECT array_agg(subject ORDER BY subject) FROM public.support_cases), ARRAY['case client', 'case sender', 'case sibling'], 'a client reads its own and its senders'' cases');
SELECT is((SELECT count(*) FROM public.support_messages), 3::bigint, 'a client reads the replies on them, not the internal note');
INSERT INTO seen SELECT 'client_case', public.create_support_case_v1(jsonb_build_object(
  'client_id', pg_temp.id('client'), 'subject', 'forged', 'priority', 'urgent', 'sla_minutes', 1,
  'resource_type', 'shipment', 'resource_id', (SELECT id FROM public.shipments WHERE tracking_number = 'PCSOWN1'),
  'idempotency_key', 'pct-1',
  'metadata', jsonb_build_object('source', 'public_tracking', 'request_type', 'cancel', 'requester_channel', 'portal_client',
    'tracking_number', 'PCSOTH1', 'review_task', jsonb_build_object('task_id', gen_random_uuid()))));
SELECT is((SELECT metadata FROM public.support_cases WHERE subject = 'forged'), '{"tracking_number":"PCSOWN1"}'::jsonb,
  'a client case keeps only the tracking number of its linked shipment');
SELECT results_eq($$SELECT priority, sla_minutes, sla_due_at::text, request_source FROM public.support_cases WHERE subject = 'forged'$$,
  $$VALUES ('medium', NULL::int, NULL::text, NULL::text)$$, 'a client sets neither priority, deadline nor request source');
CREATE FUNCTION pg_temp.again(p_patch jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $f$
  SELECT public.create_support_case_v1(jsonb_build_object('client_id', pg_temp.id('client'), 'subject', 'same request', 'priority', 'medium', 'channel', 'in_app',
    'resource_type', 'shipment', 'resource_id', (SELECT id FROM public.shipments WHERE tracking_number = 'PCSOWN1'), 'idempotency_key', 'pct-2') || p_patch) $f$;
INSERT INTO seen SELECT 'again', pg_temp.again();
SELECT is(pg_temp.again()->>'support_case_id', (SELECT value->>'support_case_id' FROM seen WHERE step = 'again'), 'a repeated client request returns the same case');
SELECT throws_ok(format('SELECT pg_temp.again(%L)', patch), '23505', 'create_support_case_v1: idempotency_key_conflict', 'the same key is refused with ' || patch)
  FROM unnest(ARRAY['{"subject":"other"}', '{"resource_type":null,"resource_id":null}', '{"channel":"email"}']) patch;
SELECT lives_ok($$SELECT public.send_support_message_v1(jsonb_build_object('support_case_id', (SELECT id FROM public.support_cases WHERE subject = 'case client'),
  'direction', 'inbound', 'channel', 'in_app', 'body', 'client words', 'metadata', jsonb_build_object('request_outcome', 'applied')))$$, 'a client answers on its case');
SELECT is((SELECT metadata FROM public.support_messages WHERE body = 'client words'), '{}'::jsonb, 'message metadata from a client is dropped');
SELECT throws_ok($$SELECT public.send_support_message_v1(jsonb_build_object('support_case_id', (SELECT id FROM public.support_cases WHERE subject = 'case client'),
  'direction', 'outbound', 'channel', 'in_app', 'body', 'as staff'))$$, '42501', 'send_support_message_v1: support_message_type_denied', 'a client cannot write as staff');
SELECT throws_ok($$SELECT public.send_support_message_v1(jsonb_build_object('support_case_id', (SELECT id FROM public.support_cases WHERE subject = 'case client'),
  'direction', 'inbound', 'channel', 'in_app', 'body', 'file', 'artifact_id', gen_random_uuid()))$$, '42501', 'send_support_message_v1: support_message_type_denied', 'a client cannot attach a stored file');
SELECT throws_ok(format('SELECT public.create_support_case_v1(%L::jsonb)', jsonb_build_object('client_id', pg_temp.id('client2'), 'subject', 'x')),
  '42501', 'create_support_case_v1: support_case_scope_denied', 'a client cannot open a case for another client');
SELECT throws_ok(format('SELECT public.%I(%L::jsonb)', fn, jsonb_build_object('support_case_id', (SELECT id FROM public.support_cases WHERE subject = 'case client'),
    'status', 'closed', 'assigned_to', pg_temp.id('u_client'), 'reason', 'x', 'resolution', 'x', 'tag', 'x', 'priority', 'urgent')),
  '42501', NULL, 'a client cannot run ' || fn)
  FROM unnest(ARRAY['update_support_case_v1', 'assign_support_case_v1', 'resolve_support_case_v1', 'reopen_support_case_v1', 'escalate_support_case_v1', 'add_support_tag_v1']) fn;
SELECT throws_ok(format('SELECT public.%I(%L::jsonb)', fn, jsonb_build_object('support_case_ids', jsonb_build_array(gen_random_uuid()), 'assigned_to', pg_temp.id('u_client'))),
  '42501', NULL, 'a client cannot run ' || fn) FROM unnest(ARRAY['bulk_resolve_support_cases_v1', 'bulk_assign_support_cases_v1']) fn;
SELECT throws_ok($$INSERT INTO public.support_cases (organization_id, client_id, status, priority) VALUES (pg_temp.id('org'), pg_temp.id('client'), 'open', 'medium')$$, '42501', NULL, 'a client cannot insert a case directly');
SELECT throws_ok(format('SELECT api.tabular_import_prepare_v1(%L::jsonb)', jsonb_build_object('resource_key', 'support_cases', 'scope_context', jsonb_build_object('client_id', pg_temp.id('client')))), '42501', 'tabular import: support imports are for staff', 'a client cannot import cases');
SELECT throws_ok($$SELECT api.tabular_import_prepare_v1('{"resource_key":"support_messages"}')$$, '42501', 'tabular import: support imports are for staff', 'nor messages');
SELECT lives_ok(format('SELECT api.tabular_import_prepare_v1(%L::jsonb)', jsonb_build_object('resource_key', 'shipments', 'scope_context', jsonb_build_object('client_id', pg_temp.id('client')))), 'while its own shipment import still opens');
SELECT is((api.ui_list_resource_v1('support_users')->>'total')::int, 0, 'a client sees no staff in the support people list');
RESET ROLE;

-- Sender.
SELECT pg_temp.act(pg_temp.id('u_sender'));
SET LOCAL ROLE authenticated;
SELECT ok(public.user_has_capability_v1('support.read') AND public.user_has_capability_v1('support.write'), 'the default sender role holds support.read and support.write');
SELECT is((SELECT array_agg(subject ORDER BY subject) FROM public.support_cases), ARRAY['case sender'], 'a sender reads only its own cases');
SELECT is((SELECT array_agg(body) FROM public.support_messages), ARRAY['reply on case sender'], 'a sender reads only replies on them');
SELECT lives_ok(format('SELECT public.create_support_case_v1(%L::jsonb)', jsonb_build_object('client_id', pg_temp.id('client'), 'sender_id', pg_temp.id('sender'), 'subject', 'sender case')), 'a sender opens a case for itself');
SELECT throws_ok(format('SELECT public.create_support_case_v1(%L::jsonb)', jsonb_build_object('client_id', pg_temp.id('client'), 'sender_id', pg_temp.id('sibling'), 'subject', 'x')),
  '42501', 'create_support_case_v1: support_case_scope_denied', 'a sender cannot open a case for a sibling sender');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_sender'));
CREATE TEMP TABLE other_case AS SELECT id FROM public.support_cases WHERE subject = 'case sibling';
GRANT SELECT ON other_case TO PUBLIC;
SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT public.send_support_message_v1(jsonb_build_object('support_case_id', (SELECT id FROM other_case), 'direction', 'inbound', 'channel', 'in_app', 'body', 'x'))$$,
  '42501', 'send_support_message_v1: support_case_scope_denied', 'a sender cannot write on a sibling''s case');
RESET ROLE;

-- A client role with a tenant-wide scope is a wrong setup, not staff.
UPDATE public.users SET access_scope_type = 'tenant', access_scope_id = NULL WHERE id = pg_temp.id('u_sibling');
SELECT pg_temp.act(pg_temp.id('u_sibling'));
SET LOCAL ROLE authenticated;
SELECT throws_ok(format('SELECT public.%I(%L::jsonb)', fn, jsonb_build_object('support_case_id', (SELECT id FROM other_case), 'status', 'resolved', 'reason', 'x', 'direction', 'outbound', 'channel', 'in_app', 'body', 'x', 'subject', 'x')),
  '42501', NULL, 'a sender role with tenant scope cannot run ' || fn) FROM unnest(ARRAY['create_support_case_v1', 'send_support_message_v1', 'resolve_support_case_v1']) fn;
RESET ROLE;

-- Another client, another tenant, a role without support, and staff.
SELECT pg_temp.act(pg_temp.id('u_client2'));
SET LOCAL ROLE authenticated;
SELECT is((SELECT array_agg(subject) FROM public.support_cases), ARRAY['case other client'], 'another client reads only its own case');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_client3'));
SET LOCAL ROLE authenticated;
SELECT is((SELECT array_agg(subject) FROM public.support_cases), ARRAY['case other tenant'], 'another tenant''s client reads only its own case');
SELECT throws_ok($$SELECT public.send_support_message_v1(jsonb_build_object('support_case_id', (SELECT id FROM other_case), 'direction', 'inbound', 'channel', 'in_app', 'body', 'x'))$$, '42501', NULL, 'another tenant cannot write on the case');
RESET ROLE;
SELECT pg_temp.act(pg_temp.id('u_ops'));
SET LOCAL ROLE authenticated;
SELECT lives_ok($$SELECT public.create_support_case_v1(jsonb_build_object('client_id', pg_temp.id('client'), 'subject', 'staff case', 'priority', 'high', 'sla_minutes', 30, 'metadata', jsonb_build_object('source', 'phone')))$$, 'staff still set priority, deadline and metadata');
SELECT lives_ok($$SELECT api.tabular_import_prepare_v1('{"resource_key":"support_cases"}')$$, 'and still import cases');
SELECT results_eq($$SELECT priority, sla_minutes, request_source FROM public.support_cases WHERE subject = 'staff case'$$, $$VALUES ('high', 30, 'phone')$$, 'and they are kept');
RESET ROLE;
SET LOCAL ROLE anon;
SELECT throws_ok($$SELECT public.create_support_case_v1('{}')$$, '42501', NULL, 'anon cannot open a case');
SELECT throws_ok($$SELECT public.send_support_message_v1('{}')$$, '42501', NULL, 'anon cannot send a message');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
