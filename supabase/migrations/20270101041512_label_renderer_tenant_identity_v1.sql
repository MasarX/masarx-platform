-- A renderer can receive just a UUID. The queue key is (id, organization_id),
-- and a second organization can insert that UUID after a successful lease.
-- Keep the RPCs and ACLs in place. No queue, lease or persistent data changes.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('20270101041512_label_renderer_tenant_identity_v1'));

-- The old composer, box normalization and version/retry engines keep their
-- installed behavior, including renderer metrics. Only the owner can call
-- them, through the locked entry points below. No catalog SQL is executed.
ALTER FUNCTION public.compose_label_payload(uuid) RENAME TO compose_label_payload_body_v1;
ALTER FUNCTION public.complete_label_job_shipment_v1(uuid,text,text,integer,jsonb,text)
  RENAME TO normalize_label_shipment_result_v1;
ALTER FUNCTION public.complete_label_job_shipment_base_v1(uuid,text,text,integer,jsonb,text)
  RENAME TO apply_label_shipment_result_v1;
REVOKE ALL ON FUNCTION public.compose_label_payload_body_v1(uuid),
  public.normalize_label_shipment_result_v1(uuid,text,text,integer,jsonb,text),
  public.apply_label_shipment_result_v1(uuid,text,text,integer,jsonb,text)
  FROM PUBLIC, anon, authenticated, service_role, edge_label_renderer_role, label_renderer_role, ui_rpc_executor;

-- This ID-only helper must reject a second client in its own snapshot too.
CREATE OR REPLACE FUNCTION public.ensure_shipment_boxes(p_shipment_id uuid, p_box_count int DEFAULT NULL)
RETURNS TABLE (shipment_box_id uuid, box_number int, inserted boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_shipment record;
  v_token text;
BEGIN
  SELECT s.id, s.organization_id, s.client_id, s.tracking_number, s.box_count INTO v_shipment
  FROM public.shipments s WHERE s.id = p_shipment_id
    AND s.client_id = (SELECT x.client_id FROM public.shipments x WHERE x.id = p_shipment_id)
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Shipment % not found', p_shipment_id;
  END IF;
  IF EXISTS (SELECT FROM public.shipment_boxes b WHERE b.shipment_id = p_shipment_id
    AND (b.organization_id, b.client_id) IS DISTINCT FROM (v_shipment.organization_id, v_shipment.client_id)) THEN
    RAISE EXCEPTION 'Label shipment box mismatch' USING ERRCODE = '42501';
  END IF;
  v_token := public.normalize_shipment_box_barcode_token(v_shipment.tracking_number);
  IF v_token IS NULL THEN
    RAISE EXCEPTION 'Shipment tracking number must be a valid barcode token' USING ERRCODE = '23514';
  END IF;
  RETURN QUERY
  WITH desired AS (
    SELECT gs AS n FROM generate_series(1, greatest(1, COALESCE(NULLIF(p_box_count, 0), v_shipment.box_count))) gs
  ), added AS (
    INSERT INTO public.shipment_boxes AS b (shipment_id, organization_id, client_id, box_number, barcode, status, created_at)
    SELECT v_shipment.id, v_shipment.organization_id, v_shipment.client_id, d.n, format('%s:%s', v_token, d.n), 'pending', now()
    FROM desired d ON CONFLICT ON CONSTRAINT shipment_boxes_unique_number DO NOTHING
    RETURNING b.id, b.box_number
  )
  SELECT a.id, a.box_number, true FROM added a
  UNION ALL
  SELECT b.id, b.box_number, false FROM desired d JOIN public.shipment_boxes b
    ON b.shipment_id = v_shipment.id AND b.box_number = d.n
    AND b.organization_id = v_shipment.organization_id AND b.client_id = v_shipment.client_id
  ORDER BY 2;
END;
$function$;

-- A scalar subquery rejects multiple jobs (21000) before FOR UPDATE, even
-- when a terminal sibling is locked. The shipment FK allows a NULL client.
CREATE FUNCTION public.lock_renderer_label_job_v1(p_job_id uuid, p_write boolean)
RETURNS public.label_jobs LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  j public.label_jobs;
  v_box uuid;
  v_sender uuid;
  v_sender_scoped boolean := false;
  v_role text := COALESCE(NULLIF(current_setting('role', true), 'none'), session_user);
  v_claims jsonb := COALESCE(auth.jwt(), '{}'::jsonb);
  v_claim text := COALESCE(NULLIF(v_claims->>'role',''), NULLIF(current_setting('request.jwt.claim.role', true), ''));
  v_scoped boolean := NOT COALESCE(CASE
    WHEN v_role IN ('authenticated', 'anon') THEN false
    WHEN v_claim IS NOT NULL THEN v_claim = 'service_role'
      OR (v_claim = v_role AND v_role IN ('edge_label_renderer_role', 'label_renderer_role'))
    WHEN v_claims <> '{}'::jsonb OR NULLIF(current_setting('request.jwt.claim.sub', true), '') IS NOT NULL THEN false
    ELSE v_role IN ('service_role', 'edge_label_renderer_role', 'label_renderer_role')
      OR (session_user IN ('postgres','supabase_admin') AND v_role = session_user)
  END, false);
BEGIN
  IF p_write AND v_scoped THEN
    RAISE EXCEPTION 'Access denied for label job %', p_job_id USING ERRCODE = '42501';
  END IF;
  SELECT * INTO j FROM public.label_jobs q WHERE q.id = p_job_id
    AND q.organization_id = (SELECT x.organization_id FROM public.label_jobs x WHERE x.id = p_job_id)
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Label job % not found', p_job_id;
  END IF;
  IF v_scoped THEN
    IF v_claim IN ('edge_label_renderer_role', 'label_renderer_role') THEN
      RAISE EXCEPTION 'Renderer SQL role required' USING ERRCODE = '42501';
    END IF;
    IF public.current_user_org_id() IS DISTINCT FROM j.organization_id THEN
      RAISE EXCEPTION 'Access denied for label job %', p_job_id;
    END IF;
    v_sender_scoped := public.current_user_scope_type() = 'sender';
    IF (CASE public.current_user_scope_type()
      WHEN 'client' THEN j.client_id = public.current_user_client_id()
      WHEN 'sender' THEN j.client_id = public.current_user_client_id() AND j.shipment_id IS NOT NULL
      ELSE public.current_user_scope_type() IN ('tenant','platform') END) IS NOT TRUE THEN
      RAISE EXCEPTION 'Label job outside caller scope' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF j.client_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM public.clients c WHERE c.id = j.client_id AND c.organization_id = j.organization_id) THEN
    RAISE EXCEPTION 'Label client organization mismatch' USING ERRCODE = '42501';
  END IF;
  IF j.shipment_id IS NULL THEN
    RETURN j;
  END IF;
  SELECT s.sender_id INTO v_sender FROM public.shipments s
    WHERE s.id = j.shipment_id AND s.organization_id = j.organization_id AND s.client_id = j.client_id
      AND s.client_id = (SELECT x.client_id FROM public.shipments x WHERE x.id = j.shipment_id)
    FOR UPDATE;
  IF NOT FOUND OR j.target_id IS DISTINCT FROM j.shipment_id OR j.target_type IS DISTINCT FROM 'shipment'
     OR (v_sender_scoped
       AND (v_sender = public.current_user_sender_id()) IS NOT TRUE) THEN
    RAISE EXCEPTION 'Label shipment identity mismatch' USING ERRCODE = '42501';
  END IF;
  v_box := COALESCE(j.shipment_box_id, j.target_box_id);
  PERFORM b.id FROM public.shipment_boxes b WHERE b.shipment_id = j.shipment_id ORDER BY b.id FOR SHARE;
  IF (j.shipment_box_id IS NOT NULL AND j.target_box_id IS DISTINCT FROM j.shipment_box_id)
     OR (v_box IS NOT NULL AND NOT EXISTS (
       SELECT FROM public.shipment_boxes b WHERE b.id = v_box AND b.shipment_id = j.shipment_id))
     OR EXISTS (SELECT FROM public.shipment_boxes b WHERE b.shipment_id = j.shipment_id
       AND (b.organization_id, b.client_id) IS DISTINCT FROM (j.organization_id, j.client_id)) THEN
    RAISE EXCEPTION 'Label shipment box mismatch' USING ERRCODE = '42501';
  END IF;
  IF p_write AND (EXISTS (SELECT FROM public.labels l WHERE l.shipment_id = j.shipment_id
       AND (l.organization_id, l.client_id) IS DISTINCT FROM (j.organization_id, j.client_id))
     OR EXISTS (SELECT FROM public.label_versions v WHERE v.label_job_id = j.id
       AND (v.organization_id, v.client_id, v.shipment_id) IS DISTINCT FROM (j.organization_id, j.client_id, j.shipment_id))
     OR EXISTS (SELECT FROM public.label_jobs q WHERE q.shipment_id = j.shipment_id AND q.label_id IS NOT NULL
       AND (q.organization_id, q.client_id) IS DISTINCT FROM (j.organization_id, j.client_id))) THEN
    RAISE EXCEPTION 'Shipment label owner mismatch' USING ERRCODE = '42501';
  END IF;
  RETURN j;
END;
$function$;
REVOKE ALL ON FUNCTION public.lock_renderer_label_job_v1(uuid,boolean) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.compose_label_payload(p_job_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  j public.label_jobs := public.lock_renderer_label_job_v1(p_job_id, false);
  result jsonb;
  box uuid := COALESCE(j.shipment_box_id, j.target_box_id);
BEGIN
  result := public.compose_label_payload_body_v1(j.id);
  IF (result #>> '{job,organization_id}')::uuid IS DISTINCT FROM j.organization_id THEN
    RAISE EXCEPTION 'Label job changed during composition' USING ERRCODE = '40001';
  END IF;
  IF j.shipment_id IS NOT NULL THEN
    IF (result #>> '{payload,organization_id}')::uuid IS DISTINCT FROM j.organization_id
       OR (result #>> '{payload,client_id}')::uuid IS DISTINCT FROM j.client_id
       OR (result #>> '{payload,shipment_id}')::uuid IS DISTINCT FROM j.shipment_id
       OR NOT EXISTS (SELECT FROM public.shipment_boxes b WHERE b.shipment_id = j.shipment_id
         AND b.organization_id = j.organization_id AND b.client_id = j.client_id
         AND b.id = (result #>> '{payload,shipment_box_id}')::uuid AND (box IS NULL OR b.id = box)) THEN
      RAISE EXCEPTION 'Label payload identity mismatch' USING ERRCODE = '42501';
    END IF;
  ELSIF (result->'payload'->public.normalize_label_target_type(j.target_type)->>'organization_id')::uuid IS DISTINCT FROM j.organization_id THEN
    RAISE EXCEPTION 'Label target organization mismatch' USING ERRCODE = '42501';
  END IF;
  PERFORM public.lock_renderer_label_job_v1(j.id, false);
  RETURN result;
END;
$function$;
REVOKE ALL ON FUNCTION public.compose_label_payload(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.compose_label_payload(uuid)
  TO anon, authenticated, service_role, edge_label_renderer_role, label_renderer_role;

-- A newly committed sibling cannot disappear between a legacy write and the
-- final check: the write itself holds a row lock until commit. Refuse the
-- transaction if either the job or the shipment has become ambiguous.
CREATE FUNCTION public.complete_label_job_shipment_base_v1(
  p_job_id uuid, p_status text, p_file_url text, p_file_size_bytes integer,
  p_renderer_metadata jsonb DEFAULT NULL, p_error_reason text DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  j public.label_jobs := public.lock_renderer_label_job_v1(p_job_id, true);
BEGIN
  PERFORM public.apply_label_shipment_result_v1(
    j.id, p_status, p_file_url, p_file_size_bytes, p_renderer_metadata, p_error_reason);
  PERFORM public.lock_renderer_label_job_v1(j.id, true);
END;
$function$;
REVOKE ALL ON FUNCTION public.complete_label_job_shipment_base_v1(uuid,text,text,integer,jsonb,text)
  FROM PUBLIC, anon, authenticated, service_role, edge_label_renderer_role, label_renderer_role;

CREATE FUNCTION public.complete_label_job_shipment_v1(
  p_job_id uuid, p_status text, p_file_url text, p_file_size_bytes integer,
  p_renderer_metadata jsonb DEFAULT NULL, p_error_reason text DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  j public.label_jobs := public.lock_renderer_label_job_v1(p_job_id, true);
BEGIN
  PERFORM public.normalize_label_shipment_result_v1(
    j.id, p_status, p_file_url, p_file_size_bytes, p_renderer_metadata, p_error_reason);
  PERFORM public.lock_renderer_label_job_v1(j.id, true);
END;
$function$;
REVOKE ALL ON FUNCTION public.complete_label_job_shipment_v1(uuid,text,text,integer,jsonb,text)
  FROM PUBLIC, anon, authenticated, service_role, edge_label_renderer_role, label_renderer_role;

GRANT EXECUTE ON FUNCTION public.complete_label_job_shipment_v1(uuid,text,text,integer,jsonb,text)
  TO edge_label_renderer_role, service_role;

-- Shipment normalization already handles box readiness, canonical barcodes,
-- reprints and retries. Keep just one path to those operations.
CREATE OR REPLACE FUNCTION public.complete_label_job(
  p_job_id uuid, p_status text, p_file_url text, p_file_size_bytes integer,
  p_renderer_metadata jsonb DEFAULT NULL, p_error_reason text DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  j public.label_jobs := public.lock_renderer_label_job_v1(p_job_id, true);
  renderer jsonb := COALESCE(p_renderer_metadata, '{}');
  artifact_id uuid := COALESCE(j.label_id, gen_random_uuid());
  barcode_value text;
  reason text := NULLIF(btrim(j.reprint_reason), '');
  resolution uuid;
  correlation uuid;
BEGIN
  IF lower(p_status) = 'succeeded' AND j.status = 'succeeded' AND j.completed_at IS NOT NULL THEN
    RETURN;
  END IF;
  IF j.shipment_id IS NOT NULL OR lower(p_status) IS DISTINCT FROM 'succeeded' THEN
    PERFORM public.complete_label_job_shipment_v1(
      j.id, p_status, p_file_url, p_file_size_bytes, p_renderer_metadata, p_error_reason);
    RETURN;
  END IF;

  barcode_value := COALESCE(NULLIF(renderer->>'barcode',''), j.template_snapshot #>> '{label_config,fallback_barcode}');
  IF barcode_value IS NULL THEN
    RAISE EXCEPTION 'Unable to resolve barcode for label job %', j.id;
  END IF;
  IF pg_input_is_valid(renderer #>> '{settings_resolution,label_render_policy}', 'uuid') THEN
    resolution := (renderer #>> '{settings_resolution,label_render_policy}')::uuid;
  END IF;
  IF pg_input_is_valid(renderer->>'correlation_id', 'uuid') THEN
    correlation := (renderer->>'correlation_id')::uuid;
  END IF;

  INSERT INTO public.label_artifacts AS a (
    id, organization_id, client_id, target_type, target_id, target_box_id, label_type, barcode,
    barcode_format, layout_template_id, file_url, file_size_bytes, generated_by, generated_at,
    print_count, last_printed_at, source_label_job_id, metadata, renderer_metadata
  ) VALUES (
    artifact_id, j.organization_id, j.client_id, j.target_type, j.target_id, j.target_box_id, j.label_type, barcode_value,
    COALESCE(j.template_snapshot #>> '{label_config,barcode_format}',
      j.template_snapshot #>> '{renderer_config,barcode,type}', 'CODE128'),
    j.template_id, p_file_url, COALESCE(p_file_size_bytes, 0), j.requested_by, now(), 1, now(), j.id,
    jsonb_strip_nulls(jsonb_build_object('label_job_id', j.id, 'template', j.template_snapshot,
      'target', jsonb_build_object('target_type', j.target_type, 'target_id', j.target_id, 'target_box_id', j.target_box_id),
      'target_metadata', COALESCE(j.target_metadata, '{}'), 'requested_source', j.requested_source, 'reprint_reason', reason)),
    renderer
  ) ON CONFLICT (source_label_job_id) DO UPDATE
    SET file_url = EXCLUDED.file_url, file_size_bytes = EXCLUDED.file_size_bytes, generated_by = EXCLUDED.generated_by,
        generated_at = EXCLUDED.generated_at, last_printed_at = EXCLUDED.last_printed_at, print_count = a.print_count + 1,
        metadata = EXCLUDED.metadata, renderer_metadata = EXCLUDED.renderer_metadata
    WHERE (a.organization_id, a.client_id, a.target_type, a.target_id, a.target_box_id)
      IS NOT DISTINCT FROM (j.organization_id, j.client_id, j.target_type, j.target_id, j.target_box_id)
    RETURNING a.id INTO artifact_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Label artifact organization mismatch' USING ERRCODE = '42501';
  END IF;
  UPDATE public.label_jobs SET status = 'succeeded', completed_at = now(), lease_expires_at = NULL,
    output_file_url = p_file_url, output_file_size_bytes = COALESCE(p_file_size_bytes, 0),
    renderer_metadata = renderer, error_reason = NULL, label_id = artifact_id
  WHERE id = j.id AND organization_id = j.organization_id;
  PERFORM public.log_decision(
    p_organization_id := j.organization_id, p_decision_category := 'label_job', p_resource_type := 'label_job',
    p_resource_id := j.id, p_decision_point := 'complete_label_job', p_decision_outcome := 'render_succeeded',
    p_performed_by_system := 'label_renderer', p_correlation_id := correlation,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'label_id', artifact_id, 'file_url', p_file_url, 'file_size_bytes', COALESCE(p_file_size_bytes, 0),
      'attempts', j.attempts + 1, 'template_id', j.template_id, 'template_version', j.template_version,
      'target_type', j.target_type, 'target_id', j.target_id, 'target_box_id', j.target_box_id)),
    p_decision_reason := COALESCE(reason, 'rendered'), p_settings_resolution_id := resolution);
END;
$function$;

-- Preserve the public order, deduplication and omission of missing IDs. Compare
-- the outer identity with what the volatile composer saw in its own snapshot.
CREATE OR REPLACE FUNCTION public.compose_label_payloads(p_job_ids uuid[])
RETURNS TABLE (job_id uuid, composed jsonb, compose_ms numeric)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_job record;
BEGIN
  -- Lock in UUID order even when two clients request opposite output orders.
  PERFORM q.id FROM public.label_jobs q WHERE q.id = ANY(p_job_ids)
    AND q.organization_id = (SELECT x.organization_id FROM public.label_jobs x WHERE x.id = q.id)
    ORDER BY q.id FOR UPDATE;
  FOR v_job IN
    SELECT j.id, j.organization_id, count(*) OVER (PARTITION BY j.id) AS matches
    FROM public.label_jobs j
    WHERE j.id = ANY(p_job_ids)
    ORDER BY array_position(p_job_ids, j.id)
  LOOP
    IF v_job.matches <> 1 THEN
      RAISE EXCEPTION 'Ambiguous label job' USING ERRCODE = '21000';
    END IF;
    job_id := v_job.id;
    composed := public.compose_label_payload(job_id);
    IF (composed #>> '{job,organization_id}')::uuid IS DISTINCT FROM v_job.organization_id THEN
      RAISE EXCEPTION 'Label job changed during composition' USING ERRCODE = '40001';
    END IF;
    compose_ms := 0;
    RETURN NEXT;
  END LOOP;
END;
$function$;

-- Compare again in a fresh snapshot after all lock waits and after dispatch.
-- Start from the captured map so deletion, insertion of a sibling and loss of
-- either workflow link all invalidate the batch.
CREATE FUNCTION public.assert_label_completion_links_v1(p_identity jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  IF EXISTS (
    SELECT FROM jsonb_each(p_identity) original
    LEFT JOIN public.label_jobs j ON j.id = original.key::uuid
    LEFT JOIN public.workflow_run_steps st ON st.id = j.workflow_run_step_id
    LEFT JOIN public.workflow_runs r ON r.id = st.workflow_run_id
    WHERE j.organization_id IS DISTINCT FROM (original.value->>'organization_id')::uuid
       OR j.workflow_run_step_id IS DISTINCT FROM (original.value->>'step_id')::uuid
       OR r.id IS DISTINCT FROM (original.value->>'run_id')::uuid
       OR (j.workflow_run_step_id IS NOT NULL AND
           public.resolve_workflow_context_org_id(r.context, r.workflow_template_id)
             IS DISTINCT FROM j.organization_id)
  ) THEN
    RAISE EXCEPTION 'Label job changed during batch completion' USING ERRCODE = '40001';
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.assert_label_completion_links_v1(jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.complete_label_jobs(p_results jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_guarded boolean := jsonb_typeof(p_results) = 'object';
  v_job public.label_jobs%ROWTYPE;
  v_rec record;
  v_step_id uuid;
  v_job_ids uuid[];
  v_identity jsonb;
  v_ambiguous boolean;
  v_wrong_run boolean;
  v_step_ids uuid[];
  v_run_ids uuid[];
BEGIN
  -- Older implementations reject objects. Never put a required guard in an
  -- optional array field that an older server would silently ignore.
  IF v_guarded THEN
    p_results := p_results -> 'leased_results_v1';
  END IF;
  IF p_results IS NULL OR jsonb_typeof(p_results) <> 'array' THEN
    RAISE EXCEPTION 'complete_label_jobs requires p_results as JSONB array';
  END IF;

  IF v_guarded AND jsonb_array_length(p_results) = 0 THEN
    RAISE EXCEPTION 'Missing leased label results';
  END IF;

  SELECT array_agg(x.job_id)
    INTO v_job_ids
    FROM jsonb_to_recordset(p_results) AS x(job_id uuid);

  -- Capture all owners and step links together, before taking any locks.
  -- ANY keeps repeated results for the same job out of the ambiguity count.
  SELECT count(*) <> count(DISTINCT lj.id),
         jsonb_object_agg(lj.id, jsonb_build_object(
           'organization_id', lj.organization_id, 'step_id', lj.workflow_run_step_id, 'run_id', wr.id)),
         array_agg(DISTINCT wr.id) FILTER (WHERE wr.id IS NOT NULL),
         COALESCE(array_agg(DISTINCT lj.workflow_run_step_id ORDER BY lj.workflow_run_step_id)
           FILTER (WHERE lj.workflow_run_step_id IS NOT NULL), '{}'::uuid[]),
         bool_or(lj.workflow_run_step_id IS NOT NULL AND
           public.resolve_workflow_context_org_id(wr.context, wr.workflow_template_id)
             IS DISTINCT FROM lj.organization_id)
    INTO v_ambiguous, v_identity, v_run_ids, v_step_ids, v_wrong_run
    FROM public.label_jobs lj
    LEFT JOIN public.workflow_run_steps wrs ON wrs.id = lj.workflow_run_step_id
    LEFT JOIN public.workflow_runs wr ON wr.id = wrs.workflow_run_id
    WHERE lj.id = ANY(v_job_ids);

  IF v_ambiguous THEN
    RAISE EXCEPTION 'Ambiguous label job' USING ERRCODE = '21000';
  END IF;
  IF v_wrong_run THEN
    RAISE EXCEPTION 'Label workflow organization mismatch' USING ERRCODE = '42501';
  END IF;

  -- Cleanup also takes step locks before it locks or deletes job rows.
  FOREACH v_step_id IN ARRAY v_step_ids LOOP
    PERFORM pg_advisory_xact_lock(
      hashtext('label_jobs_workflow_step_nudge'),
      hashtext(v_step_id::text)
    );
  END LOOP;

  -- Match the worker's run-first order before job writes can take a step's foreign-key lock.
  PERFORM wr.id
    FROM public.workflow_runs wr
    WHERE wr.id = ANY(v_run_ids)
    ORDER BY wr.id FOR UPDATE;
  PERFORM st.id FROM public.workflow_run_steps st
    WHERE st.id = ANY(v_step_ids)
    ORDER BY st.id FOR UPDATE;
  PERFORM j.id FROM public.label_jobs j
    WHERE j.id = ANY(v_job_ids)
      AND j.organization_id = (v_identity -> j.id::text ->> 'organization_id')::uuid
    ORDER BY j.id FOR UPDATE;
  PERFORM public.assert_label_completion_links_v1(v_identity);

  FOR v_rec IN
    SELECT x.*
    FROM ROWS FROM (
      jsonb_to_recordset(p_results) AS (
        job_id uuid,
        status text,
        file_url text,
        file_size_bytes integer,
        renderer_metadata jsonb,
        error_reason text,
        expected_lease jsonb
      )
    ) WITH ORDINALITY AS x(job_id, status, file_url, file_size_bytes, renderer_metadata, error_reason, expected_lease, input_order)
    ORDER BY x.job_id, x.input_order
  LOOP
    IF NOT COALESCE(v_identity ? v_rec.job_id::text, false) AND NOT v_guarded THEN
      RAISE EXCEPTION 'Label job % not found', v_rec.job_id;
    END IF;
    IF v_guarded THEN
      SELECT lj.* INTO v_job FROM public.label_jobs lj
        WHERE lj.id = v_rec.job_id
          AND lj.organization_id = (v_identity -> v_rec.job_id::text ->> 'organization_id')::uuid;
      -- Check wall time after any lock wait. A stale member aborts every
      -- write in this transaction, including earlier successful renders.
      IF NOT FOUND OR (
        v_job.status = 'in_progress'
        AND v_job.attempts = (v_rec.expected_lease ->> 'attempts')::integer
        AND v_job.last_attempt_at = (v_rec.expected_lease ->> 'last_attempt_at')::timestamptz
        AND v_job.lease_expires_at = (v_rec.expected_lease ->> 'lease_expires_at')::timestamptz
        AND v_job.lease_expires_at > clock_timestamp()
      ) IS NOT TRUE THEN
        RAISE EXCEPTION 'Label job lease is no longer current' USING ERRCODE = 'P0001';
      END IF;
    END IF;

    PERFORM public.complete_label_job(
      p_job_id := v_rec.job_id,
      p_status := v_rec.status,
      p_file_url := v_rec.file_url,
      p_file_size_bytes := v_rec.file_size_bytes,
      p_renderer_metadata := COALESCE(v_rec.renderer_metadata, '{}'::jsonb),
      p_error_reason := v_rec.error_reason
    );
  END LOOP;

  PERFORM public.assert_label_completion_links_v1(v_identity);
  FOREACH v_step_id IN ARRAY v_step_ids LOOP
    PERFORM public.nudge_workflow_run_for_label_jobs_v1(v_step_id, 'label_jobs_completed');
  END LOOP;
END;
$function$;

COMMIT;
