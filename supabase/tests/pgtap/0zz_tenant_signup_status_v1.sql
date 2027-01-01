BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(22);
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);

SELECT ok(NOT has_function_privilege(role_name, signature, 'EXECUTE'), role_name || ' denied ' || signature)
FROM (VALUES ('anon'), ('authenticated')) roles(role_name)
CROSS JOIN (VALUES ('api.tenant_signup_status_issue_v1(uuid,text,text,text)'),
                   ('api.tenant_signup_status_v1(uuid,uuid,text,text,uuid,text)')) functions(signature);
SELECT ok(has_function_privilege('service_role', 'api.tenant_signup_status_issue_v1(uuid,text,text,text)', 'EXECUTE')
      AND has_function_privilege('service_role', 'api.tenant_signup_status_v1(uuid,uuid,text,text,uuid,text)', 'EXECUTE'),
      'only service clients issue and read receipts');

INSERT INTO auth.users (id, email, email_confirmed_at, is_anonymous) VALUES
  ('a7c04813-f76c-452e-9344-b420d66b46e9', 'signup@example.test', now(), false),
  ('a7c04813-f76c-452e-9344-b420d66b46ea', 'other@example.test', now(), false);
INSERT INTO public.tenant_signup_requests(id, email, full_name, organization_name)
VALUES ('a7c04813-f76c-452e-9344-b420d66b46e8', 'signup@example.test', 'Test', 'Example');
CREATE TEMP TABLE receipts AS
SELECT id, api.tenant_signup_status_issue_v1(id, repeat('a', 64), repeat('b', 64), repeat('d', 64)) AS receipt
FROM (VALUES ('a7c04813-f76c-452e-9344-b420d66b46e8'::uuid), (gen_random_uuid())) refs(id);
CREATE FUNCTION pg_temp.lookup(p_id uuid, p_receipt uuid, p_digest text DEFAULT repeat('a', 64),
  p_actor uuid DEFAULT 'a7c04813-f76c-452e-9344-b420d66b46e9', p_owner text DEFAULT repeat('d', 64))
RETURNS jsonb LANGUAGE sql AS $$
  SELECT api.tenant_signup_status_v1(p_receipt, p_id, p_digest, repeat('c', 64), p_actor, p_owner);
$$;

SELECT is(pg_temp.lookup(id, receipt), '{"ok":true,"status":"pending"}'::jsonb, 'fresh and synthetic attempts are neutral')
FROM receipts;
UPDATE public.tenant_signup_requests SET status = 'approved', approved_auth_user_id = 'a7c04813-f76c-452e-9344-b420d66b46e9'
WHERE id = 'a7c04813-f76c-452e-9344-b420d66b46e8';
SELECT is(pg_temp.lookup(id, receipt, p_actor => NULL, p_owner => NULL),
  '{"ok":true,"status":"pending"}'::jsonb, 'receipt alone stays neutral after approval') FROM receipts;
SELECT is(pg_temp.lookup(id, receipt, p_owner => repeat('e', 64)),
  '{"ok":true,"status":"pending"}'::jsonb, 'unrelated proof stays neutral') FROM receipts;
SELECT is(pg_temp.lookup(id, receipt, p_actor => 'a7c04813-f76c-452e-9344-b420d66b46ea')->>'status',
  'pending', 'wrong account cannot read decision') FROM receipts;
UPDATE auth.users SET email_confirmed_at = NULL WHERE id = 'a7c04813-f76c-452e-9344-b420d66b46e9';
SELECT is(pg_temp.lookup(id, receipt)->>'status', 'pending', 'unconfirmed mailbox denied')
FROM receipts WHERE id = 'a7c04813-f76c-452e-9344-b420d66b46e8';
UPDATE auth.users SET email_confirmed_at = now() WHERE id = 'a7c04813-f76c-452e-9344-b420d66b46e9';
UPDATE public.tenant_signup_requests SET approved_auth_user_id = gen_random_uuid() WHERE id = 'a7c04813-f76c-452e-9344-b420d66b46e8';
SELECT is(pg_temp.lookup(id, receipt)->>'status', 'pending', 'matching email cannot override a different approved account')
FROM receipts WHERE id = 'a7c04813-f76c-452e-9344-b420d66b46e8';
UPDATE public.tenant_signup_requests SET approved_auth_user_id = 'a7c04813-f76c-452e-9344-b420d66b46e9'
WHERE id = 'a7c04813-f76c-452e-9344-b420d66b46e8';
SELECT is(pg_temp.lookup(id, receipt), '{"ok":true,"status":"approved"}'::jsonb, 'approval returns minimal status')
FROM receipts WHERE id = 'a7c04813-f76c-452e-9344-b420d66b46e8';
SELECT is(pg_temp.lookup(id, receipt), '{"ok":true,"status":"pending"}'::jsonb, 'duplicate stays pending')
FROM receipts WHERE id <> 'a7c04813-f76c-452e-9344-b420d66b46e8';
SELECT is(pg_temp.lookup('a7c04813-f76c-452e-9344-b420d66b46e8', receipt) #>> '{error,code}', 'invalid_receipt', 'cross-request denied')
FROM receipts WHERE id <> 'a7c04813-f76c-452e-9344-b420d66b46e8';
SELECT is(pg_temp.lookup(id, receipt, repeat('f', 64)) #>> '{error,code}', 'invalid_receipt', 'wrong secret denied')
FROM receipts LIMIT 1;
UPDATE public.public_tracking_access_events SET created_at = public.workflow_now() - interval '48 hours'
WHERE id IN (SELECT receipt FROM receipts);
SELECT is(pg_temp.lookup(id, receipt) #>> '{error,code}', 'invalid_receipt', 'expiry boundary denied')
FROM receipts LIMIT 1;
SELECT is((SELECT count(*) FROM public.public_tracking_access_events
  WHERE action_name = 'tenant_signup_status' AND ip_hash = repeat('c', 64)), 15::bigint, 'invalid attempts count too');
INSERT INTO public.public_tracking_access_events(action_name, ip_hash)
SELECT 'tenant_signup_status', repeat('c', 64) FROM generate_series(1, 20);
SELECT is(pg_temp.lookup(NULL, NULL) #>> '{error,code}', 'rate_limited', 'address limit applies before lookup');
SELECT * FROM finish();
ROLLBACK;
