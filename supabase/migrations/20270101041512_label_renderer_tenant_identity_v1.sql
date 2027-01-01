-- A renderer can receive just a UUID. The queue key is (id, organization_id),
-- and a second organization can insert that UUID after a successful lease.
-- Keep the RPCs and ACLs in place. No queue, lease or persistent data changes.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('20270101041512_label_renderer_tenant_identity_v1'));

-- Patch the installed bodies, including the renamed shipment implementation,
-- box readiness, caller authority and barcode provenance changes. Require the
-- expected number of reads and writes in each so drift aborts the migration.
DO $patch$
DECLARE
  v_fn record;
  v_def text;
  v_lookup constant text := 'WHERE id = p_job_id';
  v_write constant text := 'WHERE id = v_job.id;';
  v_owner_check constant text := $sql$IF current_user NOT IN ('service_role', 'postgres', 'supabase_admin') THEN$sql$;
  -- A scalar subquery rejects multiple rows (21000) in the same snapshot,
  -- before FOR UPDATE, independent of sibling status, eligibility or locks.
  v_bound_lookup constant text := $sql$WHERE id = p_job_id
      AND organization_id = (
        SELECT j.organization_id FROM public.label_jobs j WHERE j.id = p_job_id
      )$sql$;
BEGIN
  FOR v_fn IN
    SELECT * FROM (VALUES
      ('public.compose_label_payload(uuid)'::regprocedure, 0),
      ('public.complete_label_job(uuid,text,text,integer,jsonb,text)'::regprocedure, 2),
      ('public.complete_label_job_shipment_v1(uuid,text,text,integer,jsonb,text)'::regprocedure, 1),
      ('public.complete_label_job_shipment_base_v1(uuid,text,text,integer,jsonb,text)'::regprocedure, 3)
    ) AS f(signature, writes)
  LOOP
    v_def := replace(pg_get_functiondef(v_fn.signature), E'\r\n', E'\n');
    IF cardinality(string_to_array(v_def, v_lookup)) <> 2
       OR cardinality(string_to_array(v_def, v_write)) <> v_fn.writes + 1
       OR cardinality(string_to_array(v_def, 'UPDATE public.label_jobs')) <> v_fn.writes + 1 THEN
      RAISE EXCEPTION 'Unexpected label job access in %', v_fn.signature;
    END IF;
    v_def := replace(v_def, v_lookup, v_bound_lookup);
    v_def := replace(v_def, v_write, 'WHERE id = v_job.id AND organization_id = v_job.organization_id;');

    IF v_fn.signature = 'public.compose_label_payload(uuid)'::regprocedure THEN
      IF position('PERFORM public.ensure_shipment_boxes(v_job.shipment_id);' IN v_def) = 0
         OR position('WHERE payload.shipment_id = v_job.shipment_id' IN v_def) = 0
         OR position('v_payload := COALESCE(v_target.payload,' IN v_def) = 0 THEN
        RAISE EXCEPTION 'Unexpected label payload resolution';
      END IF;
      v_def := replace(v_def, 'WHERE payload.shipment_id = v_job.shipment_id',
        'WHERE payload.shipment_id = v_job.shipment_id AND payload.organization_id = v_job.organization_id');
      v_def := replace(v_def, 'v_payload := COALESCE(v_target.payload,', $sql$IF FOUND AND v_target.organization_id IS DISTINCT FROM v_job.organization_id THEN
      RAISE EXCEPTION 'Label target organization mismatch' USING ERRCODE = '42501';
    END IF;
    v_payload := COALESCE(v_target.payload,$sql$);
    ELSIF v_fn.signature = 'public.complete_label_job(uuid,text,text,integer,jsonb,text)'::regprocedure THEN
      -- current_user is the definer. Use the request identity for the
      -- existing organization check, including direct calls without JWTs.
      IF position(v_owner_check IN v_def) = 0 THEN
        RAISE EXCEPTION 'Unexpected label completion caller check';
      END IF;
      v_def := replace(v_def, v_owner_check, $sql$IF NOT (
        public.ui_rpc_request_is_service_v1()
        OR COALESCE(NULLIF(current_setting('role', true), 'none'), session_user)
            IN ('service_role', 'edge_label_renderer_role', 'label_renderer_role')
        OR (session_user IN ('postgres', 'supabase_admin')
          AND COALESCE(NULLIF(current_setting('role', true), 'none'), session_user) = session_user
          AND COALESCE(auth.jwt(), '{}'::jsonb) = '{}'::jsonb
          AND NULLIF(current_setting('request.jwt.claim.role', true), '') IS NULL
          AND NULLIF(current_setting('request.jwt.claim.sub', true), '') IS NULL)
    ) THEN$sql$);
      -- An artifact can outlive its queue row. Its unique source key is only a UUID.
      IF position('renderer_metadata = EXCLUDED.renderer_metadata;' IN v_def) = 0 THEN
        RAISE EXCEPTION 'Unexpected label artifact upsert';
      END IF;
      v_def := replace(v_def, 'renderer_metadata = EXCLUDED.renderer_metadata;', $sql$renderer_metadata = EXCLUDED.renderer_metadata
            WHERE public.label_artifacts.organization_id = EXCLUDED.organization_id;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'Label artifact organization mismatch' USING ERRCODE = '42501';
            END IF;$sql$);
    ELSIF v_fn.signature = 'public.complete_label_job_shipment_base_v1(uuid,text,text,integer,jsonb,text)'::regprocedure THEN
      IF position('WHERE label_job_id = v_job.id' IN v_def) = 0 THEN
        RAISE EXCEPTION 'Unexpected label version lookup';
      END IF;
      v_def := replace(v_def, 'WHERE label_job_id = v_job.id',
        'WHERE label_job_id = v_job.id AND organization_id = v_job.organization_id');
    END IF;
    EXECUTE v_def;
  END LOOP;
END;
$patch$;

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
           'organization_id', lj.organization_id, 'step_id', lj.workflow_run_step_id)),
         COALESCE(array_agg(DISTINCT lj.workflow_run_step_id ORDER BY lj.workflow_run_step_id)
           FILTER (WHERE lj.workflow_run_step_id IS NOT NULL), '{}'::uuid[]),
         bool_or(lj.workflow_run_step_id IS NOT NULL AND
           public.resolve_workflow_context_org_id(wr.context, wr.workflow_template_id)
             IS DISTINCT FROM lj.organization_id)
    INTO v_ambiguous, v_identity, v_step_ids, v_wrong_run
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
    WHERE wr.id IN (
      SELECT wrs.workflow_run_id
      FROM public.workflow_run_steps wrs
      WHERE wrs.id = ANY(v_step_ids)
    )
    ORDER BY wr.id
    FOR UPDATE OF wr;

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
    -- Lock the exact member for both legacy and leased results. This row
    -- stays locked through dispatch. The single RPC independently rejects
    -- siblings committed while waiting and scopes every write to the owner.
    SELECT lj.* INTO v_job
      FROM public.label_jobs lj
      WHERE lj.id = v_rec.job_id
        AND lj.organization_id = (v_identity -> v_rec.job_id::text ->> 'organization_id')::uuid
      FOR UPDATE;

    IF NOT FOUND AND NOT v_guarded THEN
      RAISE EXCEPTION 'Label job % not found', v_rec.job_id;
    END IF;
    IF v_guarded THEN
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

  -- Reject a new sibling or a new step even if that step was also locked
  -- for a different job. Never acquire another step lock after job locks.
  IF EXISTS (
    SELECT 1 FROM public.label_jobs lj
    WHERE lj.id = ANY(v_job_ids)
      AND (lj.organization_id IS DISTINCT FROM (v_identity -> lj.id::text ->> 'organization_id')::uuid
        OR lj.workflow_run_step_id IS DISTINCT FROM (v_identity -> lj.id::text ->> 'step_id')::uuid)
  ) THEN
    RAISE EXCEPTION 'Label job changed during batch completion' USING ERRCODE = '40001';
  END IF;

  FOREACH v_step_id IN ARRAY v_step_ids LOOP
    PERFORM public.nudge_workflow_run_for_label_jobs_v1(v_step_id, 'label_jobs_completed');
  END LOOP;
END;
$function$;

COMMIT;
