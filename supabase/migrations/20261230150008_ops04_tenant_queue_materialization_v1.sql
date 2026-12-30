-- Migration: OPS-04 tenant-aware outbound and webhook queues
-- Purpose: materialize and validate organization_id on asynchronous queue rows.
-- Append-only migration. Existing rows are backfilled through the same write guards.

BEGIN;

ALTER TABLE public.outbound_calls
  ADD COLUMN IF NOT EXISTS organization_id UUID;

ALTER TABLE public.webhook_inbox
  ADD COLUMN IF NOT EXISTS organization_id UUID;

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
  v_shipment_org UUID;
  v_expected_org UUID;
  v_candidate_count INTEGER;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.organization_id IS NULL THEN
    RAISE EXCEPTION 'outbound_calls: unresolved historical row cannot be modified %', OLD.id
      USING ERRCODE = '23503';
  END IF;

  IF TG_OP = 'UPDATE'
     AND NEW.target_type IS NOT DISTINCT FROM OLD.target_type
     AND NEW.target_id IS NOT DISTINCT FROM OLD.target_id
     AND NEW.shipment_id IS NOT DISTINCT FROM OLD.shipment_id
     AND NEW.context IS NOT DISTINCT FROM OLD.context
     AND NEW.organization_id IS NOT DISTINCT FROM OLD.organization_id THEN
    RETURN NEW;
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

  CASE NEW.target_type
    WHEN 'organization' THEN
      SELECT o.id INTO v_target_org
      FROM public.organizations o
      WHERE o.id = NEW.target_id;
    WHEN 'provider' THEN
      SELECT p.organization_id INTO v_target_org
      FROM public.providers p
      WHERE p.id = NEW.target_id;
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

  IF NEW.target_id IS NULL OR v_target_org IS NULL THEN
    RAISE EXCEPTION 'outbound_calls: unable to resolve organization_id for target_type=% target_id=%',
      NEW.target_type, NEW.target_id
      USING ERRCODE = '23503';
  END IF;

  IF NEW.shipment_id IS NOT NULL THEN
    SELECT s.organization_id INTO v_shipment_org
    FROM public.shipments s
    WHERE s.id = NEW.shipment_id;

    IF v_shipment_org IS NULL THEN
      RAISE EXCEPTION 'outbound_calls: unknown shipment_id %', NEW.shipment_id
        USING ERRCODE = '23503';
    END IF;
  END IF;

  SELECT COUNT(DISTINCT candidate.organization_id)
    INTO v_candidate_count
  FROM (
    VALUES (v_context_org), (v_target_org), (v_shipment_org)
  ) AS candidate(organization_id)
  WHERE candidate.organization_id IS NOT NULL;

  IF v_candidate_count <> 1 THEN
    RAISE EXCEPTION 'outbound_calls: tenant relationship mismatch for %', NEW.id
      USING ERRCODE = '23514';
  END IF;

  SELECT candidate.organization_id
    INTO v_expected_org
  FROM (
    VALUES (v_context_org), (v_target_org), (v_shipment_org)
  ) AS candidate(organization_id)
  WHERE candidate.organization_id IS NOT NULL
  LIMIT 1;

  IF NEW.organization_id IS NOT NULL
     AND NEW.organization_id IS DISTINCT FROM v_expected_org THEN
    RAISE EXCEPTION 'outbound_calls: organization_id % does not match resolved tenant %',
      NEW.organization_id, v_expected_org
      USING ERRCODE = '23514';
  END IF;

  NEW.organization_id := v_expected_org;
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

  IF TG_OP = 'UPDATE'
     AND NEW.webhook_source_id IS NOT DISTINCT FROM OLD.webhook_source_id
     AND NEW.organization_id IS NOT DISTINCT FROM OLD.organization_id THEN
    RETURN NEW;
  END IF;

  SELECT ws.organization_id INTO v_source_org
  FROM public.webhook_sources ws
  WHERE ws.id = NEW.webhook_source_id;

  IF v_source_org IS NULL THEN
    RAISE EXCEPTION 'webhook_inbox: unable to resolve organization_id for webhook_source_id=%',
      NEW.webhook_source_id
      USING ERRCODE = '23503';
  END IF;

  IF NEW.organization_id IS NOT NULL
     AND NEW.organization_id IS DISTINCT FROM v_source_org THEN
    RAISE EXCEPTION 'webhook_inbox: organization_id % does not match webhook source tenant %',
      NEW.organization_id, v_source_org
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

-- Replay the trigger only for rows whose complete relationship graph is
-- resolvable and internally consistent. Legacy rows with deleted or unknown
-- targets stay untouched so this additive rollout never destroys queue history.
WITH candidates AS MATERIALIZED (
  SELECT
    oc.id,
    oc.shipment_id,
    NULLIF(BTRIM(oc.context ->> 'organization_id'), '') AS context_text,
    public.mapping_studio_try_uuid_v1(oc.context ->> 'organization_id') AS context_org,
    CASE oc.target_type
      WHEN 'organization' THEN organization_target.id
      WHEN 'provider' THEN provider_target.organization_id
      WHEN 'client' THEN client_target.organization_id
      WHEN 'recipient' THEN recipient_target.organization_id
      ELSE NULL
    END AS target_org,
    shipment_target.organization_id AS shipment_org
  FROM public.outbound_calls oc
  LEFT JOIN public.organizations organization_target
    ON oc.target_type = 'organization' AND organization_target.id = oc.target_id
  LEFT JOIN public.providers provider_target
    ON oc.target_type = 'provider' AND provider_target.id = oc.target_id
  LEFT JOIN public.clients client_target
    ON oc.target_type = 'client' AND client_target.id = oc.target_id
  LEFT JOIN public.recipients recipient_target
    ON oc.target_type = 'recipient' AND recipient_target.id = oc.target_id
  LEFT JOIN public.shipments shipment_target
    ON shipment_target.id = oc.shipment_id
  WHERE oc.organization_id IS NULL
), eligible AS (
  SELECT c.*
  FROM candidates c
  WHERE c.target_org IS NOT NULL
    AND (c.shipment_id IS NULL OR c.shipment_org IS NOT NULL)
    AND (
      c.context_text IS NULL
      OR (
        c.context_org IS NOT NULL
        AND EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = c.context_org)
      )
    )
    AND (
      SELECT COUNT(DISTINCT candidate.organization_id)
      FROM (
        VALUES (c.context_org), (c.target_org), (c.shipment_org)
      ) AS candidate(organization_id)
      WHERE candidate.organization_id IS NOT NULL
    ) = 1
)
UPDATE public.outbound_calls oc
SET organization_id = COALESCE(eligible.context_org, eligible.target_org, eligible.shipment_org)
FROM eligible
WHERE oc.id = eligible.id;

UPDATE public.webhook_inbox wi
SET organization_id = ws.organization_id
FROM public.webhook_sources ws
WHERE wi.webhook_source_id = ws.id
  AND wi.organization_id IS NULL
  AND ws.organization_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.outbound_calls oc
    JOIN public.organizations organization_target
      ON oc.target_type = 'organization' AND organization_target.id = oc.target_id
    WHERE oc.organization_id IS NULL
  ) THEN
    RAISE EXCEPTION 'outbound_calls: resolvable organization targets were not backfilled';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.webhook_inbox wi
    JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id
    WHERE wi.organization_id IS NULL AND ws.organization_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'webhook_inbox: resolvable webhook sources were not backfilled';
  END IF;
END;
$$;

-- Install the write guard after the compatibility backfill. Every subsequent
-- update is checked, including status, lease, payload, and processing fields.
CREATE TRIGGER a000_materialize_organization_id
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
