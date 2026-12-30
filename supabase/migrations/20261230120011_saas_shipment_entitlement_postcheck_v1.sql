-- BILL-01/BILL-10: make shipment post-meter validation explicit.
-- Pre-write checks reserve the requested quantity. Post-meter checks validate the
-- committed counter without adding the same quantity a second time.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.saas_operation_entitlement_v1(
  p_organization_id UUID,
  p_operation_key TEXT,
  p_quantity NUMERIC,
  p_validation_phase TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_operation TEXT := lower(NULLIF(btrim(COALESCE(p_operation_key, '')), ''));
  v_phase TEXT := lower(NULLIF(btrim(COALESCE(p_validation_phase, '')), ''));
  v_row public.saas_operation_entitlements%ROWTYPE;
  v_sub RECORD;
  v_check JSONB;
  v_status TEXT := 'none';
  v_recovery BOOLEAN := FALSE;
BEGIN
  IF v_phase NOT IN ('pre_write', 'post_meter')
    OR p_organization_id IS NULL OR v_operation IS NULL OR p_quantity IS NULL
    OR p_quantity < 0
    OR (v_phase = 'pre_write' AND p_quantity = 0)
    OR (v_phase = 'post_meter' AND p_quantity <> 0) THEN
    RETURN jsonb_build_object('allowed', FALSE, 'reason', 'invalid_request',
      'code', 'billing_entitlement_invalid_request', 'validation_phase', v_phase);
  END IF;

  SELECT * INTO v_row
  FROM public.saas_operation_entitlements
  WHERE operation_key = v_operation AND is_active;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('allowed', FALSE, 'reason', 'unknown_operation',
      'code', 'billing_entitlement_unknown_operation', 'operation_key', v_operation,
      'validation_phase', v_phase);
  END IF;

  SELECT s.status, s.plan_version_id INTO v_sub
  FROM public.saas_subscriptions s
  WHERE s.organization_id = p_organization_id;
  IF FOUND THEN v_status := v_sub.status; END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.saas_billing_recovery_allowlist a
    WHERE a.operation_key = v_operation AND a.is_active
      AND v_status = ANY(a.allowed_standings)
  ) INTO v_recovery;

  IF v_status IN ('past_due', 'suspended') THEN
    IF v_recovery THEN
      RETURN jsonb_build_object('allowed', TRUE, 'reason', 'billing_recovery_allowlisted',
        'code', 'billing_recovery_allowed', 'operation_key', v_operation,
        'standing', v_status, 'recovery', TRUE, 'validation_phase', v_phase);
    END IF;
    RETURN jsonb_build_object('allowed', FALSE, 'reason', 'billing_recovery_required',
      'code', 'billing_entitlement_standing_denied', 'operation_key', v_operation,
      'standing', v_status, 'recovery', FALSE, 'validation_phase', v_phase);
  END IF;

  IF v_status IN ('canceled', 'unknown') THEN
    RETURN jsonb_build_object('allowed', FALSE, 'reason', 'subscription_inactive',
      'code', 'billing_entitlement_standing_denied', 'operation_key', v_operation,
      'standing', v_status, 'validation_phase', v_phase);
  END IF;

  IF v_row.entitlement_key IS NULL THEN
    RETURN jsonb_build_object('allowed', TRUE,
      'reason', CASE WHEN v_status = 'none' THEN 'no_subscription' ELSE 'billing_operation' END,
      'code', 'billing_entitlement_allowed', 'operation_key', v_operation,
      'standing', v_status, 'validation_phase', v_phase);
  END IF;

  v_check := public.check_plan_entitlement_v1(p_organization_id, v_row.entitlement_key, p_quantity);
  RETURN v_check || jsonb_build_object('operation_key', v_operation,
    'standing', v_status,
    'code', CASE WHEN (v_check->>'allowed')::boolean
      THEN 'billing_entitlement_allowed' ELSE 'billing_entitlement_limit_denied' END,
    'validation_phase', v_phase);
END;
$function$;

CREATE OR REPLACE FUNCTION public.saas_operation_entitlement_v1(
  p_organization_id UUID,
  p_operation_key TEXT,
  p_quantity NUMERIC DEFAULT 1
)
RETURNS JSONB
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.saas_operation_entitlement_v1($1, $2, $3, 'pre_write');
$function$;

CREATE OR REPLACE FUNCTION public.assert_saas_operation_entitlement_v1(
  p_organization_id UUID,
  p_operation_key TEXT,
  p_quantity NUMERIC DEFAULT 1
)
RETURNS VOID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_check JSONB := public.saas_operation_entitlement_v1(
    p_organization_id, p_operation_key, p_quantity);
BEGIN
  IF v_check->>'reason' = 'unknown_operation' THEN
    RAISE EXCEPTION 'billing_entitlement_unknown_operation'
      USING ERRCODE = '22023', DETAIL = v_check::text;
  END IF;
  IF COALESCE((v_check->>'allowed')::boolean, FALSE) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'billing_entitlement_denied'
      USING ERRCODE = 'P0001', DETAIL = v_check::text, HINT = 'billing_entitlement_denied';
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.assert_saas_operation_entitlement_post_meter_v1(
  p_organization_id UUID,
  p_operation_key TEXT
)
RETURNS VOID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_check JSONB := public.saas_operation_entitlement_v1(
    p_organization_id, p_operation_key, 0, 'post_meter');
BEGIN
  IF v_check->>'reason' = 'unknown_operation' THEN
    RAISE EXCEPTION 'billing_entitlement_unknown_operation'
      USING ERRCODE = '22023', DETAIL = v_check::text;
  END IF;
  IF COALESCE((v_check->>'allowed')::boolean, FALSE) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'billing_entitlement_denied'
      USING ERRCODE = 'P0001', DETAIL = v_check::text, HINT = 'billing_entitlement_denied';
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.saas_meter_shipments_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_row RECORD;
BEGIN
  FOR v_row IN
    SELECT organization_id, count(*) AS quantity
    FROM new_rows
    GROUP BY organization_id
    ORDER BY organization_id
  LOOP
    -- The ledger and counter update are one transaction. If the ledger partition
    -- is unavailable, fail closed and roll back the shipment instead of silently
    -- admitting an unmetered write.
    INSERT INTO public.usage_events (organization_id, metric_key, quantity, unit, occurred_at, metadata)
    VALUES (v_row.organization_id, 'shipments.created', v_row.quantity, 'count', now(),
      '{"source":"shipments"}');

    -- The usage-events AFTER trigger has already added this batch to the counter.
    -- This explicit post-meter phase validates the committed total with quantity 0.
    PERFORM public.assert_saas_operation_entitlement_post_meter_v1(
      v_row.organization_id, 'shipments.created');
  END LOOP;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.saas_operation_entitlement_v1(UUID, TEXT, NUMERIC, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.assert_saas_operation_entitlement_post_meter_v1(UUID, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.saas_operation_entitlement_v1(UUID, TEXT, NUMERIC, TEXT)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.assert_saas_operation_entitlement_post_meter_v1(UUID, TEXT)
  TO service_role;

COMMIT;
