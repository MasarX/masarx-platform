-- The audit trail records the real actor, keeps tenants apart, refuses changes and detects tampering.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(63);

CREATE TEMP TABLE fx AS SELECT
  gen_random_uuid() AS org_a, gen_random_uuid() AS org_b, gen_random_uuid() AS admin_a, gen_random_uuid() AS admin_b,
  gen_random_uuid() AS viewer_a, gen_random_uuid() AS client_a, gen_random_uuid() AS client_user_a,
  gen_random_uuid() AS staff, gen_random_uuid() AS platform_no_audit;
GRANT SELECT ON fx TO authenticated, service_role, anon;

INSERT INTO public.organizations (id, name, slug)
  SELECT o, 'Audit fixture', 'pgt-audit-' || o FROM fx, unnest(ARRAY[org_a, org_b]) o;
INSERT INTO public.clients (id, organization_id, name, slug, status)
  SELECT client_a, org_a, 'Audit client', 'pgt-audit-' || client_a, 'active' FROM fx;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  SELECT v.id, v.org, v.id || '@example.test', v.name, v.kind, 'active', v.scope, v.scope_id
  FROM fx, LATERAL (VALUES
    (admin_a, org_a, 'Amal Admin', 'ops_admin', 'tenant', NULL::uuid),
    (admin_b, org_b, 'Badr Admin', 'ops_admin', 'tenant', NULL),
    (viewer_a, org_a, 'Viewer', 'driver', 'tenant', NULL),
    (client_user_a, org_a, 'Client', 'client_admin', 'client', client_a),
    (staff, org_b, 'Platform Person', 'super_admin', 'platform', NULL),
    (platform_no_audit, org_b, 'Platform Driver', 'driver', 'platform', NULL)) v(id, org, name, kind, scope, scope_id);
-- Creating fixtures may itself be audited; the counts below look only at fixture actions.

CREATE FUNCTION pg_temp.act(p_user UUID, p_role TEXT DEFAULT 'authenticated') RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.role', p_role, true);
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true);
  PERFORM set_config('request.jwt.claims',
    jsonb_strip_nulls(jsonb_build_object('sub', p_user, 'role', p_role))::text, true);
END $$;
CREATE FUNCTION pg_temp.listed(p_filters JSONB, p_org UUID DEFAULT NULL) RETURNS JSONB LANGUAGE sql AS $$
  SELECT public.ui_list_audit_events_v1(p_filters, 200, NULL, p_org)->'rows' $$;

-- Privileges
SELECT ok(NOT has_table_privilege(r, 'public.audit_events', p), format('%s has no %s on audit_events', r, p))
  FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r, unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p;
SELECT ok(NOT has_function_privilege(r, 'public.record_audit_event_v1(text,text,text,uuid,jsonb,jsonb,text,text,uuid)', 'EXECUTE'),
  r || ' cannot write audit events') FROM unnest(ARRAY['anon', 'authenticated']) r;
SELECT ok(has_function_privilege('service_role', 'public.record_audit_event_v1(text,text,text,uuid,jsonb,jsonb,text,text,uuid)', 'EXECUTE'),
  'Edge code can write audit events');

-- Recording
SELECT pg_temp.act((SELECT admin_a FROM fx));
SELECT lives_ok($$SELECT public.record_audit_event_v1('pgt.first', 'thing', '1', NULL,
  '{"api_key":{"from":"old","to":"new"},"name":{"from":"a","to":"b"}}', '{"nested":{"refresh_token":"x","ok":1}}',
  'success', 'Because', (SELECT admin_b FROM fx))$$, 'a signed-in user''s action is recorded');
SELECT is((SELECT actor_user_id FROM public.audit_events WHERE action = 'pgt.first'), (SELECT admin_a FROM fx),
  'the actor comes from the session, not from the argument');
SELECT is((SELECT organization_id FROM public.audit_events WHERE action = 'pgt.first'), (SELECT org_a FROM fx),
  'the organization comes from the session');
SELECT is((SELECT changes->>'api_key' FROM public.audit_events WHERE action = 'pgt.first'), '[REDACTED]', 'secrets are masked');
SELECT is((SELECT metadata FROM public.audit_events WHERE action = 'pgt.first'),
  '{"nested":{"refresh_token":"[REDACTED]","ok":1}}'::jsonb, 'nested secrets are masked and other values kept');
SELECT throws_ok($$SELECT public.record_audit_event_v1('pgt.first', 'thing', '1', (SELECT org_b FROM fx))$$, '42501',
  NULL, 'a tenant user cannot record into another organization');
SELECT throws_ok($$SELECT public.record_audit_event_v1('Bad Action', 'thing')$$, '22023', NULL, 'free-form actions are refused');
SELECT throws_ok($$SELECT public.record_audit_event_v1('pgt.first', 'thing', p_outcome => 'maybe')$$, '22023', NULL,
  'unknown outcomes are refused');

SELECT pg_temp.act(NULL, 'service_role');
SELECT public.record_audit_event_v1('pgt.service', 'thing', '2', (SELECT org_a FROM fx), p_actor_user_id => (SELECT admin_a FROM fx));
SELECT public.record_audit_event_v1('pgt.service_only', 'thing', '2', (SELECT org_a FROM fx));
SELECT is((SELECT actor_user_id FROM public.audit_events WHERE action = 'pgt.service'), (SELECT admin_a FROM fx),
  'the service role can name the person it acts for');
SELECT is((SELECT actor_type FROM public.audit_events WHERE action = 'pgt.service_only'), 'service', 'service actions are marked');
SELECT pg_temp.act((SELECT admin_b FROM fx));
SELECT public.record_audit_event_v1('pgt.other_org', 'thing', '3');
SELECT pg_temp.act((SELECT staff FROM fx));
SELECT public.record_audit_event_v1('pgt.staff', 'thing', '4', (SELECT org_a FROM fx));

-- Reading
SELECT pg_temp.act((SELECT admin_a FROM fx));
SELECT is((SELECT jsonb_agg(DISTINCT r->>'organization_id') FROM jsonb_array_elements(pg_temp.listed('{}')) r),
  (SELECT jsonb_build_array(org_a) FROM fx), 'a tenant sees only its own organization');
SELECT is(jsonb_array_length(pg_temp.listed('{"action":"pgt.other_org"}')), 0, 'another tenant''s event is invisible');
SELECT throws_ok($$SELECT public.ui_list_audit_events_v1('{}', 10, NULL, (SELECT org_b FROM fx))$$, '42501', NULL,
  'naming another organization is refused');
SELECT is(pg_temp.listed('{"action":"pgt.staff"}')->0->>'actor_name', NULL, 'tenants do not see who the platform person is');
SELECT is(pg_temp.listed('{"action":"pgt.staff"}')->0->>'actor_user_id', NULL, 'nor their id');
SELECT is(pg_temp.listed('{"action":"pgt.staff"}')->0->>'actor_type', 'platform', 'but they see that platform staff acted');
SELECT is(jsonb_array_length(pg_temp.listed('{"q":"Platform Person"}')), 0, 'searching a hidden name reveals nothing');
SELECT is(jsonb_array_length(pg_temp.listed('{"q":"amal","category":"pgt"}')), 2, 'search finds people in the organization');
SELECT is(jsonb_array_length(pg_temp.listed('{"q":"%","category":"pgt"}')), 0, 'wildcards are taken literally');
SELECT is((public.ui_list_audit_events_v1('{"category":"pgt"}', 1)->'next_cursor') IS NOT NULL
  AND jsonb_array_length(public.ui_list_audit_events_v1('{"category":"pgt"}', 3,
    public.ui_list_audit_events_v1('{"category":"pgt"}', 1)->'next_cursor')->'rows') = 3, true, 'paging continues after the cursor');
SELECT is(public.ui_export_audit_events_v1('{"category":"pgt"}') ->> 'status', 'queued', 'an export is queued instead of building synchronous JSONB');
SELECT is((SELECT metadata->>'format' FROM public.audit_events WHERE action = 'audit.export_requested'
  AND actor_user_id = (SELECT admin_a FROM fx) ORDER BY created_at DESC LIMIT 1), 'jsonl', 'the export request is itself recorded');
SELECT pg_temp.act((SELECT admin_a FROM fx));
SELECT throws_ok($$SELECT public.ui_create_audit_export_v1('[1]'::jsonb, 'jsonl')$$, '22023', NULL,
  'an export rejects non-object filter snapshots at enqueue time');
SELECT throws_ok($$SELECT public.ui_create_audit_export_v1('{"from":"not-a-timestamp"}'::jsonb, 'jsonl')$$, '22023', NULL,
  'an export rejects invalid timestamp filters at enqueue time');
SELECT pg_temp.act((SELECT viewer_a FROM fx));
SELECT throws_ok($$SELECT public.ui_create_audit_export_v1('{}'::jsonb, 'jsonl')$$, '42501', NULL,
  'a tenant without audit_log.read cannot queue an export');
SELECT throws_ok($$SELECT public.ui_list_audit_events_v1()$$, '42501', NULL, 'a role without audit_log.read is refused');
SELECT pg_temp.act((SELECT client_user_a FROM fx));
SELECT throws_ok($$SELECT public.ui_list_audit_events_v1()$$, '42501', NULL, 'a client user is refused');
SELECT throws_ok($$SELECT public.ui_verify_audit_trail_v1()$$, '42501', NULL, 'and cannot verify');
SELECT pg_temp.act((SELECT staff FROM fx));
SELECT is(pg_temp.listed('{"action":"pgt.other_org"}', (SELECT org_b FROM fx))->0->>'actor_name', 'Badr Admin',
  'platform staff can read any organization');
SELECT pg_temp.act((SELECT platform_no_audit FROM fx));
SELECT throws_ok($$SELECT public.ui_create_audit_export_v1('{}'::jsonb, 'jsonl', (SELECT org_a FROM fx))$$, '42501', NULL,
  'a platform user without audit_log.read cannot queue a cross-tenant export');
SELECT pg_temp.act((SELECT client_user_a FROM fx));
SELECT throws_ok($$SELECT public.ui_create_audit_export_v1('{}'::jsonb, 'jsonl')$$, '42501', NULL,
  'a client user cannot queue a whole-tenant export');

CREATE TEMP TABLE requested AS SELECT id FROM public.audit_export_jobs WHERE requested_by = (SELECT admin_a FROM fx);
SELECT throws_ok($$SELECT public.ui_get_audit_export_v1((SELECT id FROM requested))$$, '42501', NULL,
  'client readers cannot download a tenant export');
SELECT pg_temp.act((SELECT platform_no_audit FROM fx));
SELECT throws_ok($$SELECT public.ui_get_audit_export_v1((SELECT id FROM requested), (SELECT org_a FROM fx))$$, '42501', NULL,
  'platform users without audit access cannot download an export');
SELECT pg_temp.act((SELECT admin_b FROM fx));
SELECT throws_ok($$SELECT public.ui_get_audit_export_v1((SELECT id FROM requested))$$, '22023', NULL,
  'a different tenant cannot retrieve the job by id');
SELECT pg_temp.act((SELECT staff FROM fx));
SELECT throws_ok($$SELECT public.ui_get_audit_export_v1((SELECT id FROM requested), (SELECT org_a FROM fx))$$, '22023', NULL,
  'even an authorized reader cannot retrieve another requester’s export');
SELECT pg_temp.act(NULL, 'service_role');
SELECT vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'audit_export_signing_key') IS NOT NULL;
SELECT is(public.process_audit_export_jobs_v1(1), 1, 'the filtered export completes');
SELECT pg_temp.act((SELECT admin_a FROM fx));
SELECT is(public.ui_get_audit_export_v1((SELECT id FROM requested))->>'row_count', '4', 'the requester gets the four filtered events');
SELECT is((SELECT count(*) FROM public.audit_events WHERE action = 'audit.export_downloaded'
  AND resource_id = (SELECT id::text FROM requested)), 1::bigint, 'the download is audited');
UPDATE public.audit_export_jobs SET expires_at = now() WHERE id = (SELECT id FROM requested);
SELECT is(public.ui_get_audit_export_v1((SELECT id FROM requested))->>'content', NULL, 'expired content cannot be retrieved');

-- Tampering
SELECT throws_ok($$UPDATE public.audit_events SET action = 'pgt.changed' WHERE action = 'pgt.first'$$, '42501', NULL, 'rows cannot be edited');
SELECT throws_ok($$DELETE FROM public.audit_events WHERE action = 'pgt.first'$$, '42501', NULL, 'rows cannot be deleted');
SELECT throws_ok($$TRUNCATE public.audit_events$$, '42501', NULL, 'the trail cannot be emptied');
SELECT public.seal_audit_events_v1();
SET LOCAL TIME ZONE 'Asia/Riyadh';
SELECT pg_temp.act((SELECT admin_a FROM fx));
SELECT ok((public.ui_verify_audit_trail_v1()->>'intact')::boolean AND (public.ui_verify_audit_trail_v1()->>'pending')::int = 0,
  'a sealed trail verifies in any time zone');
ALTER TABLE public.audit_events DISABLE TRIGGER USER;
SAVEPOINT edited;
UPDATE public.audit_events SET reason = 'Edited' WHERE action = 'pgt.first';
SELECT is(public.ui_verify_audit_trail_v1()->>'first_problem_seq',
  (SELECT seq::text FROM public.audit_events WHERE action = 'pgt.first'), 'an edited row is found');
ROLLBACK TO edited;
DELETE FROM public.audit_events WHERE organization_id = (SELECT org_a FROM fx)
  AND seq = (SELECT last_seq FROM public.audit_trail_heads WHERE organization_id = (SELECT org_a FROM fx));
SELECT is((public.ui_verify_audit_trail_v1()->>'intact')::boolean, false, 'removing the newest row is found');
ROLLBACK TO edited;

-- Retention
UPDATE public.audit_events SET created_at = now() - INTERVAL '91 days', seq = NULL, hash = NULL
  WHERE organization_id = (SELECT org_b FROM fx);
DELETE FROM public.audit_trail_heads WHERE organization_id = (SELECT org_b FROM fx);
ALTER TABLE public.audit_events ENABLE TRIGGER USER;
SELECT pg_temp.act((SELECT admin_b FROM fx));
SELECT public.record_audit_event_v1('pgt.recent', 'thing', '5');
SELECT public.seal_audit_events_v1();
SELECT ok(public.purge_audit_events_v1() > 0, 'retention removes expired rows');
SELECT ok(NOT EXISTS (SELECT 1 FROM public.audit_events WHERE action = 'pgt.other_org')
  AND EXISTS (SELECT 1 FROM public.audit_events WHERE action = 'pgt.recent'), 'and only those');
SELECT is((public.ui_verify_audit_trail_v1()->>'intact')::boolean, true, 'the trail still verifies after retention');

SELECT * FROM finish();
ROLLBACK;
