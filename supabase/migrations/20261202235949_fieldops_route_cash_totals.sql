BEGIN;
SET LOCAL lock_timeout = '30s';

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
      upper(COALESCE(
        NULLIF(btrim(latest_action.payment_currency), ''),
        NULLIF(btrim(latest_action.action_data #>> '{delivery_completion,payment_collection,currency}'), ''),
        NULLIF(btrim(latest_action.action_data #>> '{task_event_payload,payment_collection,currency}'), ''),
        NULLIF(btrim(latest_action.action_data #>> '{task_event_payload,delivery_completion,payment_collection,currency}'), ''),
        NULLIF(btrim(s.cod_currency), '')
      )) AS recorded_currency,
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
  ), stop_currency AS (
    SELECT CASE WHEN recorded_currency ~ '^[A-Z]{3}$' THEN recorded_currency END AS currency,
           cod_amount, collected_amount
    FROM stop_base
  )
  -- An expected-only currency is eligible for signing but contributes no collected total.
  SELECT stop_currency.currency,
         SUM(stop_currency.collected_amount) FILTER (WHERE stop_currency.collected_amount <> 0)
  FROM stop_currency
  WHERE stop_currency.collected_amount <> 0
     OR (stop_currency.cod_amount > 0 AND stop_currency.currency IS NOT NULL)
  GROUP BY stop_currency.currency;
$$;

COMMENT ON FUNCTION public.fieldops_cash_drop_route_totals_v1(UUID, UUID) IS
  'Groups recorded route collections, with a null currency for unattributed cash and a null amount for expected-only currencies.';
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
  v_has_unrecorded BOOLEAN;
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

  SELECT bool_or(totals.currency IS NULL), bool_or(totals.currency = v_currency)
    INTO v_has_unrecorded, v_currency_matches
  FROM public.fieldops_cash_drop_route_totals_v1(v_org, p_route_run_id) totals;

  IF v_has_unrecorded THEN
    RAISE EXCEPTION 'cash_drop_currency_not_recorded' USING ERRCODE = '22023';
  END IF;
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

REVOKE ALL ON FUNCTION public.sign_fieldops_cash_drop_v2(INT, INT, TEXT, UUID, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sign_fieldops_cash_drop_v2(INT, INT, TEXT, UUID, TEXT, UUID, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_cash_drop_v1(
  p_active_role TEXT DEFAULT 'driver',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_policy JSONB;
  v_safe TEXT;
  v_latest_drop JSONB := NULL;
  v_expected_sar INT := 0;
  v_requested_route_run_id UUID;
  v_route_run_id UUID;
  v_route_cash_totals JSONB := '[]'::jsonb;
  v_has_unrecorded BOOLEAN;
  v_route_expected NUMERIC := 0;
  v_tz TEXT := 'Asia/Riyadh';
  v_loc JSONB;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_cash_drop_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RETURN jsonb_build_object(
      'expected_sar', 0,
      'route_cash_totals', v_route_cash_totals,
      'safe_location', '-',
      'latest_drop', NULL
    );
  END IF;

  BEGIN
    SELECT policy.value INTO v_policy
    FROM public.resolve_settings_row_from_policy_context_v1(
      'mobile_cash_policy',
      jsonb_build_object('organization_id', v_org)
    ) AS policy;
  EXCEPTION WHEN OTHERS THEN
    v_policy := '{}'::jsonb;
  END;

  v_safe := COALESCE(v_policy->>'safe_location', 'Hub safe');

  IF COALESCE(v_policy->>'default_expected_sar', '') ~ '^[0-9]+$' THEN
    v_expected_sar := (v_policy->>'default_expected_sar')::int;
  END IF;

  BEGIN
    SELECT public.resolve_settings('localization_policy', 'tenant', v_org)
      INTO v_loc;
    IF v_loc IS NULL THEN
      SELECT public.resolve_settings('localization_policy', 'global', NULL)
        INTO v_loc;
    END IF;
    IF v_loc IS NOT NULL AND v_loc ? 'timezone' THEN
      v_tz := COALESCE(NULLIF(v_loc->>'timezone', ''), v_tz);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  BEGIN
    v_requested_route_run_id := NULLIF(p_context->>'route_run_id', '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    v_requested_route_run_id := NULL;
  END;

  IF v_requested_route_run_id IS NOT NULL THEN
    SELECT rr.id
      INTO v_route_run_id
      FROM public.route_runs rr
     WHERE rr.id = v_requested_route_run_id
       AND rr.organization_id = v_org
       AND rr.driver_user_id = v_user_id
     LIMIT 1;
  END IF;

  IF v_route_run_id IS NULL THEN
    SELECT rr.id
      INTO v_route_run_id
      FROM public.route_runs rr
     WHERE rr.organization_id = v_org
       AND rr.driver_user_id = v_user_id
       AND (
         rr.status IN ('in_progress', 'completed', 'planned', 'active')
         OR rr.planned_date = (now() AT TIME ZONE v_tz)::date
         OR rr.created_at::date = (now() AT TIME ZONE v_tz)::date
       )
     ORDER BY
       CASE rr.status
         WHEN 'in_progress' THEN 0
         WHEN 'active' THEN 1
         WHEN 'planned' THEN 2
         WHEN 'completed' THEN 3
         ELSE 4
       END,
       rr.updated_at DESC,
       rr.created_at DESC
     LIMIT 1;
  END IF;

  IF v_route_run_id IS NOT NULL THEN
    SELECT CASE WHEN count(*) = 1 THEN min(collected_amount) END,
           COALESCE(jsonb_agg(to_jsonb(totals) ORDER BY currency)
             FILTER (WHERE collected_amount IS NOT NULL), '[]'::jsonb),
           bool_or(currency IS NULL)
      INTO v_route_expected, v_route_cash_totals, v_has_unrecorded
    FROM public.fieldops_cash_drop_route_totals_v1(v_org, v_route_run_id) AS totals;

    IF v_has_unrecorded THEN
      v_expected_sar := 0;
    ELSIF v_route_expected > 0 THEN
      v_expected_sar := round(v_route_expected)::int;
    END IF;
  END IF;

  SELECT jsonb_build_object(
           'decision_log_id', dl.id,
           'state', dl.decision_outcome,
           'currency', COALESCE(dl.decision_inputs->>'currency', 'SAR'),
           'expected_sar', CASE
             WHEN COALESCE(dl.decision_inputs->>'expected_sar', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
               THEN round((dl.decision_inputs->>'expected_sar')::numeric)::int
             ELSE 0
           END,
           'actual_sar', CASE
             WHEN COALESCE(dl.decision_inputs->>'actual_sar', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
               THEN round((dl.decision_inputs->>'actual_sar')::numeric)::int
             ELSE 0
           END,
           'variance_sar', CASE
             WHEN COALESCE(dl.decision_inputs->>'variance_sar', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
               THEN round((dl.decision_inputs->>'variance_sar')::numeric)::int
             ELSE 0
           END,
           'supervisor_name', NULLIF(dl.decision_inputs->>'supervisor_name', ''),
           'photo_id', NULLIF(dl.decision_inputs->>'photo_id', ''),
           'photo_artifact_registered', photo.id IS NOT NULL,
           'photo_storage_key', photo.storage_key,
           'submitted_at', dl.timestamp
         )
    INTO v_latest_drop
    FROM public.decision_log dl
    LEFT JOIN LATERAL (
      SELECT a.id, a.storage_key
        FROM public.artifacts a
       WHERE a.organization_id = dl.organization_id
         AND a.storage_bucket = 'fieldops-evidence'
         AND a.id = CASE
           WHEN COALESCE(dl.decision_inputs->>'photo_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
             THEN (dl.decision_inputs->>'photo_id')::uuid
           ELSE NULL
         END
       LIMIT 1
    ) photo ON TRUE
   WHERE dl.organization_id = v_org
     AND dl.decision_category = 'fieldops_cash_drop'
     AND dl.performed_by_system = 'fieldops_mobile_v2'
     AND dl.decision_inputs->>'actor_user_id' = v_user_id::text
   ORDER BY dl.timestamp DESC, dl.id DESC
   LIMIT 1;

  RETURN jsonb_build_object(
    'expected_sar', v_expected_sar,
    'route_cash_totals', v_route_cash_totals,
    'safe_location', v_safe,
    'latest_drop', v_latest_drop
  );
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_fieldops_cash_drop_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_cash_drop_v1(TEXT, JSONB) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_eor_v1(
  p_active_role TEXT DEFAULT 'driver',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_requested_route_run_id UUID;
  v_route_run_id UUID;
  v_route_started_at TIMESTAMPTZ;
  v_route_label TEXT := '';
  v_delivered INT := 0;
  v_failed INT := 0;
  v_total INT := 0;
  v_open INT := 0;
  v_parcels_count INT := 0;
  v_cash_declared NUMERIC := 0;
  v_cash_counted NUMERIC := 0;
  v_route_cash_totals JSONB := '[]'::jsonb;
  v_has_unrecorded BOOLEAN;
  v_cash_by_currency JSONB := '[]'::jsonb;
  v_wallet_status TEXT := 'synced';
  v_tz TEXT := 'Asia/Riyadh';
  v_loc JSONB;
  v_cash_drop JSONB;
  v_legacy_cash_counted NUMERIC;
  v_last_recon JSONB;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_eor_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RETURN jsonb_build_object(
      'summary', jsonb_build_object('delivered', 0, 'failed', 0, 'total', 0),
      'checklist', '[]'::jsonb,
      'performance_note', NULL,
      'route_label', '',
      'recon', NULL,
      'last_recon', NULL
    );
  END IF;

  BEGIN
    SELECT public.resolve_settings('localization_policy', 'tenant', v_org)
    INTO v_loc;

    IF v_loc IS NULL THEN
      SELECT public.resolve_settings('localization_policy', 'global', NULL)
      INTO v_loc;
    END IF;

    IF v_loc IS NOT NULL AND (v_loc ? 'timezone') THEN
      v_tz := COALESCE(NULLIF(v_loc->>'timezone', ''), v_tz);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  BEGIN
    v_requested_route_run_id := NULLIF(p_context->>'route_run_id', '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    v_requested_route_run_id := NULL;
  END;

  IF v_requested_route_run_id IS NOT NULL THEN
    SELECT rr.id,
           COALESCE(rr.started_at, rr.created_at),
           'RT-' || left(rr.id::text, 8)
      INTO v_route_run_id, v_route_started_at, v_route_label
      FROM public.route_runs rr
     WHERE rr.id = v_requested_route_run_id
       AND rr.organization_id = v_org
       AND rr.driver_user_id = v_user_id
     LIMIT 1;
  END IF;

  IF v_route_run_id IS NULL THEN
    SELECT rr.id,
           COALESCE(rr.started_at, rr.created_at),
           'RT-' || left(rr.id::text, 8)
      INTO v_route_run_id, v_route_started_at, v_route_label
      FROM public.route_runs rr
     WHERE rr.organization_id = v_org
       AND rr.driver_user_id = v_user_id
       AND (
         rr.status IN ('in_progress', 'completed', 'planned', 'active')
         OR rr.planned_date = (now() AT TIME ZONE v_tz)::date
         OR rr.created_at::date = (now() AT TIME ZONE v_tz)::date
       )
     ORDER BY
       CASE rr.status
         WHEN 'in_progress' THEN 0
         WHEN 'active' THEN 1
         WHEN 'planned' THEN 2
         WHEN 'completed' THEN 3
         ELSE 4
       END,
       rr.updated_at DESC,
       rr.created_at DESC
     LIMIT 1;
  END IF;

  IF v_route_run_id IS NOT NULL THEN
    WITH stop_base AS (
      SELECT
        rs.id,
        rs.shipment_id,
        COALESCE(
          NULLIF(rs.metadata #>> '{execution,outcome}', ''),
          latest_action.route_stop_outcome,
          CASE
            WHEN latest_action.delivery_attempt_outcome = 'delivered' THEN 'done'
            WHEN latest_action.delivery_attempt_outcome IS NOT NULL THEN 'failed'
            ELSE NULL
          END,
          NULLIF(rs.metadata->>'status', ''),
          ''
        ) AS stop_status,
        GREATEST(
          COALESCE(NULLIF(s.box_count, 0), 0),
          (
            SELECT count(*)::int
              FROM public.shipment_boxes sb
             WHERE sb.shipment_id = rs.shipment_id
          ),
          1
        ) AS parcel_count
      FROM public.route_stops rs
      JOIN public.shipments s
        ON s.id = rs.shipment_id
       AND s.organization_id = rs.organization_id
       AND s.client_id = rs.client_id
      LEFT JOIN LATERAL (
        SELECT
          sa.route_stop_outcome,
          sa.delivery_attempt_outcome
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
    SELECT
      COALESCE(SUM(CASE WHEN lower(stop_status) IN ('done', 'delivered', 'completed') THEN 1 ELSE 0 END), 0)::int,
      COALESCE(SUM(CASE WHEN lower(stop_status) IN ('failed', 'partial', 'attempted', 'skipped') THEN 1 ELSE 0 END), 0)::int,
      count(*)::int,
      COALESCE(SUM(CASE WHEN lower(stop_status) NOT IN ('done', 'delivered', 'completed', 'failed', 'partial', 'attempted', 'skipped') THEN 1 ELSE 0 END), 0)::int,
      COALESCE(SUM(parcel_count), 0)::int
    INTO v_delivered, v_failed, v_total, v_open, v_parcels_count
    FROM stop_base;

    -- Keep the scalar for the previous FieldOps release.
    SELECT COALESCE(SUM(collected_amount), 0),
           COALESCE(jsonb_agg(to_jsonb(totals) ORDER BY currency), '[]'::jsonb),
           bool_or(currency IS NULL)
      INTO v_cash_declared, v_route_cash_totals, v_has_unrecorded
    FROM public.fieldops_cash_drop_route_totals_v1(v_org, v_route_run_id) AS totals
    WHERE collected_amount IS NOT NULL;

    -- The reconciliation contract uses null to prevent submission with missing currency.
    v_cash_by_currency := CASE WHEN v_has_unrecorded THEN NULL ELSE v_route_cash_totals END;

    SELECT dl.decision_inputs
      INTO v_cash_drop
      FROM public.decision_log dl
     WHERE dl.organization_id = v_org
       AND dl.decision_category = 'fieldops_cash_drop'
       AND dl.performed_by_system = 'fieldops_mobile_v2'
       AND dl.decision_inputs->>'actor_user_id' = v_user_id::text
       AND (dl.decision_inputs->>'route_run_id' IS NULL
            OR dl.decision_inputs->>'route_run_id' = v_route_run_id::text)
       AND dl.timestamp >= COALESCE(v_route_started_at, now() - interval '1 day')
     ORDER BY dl.timestamp DESC, dl.id DESC
     LIMIT 1;

    IF v_cash_drop IS NOT NULL THEN
      IF COALESCE(v_cash_drop->>'actual_sar', '') ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        v_cash_counted := (v_cash_drop->>'actual_sar')::numeric;
        IF NULLIF(btrim(v_cash_drop->>'currency'), '') IS NULL THEN
          v_legacy_cash_counted := v_cash_counted;
        END IF;
      ELSE
        v_cash_counted := v_cash_declared;
      END IF;
      IF COALESCE(v_cash_drop->>'variance_sar', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
         AND (v_cash_drop->>'variance_sar')::numeric <> 0 THEN
        v_wallet_status := 'stale';
      END IF;
    ELSE
      v_cash_counted := v_cash_declared;
    END IF;

    IF v_cash_by_currency IS NOT NULL AND v_cash_by_currency <> '[]'::jsonb THEN
      WITH tagged_drops AS (
        SELECT DISTINCT ON (upper(btrim(dl.decision_inputs->>'currency')))
               upper(btrim(dl.decision_inputs->>'currency')) AS currency,
               CASE WHEN COALESCE(dl.decision_inputs->>'actual_sar', '') ~ '^[0-9]+(\.[0-9]+)?$'
                    THEN (dl.decision_inputs->>'actual_sar')::numeric
               END AS counted
          FROM public.decision_log dl
         WHERE dl.organization_id = v_org
           AND dl.decision_category = 'fieldops_cash_drop'
           AND dl.performed_by_system = 'fieldops_mobile_v2'
           AND dl.decision_inputs->>'actor_user_id' = v_user_id::text
           AND dl.decision_inputs->>'route_run_id' = v_route_run_id::text
           AND dl.timestamp >= v_route_started_at
         ORDER BY upper(btrim(dl.decision_inputs->>'currency')), dl.timestamp DESC, dl.id DESC
      )
      SELECT jsonb_agg(
               jsonb_build_object(
                 'currency', totals.currency,
                 'declared', totals.collected_amount,
                 'counted', CASE
                   WHEN tagged_drops.currency IS NOT NULL THEN tagged_drops.counted
                   WHEN v_legacy_cash_counted IS NOT NULL AND jsonb_array_length(v_cash_by_currency) = 1
                     THEN v_legacy_cash_counted
                   WHEN v_cash_drop IS NULL THEN totals.collected_amount
                 END
               ) ORDER BY totals.currency
             )
        INTO v_cash_by_currency
        FROM jsonb_to_recordset(v_cash_by_currency) AS totals(currency TEXT, collected_amount NUMERIC)
        LEFT JOIN tagged_drops USING (currency);
    END IF;

    IF jsonb_array_length(v_cash_by_currency) = 1 THEN
      v_legacy_cash_counted := NULL;
    END IF;

    SELECT jsonb_build_object(
             'decision_log_id', dl.id,
             'state', dl.decision_outcome,
             'route_run_id', dl.decision_inputs->>'route_run_id',
             'parcels_count', CASE WHEN COALESCE(dl.decision_inputs->>'parcels_count', '') ~ '^-?[0-9]+$' THEN (dl.decision_inputs->>'parcels_count')::int ELSE 0 END,
             'mismatch_count', CASE WHEN COALESCE(dl.decision_inputs->>'mismatch_count', '') ~ '^-?[0-9]+$' THEN (dl.decision_inputs->>'mismatch_count')::int ELSE 0 END,
             'cash_declared', CASE WHEN COALESCE(dl.decision_inputs->>'cash_declared', '') ~ '^-?[0-9]+(\.[0-9]+)?$' THEN (dl.decision_inputs->>'cash_declared')::numeric ELSE 0 END,
             'cash_counted', CASE WHEN COALESCE(dl.decision_inputs->>'cash_counted', '') ~ '^-?[0-9]+(\.[0-9]+)?$' THEN (dl.decision_inputs->>'cash_counted')::numeric ELSE 0 END,
             'cash_variance', CASE WHEN COALESCE(dl.decision_inputs->>'cash_variance', '') ~ '^-?[0-9]+(\.[0-9]+)?$' THEN (dl.decision_inputs->>'cash_variance')::numeric ELSE 0 END,
             'wallet_status', COALESCE(dl.decision_inputs->>'wallet_status', 'synced'),
             'submitted_at', dl.timestamp
           ) || CASE WHEN dl.decision_inputs ? 'cash_by_currency'
                     THEN jsonb_build_object('cash_by_currency', dl.decision_inputs->'cash_by_currency')
                     ELSE '{}'::jsonb
                END
                  || jsonb_strip_nulls(jsonb_build_object('legacy_cash_counted', dl.decision_inputs->'legacy_cash_counted'))
      INTO v_last_recon
      FROM public.decision_log dl
     WHERE dl.organization_id = v_org
       AND dl.decision_category = 'fieldops_eod_recon'
       AND dl.performed_by_system = 'fieldops_mobile_v2'
       AND dl.decision_inputs->>'actor_user_id' = v_user_id::text
       AND dl.decision_inputs->>'route_run_id' = v_route_run_id::text
       AND dl.timestamp >= COALESCE(v_route_started_at, now() - interval '1 day')
     ORDER BY dl.timestamp DESC
     LIMIT 1;
  END IF;

  RETURN jsonb_build_object(
    'summary', jsonb_build_object(
      'delivered', v_delivered,
      'failed', v_failed,
      'total', v_total
    ),
    'checklist', jsonb_build_array(
      jsonb_build_object(
        'id','parcels',
        'icon','package',
        'label','Returned undelivered parcels',
        'sub', (v_failed + v_open)::text || ' parcels in vehicle'
      ),
      jsonb_build_object(
        'id','cash',
        'icon','cash',
        'label','Hand over COD cash',
        'sub', CASE
                 WHEN v_cash_by_currency IS NULL THEN v_cash_declared::text || ' collected'
                 WHEN v_cash_by_currency <> '[]'::jsonb THEN (
                   SELECT string_agg((bucket->>'declared') || ' ' || (bucket->>'currency'),
                                     ', ' ORDER BY bucket->>'currency') || ' collected'
                   FROM jsonb_array_elements(v_cash_by_currency) AS bucket
                 )
                 ELSE 'No COD collected'
               END
      ),
      jsonb_build_object('id','devices','icon','shield','label','Plug in handheld + scanner','sub','Battery report uploaded'),
      jsonb_build_object('id','sync','icon','cloud-up','label','Final sync','sub','Outbox check')
    ),
    'performance_note', NULL,
    'route_label', COALESCE(v_route_label, ''),
    'recon', CASE
      WHEN v_route_run_id IS NULL THEN NULL
      ELSE jsonb_build_object(
        'parcels_count', v_parcels_count,
        'mismatch_count', v_open,
        'cash_declared', v_cash_declared,
        'cash_counted', v_cash_counted,
        'route_cash_totals', v_route_cash_totals,
        'cash_by_currency', v_cash_by_currency,
        'wallet_status', v_wallet_status,
        'route_run_id', v_route_run_id
      ) || jsonb_strip_nulls(jsonb_build_object('legacy_cash_counted', v_legacy_cash_counted))
    END,
    'last_recon', v_last_recon
  );
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_fieldops_eor_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_eor_v1(TEXT, JSONB) TO authenticated, service_role;

COMMIT;
