BEGIN;
SET LOCAL lock_timeout = '30s';

-- Both cash-drop RPCs use the same payment lineage and currency buckets.
CREATE OR REPLACE FUNCTION public.fieldops_cash_drop_route_totals_v1(
  p_organization_id UUID,
  p_route_run_id UUID
)
RETURNS TABLE (currency TEXT, collected_amount NUMERIC)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  WITH stop_base AS (
    SELECT
      UPPER(COALESCE(
        NULLIF(btrim(latest_action.payment_currency), ''),
        NULLIF(btrim(latest_action.action_data #>> '{delivery_completion,payment_collection,currency}'), ''),
        NULLIF(btrim(latest_action.action_data #>> '{task_event_payload,delivery_completion,payment_collection,currency}'), ''),
        NULLIF(btrim(s.cod_currency), ''),
        'SAR'
      )) AS currency,
      s.cod_amount,
      CASE
        WHEN latest_action.payment_collected_amount IS NOT NULL THEN latest_action.payment_collected_amount
        WHEN COALESCE(latest_action.action_data #>> '{delivery_completion,payment_collection,collected_amount}', '') ~ '^-?[0-9]+([.][0-9]+)?$'
          THEN (latest_action.action_data #>> '{delivery_completion,payment_collection,collected_amount}')::numeric
        WHEN COALESCE(latest_action.action_data #>> '{task_event_payload,delivery_completion,payment_collection,collected_amount}', '') ~ '^-?[0-9]+([.][0-9]+)?$'
          THEN (latest_action.action_data #>> '{task_event_payload,delivery_completion,payment_collection,collected_amount}')::numeric
        ELSE 0
      END AS collected_amount
    FROM public.route_stops rs
    JOIN public.shipments s
      ON s.id = rs.shipment_id
     AND s.organization_id = rs.organization_id
     AND s.client_id = rs.client_id
    LEFT JOIN LATERAL (
      SELECT sa.payment_collected_amount, sa.payment_currency, sa.action_data
      FROM public.shipment_actions sa
      WHERE sa.organization_id = rs.organization_id
        AND sa.client_id = rs.client_id
        AND sa.shipment_id = rs.shipment_id
        AND sa.action_data->>'route_stop_id' = rs.id::text
      ORDER BY sa.timestamp DESC, sa.created_at DESC, sa.id DESC
      LIMIT 1
    ) latest_action ON TRUE
    WHERE rs.organization_id = p_organization_id
      AND rs.route_run_id = p_route_run_id
  )
  SELECT stop_base.currency, SUM(stop_base.collected_amount)
  FROM stop_base
  WHERE stop_base.cod_amount > 0 OR stop_base.collected_amount <> 0
  GROUP BY stop_base.currency;
$$;

COMMENT ON FUNCTION public.fieldops_cash_drop_route_totals_v1(UUID, UUID) IS
  'Groups route COD collections by currency for the cash-drop signer and resolver.';
REVOKE ALL ON FUNCTION public.fieldops_cash_drop_route_totals_v1(UUID, UUID)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.sign_fieldops_cash_drop_v2(
  p_expected_amount INT,
  p_actual_amount INT,
  p_currency TEXT,
  p_route_run_id UUID,
  p_supervisor_name TEXT,
  p_photo_id UUID,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_currency TEXT := upper(btrim(p_currency));
  v_currency_matches BOOLEAN;
  v_decision_id UUID;
  v_existing_inputs JSONB;
  v_variance INT;
  v_supervisor TEXT := NULLIF(btrim(p_supervisor_name), '');
  v_photo_storage_key TEXT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v2 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v2 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF p_idempotency_key IS NULL OR p_expected_amount IS NULL OR p_actual_amount IS NULL
     OR p_expected_amount < 0 OR p_actual_amount < 0 THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v2 requires a key and non-negative amounts' USING ERRCODE = '22023';
  END IF;

  v_variance := p_actual_amount - p_expected_amount;
  PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text || ':fieldops_cash_drop:' || p_idempotency_key::text, 0));
  v_decision_id := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_cash_drop', p_idempotency_key);
  IF v_decision_id IS NOT NULL THEN
    SELECT dl.decision_inputs INTO v_existing_inputs
    FROM public.decision_log dl
    WHERE dl.organization_id = v_org AND dl.id = v_decision_id;

    IF v_existing_inputs->>'actor_user_id' IS DISTINCT FROM v_user_id::text
       OR v_existing_inputs->>'currency' IS DISTINCT FROM v_currency
       OR v_existing_inputs->>'route_run_id' IS DISTINCT FROM p_route_run_id::text
       OR v_existing_inputs->>'expected_sar' IS DISTINCT FROM p_expected_amount::text
       OR v_existing_inputs->>'actual_sar' IS DISTINCT FROM p_actual_amount::text
       OR v_existing_inputs->>'supervisor_name' IS DISTINCT FROM v_supervisor
       OR v_existing_inputs->>'photo_id' IS DISTINCT FROM p_photo_id::text THEN
      RAISE EXCEPTION 'cash_drop_idempotency_conflict' USING ERRCODE = '22023';
    END IF;

    RETURN jsonb_build_object(
      'decision_log_id', v_decision_id, 'ok', TRUE, 'state', 'replayed',
      'currency', v_currency, 'variance_amount', v_variance
    );
  END IF;

  IF v_currency IS NULL OR v_currency !~ '^[A-Z]{3}$' OR NOT EXISTS (
    SELECT 1
    FROM public.resolve_settings_row_from_policy_context_v1(
      'currency_precision_policy', jsonb_build_object('organization_id', v_org)
    ) AS policy
    WHERE policy.value #>> ARRAY['currencies', v_currency, 'code'] = v_currency
  ) THEN
    RAISE EXCEPTION 'cash_drop_currency_invalid' USING ERRCODE = '22023';
  END IF;

  IF p_route_run_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.route_runs rr
    WHERE rr.id = p_route_run_id AND rr.organization_id = v_org AND rr.driver_user_id = v_user_id
  ) THEN
    RAISE EXCEPTION 'cash_drop_route_unavailable' USING ERRCODE = '42501';
  END IF;
  IF p_route_run_id IS NULL AND EXISTS (
    SELECT 1 FROM public.route_runs rr
    WHERE rr.organization_id = v_org AND rr.driver_user_id = v_user_id
      AND rr.status IN ('in_progress', 'active', 'planned')
  ) THEN
    RAISE EXCEPTION 'cash_drop_route_required' USING ERRCODE = '22023';
  END IF;

  SELECT bool_or(totals.currency = v_currency) INTO v_currency_matches
  FROM public.fieldops_cash_drop_route_totals_v1(v_org, p_route_run_id) totals;

  IF v_currency_matches IS NULL THEN
    SELECT upper(btrim(policy.value->>'iso_code')) = v_currency INTO v_currency_matches
    FROM public.resolve_settings_row_from_policy_context_v1(
      'tenant_currency', jsonb_build_object('organization_id', v_org)
    ) AS policy;
  END IF;
  IF v_currency_matches IS NOT TRUE THEN
    RAISE EXCEPTION 'cash_drop_currency_mismatch' USING ERRCODE = '22023';
  END IF;

  IF v_variance <> 0 THEN
    IF v_supervisor IS NULL OR p_photo_id IS NULL THEN
      RAISE EXCEPTION 'sign_fieldops_cash_drop_v2: variance % requires supervisor_name + photo_id', v_variance
        USING ERRCODE = '22023';
    END IF;

    SELECT a.storage_key INTO v_photo_storage_key
    FROM public.artifacts a
    WHERE a.id = p_photo_id
      AND a.organization_id = v_org
      AND a.storage_bucket = 'fieldops-evidence'
      AND a.storage_key LIKE (v_org::text || '/cash-drop/%')
      AND a.source_system = 'fieldops_mobile_v2'
      AND a.metadata->>'artifact_kind' = 'cash_drop_envelope';

    IF v_photo_storage_key IS NULL THEN
      RAISE EXCEPTION 'sign_fieldops_cash_drop_v2: variance % requires current-tenant registered cash-drop photo artifact', v_variance
        USING ERRCODE = '22023';
    END IF;
  END IF;

  v_decision_id := public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'fieldops_cash_drop',
    p_resource_type := 'cash_drop',
    p_resource_id := p_idempotency_key,
    p_decision_point := 'sign_cash_drop',
    p_decision_outcome := CASE WHEN v_variance = 0 THEN 'balanced' ELSE 'variance' END,
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id := p_idempotency_key,
    -- Existing readers use the legacy keys. The row's currency gives their unit.
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'expected_sar', p_expected_amount,
      'actual_sar', p_actual_amount,
      'variance_sar', v_variance,
      'currency', v_currency,
      'route_run_id', p_route_run_id,
      'supervisor_name', v_supervisor,
      'photo_id', p_photo_id,
      'photo_storage_key', v_photo_storage_key,
      'actor_user_id', v_user_id
    )),
    p_decision_reason := NULL,
    p_settings_resolution_id := NULL
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', CASE WHEN v_variance = 0 THEN 'balanced' ELSE 'variance' END,
    'currency', v_currency,
    'variance_amount', v_variance
  );
END;
$$;

COMMENT ON FUNCTION public.sign_fieldops_cash_drop_v2(INT, INT, TEXT, UUID, TEXT, UUID, UUID) IS
  'Records a currency-bound cash handover for the FieldOps API signer.';
REVOKE ALL ON FUNCTION public.sign_fieldops_cash_drop_v2(INT, INT, TEXT, UUID, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sign_fieldops_cash_drop_v2(INT, INT, TEXT, UUID, TEXT, UUID, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.sign_fieldops_cash_drop_v2(
  p_expected_amount INT,
  p_actual_amount INT,
  p_currency TEXT,
  p_route_run_id UUID,
  p_supervisor_name TEXT,
  p_photo_id UUID,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  SELECT public.sign_fieldops_cash_drop_v2(
    p_expected_amount, p_actual_amount, p_currency, p_route_run_id, p_supervisor_name, p_photo_id, p_idempotency_key
  );
$$;

COMMENT ON FUNCTION api.sign_fieldops_cash_drop_v2(INT, INT, TEXT, UUID, TEXT, UUID, UUID) IS
  'Exposes currency-bound cash handovers to FieldOps and its offline replay.';
REVOKE ALL ON FUNCTION api.sign_fieldops_cash_drop_v2(INT, INT, TEXT, UUID, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.sign_fieldops_cash_drop_v2(INT, INT, TEXT, UUID, TEXT, UUID, UUID) TO authenticated, service_role;

-- Apply only the COD total and latest-drop changes to the installed resolver.
-- Require the exact old fragments so an intervening resolver edit cannot be lost.
DO $migration$
DECLARE
  v_definition TEXT := pg_get_functiondef('public.resolve_fieldops_cash_drop_v1(text,jsonb)'::regprocedure);
  v_old_route TEXT := $old_route$  IF v_route_run_id IS NOT NULL THEN
    WITH stop_base AS (
      SELECT
        CASE
          WHEN latest_action.payment_collected_amount IS NOT NULL THEN latest_action.payment_collected_amount
          WHEN COALESCE(latest_action.action_data #>> '{delivery_completion,payment_collection,collected_amount}', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
            THEN (latest_action.action_data #>> '{delivery_completion,payment_collection,collected_amount}')::numeric
          WHEN COALESCE(latest_action.action_data #>> '{task_event_payload,delivery_completion,payment_collection,collected_amount}', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
            THEN (latest_action.action_data #>> '{task_event_payload,delivery_completion,payment_collection,collected_amount}')::numeric
          ELSE 0
        END AS collected_amount
      FROM public.route_stops rs
      JOIN public.shipments s
        ON s.id = rs.shipment_id
       AND s.organization_id = rs.organization_id
       AND s.client_id = rs.client_id
      LEFT JOIN LATERAL (
        SELECT
          sa.payment_collected_amount,
          sa.action_data
        FROM public.shipment_actions sa
        WHERE sa.organization_id = rs.organization_id
          AND sa.client_id = rs.client_id
          AND sa.shipment_id = rs.shipment_id
          AND sa.action_data->>'route_stop_id' = rs.id::text
        ORDER BY sa.timestamp DESC, sa.created_at DESC, sa.id DESC
        LIMIT 1
      ) latest_action ON TRUE
      WHERE rs.organization_id = v_org
        AND rs.route_run_id = v_route_run_id
    )
    SELECT COALESCE(SUM(collected_amount), 0)
      INTO v_route_expected
      FROM stop_base;

    IF v_route_expected > 0 THEN
      v_expected_sar := round(v_route_expected)::int;
    END IF;
  END IF;$old_route$;
  v_new_route TEXT := $new_route$  IF v_route_run_id IS NOT NULL THEN
    SELECT CASE WHEN count(*) = 1 THEN min(collected_amount) ELSE 0 END
      INTO v_route_expected
    FROM public.fieldops_cash_drop_route_totals_v1(v_org, v_route_run_id);

    IF v_route_expected > 0 THEN
      v_expected_sar := round(v_route_expected)::int;
    END IF;
  END IF;$new_route$;
  v_old_latest TEXT := $old_latest$           'state', dl.decision_outcome,$old_latest$;
BEGIN
  IF strpos(v_definition, v_old_route) = 0 OR strpos(v_definition, v_old_latest) = 0 THEN
    RAISE EXCEPTION 'Unexpected cash-drop resolver definition';
  END IF;
  v_definition := replace(v_definition, v_old_route, v_new_route);
  v_definition := replace(v_definition, v_old_latest, v_old_latest ||
    $currency$
           'currency', COALESCE(dl.decision_inputs->>'currency', 'SAR'),$currency$);
  EXECUTE v_definition;
END
$migration$;

REVOKE ALL ON FUNCTION public.resolve_fieldops_cash_drop_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_cash_drop_v1(TEXT, JSONB) TO authenticated, service_role;

COMMIT;
