-- The public forms count duplicate attempts, hold a lock per address and limit the length of text.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(16);

SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);

CREATE FUNCTION pg_temp.tenant(p_email text, p_ip text, p_notes text DEFAULT 'hello', p_page text DEFAULT NULL) RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.tenant_signup_request_create_v1(
    p_email => p_email, p_full_name => 'Limit Test', p_organization_name => 'Limit Test Org', p_notes => p_notes,
    p_page_url => p_page, p_ip_hash => p_ip, p_turnstile_verified => true);
$$;
CREATE FUNCTION pg_temp.demo(p_email text, p_ip text, p_notes text DEFAULT 'hello') RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.marketing_demo_request_create_v1(
    p_email => p_email, p_company => 'Limit Test Co', p_notes => p_notes, p_ip_hash => p_ip, p_turnstile_verified => true);
$$;
CREATE FUNCTION pg_temp.driver(p_email text, p_ip text, p_summary text DEFAULT 'hello') RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.marketplace_participant_request_create_v1(
    p_requested_participant_type_key => 'freelancer_driver', p_email => p_email, p_full_name => 'Limit Test',
    p_organization_name => 'Limit Test', p_requested_organization_id => '2a109000-0000-0000-0000-000000000001'::uuid,
    p_experience_summary => p_summary, p_ip_hash => p_ip, p_turnstile_verified => true);
$$;
CREATE FUNCTION pg_temp.holds_lock(p_key text) RETURNS boolean LANGUAGE sql AS $$
  SELECT EXISTS (
    SELECT 1 FROM pg_locks
    WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted AND objsubid = 1
      AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('public_request:' || p_key, 0));
$$;

INSERT INTO public.organizations (id, name, slug)
VALUES ('2a109000-0000-0000-0000-000000000001', 'Intake Limits Org', 'intake-limits-org');

-- One new row and nine duplicates use up the limit of 10 a minute (5 in ten minutes for demos).
CREATE TEMP TABLE attempts AS
SELECT i, pg_temp.tenant('dup@limits.example.test', 'ip-tenant') AS tenant,
          pg_temp.driver('dup@limits.example.test', 'ip-driver') AS driver
FROM generate_series(1, 10) i;
CREATE TEMP TABLE demo_attempts AS
SELECT i, pg_temp.demo('dup@limits.example.test', 'ip-demo') AS demo FROM generate_series(1, 5) i;

SELECT is((SELECT count(*)::int FROM attempts WHERE tenant->>'deduped' = 'true'), 9, 'a repeated signup matches the first');
SELECT is((SELECT count(DISTINCT tenant->>'attempt_id')::int FROM attempts), 9, 'each repeated signup has its own reference');
SELECT is(
  (SELECT metadata->>'request_id' FROM public.public_tracking_access_events
    WHERE id = (SELECT (tenant->>'attempt_id')::uuid FROM attempts WHERE i = 2)),
  (SELECT tenant->>'id' FROM attempts WHERE i = 1),
  'the reference leads support to the first request');
SELECT is(pg_temp.tenant('dup@limits.example.test', 'ip-tenant') #>> '{error,code}', 'rate_limited', 'repeated signups count toward the limit');
SELECT is((SELECT count(*)::int FROM attempts WHERE driver->>'deduped' = 'true' AND driver ? 'attempt_id'), 9, 'a repeated driver application matches the first');
SELECT is(pg_temp.driver('dup@limits.example.test', 'ip-driver') #>> '{error,code}', 'rate_limited', 'repeated driver applications count toward the limit');
SELECT is(pg_temp.demo('dup@limits.example.test', 'ip-demo') #>> '{error,code}', 'rate_limited', 'repeated demo requests count toward the limit');
SELECT is(pg_temp.tenant('dup@limits.example.test', 'ip-other')->>'deduped', 'true', 'another address is not limited');

SELECT ok(pg_temp.holds_lock('tenant_signup:ip-tenant'), 'signups of one address run one at a time');
SELECT ok(pg_temp.holds_lock('marketplace_signup:ip-driver'), 'driver applications of one address run one at a time');
SELECT ok(pg_temp.holds_lock('marketing_demo:ip-demo'), 'demo requests of one address run one at a time');

SELECT is(pg_temp.tenant('long@limits.example.test', 'ip-long', repeat('n', 4001)) #>> '{error,code}', 'field_too_long', 'long signup notes are refused');
SELECT is(pg_temp.driver('long@limits.example.test', 'ip-long', repeat('n', 4001)) #>> '{error,code}', 'field_too_long', 'a long driver summary is refused');
SELECT is(pg_temp.demo('long@limits.example.test', 'ip-long', repeat('n', 4001)) #>> '{error,code}', 'field_too_long', 'long demo notes are refused');
SELECT is(pg_temp.tenant('page@limits.example.test', 'ip-long', 'hello', 'https://example.test/?q=' || repeat('q', 3000))->>'ok', 'true', 'a long page address does not stop a signup');
SELECT is((SELECT max(char_length(page_url)) FROM public.tenant_signup_requests WHERE email = 'page@limits.example.test'), 2048, 'a long page address is cut');

SELECT * FROM finish();
ROLLBACK;
