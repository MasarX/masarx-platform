-- A capped backlog is older than an entire tick. Exercise both real workers
-- and their side effects, including a skip ahead of the first successful start.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT ok(NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
          AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
          AND has_function_privilege('service_role', p.oid, 'EXECUTE'),
          p.oid::regprocedure || ' is a service worker')
FROM pg_proc p WHERE p.oid IN ('public.run_domain_events_worker()'::regprocedure,
                             'public.run_workflow_run_triggers_worker()'::regprocedure);

CREATE FUNCTION pg_temp.dispatch_tick() RETURNS text[] LANGUAGE plpgsql AS $$
DECLARE
  requests json;
  linked json;
BEGIN
  PERFORM set_config('app.force_worker', 'domain_events_worker', true);
  requests := public.run_domain_events_worker();
  PERFORM set_config('app.force_worker', 'workflow_run_triggers_worker', true);
  linked := public.run_workflow_run_triggers_worker();
  RETURN ARRAY[requests->>'status', linked->>'status'];
END;
$$;

CREATE FUNCTION pg_temp.test_dispatch() RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  capped uuid := gen_random_uuid();
  healthy uuid := gen_random_uuid();
  src uuid := gen_random_uuid();
  org uuid;
  target uuid;
  binding uuid;
  stamp timestamptz;
  source_run uuid;
  shared_resource uuid := gen_random_uuid();
  original uuid;
  replay uuid;
  n int;
  k text;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug)
    VALUES (capped, 'Capped', 'limit-' || capped), (healthy, 'Healthy', 'limit-' || healthy);
  PERFORM set_config('app.organization_onboarding_source', '', true);

  INSERT INTO public.workflow_templates (id, name, version, status, scope_type, scope_id)
    VALUES (src, 'source-' || src, 1, 'active', public.get_root_scope_type_key_v1(), NULL);

  FOREACH org IN ARRAY ARRAY[capped, healthy] LOOP
    target := gen_random_uuid();
    binding := gen_random_uuid();
    INSERT INTO public.workflow_templates (id, name, version, status, scope_type, scope_id)
      VALUES (target, 'target-' || target, 1, 'active', 'tenant', org);
    INSERT INTO public.workflow_run_triggers
      (id, organization_id, scope_type, scope_id, source_workflow_template_id, target_workflow_template_id)
      VALUES (binding, org, 'tenant', org, src, target);
    PERFORM public.upsert_tenant_domain_event_policy(org,
      jsonb_build_object('limits.synthetic', jsonb_build_object('workflow_template_id', target),
                        'limits.shared', jsonb_build_object('workflow_template_id', src)));
    FOR n IN 1..4 LOOP
      stamp := timestamptz '2000-01-01 00:00:00+00'
        + make_interval(secs => n + CASE WHEN org = healthy THEN 10 ELSE 0 END);
      INSERT INTO public.domain_events (organization_id, event_type, created_at, retry_count)
        VALUES (org, CASE WHEN org = capped AND n = 1 THEN 'limits.unmapped' ELSE 'limits.synthetic' END, stamp, n);
      -- One stale fire predates the scope check and must never start or spend a unit.
      source_run := public.start_workflow_run(src, jsonb_build_object('organization_id',
        CASE WHEN org = capped AND n = 1 THEN healthy ELSE org END));
      UPDATE public.workflow_runs SET workflow_status = 'completed', completed_at = stamp WHERE id = source_run;
      INSERT INTO public.workflow_trigger_fires (organization_id, workflow_run_trigger_id, source_workflow_run_id, created_at)
        VALUES (org, binding, source_run, stamp);
    END LOOP;
  END LOOP;

  UPDATE public.cron_config SET enabled = true, batch_size = 3
    WHERE worker_name IN ('domain_events_worker', 'workflow_run_triggers_worker');
  FOREACH k IN ARRAY ARRAY['requests', 'linked_runs'] LOOP
    RETURN NEXT is((public.system_work_resolve_policy_v1(k, healthy)).id, NULL::uuid, k || ' has no default cap');
    INSERT INTO public.system_work_noisy_neighbor_policy (scope_type, scope_id, queue_key, max_inflight, max_per_minute)
      VALUES ('tenant', capped, k, 1, 2);
  END LOOP;

  UPDATE public.system_work_worker_state SET paused = true
    WHERE worker_name IN ('domain_events_worker', 'workflow_run_triggers_worker');
  RETURN NEXT is(pg_temp.dispatch_tick(), ARRAY['throttled','throttled'], 'forced ticks honor operator pause');
  UPDATE public.system_work_worker_state SET paused = false
    WHERE worker_name IN ('domain_events_worker', 'workflow_run_triggers_worker');

  RETURN NEXT is(pg_temp.dispatch_tick(), ARRAY['completed','completed'], 'both workers run');
  RETURN NEXT is((SELECT array_agg(status ORDER BY created_at) FROM public.domain_events
      WHERE organization_id = capped AND event_type LIKE 'limits.%'),
    ARRAY['skipped','processing','pending','pending'], 'only the oldest mapped event starts');
  RETURN NEXT is((SELECT array_agg(fire_status ORDER BY created_at) FROM public.workflow_trigger_fires
      WHERE organization_id = capped), ARRAY['skipped','started','pending','pending'], 'scope still fences stale fires');
  RETURN NEXT is((SELECT count(*)::int FROM public.domain_events
      WHERE organization_id = healthy AND event_type = 'limits.synthetic' AND status = 'processing'), 1,
    'a denied request leaves the last slot for another tenant');
  RETURN NEXT is((SELECT count(*)::int FROM public.workflow_trigger_fires
      WHERE organization_id = healthy AND fire_status = 'started'), 1, 'a denied fire leaves the last slot too');
  FOREACH k IN ARRAY ARRAY['requests', 'linked_runs'] LOOP
    RETURN NEXT is(public.system_work_capacity_v1(k, capped, 0, 3), 1, k || ' skip did not spend the second unit');
  END LOOP;

  RETURN NEXT is(pg_temp.dispatch_tick(), ARRAY['completed','completed'], 'a second tick sees the active work');
  RETURN NEXT is((SELECT array_agg(retry_count ORDER BY created_at) FROM public.domain_events
      WHERE organization_id = capped AND event_type = 'limits.synthetic' AND status = 'pending'), ARRAY[3,4],
    'active requests hold their slot without burning retries');
  RETURN NEXT is((SELECT array_agg(attempts ORDER BY created_at) FROM public.workflow_trigger_fires
      WHERE organization_id = capped AND fire_status = 'pending' AND claimed_at IS NULL), ARRAY[0,0],
    'a live target holds its slot without claiming more fires');
  RETURN NEXT is((SELECT count(DISTINCT workflow_run_id)::int FROM public.domain_events
      WHERE organization_id = healthy AND event_type = 'limits.synthetic' AND status = 'processing'), 4,
    'an uncapped tenant can fill the entire event batch');
  RETURN NEXT is((SELECT count(DISTINCT target_workflow_run_id)::int FROM public.workflow_trigger_fires
      WHERE organization_id = healthy AND fire_status = 'started'), 4, 'an uncapped tenant can fill the fire batch');

  -- Stopping the target releases that slot. A separate outstanding claim still blocks dispatch.
  PERFORM public.workflow_mark_run_stopped(target_workflow_run_id, 'dispatch fixture')
    FROM public.workflow_trigger_fires WHERE organization_id = capped AND fire_status = 'started';
  UPDATE public.workflow_trigger_fires SET fire_status = 'claimed' WHERE id = (
    SELECT id FROM public.workflow_trigger_fires WHERE organization_id = capped AND fire_status = 'pending'
    ORDER BY created_at DESC LIMIT 1);
  RETURN NEXT is(pg_temp.dispatch_tick(), ARRAY['completed','completed'], 'tick with a claimed fire');
  RETURN NEXT is((SELECT count(*)::int FROM public.workflow_trigger_fires WHERE organization_id = capped
    AND fire_status = 'pending' AND attempts = 0), 1, 'a claimed fire consumes the slot released by a stopped run');
  UPDATE public.workflow_trigger_fires SET fire_status = 'pending' WHERE organization_id = capped AND fire_status = 'claimed';

  -- Real completion releases concurrency, but cannot return minute capacity.
  FOR n IN 1..2 LOOP
    UPDATE public.workflow_runs SET workflow_status = 'completed', completed_at = now()
    WHERE workflow_status = 'pending' AND id IN (
      SELECT workflow_run_id FROM public.domain_events WHERE organization_id = capped AND event_type = 'limits.synthetic'
      UNION ALL SELECT target_workflow_run_id FROM public.workflow_trigger_fires WHERE organization_id = capped);
    RETURN NEXT is(pg_temp.dispatch_tick(), ARRAY['completed','completed'], 'completion tick ' || n);
    RETURN NEXT is((SELECT count(*)::int FROM public.domain_events WHERE organization_id = capped
      AND event_type = 'limits.synthetic' AND workflow_run_id IS NOT NULL), 2, 'request minute ceiling on tick ' || n);
    RETURN NEXT is((SELECT count(*)::int FROM public.workflow_trigger_fires WHERE organization_id = capped
      AND fire_status = 'started' AND attempts = 1), 2, 'fire minute ceiling on tick ' || n);
  END LOOP;
  FOREACH k IN ARRAY ARRAY['requests', 'linked_runs'] LOOP
    RETURN NEXT is(public.system_work_capacity_v1(k, capped, 0, 3), 0, k || ' charged both starts across ticks');
  END LOOP;

  -- Enable headroom, then attempt dispatch to a template that is no longer active.
  -- Neither worker may debit the failed start. Existing error/retry handling owns it.
  UPDATE public.system_work_noisy_neighbor_policy SET max_per_minute = 3
    WHERE scope_id = capped AND queue_key IN ('requests', 'linked_runs');
  UPDATE public.workflow_templates SET status = 'archived'
    WHERE id = (SELECT target_workflow_template_id FROM public.workflow_run_triggers WHERE organization_id = capped);
  RETURN NEXT is(pg_temp.dispatch_tick(), ARRAY['completed','completed'], 'failed starts stay isolated');
  RETURN NEXT is((SELECT status FROM public.domain_events WHERE organization_id = capped
      AND event_type = 'limits.synthetic' AND retry_count = 4), 'failed', 'the request remains retryable');
  RETURN NEXT is((SELECT count(*)::int FROM public.workflow_trigger_fires WHERE organization_id = capped
      AND fire_status = 'error' AND target_workflow_run_id IS NULL), 1, 'one fire reports its failed start');
  FOREACH k IN ARRAY ARRAY['requests', 'linked_runs'] LOOP
    RETURN NEXT is(public.system_work_capacity_v1(k, capped, 0, 3), 1, k || ' failed starts do not spend a unit');
  END LOOP;

  -- Pre-policy runs stopped without finalizing the event. None should occupy the new limit.
  PERFORM public.workflow_mark_run_stopped(workflow_run_id, 'pre-policy stop') FROM public.domain_events
    WHERE organization_id = healthy AND event_type = 'limits.synthetic';
  PERFORM public.workflow_mark_run_stopped(target_workflow_run_id, 'pre-policy stop')
    FROM public.workflow_trigger_fires WHERE organization_id = healthy;
  INSERT INTO public.system_work_noisy_neighbor_policy (scope_type, scope_id, queue_key, max_inflight, max_per_minute)
    VALUES ('tenant', healthy, 'requests', 2, 3), ('tenant', healthy, 'linked_runs', 1, 1);
  RETURN NEXT is(public.system_work_request_capacity_v1(healthy, 3), 2, 'preexisting stopped requests leave both slots free');

  -- A replay can hit a live run in the same transaction. The third event still gets the second slot.
  INSERT INTO public.domain_events (organization_id, event_type, resource_type, resource_id, created_at)
    SELECT healthy, 'limits.synthetic', 'shipment', CASE WHEN i < 3 THEN shared_resource ELSE gen_random_uuid() END,
      stamp + make_interval(secs => i) FROM generate_series(1, 3) i;
  SELECT id INTO replay FROM public.workflow_trigger_fires WHERE organization_id = healthy ORDER BY created_at LIMIT 1;
  UPDATE public.workflow_trigger_fires SET fire_status = 'pending', target_workflow_run_id = NULL WHERE id = replay;
  source_run := public.start_workflow_run(src, jsonb_build_object('organization_id', healthy));
  UPDATE public.workflow_runs SET workflow_status = 'completed', completed_at = stamp WHERE id = source_run;
  INSERT INTO public.workflow_trigger_fires (organization_id, workflow_run_trigger_id, source_workflow_run_id, created_at)
    VALUES (healthy, binding, source_run, stamp + interval '1 second');
  PERFORM pg_temp.dispatch_tick();
  SELECT workflow_run_id INTO STRICT original FROM public.domain_events
    WHERE resource_id = shared_resource AND status = 'processing';
  RETURN NEXT is((SELECT workflow_run_id FROM public.domain_events WHERE resource_id = shared_resource AND status = 'skipped'),
    original, 'active duplicate points at the original without waiting for another completion');
  RETURN NEXT is((SELECT count(*)::int FROM public.domain_events WHERE organization_id = healthy
    AND resource_id IS NOT NULL AND event_type = 'limits.synthetic' AND status = 'processing'), 2, 'distinct request started');
  RETURN NEXT is(public.system_work_capacity_v1('requests', healthy, 0, 3), 1, 'the live replay did not spend credit');
  RETURN NEXT is((SELECT fire_status FROM public.workflow_trigger_fires WHERE id = replay), 'skipped', 'fire replay is skipped');
  RETURN NEXT is((SELECT fire_status FROM public.workflow_trigger_fires WHERE source_workflow_run_id = source_run),
    'started', 'the distinct fire uses the only minute credit');
  RETURN NEXT is(public.system_work_capacity_v1('linked_runs', healthy, 0, 1), 0, 'one fresh fire charged');

  PERFORM public.workflow_mark_run_stopped(original, 'new stop');
  RETURN NEXT is(public.system_work_request_capacity_v1(healthy, 2), 1, 'stop frees concurrency without refunding credit');
  INSERT INTO public.domain_events (organization_id, event_type, resource_type, resource_id, created_at)
    VALUES (healthy, 'limits.synthetic', 'shipment', shared_resource, stamp),
           (healthy, 'limits.synthetic', 'shipment', gen_random_uuid(), stamp + interval '1 second');
  PERFORM pg_temp.dispatch_tick();
  RETURN NEXT is((SELECT count(*)::int FROM public.domain_events WHERE resource_id = shared_resource
    AND status = 'skipped' AND workflow_run_id = original), 2, 'terminal replay never occupies a processing slot');
  RETURN NEXT is((SELECT count(*)::int FROM public.domain_events WHERE organization_id = healthy
    AND event_type = 'limits.synthetic' AND resource_id <> shared_resource AND status = 'processing'), 2,
    'the next independent request uses the released slot');
  RETURN NEXT is(public.system_work_capacity_v1('requests', healthy, 0, 2), 0, 'three distinct leases spent the full minute');

  -- Same template, resource and key, one remaining credit in each organization.
  UPDATE public.system_work_noisy_neighbor_policy SET max_inflight = 3, max_per_minute = 4
    WHERE scope_id = healthy AND queue_key = 'requests';
  INSERT INTO public.domain_events (organization_id, event_type, resource_type, resource_id, created_at)
    VALUES (healthy, 'limits.shared', 'shipment', shared_resource, stamp),
           (capped, 'limits.shared', 'shipment', shared_resource, stamp + interval '1 second');
  PERFORM pg_temp.dispatch_tick();
  RETURN NEXT ok((SELECT count(*) = 2 AND count(DISTINCT r.id) = 2
    AND count(r.idempotency_key) = 2 AND count(DISTINCT r.idempotency_key) = 1
    AND bool_and((r.context->>'organization_id' = e.organization_id::text) IS TRUE)
    FROM public.domain_events e JOIN public.workflow_runs r ON r.id = e.workflow_run_id
    WHERE e.resource_id = shared_resource AND e.event_type = 'limits.shared' AND e.status = 'processing'
      AND r.workflow_template_id = src), 'a shared template and key still produce two tenant-owned runs');
  FOREACH org IN ARRAY ARRAY[capped, healthy] LOOP
    RETURN NEXT is(public.system_work_capacity_v1('requests', org, 0, 1), 0, 'each tenant spent its own final credit');
  END LOOP;
END;
$$;
SELECT * FROM pg_temp.test_dispatch();
SELECT * FROM finish();
ROLLBACK;
