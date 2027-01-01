-- pgTAP: files on support cases. Who may add one, where it is stored, who sees it, and that a repeat adds it once.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT no_plan();

CREATE FUNCTION pg_temp.act(p_user uuid) RETURNS void LANGUAGE plpgsql AS $act$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated',
      'session_id', gen_random_uuid(), 'exp', floor(extract(epoch FROM now())) + 3600)::text, true);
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


UPDATE public.support_cases SET metadata = metadata || '{"requester_channel":"portal_client"}' WHERE subject = 'case sibling';
CREATE TEMP TABLE cases AS SELECT subject, id FROM public.support_cases WHERE subject LIKE 'case %';
GRANT SELECT ON cases TO PUBLIC;
CREATE FUNCTION pg_temp.args(p_case text, p_key text, p_patch jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_object('support_case_id', (SELECT id FROM pg_temp.cases WHERE subject = p_case), 'idempotency_key', p_key,
    'file_name', 'damage photo.png', 'mime_type', 'image/png', 'size_bytes', 2048, 'sha256', repeat('ab', 32), 'body', 'see the photo') || p_patch $f$;
-- What the Edge function does between the two calls: the service stores the bytes, so the object has no owner.
CREATE FUNCTION pg_temp.store(p_slot jsonb, p_owner uuid DEFAULT NULL, p_size int DEFAULT NULL) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$
  INSERT INTO storage.objects (bucket_id, name, owner, owner_id, metadata) VALUES (p_slot->>'storage_bucket', p_slot->>'storage_key', p_owner, p_owner::text,
    jsonb_build_object('mimetype', p_slot->>'mime_type', 'size', COALESCE(p_size, (p_slot->>'size_bytes')::int))) $f$;

SELECT ok(NOT has_function_privilege('anon', sig, 'EXECUTE') AND has_function_privilege('authenticated', sig, 'EXECUTE'), 'signed-in users only: ' || sig)
  FROM unnest(ARRAY['api.support_case_file_slot_v1(jsonb)', 'api.support_case_file_send_v1(jsonb)', 'api.support_case_files_v1(uuid)', 'api.ui_get_support_case_file_v1(uuid)']) sig;
SELECT ok(NOT has_function_privilege('authenticated', 'public.support_case_files_visible_v1(uuid,uuid)', 'EXECUTE'), 'the shared read is internal');

-- A client.
SELECT pg_temp.act(pg_temp.id('u_client'));
SET LOCAL ROLE authenticated;
INSERT INTO seen SELECT 'slot', api.support_case_file_slot_v1(pg_temp.args('case sender', 'k1'));
SELECT ok((SELECT value->>'storage_bucket' = 'fieldops-evidence' AND value->>'storage_key' ~ ('^' || pg_temp.id('org') || '/support/' ||
  (SELECT id FROM cases WHERE subject = 'case sender') || '/[0-9a-f-]{36}\.png$') FROM seen WHERE step = 'slot'), 'the server builds the path under organization and case, without the file name');
SELECT is(api.support_case_file_slot_v1(pg_temp.args('case sender', 'k1')), (SELECT value FROM seen WHERE step = 'slot'), 'asking again gives the same place');
SELECT throws_ok($$SELECT api.support_case_file_send_v1(pg_temp.args('case sender', 'k1'))$$, '55000', 'support_file_not_stored', 'nothing is sent before the file is stored');
SELECT throws_ok(format('SELECT api.support_case_file_slot_v1(pg_temp.args(%L, %L, %L))', c, 'k', p), code, msg, label) FROM (VALUES
  ('case other client', '{}', '42501', 'support_file_forbidden', 'another client''s case'),
  ('case other tenant', '{}', '42501', 'support_file_forbidden', 'another tenant''s case'),
  ('no such case', '{}', '22023', 'support_file_invalid', 'no case'),
  ('case sender', '{"internal":true}', '42501', 'support_file_forbidden', 'an internal note'),
  ('case sender', '{"mime_type":"image/svg+xml"}', '22023', 'support_file_type_not_allowed', 'an SVG'),
  ('case sender', '{"mime_type":"text/html"}', '22023', 'support_file_type_not_allowed', 'a page'),
  ('case sender', '{"size_bytes":10485761}', '22023', 'support_file_too_large', 'a file over the bucket limit'),
  ('case sender', '{"size_bytes":0}', '22023', 'support_file_too_large', 'an empty file'),
  ('case sender', '{"size_bytes":"NaN"}', '22023', 'support_file_invalid', 'a size that is no number'),
  ('case sender', '{"sha256":"x"}', '22023', 'support_file_invalid', 'a missing checksum'),
  ('case sender', '{"file_name":"../../x.png"}', '22023', 'support_file_name_invalid', 'a path as a name'),
  ('case sender', '{"file_name":"gpj.\u202eexe"}', '22023', 'support_file_name_invalid', 'a disguised name'),
  ('case sender', '{"file_name":" "}', '22023', 'support_file_name_invalid', 'a blank name')
) v(c, p, code, msg, label);
SELECT is(api.support_case_file_slot_v1(pg_temp.args('case sender', 'kar', '{"file_name":"صورة الشحنة.png"}'))->>'file_name', 'صورة الشحنة.png', 'an Arabic name is kept');
SELECT throws_ok(format($$INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('fieldops-evidence', %L, %L)$$, (SELECT value->>'storage_key' FROM seen WHERE step = 'slot'), pg_temp.id('u_client')),
  '42501', NULL, 'a client cannot write to storage itself');

SELECT pg_temp.store((SELECT value FROM seen WHERE step = 'slot'));
INSERT INTO seen SELECT 'sent', api.support_case_file_send_v1(pg_temp.args('case sender', 'k1'));
SELECT results_eq($$SELECT direction, channel, body FROM public.support_messages WHERE id = (SELECT (value->>'support_message_id')::uuid FROM seen WHERE step = 'sent')$$,
  $$VALUES ('inbound', 'in_app', 'see the photo')$$, 'the client''s file arrives as its message');
SELECT is(api.support_case_file_send_v1(pg_temp.args('case sender', 'k1')) - 'ok', (SELECT jsonb_build_object('replayed', true, 'support_case_id', value->'support_case_id', 'support_message_id', value->'support_message_id') FROM seen WHERE step = 'sent'), 'a repeat answers with the same message');
SELECT throws_ok(format('SELECT api.support_case_file_slot_v1(pg_temp.args(%L, %L, %L))', 'case sender', 'k1', p), '23505', 'idempotency_key_conflict', 'the key is refused with ' || p)
  FROM unnest(ARRAY['{"body":"other"}', '{"file_name":"other.png"}', '{"sha256":"' || repeat('cd', 32) || '"}']) p;
SELECT is((SELECT count(*) FROM public.support_messages WHERE artifact_id IS NOT NULL), 1::bigint, 'one message carries it');
SELECT is((SELECT count(*) FROM storage.objects), 0::bigint, 'a client reads no storage object');
SELECT throws_ok(format('SELECT public.send_support_message_v1(jsonb_build_object(''support_case_id'', %L, ''direction'', ''inbound'', ''channel'', ''in_app'', ''artifact_id'', %L))',
  (SELECT id FROM cases WHERE subject = 'case client'), (SELECT artifact_id FROM public.support_messages WHERE artifact_id IS NOT NULL)), '42501', 'send_support_message_v1: support_message_type_denied', 'the file cannot be moved to another case');

-- An object the caller could have written, or of another size, is not accepted.
INSERT INTO seen SELECT 'planted', api.support_case_file_slot_v1(pg_temp.args('case client', 'k2'));
SELECT pg_temp.store((SELECT value FROM seen WHERE step = 'planted'), pg_temp.id('u_client'));
SELECT throws_ok($$SELECT api.support_case_file_send_v1(pg_temp.args('case client', 'k2'))$$, '55000', 'support_file_not_stored', 'an object with an owner is refused');
INSERT INTO seen SELECT 'short', api.support_case_file_slot_v1(pg_temp.args('case client', 'k3'));
SELECT pg_temp.store((SELECT value FROM seen WHERE step = 'short'), NULL, 5);
SELECT throws_ok($$SELECT api.support_case_file_send_v1(pg_temp.args('case client', 'k3'))$$, '55000', 'support_file_not_stored', 'an object of another size is refused');

-- Staff: a reply with a file, and an internal note with a file.
RESET ROLE; SELECT pg_temp.act(pg_temp.id('u_ops')); SET LOCAL ROLE authenticated;
SELECT pg_temp.store(api.support_case_file_slot_v1(pg_temp.args('case sender', 's1', '{"file_name":"reply.pdf","mime_type":"application/pdf"}')));
SELECT pg_temp.store(api.support_case_file_slot_v1(pg_temp.args('case sender', 's2', '{"file_name":"note.pdf","mime_type":"application/pdf","internal":true}')));
INSERT INTO seen SELECT 'reply', api.support_case_file_send_v1(pg_temp.args('case sender', 's1', '{"file_name":"reply.pdf","mime_type":"application/pdf"}'));
INSERT INTO seen SELECT 'note', api.support_case_file_send_v1(pg_temp.args('case sender', 's2', '{"file_name":"note.pdf","mime_type":"application/pdf","internal":true}'));
CREATE FUNCTION pg_temp.names(p_case text) RETURNS text LANGUAGE sql AS $f$
  SELECT string_agg(f->>'file_name' || CASE WHEN (f->>'staff_only')::boolean THEN ' (staff)' ELSE '' END, ', ' ORDER BY f->>'file_name')
    FROM jsonb_array_elements(api.support_case_files_v1((SELECT id FROM pg_temp.cases WHERE subject = p_case))) f $f$;
CREATE FUNCTION pg_temp.opened(p_step text) RETURNS text LANGUAGE sql AS $f$
  SELECT file_name FROM api.ui_get_support_case_file_v1((SELECT (value->>'support_message_id')::uuid FROM pg_temp.seen WHERE step = p_step)) $f$;
SELECT is(pg_temp.names('case sender'), 'damage photo.png, note.pdf (staff), reply.pdf', 'staff see every file and which are internal');
SELECT is(pg_temp.opened('note'), 'note.pdf', 'staff open the internal file');
SELECT ok(NOT api.support_case_files_v1((SELECT id FROM cases WHERE subject = 'case sender'))::text ~ '(storage|/support/)', 'the list says nothing about storage');
SELECT throws_ok(format('SELECT public.send_support_message_v1(jsonb_build_object(''support_case_id'', %L, ''direction'', ''outbound'', ''channel'', ''in_app'', ''artifact_id'', %L))',
  (SELECT id FROM cases WHERE subject = 'case sender'), (SELECT artifact_id FROM public.support_messages WHERE id = (SELECT (value->>'support_message_id')::uuid FROM seen WHERE step = 'sent'))),
  '42501', 'send_support_message_v1: support_message_type_denied', 'staff do not resend a client''s file as their own');
RESET ROLE;
INSERT INTO public.artifacts (id, organization_id, storage_bucket, storage_key, source_system) VALUES (pg_temp.id('u_driver'), pg_temp.id('org2'), 'labels', pg_temp.id('org2') || '/x.pdf', 'labels');
SET LOCAL ROLE authenticated;
SELECT throws_ok(format('SELECT public.send_support_message_v1(jsonb_build_object(''support_case_id'', %L, ''direction'', ''outbound'', ''channel'', ''in_app'', ''artifact_id'', %L))',
  (SELECT id FROM cases WHERE subject = 'case sender'), pg_temp.id('u_driver')), '42501', 'send_support_message_v1: support_message_type_denied', 'staff do not send another tenant''s file');

-- Clients and senders see files of messages, never of internal notes.
RESET ROLE; SELECT pg_temp.act(pg_temp.id('u_client')); SET LOCAL ROLE authenticated;
SELECT is(pg_temp.names('case sender'), 'damage photo.png, reply.pdf', 'the client does not see the internal file');
SELECT is(pg_temp.opened('reply'), 'reply.pdf', 'the client opens the reply''s file');
SELECT throws_ok($$SELECT pg_temp.opened('note')$$, 'P0002', 'support_file_not_found', 'the client cannot open the internal file by its id');
RESET ROLE; SELECT pg_temp.act(pg_temp.id('u_sender')); SET LOCAL ROLE authenticated;
SELECT is(pg_temp.names('case sender'), 'damage photo.png, reply.pdf', 'nor does the sender');
SELECT lives_ok($$SELECT api.support_case_file_slot_v1(pg_temp.args('case sender', 'k1'))$$, 'the sender may add its own, and another person''s key is no conflict');
SELECT throws_ok($$SELECT api.support_case_file_slot_v1(pg_temp.args('case client', 'x'))$$, '42501', 'support_file_forbidden', 'a sender cannot add to a client''s case');
RESET ROLE; SELECT pg_temp.act(pg_temp.id('u_sibling')); SET LOCAL ROLE authenticated;
SELECT is(pg_temp.names('case sender'), NULL, 'another sender sees nothing');
SELECT throws_ok($$SELECT pg_temp.opened('reply')$$, 'P0002', 'support_file_not_found', 'and opens nothing');
SELECT throws_ok($$SELECT api.support_case_file_slot_v1(pg_temp.args('case sibling', 'x'))$$, '42501', 'support_file_forbidden', 'a sender cannot add to a request its client opened');
RESET ROLE; SELECT pg_temp.act(pg_temp.id('u_client2')); SET LOCAL ROLE authenticated;
SELECT is(pg_temp.names('case sender'), NULL, 'another client sees nothing');
SELECT throws_ok($$SELECT pg_temp.opened('sent')$$, 'P0002', 'support_file_not_found', 'and opens nothing');
RESET ROLE; SELECT pg_temp.act(pg_temp.id('u_client3')); SET LOCAL ROLE authenticated;
SELECT is(pg_temp.names('case sender'), NULL, 'another tenant sees nothing');
SELECT throws_ok($$SELECT pg_temp.opened('sent')$$, 'P0002', 'support_file_not_found', 'and opens nothing');

-- A driver holds no support capability.
RESET ROLE; SELECT pg_temp.act(pg_temp.id('u_driver')); SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.support_case_file_slot_v1(pg_temp.args('case sender', 'd'))$$, '42501', NULL, 'a driver adds nothing');
SELECT throws_ok($$SELECT pg_temp.names('case sender')$$, '42501', NULL, 'and lists nothing');

-- Limit per case, and a case that is over.
RESET ROLE;
INSERT INTO public.artifacts (organization_id, storage_bucket, storage_key, source_system, metadata)
SELECT pg_temp.id('org'), 'fieldops-evidence', pg_temp.id('org') || '/support/fill/' || n, 'support-case-files', jsonb_build_object('support_case_id', (SELECT id FROM cases WHERE subject = 'case sender'))
  FROM generate_series(1, 17) n;
SELECT pg_temp.act(pg_temp.id('u_client')); SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.support_case_file_slot_v1(pg_temp.args('case sender', 'k9'))$$, '54000', 'support_file_limit_reached', 'the twenty-first file is refused');
SELECT lives_ok($$SELECT api.support_case_file_send_v1(pg_temp.args('case sender', 'k1'))$$, 'a repeat still answers at the limit');
RESET ROLE; UPDATE public.support_cases SET status = 'resolved' WHERE subject = 'case client'; SET LOCAL ROLE authenticated;
SELECT throws_ok($$SELECT api.support_case_file_slot_v1(pg_temp.args('case client', 'k5'))$$, '55000', 'support_file_case_closed', 'a client adds nothing to a finished case');
RESET ROLE;
SELECT ok(EXISTS (SELECT 1 FROM public.support_case_events e WHERE e.payload->>'support_message_id' = (SELECT value->>'support_message_id' FROM seen WHERE step = 'sent') AND e.payload ? 'artifact_id'), 'the case history records the file');
SELECT ok(EXISTS (SELECT 1 FROM public.decision_log d WHERE d.decision_inputs->>'support_message_id' = (SELECT value->>'support_message_id' FROM seen WHERE step = 'sent')), 'the decision log records the message');
SELECT ok(public.tenant_stored_files_v1(pg_temp.id('org'), 1000)::text LIKE '%' || (SELECT value->>'storage_key' FROM seen WHERE step = 'slot') || '%', 'closing a tenant erases its case files');

SELECT * FROM finish();
ROLLBACK;
