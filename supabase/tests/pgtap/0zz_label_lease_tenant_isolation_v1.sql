BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(33);

CREATE FUNCTION pg_temp.exercise_label_leases()
RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  org_a uuid := gen_random_uuid();
  org_b uuid := gen_random_uuid();
  branch_a uuid := gen_random_uuid();
  route_a uuid := gen_random_uuid();
  client_b uuid := gen_random_uuid();
  shared_pending uuid := gen_random_uuid();
  shared_terminal uuid := gen_random_uuid();
  full_job uuid := gen_random_uuid();
  compact_job uuid := gen_random_uuid();
  worker_job uuid := gen_random_uuid();
  legacy_job uuid := gen_random_uuid();
  shared_leased uuid := gen_random_uuid();
  explicit_job uuid := gen_random_uuid();
  compose_job uuid := gen_random_uuid();
  scoped_job uuid := gen_random_uuid();
  scoped_compact uuid := gen_random_uuid();
  foreign_job uuid := gen_random_uuid();
  exhausted uuid := gen_random_uuid();
  future_job uuid := gen_random_uuid();
  terminal uuid := gen_random_uuid();
  invalid_client uuid := gen_random_uuid();
  row_before jsonb;
  collisions_before jsonb;
  leased public.label_jobs%ROWTYPE;
  ids uuid[];
  payload jsonb;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (org_a, 'Label A', 'lease-' || org_a), (org_b, 'Label B', 'lease-' || org_b);
  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  )
  SELECT org, org, 'lease_fixture', 1, 'tenant', org, '{}', '[]'
  FROM unnest(ARRAY[org_a, org_b]) AS org;
  INSERT INTO public.branches(id, organization_id, code, name, timezone, is_active)
  VALUES (branch_a, org_a, 'lease', 'Label lease branch', 'UTC', true);
  INSERT INTO public.route_runs(id, organization_id, branch_id, status, planned_date)
  VALUES (route_a, org_a, branch_a, 'planned', CURRENT_DATE);
  INSERT INTO public.clients(id, organization_id, name, slug, status)
  VALUES (client_b, org_b, 'Client B', 'lease-' || client_b, 'active');

  INSERT INTO public.label_jobs (
    id, organization_id, client_id, template_id, template_version, template_snapshot,
    label_type, target_type, target_id, idempotency_key, requested_source,
    status, scheduled_at, attempts, max_attempts
  )
  SELECT job, org, CASE WHEN job = invalid_client THEN client_b END, org, 1, '{}',
    public.default_label_type_for_target_type('route_run'), 'route_run',
    CASE WHEN org = org_a THEN route_a ELSE gen_random_uuid() END, job::text, 'lease_fixture',
    state, now() + delay, tries, 3
  FROM (VALUES
    (shared_pending,  org_a, 'pending',   interval '-2 hours', 0),
    (shared_pending,  org_b, 'pending',   interval '-2 hours', 1),
    (shared_terminal, org_a, 'pending',   interval '-90 minutes', 0),
    (shared_terminal, org_b, 'succeeded', interval '-1 hour',  1),
    (full_job,        org_a, 'pending',   interval '0',        0),
    (compact_job,     org_a, 'pending',   interval '0',        0),
    (shared_leased,   org_a, 'pending',     interval '-1 hour', 0),
    (shared_leased,   org_b, 'in_progress', interval '-1 hour', 1),
    (legacy_job,      org_a, 'pending',   interval '0',        0),
    (worker_job,      org_a, 'pending',   interval '-1 minute', 0),
    (explicit_job,    org_a, 'pending',   interval '0',        0),
    (compose_job,     org_a, 'pending',   interval '0',        0),
    (scoped_job,      org_a, 'pending',   interval '0',        0),
    (scoped_compact,  org_a, 'pending',   interval '0',        0),
    (foreign_job,     org_b, 'pending',   interval '-3 hours', 0),
    (exhausted,       org_a, 'pending',   interval '-4 hours', 3),
    (future_job,      org_a, 'pending',   interval '1 day',    0),
    (terminal,        org_a, 'failed',    interval '-4 hours', 2),
    (invalid_client,  org_a, 'pending',   interval '-4 hours', 0)
  ) AS fixtures(job, org, state, delay, tries);

  UPDATE public.label_jobs SET last_attempt_at = now(), lease_expires_at = now() + interval '5 minutes'
  WHERE id = shared_leased AND organization_id = org_b;

  SELECT jsonb_agg(to_jsonb(j) ORDER BY j.id, j.organization_id) INTO collisions_before
  FROM public.label_jobs j WHERE j.id IN (shared_pending, shared_terminal, shared_leased);
  SELECT jsonb_agg(to_jsonb(j) ORDER BY j.id, j.organization_id) INTO row_before
  FROM public.label_jobs j WHERE j.organization_id = org_b OR j.id IN (exhausted, future_job, terminal, invalid_client);

  PERFORM set_config('request.jwt.claims', '{"role":"edge_label_renderer_role"}', true);
  SET LOCAL ROLE edge_label_renderer_role;
  SELECT array_agg(j.id) INTO ids FROM api.lease_label_jobs_by_ids(
    ARRAY[shared_pending, shared_terminal, exhausted, future_job, terminal, full_job, full_job], 10, 1
  ) j;
  RESET ROLE;
  RETURN NEXT is(ids, ARRAY[full_job], 'Full RPC skips ambiguous and ineligible IDs before limiting');
  RETURN NEXT ok(EXISTS (
    SELECT 1 FROM public.label_jobs WHERE id = full_job AND organization_id = org_a
    AND status = 'in_progress' AND attempts = 1 AND last_attempt_at = now()
    AND lease_expires_at = now() + interval '1 minute'
  ), 'A repeated healthy ID gets one lease and the minimum duration');

  SET LOCAL ROLE edge_label_renderer_role;
  SELECT array_agg(j.job_id) INTO ids FROM api.lease_label_jobs_by_ids_compact(
    ARRAY[shared_pending, shared_terminal, exhausted, future_job, terminal, compact_job], NULL, 10
  ) j;
  RESET ROLE;
  RETURN NEXT is(ids, ARRAY[compact_job], 'Compact RPC never returns a colliding ID, even with one eligible sibling');
  RETURN NEXT ok(EXISTS (
    SELECT 1 FROM public.label_jobs WHERE id = compact_job AND organization_id = org_a
    AND status = 'in_progress' AND attempts = 1 AND lease_expires_at = now() + interval '5 minutes'
  ), 'Compact RPC retains the default duration');

  RETURN NEXT is((SELECT count(*) FROM public.lease_and_compose_label_payloads_compact(
    ARRAY[shared_terminal, compose_job], 120, 2
  )), 0::bigint, 'A collision prevents the all-or-none lease and compose');
  RETURN NEXT is((SELECT attempts FROM public.label_jobs WHERE id = compose_job), 0,
    'The healthy member of a rejected all-or-none batch remains available');
  SET LOCAL ROLE edge_label_renderer_role;
  SELECT composed INTO STRICT payload FROM api.lease_and_compose_label_payloads_compact(
    ARRAY[compose_job], 120, 1, org_a
  );
  RESET ROLE;
  RETURN NEXT ok(payload #>> '{job,id}' = compose_job::text AND payload #>> '{job,organization_id}' = org_a::text
    AND payload #>> '{payload,target,id}' = route_a::text, 'Healthy route composition returns the selected tenant and target');

  SET LOCAL ROLE edge_label_renderer_role;
  SELECT * INTO STRICT leased FROM api.lease_label_jobs_by_ids(
    ARRAY[foreign_job, shared_pending, scoped_job], 90, 3, org_a
  );
  RESET ROLE;
  RETURN NEXT ok(leased.id = scoped_job AND leased.organization_id = org_a AND leased.attempts = 1,
    'Scoped lease rejects a foreign ID and a collision before returning a full row');
  RETURN NEXT is((SELECT j.job_id FROM api.lease_label_jobs_by_ids_compact(
    ARRAY[foreign_job, scoped_compact, shared_terminal], 90, 3, org_a
  ) j), scoped_compact, 'Scoped compact returns only the requested tenant’s safe job');
  RETURN NEXT is((SELECT count(*) FROM api.get_label_jobs_status(ARRAY[shared_pending, shared_terminal])),
    0::bigint, 'Legacy status recovery cannot re-admit a collision');
  RETURN NEXT is((SELECT j.job_id FROM api.get_label_jobs_status(
    ARRAY[foreign_job, shared_pending, shared_terminal, full_job], org_a
  ) j), full_job, 'Scoped recovery excludes foreign and ambiguous jobs');

  RETURN NEXT is((public.lease_label_job(NULL, 120, shared_pending)).id, NULL::uuid,
    'A bare ID never picks between two pending tenants');
  RETURN NEXT is((api.lease_label_job(NULL, 120, shared_terminal)).id, NULL::uuid,
    'A terminal sibling still makes an explicit unscoped ID ambiguous');
  RETURN NEXT is((api.lease_label_job(org_a, 120, foreign_job)).id, NULL::uuid,
    'A mismatched tenant sees the same empty result as a missing job');
  RETURN NEXT is((api.lease_label_job(org_a, 120, terminal)).id, NULL::uuid,
    'An explicit request cannot reclaim a failed job');
  RETURN NEXT is((api.lease_label_job(org_a, 120, invalid_client)).id, NULL::uuid,
    'An explicit client must belong to the job organization');
  RETURN NEXT is((public.lease_label_job(NULL, 120, explicit_job)).id, explicit_job,
    'Legacy unscoped targeting still accepts a unique pending ID');

  RETURN NEXT is((api.lease_label_job(org_a, 120, shared_pending, true)).id, NULL::uuid,
    'Renderer requiring ID-only composition cannot claim a scoped collision');
  RETURN NEXT is((api.lease_label_job(org_a, 120, NULL, true)).id, worker_job,
    'Renderer fallback skips earlier collisions to lease the next healthy job');
  SET LOCAL ROLE edge_label_renderer_role;
  SELECT * INTO STRICT leased FROM api.lease_label_job(org_a, 120, shared_pending);
  RESET ROLE;
  RETURN NEXT is(leased.id, NULL::uuid, 'Legacy scoped API refuses an ID shared by two pending jobs');
  RETURN NEXT is((public.lease_label_job(org_a, 120, shared_terminal)).id, NULL::uuid,
    'Legacy scoped lease rejects a collision with a terminal sibling');
  RETURN NEXT is((api.lease_label_job(org_a, 120, shared_leased)).id, NULL::uuid,
    'Legacy scoped API rejects a collision with an actively leased sibling');
  RETURN NEXT is((api.lease_label_job(org_a, 120, NULL)).id, legacy_job,
    'Legacy fallback skips every collision to reach a healthy route job');
  RETURN NEXT is((public.lease_label_job(org_a, 120, NULL)).id, NULL::uuid,
    'Legacy fallback returns nothing when only collisions and ineligible jobs remain');
  RETURN NEXT is((public.lease_label_job(org_a, 120, NULL, true)).id, NULL::uuid,
    'Renderer fallback skips colliding jobs even when only one sibling is eligible');
  RETURN NEXT is((public.lease_label_job(NULL, 120, shared_pending, false)).id, NULL::uuid,
    'Unscoped calls cannot disable ambiguity rejection');

  RETURN NEXT is((SELECT jsonb_agg(to_jsonb(j) ORDER BY j.id, j.organization_id)
    FROM public.label_jobs j WHERE j.id IN (shared_pending, shared_terminal, shared_leased)),
    collisions_before, 'All legacy calls leave both sides of every collision unchanged');

  SET LOCAL ROLE edge_label_renderer_role;
  SELECT * INTO STRICT leased FROM api.lease_label_job(org_a, 120, shared_pending, false);
  RESET ROLE;
  RETURN NEXT ok(leased.organization_id = org_a AND leased.id = shared_pending
    AND leased.status = 'in_progress' AND leased.attempts = 1 AND leased.client_id IS NULL,
    'Explicit four-argument opt-in leases only its own pending route job');
  SELECT * INTO STRICT leased FROM public.lease_label_job(org_a, 120, NULL, false);
  RETURN NEXT ok(leased.organization_id = org_a AND leased.id = shared_terminal
    AND leased.status = 'in_progress' AND leased.attempts = 1 AND leased.client_id IS NULL,
    'Four-argument fallback opt-in updates only the chosen tenant’s next eligible target-neutral job');
  RETURN NEXT is((SELECT jsonb_agg(to_jsonb(j) ORDER BY j.id, j.organization_id)
    FROM public.label_jobs j WHERE j.organization_id = org_b OR j.id IN (exhausted, future_job, terminal, invalid_client)),
    row_before, 'Foreign, terminal, invalid-client, exhausted and future rows are unchanged');
END;
$test$;

SELECT * FROM pg_temp.exercise_label_leases();

SELECT ok(count(*) = 20 AND bool_and(
  has_function_privilege('service_role', p.oid, 'EXECUTE')
  AND has_function_privilege('edge_label_renderer_role', p.oid, 'EXECUTE')
  AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
  AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
), 'Every public and API overload is restricted to renderer and service roles')
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname IN ('public', 'api')
  AND p.proname IN ('lease_label_job', 'lease_label_jobs_by_ids', 'lease_label_jobs_by_ids_compact',
    'lease_and_compose_label_payloads_compact', 'get_label_jobs_status');

SELECT ok(bool_and(NOT has_function_privilege(caller,
  'public.claim_targeted_label_jobs_v1(uuid[],integer,integer,uuid,boolean)', 'EXECUTE')),
  'No application or renderer role can call the internal update directly')
FROM unnest(ARRAY['anon', 'authenticated', 'label_renderer_role', 'edge_label_renderer_role', 'service_role']) caller;

SET LOCAL ROLE authenticated;
SELECT throws_ok(
  $$SELECT * FROM api.lease_label_jobs_by_ids(ARRAY[gen_random_uuid()], 120, 1, gen_random_uuid())$$,
  '42501', 'permission denied for function lease_label_jobs_by_ids',
  'Supplying a tenant ID does not authorize an application user to lease jobs'
);
RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
