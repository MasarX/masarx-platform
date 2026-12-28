-- pgTAP: public.force_password_reset_v1 and public.complete_password_reset_v1.
SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(26);

INSERT INTO public.organizations (id, name, slug) VALUES
  ('00000083-0340-4000-8000-000000000001', 'W8-3 Reset Org', 'w83-pwr-a'),
  ('00000083-0340-4000-8000-000000000002', 'W8-3 Other Org', 'w83-pwr-b');
INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
  ('00000083-0340-4000-8000-000000000c01', '00000083-0340-4000-8000-000000000001', 'W8-3 Client', 'w83-pwr-client', 'active');
INSERT INTO public.senders (id, client_id, name, status) VALUES
  ('00000083-0340-4000-8000-000000000d01', '00000083-0340-4000-8000-000000000c01', 'W8-3 Sender', 'active');
INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id, status) VALUES
  ('00000083-0340-4000-8000-000000000a01', '00000083-0340-4000-8000-000000000001', 'w83-pwr-ops@example.test', 'Ops', 'ops_admin', 'tenant', NULL, 'active'),
  ('00000083-0340-4000-8000-000000000a02', '00000083-0340-4000-8000-000000000001', 'w83-pwr-target@example.test', 'Target', 'account_manager', 'tenant', NULL, 'active'),
  ('00000083-0340-4000-8000-000000000a03', '00000083-0340-4000-8000-000000000001', 'w83-pwr-driver@example.test', 'Driver', 'driver', 'tenant', NULL, 'active'),
  ('00000083-0340-4000-8000-000000000a04', '00000083-0340-4000-8000-000000000001', 'w83-pwr-platform@example.test', 'Platform', 'super_admin', 'platform', NULL, 'active'),
  ('00000083-0340-4000-8000-000000000a05', '00000083-0340-4000-8000-000000000002', 'w83-pwr-other@example.test', 'Other', 'ops_admin', 'tenant', NULL, 'active'),
  ('00000083-0340-4000-8000-000000000a06', '00000083-0340-4000-8000-000000000001', 'w83-pwr-invited@example.test', 'Invited', 'driver', 'tenant', NULL, 'invited'),
  ('00000083-0340-4000-8000-000000000a07', '00000083-0340-4000-8000-000000000001', 'w83-pwr-client@example.test', 'Client User', 'client_admin', 'client', '00000083-0340-4000-8000-000000000c01', 'active'),
  ('00000083-0340-4000-8000-000000000a08', '00000083-0340-4000-8000-000000000001', 'w83-pwr-sender@example.test', 'Sender User', 'sender_user', 'sender', '00000083-0340-4000-8000-000000000d01', 'active');
INSERT INTO auth.users (id, email, encrypted_password, recovery_token)
SELECT id, 'login-' || email, 'old-hash', 'old-token-' || id FROM public.users WHERE id::text LIKE '00000083-0340-4000-8000-%';
INSERT INTO auth.sessions (id, user_id, created_at) VALUES
  ('00000083-0340-4000-9000-000000000001', '00000083-0340-4000-8000-000000000a02', now()),
  ('00000083-0340-4000-9000-000000000002', '00000083-0340-4000-8000-000000000a02', now()),
  ('00000083-0340-4000-9000-000000000003', '00000083-0340-4000-8000-000000000a01', now());

CREATE FUNCTION pg_temp.act_as(p_user text) RETURNS text LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', '00000083-0340-4000-8000-000000000' || p_user, true);
$$;
CREATE FUNCTION pg_temp.reset(p_target text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT api.force_password_reset_v1(jsonb_build_object(
    'target_user_id', '00000083-0340-4000-8000-000000000' || p_target,
    'email', 'attacker@example.test', 'reason', 'pgtap-force-reset'));
$$;
CREATE FUNCTION pg_temp.latest_intent() RETURNS uuid LANGUAGE sql AS $$
  SELECT id FROM public.password_reset_intents
   WHERE target_user_id = '00000083-0340-4000-8000-000000000a02' AND status = 'pending';
$$;

SELECT pg_temp.act_as('a03');
SET LOCAL ROLE authenticated;
SELECT throws_ok($$ SELECT pg_temp.reset('a02') $$, '42501', NULL, 'a user without users.manage is refused');
RESET ROLE;

SELECT pg_temp.act_as('a01');
SET LOCAL ROLE authenticated;
SELECT throws_ok($$ SELECT pg_temp.reset('a05') $$, '42501', NULL, 'another tenant''s user is refused');
SELECT throws_ok($$ SELECT pg_temp.reset('a04') $$, '42501', NULL, 'a tenant admin cannot reset a platform user');
SELECT throws_ok($$ SELECT pg_temp.reset('a06') $$, '22023', NULL, 'an invited user needs the invitation, not a reset');
SELECT is(pg_temp.reset('a02') - 'correlation_id' - 'password_reset_intent_id' - 'settings_resolution_id',
  '{"ok":true,"status":"pending","sessions_ended":2,"email":"login-w83-pwr-target@example.test","target_user_id":"00000083-0340-4000-8000-000000000a02","access_scope_type":"tenant"}'::jsonb,
  'the request ends every session and uses the sign-in address, not the one the caller sent');
SELECT is(pg_temp.reset('a07')->>'access_scope_type', 'client', 'client target returns client access_scope_type');
SELECT is(pg_temp.reset('a08')->>'access_scope_type', 'sender', 'sender target returns sender access_scope_type');
SELECT throws_ok($$ SELECT pg_temp.reset('a02') $$, 'PT429', 'password_reset_rate_limited', 'a second request within a minute is refused');
SELECT throws_ok($$ SELECT api.complete_password_reset_v1(gen_random_uuid(), true) $$, '42501', NULL, 'an operator cannot report a result');
RESET ROLE;
SELECT is((SELECT array_agg(id::text) FROM auth.sessions WHERE user_id::text LIKE '00000083-0340-4000-8000-%'),
  ARRAY['00000083-0340-4000-9000-000000000003'], 'only the target''s sessions ended');
SELECT is((SELECT encrypted_password FROM auth.users WHERE id = '00000083-0340-4000-8000-000000000a02'), 'old-hash',
  'the old password works until the email is accepted');
SELECT ok(NOT has_table_privilege('authenticated', 'public.password_reset_intents', 'SELECT'), 'requests are service-only');

-- The email failed: say so, keep the password, allow a retry at once.
CREATE TEMP TABLE first_intent AS SELECT pg_temp.latest_intent() AS id;
GRANT SELECT ON first_intent TO service_role;
SET LOCAL ROLE service_role;
SELECT is(api.complete_password_reset_v1((SELECT id FROM first_intent), false, 'over_email_send_rate_limit')->>'status', 'failed', 'a failed email is recorded');
SELECT throws_ok($$ SELECT api.complete_password_reset_v1((SELECT id FROM first_intent), true) $$, '23503', NULL, 'a result is recorded once');
RESET ROLE;
SELECT results_eq(
  $$ SELECT i.status, i.processed_at IS NOT NULL, d.decision_outcome, d.decision_inputs->>'error_code'
       FROM public.password_reset_intents i JOIN public.decision_log d ON d.id = i.decision_log_id
      WHERE i.id = (SELECT id FROM first_intent) $$,
  $$ VALUES ('failed'::text, true, 'failed'::text, 'over_email_send_rate_limit'::text) $$, 'request and decision show the failure');
SELECT is((SELECT encrypted_password FROM auth.users WHERE id = '00000083-0340-4000-8000-000000000a02'), 'old-hash', 'the password stays when no email was sent');

-- The email was accepted: the old password and a session opened with it are gone, the link is not.
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.reset('a02')->>'status', 'pending', 'a retry after a failure is allowed');
RESET ROLE;
INSERT INTO auth.sessions (id, user_id, created_at)
VALUES ('00000083-0340-4000-9000-000000000004', '00000083-0340-4000-8000-000000000a02', now());
CREATE TEMP TABLE second_intent AS SELECT pg_temp.latest_intent() AS id;
GRANT SELECT ON second_intent TO service_role;
SET LOCAL ROLE service_role;
SELECT is(api.complete_password_reset_v1((SELECT id FROM second_intent), true)->>'status', 'completed', 'a sent email is recorded');
RESET ROLE;
SELECT results_eq($$ SELECT encrypted_password::text, recovery_token::text FROM auth.users WHERE id = '00000083-0340-4000-8000-000000000a02' $$,
  $$ VALUES (''::text, 'old-token-00000083-0340-4000-8000-000000000a02'::text) $$, 'the old password is gone and the recovery link stays');
SELECT is_empty($$ SELECT 1 FROM auth.sessions WHERE user_id = '00000083-0340-4000-8000-000000000a02' $$, 'a session opened in between ended');
SELECT is((SELECT encrypted_password FROM auth.users WHERE id = '00000083-0340-4000-8000-000000000a01'), 'old-hash', 'nobody else''s password changed');
SELECT is((SELECT decision_outcome FROM public.decision_log WHERE decision_inputs->>'password_reset_intent_id' = (SELECT id::text FROM second_intent)),
  'completed', 'the decision shows the result');

-- Five requests an hour, failed ones included.
INSERT INTO public.password_reset_intents (organization_id, target_user_id, email, status, created_at)
SELECT '00000083-0340-4000-8000-000000000001', '00000083-0340-4000-8000-000000000a03', 'x@example.test', 'failed', now() - interval '10 minutes'
  FROM generate_series(1, 5);
SET LOCAL ROLE authenticated;
SELECT throws_ok($$ SELECT pg_temp.reset('a03') $$, 'PT429', NULL, 'the sixth request in an hour is refused');
RESET ROLE;
DELETE FROM public.password_reset_intents WHERE target_user_id = '00000083-0340-4000-8000-000000000a03';

SELECT pg_temp.act_as('a04');
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.reset('a05')->>'ok', 'true', 'a platform admin can reset in any organization');
SELECT is(pg_temp.reset('a04')->>'access_scope_type', 'platform', 'an administrator can reset the own platform account and receives platform scope');
RESET ROLE;
SELECT ok(
  has_function_privilege('service_role', 'api.complete_password_reset_v1(uuid,boolean,text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.complete_password_reset_v1(uuid,boolean,text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.complete_password_reset_v1(uuid,boolean,text)', 'EXECUTE'),
  'only the service can report a result');

SELECT * FROM finish();
ROLLBACK;
