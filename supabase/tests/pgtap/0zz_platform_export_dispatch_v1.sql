BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT ok(NOT has_function_privilege(r, 'api.platform_export_dispatch_v1()', 'EXECUTE'),
  r || ' cannot claim jobs, read scopes or obtain cleanup targets')
FROM unnest(ARRAY['anon','authenticated','ui_rpc_executor','edge_api_caller_role']) r;
SELECT ok(NOT has_function_privilege(r, 'api.platform_export_can_upload_v1(uuid)', 'EXECUTE'),
  r || ' cannot probe export upload permissions')
FROM unnest(ARRAY['anon','authenticated','ui_rpc_executor','edge_api_caller_role']) r;

CREATE FUNCTION pg_temp.check_export_dispatch() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  org uuid := gen_random_uuid();
  actor uuid := gen_random_uuid();
  denied uuid := gen_random_uuid();
  abandoned uuid := gen_random_uuid();
  pending uuid := gen_random_uuid();
  stopped uuid := gen_random_uuid();
  orphan uuid := gen_random_uuid();
  closed_export uuid := gen_random_uuid();
  live_export uuid := gen_random_uuid();
  result jsonb;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES (org, 'Synthetic dispatch', 'export-' || org);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO auth.users (id, email) VALUES (actor, actor || '@example.test');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
    VALUES (actor, org, actor || '@example.test', 'Synthetic worker', 'super_admin', 'active', 'platform')
    ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id,
      user_type = EXCLUDED.user_type, status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;
  INSERT INTO public.platform_export_jobs
    (id, requested_by, ticket_reference, reason, redaction_policy, status, created_at, started_at) VALUES
    (denied, actor, 'S1', 'private', 'standard', 'queued', now() - interval '2 hours', NULL),
    (abandoned, actor, 'S2', 'private', 'strict', 'processing', now() - interval '1 hour', now() - interval '30 minutes'),
    (pending, actor, 'S3', 'private', 'strict', 'queued', now(), NULL),
    (stopped, actor, 'S4', 'private', 'strict', 'cancelled', now(), NULL);
  -- Tenant closure can expire an artifact before its original deadline.
  INSERT INTO public.platform_export_jobs
    (id, requested_by, ticket_reference, reason, redaction_policy, status,
     artifact_bucket, artifact_key, artifact_expires_at, completed_at)
    SELECT id, actor, 'S5', 'private', 'strict', CASE WHEN id = closed_export THEN 'expired' ELSE 'ready' END,
      'platform-exports', 'platform-exports/' || id::text || '/export.json', now() + interval '1 hour', now()
    FROM unnest(ARRAY[closed_export, live_export]) id;
  INSERT INTO public.platform_export_job_tenants (job_id, organization_id)
    SELECT id, org FROM public.platform_export_jobs WHERE requested_by = actor;
  INSERT INTO public.platform_export_job_datasets (job_id, dataset)
    SELECT id, 'clients' FROM public.platform_export_jobs WHERE requested_by = actor;
  UPDATE public.platform_export_redaction_policies SET active = false WHERE policy_key = 'standard';
  PERFORM set_config('request.method', 'POST', true);
  INSERT INTO storage.objects (bucket_id, name)
    SELECT 'platform-exports', 'platform-exports/' || id::text || '/export.json'
    FROM unnest(ARRAY[abandoned, stopped, orphan, closed_export, live_export]) id;
  INSERT INTO storage.objects (bucket_id, name) VALUES
    ('platform-exports', 'platform-exports/' || gen_random_uuid()::text || '/other.json'),
    ('platform-exports', 'platform-exports/invalid/export.json');
  UPDATE public.cron_config SET last_run_at = NULL WHERE worker_name = 'platform_export_worker';

  SET LOCAL ROLE service_role;
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  result := api.platform_export_dispatch_v1();
  RETURN NEXT is(result->'job', jsonb_build_object('id', pending, 'status', 'processing',
    'tenant_ids', jsonb_build_array(org), 'datasets', jsonb_build_array('clients')),
    'a revoked request cannot starve eligible jobs or expose request metadata');
  RETURN NEXT ok(result->'cleanup' @> jsonb_build_array(abandoned, stopped, orphan)
    AND jsonb_array_length(result->'cleanup') = 4,
    'clean only exact worker keys for abandoned, cancelled and deleted jobs');
  RETURN NEXT ok(result->'cleanup' ? closed_export::text AND NOT (result->'cleanup' ? live_export::text),
    'early expiry removes the closed export and preserves the ready export with the same future deadline');
  RETURN NEXT is(api.platform_export_dispatch_v1(), '{}'::jsonb, 'duplicate wakes share the throttle');
  RETURN NEXT is(api.platform_export_can_upload_v1(pending), true, 'the claimed export can upload');
  RETURN NEXT is(api.platform_export_can_upload_v1(stopped), false, 'cancelled export cannot upload');
  RESET ROLE;
  UPDATE public.users SET user_type = 'ops_admin' WHERE id = actor;
  SET LOCAL ROLE service_role;
  RETURN NEXT is(api.platform_export_can_upload_v1(pending), false, 'requester revocation blocks an in-flight upload');
  RESET ROLE;
  UPDATE public.users SET user_type = 'super_admin' WHERE id = actor;
  RETURN NEXT is((SELECT error_code FROM public.platform_export_jobs WHERE id = denied),
    'export_scope_unavailable', 'revoked policy fails before any page read');
  RETURN NEXT is((SELECT error_code FROM public.platform_export_jobs WHERE id = abandoned),
    'worker_timeout', 'a lost worker does not strand a processing job');
  RETURN NEXT is((SELECT status FROM public.platform_export_jobs WHERE id = stopped),
    'cancelled', 'cancelled jobs stay cancelled');
  INSERT INTO storage.objects (bucket_id, name)
    VALUES ('platform-exports', 'platform-exports/' || pending::text || '/export.json');
  UPDATE public.cron_config SET last_run_at = NULL WHERE worker_name = 'platform_export_worker';
  SET LOCAL ROLE service_role;
  result := api.platform_export_dispatch_v1();
  RETURN NEXT is(result->'job', 'null'::jsonb, 'later wake cannot steal a live claim');
  RETURN NEXT ok(NOT (result->'cleanup' ? pending::text) AND result->'cleanup' ? orphan::text,
    'retry orphan cleanup without touching an in-flight upload');
  RESET ROLE;
  RETURN NEXT is((SELECT count(*) FROM public.platform_export_job_events
    WHERE job_id = pending AND event_type = 'started'), 1::bigint, 'one claim creates one start event');
END;
$test$;
SELECT * FROM pg_temp.check_export_dispatch();
SELECT * FROM finish();
ROLLBACK;
