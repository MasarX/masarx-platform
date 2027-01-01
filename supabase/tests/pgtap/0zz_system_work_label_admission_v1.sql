BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SET LOCAL app.organization_onboarding_source = 'provision_demo_accounts_v1';
SELECT plan(48);

SELECT ok(bool_and(NOT has_function_privilege(caller,
  'public.lease_label_jobs(uuid,integer,integer)', 'EXECUTE')),
  'Application roles cannot bypass the API and claim batches directly')
FROM unnest(ARRAY['anon','authenticated']) caller;

SELECT ok(bool_and(has_function_privilege(caller,
  'public.lease_label_jobs(uuid,integer,integer)', 'EXECUTE')),
  'Service and renderer roles retain batch execution')
FROM unnest(ARRAY['service_role','label_renderer_role','edge_label_renderer_role']) caller;

SELECT ok(bool_and(NOT has_function_privilege(caller,
  'public.claim_label_jobs_with_budget_v1(uuid,integer,integer,uuid[],boolean,boolean,boolean)', 'EXECUTE')),
  'Only the owning RPCs can choose claim semantics')
FROM unnest(ARRAY['anon','authenticated','service_role','label_renderer_role','edge_label_renderer_role',
                  'edge_api_caller_role','ui_rpc_executor']) caller;

CREATE FUNCTION pg_temp.check_label_budgets()
RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  busy uuid := gen_random_uuid();
  quiet uuid := gen_random_uuid();
  free uuid := gen_random_uuid();
  branch_id uuid := gen_random_uuid();
  route_id uuid := gen_random_uuid();
  a uuid[] := ARRAY(SELECT gen_random_uuid() FROM generate_series(1, 107));
  b uuid[] := ARRAY(SELECT gen_random_uuid() FROM generate_series(1, 4));
  c uuid[] := ARRAY(SELECT gen_random_uuid() FROM generate_series(1, 5));
  collision uuid := gen_random_uuid();
  terminal_collision uuid := gen_random_uuid();
  first_healthy uuid := gen_random_uuid();
  fresh_lease jsonb;
  leased uuid[];
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT org, 'Label budget fixture', 'label-budget-' || org FROM unnest(ARRAY[busy, quiet, free]) org;
  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  )
  SELECT org, org, 'label_budget_fixture', 1, 'tenant', org, '{}', '[]'
  FROM unnest(ARRAY[busy, quiet, free]) org;
  INSERT INTO public.branches(id, organization_id, code, name, timezone, is_active)
  VALUES (branch_id, busy, 'budget', 'Budget fixture', 'UTC', true);
  INSERT INTO public.route_runs(id, organization_id, branch_id, status, planned_date)
  VALUES (route_id, busy, branch_id, 'planned', CURRENT_DATE);

  -- Give the test rows priority over unrelated fixtures during unscoped scans.
  INSERT INTO public.label_jobs (
    id, organization_id, template_id, template_version, template_snapshot, label_type,
    target_type, target_id, idempotency_key, requested_source, scheduled_at, created_at
  )
  SELECT job, org, org, 1, '{}', public.default_label_type_for_target_type('route_run'),
    'route_run', CASE WHEN org = busy THEN route_id ELSE gen_random_uuid() END, job::text, 'label_budget_fixture', '-infinity',
    now() - interval '1 day' + rank * interval '1 second'
  FROM (
    SELECT busy AS org, job, n AS rank FROM unnest(a) WITH ORDINALITY AS t(job, n)
    UNION ALL SELECT quiet, job, n + 10 FROM unnest(b) WITH ORDINALITY AS t(job, n)
    UNION ALL SELECT free, job, n + 20 FROM unnest(c) WITH ORDINALITY AS t(job, n)
    UNION ALL SELECT busy, collision, -2
    UNION ALL SELECT quiet, collision, -2
    UNION ALL SELECT busy, terminal_collision, -1
    UNION ALL SELECT quiet, terminal_collision, -1
    UNION ALL SELECT busy, first_healthy, 0
  ) jobs;
  UPDATE public.label_jobs SET status = 'failed'
  WHERE organization_id = quiet AND id = terminal_collision;

  UPDATE public.system_work_noisy_neighbor_policy SET enabled = false
    WHERE scope_type = 'system' AND queue_key = 'labels';
  RETURN NEXT is((SELECT count(*) FROM public.lease_label_jobs_by_ids(NULL, 60, 1, free)), 0::bigint,
    'Null targets cannot turn into a queue scan');
  RETURN NEXT is((SELECT count(*) FROM public.lease_label_jobs(free, 60, 2)), 2::bigint,
    'Without policy, a normal batch still fills the requested limit');
  RETURN NEXT is((public.lease_label_job(free, 60, c[3])).id, c[3],
    'Without policy, a single lease remains available');
  RETURN NEXT is((SELECT count(*) FROM public.system_work_charges WHERE organization_id = free), 0::bigint,
    'No policy means no debit');

  INSERT INTO public.system_work_noisy_neighbor_policy
    (scope_type, scope_id, queue_key, max_inflight, max_per_minute)
  VALUES ('tenant', busy, 'labels', 2, 3), ('tenant', quiet, 'labels', 4, 1);

  RETURN NEXT is((public.lease_label_job(busy, 120, collision, true)).id, NULL::uuid,
    'Renderer single rejects an ambiguous ID');
  RETURN NEXT is((SELECT count(*) FROM api.lease_label_jobs_by_ids_compact(
    ARRAY[collision, b[1]], 120, 2, busy)), 0::bigint, 'Scoped compact refuses collisions and foreign jobs');
  RETURN NEXT is((SELECT count(*) FROM api.lease_and_compose_label_payloads_compact(
    ARRAY[a[6], a[5]], 120, 1, busy)), 0::bigint,
    'A caller limit of one cannot truncate a two-job bundle even with two free slots');
  RETURN NEXT is((SELECT count(*) FROM public.label_jobs WHERE organization_id = busy AND id IN (a[5], a[6])
    AND status = 'pending' AND attempts = 0 AND last_attempt_at IS NULL AND lease_expires_at IS NULL),
    2::bigint, 'The complete request remains available to retry with a sufficient caller limit');
  RETURN NEXT is((SELECT count(*) FROM public.lease_and_compose_label_payloads_compact(
    a[1:3], 60, 3, busy)), 0::bigint, 'Compose refuses a batch exceeding capacity without taking a subset');
  RETURN NEXT is((SELECT count(*) FROM public.system_work_charges WHERE organization_id = busy), 0::bigint,
    'Rejected requests do not use rate credit');

  PERFORM set_config('request.jwt.claims', '{"role":"edge_label_renderer_role"}', true);
  SET LOCAL ROLE edge_label_renderer_role;
  SELECT array_agg(id ORDER BY created_at) INTO leased FROM api.lease_label_jobs(busy, 120, 8);
  RESET ROLE;
  RETURN NEXT is(leased, ARRAY[first_healthy, a[1]],
    'Scoped batch skips ambiguous IDs even with a terminal sibling and fills the available slots');
  RETURN NEXT ok((SELECT count(*) = 4 AND bool_and(attempts = 0 AND lease_expires_at IS NULL
      AND status = CASE WHEN organization_id = quiet AND id = terminal_collision THEN 'failed' ELSE 'pending' END)
    FROM public.label_jobs WHERE id IN (collision, terminal_collision)),
    'Neither side of either collision was mutated');
  RETURN NEXT is((SELECT units FROM public.system_work_charges WHERE organization_id = busy AND queue_key = 'labels'),
    2, 'Only the two leased rows are charged in one debit');
  RETURN NEXT is((api.lease_label_job(busy, 120, a[2], true)).id, NULL::uuid,
    'Single explicit renderer cannot bypass occupied slots');
  RETURN NEXT is((public.lease_label_job(busy, 120, NULL)).id, NULL::uuid,
    'Legacy fallback cannot bypass occupied slots');
  RETURN NEXT is((SELECT count(*) FROM public.lease_label_jobs_by_ids(a, 120, 5)), 0::bigint,
    'Legacy targeted leasing shares the active count');
  RETURN NEXT is((SELECT count(*) FROM public.lease_and_compose_label_payloads_compact(
    ARRAY[b[1], a[2]], 120, 2)), 0::bigint, 'A capped tenant rejects the whole cross-tenant compose request');
  RETURN NEXT is((SELECT attempts FROM public.label_jobs WHERE id = b[1]), 0,
    'A rejected compose does not mutate the healthy tenant');
  RETURN NEXT is((SELECT count(*) FROM public.system_work_charges WHERE organization_id = quiet), 0::bigint,
    'A rejected compose never debits the healthy tenant');

  -- Page one is all busy. Page two admits just one quiet job. The refill
  -- must proceed to the free tenant, without touching the colliding sibling.
  SELECT array_agg(id ORDER BY created_at) INTO leased FROM public.lease_label_jobs(NULL, 120, 2);
  RETURN NEXT is(leased, ARRAY[b[1], c[4]], 'Unscoped batch fills past two capped backlogs');
  RETURN NEXT is((public.lease_label_job(NULL, 120, NULL, true)).id, c[5],
    'Single fallback skips capped tenants before taking its one job');
  RETURN NEXT is((SELECT count(*) FROM public.system_work_charges WHERE organization_id = free), 0::bigint,
    'Mixed-policy batches still leave unconfigured tenants uncharged');

  UPDATE public.label_jobs SET lease_expires_at = now() - interval '1 minute'
  WHERE organization_id = busy AND id = a[1];
  SELECT to_jsonb(j) INTO STRICT fresh_lease FROM public.label_jobs j
  WHERE j.id = first_healthy AND j.organization_id = busy AND j.status = 'in_progress'
    AND j.lease_expires_at > now();
  RETURN NEXT is((SELECT count(*) FROM api.lease_and_compose_label_payloads_compact(
    ARRAY[first_healthy, a[5]], 120, 2, busy)), 0::bigint,
    'A fresh lease held by a different request cannot be adopted to complete a bundle');
  RETURN NEXT is((SELECT to_jsonb(j) FROM public.label_jobs j
    WHERE j.id = first_healthy AND j.organization_id = busy), fresh_lease,
    'The existing lease is unchanged after a refused bundle');
  RETURN NEXT is((SELECT count(*) FROM api.lease_and_compose_label_payloads_compact(
    ARRAY[a[5], a[6]], 120, 2, busy)), 0::bigint,
    'One free slot cannot admit part of a two-job direct print request');
  RETURN NEXT is((SELECT count(*) FROM public.label_jobs WHERE organization_id = busy AND id IN (a[5], a[6])
    AND status = 'pending' AND attempts = 0 AND last_attempt_at IS NULL AND lease_expires_at IS NULL),
    2::bigint, 'Both direct print jobs remain available for the later atomic retry');
  RETURN NEXT is((SELECT position FROM public.system_work_charges
    WHERE organization_id = busy AND queue_key = 'labels' AND latest), 2::bigint,
    'An atomic capacity refusal does not charge the one available slot');
  RETURN NEXT is((SELECT job_id FROM api.lease_label_jobs_by_ids_compact(
    ARRAY[a[2], a[2], a[3]], 120, 3, busy)), a[2], 'An expired lease frees one slot and repeated IDs lease once');
  UPDATE public.label_jobs SET status = 'succeeded', lease_expires_at = NULL
  WHERE organization_id = busy AND status = 'in_progress';
  RETURN NEXT is((public.lease_label_job(busy, 120, a[3])).id, NULL::uuid,
    'Finishing work releases slots but cannot replenish the rolling minute');
  RETURN NEXT is((SELECT sum(units) FROM public.system_work_charges
    WHERE organization_id = busy AND queue_key = 'labels'), 3::bigint, 'No retries or failed claims were charged');

  UPDATE public.system_work_charges SET charged_at = now() - interval '61 seconds'
  WHERE organization_id IN (busy, quiet) AND queue_key = 'labels';
  RETURN NEXT is((api.lease_label_job(busy, 120, a[3])).id, a[3], 'An aged debit restores single-job admission');
  RETURN NEXT is((SELECT position FROM public.system_work_charges WHERE organization_id = busy AND latest),
    4::bigint, 'A successful single job is charged exactly once');
  RETURN NEXT is((public.lease_label_job(busy, 120, NULL, true)).id, a[4], 'Renderer fallback takes the last slot');
  RETURN NEXT is((SELECT position FROM public.system_work_charges WHERE organization_id = busy AND latest),
    5::bigint, 'Fallback is also charged exactly once');

  -- The first page has one capped and one quiet job. The second page must
  -- account for the quiet reservation even before the final UPDATE runs.
  SELECT array_agg(id) INTO leased FROM public.lease_label_jobs_by_ids(ARRAY[a[5], b[2], b[3]], 90, 2);
  RETURN NEXT is(leased, ARRAY[b[2]], 'A refill cannot spend the same rate credit twice');
  RETURN NEXT is((SELECT position FROM public.system_work_charges WHERE organization_id = quiet AND latest),
    2::bigint, 'Only one new lease was charged across both pages');
  RETURN NEXT is((SELECT sum(attempts) FROM public.label_jobs WHERE id IN (a[5], b[3], b[4])), 0::bigint,
    'All denied jobs remain ready with unchanged attempts');

  UPDATE public.label_jobs SET status = 'succeeded', lease_expires_at = NULL
  WHERE organization_id = busy AND status = 'in_progress';
  UPDATE public.system_work_charges SET charged_at = now() - interval '61 seconds'
  WHERE organization_id = busy AND queue_key = 'labels';
  SET LOCAL ROLE edge_label_renderer_role;
  SELECT array_agg(job_id ORDER BY ord) INTO leased
  FROM api.lease_and_compose_label_payloads_compact(ARRAY[a[6], a[5]], 120, 2, busy)
    WITH ORDINALITY AS results(job_id, composed, compose_ms, ord)
  WHERE composed #>> '{payload,target,id}' = route_id::text;
  RESET ROLE;
  RETURN NEXT is(leased, ARRAY[a[6], a[5]], 'Successful composition returns both payloads in caller order');
  RETURN NEXT is((SELECT units FROM public.system_work_charges WHERE organization_id = busy AND latest),
    2, 'One debit covers both composed jobs');
  RETURN NEXT is((SELECT position FROM public.system_work_charges WHERE organization_id = busy AND latest),
    7::bigint, 'Composition does not charge twice through the targeted wrapper');

  -- Give the remaining 101 eligible jobs enough headroom that only the
  -- server's 100-job ceiling can block an atomic request.
  UPDATE public.system_work_noisy_neighbor_policy SET max_inflight = 200, max_per_minute = 200
  WHERE scope_type = 'tenant' AND scope_id = busy AND queue_key = 'labels';
  SET LOCAL ROLE edge_label_renderer_role;
  SELECT array_agg(job_id) INTO leased FROM api.lease_and_compose_label_payloads_compact(a[7:107], 120, 101, busy);
  RESET ROLE;
  RETURN NEXT is(coalesce(cardinality(leased), 0), 0, 'The server cap cannot silently lease a 100-job prefix');
  RETURN NEXT is((SELECT count(*) FROM public.label_jobs WHERE organization_id = busy AND id = ANY(a[7:107])
    AND status = 'pending' AND attempts = 0 AND last_attempt_at IS NULL AND lease_expires_at IS NULL),
    101::bigint, 'Every job in the oversized request is untouched');
  RETURN NEXT is((SELECT position FROM public.system_work_charges
    WHERE organization_id = busy AND queue_key = 'labels' AND latest), 7::bigint,
    'Oversized atomic requests consume no credit');
  SELECT array_agg(id ORDER BY created_at) INTO leased FROM public.lease_label_jobs_by_ids(a[7:107], 120, 101, busy);
  RETURN NEXT is(leased, a[7:106], 'Partial workers can still claim the first 100 eligible jobs in order');
  RETURN NEXT is((SELECT position FROM public.system_work_charges
    WHERE organization_id = busy AND queue_key = 'labels' AND latest), 107::bigint,
    'Only the independent worker batch is debited');
END;
$test$;
SELECT * FROM pg_temp.check_label_budgets();
SELECT * FROM finish();
ROLLBACK;
