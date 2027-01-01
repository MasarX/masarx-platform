-- Migration: OPS-04 tenant-aware outbound and webhook queues
-- Purpose: materialize and validate organization_id on asynchronous queue rows.
-- Append-only migration. Validate existing ownership before enabling the write guards.

BEGIN;

ALTER TABLE public.outbound_calls
  ADD COLUMN IF NOT EXISTS organization_id UUID;

ALTER TABLE public.webhook_inbox
  ADD COLUMN IF NOT EXISTS organization_id UUID;

-- An automatic wrapper copies job context. Only a persisted webhook source
-- can establish its tenant for a shared provider.
-- With NULL tenant the existing provider predicate matches only the platform.
CREATE OR REPLACE FUNCTION public.outbound_queue_provider_organization_v1(
  p_provider_id UUID, p_step_id UUID
) RETURNS UUID
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT COALESCE(
    CASE WHEN wr.metadata->>'legacy_auto_attach' = 'true' THEN ws.organization_id
         WHEN wr.id IS NOT NULL THEN
           public.resolve_workflow_context_org_id(wr.context, wr.workflow_template_id)
    END,
    CASE WHEN NOT public.outbound_provider_in_organization_v1(p.id, NULL)
      THEN p.organization_id END
  )
  FROM public.providers p
  LEFT JOIN public.workflow_run_steps step ON step.id = p_step_id
  LEFT JOIN public.workflow_runs wr ON wr.id = step.workflow_run_id
  LEFT JOIN public.webhook_inbox wi ON wr.entry_point = 'legacy_bridge'
    AND wi.id = CASE WHEN pg_input_is_valid(wr.context #>> '{job_context,webhook_id}', 'uuid')
      THEN (wr.context #>> '{job_context,webhook_id}')::uuid END
  LEFT JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id
    AND (wi.organization_id IS NULL OR wi.organization_id = ws.organization_id)
  WHERE p.id = p_provider_id;
$$;
REVOKE ALL ON FUNCTION public.outbound_queue_provider_organization_v1(UUID, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.outbound_queue_provider_organization_v1(UUID, UUID) TO service_role;

-- A wrapper carrying a webhook receipt belongs only to the original job.
CREATE OR REPLACE FUNCTION public.outbound_queue_webhook_matches_v1(p_job_id UUID, p_step_id UUID, receipt TEXT, org UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT NOT EXISTS (
    SELECT FROM public.workflow_run_steps step JOIN public.workflow_runs wr ON wr.id = step.workflow_run_id
    WHERE step.id = p_step_id AND wr.metadata->>'legacy_auto_attach' = 'true'
      AND wr.context #>> '{job_context,webhook_id}' IS NOT NULL
      AND (wr.context->>'outbound_call_id' IS DISTINCT FROM p_job_id::text
        OR wr.context #>> '{job_context,webhook_id}' IS DISTINCT FROM receipt)
  ) AND (receipt IS NULL OR EXISTS (
    SELECT FROM public.webhook_inbox wi JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id
    WHERE wi.id = public.mapping_studio_try_uuid_v1(receipt)
      AND ws.organization_id = org AND (wi.organization_id IS NULL OR wi.organization_id = org)
  ));
$$;
REVOKE ALL ON FUNCTION public.outbound_queue_webhook_matches_v1(UUID, UUID, TEXT, UUID)
  FROM PUBLIC, anon, authenticated, service_role;

-- Renderer jobs target a Vault reference. Check the completed bridge and
-- versioned binding so rotation cannot strand an older receipt. The leased
-- dispatch spec separately checks the current pin before any request.
CREATE OR REPLACE FUNCTION public.outbound_queue_renderer_scope_v1(job public.outbound_calls)
RETURNS TABLE (tenant UUID, consistent BOOLEAN) LANGUAGE sql STABLE STRICT ROWS 1
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE WHEN EXISTS (
      SELECT FROM public.settings_versions sv
      WHERE sv.category = 'label_provider' AND sv.approved_at IS NOT NULL
        AND ((sv.scope_type = 'global' AND sv.scope_id IS NULL)
          OR (sv.scope_type = 'tenant' AND sv.scope_id = owner.org))
        AND sv.value #>> '{providers,0,invoke_secret_ref,id}' = job.target_id::text
        AND sv.value #>> '{providers,0,invoke_url}' = job.url
    ) THEN COALESCE(owner.org, public.marketplace_system_org_id_v1()) END,
    (job.context->>'organization_id') IS NOT DISTINCT FROM owner.org::text
    AND public.resolve_label_renderer_organization_id_v1(job.body) IS NOT DISTINCT FROM owner.org
  FROM public.workflow_run_steps step
  JOIN public.workflow_runs wr ON wr.id = step.workflow_run_id
  JOIN public.workflow_templates wt ON wt.id = wr.workflow_template_id
  CROSS JOIN LATERAL (
    SELECT public.resolve_workflow_context_org_id(wr.context, wr.workflow_template_id) AS org
  ) owner
  WHERE step.id = job.workflow_run_step_id AND step.step_status = 'completed'
    AND wr.entry_point = 'enqueue_outbound_call' AND wr.workflow_status = 'completed'
    AND wr.metadata->>'legacy_auto_attach' IS DISTINCT FROM 'true'
    AND job.call_type = 'provider_api' AND job.target_type = 'provider' AND job.method = 'POST'
    AND job.renderer_request_id IS NOT NULL AND job.target_id = job.renderer_credential_ref
    AND job.shipment_id IS NULL AND jsonb_typeof(job.body) = 'object'
    AND (owner.org IS NOT NULL OR (wt.scope_type = public.get_root_scope_type_key_v1()
         AND wt.scope_id IS NULL AND wr.context = '{}'::jsonb));
$$;
REVOKE ALL ON FUNCTION public.outbound_queue_renderer_scope_v1(public.outbound_calls)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.outbound_queue_renderer_organization_v1(job public.outbound_calls)
RETURNS UUID LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT tenant FROM public.outbound_queue_renderer_scope_v1(job) WHERE consistent;
$$;
REVOKE ALL ON FUNCTION public.outbound_queue_renderer_organization_v1(public.outbound_calls)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.materialize_outbound_call_organization_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_context_text TEXT := NULLIF(BTRIM(NEW.context ->> 'organization_id'), '');
  v_context_org UUID;
  v_target_org UUID;
  v_renderer BOOLEAN := NEW.renderer_request_id IS NOT NULL OR NEW.renderer_credential_ref IS NOT NULL;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.organization_id IS NULL THEN
    RAISE EXCEPTION 'outbound_calls: unresolved historical row cannot be modified %', OLD.id
      USING ERRCODE = '23503';
  END IF;

  IF v_context_text IS NOT NULL THEN
    BEGIN
      v_context_org := v_context_text::UUID;
    EXCEPTION
      WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'outbound_calls: invalid organization_id in context'
          USING ERRCODE = '22023';
    END;

    IF NOT EXISTS (SELECT 1 FROM public.organizations WHERE id = v_context_org) THEN
      RAISE EXCEPTION 'outbound_calls: unknown organization_id %', v_context_org
        USING ERRCODE = '23503';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND (OLD.renderer_request_id, OLD.renderer_credential_ref)
      IS DISTINCT FROM (NEW.renderer_request_id, NEW.renderer_credential_ref) THEN
    RAISE EXCEPTION 'outbound_calls: renderer binding cannot change' USING ERRCODE = '23514';
  END IF;

  CASE NEW.target_type
    WHEN 'organization' THEN
      SELECT o.id INTO v_target_org
      FROM public.organizations o
      WHERE o.id = NEW.target_id;
    WHEN 'provider' THEN
      IF v_renderer THEN
        v_target_org := public.outbound_queue_renderer_organization_v1(NEW);
      ELSE
        v_target_org := public.outbound_queue_provider_organization_v1(NEW.target_id, NEW.workflow_run_step_id);
      END IF;
    WHEN 'client' THEN
      SELECT c.organization_id INTO v_target_org
      FROM public.clients c
      WHERE c.id = NEW.target_id;
    WHEN 'recipient' THEN
      SELECT r.organization_id INTO v_target_org
      FROM public.recipients r
      WHERE r.id = NEW.target_id;
    ELSE
      v_target_org := NULL;
  END CASE;

  IF v_renderer AND (NEW.target_type <> 'provider' OR v_target_org IS NULL) THEN
    RAISE EXCEPTION 'outbound_calls: invalid renderer ownership' USING ERRCODE = '23514';
  END IF;
  IF NEW.target_id IS NULL OR v_target_org IS NULL THEN
    RAISE EXCEPTION 'outbound_calls: unable to resolve organization_id for target_type=% target_id=%',
      NEW.target_type, NEW.target_id
      USING ERRCODE = '23503';
  END IF;

  IF NEW.shipment_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM public.shipments s
    WHERE s.id = NEW.shipment_id AND s.organization_id = v_target_org
  ) THEN
    IF EXISTS (SELECT FROM public.shipments s WHERE s.id = NEW.shipment_id) THEN
      RAISE EXCEPTION 'outbound_calls: shipment belongs to another tenant for %', NEW.id
        USING ERRCODE = '23514';
    END IF;
    RAISE EXCEPTION 'outbound_calls: unknown shipment_id %', NEW.shipment_id
      USING ERRCODE = '23503';
  END IF;

  IF (v_context_org IS NOT NULL AND v_context_org <> v_target_org)
     OR (NEW.target_type = 'provider' AND (
       (NOT v_renderer AND NOT public.outbound_provider_in_organization_v1(NEW.target_id, v_target_org))
       OR NOT public.outbound_queue_webhook_matches_v1(
         NEW.id, NEW.workflow_run_step_id, NEW.context->>'webhook_id', v_target_org)
       OR NOT EXISTS (SELECT FROM public.organizations WHERE id = v_target_org)))
     OR (NEW.organization_id IS NOT NULL AND NEW.organization_id <> v_target_org)
     OR (TG_OP = 'UPDATE' AND OLD.organization_id <> v_target_org) THEN
    RAISE EXCEPTION 'outbound_calls: tenant relationship mismatch for %', NEW.id
      USING ERRCODE = '23514';
  END IF;

  NEW.organization_id := v_target_org;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.materialize_webhook_inbox_organization_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_source_org UUID;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.organization_id IS NULL THEN
    RAISE EXCEPTION 'webhook_inbox: unresolved historical row cannot be modified %', OLD.id
      USING ERRCODE = '23503';
  END IF;

  SELECT ws.organization_id INTO v_source_org
  FROM public.webhook_sources ws
  WHERE ws.id = NEW.webhook_source_id;

  IF v_source_org IS NULL THEN
    RAISE EXCEPTION 'webhook_inbox: unable to resolve organization_id for webhook_source_id=%',
      NEW.webhook_source_id
      USING ERRCODE = '23503';
  END IF;

  IF (NEW.organization_id IS NOT NULL AND NEW.organization_id <> v_source_org)
     OR (TG_OP = 'UPDATE' AND OLD.organization_id <> v_source_org) THEN
    RAISE EXCEPTION 'webhook_inbox: tenant relationship mismatch for %', NEW.id
      USING ERRCODE = '23514';
  END IF;

  NEW.organization_id := v_source_org;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.materialize_outbound_call_organization_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.materialize_outbound_call_organization_v1() TO service_role;
REVOKE ALL ON FUNCTION public.materialize_webhook_inbox_organization_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.materialize_webhook_inbox_organization_v1() TO service_role;

-- Only unscoped history with missing relationships can remain unresolved.
-- Validate previously populated columns too, including on partial rollouts.
DO $backfill$
DECLARE
  v_conflict BOOLEAN;
BEGIN
  WITH candidates AS MATERIALIZED (
    SELECT oc.id, oc.organization_id, oc.shipment_id, oc.target_type, oc.target_id,
           NULLIF(btrim(oc.context ->> 'organization_id'), '') AS context_text,
           public.mapping_studio_try_uuid_v1(oc.context ->> 'organization_id') AS context_org,
           oc.renderer_request_id IS NOT NULL OR oc.renderer_credential_ref IS NOT NULL AS renderer,
           rs.consistent AS renderer_consistent, oc.workflow_run_step_id, oc.context->>'webhook_id' AS receipt,
           CASE WHEN oc.renderer_request_id IS NOT NULL OR oc.renderer_credential_ref IS NOT NULL THEN rs.tenant
           WHEN oc.target_type = 'provider' THEN
             public.outbound_queue_provider_organization_v1(oc.target_id, oc.workflow_run_step_id)
           ELSE COALESCE(o.id, c.organization_id, r.organization_id) END AS target_org
    FROM public.outbound_calls oc
    LEFT JOIN LATERAL public.outbound_queue_renderer_scope_v1(
      CASE WHEN oc.renderer_request_id IS NOT NULL OR oc.renderer_credential_ref IS NOT NULL THEN oc END
    ) rs ON TRUE
    LEFT JOIN public.organizations o ON oc.target_type = 'organization' AND o.id = oc.target_id
    LEFT JOIN public.clients c ON oc.target_type = 'client' AND c.id = oc.target_id
    LEFT JOIN public.recipients r ON oc.target_type = 'recipient' AND r.id = oc.target_id
  ), checked AS MATERIALIZED (
    SELECT c.*,
           shipment_id IS NULL OR EXISTS (
             SELECT FROM public.shipments s
             WHERE s.id = c.shipment_id AND s.organization_id = c.target_org
           ) AS shipment_matches,
           (context_text IS NULL OR context_org IS NOT DISTINCT FROM target_org)
           AND (target_type <> 'provider' OR (
             (renderer OR public.outbound_provider_in_organization_v1(target_id, target_org))
             AND public.outbound_queue_webhook_matches_v1(c.id, c.workflow_run_step_id, c.receipt, c.target_org)
             AND EXISTS (SELECT FROM public.organizations o WHERE o.id = c.target_org)
           )) AS consistent
    FROM candidates c
  ), backfilled AS (
    UPDATE public.outbound_calls oc
    SET organization_id = c.target_org
    FROM checked c
    WHERE oc.id = c.id AND c.organization_id IS NULL AND c.target_org IS NOT NULL
      AND c.consistent AND c.shipment_matches AND c.renderer_consistent IS NOT FALSE
  )
  SELECT EXISTS (
    SELECT FROM checked c
    WHERE renderer_consistent IS FALSE
       OR (organization_id IS NOT NULL AND (organization_id IS DISTINCT FROM target_org OR NOT shipment_matches))
       OR (target_org IS NOT NULL AND (NOT consistent OR (NOT shipment_matches AND EXISTS (
         SELECT FROM public.shipments s WHERE s.id = c.shipment_id
       ))))
  ) INTO v_conflict;

  IF v_conflict THEN
    RAISE EXCEPTION 'outbound_calls: conflicting historical tenant relationships'
      USING ERRCODE = '23514';
  END IF;

  UPDATE public.webhook_inbox wi
  SET organization_id = ws.organization_id
  FROM public.webhook_sources ws
  WHERE wi.webhook_source_id = ws.id
    AND wi.organization_id IS NULL AND ws.organization_id IS NOT NULL;

  IF EXISTS (
    SELECT FROM public.webhook_inbox wi
    LEFT JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id
    WHERE wi.organization_id IS DISTINCT FROM ws.organization_id
  ) THEN
    RAISE EXCEPTION 'webhook_inbox: conflicting historical tenant relationships'
      USING ERRCODE = '23514';
  END IF;
END;
$backfill$;

-- Install the write guard after the compatibility backfill. Every subsequent
-- update is checked, including status, lease, payload, and processing fields.
-- Run after the fill_step_from_context and require_step triggers.
CREATE TRIGGER trg_outbound_calls_tenant
  BEFORE INSERT OR UPDATE
  ON public.outbound_calls
  FOR EACH ROW
  EXECUTE FUNCTION public.materialize_outbound_call_organization_v1();

CREATE TRIGGER a000_materialize_organization_id
  BEFORE INSERT OR UPDATE
  ON public.webhook_inbox
  FOR EACH ROW
  EXECUTE FUNCTION public.materialize_webhook_inbox_organization_v1();

CREATE INDEX IF NOT EXISTS outbound_calls_tenant_queue_idx
  ON public.outbound_calls (organization_id, status, scheduled_at, priority DESC);

CREATE INDEX IF NOT EXISTS webhook_inbox_tenant_queue_idx
  ON public.webhook_inbox (organization_id, processing_status, created_at, id);

COMMENT ON COLUMN public.outbound_calls.organization_id IS
  'Materialized tenant scope, resolved from target and shipment relationships.';
COMMENT ON COLUMN public.webhook_inbox.organization_id IS
  'Materialized tenant scope, resolved from webhook_sources.organization_id.';

COMMIT;
