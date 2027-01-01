BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(49);

-- Insert a sibling between the single-job lookup and the final job write.
-- This also exercises the batch recheck just before workflow progression.
CREATE FUNCTION pg_temp.insert_renderer_sibling()
RETURNS trigger LANGUAGE plpgsql AS $trigger$
DECLARE
  sibling uuid := (NEW.renderer_metadata->>'sibling_org')::uuid;
BEGIN
  PERFORM set_config('app.workflow_run_id', sibling::text, true);
  PERFORM set_config('app.workflow_run_step_id', sibling::text, true);
  PERFORM set_config('platform.workflow_run_step_id', sibling::text, true);
  INSERT INTO public.label_jobs (
    id, organization_id, template_id, template_version, template_snapshot, label_type,
    target_type, target_id, idempotency_key, requested_source, status, workflow_run_step_id
  ) VALUES (NEW.source_label_job_id, sibling, sibling, 1, '{}', NEW.label_type,
    'route_run', gen_random_uuid(), NEW.source_label_job_id::text, 'late_sibling', 'failed', sibling);
  RETURN NEW;
END;
$trigger$;
CREATE TRIGGER renderer_late_sibling
BEFORE INSERT ON public.label_artifacts
FOR EACH ROW WHEN (NEW.renderer_metadata ? 'sibling_org')
EXECUTE FUNCTION pg_temp.insert_renderer_sibling();

CREATE FUNCTION pg_temp.print_state(shipments uuid[]) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_array(
    (SELECT jsonb_agg(j ORDER BY j.id) FROM public.label_jobs j WHERE j.shipment_id = ANY(shipments)),
    (SELECT jsonb_agg(l ORDER BY l.id) FROM public.labels l WHERE l.shipment_id = ANY(shipments)),
    (SELECT jsonb_agg(v ORDER BY v.id) FROM public.label_versions v WHERE v.shipment_id = ANY(shipments)))
$$;

CREATE FUNCTION pg_temp.exercise_label_identity()
RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  org_a uuid := gen_random_uuid();
  org_b uuid := gen_random_uuid();
  route_a uuid := gen_random_uuid();
  branch_a uuid := gen_random_uuid();
  collision uuid := gen_random_uuid();
  healthy uuid := gen_random_uuid();
  retry_job uuid := gen_random_uuid();
  late_job uuid := gen_random_uuid();
  wrong_run uuid := gen_random_uuid();
  template uuid := gen_random_uuid();
  template_step uuid := gen_random_uuid();
  tenant uuid;
  leased public.label_jobs%ROWTYPE;
  payload jsonb;
  batch jsonb;
  result_ids uuid[];
  jobs_before jsonb;
  steps_before jsonb;
  artifact_before jsonb;
  signature text;
  completions text[] := ARRAY['complete_label_job', 'complete_label_job_shipment_v1', 'complete_label_job_shipment_base_v1'];
  client_a uuid := gen_random_uuid();
  client_b uuid := gen_random_uuid();
  client_c uuid := gen_random_uuid();
  actor uuid := gen_random_uuid();
  foreign_shipment uuid := gen_random_uuid();
  shared_shipment uuid := gen_random_uuid();
  own_shipment uuid := gen_random_uuid();
  other_shipment uuid := gen_random_uuid();
  other_job uuid := gen_random_uuid();
  foreign_job uuid := gen_random_uuid();
  shared_job uuid := gen_random_uuid();
  own_job uuid := gen_random_uuid();
  bad_box_job uuid := gen_random_uuid();
  own_box uuid;
  denied text;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (org_a, 'Renderer A', 'renderer-' || org_a), (org_b, 'Renderer B', 'renderer-' || org_b);
  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  )
  SELECT org, org, 'renderer_fixture', 1, 'tenant', org, '{}', '[]'
  FROM unnest(ARRAY[org_a, org_b]) AS org;
  INSERT INTO public.branches(id, organization_id, code, name, timezone, is_active)
  VALUES (branch_a, org_a, 'renderer', 'Renderer branch', 'UTC', true);
  INSERT INTO public.route_runs(id, organization_id, branch_id, status, planned_date)
  VALUES (route_a, org_a, branch_a, 'planned', CURRENT_DATE);

  INSERT INTO public.workflow_templates (id, name, description, version, status, scope_type)
  VALUES (template, 'renderer_' || template, 'Renderer fixture', 1, 'active', 'global');
  INSERT INTO public.workflow_template_steps (
    id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, handler_version, enabled
  ) VALUES (template_step, template, 1, 'workflow_control', 'always', 'workflow_control', 'v1', true);
  PERFORM set_config('platform.workflow_engine', '1', true);
  FOREACH tenant IN ARRAY ARRAY[org_a, org_b] LOOP
    PERFORM set_config('app.workflow_run_id', tenant::text, true);
    PERFORM set_config('app.workflow_run_step_id', tenant::text, true);
    PERFORM set_config('platform.workflow_run_step_id', tenant::text, true);
    INSERT INTO public.workflow_runs (
      id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context
    ) VALUES (tenant, template, 1, 'test', 'pending', jsonb_build_object('organization_id', tenant));
    INSERT INTO public.workflow_run_steps (
      id, workflow_run_id, workflow_template_step_id, sequence_order, step_status,
      operation_name, handler_key, handler_version, max_retries, enqueued_at
    ) VALUES (tenant, tenant, template_step, 1, 'pending', 'workflow_control', 'workflow_control', 'v1', 1, now());

    INSERT INTO public.label_jobs (
      id, organization_id, template_id, template_version, template_snapshot, label_type,
      target_type, target_id, idempotency_key, requested_source, status, workflow_run_step_id
    )
    SELECT job, tenant, tenant, 1, '{}', public.default_label_type_for_target_type('route_run'),
      'route_run', CASE WHEN tenant = org_a THEN route_a ELSE gen_random_uuid() END,
      job::text, 'renderer_fixture', CASE WHEN tenant = org_a THEN 'pending' ELSE 'succeeded' END, tenant
    FROM unnest(ARRAY[collision, healthy, retry_job]) job
    WHERE tenant = org_a OR job = collision;

    IF tenant = org_a THEN
      -- Save the actual fingerprints and compose successfully before B exists.
      SELECT * INTO STRICT leased FROM public.lease_label_job(org_a, 300, collision);
      RETURN NEXT ok(leased.id = collision AND leased.organization_id = org_a
        AND leased.status = 'in_progress', 'A unique job leases successfully');
      PERFORM public.lease_label_job(org_a, 300, healthy);
      PERFORM public.lease_label_job(org_a, 300, retry_job);
      SELECT jsonb_agg(jsonb_build_object(
        'job_id', j.id, 'status', 'succeeded', 'file_url', 'synthetic/renderer.pdf',
        'renderer_metadata', jsonb_build_object('barcode', j.id),
        'expected_lease', jsonb_build_object('attempts', j.attempts,
          'last_attempt_at', j.last_attempt_at, 'lease_expires_at', j.lease_expires_at)
      ) ORDER BY j.id = collision) INTO batch
      FROM public.label_jobs j WHERE j.id IN (healthy, collision) AND j.organization_id = org_a;

      PERFORM set_config('request.jwt.claims', '{"role":"edge_label_renderer_role"}', true);
      SET LOCAL ROLE edge_label_renderer_role;
      payload := api.compose_label_payload(collision);
      SELECT array_agg(job_id) INTO result_ids FROM api.compose_label_payloads(
        ARRAY[retry_job, gen_random_uuid(), healthy, retry_job]);
      RESET ROLE;
      PERFORM set_config('request.jwt.claims', '{}', true);
      RETURN NEXT ok(payload #>> '{job,organization_id}' = org_a::text
        AND payload #>> '{payload,target,id}' = route_a::text, 'Renderer gets only the leased route payload');
      RETURN NEXT is(result_ids, ARRAY[retry_job, healthy], 'Batch preserves order, missing IDs and deduplication');
    END IF;
  END LOOP;

  SELECT jsonb_agg(to_jsonb(j) ORDER BY j.organization_id, j.id) INTO jobs_before
  FROM public.label_jobs j WHERE j.organization_id IN (org_a, org_b);
  SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) INTO steps_before
  FROM public.workflow_run_steps s WHERE s.id IN (org_a, org_b);

  RETURN NEXT throws_ok(format('SELECT public.compose_label_payload(%L)', collision),
    '21000', NULL, 'Single composition rejects a terminal sibling inserted after leasing');
  RETURN NEXT throws_ok(format('SELECT * FROM api.compose_label_payloads(%L)', ARRAY[healthy, collision]),
    '21000', NULL, 'Batch composition cannot return either tenant for an ambiguous ID');
  FOREACH signature IN ARRAY completions LOOP
    RETURN NEXT throws_ok(format('SELECT public.%I(%L, %L, NULL, NULL, NULL, %L)',
      signature, collision, 'failed', 'synthetic_retry'), '21000', NULL, signature || ' rejects an ambiguous retry');
  END LOOP;
  RETURN NEXT throws_ok(format('SELECT api.complete_label_job(%L::jsonb)', batch->1),
    '21000', NULL, 'Legacy JSON completion cannot publish a colliding render');
  RETURN NEXT throws_ok(format('SELECT public.complete_label_jobs(%L::jsonb)', batch),
    '21000', NULL, 'The legacy array fails as a unit');
  RETURN NEXT throws_ok(format('SELECT api.complete_label_jobs(%L::jsonb)',
    jsonb_build_object('leased_results_v1', batch)), '21000', NULL,
    'Even the original live lease cannot disambiguate a tenant');
  RETURN NEXT is((SELECT jsonb_agg(to_jsonb(j) ORDER BY j.organization_id, j.id)
    FROM public.label_jobs j WHERE j.organization_id IN (org_a, org_b)), jobs_before,
    'Both tenants and every healthy batch member remain untouched');
  RETURN NEXT is((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id)
    FROM public.workflow_run_steps s WHERE s.id IN (org_a, org_b)), steps_before,
    'Neither workflow progresses');
  RETURN NEXT is((SELECT count(*) FROM public.label_artifacts WHERE source_label_job_id IN (healthy, collision)),
    0::bigint, 'No partial artifacts survive');

  INSERT INTO public.label_jobs (
    id, organization_id, template_id, template_version, template_snapshot, label_type,
    target_type, target_id, idempotency_key, requested_source, status, workflow_run_step_id
  ) VALUES (wrong_run, org_a, org_a, 1, '{}', public.default_label_type_for_target_type('route_run'),
    'route_run', route_a, wrong_run::text, 'renderer_fixture', 'in_progress', org_b);
  RETURN NEXT throws_ok(format('SELECT public.complete_label_jobs(%L::jsonb)',
    jsonb_build_array(jsonb_build_object('job_id', wrong_run, 'status', 'failed'))),
    '42501', 'Label workflow organization mismatch', 'A unique job cannot advance another tenant''s step');

  PERFORM set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  RETURN NEXT throws_ok(format('SELECT public.complete_label_job(%L, %L, NULL, NULL)', healthy, 'failed'),
    '42501', format('Access denied for label job %s', healthy), 'An unscoped request cannot inherit the definer tenant');
  PERFORM set_config('request.jwt.claims', '{"role":"edge_label_renderer_role"}', true);
  SET LOCAL ROLE edge_label_renderer_role;
  PERFORM api.complete_label_jobs(jsonb_build_object('leased_results_v1', batch - 1));
  PERFORM api.complete_label_jobs(jsonb_build_array(jsonb_build_object(
    'job_id', retry_job, 'status', 'failed', 'error_reason', 'retry_fixture')));
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '{}', true);
  RETURN NEXT ok(EXISTS (SELECT FROM public.label_jobs WHERE id = healthy AND organization_id = org_a
    AND status = 'succeeded' AND output_file_url = 'synthetic/renderer.pdf'),
    'A guarded unique result still succeeds next to the collision');
  RETURN NEXT ok(EXISTS (SELECT FROM public.label_jobs WHERE id = retry_job AND organization_id = org_a
    AND status = 'pending' AND error_reason = 'retry_fixture'), 'Legacy failure still reschedules a unique job');
  RETURN NEXT throws_ok(format('SELECT public.complete_label_jobs(%L::jsonb)',
    jsonb_build_object('leased_results_v1', batch - 1)), 'P0001', 'Label job lease is no longer current',
    'Replay still fails the lease check');

  PERFORM set_config('app.workflow_run_id', org_a::text, true);
  PERFORM set_config('app.workflow_run_step_id', org_a::text, true);
  PERFORM set_config('platform.workflow_run_step_id', org_a::text, true);
  -- The FK uses (shipment_id, client_id) and is skipped for a NULL client.
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  SELECT c, CASE WHEN c = client_c THEN org_b ELSE org_a END, 'Renderer client', 'renderer-' || c, 'active'
  FROM unnest(ARRAY[client_a, client_b, client_c]) c;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  VALUES (actor, org_a, actor || '@example.invalid', 'Renderer client admin', 'client_admin', 'active', 'client', client_b);
  INSERT INTO public.shipments (id, organization_id, client_id, service_type, tracking_number, status, box_count)
  VALUES (foreign_shipment, org_b, client_c, 'delivery', 'FOREIGN-' || left(client_c::text, 8), 'pending', 1),
         (shared_shipment, org_a, client_a, 'delivery', 'FIRST-' || left(client_a::text, 8), 'pending', 1),
         (shared_shipment, org_a, client_b, 'delivery', 'SECOND-' || left(client_b::text, 8), 'pending', 1),
         (other_shipment, org_a, client_b, 'delivery', 'OTHER-' || left(client_b::text, 8), 'pending', 1),
         (own_shipment, org_a, client_a, 'delivery', 'OWN-' || left(client_a::text, 8), 'pending', 1);
  INSERT INTO public.label_jobs (id, organization_id, client_id, shipment_id, label_type, template_id,
    template_version, template_snapshot, status, attempts, idempotency_key, requested_source, workflow_run_step_id)
  SELECT job, org_a, customer, shipment, 'shipping', org_a, 1, '{}', 'in_progress', 1, job::text, 'renderer_fixture', org_a
  FROM (VALUES (foreign_job, NULL::uuid, foreign_shipment), (shared_job, client_a, shared_shipment),
               (own_job, client_a, own_shipment), (other_job, client_b, other_shipment)) f(job, customer, shipment);

  RETURN NEXT throws_ok(format('SELECT public.compose_label_payload(%L)', foreign_job),
    '42501', 'Label shipment identity mismatch', 'A null client cannot materialize another tenant''s boxes');
  RETURN NEXT throws_ok(format('SELECT * FROM public.compose_label_payloads(%L)', ARRAY[shared_job]),
    '21000', NULL, 'Composition rejects the same shipment UUID owned by two clients of one tenant');
  RETURN NEXT throws_ok(format('SELECT * FROM public.ensure_shipment_boxes(%L)', shared_shipment),
    '21000', NULL, 'Box readiness independently rejects an ambiguous shipment');
  FOREACH signature IN ARRAY completions LOOP
    RETURN NEXT throws_ok(format('SELECT public.%I(%L, %L, %L, 12)', signature, foreign_job, 'succeeded', 'synthetic/foreign.pdf'),
      '42501', 'Label shipment identity mismatch', signature || ' refuses the foreign shipment before readiness');
    RETURN NEXT throws_ok(format('SELECT public.%I(%L, %L, %L, 12)', signature, shared_job, 'succeeded', 'synthetic/shared.pdf'),
      '21000', NULL, signature || ' rejects an ambiguous shipment before completion');
  END LOOP;
  RETURN NEXT throws_ok(format('SELECT public.complete_label_jobs(%L::jsonb)', jsonb_build_array(
    jsonb_build_object('job_id', own_job, 'status', 'failed'),
    jsonb_build_object('job_id', shared_job, 'status', 'failed'))), '21000', NULL,
    'An ambiguous shipment rolls back a mixed batch even for retries');

  SELECT to_jsonb(j) INTO STRICT jobs_before FROM public.label_jobs j WHERE id = own_job;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', actor)::text, true);
  PERFORM set_config('request.jwt.claim.sub', actor::text, true);
  SET LOCAL ROLE authenticated;
  IF public.current_user_org_id() IS DISTINCT FROM org_a OR public.current_user_client_id() IS DISTINCT FROM client_b THEN
    RAISE EXCEPTION 'Expected an authenticated sibling client in the same tenant';
  END IF;
  BEGIN
    PERFORM public.complete_label_job(own_job, 'failed', NULL, NULL, NULL, 'forbidden_retry');
  EXCEPTION WHEN insufficient_privilege THEN
    denied := SQLERRM;
  END;
  RESET ROLE;
  RETURN NEXT is(denied, format('Access denied for label job %s', own_job),
    'A sibling client with the same organization cannot complete a job');
  RETURN NEXT throws_ok(format('SELECT public.compose_label_payload(%L)', own_job),
    '42501', 'Label job outside caller scope', 'The sibling cannot compose the payload either');
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{}', true);
  RETURN NEXT is((SELECT to_jsonb(j) FROM public.label_jobs j WHERE id = own_job), jobs_before,
    'An unauthorized completion leaves the entire job untouched');
  RETURN NEXT ok(NOT EXISTS (SELECT FROM public.shipment_boxes WHERE shipment_id IN (foreign_shipment, shared_shipment, own_shipment))
    AND NOT EXISTS (SELECT FROM public.labels WHERE shipment_id IN (foreign_shipment, shared_shipment, own_shipment))
    AND NOT EXISTS (SELECT FROM public.label_jobs WHERE id IN (foreign_job, shared_job) AND status <> 'in_progress'),
    'Rejected calls create no boxes or labels and persist no job change');

  SET LOCAL ROLE edge_label_renderer_role;
  payload := public.compose_label_payload(own_job);
  PERFORM public.complete_label_job(own_job, 'succeeded', 'synthetic/own.pdf', 12);
  RESET ROLE;
  own_box := (payload #>> '{payload,shipment_box_id}')::uuid;
  RETURN NEXT ok(payload #>> '{payload,client_id}' = client_a::text AND EXISTS (
    SELECT FROM public.shipment_boxes b JOIN public.labels l ON l.shipment_id = b.shipment_id AND l.barcode = b.barcode
    WHERE b.id = own_box AND b.client_id = client_a AND b.organization_id = org_a AND l.client_id = client_a
      AND l.organization_id = org_a AND l.file_url = 'synthetic/own.pdf'),
    'Authorized direct completion preserves the unique client, shipment and canonical box');

  INSERT INTO public.label_jobs (id, organization_id, client_id, shipment_id, shipment_box_id, target_box_id,
    label_type, template_id, template_version, template_snapshot, status, idempotency_key, requested_source, workflow_run_step_id)
  VALUES (bad_box_job, org_a, client_a, own_shipment, own_box, gen_random_uuid(),
    'shipping', org_a, 1, '{}', 'in_progress', bad_box_job::text, 'renderer_fixture', org_a);
  RETURN NEXT throws_ok(format('SELECT public.compose_label_payload(%L)', bad_box_job),
    '42501', 'Label shipment box mismatch', 'A conflicting target box never selects a fallback payload');
  RETURN NEXT throws_ok(format('SELECT public.complete_label_job(%L, %L, %L, 12)', bad_box_job, 'succeeded', 'synthetic/wrong.pdf'),
    '42501', 'Label shipment box mismatch', 'Completion cannot repair a conflicting box by guessing');

  -- Neither source version belongs to the corrected box job.
  UPDATE public.label_jobs SET target_box_id = own_box,
    label_id = (SELECT id FROM public.labels WHERE shipment_id = own_shipment) WHERE id = bad_box_job;
  PERFORM public.complete_label_job(other_job, 'succeeded', 'synthetic/other.pdf', 14, '{"owner":"other"}');
  UPDATE public.labels l SET active_version_id = v.id FROM public.label_versions v
    WHERE l.shipment_id = own_shipment AND v.label_job_id = other_job AND v.client_id = client_b;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing second client version'; END IF;
  FOREACH signature IN ARRAY ARRAY['pointer','fallback'] LOOP
    IF signature = 'fallback' THEN
      UPDATE public.label_jobs SET job_purpose = 'reprint' WHERE id = bad_box_job;
      UPDATE public.labels SET active_version_id = NULL WHERE shipment_id = own_shipment;
      UPDATE public.label_versions SET client_id = client_b WHERE label_job_id = own_job;
    END IF;
    jobs_before := pg_temp.print_state(ARRAY[own_shipment, other_shipment]);
    RETURN NEXT throws_ok(format('SELECT public.complete_label_job(%L, %L, %L, 12)', bad_box_job, 'succeeded', 'synthetic/reprint.pdf'),
      '42501', 'Shipment label owner mismatch', signature || ' rejects another client''s active version');
    RETURN NEXT is(pg_temp.print_state(ARRAY[own_shipment, other_shipment]), jobs_before,
      signature || ' preserves both jobs, labels, URLs, metadata and version lineage');
  END LOOP;
  UPDATE public.label_versions SET client_id = client_a WHERE label_job_id = own_job;
  PERFORM public.complete_label_job(bad_box_job, 'succeeded', 'synthetic/reprint.pdf', 12);
  RETURN NEXT ok(EXISTS (SELECT FROM public.label_versions old JOIN public.label_versions fresh
    ON fresh.supersedes_version_id = old.id AND old.superseded_by_version_id = fresh.id
    WHERE old.label_job_id = own_job AND old.version_status = 'superseded' AND fresh.label_job_id = bad_box_job
      AND fresh.version_status = 'active' AND fresh.file_url = 'synthetic/reprint.pdf'),
    'A valid fallback reprint supersedes the first print and retains its lineage');

  INSERT INTO public.label_jobs (
    id, organization_id, template_id, template_version, template_snapshot, label_type,
    target_type, target_id, idempotency_key, requested_source, status, workflow_run_step_id
  ) VALUES (late_job, org_a, org_a, 1, '{}', public.default_label_type_for_target_type('route_run'),
    'route_run', route_a, late_job::text, 'renderer_fixture', 'in_progress', org_a);
  payload := jsonb_build_object('job_id', late_job, 'status', 'succeeded', 'file_url', 'synthetic/late.pdf',
    'renderer_metadata', jsonb_build_object('barcode', late_job, 'sibling_org', org_b));
  RETURN NEXT throws_ok(format('SELECT public.complete_label_jobs(%L::jsonb)', jsonb_build_array(payload)),
    '40001', 'Label job changed during batch completion', 'A sibling arriving during the write aborts the batch');
  RETURN NEXT is((SELECT count(*) FROM public.label_jobs WHERE id = late_job AND status = 'in_progress'),
    1::bigint, 'The failed batch leaves the original job in progress');
  PERFORM api.complete_label_job(payload);
  RETURN NEXT ok(EXISTS (SELECT FROM public.label_jobs WHERE id = late_job AND organization_id = org_a
    AND status = 'succeeded' AND output_file_url = 'synthetic/late.pdf')
    AND EXISTS (SELECT FROM public.label_jobs WHERE id = late_job AND organization_id = org_b
      AND status = 'failed' AND label_id IS NULL AND output_file_url IS NULL),
    'Direct completion updates only the locked organization when a sibling arrives mid-write');

  -- The artifact source UUID remains unique after the original job ages out.
  SELECT to_jsonb(a) INTO STRICT artifact_before FROM public.label_artifacts a WHERE source_label_job_id = healthy;
  DELETE FROM public.label_jobs WHERE id = healthy AND organization_id = org_a;
  INSERT INTO public.label_jobs (
    id, organization_id, template_id, template_version, template_snapshot, label_type,
    target_type, target_id, idempotency_key, requested_source, status, workflow_run_step_id
  ) VALUES (healthy, org_b, org_b, 1, '{}', public.default_label_type_for_target_type('route_run'),
    'route_run', route_a, healthy::text, 'renderer_fixture', 'in_progress', org_b);
  RETURN NEXT throws_ok(format('SELECT public.compose_label_payload(%L)', healthy),
    '42501', 'Label target organization mismatch', 'A reused job ID cannot expose a foreign route');
  RETURN NEXT throws_ok(format('SELECT api.complete_label_job(%L::jsonb)', batch->0),
    '42501', 'Label artifact organization mismatch', 'Reusing a UUID cannot upsert a foreign artifact');
  RETURN NEXT is((SELECT to_jsonb(a) FROM public.label_artifacts a WHERE source_label_job_id = healthy),
    artifact_before, 'The retained artifact is unchanged');
END;
$test$;

SELECT * FROM pg_temp.exercise_label_identity();

SELECT ok(bool_and(has_function_privilege('edge_label_renderer_role', p.oid, 'EXECUTE')
    AND has_function_privilege('service_role', p.oid, 'EXECUTE')
    AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
    AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')) AND count(*) = 2,
  'Both batch RPCs retain the renderer and service grants only among application roles')
FROM pg_proc p WHERE p.oid IN ('public.compose_label_payloads(uuid[])'::regprocedure,
  'public.complete_label_jobs(jsonb)'::regprocedure);
SELECT ok(bool_and(NOT has_function_privilege(caller, fn, 'EXECUTE')),
  'The underlying implementations are private, including the preserved legacy bodies')
FROM unnest(ARRAY['anon','authenticated','service_role','edge_label_renderer_role','label_renderer_role']) caller
CROSS JOIN unnest(ARRAY['public.complete_label_job_shipment_base_v1(uuid,text,text,integer,jsonb,text)',
  'public.compose_label_payload_body_v1(uuid)', 'public.normalize_label_shipment_result_v1(uuid,text,text,integer,jsonb,text)',
  'public.apply_label_shipment_result_v1(uuid,text,text,integer,jsonb,text)']) fn;
SELECT * FROM finish();
ROLLBACK;
