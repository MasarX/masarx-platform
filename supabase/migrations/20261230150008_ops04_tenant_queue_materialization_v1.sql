-- Migration: OPS-04 tenant-aware outbound and webhook queues
-- Purpose: materialize and validate organization_id on asynchronous queue rows.
-- Append-only migration. Validate existing ownership before enabling the write guards.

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

  IF (v_context_org IS NOT NULL AND v_context_org <> v_target_org)
     OR (v_shipment_org IS NOT NULL AND v_shipment_org <> v_target_org)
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
  WITH candidates AS (
    SELECT oc.id, oc.organization_id, oc.shipment_id, s.organization_id AS shipment_org,
           NULLIF(btrim(oc.context ->> 'organization_id'), '') AS context_text,
           public.mapping_studio_try_uuid_v1(oc.context ->> 'organization_id') AS context_org,
           COALESCE(o.id, p.organization_id, c.organization_id, r.organization_id) AS target_org
    FROM public.outbound_calls oc
    LEFT JOIN public.organizations o ON oc.target_type = 'organization' AND o.id = oc.target_id
    LEFT JOIN public.providers p ON oc.target_type = 'provider' AND p.id = oc.target_id
    LEFT JOIN public.clients c ON oc.target_type = 'client' AND c.id = oc.target_id
    LEFT JOIN public.recipients r ON oc.target_type = 'recipient' AND r.id = oc.target_id
    LEFT JOIN public.shipments s ON s.id = oc.shipment_id
  ), checked AS MATERIALIZED (
    SELECT id, organization_id, target_org,
           target_org IS NOT NULL
           AND (shipment_id IS NULL OR shipment_org IS NOT DISTINCT FROM target_org)
           AND (context_text IS NULL OR context_org IS NOT DISTINCT FROM target_org) AS resolved
    FROM candidates
  ), backfilled AS (
    UPDATE public.outbound_calls oc
    SET organization_id = c.target_org
    FROM checked c
    WHERE oc.id = c.id AND c.organization_id IS NULL AND c.resolved
  )
  SELECT EXISTS (
    SELECT FROM checked
    WHERE (organization_id IS NOT NULL AND organization_id IS DISTINCT FROM target_org)
       OR (target_org IS NOT NULL AND NOT resolved)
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
