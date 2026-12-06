BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(30);

CREATE TEMP TABLE inline_wake_fixture AS SELECT
  gen_random_uuid() AS org, gen_random_uuid() AS provider,
  'https://' || gen_random_uuid() || '.' || 'invalid' AS origin,
  jsonb_build_object('timeout_seconds', 1, 'poll_max_seconds', 0, 'poll_interval_ms', 50,
    'pending_reschedule_seconds', 30, 'lease_seconds', 30) AS options;
INSERT INTO public.organizations (id, name, slug)
SELECT org, 'Inline wake fixture', 'inline-wake-' || org FROM inline_wake_fixture;
INSERT INTO public.providers (id, organization_id, name, provider_type)
SELECT provider, org, 'Inline wake fixture provider', 'http' FROM inline_wake_fixture;

CREATE TEMP TABLE inline_wake_jobs AS
SELECT lane, gen_random_uuid() AS job
FROM (VALUES ('first'), ('within'), ('after'), ('disabled'), ('invalid'), ('failure'),
  ('reply-first'), ('reply-within'), ('reply-disabled'), ('reply-invalid'), ('reply-failure')) AS lanes(lane);
INSERT INTO public.outbound_calls
  (id, call_type, target_type, target_id, method, url, status, scheduled_at, context)
SELECT job, 'provider_api', 'provider', provider, 'POST', origin || '/' || job, 'pending', now(),
  jsonb_build_object('organization_id', org)
FROM inline_wake_jobs CROSS JOIN inline_wake_fixture;
SELECT public.upsert_settings_value_v1('edge_dispatch_policy', 'global', NULL,
  jsonb_build_object('enabled', true, 'endpoint_url', origin || '/functions/v1/api-caller/'),
  1, 'Inline wake fixture') FROM inline_wake_fixture;
UPDATE public.cron_config SET enabled = true, last_run_at = clock_timestamp(),
  inline_wake_not_before = NULL, inline_wake_pending = false
WHERE worker_name = 'outbound_wake_relay';

CREATE FUNCTION pg_temp.inline_wake_dispatch(p_lane text)
RETURNS jsonb LANGUAGE plpgsql AS $fixture$
BEGIN
  PERFORM set_config('response.headers', '[{"x-fixture-existing":"kept"}]', true);
  RETURN public.dispatch_outbound_call_inline(job, options)
  FROM pg_temp.inline_wake_jobs CROSS JOIN pg_temp.inline_wake_fixture WHERE lane = p_lane;
END;
$fixture$;

CREATE FUNCTION pg_temp.inline_wake_has_hint()
RETURNS boolean LANGUAGE sql AS $fixture$
  SELECT current_setting('response.headers')::jsonb @> '[{"x-masarx-inline-outbound-wake":"1"}]'::jsonb;
$fixture$;

CREATE TEMP TABLE inline_wake_net_baseline AS SELECT count(*) AS total FROM net.http_request_queue;
CREATE TEMP TABLE inline_wake_reservations (not_before timestamptz NOT NULL);

CREATE FUNCTION pg_temp.record_inline_wake_reservation()
RETURNS trigger LANGUAGE plpgsql AS $fixture$
BEGIN
  INSERT INTO pg_temp.inline_wake_reservations VALUES (NEW.inline_wake_not_before);
  RETURN NULL;
END;
$fixture$;

CREATE TRIGGER record_inline_wake_reservation
AFTER UPDATE OF inline_wake_pending ON public.cron_config
FOR EACH ROW WHEN (NEW.worker_name = 'outbound_wake_relay' AND NEW.inline_wake_pending)
EXECUTE FUNCTION pg_temp.record_inline_wake_reservation();

CREATE FUNCTION pg_temp.inline_wake_reservation_count()
RETURNS bigint LANGUAGE sql AS $fixture$
  SELECT count(*) FROM pg_temp.inline_wake_reservations;
$fixture$;

SELECT is(pg_temp.inline_wake_dispatch(lane),
  jsonb_build_object('status', 'pending', 'job_id', job, 'http_status', 202, 'completed', false),
  'inline wake preserves the successful handoff envelope') FROM inline_wake_jobs WHERE lane = 'first';
SELECT is(pg_temp.inline_wake_reservation_count(), 1::bigint, 'first inline handoff makes exactly one reservation');
SELECT ok(c.inline_wake_pending AND c.inline_wake_not_before = r.not_before
  AND o.status = 'pending_edge' AND o.edge_lease_token IS NULL AND o.lease_expires_at IS NULL
  AND current_setting('response.headers')::jsonb = '[{"x-fixture-existing":"kept"},{"x-masarx-inline-outbound-wake":"1"}]'::jsonb
  AND (SELECT count(*) FROM net.http_request_queue) = (SELECT total FROM inline_wake_net_baseline),
  'inline producer records the reservation and claimable job without queuing HTTP')
FROM public.cron_config c CROSS JOIN pg_temp.inline_wake_reservations r
JOIN inline_wake_jobs j ON j.lane = 'first' JOIN public.outbound_calls o ON o.id = j.job
WHERE c.worker_name = 'outbound_wake_relay';

SELECT is(api.try_start_outbound_wake_v1(), false, 'inline fixture holds the ordinary sweep slot');
WITH admission AS MATERIALIZED (SELECT api.try_start_inline_outbound_wake_v1() AS wait_ms)
SELECT ok((wait_ms BETWEEN 0 AND 2000) IS TRUE,
  'a producer reservation has its own admission and coalescing deadline') FROM admission;
SELECT is(api.try_start_inline_outbound_wake_v1(), NULL::integer, 'the inline admission slot cannot be spent twice');
SELECT ok(has_function_privilege('edge_api_caller_role', 'api.try_start_inline_outbound_wake_v1()', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'api.try_start_inline_outbound_wake_v1()', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'api.try_start_inline_outbound_wake_v1()', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.post_outbound_wake_v1(text,boolean)', 'EXECUTE')
  AND NOT has_function_privilege('service_role', 'public.try_post_inline_outbound_wake_v1()', 'EXECUTE')
  AND NOT has_function_privilege('edge_api_caller_role', 'public.try_post_inline_outbound_wake_v1()', 'EXECUTE'),
  'inline wake transport remains owner-only and admission is denied to browser roles');

SELECT is(ARRAY(
  SELECT acl.grantee FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) AS acl
  WHERE p.oid = 'api.try_start_inline_outbound_wake_v1()'::regprocedure
    AND acl.privilege_type = 'EXECUTE' AND acl.grantee <> p.proowner
), ARRAY['edge_api_caller_role'::regrole::oid], 'only the Edge worker role has a direct inline admission grant');
SELECT ok(NOT EXISTS (
  SELECT FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) AS acl
  WHERE p.oid IN ('public.post_outbound_wake_v1(text,boolean)'::regprocedure,
                  'public.try_post_inline_outbound_wake_v1()'::regprocedure)
    AND acl.privilege_type = 'EXECUTE' AND acl.grantee <> p.proowner
), 'both wake producer helpers have owner-only direct grants');

DO $$ BEGIN
  -- Set the age without relying on the test runner's wall time or sleeping.
  UPDATE public.cron_config SET inline_wake_not_before = clock_timestamp() + interval '2 seconds'
  WHERE worker_name = 'outbound_wake_relay';
  PERFORM pg_temp.inline_wake_dispatch('within');
END $$;
SELECT ok(pg_temp.inline_wake_reservation_count() = 1 AND NOT pg_temp.inline_wake_has_hint(),
  'a second inline handoff inside the window makes no extra reservation or wake hint');

UPDATE public.cron_config SET inline_wake_not_before = clock_timestamp() - interval '1 second'
WHERE worker_name = 'outbound_wake_relay';
DO $$ BEGIN PERFORM pg_temp.inline_wake_dispatch('after'); END $$;
SELECT ok(pg_temp.inline_wake_reservation_count() = 2 AND pg_temp.inline_wake_has_hint(),
  'an inline handoff after the window makes a new reservation and returns a new wake hint');

UPDATE public.settings SET cached_value = jsonb_set(cached_value, '{enabled}', 'false')
WHERE category = 'edge_dispatch_policy' AND scope_type = 'global' AND scope_id IS NULL;
SELECT is(api.try_start_inline_outbound_wake_v1(), NULL::integer, 'disabling dispatch also closes an already reserved inline admission');
UPDATE public.cron_config SET inline_wake_not_before = NULL
WHERE worker_name = 'outbound_wake_relay';
DO $$ BEGIN PERFORM pg_temp.inline_wake_dispatch('disabled'); END $$;
SELECT ok(pg_temp.inline_wake_reservation_count() = 2 AND NOT pg_temp.inline_wake_has_hint(),
  'an inline handoff with dispatch disabled makes no reservation or wake hint');

UPDATE public.settings s SET cached_value = s.cached_value || jsonb_build_object('enabled', true, 'endpoint_url', f.origin || '/other')
FROM inline_wake_fixture f WHERE s.category = 'edge_dispatch_policy' AND s.scope_type = 'global' AND s.scope_id IS NULL;
DO $$ BEGIN PERFORM pg_temp.inline_wake_dispatch('invalid'); END $$;
SELECT ok(pg_temp.inline_wake_reservation_count() = 2 AND NOT pg_temp.inline_wake_has_hint(),
  'an inline handoff with a mismatched endpoint makes no reservation or wake hint');

UPDATE public.settings s SET cached_value = jsonb_set(s.cached_value, '{endpoint_url}', to_jsonb(f.origin || '/functions/v1/api-caller'))
FROM inline_wake_fixture f WHERE s.category = 'edge_dispatch_policy' AND s.scope_type = 'global' AND s.scope_id IS NULL;

-- Supply an already queued job from the core while exercising the real reply dispatch wrapper.
CREATE OR REPLACE FUNCTION public.send_comms_reply_core(
  p_webhook_id uuid, p_webhook_source_id uuid, p_comm jsonb, p_organization_id uuid
)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $fixture$
  SELECT jsonb_build_object('queued', true, 'outbound_call_id', p_webhook_id);
$fixture$;

SELECT public.upsert_settings_value_v1('comms_reply_policy', 'global', NULL,
  '{"enabled":true,"dispatch":{"mode":"edge","timeout_seconds":10}}'::jsonb,
  1, 'Inline wake fixture');

CREATE FUNCTION pg_temp.inline_wake_reply_handed_off(p_lane text)
RETURNS boolean LANGUAGE plpgsql AS $fixture$
DECLARE
  v_job uuid;
  v_org uuid;
  v_result jsonb;
BEGIN
  SELECT job, org INTO STRICT v_job, v_org
  FROM pg_temp.inline_wake_jobs CROSS JOIN pg_temp.inline_wake_fixture WHERE lane = p_lane;
  PERFORM set_config('response.headers', '[]', true);
  v_result := public.send_comms_reply(v_job, NULL, '{}'::jsonb, v_org);
  RETURN v_result IS NOT DISTINCT FROM jsonb_build_object(
    'queued', true, 'outbound_call_id', v_job, 'dispatch_mode', 'edge',
    'dispatch', jsonb_build_object('status', 'queued', 'mode', 'edge', 'timeout_seconds', 10)
  ) AND EXISTS (SELECT 1 FROM public.outbound_calls WHERE id = v_job AND status = 'pending_edge');
END;
$fixture$;

UPDATE public.cron_config SET inline_wake_not_before = NULL, inline_wake_pending = false
WHERE worker_name = 'outbound_wake_relay';
SELECT ok(pg_temp.inline_wake_reply_handed_off('reply-first'), 'edge-mode reply preserves its result and hands off the job');
SELECT ok(pg_temp.inline_wake_reservation_count() = 3 AND pg_temp.inline_wake_has_hint(),
  'first edge-mode reply makes exactly one reservation and gives its caller a wake hint');

UPDATE public.cron_config SET inline_wake_not_before = clock_timestamp() + interval '2 seconds'
WHERE worker_name = 'outbound_wake_relay' AND inline_wake_not_before IS NOT NULL;
SELECT ok(pg_temp.inline_wake_reply_handed_off('reply-within'), 'a coalesced edge-mode reply still hands off its job');
SELECT ok(pg_temp.inline_wake_reservation_count() = 3 AND NOT pg_temp.inline_wake_has_hint(),
  'a second edge-mode reply inside the window makes no extra reservation or wake hint');

UPDATE public.cron_config SET inline_wake_not_before = NULL WHERE worker_name = 'outbound_wake_relay';
UPDATE public.settings SET cached_value = jsonb_set(cached_value, '{enabled}', 'false')
WHERE category = 'edge_dispatch_policy' AND scope_type = 'global' AND scope_id IS NULL;
SELECT ok(pg_temp.inline_wake_reply_handed_off('reply-disabled'), 'edge-mode reply hands off its job with Edge dispatch disabled');
SELECT ok(pg_temp.inline_wake_reservation_count() = 3 AND NOT pg_temp.inline_wake_has_hint(),
  'an edge-mode reply with dispatch disabled makes no reservation or wake hint');

UPDATE public.settings s SET cached_value = s.cached_value || jsonb_build_object('enabled', true, 'endpoint_url', f.origin || '/other')
FROM inline_wake_fixture f WHERE s.category = 'edge_dispatch_policy' AND s.scope_type = 'global' AND s.scope_id IS NULL;
SELECT ok(pg_temp.inline_wake_reply_handed_off('reply-invalid'), 'edge-mode reply hands off its job with a mismatched endpoint');
SELECT ok(pg_temp.inline_wake_reservation_count() = 3 AND NOT pg_temp.inline_wake_has_hint(),
  'an edge-mode reply with a mismatched endpoint makes no reservation or wake hint');

UPDATE public.settings s SET cached_value = jsonb_set(s.cached_value, '{endpoint_url}', to_jsonb(f.origin || '/functions/v1/api-caller'))
FROM inline_wake_fixture f WHERE s.category = 'edge_dispatch_policy' AND s.scope_type = 'global' AND s.scope_id IS NULL;
CREATE TEMP SEQUENCE inline_wake_failure_attempt;
CREATE OR REPLACE FUNCTION public.post_outbound_wake_v1(p_endpoint text, p_inline boolean)
RETURNS void LANGUAGE plpgsql AS $fixture$
BEGIN
  PERFORM nextval('pg_temp.inline_wake_failure_attempt');
  UPDATE public.cron_config SET inline_wake_not_before = clock_timestamp(), inline_wake_pending = true
  WHERE worker_name = 'outbound_wake_relay';
  PERFORM set_config('response.headers', '[{"x-masarx-inline-outbound-wake":"1"}]', true);
  RAISE EXCEPTION 'synthetic outbound wake reservation failure';
END;
$fixture$;
SELECT is(pg_temp.inline_wake_dispatch(lane),
  jsonb_build_object('status', 'pending', 'job_id', job, 'http_status', 202, 'completed', false),
  'a reservation failure preserves the inline handoff envelope') FROM inline_wake_jobs WHERE lane = 'failure';
SELECT ok(is_called, 'the failing inline wake was attempted') FROM pg_temp.inline_wake_failure_attempt;
SELECT ok(o.status = 'pending_edge' AND o.lease_expires_at IS NULL AND o.edge_lease_token IS NULL,
  'wake failure leaves a claimable handoff for the scheduled ingress wake')
FROM public.outbound_calls o JOIN inline_wake_jobs j ON j.job = o.id WHERE j.lane = 'failure';
SELECT ok(pg_temp.inline_wake_reservation_count() = 3 AND NOT pg_temp.inline_wake_has_hint(),
  'the failed inline wake leaves no reservation or wake hint');
SELECT ok(pg_temp.inline_wake_reply_handed_off('reply-failure'), 'wake failure preserves the edge-mode reply result and handoff');
SELECT is(last_value, 2::bigint, 'the reply also attempted the failing wake') FROM pg_temp.inline_wake_failure_attempt;
SELECT ok(pg_temp.inline_wake_reservation_count() = 3 AND NOT pg_temp.inline_wake_has_hint(),
  'the failed reply wake leaves no reservation or wake hint');

SELECT is((SELECT count(*) FROM net.http_request_queue), (SELECT total FROM inline_wake_net_baseline),
  'inline producers never add a legacy HTTP request across all fixture paths');

SELECT * FROM finish();
ROLLBACK;
