-- Webhook token change requests: ask, approve, refuse, finish. The person who asks never approves, and no token is stored or shown.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO public.organizations (id, name, slug) VALUES
  ('5a170610-0a00-4000-8000-000000000001', 'Fixture A token-requests', 'token-requests-a'),
  ('5a170610-0a00-4000-8000-000000000002', 'Fixture B token-requests', 'token-requests-b');
INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
  ('5a170610-0a00-4000-8000-000000000011', '5a170610-0a00-4000-8000-000000000001', 'Client one', 'token-requests-c1', 'active'),
  ('5a170610-0a00-4000-8000-000000000012', '5a170610-0a00-4000-8000-000000000001', 'Client two', 'token-requests-c2', 'active'),
  ('5a170610-0a00-4000-8000-000000000013', '5a170610-0a00-4000-8000-000000000002', 'Client other', 'token-requests-c3', 'active');
INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id, status) VALUES
  ('5a170610-0a00-4000-8000-0000000000a1', '5a170610-0a00-4000-8000-000000000001', 'token-requests-a1@example.test', 'Ops One', 'ops_admin', 'tenant', NULL, 'active'),
  ('5a170610-0a00-4000-8000-0000000000a2', '5a170610-0a00-4000-8000-000000000001', 'token-requests-a2@example.test', 'Ops Two', 'ops_admin', 'tenant', NULL, 'active'),
  ('5a170610-0a00-4000-8000-0000000000a3', '5a170610-0a00-4000-8000-000000000001', 'token-requests-a3@example.test', 'Finance Viewer', 'finance_viewer', 'tenant', NULL, 'active'),
  ('5a170610-0a00-4000-8000-0000000000c1', '5a170610-0a00-4000-8000-000000000001', 'token-requests-c1@example.test', 'Client Admin One', 'client_admin', 'client', '5a170610-0a00-4000-8000-000000000011', 'active'),
  ('5a170610-0a00-4000-8000-0000000000c2', '5a170610-0a00-4000-8000-000000000001', 'token-requests-c2@example.test', 'Client Admin Two', 'client_admin', 'client', '5a170610-0a00-4000-8000-000000000012', 'active'),
  ('5a170610-0a00-4000-8000-0000000000b1', '5a170610-0a00-4000-8000-000000000002', 'token-requests-b1@example.test', 'Other Ops', 'ops_admin', 'tenant', NULL, 'active');

-- Runs one statement as a signed-in person, or as anon, and gives back its JSON or the refusal.
CREATE FUNCTION pg_temp.ask(p_who text, p_sql text) RETURNS jsonb LANGUAGE plpgsql AS $f$
DECLARE v_result jsonb; v_id text := '5a170610-0a00-4000-8000-0000000000' || p_who;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', CASE WHEN p_who = 'anon' THEN '' ELSE v_id END, true);
  PERFORM set_config('request.jwt.claims', CASE WHEN p_who = 'anon' THEN '{"role":"anon"}'
    ELSE json_build_object('sub', v_id, 'role', 'authenticated')::text END, true);
  EXECUTE 'SET LOCAL ROLE ' || CASE WHEN p_who = 'anon' THEN 'anon' ELSE 'authenticated' END;
  BEGIN
    EXECUTE p_sql INTO v_result;
  EXCEPTION WHEN OTHERS THEN
    v_result := jsonb_build_object('error', SQLERRM, 'code', SQLSTATE);
  END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  RETURN v_result;
END $f$;

INSERT INTO public.mapping_configs (id, organization_id, mapping_type, mapping_key, mapping_config, mapping_version, managed_by, managed_metadata) VALUES
  ('5a170610-0a00-4000-8000-000000000041', '5a170610-0a00-4000-8000-000000000001', 'webhook_inbound', 'token.requests.a', '{"target":"shipments.create"}', 1, 'platform', '{}'),
  ('5a170610-0a00-4000-8000-000000000042', '5a170610-0a00-4000-8000-000000000002', 'webhook_inbound', 'token.requests.b', '{"target":"shipments.create"}', 1, 'platform', '{}');
INSERT INTO public.webhook_sources (id, organization_id, source_identifier, name, provider_type, mapping_config_id, enabled, auth_token_hash) VALUES
  ('5a170610-0a00-4000-8000-000000000051', '5a170610-0a00-4000-8000-000000000001', 'token-requests-a', 'Store A', 'generic', '5a170610-0a00-4000-8000-000000000041', FALSE, md5(random()::text)),
  ('5a170610-0a00-4000-8000-000000000052', '5a170610-0a00-4000-8000-000000000002', 'token-requests-b', 'Store B', 'generic', '5a170610-0a00-4000-8000-000000000042', FALSE, md5(random()::text));

CREATE FUNCTION pg_temp.call(p_who text, p_fn text, p_args jsonb) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT pg_temp.ask(p_who, format('SELECT api.%I(%L::jsonb)', p_fn, p_args));
$f$;
CREATE FUNCTION pg_temp.request(p_who text, p_reason text DEFAULT 'The token was in an email') RETURNS jsonb LANGUAGE sql AS $f$
  SELECT pg_temp.call(p_who, 'ui_request_token_rotation_v1',
    jsonb_build_object('source_id', '5a170610-0a00-4000-8000-000000000051', 'reason', p_reason));
$f$;
CREATE FUNCTION pg_temp.newest() RETURNS uuid LANGUAGE sql AS $f$
  -- One transaction gives every request the same time, so the one still open counts as the newest.
  SELECT id FROM public.token_rotation_requests
   ORDER BY created_at DESC, (completed_at IS NULL AND status <> 'refused') DESC, reviewed_at DESC NULLS LAST, id LIMIT 1;
$f$;
CREATE FUNCTION pg_temp.review(p_who text, p_decision text, p_note text DEFAULT NULL) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT pg_temp.call(p_who, 'ui_review_token_rotation_v1',
    jsonb_build_object('request_id', pg_temp.newest(), 'decision', p_decision, 'note', p_note));
$f$;
CREATE FUNCTION pg_temp.finish_change(p_who text) RETURNS jsonb LANGUAGE sql AS $f$
  SELECT pg_temp.call(p_who, 'ui_complete_token_rotation_v1', jsonb_build_object('request_id', pg_temp.newest()));
$f$;

-- Ask
SELECT is(pg_temp.request('a3')->>'error', 'Capability denied: token_rotation.request', 'asking needs its capability');
SELECT is(pg_temp.request('c1')->>'error', 'token_rotation_not_found', 'a client account cannot ask');
SELECT is(pg_temp.request('b1')->>'error', 'token_rotation_not_found', 'another organization cannot ask');
SELECT is(pg_temp.request('a1', '  ')->>'error', 'token_rotation_reason_required', 'a reason is needed');
SELECT is((SELECT count(*)::int FROM public.token_rotation_requests), 0, 'nothing refused was stored');
SELECT is(pg_temp.request('a1')#>>'{request,status}', 'pending', 'an ops admin asks');
SELECT is(pg_temp.request('a2')->'already_open', 'true'::jsonb, 'a second request returns the open one');
SELECT is((SELECT count(*)::int FROM public.token_rotation_requests), 1, 'and adds nothing');

-- Read
SELECT is(pg_temp.call('a2', 'ui_token_rotation_requests_v1', '{}')->>'total', '1', 'a colleague reads it');
SELECT is(pg_temp.call('b1', 'ui_token_rotation_requests_v1', '{}')->>'total', '0', 'another organization reads none');
SELECT is(pg_temp.call('b1', 'ui_token_rotation_requests_v1', '{"organization_id":"5a170610-0a00-4000-8000-000000000001"}')->>'total', '0',
  'naming the organization does not widen the read');
SELECT ok(pg_temp.call('c1', 'ui_token_rotation_requests_v1', '{}') ? 'error', 'a client account cannot read');
SELECT is(pg_temp.call('a3', 'ui_token_rotation_requests_v1', '{}')->>'error', 'Capability denied: token_rotation.read', 'reading needs its capability');

-- Answer
SELECT is(pg_temp.review('a1', 'approve')->>'error', 'token_rotation_own_request', 'the person who asked cannot approve');
SELECT is(pg_temp.review('a1', 'refuse', 'No')->>'error', 'token_rotation_own_request', 'nor refuse');
SELECT is(pg_temp.review('a3', 'approve')->>'error', 'Capability denied: token_rotation.approve', 'approving needs its capability');
SELECT is(pg_temp.review('b1', 'approve')->>'error', 'token_rotation_not_found', 'another organization cannot approve');
SELECT is(pg_temp.review('c1', 'approve')->>'error', 'token_rotation_not_found', 'a client account cannot approve');
SELECT is(pg_temp.review('a2', 'maybe')->>'error', 'token_rotation_decision_invalid', 'the answer is approve or refuse');
SELECT is(pg_temp.review('a2', 'refuse')->>'error', 'token_rotation_reason_required', 'refusing needs a reason');
SELECT is(pg_temp.finish_change('a2')->>'error', 'token_rotation_not_approved', 'a waiting request cannot be finished');
SELECT is((SELECT status FROM public.token_rotation_requests), 'pending', 'it still waits');
SELECT is(pg_temp.review('a2', 'approve')#>>'{request,status}', 'approved', 'a second person approves');
SELECT is(pg_temp.review('a2', 'approve')->'ok', 'true'::jsonb, 'approving again changes nothing');
SELECT is(pg_temp.review('a2', 'refuse', 'Changed my mind')->>'error', 'token_rotation_already_answered', 'an answer stands');

-- Finish
SELECT is(pg_temp.finish_change('a1')->>'error', 'token_rotation_token_unchanged', 'it cannot be finished before the token changed');
SELECT is(pg_temp.call('a1', 'ui_rotate_webhook_source_token_v1',
  '{"source_id":"5a170610-0a00-4000-8000-000000000051","reason":"Approved change"}')->>'error', NULL, 'the token is changed with the existing function');
SELECT is(pg_temp.call('a1', 'ui_token_rotation_requests_v1', '{}')#>'{items,0,token_changed}', 'true'::jsonb, 'the list says the token changed');
SELECT is(pg_temp.finish_change('a3')->>'error', 'Capability denied: webhooks.write', 'finishing needs webhooks.write');
SELECT is(pg_temp.finish_change('b1')->>'error', 'token_rotation_not_found', 'another organization cannot finish it');
SELECT is(pg_temp.finish_change('a1')#>>'{request,status}', 'completed', 'then it is finished');
SELECT is(pg_temp.finish_change('a1')->'ok', 'true'::jsonb, 'finishing again changes nothing');
SELECT is((SELECT string_agg(decision_outcome, ',' ORDER BY decision_outcome) FROM public.decision_log
  WHERE decision_category = 'webhooks.token_rotation_request'), 'approved,completed,pending', 'each step is recorded once');
SELECT ok(NOT EXISTS (SELECT 1 FROM public.token_rotation_requests r, public.webhook_sources s
  WHERE strpos(to_jsonb(r)::text, s.auth_token_hash) > 0) AND pg_temp.call('a1', 'ui_token_rotation_requests_v1', '{}')::text !~* 'hash|bearer|secret',
  'no token is stored or shown');

-- A refused request leaves room for a new one, and the constraint holds without the functions.
SELECT is(pg_temp.request('a1', 'Again')->'already_open', 'false'::jsonb, 'a new request can follow a finished one');
SELECT is(pg_temp.review('a2', 'refuse', 'Not needed')#>>'{request,review_note}', 'Not needed', 'a refusal keeps its reason');
SELECT is(pg_temp.request('a1', 'Once more')->'already_open', 'false'::jsonb, 'a new request can follow a refused one');
SELECT throws_ok($$UPDATE public.token_rotation_requests SET status = 'approved', reviewed_by = requested_by, reviewed_at = now() WHERE status = 'pending'$$,
  '23514', NULL, 'the table refuses an approval by the person who asked');

SELECT is(pg_temp.call('anon', fn, '{}')->>'code', '42501', 'anon is refused: ' || fn) FROM unnest(ARRAY['ui_token_rotation_requests_v1',
  'ui_request_token_rotation_v1', 'ui_review_token_rotation_v1', 'ui_complete_token_rotation_v1']) fn;
SELECT is(has_table_privilege(r, 'public.token_rotation_requests', 'SELECT,INSERT,UPDATE,DELETE'), FALSE, r || ' has no direct access')
FROM unnest(ARRAY['anon','authenticated','service_role']) r;

SELECT * FROM finish();
ROLLBACK;
