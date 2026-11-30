BEGIN;
SELECT pg_advisory_lock(hashtext('20261130200421_fieldops_eor_cash_by_currency'));
SET LOCAL lock_timeout = '30s';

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
  v_cash_by_currency JSONB := '[]'::jsonb;
  v_wallet_status TEXT := 'synced';
  v_tz TEXT := 'Asia/Riyadh';
  v_loc JSONB;
  v_cash_drop JSONB;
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
        CASE
          WHEN latest_action.payment_collected_amount IS NOT NULL THEN latest_action.payment_collected_amount
          WHEN COALESCE(latest_action.action_data #>> '{delivery_completion,payment_collection,collected_amount}', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
            THEN (latest_action.action_data #>> '{delivery_completion,payment_collection,collected_amount}')::numeric
          WHEN COALESCE(latest_action.action_data #>> '{task_event_payload,delivery_completion,payment_collection,collected_amount}', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
            THEN (latest_action.action_data #>> '{task_event_payload,delivery_completion,payment_collection,collected_amount}')::numeric
          ELSE 0
        END AS collected_amount,
        CASE WHEN upper(latest_action.payment_currency) ~ '^[A-Z]{3}$'
          THEN upper(latest_action.payment_currency)
        END AS currency,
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
          sa.delivery_attempt_outcome,
          sa.payment_collected_amount,
          sa.payment_currency,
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
    ), currency_totals AS (
      SELECT currency, SUM(collected_amount) AS declared
      FROM stop_base
      WHERE collected_amount <> 0
      GROUP BY currency
    )
    SELECT
      COALESCE(SUM(CASE WHEN lower(stop_status) IN ('done', 'delivered', 'completed') THEN 1 ELSE 0 END), 0)::int,
      COALESCE(SUM(CASE WHEN lower(stop_status) IN ('failed', 'partial', 'attempted', 'skipped') THEN 1 ELSE 0 END), 0)::int,
      count(*)::int,
      COALESCE(SUM(CASE WHEN lower(stop_status) NOT IN ('done', 'delivered', 'completed', 'failed', 'partial', 'attempted', 'skipped') THEN 1 ELSE 0 END), 0)::int,
      COALESCE(SUM(parcel_count), 0)::int,
      -- The scalar remains only for the previous FieldOps release.
      COALESCE(SUM(collected_amount), 0),
      (SELECT CASE WHEN bool_or(currency IS NULL) THEN NULL
                   ELSE COALESCE(jsonb_agg(to_jsonb(currency_totals) ORDER BY currency), '[]'::jsonb)
              END
       FROM currency_totals)
    INTO v_delivered, v_failed, v_total, v_open, v_parcels_count, v_cash_declared, v_cash_by_currency
    FROM stop_base;

    SELECT dl.decision_inputs
      INTO v_cash_drop
      FROM public.decision_log dl
     WHERE dl.organization_id = v_org
       AND dl.decision_category = 'fieldops_cash_drop'
       AND dl.performed_by_system = 'fieldops_mobile_v2'
       AND dl.decision_inputs->>'actor_user_id' = v_user_id::text
       AND dl.timestamp >= COALESCE(v_route_started_at, now() - interval '1 day')
     ORDER BY dl.timestamp DESC
     LIMIT 1;

    IF v_cash_drop IS NOT NULL THEN
      IF COALESCE(v_cash_drop->>'actual_sar', '') ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        v_cash_counted := (v_cash_drop->>'actual_sar')::numeric;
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
                 'declared', totals.declared,
                 'counted', CASE
                   WHEN tagged_drops.currency IS NOT NULL THEN tagged_drops.counted
                   -- Legacy handovers cannot be attributed to any currency.
                   WHEN v_cash_drop IS NOT NULL AND NULLIF(v_cash_drop->>'currency', '') IS NULL THEN NULL
                   ELSE totals.declared
                 END
               ) ORDER BY totals.currency
             )
        INTO v_cash_by_currency
        FROM jsonb_to_recordset(v_cash_by_currency) AS totals(currency TEXT, declared NUMERIC)
        LEFT JOIN tagged_drops USING (currency);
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
                 WHEN v_cash_by_currency IS NULL THEN 'COD currency unavailable'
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
        'cash_by_currency', v_cash_by_currency,
        'wallet_status', v_wallet_status,
        'route_run_id', v_route_run_id
      )
    END,
    'last_recon', v_last_recon
  );
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_fieldops_eor_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_eor_v1(TEXT, JSONB) TO authenticated, service_role;

COMMENT ON FUNCTION public.resolve_fieldops_eor_v1(TEXT, JSONB) IS
  'Mobile V2 end-of-route hand-back envelope. Resolves tenant timezone, route-scoped summary, COD/EOD reconciliation inputs, and latest EOD decision-log readback without fixture fallback.';

CREATE OR REPLACE FUNCTION public.fieldops_eod_recon_write_v1(
  p_parcels_count INT,
  p_mismatch_count INT,
  p_cash_declared NUMERIC,
  p_cash_counted NUMERIC,
  p_wallet_status TEXT,
  p_idempotency_key UUID,
  p_route_run_id UUID,
  p_cash_by_currency JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id     UUID := auth.uid();
  v_org         UUID;
  v_wallet      TEXT := lower(btrim(COALESCE(p_wallet_status, '')));
  v_existing    UUID;
  v_decision_id UUID;
  v_declared    NUMERIC := p_cash_declared;
  v_counted     NUMERIC := p_cash_counted;
  v_cash        JSONB;
  v_variance    NUMERIC;
  v_has_variance BOOLEAN;
  v_outcome     TEXT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v1 requires organization context' USING ERRCODE = '42501';
  END IF;

  IF p_route_run_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v1 requires route_run_id' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM public.route_runs rr
     WHERE rr.id = p_route_run_id
       AND rr.organization_id = v_org
       AND rr.driver_user_id = v_user_id
  ) THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v1 route_run_id is not visible to caller' USING ERRCODE = '42501';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF p_parcels_count IS NULL OR p_parcels_count < 0 THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v1: parcels_count must be >= 0' USING ERRCODE = '22023';
  END IF;
  IF p_mismatch_count IS NULL OR p_mismatch_count < 0 THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v1: mismatch_count must be >= 0' USING ERRCODE = '22023';
  END IF;
  IF p_cash_by_currency IS NULL AND (p_cash_declared IS NULL OR p_cash_declared < 0) THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v1: cash_declared must be >= 0' USING ERRCODE = '22023';
  END IF;
  IF p_cash_by_currency IS NULL AND (p_cash_counted IS NULL OR p_cash_counted < 0) THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v1: cash_counted must be >= 0' USING ERRCODE = '22023';
  END IF;
  IF v_wallet NOT IN ('synced', 'stale', 'offline') THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v1: invalid wallet_status %', p_wallet_status USING ERRCODE = '22023';
  END IF;

  IF p_cash_by_currency IS NOT NULL THEN
    IF jsonb_typeof(p_cash_by_currency) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'submit_fieldops_eod_recon_v2: cash_by_currency must be an array' USING ERRCODE = '22023';
    END IF;

    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_cash_by_currency) AS bucket
      WHERE COALESCE(bucket->>'currency', '') !~ '^[A-Z]{3}$'
         OR jsonb_typeof(bucket->'declared') IS DISTINCT FROM 'number'
         OR COALESCE(jsonb_typeof(bucket->'counted'), '') NOT IN ('number', 'null')
    ) THEN
      RAISE EXCEPTION 'submit_fieldops_eod_recon_v2: invalid cash currency entry' USING ERRCODE = '22023';
    END IF;

    IF EXISTS (
      SELECT 1 FROM jsonb_to_recordset(p_cash_by_currency) AS entry(currency TEXT, declared NUMERIC, counted NUMERIC)
      GROUP BY currency
      HAVING count(*) > 1 OR min(declared) < 0 OR min(counted) < 0
    ) THEN
      RAISE EXCEPTION 'submit_fieldops_eod_recon_v2: duplicate currency or negative cash' USING ERRCODE = '22023';
    END IF;

    SELECT COALESCE(jsonb_agg(to_jsonb(entry) ORDER BY currency), '[]'::jsonb),
           COALESCE(bool_or(counted IS DISTINCT FROM declared), FALSE),
           CASE WHEN count(*) = 1 AND min(counted) IS NOT NULL THEN min(declared) ELSE 0 END,
           CASE WHEN count(*) = 1 THEN COALESCE(min(counted), 0) ELSE 0 END
      INTO v_cash, v_has_variance, v_declared, v_counted
      FROM jsonb_to_recordset(p_cash_by_currency) AS entry(currency TEXT, declared NUMERIC, counted NUMERIC);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text || ':fieldops_eod_recon:' || p_idempotency_key::text, 0));
  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_eod_recon', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    IF v_cash IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.decision_log dl
      WHERE dl.id = v_existing AND dl.organization_id = v_org
        AND dl.decision_inputs @> jsonb_build_object(
          'actor_user_id', v_user_id, 'route_run_id', p_route_run_id,
          'parcels_count', p_parcels_count, 'mismatch_count', p_mismatch_count,
          'wallet_status', v_wallet
        )
        AND dl.decision_inputs->'cash_by_currency' = v_cash
    ) THEN
      RAISE EXCEPTION 'submit_fieldops_eod_recon_v2: idempotency key already used for different inputs'
        USING ERRCODE = '22023';
    END IF;

    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'route_run_id', p_route_run_id
    );
  END IF;

  -- A multi-currency reconciliation has no scalar cash variance.
  v_variance := CASE WHEN v_cash IS NULL OR jsonb_array_length(v_cash) <= 1
                     THEN v_counted - v_declared ELSE 0 END;
  v_has_variance := COALESCE(v_has_variance, v_variance <> 0);
  v_outcome  := CASE
                  WHEN p_mismatch_count = 0 AND NOT v_has_variance AND v_wallet = 'synced' THEN 'clean'
                  ELSE 'with_variances'
                END;

  v_decision_id := public.log_decision(
    p_organization_id     := v_org,
    p_decision_category   := 'fieldops_eod_recon',
    p_resource_type       := 'route_run',
    p_resource_id         := p_route_run_id,
    p_decision_point      := 'submit_eod_recon',
    p_decision_outcome    := v_outcome,
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id      := p_idempotency_key,
    p_decision_inputs     := jsonb_strip_nulls(jsonb_build_object(
                               'route_run_id',   p_route_run_id,
                               'parcels_count',  p_parcels_count,
                               'mismatch_count', p_mismatch_count,
                               'cash_declared',  v_declared,
                               'cash_counted',   v_counted,
                               'cash_variance',  v_variance,
                               'wallet_status',  v_wallet,
                               'actor_user_id',  v_user_id
                             )) || CASE WHEN v_cash IS NOT NULL THEN jsonb_build_object('cash_by_currency', v_cash)
                                        ELSE '{}'::jsonb END,
    p_decision_reason     := NULL,
    p_settings_resolution_id := NULL
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', v_outcome,
    'route_run_id', p_route_run_id,
    'cash_variance', v_variance
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fieldops_eod_recon_write_v1(INT, INT, NUMERIC, NUMERIC, TEXT, UUID, UUID, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.fieldops_eod_recon_write_v1(INT, INT, NUMERIC, NUMERIC, TEXT, UUID, UUID, JSONB) IS
  'Owner-only write implementation for the FieldOps reconciliation RPCs. Verifies route ownership before recording the reconciliation.';

CREATE OR REPLACE FUNCTION public.submit_fieldops_eod_recon_v1(
  p_parcels_count INT,
  p_mismatch_count INT,
  p_cash_declared NUMERIC,
  p_cash_counted NUMERIC,
  p_wallet_status TEXT,
  p_idempotency_key UUID,
  p_route_run_id UUID
)
RETURNS JSONB
LANGUAGE sql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
  SELECT public.fieldops_eod_recon_write_v1(
    p_parcels_count, p_mismatch_count, p_cash_declared, p_cash_counted,
    p_wallet_status, p_idempotency_key, p_route_run_id, NULL
  );
$$;

REVOKE ALL ON FUNCTION public.submit_fieldops_eod_recon_v1(INT, INT, NUMERIC, NUMERIC, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_eod_recon_v1(INT, INT, NUMERIC, NUMERIC, TEXT, UUID, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.submit_fieldops_eod_recon_v2(
  p_parcels_count INT,
  p_mismatch_count INT,
  p_cash_by_currency JSONB,
  p_wallet_status TEXT,
  p_idempotency_key UUID,
  p_route_run_id UUID
)
RETURNS JSONB
LANGUAGE sql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
  SELECT public.fieldops_eod_recon_write_v1(
    p_parcels_count, p_mismatch_count, NULL, NULL, p_wallet_status,
    p_idempotency_key, p_route_run_id, COALESCE(p_cash_by_currency, 'null'::jsonb)
  );
$$;

REVOKE ALL ON FUNCTION public.submit_fieldops_eod_recon_v2(INT, INT, JSONB, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_eod_recon_v2(INT, INT, JSONB, TEXT, UUID, UUID) TO authenticated, service_role;

COMMENT ON FUNCTION public.submit_fieldops_eod_recon_v2(INT, INT, JSONB, TEXT, UUID, UUID) IS
  'Route-scoped FieldOps end-of-day reconciliation with declared and counted cash by currency.';

CREATE OR REPLACE FUNCTION api.submit_fieldops_eod_recon_v2(
  p_parcels_count INT,
  p_mismatch_count INT,
  p_cash_by_currency JSONB,
  p_wallet_status TEXT,
  p_idempotency_key UUID,
  p_route_run_id UUID
)
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  SELECT public.submit_fieldops_eod_recon_v2(
    p_parcels_count, p_mismatch_count, p_cash_by_currency, p_wallet_status, p_idempotency_key, p_route_run_id
  );
$$;

REVOKE ALL ON FUNCTION api.submit_fieldops_eod_recon_v2(INT, INT, JSONB, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.submit_fieldops_eod_recon_v2(INT, INT, JSONB, TEXT, UUID, UUID) TO authenticated, service_role;

COMMENT ON FUNCTION api.submit_fieldops_eod_recon_v2(INT, INT, JSONB, TEXT, UUID, UUID) IS
  'API wrapper for FieldOps reconciliation with separate cash entries by currency.';

SELECT pg_advisory_unlock(hashtext('20261130200421_fieldops_eor_cash_by_currency'));
COMMIT;
