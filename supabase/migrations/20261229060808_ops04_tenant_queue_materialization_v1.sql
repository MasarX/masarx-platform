-- Migration: OPS-04 tenant-aware outbound and webhook queues
-- Purpose: materialize and enforce organization_id on asynchronous queue rows.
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

REVOKE ALL ON FUNCTION public.materialize_outbound_call_organization_v1() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.materialize_webhook_inbox_organization_v1() FROM PUBLIC;

DROP TRIGGER IF EXISTS a000_materialize_organization_id ON public.outbound_calls;
CREATE TRIGGER a000_materialize_organization_id
  BEFORE INSERT OR UPDATE OF target_type, target_id, shipment_id, context, organization_id
  ON public.outbound_calls
  FOR EACH ROW
  EXECUTE FUNCTION public.materialize_outbound_call_organization_v1();

DROP TRIGGER IF EXISTS a000_materialize_organization_id ON public.webhook_inbox;
CREATE TRIGGER a000_materialize_organization_id
  BEFORE INSERT OR UPDATE OF webhook_source_id, organization_id
  ON public.webhook_inbox
  FOR EACH ROW
  EXECUTE FUNCTION public.materialize_webhook_inbox_organization_v1();

-- Replaying the trigger on every existing row gives the backfill the same
-- validation and tenant-consistency guarantees as all future writes.
UPDATE public.outbound_calls
SET organization_id = organization_id;

UPDATE public.webhook_inbox
SET organization_id = organization_id;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.outbound_calls WHERE organization_id IS NULL) THEN
    RAISE EXCEPTION 'outbound_calls: organization_id backfill left NULL rows';
  END IF;
  IF EXISTS (SELECT 1 FROM public.webhook_inbox WHERE organization_id IS NULL) THEN
    RAISE EXCEPTION 'webhook_inbox: organization_id backfill left NULL rows';
  END IF;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.outbound_calls'::regclass
      AND conname = 'outbound_calls_organization_fk'
  ) THEN
    ALTER TABLE public.outbound_calls
      ADD CONSTRAINT outbound_calls_organization_fk
      FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.webhook_inbox'::regclass
      AND conname = 'webhook_inbox_organization_fk'
  ) THEN
    ALTER TABLE public.webhook_inbox
      ADD CONSTRAINT webhook_inbox_organization_fk
      FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;
  END IF;
END;
$$;

ALTER TABLE public.outbound_calls
  ALTER COLUMN organization_id SET NOT NULL;

ALTER TABLE public.webhook_inbox
  ALTER COLUMN organization_id SET NOT NULL;

CREATE INDEX IF NOT EXISTS outbound_calls_tenant_queue_idx
  ON public.outbound_calls (organization_id, status, scheduled_at, priority DESC);

CREATE INDEX IF NOT EXISTS webhook_inbox_tenant_queue_idx
  ON public.webhook_inbox (organization_id, processing_status, created_at, id);

COMMENT ON COLUMN public.outbound_calls.organization_id IS
  'Materialized tenant scope, resolved from target and shipment relationships.';
COMMENT ON COLUMN public.webhook_inbox.organization_id IS
  'Materialized tenant scope, resolved from webhook_sources.organization_id.';

COMMIT;
