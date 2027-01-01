-- Keep the three-argument RPCs for running renderers. New callers supply the
-- organization as a required fourth argument, without overlapping defaults.
BEGIN;
SET LOCAL lock_timeout = '30s';
SELECT pg_advisory_xact_lock(hashtext('20270101025402_tenant_safe_label_leases_v1'));

-- The direct, compact and all-or-none print paths must agree on which IDs
-- can safely be handed to downstream ID-only compose/completion functions.
-- A terminal, future or locked sibling is still a collision.
CREATE OR REPLACE FUNCTION public.claim_targeted_label_jobs_v1(
  p_job_ids uuid[], p_lease_seconds integer, p_max_jobs integer,
  p_organization_id uuid, p_require_all boolean
)
RETURNS SETOF public.label_jobs
LANGUAGE sql SECURITY INVOKER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  WITH job_limit AS (
    SELECT LEAST(GREATEST(COALESCE(p_max_jobs, 10), 1), 100) AS max_jobs
  ), candidates AS MATERIALIZED (
    SELECT j.id, j.organization_id
    FROM public.label_jobs j
    WHERE j.id = ANY(p_job_ids)
      AND (p_organization_id IS NULL OR j.organization_id = p_organization_id)
      AND j.status = 'pending'
      AND j.scheduled_at <= now()
      AND j.attempts < j.max_attempts
      AND NOT EXISTS (
        SELECT 1 FROM public.label_jobs sibling
        WHERE sibling.id = j.id AND sibling.organization_id <> j.organization_id
      )
    ORDER BY j.scheduled_at, j.created_at, j.id, j.organization_id
    LIMIT (SELECT max_jobs FROM job_limit)
    FOR UPDATE OF j SKIP LOCKED
  )
  UPDATE public.label_jobs j
  SET status = 'in_progress',
      attempts = j.attempts + 1,
      last_attempt_at = now(),
      lease_expires_at = now() + make_interval(secs => GREATEST(COALESCE(p_lease_seconds, 300), 60))
  FROM candidates c
  WHERE (j.id, j.organization_id) = (c.id, c.organization_id)
    AND (NOT p_require_all OR (SELECT count(*) FROM candidates) =
      LEAST(cardinality(p_job_ids), (SELECT max_jobs FROM job_limit)))
  RETURNING j.*;
$function$;

REVOKE ALL ON FUNCTION public.claim_targeted_label_jobs_v1(uuid[], integer, integer, uuid, boolean)
  FROM PUBLIC, anon, authenticated, service_role, label_renderer_role, edge_label_renderer_role;

CREATE OR REPLACE FUNCTION public.lease_label_jobs_by_ids(
  p_job_ids uuid[], p_lease_seconds integer, p_max_jobs integer, p_organization_id uuid
)
RETURNS SETOF public.label_jobs
LANGUAGE sql SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  SELECT * FROM public.claim_targeted_label_jobs_v1($1, $2, $3, $4, false);
$function$;

CREATE OR REPLACE FUNCTION public.lease_label_jobs_by_ids_compact(
  p_job_ids uuid[], p_lease_seconds integer, p_max_jobs integer, p_organization_id uuid
)
RETURNS TABLE(job_id uuid)
LANGUAGE sql SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  SELECT j.id FROM public.claim_targeted_label_jobs_v1($1, $2, $3, $4, false) j;
$function$;

CREATE OR REPLACE FUNCTION public.lease_and_compose_label_payloads_compact(
  p_job_ids uuid[], p_lease_seconds integer, p_max_jobs integer, p_organization_id uuid
)
RETURNS TABLE(job_id uuid, composed jsonb, compose_ms numeric)
LANGUAGE sql SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  SELECT j.id, public.compose_label_payload(j.id), 0::numeric
  FROM public.claim_targeted_label_jobs_v1($1, $2, $3, $4, true) j
  ORDER BY array_position(p_job_ids, j.id);
$function$;

CREATE OR REPLACE FUNCTION public.lease_label_jobs_by_ids(
  p_job_ids uuid[], p_lease_seconds integer DEFAULT 300, p_max_jobs integer DEFAULT 10
)
RETURNS SETOF public.label_jobs
LANGUAGE sql SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  SELECT * FROM public.lease_label_jobs_by_ids($1, $2, $3, NULL::uuid);
$function$;

CREATE OR REPLACE FUNCTION public.lease_label_jobs_by_ids_compact(
  p_job_ids uuid[], p_lease_seconds integer DEFAULT 300, p_max_jobs integer DEFAULT 10
)
RETURNS TABLE(job_id uuid)
LANGUAGE sql SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  SELECT * FROM public.lease_label_jobs_by_ids_compact($1, $2, $3, NULL::uuid);
$function$;

CREATE OR REPLACE FUNCTION public.lease_and_compose_label_payloads_compact(
  p_job_ids uuid[], p_lease_seconds integer DEFAULT 300, p_max_jobs integer DEFAULT 10
)
RETURNS TABLE(job_id uuid, composed jsonb, compose_ms numeric)
LANGUAGE sql SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  SELECT * FROM public.lease_and_compose_label_payloads_compact($1, $2, $3, NULL::uuid);
$function$;

CREATE OR REPLACE FUNCTION api.lease_label_jobs_by_ids(
  p_job_ids uuid[], p_lease_seconds integer, p_max_jobs integer, p_organization_id uuid
)
RETURNS SETOF public.label_jobs
LANGUAGE sql SECURITY INVOKER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  SELECT * FROM public.lease_label_jobs_by_ids($1, $2, $3, $4);
$function$;

CREATE OR REPLACE FUNCTION api.lease_label_jobs_by_ids_compact(
  p_job_ids uuid[], p_lease_seconds integer, p_max_jobs integer, p_organization_id uuid
)
RETURNS TABLE(job_id uuid)
LANGUAGE sql SECURITY INVOKER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  SELECT * FROM public.lease_label_jobs_by_ids_compact($1, $2, $3, $4);
$function$;

CREATE OR REPLACE FUNCTION api.lease_and_compose_label_payloads_compact(
  p_job_ids uuid[], p_lease_seconds integer, p_max_jobs integer, p_organization_id uuid
)
RETURNS TABLE(job_id uuid, composed jsonb, compose_ms numeric)
LANGUAGE sql SECURITY INVOKER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  SELECT * FROM public.lease_and_compose_label_payloads_compact($1, $2, $3, $4);
$function$;

-- Status recovery can otherwise re-admit an ambiguous job skipped by leasing.
CREATE OR REPLACE FUNCTION public.get_label_jobs_status(p_job_ids uuid[], p_organization_id uuid)
RETURNS TABLE (
  job_id uuid, organization_id uuid, status text, output_file_url text,
  label_id uuid, shipment_id uuid, shipment_box_id uuid, updated_at timestamptz, completed_at timestamptz
)
LANGUAGE sql SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  SELECT j.id, j.organization_id, j.status, j.output_file_url, j.label_id,
         j.shipment_id, j.shipment_box_id, j.updated_at, j.completed_at
  FROM public.label_jobs j
  WHERE j.id = ANY(p_job_ids)
    AND (p_organization_id IS NULL OR j.organization_id = p_organization_id)
    AND NOT EXISTS (
      SELECT 1 FROM public.label_jobs sibling
      WHERE sibling.id = j.id AND sibling.organization_id <> j.organization_id
    );
$function$;

CREATE OR REPLACE FUNCTION public.get_label_jobs_status(p_job_ids uuid[])
RETURNS TABLE (
  job_id uuid, organization_id uuid, status text, output_file_url text,
  label_id uuid, shipment_id uuid, shipment_box_id uuid, updated_at timestamptz, completed_at timestamptz
)
LANGUAGE sql SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  SELECT * FROM public.get_label_jobs_status($1, NULL::uuid);
$function$;

CREATE OR REPLACE FUNCTION api.get_label_jobs_status(p_job_ids uuid[], p_organization_id uuid)
RETURNS TABLE (
  job_id uuid, organization_id uuid, status text, output_file_url text,
  label_id uuid, shipment_id uuid, shipment_box_id uuid, updated_at timestamptz, completed_at timestamptz
)
LANGUAGE sql SECURITY INVOKER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  SELECT * FROM public.get_label_jobs_status($1, $2);
$function$;

-- Full-row callers can address a composite key. Renderers must additionally
-- require a unique ID because their subsequent compose and complete RPCs
-- accept only a UUID. Never let a bare ID opt out of the ambiguity check.
CREATE OR REPLACE FUNCTION public.lease_label_job(
    p_organization_id uuid, p_lease_seconds integer, p_job_id uuid, p_require_unique_id boolean
)
RETURNS public.label_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
DECLARE
    v_job public.label_jobs%ROWTYPE;
    v_lease_interval INTERVAL := make_interval(secs => GREATEST(COALESCE(p_lease_seconds, 300), 60));
BEGIN
    IF p_job_id IS NOT NULL THEN
        SELECT lj.*
        INTO v_job
        FROM public.label_jobs lj
        JOIN public.organizations o ON o.id = lj.organization_id
        LEFT JOIN public.clients c
          ON c.id = lj.client_id
         AND c.organization_id = lj.organization_id
        WHERE lj.id = p_job_id
          AND (p_organization_id IS NULL OR lj.organization_id = p_organization_id)
          AND ((p_organization_id IS NOT NULL AND p_require_unique_id IS FALSE) OR NOT EXISTS (
            SELECT 1 FROM public.label_jobs sibling
            WHERE sibling.id = lj.id AND sibling.organization_id <> lj.organization_id
          ))
          AND lj.status = 'pending'
          AND (lj.client_id IS NULL OR c.id IS NOT NULL)
        FOR UPDATE OF lj;

        IF NOT FOUND THEN
            RETURN NULL;
        END IF;

        UPDATE public.label_jobs
        SET status = 'in_progress',
            attempts = public.label_jobs.attempts + 1,
            last_attempt_at = now(),
            lease_expires_at = now() + v_lease_interval
        WHERE (id, organization_id) = (v_job.id, v_job.organization_id)
        RETURNING * INTO v_job;

        RETURN v_job;
    END IF;

    WITH candidate AS (
        SELECT lj.id, lj.organization_id
        FROM public.label_jobs lj
        JOIN public.organizations o ON o.id = lj.organization_id
        LEFT JOIN public.clients c
          ON c.id = lj.client_id
         AND c.organization_id = lj.organization_id
        LEFT JOIN LATERAL public.resolve_settings_row_from_context(
          'label_print_policy',
          jsonb_strip_nulls(jsonb_build_object(
            'organization_id', lj.organization_id,
            'client_id', lj.client_id
          ))
        ) policy ON lj.requested_source = 'label_print_sync'
        WHERE lj.status = 'pending'
          AND lj.scheduled_at <= now()
          AND lj.attempts < lj.max_attempts
          AND (p_organization_id IS NULL OR lj.organization_id = p_organization_id)
          AND ((p_organization_id IS NOT NULL AND p_require_unique_id IS FALSE) OR NOT EXISTS (
            SELECT 1 FROM public.label_jobs sibling
            WHERE sibling.id = lj.id AND sibling.organization_id <> lj.organization_id
          ))
          AND (lj.client_id IS NULL OR c.id IS NOT NULL)
          AND (
            lj.requested_source IS DISTINCT FROM 'label_print_sync'
            OR COALESCE(NULLIF(policy.value->>'print_sync_worker_grace_seconds', '')::INTEGER, 0) <= 0
            OR lj.created_at <= now() - make_interval(
              secs => GREATEST(
                COALESCE(NULLIF(policy.value->>'print_sync_worker_grace_seconds', '')::INTEGER, 0),
                0
              )
            )
          )
        ORDER BY lj.scheduled_at, lj.created_at, lj.id, lj.organization_id
        LIMIT 1
        FOR UPDATE OF lj SKIP LOCKED
    )
    UPDATE public.label_jobs lj
    SET status = 'in_progress',
        attempts = lj.attempts + 1,
        last_attempt_at = now(),
        lease_expires_at = now() + v_lease_interval
    FROM candidate
    WHERE (lj.id, lj.organization_id) = (candidate.id, candidate.organization_id)
    RETURNING lj.*
    INTO v_job;

    RETURN v_job;
END;
$function$;

CREATE OR REPLACE FUNCTION public.lease_label_job(
  p_organization_id uuid DEFAULT NULL, p_lease_seconds integer DEFAULT 300, p_job_id uuid DEFAULT NULL
)
RETURNS public.label_jobs
LANGUAGE sql SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  -- Legacy workers pass a tenant here but still compose and complete by ID.
  SELECT public.lease_label_job($1, $2, $3, true);
$function$;

CREATE OR REPLACE FUNCTION api.lease_label_job(
  p_organization_id uuid, p_lease_seconds integer, p_job_id uuid, p_require_unique_id boolean
)
RETURNS public.label_jobs
LANGUAGE sql SECURITY INVOKER
SET search_path TO pg_catalog, public, pg_temp
AS $function$
  SELECT public.lease_label_job($1, $2, $3, $4);
$function$;

REVOKE ALL ON FUNCTION public.lease_label_job(uuid, integer, uuid, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lease_label_job(uuid, integer, uuid, boolean)
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION api.lease_label_job(uuid, integer, uuid, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.lease_label_job(uuid, integer, uuid, boolean)
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION public.lease_label_job(uuid, integer, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lease_label_job(uuid, integer, uuid)
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION public.lease_label_jobs_by_ids(uuid[], integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lease_label_jobs_by_ids(uuid[], integer, integer)
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION public.lease_label_jobs_by_ids(uuid[], integer, integer, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lease_label_jobs_by_ids(uuid[], integer, integer, uuid)
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION public.lease_label_jobs_by_ids_compact(uuid[], integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lease_label_jobs_by_ids_compact(uuid[], integer, integer)
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION public.lease_label_jobs_by_ids_compact(uuid[], integer, integer, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lease_label_jobs_by_ids_compact(uuid[], integer, integer, uuid)
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION public.lease_and_compose_label_payloads_compact(uuid[], integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lease_and_compose_label_payloads_compact(uuid[], integer, integer)
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION public.lease_and_compose_label_payloads_compact(uuid[], integer, integer, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lease_and_compose_label_payloads_compact(uuid[], integer, integer, uuid)
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION public.get_label_jobs_status(uuid[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_label_jobs_status(uuid[])
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION public.get_label_jobs_status(uuid[], uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_label_jobs_status(uuid[], uuid)
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION api.lease_label_job(uuid, integer, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.lease_label_job(uuid, integer, uuid)
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION api.lease_label_jobs_by_ids(uuid[], integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.lease_label_jobs_by_ids(uuid[], integer, integer)
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION api.lease_label_jobs_by_ids(uuid[], integer, integer, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.lease_label_jobs_by_ids(uuid[], integer, integer, uuid)
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION api.lease_label_jobs_by_ids_compact(uuid[], integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.lease_label_jobs_by_ids_compact(uuid[], integer, integer)
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION api.lease_label_jobs_by_ids_compact(uuid[], integer, integer, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.lease_label_jobs_by_ids_compact(uuid[], integer, integer, uuid)
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION api.lease_and_compose_label_payloads_compact(uuid[], integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.lease_and_compose_label_payloads_compact(uuid[], integer, integer)
  TO service_role, edge_label_renderer_role;
REVOKE ALL ON FUNCTION api.lease_and_compose_label_payloads_compact(uuid[], integer, integer, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.lease_and_compose_label_payloads_compact(uuid[], integer, integer, uuid)
  TO service_role, edge_label_renderer_role;
REVOKE ALL ON FUNCTION api.get_label_jobs_status(uuid[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.get_label_jobs_status(uuid[])
  TO service_role, edge_label_renderer_role, label_renderer_role;
REVOKE ALL ON FUNCTION api.get_label_jobs_status(uuid[], uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.get_label_jobs_status(uuid[], uuid)
  TO service_role, edge_label_renderer_role, label_renderer_role;

COMMIT;
