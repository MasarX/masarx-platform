BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT is(has_function_privilege(r, fn, 'EXECUTE'), r = 'service_role',
  r || ' has the expected privilege on ' || fn)
FROM unnest(ARRAY['anon','authenticated','ui_rpc_executor','edge_api_caller_role','service_role']) r
CROSS JOIN unnest(ARRAY['api.platform_export_dispatch_v1()', 'api.platform_export_reserve_v1(uuid)',
  'api.platform_export_publish_v1(jsonb)']) fn;
SELECT ok(NOT has_function_privilege(r, 'public.platform_export_worker_enabled_v1()', 'EXECUTE'),
  r || ' cannot inspect worker readiness')
FROM unnest(ARRAY['anon','authenticated','ui_rpc_executor','edge_api_caller_role','service_role']) r;
SELECT is((SELECT enabled FROM public.cron_config WHERE worker_name = 'platform_export_worker'),
  false, 'worker is disabled at installation');

CREATE FUNCTION pg_temp.check_export_dispatch() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  org uuid := gen_random_uuid();
  actor uuid := gen_random_uuid();
  denied uuid := gen_random_uuid();
  abandoned uuid := gen_random_uuid();
  pending uuid := gen_random_uuid();
  stopped uuid := gen_random_uuid();
  target uuid;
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
  INSERT INTO public.platform_export_jobs
    (id, requested_by, ticket_reference, reason, redaction_policy, status, started_at)
    SELECT id, actor, 'S5', 'private', 'strict', 'processing', statement_timestamp()
    FROM unnest(ARRAY[closed_export, live_export]) id;
  INSERT INTO public.platform_export_job_events (job_id, event_type, metadata)
    SELECT id, 'requested', '{"tenant_count":1}'::jsonb FROM public.platform_export_jobs WHERE requested_by = actor;
  INSERT INTO public.platform_export_job_tenants (job_id, organization_id)
    SELECT id, org FROM public.platform_export_jobs WHERE requested_by = actor;
  INSERT INTO public.platform_export_job_datasets (job_id, dataset)
    SELECT id, CASE WHEN id = live_export THEN 'scan_events' ELSE 'clients' END
    FROM public.platform_export_jobs WHERE requested_by = actor;
  UPDATE public.platform_export_redaction_policies SET active = false WHERE policy_key = 'standard';
  PERFORM set_config('request.method', 'POST', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  -- scan_events permits a repeated UUID at different instants. A cursor
  -- split between those rows must fail before exporting a truncated page.
  INSERT INTO public.scan_events (id, organization_id, scan_type, barcode, captured_at)
    SELECT lpad(to_hex(n),32,'0')::uuid, org, 'pickup', 'synthetic-' || n, now() FROM generate_series(1,200) n;
  result := api.platform_export_read_page_v1(live_export, org, 'scan_events', NULL, 200);
  RETURN NEXT is(result->>'next', lpad(to_hex(200),32,'0')::uuid::text, 'ordered full page advances the cursor');
  INSERT INTO public.scan_events (id, organization_id, scan_type, barcode, captured_at)
    VALUES (lpad(to_hex(200),32,'0')::uuid, org, 'pickup', 'synthetic-201',
      CASE WHEN now() = date_trunc('month',now()) THEN now() + interval '1 microsecond' ELSE now() - interval '1 microsecond' END);
  RETURN NEXT throws_ok(format('SELECT api.platform_export_read_page_v1(%L,%L,''scan_events'',NULL,200)',live_export,org),
    '22023','export_cursor_ambiguous','duplicate scan at 200/201 fails closed');
  RETURN NEXT throws_ok(format('SELECT api.platform_export_read_page_v1(%L,%L,''scan_events'')',live_export,org),
    '22023','export_cursor_ambiguous','duplicate scan within a page fails closed');

  RETURN NEXT is(api.platform_export_dispatch_v1(), '{}'::jsonb, 'disabled worker leaves queue untouched');
  RETURN NEXT is(api.platform_export_reserve_v1(live_export), false, 'disabled worker cannot reserve');
  UPDATE public.cron_config SET enabled = true, last_run_at = NULL WHERE worker_name = 'platform_export_worker';
  IF to_regprocedure('public.platform_export_erasure_ready_v1(uuid)') IS NULL THEN
    RETURN NEXT is(api.platform_export_dispatch_v1(), '{}'::jsonb, 'missing erasure guard blocks dispatch');
    RETURN NEXT is(api.platform_export_reserve_v1(live_export), false, 'missing erasure guard blocks reservations');
    RETURN NEXT ok((SELECT last_run_at IS NULL FROM public.cron_config WHERE worker_name = 'platform_export_worker'),
      'missing guards consume no throttle or queue slot');
    RETURN NEXT is((SELECT status FROM public.platform_export_jobs WHERE id = pending), 'queued', 'request preserved');
    RETURN;
  END IF;

  RETURN NEXT ok(public.platform_export_worker_enabled_v1(), 'combined installation has all required guards');
  UPDATE storage.buckets SET public = true WHERE id = 'platform-exports';
  RETURN NEXT is(api.platform_export_dispatch_v1(), '{"bucket_blocked":true,"cleanup":[]}'::jsonb,
    'even without eligible objects, configuration drift blocks new work');
  RETURN NEXT is((SELECT error_code FROM public.platform_export_jobs WHERE id = abandoned),
    'worker_timeout', 'public drift does not roll back stale-job failure');
  UPDATE storage.buckets SET public = false WHERE id = 'platform-exports';
  UPDATE public.cron_config SET last_run_at = NULL WHERE worker_name = 'platform_export_worker';
  SET LOCAL ROLE service_role;
  result := api.platform_export_dispatch_v1();
  RETURN NEXT is(result->'job', jsonb_build_object('id', pending, 'status', 'processing',
    'tenant_ids', jsonb_build_array(org), 'datasets', jsonb_build_array('clients')),
    'a revoked request cannot starve eligible jobs or expose request metadata');
  RETURN NEXT is(api.platform_export_dispatch_v1(), '{}'::jsonb, 'duplicate wakes share the throttle');
  RETURN NEXT is(api.platform_export_reserve_v1(stopped), false, 'cancelled export cannot upload');
  RESET ROLE;
  UPDATE public.users SET user_type = 'ops_admin' WHERE id = actor;
  SET LOCAL ROLE service_role;
  RETURN NEXT is(api.platform_export_reserve_v1(pending), false, 'revocation blocks an in-flight upload');
  RESET ROLE;
  UPDATE public.users SET user_type = 'super_admin' WHERE id = actor;
  RETURN NEXT is((SELECT error_code FROM public.platform_export_jobs WHERE id = denied),
    'export_scope_unavailable', 'revoked policy fails before any page read');
  RETURN NEXT is((SELECT status FROM public.platform_export_jobs WHERE id = stopped),
    'cancelled', 'cancelled jobs stay cancelled');
  FOREACH target IN ARRAY ARRAY[pending, closed_export, live_export] LOOP
    RETURN NEXT ok(api.platform_export_reserve_v1(target), 'processing job can reserve a private upload');
    RETURN NEXT ok(NOT api.platform_export_reserve_v1(target), 'reservation cannot be reused');
    INSERT INTO storage.objects (bucket_id, name) VALUES ('platform-exports', public.platform_export_key_v1(target));
  END LOOP;
  UPDATE public.cron_config SET last_run_at = NULL WHERE worker_name = 'platform_export_worker';
  result := api.platform_export_dispatch_v1();
  RETURN NEXT is(result, '{"job":null,"cleanup":[]}'::jsonb, 'later wake cannot steal or delete a live claim');
  RETURN NEXT is((SELECT count(*) FROM public.platform_export_job_events
    WHERE job_id = pending AND event_type = 'started'), 1::bigint, 'one claim creates one start event');
  UPDATE public.platform_export_jobs SET started_at = clock_timestamp() - interval '1 minute' WHERE id = pending;
  RETURN NEXT throws_ok(format('SELECT api.platform_export_publish_v1(%L::jsonb)', jsonb_build_object(
    'job_id', pending, 'artifact_bucket', 'platform-exports', 'artifact_key', public.platform_export_key_v1(pending),
    'artifact_expires_at', clock_timestamp() + interval '1 hour')),
    '42501', 'export_publication_refused', 'late completed uploads cannot publish');

  -- Tenant closure can expire an artifact before its original deadline.
  UPDATE public.platform_export_jobs SET status = CASE WHEN id = closed_export THEN 'expired' ELSE 'ready' END,
    artifact_bucket = 'platform-exports', artifact_key = public.platform_export_key_v1(id),
    artifact_expires_at = now() + interval '1 hour', completed_at = now() WHERE id IN (closed_export, live_export);
  UPDATE public.cron_config SET last_run_at = NULL WHERE worker_name = 'platform_export_worker';
  UPDATE public.platform_export_jobs SET status = 'queued', redaction_policy = 'strict' WHERE id = denied;
  UPDATE public.platform_export_jobs SET started_at = now() - interval '10 minutes' WHERE id = pending;
  UPDATE storage.buckets SET public = true WHERE id = 'platform-exports';
  result := api.platform_export_dispatch_v1();
  RETURN NEXT ok(result->'cleanup' @> jsonb_build_array(closed_export, pending)
    AND jsonb_array_length(result->'cleanup') = 2 AND result->'bucket_blocked' = 'true'::jsonb AND NOT (result ? 'job'),
    'drift preserves timeout and early-expiry cleanup while protecting the live object');
  RETURN NEXT is((SELECT error_code FROM public.platform_export_jobs WHERE id = pending),
    'worker_timeout', 'public drift commits stale failure alongside cleanup');
  RETURN NEXT is((SELECT status FROM public.platform_export_jobs WHERE id = denied),
    'queued', 'public drift and cleanup cannot claim work');
  UPDATE storage.buckets SET public = false WHERE id = 'platform-exports';
  UPDATE public.cron_config SET last_run_at = NULL WHERE worker_name = 'platform_export_worker';
  RETURN NEXT is(api.platform_export_dispatch_v1(), result - 'bucket_blocked',
    'unconfirmed deletion is retried before taking more work');
END;
$test$;
SELECT * FROM pg_temp.check_export_dispatch();
SELECT * FROM finish();
ROLLBACK;
