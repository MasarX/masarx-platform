-- Requires the SystemWork queue, admission ledger and tenant-safe renderer RPCs.
BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('20270101040202_system_work_label_admission_v1'));

-- PL/pgSQL resolves calls lazily. Refuse an out-of-order install before it
-- can leave an older renderer entry point outside the shared admission path.
SELECT 'public.claim_targeted_label_jobs_v1(uuid[],integer,integer,uuid,boolean)'::regprocedure,
       'public.lease_label_job(uuid,integer,uuid,boolean)'::regprocedure,
       'public.system_work_try_lock_v1(text,uuid)'::regprocedure,
       'public.system_work_capacity_v1(text,uuid,integer,integer)'::regprocedure,
       'public.system_work_charge_v1(text,uuid,integer)'::regprocedure;

-- The existing status/schedule indexes span every tenant in a partition.
CREATE INDEX label_jobs_active_by_org_v1 ON public.label_jobs (organization_id, lease_expires_at)
  WHERE status = 'in_progress';

-- A NULL ID list means a worker scan. Only the single-job RPC can request an
-- explicit pending job outside the worker schedule. ID-only consumers always
-- require uniqueness, including against terminal, future and locked siblings.
CREATE FUNCTION public.claim_label_jobs_with_budget_v1(
  p_organization_id uuid, p_lease_seconds integer, p_max_jobs integer, p_job_ids uuid[],
  p_single boolean, p_require_unique_id boolean, p_require_all boolean
)
RETURNS SETOF public.label_jobs
LANGUAGE plpgsql VOLATILE SECURITY INVOKER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_limit integer := least(greatest(coalesce(p_max_jobs, 10), 1), 100);
  v_ids uuid[] := '{}';
  v_orgs uuid[] := '{}';
  v_excluded uuid[] := '{}';
  v_group record;
  v_page_size integer;
  v_seen integer;
  v_active integer;
  v_requested integer;
  v_reserved integer;
  v_allowed integer;
  v_updated integer;
BEGIN
  -- For atomic print requests the limit is an admission ceiling. Reject
  -- oversized bundles before taking any job or tenant locks.
  IF p_require_all AND (p_job_ids IS NULL OR cardinality(p_job_ids) > v_limit) THEN
    RETURN;
  END IF;

  -- Lock a bounded page in queue order, then account once per tenant. When
  -- the head tenant is busy or capped, skip its entire backlog on the refill.
  LOOP
    v_page_size := v_limit - cardinality(v_ids);
    v_seen := 0;
    FOR v_group IN
      WITH candidates AS MATERIALIZED (
        SELECT j.id, j.organization_id, j.scheduled_at, j.created_at
        FROM public.label_jobs j
        WHERE j.status = 'pending'
          AND (p_organization_id IS NULL OR j.organization_id = p_organization_id)
          AND (p_job_ids IS NULL OR j.id = ANY(p_job_ids))
          AND j.organization_id <> ALL(v_excluded)
          AND j.id <> ALL(v_ids)
          AND ((p_single AND p_job_ids IS NOT NULL)
            OR (j.scheduled_at <= now() AND j.attempts < j.max_attempts))
          AND (NOT p_single OR EXISTS (
            SELECT FROM public.organizations o WHERE o.id = j.organization_id
          ))
          AND (NOT p_single OR j.client_id IS NULL OR EXISTS (
            SELECT FROM public.clients c WHERE c.id = j.client_id AND c.organization_id = j.organization_id
          ))
          AND ((p_single AND p_organization_id IS NOT NULL AND p_require_unique_id IS FALSE) OR NOT EXISTS (
            SELECT FROM public.label_jobs sibling
            WHERE sibling.id = j.id AND sibling.organization_id <> j.organization_id
          ))
          -- Synchronous print appends its correlation ID after the source.
          AND CASE WHEN p_job_ids IS NULL AND split_part(j.requested_source, ':', 1) = 'label_print_sync' THEN
            coalesce((
              SELECT grace.seconds <= 0 OR j.created_at <= now() - make_interval(secs => grace.seconds)
              FROM public.resolve_settings_row_from_context('label_print_policy',
                jsonb_strip_nulls(jsonb_build_object('organization_id', j.organization_id, 'client_id', j.client_id))
              ) policy
              CROSS JOIN LATERAL (SELECT nullif(policy.value->>'print_sync_worker_grace_seconds', '')::integer) grace(seconds)
            ), true) ELSE true END
        ORDER BY j.scheduled_at, j.created_at, j.id, j.organization_id
        LIMIT v_page_size
        FOR UPDATE OF j SKIP LOCKED
      )
      SELECT organization_id, array_agg(id ORDER BY scheduled_at, created_at, id) AS ids
      FROM candidates GROUP BY organization_id
    LOOP
      v_requested := cardinality(v_group.ids);
      v_seen := v_seen + v_requested;
      v_allowed := 0;
      IF public.system_work_try_lock_v1('labels', v_group.organization_id) THEN
        -- Separate statement after the lock for a fresh READ COMMITTED snapshot.
        -- Count unexpired leases and conservatively retain undated running jobs.
        SELECT count(*)::integer INTO v_active
        FROM public.label_jobs j
        WHERE j.organization_id = v_group.organization_id AND j.status = 'in_progress'
          AND (j.lease_expires_at IS NULL OR j.lease_expires_at > clock_timestamp());
        -- Earlier pages are reserved locally, but have not been written or
        -- charged yet. Subtract those slots from BOTH limits, including rate.
        v_reserved := cardinality(array_positions(v_orgs, v_group.organization_id));
        v_allowed := greatest(0, public.system_work_capacity_v1(
          'labels', v_group.organization_id, v_active, v_requested + v_reserved
        ) - v_reserved);
      END IF;
      IF v_allowed < v_requested THEN
        IF p_require_all THEN RETURN; END IF;
        v_excluded := array_append(v_excluded, v_group.organization_id);
      END IF;
      IF v_allowed > 0 THEN
        v_ids := v_ids || v_group.ids[1:v_allowed];
        v_orgs := v_orgs || array_fill(v_group.organization_id, ARRAY[v_allowed]);
      END IF;
    END LOOP;
    EXIT WHEN cardinality(v_ids) = v_limit OR v_seen < v_page_size
      OR p_organization_id = ANY(v_excluded);
  END LOOP;

  IF cardinality(v_ids) = 0 OR (p_require_all AND cardinality(v_ids) <> cardinality(p_job_ids)) THEN
    RETURN;
  END IF;

  RETURN QUERY
    UPDATE public.label_jobs j
    SET status = 'in_progress', attempts = j.attempts + 1, last_attempt_at = now(),
        lease_expires_at = now() + make_interval(secs => greatest(coalesce(p_lease_seconds, 300), 60))
    FROM unnest(v_ids, v_orgs) AS selected(id, organization_id)
    WHERE (j.id, j.organization_id) = (selected.id, selected.organization_id)
    RETURNING j.*;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> cardinality(v_ids) THEN
    RAISE EXCEPTION 'Label lease count changed after admission' USING ERRCODE = '55000';
  END IF;
  PERFORM public.system_work_charge_v1('labels', org, count(*)::integer)
  FROM unnest(v_orgs) AS org GROUP BY org;
END;
$function$;

CREATE OR REPLACE FUNCTION public.claim_targeted_label_jobs_v1(
  p_job_ids uuid[], p_lease_seconds integer, p_max_jobs integer,
  p_organization_id uuid, p_require_all boolean
)
RETURNS SETOF public.label_jobs
LANGUAGE sql SECURITY INVOKER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  SELECT * FROM public.claim_label_jobs_with_budget_v1($4, $2, $3, coalesce($1, '{}'::uuid[]), false, true, $5);
$function$;

CREATE OR REPLACE FUNCTION public.lease_label_jobs(
  p_organization_id uuid DEFAULT NULL, p_lease_seconds integer DEFAULT 300, p_max_jobs integer DEFAULT 10
)
RETURNS SETOF public.label_jobs
LANGUAGE sql SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  -- Batch renderers compose by bare ID even when the queue scan is scoped.
  SELECT * FROM public.claim_label_jobs_with_budget_v1($1, $2, $3, NULL, false, true, false);
$function$;

CREATE OR REPLACE FUNCTION public.lease_label_job(
  p_organization_id uuid, p_lease_seconds integer, p_job_id uuid, p_require_unique_id boolean
)
RETURNS public.label_jobs
LANGUAGE sql SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  SELECT * FROM public.claim_label_jobs_with_budget_v1(
    $1, $2, 1, CASE WHEN $3 IS NOT NULL THEN ARRAY[$3] END, true, $4, false
  );
$function$;

REVOKE ALL ON FUNCTION public.claim_label_jobs_with_budget_v1(uuid, integer, integer, uuid[], boolean, boolean, boolean),
  public.claim_targeted_label_jobs_v1(uuid[], integer, integer, uuid, boolean)
  FROM PUBLIC, anon, authenticated, service_role, edge_api_caller_role, ui_rpc_executor,
    label_renderer_role, edge_label_renderer_role;
GRANT EXECUTE ON FUNCTION public.claim_label_jobs_with_budget_v1(uuid, integer, integer, uuid[], boolean, boolean, boolean),
  public.claim_targeted_label_jobs_v1(uuid[], integer, integer, uuid, boolean) TO postgres;

REVOKE ALL ON FUNCTION public.lease_label_jobs(uuid, integer, integer),
  public.lease_label_job(uuid, integer, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lease_label_jobs(uuid, integer, integer),
  public.lease_label_job(uuid, integer, uuid, boolean) TO service_role, edge_label_renderer_role, label_renderer_role;
COMMIT;
