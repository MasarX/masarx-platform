-- Server functions use the currency and time zone of the organization.
--   * They fell back to the fixed values SAR and Asia/Riyadh, or to the platform default, even when
--     the organization had set its own (20261225170000_organization_settings_v1.sql).
--   * Only the value used when none is stored changes. Stored currencies and past bookings stay.
--   * Signatures and grants of existing functions stay. JSON keys ending in _sar keep their name for
--     released apps; the wallet now also returns the currency these amounts are in.

BEGIN;

SELECT pg_advisory_xact_lock(hashtext('20261225170100_organization_currency_timezone_v1'));
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- 1. Currency of an organization the caller may not belong to -------------------------------------

CREATE OR REPLACE FUNCTION public.organization_currency_v1(p_organization_id UUID)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT upper(btrim(s.cached_value->>'iso_code'))
    FROM public.settings s
   WHERE s.category = 'tenant_currency'
     AND ((s.scope_type = 'tenant' AND s.scope_id = p_organization_id) OR s.scope_type = 'global')
   ORDER BY (s.scope_type = 'tenant') DESC
   LIMIT 1;
$function$;
REVOKE ALL ON FUNCTION public.organization_currency_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.organization_currency_v1(UUID) IS
  'The currency in force for an organization, without a caller check: only for other server functions. NULL gives the platform default.';

-- 2. Driver wallet --------------------------------------------------------------------------------

-- The ledger and the open withdrawals are counted in the same currency. Withdrawals recorded before
-- this migration carry no currency; they were always checked against SAR.
CREATE OR REPLACE FUNCTION public.compute_fieldops_wallet_summary_v1(p_organization_id uuid, p_user_id uuid, p_currency text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_currency TEXT := COALESCE(upper(NULLIF(btrim(p_currency), '')), public.shipment_create_currency_v1(p_organization_id));
  v_ledger_balance NUMERIC := 0;
  v_pending_withdrawals NUMERIC := 0;
  v_week_to_date NUMERIC := 0;
  v_breakdown JSONB := '[]'::jsonb;
BEGIN
  IF p_organization_id IS NULL OR p_user_id IS NULL THEN
    RETURN jsonb_build_object(
      'ledger_balance_sar', 0,
      'pending_withdrawal_sar', 0,
      'available_sar', 0,
      'week_to_date_sar', 0,
      'breakdown', '[]'::jsonb
    );
  END IF;

  SELECT COALESCE(
           sum(CASE
             WHEN fe.direction = 'in' THEN fe.amount
             WHEN fe.direction = 'out' THEN -fe.amount
             ELSE 0
           END),
           0
         )
    INTO v_ledger_balance
    FROM public.finance_events fe
   WHERE fe.organization_id = p_organization_id
     AND fe.account_type = 'driver'
     AND fe.account_id = p_user_id
     AND upper(fe.currency) = v_currency;

  SELECT COALESCE(
           sum(CASE
             WHEN COALESCE(dl.decision_inputs->>'amount_sar', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
               THEN (dl.decision_inputs->>'amount_sar')::numeric
             ELSE 0
           END),
           0
         )
    INTO v_pending_withdrawals
    FROM public.decision_log dl
   WHERE dl.organization_id = p_organization_id
     AND dl.decision_category = 'fieldops_wallet_withdraw'
     AND dl.performed_by_system = 'fieldops_mobile_v2'
     AND dl.decision_outcome = 'requested'
     AND dl.decision_inputs->>'actor_user_id' = p_user_id::text
     AND upper(COALESCE(dl.decision_inputs->>'currency', 'SAR')) = v_currency;

  SELECT COALESCE(
           sum(CASE WHEN fe.direction = 'in' THEN fe.amount ELSE 0 END),
           0
         )
    INTO v_week_to_date
    FROM public.finance_events fe
   WHERE fe.organization_id = p_organization_id
     AND fe.account_type = 'driver'
     AND fe.account_id = p_user_id
     AND upper(fe.currency) = v_currency
     AND fe.occurred_at >= date_trunc('week', now());

  SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'id', 'finance-' || row.event_type,
               'label', initcap(replace(row.event_type, '_', ' ')),
               'meta', row.event_count::text || CASE WHEN row.event_count = 1 THEN ' event' ELSE ' events' END,
               'sar', round(row.amount_sar)::int
             )
             ORDER BY row.event_type
           ),
           '[]'::jsonb
         )
    INTO v_breakdown
    FROM (
      SELECT
        fe.event_type,
        count(*) AS event_count,
        sum(CASE
          WHEN fe.direction = 'in' THEN fe.amount
          WHEN fe.direction = 'out' THEN -fe.amount
          ELSE 0
        END) AS amount_sar
      FROM public.finance_events fe
      WHERE fe.organization_id = p_organization_id
        AND fe.account_type = 'driver'
        AND fe.account_id = p_user_id
        AND upper(fe.currency) = v_currency
        AND fe.occurred_at >= date_trunc('day', now())
      GROUP BY fe.event_type
    ) row;

  RETURN jsonb_build_object(
    'currency', v_currency,
    'ledger_balance_sar', round(v_ledger_balance)::int,
    'pending_withdrawal_sar', round(v_pending_withdrawals)::int,
    'available_sar', greatest(0, round(v_ledger_balance - v_pending_withdrawals)::int),
    'week_to_date_sar', greatest(0, round(v_week_to_date)::int),
    'breakdown', v_breakdown
  );
END;
$function$;

-- The wallet and the latest withdrawal now say their currency.
CREATE OR REPLACE FUNCTION public.resolve_fieldops_wallet_v1(p_active_role text DEFAULT 'driver'::text, p_context jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_wallet_summary JSONB;
  v_latest_withdrawal JSONB := NULL;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_wallet_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RETURN jsonb_build_object(
      'wallet', jsonb_build_object(
        'balance_sar', 0,
        'week_to_date_sar', 0,
        'posts_to_bank_label', 'Posts to bank Monday'
      ),
      'week', '[]'::jsonb,
      'breakdown', '[]'::jsonb,
      'latest_withdrawal', NULL
    );
  END IF;

  v_wallet_summary := public.compute_fieldops_wallet_summary_v1(v_org, v_user_id);

  SELECT jsonb_build_object(
           'decision_log_id', dl.id,
           'request_id', dl.resource_id,
           'state', dl.decision_outcome,
           'amount_sar', CASE
             WHEN COALESCE(dl.decision_inputs->>'amount_sar', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
               THEN round((dl.decision_inputs->>'amount_sar')::numeric)::int
             ELSE 0
           END,
           'currency', COALESCE(dl.decision_inputs->>'currency', 'SAR'),
           'requested_at', dl.timestamp
         )
    INTO v_latest_withdrawal
    FROM public.decision_log dl
   WHERE dl.organization_id = v_org
     AND dl.decision_category = 'fieldops_wallet_withdraw'
     AND dl.performed_by_system = 'fieldops_mobile_v2'
     AND dl.decision_inputs->>'actor_user_id' = v_user_id::text
   ORDER BY dl.timestamp DESC, dl.id DESC
   LIMIT 1;

  RETURN jsonb_build_object(
    'wallet', jsonb_build_object(
      'currency', v_wallet_summary->>'currency',
      'balance_sar', COALESCE((v_wallet_summary->>'available_sar')::int, 0),
      'week_to_date_sar', COALESCE((v_wallet_summary->>'week_to_date_sar')::int, 0),
      'posts_to_bank_label', 'Posts to bank Monday'
    ),
    'week', '[]'::jsonb,
    'breakdown', COALESCE(v_wallet_summary->'breakdown', '[]'::jsonb),
    'latest_withdrawal', v_latest_withdrawal
  );
END;
$function$;

-- A withdrawal records the currency of the balance it was checked against.
CREATE OR REPLACE FUNCTION public.request_fieldops_wallet_withdraw_v1(p_amount_sar integer, p_idempotency_key uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_existing UUID;
  v_existing_inputs JSONB;
  v_existing_request_id UUID;
  v_decision_id UUID;
  v_request_id UUID := gen_random_uuid();
  v_wallet_summary JSONB;
  v_available_sar INT := 0;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1 requires organization context' USING ERRCODE = '42501';
  END IF;
  IF NOT public.user_has_capability_v1('finance.withdrawal.request') THEN
    RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1 requires finance.withdrawal.request permission' USING ERRCODE = '42501';
  END IF;
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF p_amount_sar IS NULL OR p_amount_sar <= 0 THEN
    RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1: amount_sar must be > 0' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('fieldops_wallet_withdraw:' || v_org::text || ':' || v_user_id::text));

  PERFORM pg_advisory_xact_lock(hashtextextended(
    v_org::text || ':fieldops_wallet_withdraw:' || p_idempotency_key::text, 0
  ));
  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_wallet_withdraw', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    SELECT dl.decision_inputs, dl.resource_id INTO v_existing_inputs, v_existing_request_id
    FROM public.decision_log dl
    WHERE dl.organization_id = v_org AND dl.id = v_existing;

    IF v_existing_inputs->>'actor_user_id' IS DISTINCT FROM v_user_id::text THEN
      RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1 receipt unavailable' USING ERRCODE = '42501';
    END IF;
    IF v_existing_inputs->>'amount_sar' IS DISTINCT FROM p_amount_sar::text THEN
      RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1 idempotency conflict' USING ERRCODE = '22023';
    END IF;

    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'request_id', v_existing_request_id
    );
  END IF;

  v_wallet_summary := public.compute_fieldops_wallet_summary_v1(v_org, v_user_id);
  v_available_sar := COALESCE((v_wallet_summary->>'available_sar')::int, 0);

  IF p_amount_sar > v_available_sar THEN
    RAISE EXCEPTION 'request_fieldops_wallet_withdraw_v1: amount_sar % exceeds available balance %', p_amount_sar, v_available_sar
      USING ERRCODE = '22023';
  END IF;

  v_decision_id := public.log_decision(
    p_organization_id     := v_org,
    p_decision_category   := 'fieldops_wallet_withdraw',
    p_resource_type       := 'wallet_withdraw',
    p_resource_id         := v_request_id,
    p_decision_point      := 'request_withdraw',
    p_decision_outcome    := 'requested',
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id      := p_idempotency_key,
    p_decision_inputs     := jsonb_strip_nulls(jsonb_build_object(
                               'amount_sar',           p_amount_sar,
                               'currency',             v_wallet_summary->>'currency',
                               'available_sar_before', v_available_sar,
                               'actor_user_id',        v_user_id
                             )),
    p_decision_reason     := NULL,
    p_settings_resolution_id := NULL
  );

  RETURN jsonb_build_object(
    'decision_log_id', v_decision_id,
    'ok', TRUE,
    'state', 'requested',
    'request_id', v_request_id,
    'available_sar_before', v_available_sar
  );
END;
$function$;

-- 3. Other driver reads ---------------------------------------------------------------------------

-- A batch that stores a currency keeps it.
CREATE OR REPLACE FUNCTION public.resolve_fieldops_settlements_v1(p_active_role text DEFAULT 'driver'::text, p_context jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_active_role TEXT := lower(NULLIF(btrim(COALESCE(p_active_role, '')), ''));
  v_context JSONB := COALESCE(p_context, '{}'::jsonb);
  v_limit INT := 25;
  v_org_currency TEXT := public.shipment_create_currency_v1(v_org_id);
  v_rows JSONB := '[]'::jsonb;
  v_summary JSONB := jsonb_build_object(
    'count', 0,
    'expected_amount', 0,
    'collected_amount', 0,
    'remitted_amount', 0,
    'variance_amount', 0,
    'currency', v_org_currency
  );
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_settlements_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_settlements_v1 requires organization context'
      USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(v_context) IS DISTINCT FROM 'object' THEN
    v_context := '{}'::jsonb;
  END IF;

  IF COALESCE(v_context->>'limit', '') ~ '^[0-9]+$' THEN
    v_limit := LEAST(50, GREATEST(1, (v_context->>'limit')::INT));
  END IF;

  WITH readable AS (
    SELECT
      sb.id,
      sb.kind,
      sb.scope_type,
      sb.status,
      sb.window_start_at,
      sb.window_end_at,
      sb.updated_at,
      COALESCE(NULLIF(sb.metadata->>'currency', ''), v_org_currency) AS currency,
      COALESCE(NULLIF(sb.metadata->>'title', ''), NULL) AS explicit_title,
      vs.expected_amount,
      vs.collected_amount,
      vs.remitted_amount
    FROM public.settlement_batches sb
    LEFT JOIN public.v_settlement_batch_summary vs
      ON vs.id = sb.id
     AND vs.organization_id = sb.organization_id
    WHERE sb.organization_id = v_org_id
      AND public.can_read_settlement_batch_v1(
        sb.organization_id,
        sb.id,
        sb.subject_type,
        sb.subject_id
      )
    ORDER BY sb.updated_at DESC, sb.created_at DESC
    LIMIT v_limit
  ),
  projected AS (
    SELECT
      r.*,
      COALESCE(r.collected_amount, 0) - COALESCE(r.expected_amount, 0) AS variance_amount,
      COALESCE(
        r.explicit_title,
        initcap(replace(COALESCE(r.scope_type, 'settlement'), '_', ' ')) || ' ' || left(r.id::text, 8)
      ) AS title
    FROM readable r
  )
  SELECT
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id', id,
          'title', title,
          'kind', kind,
          'scope_type', scope_type,
          'status', status,
          'expected_amount', COALESCE(expected_amount, 0),
          'collected_amount', COALESCE(collected_amount, 0),
          'remitted_amount', COALESCE(remitted_amount, 0),
          'variance_amount', variance_amount,
          'currency', currency,
          'window_start_at', window_start_at,
          'window_end_at', window_end_at,
          'updated_at', updated_at
        )
        ORDER BY updated_at DESC NULLS LAST, id
      ),
      '[]'::jsonb
    ),
    jsonb_build_object(
      'count', COUNT(*),
      'expected_amount', COALESCE(SUM(COALESCE(expected_amount, 0)), 0),
      'collected_amount', COALESCE(SUM(COALESCE(collected_amount, 0)), 0),
      'remitted_amount', COALESCE(SUM(COALESCE(remitted_amount, 0)), 0),
      'variance_amount', COALESCE(SUM(variance_amount), 0),
      'currency', COALESCE(MIN(currency), v_org_currency)
    )
  INTO v_rows, v_summary
  FROM projected;

  RETURN jsonb_build_object(
    'settlements', v_rows,
    'summary', v_summary,
    'readback', jsonb_build_object(
      'source', 'resolve_fieldops_settlements_v1',
      'active_role', v_active_role,
      'count', COALESCE((v_summary->>'count')::INT, 0),
      'resolved_at', now()
    )
  );
END;
$function$;

-- "Today" follows the organization's time zone. Drops recorded without a currency are from before
-- currencies were recorded and stay SAR, as the driver app and its tests expect.
CREATE OR REPLACE FUNCTION public.resolve_fieldops_cash_drop_v1(p_active_role text DEFAULT 'driver'::text, p_context jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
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
  v_route_currency_count BIGINT := 0;
  v_expected_currency TEXT;
  v_tz TEXT;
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
      'expected_currency', NULL,
      'route_cash_totals', v_route_cash_totals,
      'safe_location', '-',
      'latest_drop', NULL
    );
  END IF;

  v_tz := public.organization_timezone_v1(v_org);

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
           CASE WHEN count(*) = 1 THEN min(currency) END,
           count(*),
           COALESCE(jsonb_agg(to_jsonb(totals) ORDER BY currency)
             FILTER (WHERE collected_amount IS NOT NULL), '[]'::jsonb),
           bool_or(currency IS NULL)
      INTO v_route_expected, v_expected_currency, v_route_currency_count,
           v_route_cash_totals, v_has_unrecorded
    FROM public.fieldops_cash_drop_route_totals_v1(v_org, v_route_run_id) AS totals;

    IF v_has_unrecorded THEN
      v_expected_sar := 0;
    ELSIF v_route_expected > 0 THEN
      v_expected_sar := round(v_route_expected)::int;
    END IF;
  END IF;

  -- With no route currencies, use the same configured currency as the signer.
  IF v_route_currency_count = 0 THEN
    SELECT upper(btrim(policy.value->>'iso_code')) INTO v_expected_currency
    FROM public.resolve_settings_row_from_policy_context_v1(
      'tenant_currency', jsonb_build_object('organization_id', v_org)
    ) AS policy;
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
           'photo_id', photo.id,
           'photo_artifact_registered', photo.id IS NOT NULL,
           'photo_storage_key', photo.storage_key,
           'submitted_at', dl.timestamp
         )
    INTO v_latest_drop
    FROM public.decision_log dl
    LEFT JOIN LATERAL public.fieldops_owned_cash_drop_photo_v1(
      v_org,
      v_user_id,
      CASE
        WHEN COALESCE(dl.decision_inputs->>'photo_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          THEN (dl.decision_inputs->>'photo_id')::uuid
      END
    ) photo
      -- Older owned photos can omit route metadata. A recorded route must match
      -- the routed receipt, while the original signer has no route parameter.
      ON photo.route_run_id IS NULL
      OR dl.decision_inputs->>'currency' IS NULL
      OR photo.route_run_id = dl.decision_inputs->>'route_run_id'
   WHERE dl.organization_id = v_org
     AND dl.decision_category = 'fieldops_cash_drop'
     AND dl.performed_by_system = 'fieldops_mobile_v2'
     AND dl.decision_inputs->>'actor_user_id' = v_user_id::text
   ORDER BY dl.timestamp DESC, dl.id DESC
   LIMIT 1;

  RETURN jsonb_build_object(
    'expected_sar', v_expected_sar,
    'expected_currency', CASE WHEN v_expected_currency ~ '^[A-Z]{3}$' THEN v_expected_currency END,
    'route_cash_totals', v_route_cash_totals,
    'safe_location', v_safe,
    'latest_drop', v_latest_drop
  );
END;
$function$;

-- "Today" follows the organization's time zone.
CREATE OR REPLACE FUNCTION public.resolve_fieldops_eor_v1(p_active_role text DEFAULT 'driver'::text, p_context jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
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
  v_tz TEXT;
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

  v_tz := public.organization_timezone_v1(v_org);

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
$function$;

-- A shipment that stores a currency keeps it. Times are shown in the organization's time zone.
CREATE OR REPLACE FUNCTION public.resolve_fieldops_stop_detail_base_v1(p_stop_id uuid, p_active_role text DEFAULT 'driver'::text, p_context jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id      UUID := auth.uid();
  v_caller_org   UUID;
  v_active_role  TEXT;
  v_now          TIMESTAMPTZ := now();
  v_correlation  UUID;

  v_stop         public.route_stops%ROWTYPE;
  v_run          public.route_runs%ROWTYPE;
  v_ship         public.shipments%ROWTYPE;
  v_recipient    public.recipients%ROWTYPE;
  v_addr         public.addresses%ROWTYPE;
  v_total_stops  INT;

  v_initials     TEXT;
  v_address_lines JSONB;
  v_address_note  TEXT;
  v_hazards      JSONB;
  v_parcels      JSONB;
  v_proof        JSONB;
  v_timeline     JSONB;
  v_cod          JSONB;
  v_window_label TEXT;
  v_eta_minutes  INT;
  v_distance_km  NUMERIC(10,2);
  v_total_weight NUMERIC(10,2);
  v_total_units  INT;
  v_parcels_label TEXT;
  v_envelope     JSONB;
  v_otp_required BOOLEAN;
  v_org_currency TEXT;
  v_tz           TEXT;
BEGIN
  -- Fail-closed on unauthenticated.
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_stop_detail_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  v_caller_org := public.current_user_org_id();
  IF v_caller_org IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_stop_detail_v1: caller has no organization context'
      USING ERRCODE = '42501';
  END IF;

  v_org_currency := public.shipment_create_currency_v1(v_caller_org);
  v_tz := public.organization_timezone_v1(v_caller_org);

  v_active_role := public.fieldops_route_read_role_v1(p_active_role, v_caller_org, 'routes');

  -- Required input.
  IF p_stop_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_stop_detail_v1 requires stop_id'
      USING ERRCODE = '22023';
  END IF;

  -- Optional correlation id for audit trace.
  v_correlation := NULLIF(btrim(COALESCE(p_context->>'correlation_id', '')), '')::uuid;

  -- Fetch the anchor stop. Do NOT filter by org here — we want a distinct
  -- 42501 for cross-org versus a not-found 22023 so the FE error-mapping can
  -- distinguish the two.
  SELECT * INTO v_stop
    FROM public.route_stops
   WHERE id = p_stop_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'resolve_fieldops_stop_detail_v1: stop % not found', p_stop_id
      USING ERRCODE = '22023';
  END IF;

  -- Cross-org isolation: a stop NOT in the caller's org must raise 42501.
  -- This protects against authenticated callers probing other tenants.
  IF v_stop.organization_id IS DISTINCT FROM v_caller_org THEN
    RAISE EXCEPTION 'resolve_fieldops_stop_detail_v1: stop % outside tenant scope', p_stop_id
      USING ERRCODE = '42501';
  END IF;

  -- Fetch the owning route_run. Trigger
  -- route_stops_enforce_org_match_v1 guarantees same-org, so v_run.org will
  -- equal v_stop.org if it exists; we still defensively check.
  SELECT * INTO v_run
    FROM public.route_runs
   WHERE id = v_stop.route_run_id
     AND organization_id = v_caller_org;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'resolve_fieldops_stop_detail_v1: route_run % outside tenant scope', v_stop.route_run_id
      USING ERRCODE = '42501';
  END IF;

  -- Narrow stop detail to the caller's assigned run in driver and rider views.
  IF v_active_role IN ('driver', 'rider')
     AND v_run.driver_user_id IS DISTINCT FROM v_user_id THEN
    RAISE EXCEPTION 'resolve_fieldops_stop_detail_v1: stop % is not assigned to caller', p_stop_id
      USING ERRCODE = '42501';
  END IF;

  -- Fetch shipment (org + client deterministic join).
  SELECT * INTO v_ship
    FROM public.shipments
   WHERE id = v_stop.shipment_id
     AND client_id = v_stop.client_id
     AND organization_id = v_caller_org;

  -- v_ship may be NULL if the shipment row was archived; resolver continues
  -- with NULLs rather than failing so the FE can render an empty parcel list.

  -- Fetch recipient (row owns customer name + phone). The recipients table
  -- is shared reference data; we still scope by client_id + org for safety.
  IF v_ship.recipient_id IS NOT NULL THEN
    SELECT * INTO v_recipient
      FROM public.recipients
     WHERE id = v_ship.recipient_id
       AND organization_id = v_caller_org;
  END IF;

  -- Fetch destination address (delivery) or origin address (pickup / rto).
  IF v_stop.stop_kind = 'pickup' THEN
    IF v_ship.origin_address_id IS NOT NULL THEN
      SELECT * INTO v_addr
        FROM public.addresses
       WHERE id = v_ship.origin_address_id
         AND client_id = v_stop.client_id
         AND organization_id = v_caller_org;
    END IF;
  ELSE
    IF v_ship.destination_address_id IS NOT NULL THEN
      SELECT * INTO v_addr
        FROM public.addresses
       WHERE id = v_ship.destination_address_id
         AND client_id = v_stop.client_id
         AND organization_id = v_caller_org;
    END IF;
  END IF;

  -- Total stops on the run for "Stop X of Y".
  SELECT COUNT(*)::int INTO v_total_stops
    FROM public.route_stops
   WHERE route_run_id = v_run.id
     AND organization_id = v_caller_org;

  -- Customer initials (up to 2 alpha glyphs from the first 2 name tokens).
  IF v_recipient.name IS NOT NULL AND length(btrim(v_recipient.name)) > 0 THEN
    SELECT string_agg(upper(substring(part FROM 1 FOR 1)), '')
      INTO v_initials
      FROM (
        SELECT part
          FROM regexp_split_to_table(btrim(v_recipient.name), '\s+') AS part
         LIMIT 2
      ) parts;
  END IF;
  v_initials := COALESCE(NULLIF(v_initials, ''), '—');

  -- Address lines (line1 + optional line2 + city). Build a values-driven
  -- array so NULL / empty entries collapse cleanly without per-line branching.
  SELECT COALESCE(jsonb_agg(line ORDER BY ord), '[]'::jsonb)
    INTO v_address_lines
    FROM (
      VALUES
        (1, NULLIF(btrim(v_addr.normalized_line1), '')),
        (2, NULLIF(btrim(v_addr.normalized_line2), '')),
        (3, NULLIF(btrim(v_addr.city), ''))
    ) AS raw(ord, line)
   WHERE line IS NOT NULL;
  v_address_note := NULLIF(btrim(COALESCE(v_addr.additional_directions, v_stop.metadata->>'address_note', '')), '');

  -- COD envelope (only when shipment carries COD).
  IF v_ship.cod_amount IS NOT NULL AND v_ship.cod_amount > 0 THEN
    v_cod := jsonb_build_object(
      'amount',   v_ship.cod_amount,
      'currency', COALESCE(NULLIF(btrim(v_ship.cod_currency), ''), v_org_currency)
    );
  ELSE
    v_cod := NULL;
  END IF;

  -- OTP requirement (row-driven).
  v_otp_required := public.fieldops_v2_stop_otp_required_v1(
    COALESCE(v_ship.metadata, '{}'::jsonb),
    COALESCE(v_stop.metadata, '{}'::jsonb),
    v_ship.service_level
  );

  -- Hazard chips: derived from row data. Each entry is shape-compatible
  -- with MobileV2StopHazardChip { label, tone, icon? }.
  v_hazards := (
    SELECT jsonb_agg(chip)
      FROM (
        SELECT jsonb_build_object(
                 'label', 'Collect ' || v_ship.cod_amount::text || ' '
                          || COALESCE(NULLIF(btrim(v_ship.cod_currency), ''), v_org_currency),
                 'tone',  'accent',
                 'icon',  'shield'
               ) AS chip
         WHERE v_cod IS NOT NULL
        UNION ALL
        SELECT jsonb_build_object('label','OTP required','tone','info','icon','shield')
         WHERE v_otp_required
        UNION ALL
        SELECT jsonb_build_object('label','Fragile','tone','warning','icon','alert')
         WHERE EXISTS (
           SELECT 1 FROM public.shipment_boxes b
            WHERE b.shipment_id = v_ship.id
              AND COALESCE(b.fragile, FALSE) = TRUE
         )
        UNION ALL
        SELECT jsonb_build_object('label','Hazmat','tone','danger','icon','flame')
         WHERE EXISTS (
           SELECT 1 FROM public.shipment_boxes b
            WHERE b.shipment_id = v_ship.id
              AND COALESCE(b.hazmat, FALSE) = TRUE
         )
      ) chips
  );
  v_hazards := COALESCE(v_hazards, '[]'::jsonb);

  -- Parcels list — shape-compatible with MobileV2StopParcel.
  WITH boxes AS (
    SELECT b.*
      FROM public.shipment_boxes b
     WHERE b.shipment_id = v_ship.id
     ORDER BY b.box_number
  )
  SELECT
    COALESCE(jsonb_agg(
      jsonb_build_object(
        'id',          b.id::text,
        'code',        b.barcode,
        'status',      CASE
                         WHEN b.status IN ('delivered', 'scanned') THEN 'scanned'
                         WHEN b.status = 'missing' THEN 'missing'
                         WHEN b.status = 'damaged' THEN 'damaged'
                         ELSE 'pending'
                       END,
        'description', CONCAT_WS(' · ',
                         NULLIF(v_ship.service_level, ''),
                         CASE WHEN b.weight_kg IS NOT NULL
                              THEN '~' || trim(to_char(b.weight_kg, 'FM999990.0')) || ' kg'
                              ELSE NULL
                         END
                       )
      )
    ), '[]'::jsonb),
    COALESCE(SUM(b.weight_kg), 0)::numeric(10,2),
    COUNT(*)::int
  INTO v_parcels, v_total_weight, v_total_units
  FROM boxes b;

  -- Aggregate label "Nx · X.Y kg" (omit weight when zero).
  IF v_total_units IS NULL OR v_total_units <= 0 THEN
    v_parcels_label := NULL;
  ELSIF v_total_weight > 0 THEN
    v_parcels_label := v_total_units::text || 'x · '
                       || trim(to_char(v_total_weight, 'FM999990.0')) || ' kg';
  ELSE
    v_parcels_label := v_total_units::text || 'x';
  END IF;

  -- Proof checklist: derived from row state, not tenant constants. Items
  -- depend on stop kind + COD presence + OTP presence.
  v_proof := (
    SELECT jsonb_agg(item)
      FROM (
        SELECT jsonb_build_object('key','scan','label','Scan all parcels','status',
                 CASE WHEN COALESCE((v_stop.metadata->'proof'->>'scan')::boolean, FALSE)
                      THEN 'done' ELSE 'pending' END) AS item
        UNION ALL
        SELECT jsonb_build_object('key','photo','label','Capture photo at door','status',
                 CASE WHEN COALESCE((v_stop.metadata->'proof'->>'photo')::boolean, FALSE)
                      THEN 'done' ELSE 'pending' END)
        UNION ALL
        SELECT jsonb_build_object('key','sig','label','Recipient signature','status',
                 CASE WHEN COALESCE((v_stop.metadata->'proof'->>'sig')::boolean, FALSE)
                      THEN 'done' ELSE 'pending' END)
        UNION ALL
        SELECT jsonb_build_object('key','otp','label','OTP verification','status',
                 CASE WHEN COALESCE((v_stop.metadata->'proof'->>'otp')::boolean, FALSE)
                      THEN 'done' ELSE 'pending' END)
         WHERE v_otp_required
        UNION ALL
        SELECT jsonb_build_object(
                 'key','cod',
                 'label','Collect COD ' || v_ship.cod_amount::text || ' '
                          || COALESCE(NULLIF(btrim(v_ship.cod_currency), ''), v_org_currency),
                 'status',
                 CASE WHEN COALESCE((v_stop.metadata->'proof'->>'cod')::boolean, FALSE)
                      THEN 'done' ELSE 'pending' END)
         WHERE v_cod IS NOT NULL
      ) checklist
  );
  v_proof := COALESCE(v_proof, '[]'::jsonb);

  -- Timeline: recent decision_log entries scoped to this stop. We restrict
  -- by org + resource (route_stop / shipment) so cross-org leakage cannot
  -- occur even if a future migration adds rows tied to other resources.
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id',    dl.id::text,
        'label', COALESCE(NULLIF(dl.decision_reason, ''), dl.decision_point),
        'time',  to_char(dl.timestamp AT TIME ZONE v_tz, 'HH24:MI'),
        'icon',  CASE dl.decision_outcome
                   WHEN 'delivered'   THEN 'check'
                   WHEN 'failed'      THEN 'alert'
                   WHEN 'partial'     THEN 'alert'
                   WHEN 'arrived'     THEN 'navigate'
                   WHEN 'en_route'    THEN 'navigate'
                   ELSE 'check'
                 END,
        'tone',  CASE dl.decision_outcome
                   WHEN 'delivered' THEN 'success'
                   WHEN 'failed'    THEN 'danger'
                   WHEN 'partial'   THEN 'warning'
                   ELSE 'neutral'
                 END
      )
      ORDER BY dl.timestamp ASC
    ), '[]'::jsonb)
  INTO v_timeline
  FROM (
    SELECT *
      FROM public.decision_log dl
     WHERE dl.organization_id = v_caller_org
       AND (
         (dl.resource_type = 'route_stop' AND dl.resource_id = v_stop.id)
         OR (dl.resource_type = 'shipment' AND dl.resource_id = v_ship.id)
       )
     ORDER BY dl.timestamp DESC
     LIMIT 12
  ) dl;

  -- Planned window label "HH:MM" (start) in the organization's time zone; empty when null.
  v_window_label := COALESCE(
    to_char(v_stop.planned_window_start_at AT TIME ZONE v_tz, 'HH24:MI'),
    ''
  );

  -- ETA + distance (metadata-driven; row-level. No geocoding here — that's
  -- a separate resolver scope).
  v_eta_minutes := COALESCE((v_stop.metadata->>'eta_min')::int, 0);
  v_distance_km := COALESCE((v_stop.metadata->>'distance_km')::numeric, 0);

  -- Build the envelope. Field names match MobileV2StopDetail exactly so the
  -- FE can drop the fixture once this resolver is wired through the hooks.
  v_envelope := jsonb_strip_nulls(jsonb_build_object(
    'id',                COALESCE(v_ship.tracking_number,
                                  'STP-' || substr(v_stop.id::text, 1, 6)),
    'seq',               v_stop.sequence_order,
    'stopCount',         v_total_stops,
    'customerInitials',  v_initials,
    'customerName',      COALESCE(v_recipient.name, '—'),
    'customerPhone',     v_recipient.phone_number,
    'trackingCode',      COALESCE(v_ship.tracking_number,
                                  'STP-' || substr(v_stop.id::text, 1, 6)),
    'stopType',          COALESCE(v_stop.stop_kind, 'delivery'),
    'hazards',           v_hazards,
    'etaMinutes',        v_eta_minutes,
    'distanceKm',        v_distance_km,
    'window',            v_window_label,
    'addressLines',      v_address_lines,
    'addressNote',       v_address_note,
    'parcels',           v_parcels,
    'parcelsTotalLabel', v_parcels_label,
    'proofChecklist',    v_proof,
    'timeline',          v_timeline,
    'cod',               v_cod,
    'meta',              jsonb_strip_nulls(jsonb_build_object(
                           'route_run_id',   v_run.id,
                           'route_run_status', v_run.status,
                           'shipment_id',    v_ship.id,
                           'client_id',      v_stop.client_id,
                           'driver_user_id', v_run.driver_user_id,
                           'service_level',  v_ship.service_level,
                           'priority_score', v_ship.priority_score,
                           'special_instructions', v_ship.special_instructions
                         ))
  ));

  -- Audit trail. We use the canonical helper so the row carries
  -- correlation_id (per AGENTS.md trace propagation) and timestamps via
  -- log_decision's clock-aware path.
  PERFORM public.log_decision(
    p_organization_id     := v_caller_org,
    p_decision_category   := 'fieldops_stop_detail_read',
    p_resource_type       := 'route_stop',
    p_resource_id         := v_stop.id,
    p_decision_point      := 'resolve_fieldops_stop_detail_v1',
    p_decision_outcome    := 'ok',
    p_performed_by_system := 'fieldops_mobile_v2',
    p_correlation_id      := v_correlation,
    p_decision_inputs     := jsonb_strip_nulls(jsonb_build_object(
                               'active_role',  v_active_role,
                               'stop_id',      v_stop.id,
                               'route_run_id', v_run.id,
                               'shipment_id',  v_ship.id
                             )),
    p_decision_reason     := NULL,
    p_settings_resolution_id := NULL
  );

  RETURN v_envelope;
END;
$function$;

-- The base function only returns stops of the caller's own organization.
CREATE OR REPLACE FUNCTION public.resolve_fieldops_stop_detail_contact_base_v1(p_stop_id uuid, p_active_role text DEFAULT 'driver'::text, p_context jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_envelope JSONB;
  v_parcel_count INT;
  v_shipment_id TEXT;
  v_tracking_code TEXT;
  v_service_level TEXT;
  v_scan_done BOOLEAN := FALSE;
  v_tz TEXT := public.organization_timezone_v1(public.current_user_org_id());
BEGIN
  v_envelope := public.resolve_fieldops_stop_detail_base_v1(p_stop_id, p_active_role, p_context);

  -- The base resolver authorized the stop above. Its timeline takes the last 12
  -- decision_log rows of any kind, and each stop read writes one, so reads push
  -- the real events out. Rebuild it from the events a driver can act on.
  SELECT jsonb_set(v_envelope, '{timeline}', COALESCE(jsonb_agg(
    jsonb_build_object(
      'id', event.id::text,
      'key', event.decision_point,
      'outcome', event.decision_outcome,
      'at', event.timestamp,
      'label', COALESCE(NULLIF(event.decision_reason, ''), event.decision_point),
      'time', to_char(event.timestamp AT TIME ZONE v_tz, 'HH24:MI'),
      'icon', CASE event.decision_outcome WHEN 'failed' THEN 'alert' WHEN 'partial' THEN 'alert' ELSE 'check' END,
      'tone', CASE event.decision_outcome
        WHEN 'delivered' THEN 'success' WHEN 'failed' THEN 'danger' WHEN 'partial' THEN 'warning' ELSE 'neutral'
      END
    ) ORDER BY event.timestamp), '[]'::jsonb), TRUE)
  INTO v_envelope
  FROM (
    SELECT dl.id, dl.decision_point, dl.decision_outcome, dl.decision_reason, dl.timestamp
    FROM public.decision_log dl
    WHERE dl.organization_id = public.current_user_org_id()
      AND (
        (dl.resource_type = 'route_stop' AND dl.resource_id = p_stop_id)
        OR (dl.resource_type = 'shipment' AND dl.resource_id = NULLIF(v_envelope#>>'{meta,shipment_id}', '')::uuid)
      )
      AND (dl.decision_point, dl.decision_outcome) IN (
        ('submit_proof', 'delivered'), ('submit_proof', 'failed'), ('submit_proof', 'partial'),
        ('route_stop_finalize', 'updated'), ('induct_parcel', 'inducted'), ('mark_return_received', 'rto'),
        ('reschedule_stop', 'rescheduled'), ('reassign_stop', 'requested'),
        ('fieldops_reassignment_request', 'requested'), ('return_to_branch_intake', 'accepted'),
        ('shipment_cancel_update', 'updated'), ('shipment_update_apply', 'updated'),
        ('shipment_created_notification', 'queued')
      )
    ORDER BY dl.timestamp DESC
    LIMIT 12
  ) event;

  v_parcel_count := CASE
    WHEN jsonb_typeof(v_envelope->'parcels') = 'array' THEN jsonb_array_length(v_envelope->'parcels')
    ELSE 0
  END;
  v_shipment_id := NULLIF(v_envelope#>>'{meta,shipment_id}', '');

  IF v_parcel_count = 0 AND v_shipment_id IS NOT NULL THEN
    v_tracking_code := COALESCE(NULLIF(v_envelope->>'trackingCode', ''), NULLIF(v_envelope->>'id', ''), v_shipment_id);
    v_service_level := NULLIF(v_envelope#>>'{meta,service_level}', '');

    SELECT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(
        CASE
          WHEN jsonb_typeof(v_envelope->'proofChecklist') = 'array' THEN v_envelope->'proofChecklist'
          ELSE '[]'::jsonb
        END
      ) AS item
      WHERE item->>'key' = 'scan'
        AND item->>'status' = 'done'
    )
    INTO v_scan_done;

    v_envelope := jsonb_set(
      v_envelope,
      '{parcels}',
      jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
        'id', v_shipment_id,
        'code', v_tracking_code,
        'status', CASE WHEN v_scan_done THEN 'scanned' ELSE 'pending' END,
        'description', v_service_level,
        'source', 'shipment',
        'shipment_id', v_shipment_id
      ))),
      TRUE
    );

    IF NULLIF(v_envelope->>'parcelsTotalLabel', '') IS NULL THEN
      v_envelope := jsonb_set(v_envelope, '{parcelsTotalLabel}', to_jsonb('1x'::text), TRUE);
    END IF;
  END IF;

  RETURN v_envelope;
END;
$function$;

-- 4. Shipments, payment terms and prices ----------------------------------------------------------

-- Order: cash-on-delivery policy, currency of the shipment, currency of the organization.
CREATE OR REPLACE FUNCTION public.resolve_route_stop_payment_terms_v1(p_organization_id uuid, p_client_id uuid, p_sender_id uuid, p_branch_id uuid, p_cod_amount numeric, p_cod_currency text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_ctx JSONB := '{}'::jsonb;
  v_cod_policy_row RECORD;
  v_allowed_methods JSONB := '[]'::jsonb;
  v_currency TEXT := NULLIF(btrim(COALESCE(p_cod_currency, '')), '');
  v_payment_mode_label TEXT := NULL;
BEGIN
  IF p_organization_id IS NULL OR COALESCE(p_cod_amount, 0) <= 0 THEN
    RETURN NULL;
  END IF;

  v_ctx := jsonb_strip_nulls(jsonb_build_object(
    'organization_id', p_organization_id,
    'client_id', p_client_id,
    'sender_id', p_sender_id,
    'resource_id', p_branch_id
  ));

  SELECT *
    INTO v_cod_policy_row
    FROM public.resolve_cod_policy(v_ctx)
   LIMIT 1;

  IF FOUND AND jsonb_typeof(v_cod_policy_row.value) = 'object' THEN
    IF jsonb_typeof(v_cod_policy_row.value->'allowed_methods') = 'array' THEN
      SELECT COALESCE(jsonb_agg(lower(value) ORDER BY ordinality), '[]'::jsonb)
        INTO v_allowed_methods
        FROM jsonb_array_elements_text(v_cod_policy_row.value->'allowed_methods') WITH ORDINALITY AS methods(value, ordinality)
       WHERE NULLIF(btrim(COALESCE(value, '')), '') IS NOT NULL;
    END IF;

    IF v_cod_policy_row.value->'enabled' IS DISTINCT FROM 'false'::jsonb THEN
      v_currency := COALESCE(NULLIF(btrim(v_cod_policy_row.value->>'currency'), ''), v_currency);
    END IF;
  END IF;

  IF jsonb_typeof(v_allowed_methods) IS DISTINCT FROM 'array' OR jsonb_array_length(v_allowed_methods) = 0 THEN
    v_allowed_methods := '["cash"]'::jsonb;
  END IF;

  SELECT string_agg(
           COALESCE(lv.label, initcap(replace(methods.value, '_', ' '))),
           ' / '
           ORDER BY methods.ordinality
         )
    INTO v_payment_mode_label
    FROM jsonb_array_elements_text(v_allowed_methods) WITH ORDINALITY AS methods(value, ordinality)
    LEFT JOIN public.lookup_definitions ld
      ON ld.category = 'payment_collection_method'
    LEFT JOIN public.lookup_values lv
      ON lv.lookup_definition_id = ld.id
     AND lv.value = methods.value
     AND lv.status = 'active';

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'collection_required', TRUE,
    'expected_amount', p_cod_amount,
    'currency', COALESCE(v_currency, public.shipment_create_currency_v1(p_organization_id)),
    'allowed_methods', v_allowed_methods,
    'payment_mode_label', v_payment_mode_label
  ));
END;
$function$;

-- A shipment sent without a currency gets the one of its organization.
CREATE OR REPLACE FUNCTION workflow_handlers.execute_shipment_create_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_ctx_patch JSONB := COALESCE(v_ctx->'workflow'->'context_patch', '{}'::jsonb);
    v_payload JSONB := COALESCE(v_ctx->'payload', '{}'::jsonb);
    v_transformed_payload JSONB := COALESCE(v_ctx->'transformed_payload', '{}'::jsonb);
    v_materialized_payload JSONB := CASE
      WHEN jsonb_typeof(v_transformed_payload) = 'object' AND v_transformed_payload <> '{}'::jsonb
        THEN v_transformed_payload
      ELSE v_payload
    END;
    v_resource JSONB := COALESCE(v_payload->'resource', '{}'::jsonb);
    v_payload_shipment JSONB := jsonb_strip_nulls(
      COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload->'shipment') = 'object' THEN v_materialized_payload->'shipment' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_resource->'shipment') = 'object' THEN v_resource->'shipment' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx_patch->'shipment') = 'object' THEN v_ctx_patch->'shipment' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx->'shipment') = 'object' THEN v_ctx->'shipment' END, '{}'::jsonb)
    );
    v_payload_recipient JSONB := jsonb_strip_nulls(
      COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload->'recipient') = 'object' THEN v_materialized_payload->'recipient' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload#>'{shipment,recipient}') = 'object' THEN v_materialized_payload#>'{shipment,recipient}' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_resource->'recipient') = 'object' THEN v_resource->'recipient' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_resource#>'{shipment,recipient}') = 'object' THEN v_resource#>'{shipment,recipient}' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx_patch->'recipient') = 'object' THEN v_ctx_patch->'recipient' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx_patch#>'{shipment,recipient}') = 'object' THEN v_ctx_patch#>'{shipment,recipient}' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx->'recipient') = 'object' THEN v_ctx->'recipient' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx#>'{shipment,recipient}') = 'object' THEN v_ctx#>'{shipment,recipient}' END, '{}'::jsonb)
    );
    v_payload_address JSONB := jsonb_strip_nulls(
      COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload->'address') = 'object' THEN v_materialized_payload->'address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload->'destination_address') = 'object' THEN v_materialized_payload->'destination_address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload#>'{shipment,recipient,address}') = 'object' THEN v_materialized_payload#>'{shipment,recipient,address}' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_resource->'address') = 'object' THEN v_resource->'address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_resource->'destination_address') = 'object' THEN v_resource->'destination_address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx_patch->'address') = 'object' THEN v_ctx_patch->'address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx_patch->'destination_address') = 'object' THEN v_ctx_patch->'destination_address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx->'address') = 'object' THEN v_ctx->'address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx->'destination_address') = 'object' THEN v_ctx->'destination_address' END, '{}'::jsonb)
    );

    v_org UUID := COALESCE(
        NULLIF(v_ctx->>'organization_id', '')::UUID,
        NULLIF(v_ctx_patch->>'organization_id', '')::UUID
    );
    v_client UUID := COALESCE(
        NULLIF(v_ctx->>'client_id', '')::UUID,
        NULLIF(v_ctx_patch->>'client_id', '')::UUID
    );
    v_sender UUID := COALESCE(
        NULLIF(v_ctx->>'sender_id', '')::UUID,
        NULLIF(v_ctx_patch->>'sender_id', '')::UUID
    );
    v_planned_id UUID := COALESCE(
        NULLIF(v_ctx->>'planned_shipment_id', '')::UUID,
        NULLIF(v_ctx->>'planned_resource_id', '')::UUID,
        NULLIF(v_ctx_patch->>'planned_shipment_id', '')::UUID,
        NULLIF(v_ctx_patch->>'planned_resource_id', '')::UUID,
        NULLIF((v_ctx->'shipment'->>'id'), '')::UUID,
        NULLIF((v_ctx_patch->'shipment'->>'id'), '')::UUID
    );
    v_planned_tracking TEXT := COALESCE(
        NULLIF(v_ctx->>'planned_tracking_number', ''),
        NULLIF(v_ctx_patch->>'planned_tracking_number', ''),
        NULLIF((v_ctx->'shipment'->>'tracking_number'), ''),
        NULLIF((v_ctx_patch->'shipment'->>'tracking_number'), '')
    );
    v_service_type TEXT := COALESCE(
        NULLIF(v_ctx->>'service_type', ''),
        NULLIF(v_ctx_patch->>'service_type', ''),
        NULLIF(v_payload_shipment->>'service_type', ''),
        'delivery'
    );
    v_service_level TEXT := COALESCE(
        NULLIF(v_ctx->>'service_level', ''),
        NULLIF(v_ctx_patch->>'service_level', ''),
        NULLIF(v_payload_shipment->>'service_level', '')
    );
    v_provider_service_type TEXT;
    v_provider_service_level TEXT;
    v_status TEXT := COALESCE(NULLIF(v_ctx->>'initial_status', ''), 'pending');
    v_metadata_source UUID := COALESCE(
        NULLIF(v_ctx->>'webhook_id', '')::UUID,
        NULLIF(v_ctx_patch->>'webhook_id', '')::UUID
    );
    v_requested_by UUID := COALESCE(
        NULLIF(v_ctx->>'requested_by', '')::UUID,
        NULLIF(v_ctx_patch->>'requested_by', '')::UUID
    );

    v_client_reference TEXT := COALESCE(
        NULLIF(v_ctx->>'client_reference_number', ''),
        NULLIF(v_ctx_patch->>'client_reference_number', ''),
        NULLIF(v_ctx#>>'{shipment,client_reference_number}', ''),
        NULLIF(v_ctx_patch#>>'{shipment,client_reference_number}', ''),
        NULLIF(v_payload_shipment->>'client_reference_number', ''),
        NULLIF(v_payload_shipment->>'reference_number', ''),
        NULLIF(v_payload_shipment->>'external_id', ''),
        NULLIF(v_resource->>'client_reference_number', ''),
        NULLIF(v_resource#>>'{shipment,client_reference_number}', '')
    );
    v_carrier_reference TEXT := COALESCE(
        NULLIF(v_ctx->>'carrier_reference_number', ''),
        NULLIF(v_ctx_patch->>'carrier_reference_number', ''),
        NULLIF(v_ctx#>>'{shipment,carrier_reference_number}', ''),
        NULLIF(v_ctx_patch#>>'{shipment,carrier_reference_number}', ''),
        NULLIF(v_payload_shipment->>'carrier_reference_number', ''),
        NULLIF(v_payload_shipment->>'carrier_reference', ''),
        NULLIF(v_resource->>'carrier_reference_number', ''),
        NULLIF(v_resource#>>'{shipment,carrier_reference_number}', '')
    );

    -- Set by ui_create_shipment_v1 and the shipment import, never from a provider payload.
    v_reject_existing BOOLEAN := COALESCE(v_ctx#>>'{create_rules,reject_existing}', '') = 'true';
    v_owner_sender UUID := CASE
      WHEN v_ctx#>>'{create_rules,recipient_owner}' = 'sender' THEN v_sender
    END;
    v_recipient_id UUID := COALESCE(
        NULLIF(v_ctx->>'recipient_id', '')::UUID,
        NULLIF(v_ctx_patch->>'recipient_id', '')::UUID,
        NULLIF(v_payload_recipient->>'id', '')::UUID
    );
    v_recipient_external_id TEXT := NULLIF(btrim(COALESCE(v_payload_recipient->>'external_id', '')), '');
    v_recipient_name TEXT := NULLIF(btrim(COALESCE(v_payload_recipient->>'name', '')), '');
    v_recipient_phone TEXT := COALESCE(
        NULLIF(btrim(COALESCE(v_payload_recipient->>'phone_number', '')), ''),
        NULLIF(btrim(COALESCE(v_payload_recipient->>'phone', '')), '')
    );
    v_recipient_phone_normalized TEXT;
    v_recipient_email TEXT := NULLIF(btrim(COALESCE(v_payload_recipient->>'email', '')), '');

    v_address_line1 TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'line1', v_payload_address->>'normalized_line1', '')), '');
    v_address_line2 TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'line2', v_payload_address->>'normalized_line2', '')), '');
    v_address_district TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'district', '')), '');
    v_address_city TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'city', '')), '');
    v_address_province TEXT := COALESCE(
        NULLIF(btrim(v_payload_address->>'province'), ''),
        NULLIF(btrim(v_payload_address->>'region'), ''),
        v_address_city
    );
    v_address_postal_code TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'postal_code', '')), '');
    v_address_country TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'country_code', v_payload_address->>'country', '')), '');
    v_address_directions TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'additional_directions', v_payload_address->>'directions', '')), '');
    v_address_lat_text TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'lat', v_payload_address->>'latitude', '')), '');
    v_address_lng_text TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'lng', v_payload_address->>'longitude', '')), '');
    v_address_lat NUMERIC;
    v_address_lng NUMERIC;
    v_address_sa_short_code TEXT;
    v_address_geocoding_policy JSONB;
    v_address_short_plugin JSONB;
    v_address_coordinates geography;
    v_destination_address_id UUID;

    v_cod_amount_text TEXT := NULLIF(btrim(COALESCE(v_payload_shipment->>'cod_amount', v_payload_shipment->>'cash_on_delivery_amount', '')), '');
    v_cod_amount NUMERIC;
    v_cod_currency TEXT := COALESCE(
      NULLIF(btrim(COALESCE(v_payload_shipment->>'cod_currency', '')), ''),
      NULLIF(btrim(COALESCE(v_payload_shipment->>'currency', '')), '')
    );

    v_logistics_refs JSONB;
    v_reference_map JSONB := '{}'::jsonb;
    v_refs JSONB := '{}'::jsonb;
    v_ref_meta JSONB;
    v_input_metadata JSONB := '{}'::jsonb;

    v_correlation_id UUID;
    v_row_id UUID;
    v_tracking_number TEXT;
    v_operation TEXT := 'inserted';
    v_result public.workflow_handler_response;
BEGIN
    BEGIN
      v_correlation_id := NULLIF(v_ctx->>'correlation_id', '')::UUID;
    EXCEPTION
      WHEN others THEN
        v_correlation_id := NULL;
    END;
    IF v_correlation_id IS NULL THEN
      BEGIN
        v_correlation_id := NULLIF(v_ctx_patch->>'correlation_id', '')::UUID;
      EXCEPTION
        WHEN others THEN
          v_correlation_id := NULL;
      END;
    END IF;

    IF v_recipient_phone IS NOT NULL THEN
      v_recipient_phone_normalized := public.normalize_phone_number(v_recipient_phone);
    END IF;

    IF v_cod_amount_text IS NOT NULL THEN
      IF v_cod_amount_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        v_cod_amount := v_cod_amount_text::NUMERIC;
      ELSE
        RAISE EXCEPTION 'execute_shipment_create_v1 cod_amount must be numeric';
      END IF;
    END IF;

    IF v_address_lat_text IS NOT NULL THEN
      IF v_address_lat_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        v_address_lat := v_address_lat_text::NUMERIC;
      ELSE
        RAISE EXCEPTION 'execute_shipment_create_v1 address.lat must be numeric';
      END IF;
    END IF;
    IF v_address_lng_text IS NOT NULL THEN
      IF v_address_lng_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        v_address_lng := v_address_lng_text::NUMERIC;
      ELSE
        RAISE EXCEPTION 'execute_shipment_create_v1 address.lng must be numeric';
      END IF;
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM public.lookup_values lv
        JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
       WHERE ld.category = 'service_type'
         AND lv.value = v_service_type
         AND COALESCE(lv.status, 'active') = 'active'
    ) THEN
      v_provider_service_type := v_service_type;
      v_service_type := 'delivery';
    END IF;

    IF v_service_level IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
           FROM public.lookup_values lv
           JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
          WHERE ld.category = 'service_level'
            AND lv.value = v_service_level
            AND COALESCE(lv.status, 'active') = 'active'
       ) THEN
      v_provider_service_level := v_service_level;
      IF v_provider_service_type IS NOT NULL
         AND EXISTS (
           SELECT 1
             FROM public.lookup_values lv
             JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
            WHERE ld.category = 'service_level'
              AND lv.value = v_provider_service_type
              AND COALESCE(lv.status, 'active') = 'active'
         ) THEN
        v_service_level := v_provider_service_type;
      ELSE
        v_service_level := NULL;
      END IF;
    END IF;

    IF v_provider_service_type IS NOT NULL OR v_provider_service_level IS NOT NULL THEN
      v_input_metadata := v_input_metadata || jsonb_strip_nulls(jsonb_build_object(
        'provider_service_type', v_provider_service_type,
        'provider_service_level', v_provider_service_level
      ));
    END IF;

    IF v_org IS NULL OR v_client IS NULL OR v_planned_tracking IS NULL THEN
        v_result.status := 'failed';
        v_result.last_error := format(
          'execute_shipment_create_v1: missing required context (org %s, client %s, tracking %s)',
          COALESCE(v_org::TEXT, '<NULL>'),
          COALESCE(v_client::TEXT, '<NULL>'),
          COALESCE(v_planned_tracking, '<NULL>')
        );
        v_result.operation_result := jsonb_build_object(
          'reason', 'missing_required_context_failed_webhook_inbox',
          'error', v_result.last_error,
          'webhook_id', v_metadata_source,
          'organization_id', v_org,
          'client_id', v_client,
          'planned_tracking_number', v_planned_tracking
        );
        v_result.context_patch := jsonb_build_object(
          'shipment_create_error', v_result.operation_result
        );

        IF v_metadata_source IS NOT NULL THEN
          UPDATE public.webhook_inbox wi
             SET processing_status = 'failed',
                 processed_at = COALESCE(wi.processed_at, now()),
                 error_message = v_result.last_error,
                 updated_at = now()
           WHERE wi.id = v_metadata_source
             AND wi.processing_status IS DISTINCT FROM 'succeeded';

          IF v_org IS NOT NULL THEN
            PERFORM public.log_decision(
              p_organization_id := v_org,
              p_decision_category := 'webhook_processing',
              p_resource_type := 'webhook_inbox',
              p_resource_id := v_metadata_source,
              p_decision_point := 'shipment_create_context',
              p_decision_outcome := 'failed',
              p_performed_by_system := 'workflow_handlers.execute_shipment_create_v1',
              p_correlation_id := v_correlation_id,
              p_decision_inputs := v_result.operation_result,
              p_decision_reason := v_result.last_error
            );
          END IF;
        END IF;

        RETURN v_result;
    END IF;

    IF v_planned_id IS NULL THEN
        v_planned_id := gen_random_uuid();
    END IF;

    v_address_sa_short_code := public.address_sa_short_code_from_payload_v1(v_payload_address);
    v_address_coordinates := public.address_coordinates_from_payload_v1(v_payload_address);
    IF v_address_sa_short_code IS NOT NULL THEN
      v_address_geocoding_policy := COALESCE(
        public.resolve_settings('geocoding_policy', 'client', v_client),
        public.resolve_settings('geocoding_policy', 'tenant', v_org),
        public.resolve_settings('geocoding_policy', 'global', NULL),
        '{}'::jsonb
      );
      v_address_short_plugin := workflow_handlers.geocoding_get_plugin(v_address_geocoding_policy, 'short_code');
      v_address_sa_short_code := public.geocoding_normalize_candidate_code(
        v_address_sa_short_code,
        NULLIF(v_address_short_plugin->'params'->>'code_regex', '')
      );
    END IF;

    IF v_recipient_id IS NOT NULL THEN
      PERFORM 1
        FROM public.recipients r
       WHERE r.id = v_recipient_id
         AND r.client_id = v_client
         AND r.organization_id = v_org;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'execute_shipment_create_v1 recipient % is outside shipment client scope', v_recipient_id;
      END IF;
    END IF;

    IF v_recipient_id IS NULL AND v_recipient_external_id IS NOT NULL THEN
      SELECT r.id
        INTO v_recipient_id
        FROM public.recipients r
       WHERE r.client_id = v_client
         AND r.external_id = v_recipient_external_id
       ORDER BY r.created_at ASC, r.id ASC
       LIMIT 1;
    END IF;

    IF v_recipient_id IS NULL AND v_recipient_phone_normalized IS NOT NULL THEN
      -- A sender's own entry is reused only when it says the same thing.
      SELECT r.id
        INTO v_recipient_id
        FROM public.recipients r
       WHERE r.client_id = v_client
         AND public.normalize_phone_number(r.phone_number) = v_recipient_phone_normalized
         AND r.owner_sender_id IS NOT DISTINCT FROM v_owner_sender
         AND (v_owner_sender IS NULL OR (
           r.name = v_recipient_name AND r.email IS NOT DISTINCT FROM v_recipient_email
         ))
       ORDER BY r.created_at ASC, r.id ASC
       LIMIT 1;
    END IF;

    IF v_recipient_id IS NULL AND v_recipient_name IS NOT NULL AND v_recipient_phone IS NOT NULL THEN
      INSERT INTO public.recipients (
        organization_id,
        client_id,
        external_id,
        name,
        phone_number,
        phone_validation_status,
        email,
        owner_sender_id
      )
      VALUES (
        v_org,
        v_client,
        v_recipient_external_id,
        v_recipient_name,
        v_recipient_phone,
        'pending',
        v_recipient_email,
        v_owner_sender
      )
      ON CONFLICT DO NOTHING
      RETURNING id INTO v_recipient_id;

      IF v_recipient_id IS NULL AND v_recipient_phone_normalized IS NOT NULL THEN
        SELECT r.id
          INTO v_recipient_id
          FROM public.recipients r
         WHERE r.client_id = v_client
           AND r.phone_number_normalized = v_recipient_phone_normalized
         ORDER BY r.created_at ASC, r.id ASC
         LIMIT 1;
      END IF;
    END IF;

    IF v_address_line1 IS NOT NULL
       OR v_address_city IS NOT NULL
       OR v_address_district IS NOT NULL
       OR v_address_postal_code IS NOT NULL THEN
      INSERT INTO public.addresses (
        organization_id,
        client_id,
        raw_input,
        sa_short_code,
        normalized_line1,
        normalized_line2,
        line1,
        line2,
        district,
        city,
        province,
        postal_code,
        country,
        additional_directions,
        validation_status,
        is_pii,
        coordinates
      )
      VALUES (
        v_org,
        v_client,
        NULLIF(btrim(concat_ws(', ', v_address_line1, v_address_line2, v_address_district, v_address_city, v_address_province, v_address_country)), ''),
        v_address_sa_short_code,
        v_address_line1,
        v_address_line2,
        v_address_line1,
        v_address_line2,
        v_address_district,
        v_address_city,
        v_address_province,
        v_address_postal_code,
        COALESCE(v_address_country, 'SA'),
        v_address_directions,
        'pending',
        TRUE,
        COALESCE(
          v_address_coordinates,
          CASE
            WHEN v_address_lat IS NOT NULL AND v_address_lng IS NOT NULL
              THEN ST_SetSRID(ST_MakePoint(v_address_lng, v_address_lat), 4326)::geography
            ELSE NULL
          END
        )
      )
      RETURNING id INTO v_destination_address_id;
    END IF;

    IF v_metadata_source IS NOT NULL
       AND (v_recipient_id IS NULL OR v_destination_address_id IS NULL) THEN
      v_result.status := 'failed';
      v_result.last_error := 'execute_shipment_create_v1: missing required webhook shipment recipient/address';
      v_result.operation_result := jsonb_build_object(
        'reason', 'missing_required_webhook_party_address_failed_webhook_inbox',
        'error', v_result.last_error,
        'webhook_id', v_metadata_source
      );
      RETURN v_result;
    END IF;

    IF jsonb_typeof(v_resource->'references') = 'object' THEN
      v_reference_map := v_reference_map || v_resource->'references';
    END IF;
    IF jsonb_typeof(v_ctx->'references') = 'object' THEN
      v_reference_map := v_reference_map || v_ctx->'references';
    END IF;
    IF jsonb_typeof(v_ctx_patch->'references') = 'object' THEN
      v_reference_map := v_reference_map || v_ctx_patch->'references';
    END IF;
    IF jsonb_typeof(v_payload_shipment->'references') = 'object' THEN
      v_reference_map := v_reference_map || v_payload_shipment->'references';
    END IF;
    IF jsonb_typeof(v_resource->'metadata') = 'object' THEN
      v_input_metadata := v_input_metadata || v_resource->'metadata';
    END IF;
    IF jsonb_typeof(v_ctx->'metadata') = 'object' THEN
      v_input_metadata := v_input_metadata || v_ctx->'metadata';
    END IF;
    IF jsonb_typeof(v_ctx_patch->'metadata') = 'object' THEN
      v_input_metadata := v_input_metadata || v_ctx_patch->'metadata';
    END IF;

    v_logistics_refs := NULL;
    IF jsonb_typeof(v_resource->'logistics_reference_numbers') = 'array' THEN
      v_logistics_refs := v_resource->'logistics_reference_numbers';
    ELSIF jsonb_typeof(v_resource->'logistics_reference_number') IN ('array', 'string') THEN
      v_logistics_refs := v_resource->'logistics_reference_number';
    ELSIF jsonb_typeof(v_ctx->'logistics_reference_numbers') = 'array' THEN
      v_logistics_refs := v_ctx->'logistics_reference_numbers';
    ELSIF jsonb_typeof(v_ctx->'logistics_reference_number') IN ('array', 'string') THEN
      v_logistics_refs := v_ctx->'logistics_reference_number';
    ELSIF jsonb_typeof(v_ctx_patch->'logistics_reference_numbers') = 'array' THEN
      v_logistics_refs := v_ctx_patch->'logistics_reference_numbers';
    ELSIF jsonb_typeof(v_ctx_patch->'logistics_reference_number') IN ('array', 'string') THEN
      v_logistics_refs := v_ctx_patch->'logistics_reference_number';
    END IF;

    v_refs := jsonb_strip_nulls(
      v_reference_map || jsonb_build_object(
        'client_reference_number', NULLIF(btrim(v_client_reference), ''),
        'carrier_reference_number', NULLIF(btrim(v_carrier_reference), '')
      )
    );
    IF v_logistics_refs IS NOT NULL THEN
      v_refs := jsonb_strip_nulls(v_refs || jsonb_build_object('logistics_reference_number', v_logistics_refs));
    END IF;

    SELECT resolved.shipment_id, resolved.tracking_number, resolved.operation
      INTO v_row_id, v_tracking_number, v_operation
      FROM public.resolve_shipment_create_duplicate_v1(
        v_client,
        v_planned_tracking,
        v_client_reference
      ) AS resolved
     LIMIT 1;

    IF v_row_id IS NULL THEN
      BEGIN
        INSERT INTO public.shipments (
            id,
            organization_id,
            client_id,
            sender_id,
            service_type,
            service_level,
            tracking_number,
            carrier_reference_number,
            client_reference_number,
            recipient_id,
            destination_address_id,
            cod_amount,
            cod_currency,
            status,
            box_count,
            metadata
        )
        VALUES (
            v_planned_id,
            v_org,
            v_client,
            v_sender,
            v_service_type,
            v_service_level,
            v_planned_tracking,
            NULLIF(btrim(v_carrier_reference), ''),
            NULLIF(btrim(v_client_reference), ''),
            v_recipient_id,
            v_destination_address_id,
            v_cod_amount,
            COALESCE(v_cod_currency, public.organization_currency_v1(v_org)),
            v_status,
            1,
            jsonb_strip_nulls(
              v_input_metadata ||
              jsonb_build_object(
                'created_by', 'workflow',
                'workflow_run_id', p_run.id,
                'source_webhook_id', v_metadata_source,
                'requested_by', v_requested_by,
                'correlation_id', v_correlation_id,
                'provider_payload', jsonb_strip_nulls(jsonb_build_object(
                  'shipment', NULLIF(v_payload_shipment, '{}'::jsonb),
                  'recipient_external_id', v_recipient_external_id,
                  'destination_address_id', v_destination_address_id
                ))
              )
            )
        );
      EXCEPTION
        WHEN unique_violation THEN
          SELECT resolved.shipment_id, resolved.tracking_number, resolved.operation
            INTO v_row_id, v_tracking_number, v_operation
            FROM public.resolve_shipment_create_duplicate_v1(
              v_client,
              v_planned_tracking,
              v_client_reference
            ) AS resolved
           LIMIT 1;

          IF v_row_id IS NULL THEN
            RAISE;
          END IF;
      END;

      IF v_row_id IS NULL THEN
        v_row_id := v_planned_id;
        v_tracking_number := v_planned_tracking;
      END IF;
    END IF;

    IF v_reject_existing AND v_operation IN ('reused', 'reused_client_reference') THEN
      RAISE EXCEPTION 'client_reference_in_use' USING ERRCODE = '23505';
    END IF;

    UPDATE public.shipments
       SET recipient_id = COALESCE(public.shipments.recipient_id, v_recipient_id),
           destination_address_id = COALESCE(public.shipments.destination_address_id, v_destination_address_id),
           cod_amount = COALESCE(public.shipments.cod_amount, v_cod_amount),
           cod_currency = COALESCE(NULLIF(public.shipments.cod_currency, ''), v_cod_currency),
           service_level = COALESCE(NULLIF(public.shipments.service_level, ''), v_service_level),
           metadata = jsonb_strip_nulls(
             COALESCE(public.shipments.metadata, '{}'::jsonb)
             || v_input_metadata
             || jsonb_build_object(
               'provider_payload', jsonb_strip_nulls(jsonb_build_object(
                 'shipment', NULLIF(v_payload_shipment, '{}'::jsonb),
                 'recipient_external_id', v_recipient_external_id,
                 'recipient_id', v_recipient_id,
                 'destination_address_id', v_destination_address_id,
                 'workflow_run_id', p_run.id,
                 'webhook_id', v_metadata_source,
                 'correlation_id', v_correlation_id
               ))
             )
           ),
           updated_at = now()
     WHERE id = v_row_id
       AND client_id = v_client;

    IF v_operation = 'reused' THEN
      PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'shipment_create',
        p_resource_type := 'shipment',
        p_resource_id := v_row_id,
        p_decision_point := 'tracking_unique',
        p_decision_outcome := 'reused_existing_shipment',
        p_performed_by_system := 'workflow_handlers.execute_shipment_create_v1',
        p_correlation_id := v_correlation_id,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'planned_shipment_id', v_planned_id,
          'planned_tracking_number', v_planned_tracking,
          'client_reference_number', NULLIF(btrim(v_client_reference), '')
        )),
        p_decision_reason := 'tracking_number already exists for this client',
        p_settings_resolution_id := NULL
      );
    ELSIF v_operation = 'reused_client_reference' THEN
      PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'shipment_create',
        p_resource_type := 'shipment',
        p_resource_id := v_row_id,
        p_decision_point := 'client_reference_unique',
        p_decision_outcome := 'reused_existing_shipment',
        p_performed_by_system := 'workflow_handlers.execute_shipment_create_v1',
        p_correlation_id := v_correlation_id,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'planned_shipment_id', v_planned_id,
          'planned_tracking_number', v_planned_tracking,
          'client_reference_number', NULLIF(btrim(v_client_reference), ''),
          'existing_tracking_number', v_tracking_number
        )),
        p_decision_reason := 'client_reference_number already exists for this client',
        p_settings_resolution_id := NULL
      );
    END IF;

    UPDATE public.shipments
       SET client_reference_number = COALESCE(NULLIF(btrim(public.shipments.client_reference_number), ''), NULLIF(btrim(v_client_reference), ''), public.shipments.client_reference_number),
           carrier_reference_number = COALESCE(NULLIF(btrim(public.shipments.carrier_reference_number), ''), NULLIF(btrim(v_carrier_reference), ''), public.shipments.carrier_reference_number),
           updated_at = now()
     WHERE id = v_row_id
       AND client_id = v_client
       AND (
         ((public.shipments.client_reference_number IS NULL OR btrim(public.shipments.client_reference_number) = '') AND NULLIF(btrim(v_client_reference), '') IS NOT NULL)
         OR ((public.shipments.carrier_reference_number IS NULL OR btrim(public.shipments.carrier_reference_number) = '') AND NULLIF(btrim(v_carrier_reference), '') IS NOT NULL)
       );

    IF v_row_id IS NOT NULL AND v_refs IS NOT NULL AND v_refs <> '{}'::jsonb THEN
      v_ref_meta := jsonb_strip_nulls(jsonb_build_object(
        'source', 'workflow',
        'workflow_run_id', p_run.id,
        'workflow_run_step_id', p_step.id,
        'webhook_id', v_metadata_source,
        'requested_by', v_requested_by,
        'correlation_id', v_correlation_id
      ));

      PERFORM public.upsert_shipment_reference_numbers_v1(
        p_organization_id := v_org,
        p_client_id := v_client,
        p_shipment_id := v_row_id,
        p_reference_map := v_refs,
        p_source_type := 'workflow',
        p_source_id := NULL,
        p_metadata := v_ref_meta
      );
    END IF;

    IF v_metadata_source IS NOT NULL THEN
      UPDATE public.webhook_inbox wi
         SET processing_status = 'succeeded',
             processed_at = COALESCE(wi.processed_at, now()),
             error_message = NULL
       WHERE wi.id = v_metadata_source
         AND wi.processing_status IS DISTINCT FROM 'failed';
    END IF;

    v_result.status := 'completed';
    v_result.workflow_status := CASE
      WHEN v_operation IN ('reused', 'reused_client_reference')
           AND v_planned_id IS NOT NULL
           AND v_row_id <> v_planned_id THEN 'completed'
      ELSE NULL
    END;
    v_result.next_run_at := NULL;
    v_result.operation_result := jsonb_strip_nulls(jsonb_build_object(
        'shipment_id', v_row_id,
        'tracking_number', v_tracking_number,
        'operation', v_operation,
        'recipient_id', v_recipient_id,
        'destination_address_id', v_destination_address_id,
        'cod_amount', v_cod_amount,
        'cod_currency', v_cod_currency
    ));
    v_result.context_patch := jsonb_build_object(
        'shipment', jsonb_strip_nulls(jsonb_build_object(
            'id', v_row_id,
            'tracking_number', v_tracking_number,
            'client_reference_number', NULLIF(btrim(v_client_reference), '')
        )),
        'recipient_id', v_recipient_id,
        'destination_address_id', v_destination_address_id
    );
    v_result.last_error := NULL;
    v_result.retry_attempt := 1;
    v_result.max_retries := 1;

    RETURN v_result;
END;
$function$;

-- A pricing policy without a currency uses the one of the organization in the context.
CREATE OR REPLACE FUNCTION public.compute_pricing_quote_v1(p_context jsonb, p_policy jsonb)
 RETURNS TABLE(currency text, total_amount numeric, breakdown jsonb, debug jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_policy JSONB := COALESCE(p_policy, '{}'::jsonb);
  v_context JSONB := COALESCE(p_context, '{}'::jsonb);
  v_rules JSONB := COALESCE(v_policy->'rules', '[]'::jsonb);
  v_currency TEXT := COALESCE(
    NULLIF(v_policy->>'currency', ''),
    public.organization_currency_v1(public.mapping_studio_try_uuid_v1(v_context->>'organization_id'))
  );
  v_decimals INT := 2;

  v_service_type TEXT := NULLIF(v_context->>'service_type', '');
  v_service_level TEXT := NULLIF(v_context->>'service_level', '');
  v_zone_id UUID := NULL;
  v_distance_km NUMERIC := NULL;
  v_box_count INT := NULL;
  v_cod_amount NUMERIC := NULL;

  v_best_rule JSONB := NULL;
  v_best_idx INT := NULL;
  v_best_priority INT := -1;

  v_rule RECORD;
  v_match JSONB;
  v_components JSONB;
  v_component JSONB;

  v_component_type TEXT;
  v_component_amount NUMERIC;
  v_component_value NUMERIC;
  v_component_min NUMERIC;
  v_component_max NUMERIC;

  v_total NUMERIC := 0;
  v_min_total NUMERIC := NULL;
  v_max_total NUMERIC := NULL;
  v_out_breakdown JSONB := '[]'::jsonb;

  -- v3 enterprise component helpers
  v_key TEXT := NULL;
  v_included NUMERIC := 0;
  v_quantity NUMERIC := 0;
  v_base NUMERIC := 0;
  v_break_item JSONB := NULL;
BEGIN
  IF jsonb_typeof(v_policy) <> 'object' THEN
    v_policy := '{}'::jsonb;
  END IF;
  IF jsonb_typeof(v_context) <> 'object' THEN
    v_context := '{}'::jsonb;
  END IF;

  BEGIN v_decimals := COALESCE(NULLIF((v_policy #>> '{rounding,decimals}'), '')::INT, 2); EXCEPTION WHEN others THEN v_decimals := 2; END;

  IF COALESCE((v_policy->>'enabled')::BOOLEAN, TRUE) IS NOT TRUE THEN
    RETURN QUERY
    SELECT v_currency, NULL::NUMERIC, '[]'::jsonb, jsonb_build_object('status', 'disabled');
    RETURN;
  END IF;

  BEGIN v_zone_id := NULLIF(v_context->>'zone_id', '')::UUID; EXCEPTION WHEN others THEN v_zone_id := NULL; END;
  BEGIN v_distance_km := NULLIF(v_context->>'distance_km', '')::NUMERIC; EXCEPTION WHEN others THEN v_distance_km := NULL; END;
  BEGIN v_box_count := NULLIF(v_context->>'box_count', '')::INT; EXCEPTION WHEN others THEN v_box_count := NULL; END;
  BEGIN v_cod_amount := NULLIF(v_context->>'cod_amount', '')::NUMERIC; EXCEPTION WHEN others THEN v_cod_amount := NULL; END;

  IF jsonb_typeof(v_rules) <> 'array' THEN
    v_rules := '[]'::jsonb;
  END IF;

  FOR v_rule IN
    SELECT value AS rule, ordinality AS idx
    FROM jsonb_array_elements(v_rules) WITH ORDINALITY
  LOOP
    DECLARE
      v_priority INT := 0;
      v_active BOOLEAN := TRUE;
      v_match_ok BOOLEAN := TRUE;
      v_zone_text TEXT := NULL;
      v_min_km NUMERIC := NULL;
      v_max_km NUMERIC := NULL;
      v_min_boxes INT := NULL;
      v_max_boxes INT := NULL;
      v_min_cod NUMERIC := NULL;
      v_max_cod NUMERIC := NULL;
    BEGIN
      BEGIN v_priority := COALESCE(NULLIF((v_rule.rule->>'priority'), '')::INT, 0); EXCEPTION WHEN others THEN v_priority := 0; END;
      BEGIN v_active := COALESCE((v_rule.rule->>'is_active')::BOOLEAN, TRUE); EXCEPTION WHEN others THEN v_active := TRUE; END;
      IF v_active IS NOT TRUE THEN
        CONTINUE;
      END IF;

      v_match := COALESCE(v_rule.rule->'match', '{}'::jsonb);
      IF jsonb_typeof(v_match) <> 'object' THEN
        v_match := '{}'::jsonb;
      END IF;

      IF NULLIF(v_match->>'service_type', '') IS NOT NULL AND NULLIF(v_match->>'service_type', '') IS DISTINCT FROM v_service_type THEN
        v_match_ok := FALSE;
      END IF;
      IF NULLIF(v_match->>'service_level', '') IS NOT NULL AND NULLIF(v_match->>'service_level', '') IS DISTINCT FROM v_service_level THEN
        v_match_ok := FALSE;
      END IF;

      v_zone_text := NULLIF(v_match->>'zone_id', '');
      IF v_zone_text IS NOT NULL THEN
        IF v_zone_id IS NULL OR v_zone_text IS DISTINCT FROM v_zone_id::text THEN
          v_match_ok := FALSE;
        END IF;
      END IF;

      BEGIN v_min_km := NULLIF(v_match->>'distance_km_min', '')::NUMERIC; EXCEPTION WHEN others THEN v_min_km := NULL; END;
      BEGIN v_max_km := NULLIF(v_match->>'distance_km_max', '')::NUMERIC; EXCEPTION WHEN others THEN v_max_km := NULL; END;

      IF v_min_km IS NOT NULL AND (v_distance_km IS NULL OR v_distance_km < v_min_km) THEN
        v_match_ok := FALSE;
      END IF;
      IF v_max_km IS NOT NULL AND (v_distance_km IS NULL OR v_distance_km > v_max_km) THEN
        v_match_ok := FALSE;
      END IF;

      BEGIN v_min_boxes := NULLIF(v_match->>'box_count_min', '')::INT; EXCEPTION WHEN others THEN v_min_boxes := NULL; END;
      BEGIN v_max_boxes := NULLIF(v_match->>'box_count_max', '')::INT; EXCEPTION WHEN others THEN v_max_boxes := NULL; END;

      IF v_min_boxes IS NOT NULL AND (v_box_count IS NULL OR v_box_count < v_min_boxes) THEN
        v_match_ok := FALSE;
      END IF;
      IF v_max_boxes IS NOT NULL AND (v_box_count IS NULL OR v_box_count > v_max_boxes) THEN
        v_match_ok := FALSE;
      END IF;

      BEGIN v_min_cod := NULLIF(v_match->>'cod_amount_min', '')::NUMERIC; EXCEPTION WHEN others THEN v_min_cod := NULL; END;
      BEGIN v_max_cod := NULLIF(v_match->>'cod_amount_max', '')::NUMERIC; EXCEPTION WHEN others THEN v_max_cod := NULL; END;

      IF v_min_cod IS NOT NULL AND (v_cod_amount IS NULL OR v_cod_amount < v_min_cod) THEN
        v_match_ok := FALSE;
      END IF;
      IF v_max_cod IS NOT NULL AND (v_cod_amount IS NULL OR v_cod_amount > v_max_cod) THEN
        v_match_ok := FALSE;
      END IF;

      IF v_match_ok IS NOT TRUE THEN
        CONTINUE;
      END IF;

      IF v_priority > v_best_priority THEN
        v_best_rule := v_rule.rule;
        v_best_idx := v_rule.idx;
        v_best_priority := v_priority;
      END IF;
    END;
  END LOOP;

  IF v_best_rule IS NULL THEN
    RETURN QUERY
    SELECT v_currency, NULL::NUMERIC, '[]'::jsonb, jsonb_build_object('status', 'no_match');
    RETURN;
  END IF;

  v_components := COALESCE(v_best_rule->'components', '[]'::jsonb);
  IF jsonb_typeof(v_components) <> 'array' THEN
    v_components := '[]'::jsonb;
  END IF;

  BEGIN v_min_total := NULLIF(v_best_rule->>'min_total', '')::NUMERIC; EXCEPTION WHEN others THEN v_min_total := NULL; END;
  BEGIN v_max_total := NULLIF(v_best_rule->>'max_total', '')::NUMERIC; EXCEPTION WHEN others THEN v_max_total := NULL; END;

  v_total := 0;
  v_out_breakdown := '[]'::jsonb;

  FOR v_component IN SELECT value FROM jsonb_array_elements(v_components)
  LOOP
    v_component_type := NULLIF(v_component->>'type', '');
    BEGIN v_component_amount := NULLIF(v_component->>'amount', '')::NUMERIC; EXCEPTION WHEN others THEN v_component_amount := NULL; END;
    BEGIN v_component_min := NULLIF(v_component->>'min_value', '')::NUMERIC; EXCEPTION WHEN others THEN v_component_min := NULL; END;
    BEGIN v_component_max := NULLIF(v_component->>'max_value', '')::NUMERIC; EXCEPTION WHEN others THEN v_component_max := NULL; END;

    IF v_component_type IS NULL THEN
      CONTINUE;
    END IF;

    v_component_value := NULL;
    v_break_item := NULL;
    v_key := NULL;
    v_included := 0;
    v_quantity := 0;
    v_base := 0;

    IF v_component_type = 'flat' THEN
      v_component_value := COALESCE(v_component_amount, 0);
    ELSIF v_component_type = 'distance_km' THEN
      v_component_value := COALESCE(v_component_amount, 0) * GREATEST(COALESCE(v_distance_km, 0), 0);
    ELSIF v_component_type = 'distance_km_above' THEN
      DECLARE v_threshold_km NUMERIC := NULL;
      BEGIN
        BEGIN v_threshold_km := NULLIF(v_component->>'threshold_km', '')::NUMERIC; EXCEPTION WHEN others THEN v_threshold_km := NULL; END;
        v_component_value := COALESCE(v_component_amount, 0) * GREATEST(GREATEST(COALESCE(v_distance_km, 0), 0) - COALESCE(v_threshold_km, 0), 0);
      END;
    ELSIF v_component_type = 'distance_km_band' THEN
      DECLARE
        v_band_min NUMERIC := NULL;
        v_band_max NUMERIC := NULL;
        v_band_km NUMERIC := 0;
        v_dist NUMERIC := GREATEST(COALESCE(v_distance_km, 0), 0);
      BEGIN
        BEGIN v_band_min := NULLIF(v_component->>'min_km', '')::NUMERIC; EXCEPTION WHEN others THEN v_band_min := NULL; END;
        BEGIN v_band_max := NULLIF(v_component->>'max_km', '')::NUMERIC; EXCEPTION WHEN others THEN v_band_max := NULL; END;
        v_band_km := GREATEST(LEAST(v_dist, COALESCE(v_band_max, v_dist)) - COALESCE(v_band_min, 0), 0);
        v_component_value := COALESCE(v_component_amount, 0) * v_band_km;
      END;
    ELSIF v_component_type = 'box_count' THEN
      v_component_value := COALESCE(v_component_amount, 0) * COALESCE(v_box_count, 1);
    ELSIF v_component_type = 'cod_pct' THEN
      v_component_value := CASE
        WHEN GREATEST(COALESCE(v_cod_amount, 0), 0) > 0
          THEN (COALESCE(v_component_amount, 0) / 100) * GREATEST(COALESCE(v_cod_amount, 0), 0)
        ELSE 0
      END;
    ELSIF v_component_type = 'cod_flat' THEN
      v_component_value := CASE WHEN GREATEST(COALESCE(v_cod_amount, 0), 0) > 0 THEN COALESCE(v_component_amount, 0) ELSE 0 END;
    ELSIF v_component_type = 'multiplier' THEN
      v_key := NULLIF(v_component->>'key', '');
      IF v_key IS NULL THEN
        CONTINUE;
      END IF;
      BEGIN v_included := COALESCE(NULLIF(v_component->>'included', '')::NUMERIC, 0); EXCEPTION WHEN others THEN v_included := 0; END;
      BEGIN v_quantity := NULLIF(v_context->>v_key, '')::NUMERIC; EXCEPTION WHEN others THEN v_quantity := NULL; END;
      v_quantity := GREATEST(COALESCE(v_quantity, 0) - COALESCE(v_included, 0), 0);
      v_component_value := COALESCE(v_component_amount, 0) * COALESCE(v_quantity, 0);
    ELSIF v_component_type = 'pct_of' THEN
      v_key := NULLIF(v_component->>'key', '');
      IF v_key IS NULL THEN
        CONTINUE;
      END IF;
      BEGIN v_base := NULLIF(v_context->>v_key, '')::NUMERIC; EXCEPTION WHEN others THEN v_base := NULL; END;
      v_base := COALESCE(v_base, 0);
      v_component_value := (COALESCE(v_component_amount, 0) / 100) * v_base;
    ELSIF v_component_type = 'pct_total' THEN
      v_base := COALESCE(v_total, 0);
      v_component_value := (COALESCE(v_component_amount, 0) / 100) * v_base;
    ELSE
      CONTINUE;
    END IF;

    IF v_component_value IS NOT NULL THEN
      IF v_component_type LIKE 'cod_%' AND GREATEST(COALESCE(v_cod_amount, 0), 0) <= 0 THEN
        NULL;
      ELSE
        IF v_component_min IS NOT NULL THEN
          v_component_value := GREATEST(v_component_value, v_component_min);
        END IF;
        IF v_component_max IS NOT NULL THEN
          v_component_value := LEAST(v_component_value, v_component_max);
        END IF;
      END IF;
    END IF;

    v_total := v_total + COALESCE(v_component_value, 0);

    v_break_item := jsonb_build_object(
      'type', v_component_type,
      'amount', v_component_amount,
      'value', v_component_value
    );

    IF v_component_type = 'multiplier' THEN
      v_break_item := v_break_item || jsonb_build_object('key', v_key, 'included', v_included, 'quantity', v_quantity);
    ELSIF v_component_type = 'pct_of' THEN
      v_break_item := v_break_item || jsonb_build_object('key', v_key, 'base', v_base);
    ELSIF v_component_type = 'pct_total' THEN
      v_break_item := v_break_item || jsonb_build_object('base', v_base);
    END IF;

    v_out_breakdown := v_out_breakdown || jsonb_build_array(v_break_item);
  END LOOP;

  IF v_min_total IS NOT NULL THEN
    v_total := GREATEST(v_total, v_min_total);
  END IF;
  IF v_max_total IS NOT NULL THEN
    v_total := LEAST(v_total, v_max_total);
  END IF;

  v_total := round(v_total, v_decimals);

  RETURN QUERY
  SELECT
    v_currency,
    v_total,
    v_out_breakdown,
    jsonb_build_object(
      'status', 'priced',
      'rule_index', v_best_idx,
      'rule_priority', v_best_priority
    );
END;
$function$;

-- The only caller of the price calculation now says which organization it is for.
CREATE OR REPLACE FUNCTION public.quote_and_promise_v1(p_policy_context jsonb, p_zone_id uuid, p_service_type text, p_service_level text, p_distance_km numeric DEFAULT NULL::numeric, p_box_count integer DEFAULT NULL::integer, p_cod_amount numeric DEFAULT NULL::numeric, p_now timestamp with time zone DEFAULT NULL::timestamp with time zone, p_promised_delivery_date date DEFAULT NULL::date, p_resource_type text DEFAULT 'quote_request'::text, p_resource_id uuid DEFAULT NULL::uuid, p_decision_point text DEFAULT 'quote_and_promise_v1'::text, p_decision_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_now TIMESTAMPTZ := COALESCE(p_now, now());
  v_policy_ctx JSONB := COALESCE(p_policy_context, '{}'::jsonb);
  v_org_id UUID := NULL;

  v_branch_id UUID := NULL;
  v_city_id UUID := NULL;
  v_timezone TEXT := NULL;

  v_promise_row RECORD;
  v_pricing_row RECORD;
  v_cod_row RECORD;
  v_settlement_row RECORD;
  v_has_promise_row BOOLEAN := FALSE;
  v_has_pricing_row BOOLEAN := FALSE;
  v_has_cod_row BOOLEAN := FALSE;
  v_has_settlement_row BOOLEAN := FALSE;

  v_promise_policy JSONB := '{}'::jsonb;
  v_pricing_policy JSONB := '{}'::jsonb;
  v_cod_policy JSONB := '{}'::jsonb;
  v_settlement_policy JSONB := '{}'::jsonb;

  v_promise RECORD;
  v_quote RECORD;

  v_promise_settings_resolution_id UUID := NULL;
  v_pricing_settings_resolution_id UUID := NULL;
  v_cod_settings_resolution_id UUID := NULL;
  v_settlement_settings_resolution_id UUID := NULL;

  v_actor_system TEXT := NULLIF(btrim(COALESCE(current_setting('app.actor_system', true), '')), '');
  v_resource_id UUID := COALESCE(p_resource_id, gen_random_uuid());
  v_outcome TEXT := 'computed';
  v_decision_id UUID := NULL;
BEGIN
  IF jsonb_typeof(v_policy_ctx) <> 'object' THEN
    RAISE EXCEPTION 'quote_and_promise_v1 expects policy_context as a JSON object'
      USING ERRCODE = '23514';
  END IF;

  BEGIN v_org_id := NULLIF(v_policy_ctx->>'organization_id', '')::UUID; EXCEPTION WHEN others THEN v_org_id := NULL; END;
  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'quote_and_promise_v1 missing policy_context.organization_id'
      USING ERRCODE = '23514';
  END IF;

  IF p_zone_id IS NULL THEN
    RAISE EXCEPTION 'quote_and_promise_v1 requires zone_id'
      USING ERRCODE = '23514';
  END IF;

  -- Best-effort branch resolution for resource-scope policies; quoting can still proceed when unmapped.
  v_branch_id := public.resolve_branch_id_for_zone(p_zone_id);

  -- Best-effort: derive city_id for richer matching (zone_districts -> canonical_districts).
  BEGIN
    SELECT cd.city_id
      INTO v_city_id
      FROM public.zone_districts zd
      JOIN public.canonical_districts cd ON cd.id = zd.canonical_district_id
     WHERE zd.zone_id = p_zone_id
     LIMIT 1;
  EXCEPTION
    WHEN others THEN
      v_city_id := NULL;
  END;

  IF v_branch_id IS NOT NULL THEN
    v_policy_ctx := jsonb_set(v_policy_ctx, '{resource_id}', to_jsonb(v_branch_id), TRUE);
  END IF;

  -- Resolve policies via canonical ladder (agreement-as-resolution).
  SELECT * INTO v_promise_row FROM public.resolve_shipment_promise_policy(v_policy_ctx) LIMIT 1;
  v_has_promise_row := FOUND;
  IF v_has_promise_row AND v_promise_row.value IS NOT NULL THEN
    v_promise_policy := v_promise_row.value;
  END IF;

  SELECT * INTO v_pricing_row FROM public.resolve_pricing_policy(v_policy_ctx) LIMIT 1;
  v_has_pricing_row := FOUND;
  IF v_has_pricing_row AND v_pricing_row.value IS NOT NULL THEN
    v_pricing_policy := v_pricing_row.value;
  END IF;

  SELECT * INTO v_cod_row FROM public.resolve_cod_policy(v_policy_ctx) LIMIT 1;
  v_has_cod_row := FOUND;
  IF v_has_cod_row AND v_cod_row.value IS NOT NULL THEN
    v_cod_policy := v_cod_row.value;
  END IF;

  SELECT * INTO v_settlement_row FROM public.resolve_settlement_policy(v_policy_ctx) LIMIT 1;
  v_has_settlement_row := FOUND;
  IF v_has_settlement_row AND v_settlement_row.value IS NOT NULL THEN
    v_settlement_policy := v_settlement_row.value;
  END IF;

  -- Determine effective timezone: branch timezone when enabled + present; otherwise policy timezone (or UTC).
  BEGIN
    IF v_branch_id IS NOT NULL AND COALESCE((v_promise_policy->>'use_branch_timezone')::BOOLEAN, TRUE) THEN
      SELECT b.timezone
        INTO v_timezone
        FROM public.branches b
       WHERE b.id = v_branch_id;
    END IF;
  EXCEPTION
    WHEN others THEN
      v_timezone := NULL;
  END;
  v_timezone := COALESCE(NULLIF(v_timezone, ''), NULLIF(v_promise_policy->>'timezone', ''), 'UTC');

  -- Compute (pure) promise + quote.
  SELECT *
    INTO v_promise
    FROM public.compute_shipment_promise_v2(
      p_now := v_now,
      p_timezone := v_timezone,
      p_context := jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_org_id,
        'branch_id', v_branch_id,
        'zone_id', p_zone_id,
        'city_id', v_city_id,
        'service_type', NULLIF(p_service_type, ''),
        'service_level', NULLIF(p_service_level, '')
      )),
      p_policy := v_promise_policy,
      p_promised_delivery_date := p_promised_delivery_date
    )
   LIMIT 1;

  SELECT *
    INTO v_quote
    FROM public.compute_pricing_quote_v1(
      p_context := jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_org_id,
        'service_type', NULLIF(p_service_type, ''),
        'service_level', NULLIF(p_service_level, ''),
        'zone_id', p_zone_id,
        'distance_km', p_distance_km,
        'box_count', p_box_count,
        'cod_amount', p_cod_amount
      )),
      p_policy := v_pricing_policy
    )
   LIMIT 1;

  IF v_promise.promised_delivery_date IS NULL AND v_quote.total_amount IS NULL THEN
    v_outcome := 'uncomputable';
  ELSIF v_promise.promised_delivery_date IS NULL OR v_quote.total_amount IS NULL THEN
    v_outcome := 'partial';
  END IF;

  -- Record settings provenance (one row per category when available).
  IF v_has_promise_row AND v_promise_row.settings_id IS NOT NULL THEN
    v_promise_settings_resolution_id := public.log_settings_resolution(
      p_organization_id := v_org_id,
      p_category := 'shipment_promise_policy',
      p_winning_scope_type := COALESCE(v_promise_row.scope_type, 'global'),
      p_winning_scope_id := v_promise_row.scope_id,
      p_winning_settings_id := v_promise_row.settings_id,
      p_winning_settings_version_id := v_promise_row.settings_version_id,
      p_winning_version := COALESCE(v_promise_row.version, 1),
      p_scope_path := COALESCE(v_promise_row.scope_path, '[]'::jsonb),
      p_inputs := jsonb_strip_nulls(jsonb_build_object(
        'decision_point', p_decision_point,
        'resource_type', p_resource_type,
        'resource_id', v_resource_id,
        'branch_id', v_branch_id,
        'zone_id', p_zone_id,
        'city_id', v_city_id,
        'policy_context', v_policy_ctx,
        'compute_context', jsonb_strip_nulls(jsonb_build_object(
          'organization_id', v_org_id,
          'branch_id', v_branch_id,
          'zone_id', p_zone_id,
          'city_id', v_city_id,
          'service_type', NULLIF(p_service_type, ''),
          'service_level', NULLIF(p_service_level, '')
        )),
        'now', v_now,
        'timezone', v_timezone,
        'promise_debug', v_promise.debug
      )),
      p_merge_notes := NULL
    );
  END IF;

  IF v_has_pricing_row AND v_pricing_row.settings_id IS NOT NULL THEN
    v_pricing_settings_resolution_id := public.log_settings_resolution(
      p_organization_id := v_org_id,
      p_category := 'pricing_policy',
      p_winning_scope_type := COALESCE(v_pricing_row.scope_type, 'global'),
      p_winning_scope_id := v_pricing_row.scope_id,
      p_winning_settings_id := v_pricing_row.settings_id,
      p_winning_settings_version_id := v_pricing_row.settings_version_id,
      p_winning_version := COALESCE(v_pricing_row.version, 1),
      p_scope_path := COALESCE(v_pricing_row.scope_path, '[]'::jsonb),
      p_inputs := jsonb_strip_nulls(jsonb_build_object(
        'decision_point', p_decision_point,
        'resource_type', p_resource_type,
        'resource_id', v_resource_id,
        'branch_id', v_branch_id,
        'zone_id', p_zone_id,
        'policy_context', v_policy_ctx,
        'compute_context', jsonb_strip_nulls(jsonb_build_object(
          'service_type', NULLIF(p_service_type, ''),
          'service_level', NULLIF(p_service_level, ''),
          'zone_id', p_zone_id,
          'distance_km', p_distance_km,
          'box_count', p_box_count,
          'cod_amount', p_cod_amount
        )),
        'quote_debug', v_quote.debug,
        'quote_breakdown', v_quote.breakdown
      )),
      p_merge_notes := NULL
    );
  END IF;

  IF v_has_cod_row AND v_cod_row.settings_id IS NOT NULL THEN
    v_cod_settings_resolution_id := public.log_settings_resolution(
      p_organization_id := v_org_id,
      p_category := 'cod_policy',
      p_winning_scope_type := COALESCE(v_cod_row.scope_type, 'global'),
      p_winning_scope_id := v_cod_row.scope_id,
      p_winning_settings_id := v_cod_row.settings_id,
      p_winning_settings_version_id := v_cod_row.settings_version_id,
      p_winning_version := COALESCE(v_cod_row.version, 1),
      p_scope_path := COALESCE(v_cod_row.scope_path, '[]'::jsonb),
      p_inputs := jsonb_strip_nulls(jsonb_build_object(
        'decision_point', p_decision_point,
        'resource_type', p_resource_type,
        'resource_id', v_resource_id,
        'branch_id', v_branch_id,
        'zone_id', p_zone_id,
        'policy_context', v_policy_ctx
      )),
      p_merge_notes := NULL
    );
  END IF;

  IF v_has_settlement_row AND v_settlement_row.settings_id IS NOT NULL THEN
    v_settlement_settings_resolution_id := public.log_settings_resolution(
      p_organization_id := v_org_id,
      p_category := 'settlement_policy',
      p_winning_scope_type := COALESCE(v_settlement_row.scope_type, 'global'),
      p_winning_scope_id := v_settlement_row.scope_id,
      p_winning_settings_id := v_settlement_row.settings_id,
      p_winning_settings_version_id := v_settlement_row.settings_version_id,
      p_winning_version := COALESCE(v_settlement_row.version, 1),
      p_scope_path := COALESCE(v_settlement_row.scope_path, '[]'::jsonb),
      p_inputs := jsonb_strip_nulls(jsonb_build_object(
        'decision_point', p_decision_point,
        'resource_type', p_resource_type,
        'resource_id', v_resource_id,
        'branch_id', v_branch_id,
        'zone_id', p_zone_id,
        'policy_context', v_policy_ctx
      )),
      p_merge_notes := NULL
    );
  END IF;

  -- Decision artifact (SSOT): decision_log (single record; references pricing resolution by default).
  v_decision_id := public.log_decision(
    p_organization_id := v_org_id,
    p_decision_category := 'quote_promise',
    p_resource_type := COALESCE(NULLIF(btrim(p_resource_type), ''), 'quote_request'),
    p_resource_id := v_resource_id,
    p_decision_point := COALESCE(NULLIF(btrim(p_decision_point), ''), 'quote_and_promise_v1'),
    p_decision_outcome := v_outcome,
    p_performed_by_system := COALESCE(v_actor_system, 'quote_and_promise'),
    p_correlation_id := NULL,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'policy_context', v_policy_ctx,
      'zone_id', p_zone_id,
      'branch_id', v_branch_id,
      'city_id', v_city_id,
      'timezone', v_timezone,
      'service_type', NULLIF(p_service_type, ''),
      'service_level', NULLIF(p_service_level, ''),
      'distance_km', p_distance_km,
      'box_count', p_box_count,
      'cod_amount', p_cod_amount,
      'settings_resolution_ids', jsonb_strip_nulls(jsonb_build_object(
        'shipment_promise_policy', v_promise_settings_resolution_id,
        'pricing_policy', v_pricing_settings_resolution_id,
        'cod_policy', v_cod_settings_resolution_id,
        'settlement_policy', v_settlement_settings_resolution_id
      )),
      'promise_debug', v_promise.debug,
      'quote_debug', v_quote.debug
    )),
    p_decision_reason := p_decision_reason,
    p_settings_resolution_id := COALESCE(v_pricing_settings_resolution_id, v_promise_settings_resolution_id)
  );

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'status', v_outcome,
    'decision_log_id', v_decision_id,
    'organization_id', v_org_id,
    'resource_type', COALESCE(NULLIF(btrim(p_resource_type), ''), 'quote_request'),
    'resource_id', v_resource_id,
    'zone_id', p_zone_id,
    'branch_id', v_branch_id,
    'timezone', v_timezone,
    'quote', jsonb_build_object(
      'currency', v_quote.currency,
      'total_amount', v_quote.total_amount,
      'breakdown', COALESCE(v_quote.breakdown, '[]'::jsonb),
      'debug', COALESCE(v_quote.debug, '{}'::jsonb)
    ),
    'promise', jsonb_build_object(
      'promised_delivery_date', v_promise.promised_delivery_date,
      'promised_delivery_at', v_promise.promised_delivery_at,
      'promised_window_start_at', v_promise.promised_window_start_at,
      'promised_window_end_at', v_promise.promised_window_end_at,
      'debug', COALESCE(v_promise.debug, '{}'::jsonb)
    ),
    'terms', jsonb_strip_nulls(jsonb_build_object(
      'shipment_promise_policy', CASE WHEN v_has_promise_row AND v_promise_row.settings_id IS NOT NULL THEN jsonb_build_object(
        'settings_id', v_promise_row.settings_id,
        'settings_version_id', v_promise_row.settings_version_id,
        'scope_type', v_promise_row.scope_type,
        'scope_id', v_promise_row.scope_id,
        'version', v_promise_row.version,
        'scope_path', v_promise_row.scope_path
      ) END,
      'pricing_policy', CASE WHEN v_has_pricing_row AND v_pricing_row.settings_id IS NOT NULL THEN jsonb_build_object(
        'settings_id', v_pricing_row.settings_id,
        'settings_version_id', v_pricing_row.settings_version_id,
        'scope_type', v_pricing_row.scope_type,
        'scope_id', v_pricing_row.scope_id,
        'version', v_pricing_row.version,
        'scope_path', v_pricing_row.scope_path
      ) END,
      'cod_policy', CASE WHEN v_has_cod_row AND v_cod_row.settings_id IS NOT NULL THEN jsonb_build_object(
        'settings_id', v_cod_row.settings_id,
        'settings_version_id', v_cod_row.settings_version_id,
        'scope_type', v_cod_row.scope_type,
        'scope_id', v_cod_row.scope_id,
        'version', v_cod_row.version,
        'scope_path', v_cod_row.scope_path
      ) END,
      'settlement_policy', CASE WHEN v_has_settlement_row AND v_settlement_row.settings_id IS NOT NULL THEN jsonb_build_object(
        'settings_id', v_settlement_row.settings_id,
        'settings_version_id', v_settlement_row.settings_version_id,
        'scope_type', v_settlement_row.scope_type,
        'scope_id', v_settlement_row.scope_id,
        'version', v_settlement_row.version,
        'scope_path', v_settlement_row.scope_path
      ) END
    )),
    'settings_resolution_ids', jsonb_strip_nulls(jsonb_build_object(
      'shipment_promise_policy', v_promise_settings_resolution_id,
      'pricing_policy', v_pricing_settings_resolution_id,
      'cod_policy', v_cod_settings_resolution_id,
      'settlement_policy', v_settlement_settings_resolution_id
    ))
  ));
END;
$function$;

-- 5. Marketplace settlements ----------------------------------------------------------------------

-- Both organizations of a contract are booked by one caller, so section 1 is used here.
CREATE OR REPLACE FUNCTION public.marketplace_record_finance_event_v1(p_organization_id uuid, p_event_type text, p_direction text, p_amount numeric, p_currency text, p_subject_type text, p_subject_id uuid, p_metadata jsonb DEFAULT '{}'::jsonb, p_idempotency_key text DEFAULT NULL::text)
 RETURNS TABLE(finance_event_id uuid, occurred_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_rows RECORD;
BEGIN
  occurred_at := now();

  SELECT *
    INTO v_rows
    FROM public.record_finance_event_v1(
      jsonb_build_object(
        'organization_id', p_organization_id,
        'event_type', COALESCE(NULLIF(btrim(COALESCE(p_event_type, '')), ''), 'marketplace_settlement'),
        'direction', COALESCE(NULLIF(btrim(COALESCE(p_direction, '')), ''), 'debit'),
        'amount', COALESCE(p_amount, 0),
        'currency', COALESCE(NULLIF(btrim(COALESCE(p_currency, '')), ''), public.organization_currency_v1(p_organization_id)),
        'account_type', 'company',
        'account_id', p_organization_id,
        'subject_type', COALESCE(NULLIF(btrim(COALESCE(p_subject_type, '')), ''), 'marketplace_contract'),
        'subject_id', p_subject_id,
        'idempotency_key', NULLIF(btrim(COALESCE(p_idempotency_key, '')), ''),
        'occurred_at', occurred_at,
        'metadata', COALESCE(p_metadata, '{}'::jsonb)
      )
    );

  finance_event_id := v_rows.finance_event_id;
  RETURN NEXT;
END;
$function$;

-- Without an agreed currency both sides are booked in the currency of the paying organization.
CREATE OR REPLACE FUNCTION public.marketplace_post_completed_settlement_v1(p_work_package_id uuid, p_metadata jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_wp public.marketplace_work_packages%ROWTYPE;
  v_contract public.marketplace_contracts%ROWTYPE;
  v_award public.marketplace_awards%ROWTYPE;
  v_offer public.marketplace_offers%ROWTYPE;
  v_request public.marketplace_requests%ROWTYPE;
  v_amount NUMERIC := NULL;
  v_currency TEXT;
  v_requester_finance UUID;
  v_supplier_finance UUID;
  v_requester_finance_at TIMESTAMPTZ;
  v_supplier_finance_at TIMESTAMPTZ;
  v_requester_batch UUID;
  v_supplier_batch UUID;
BEGIN
  SELECT * INTO v_wp FROM public.marketplace_work_packages WHERE id = p_work_package_id FOR UPDATE;
  SELECT * INTO v_contract FROM public.marketplace_contracts WHERE id = v_wp.contract_id FOR UPDATE;
  SELECT * INTO v_award FROM public.marketplace_awards WHERE id = v_wp.award_id FOR UPDATE;
  SELECT * INTO v_offer FROM public.marketplace_offers WHERE id = v_award.offer_id FOR UPDATE;
  SELECT * INTO v_request FROM public.marketplace_requests WHERE id = v_wp.request_id FOR UPDATE;

  IF v_contract.settlement_mode_key <> 'auto_recorded_internal' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'settlement_mode_not_supported'));
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.settlement_batches batch
     WHERE batch.scope_type = 'marketplace_contract'
       AND batch.subject_type = 'marketplace_contract'
       AND batch.subject_id = v_contract.id
       AND batch.status = 'posted'
       AND (
         (batch.organization_id = v_contract.requester_organization_id
          AND batch.idempotency_key = format('marketplace:%s:requester:settlement_reversal:billing_batch', v_wp.id))
         OR
         (batch.organization_id = v_contract.supplier_organization_id
          AND batch.idempotency_key = format('marketplace:%s:supplier:settlement_reversal:payout_batch', v_wp.id))
       )
  ) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'settlement_already_reversed'));
  END IF;

  IF v_wp.status NOT IN ('completed', 'settled') THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'work_package_not_ready_for_settlement'));
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.marketplace_disputes d
     WHERE (d.contract_id = v_contract.id OR d.work_package_id = v_wp.id)
       AND d.status IN ('open', 'under_review')
  ) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'open_dispute_exists'));
  END IF;

  IF v_wp.status = 'settled' AND v_contract.status = 'settled' AND v_request.status = 'settled' THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'id', v_wp.id,
      'status', 'settled',
      'already_settled', TRUE
    );
  END IF;

  BEGIN
    v_amount := COALESCE(
      NULLIF(v_offer.pricing->>'amount', '')::numeric,
      NULLIF(v_award.award_terms->>'amount', '')::numeric,
      NULLIF(v_contract.terms->>'amount', '')::numeric,
      NULLIF(v_request.request_details->>'amount', '')::numeric,
      NULLIF(v_request.request_details->>'budget_amount', '')::numeric
    );
  EXCEPTION
    WHEN others THEN
      v_amount := NULL;
  END;

  v_currency := COALESCE(
    NULLIF(v_offer.pricing->>'currency', ''),
    NULLIF(v_award.award_terms->>'currency', ''),
    NULLIF(v_contract.terms->>'currency', ''),
    NULLIF(v_request.request_details->>'currency', ''),
    public.organization_currency_v1(v_contract.requester_organization_id)
  );

  IF v_amount IS NULL OR v_amount <= 0 THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'settlement_amount_missing'));
  END IF;

  SELECT finance_event_id, occurred_at
    INTO v_requester_finance, v_requester_finance_at
    FROM public.marketplace_record_finance_event_v1(
      p_organization_id := v_contract.requester_organization_id,
      p_event_type := 'marketplace_payable_recorded',
      p_direction := 'debit',
      p_amount := v_amount,
      p_currency := v_currency,
      p_subject_type := 'marketplace_contract',
      p_subject_id := v_contract.id,
      p_metadata := jsonb_build_object(
        'marketplace_contract_id', v_contract.id,
        'marketplace_work_package_id', v_wp.id,
        'counterparty_organization_id', v_contract.supplier_organization_id,
        'role', 'requester'
      ) || COALESCE(p_metadata, '{}'::jsonb),
      p_idempotency_key := format('marketplace:%s:requester:settlement', v_wp.id)
    );

  SELECT finance_event_id, occurred_at
    INTO v_supplier_finance, v_supplier_finance_at
    FROM public.marketplace_record_finance_event_v1(
      p_organization_id := v_contract.supplier_organization_id,
      p_event_type := 'marketplace_receivable_recorded',
      p_direction := 'credit',
      p_amount := v_amount,
      p_currency := v_currency,
      p_subject_type := 'marketplace_contract',
      p_subject_id := v_contract.id,
      p_metadata := jsonb_build_object(
        'marketplace_contract_id', v_contract.id,
        'marketplace_work_package_id', v_wp.id,
        'counterparty_organization_id', v_contract.requester_organization_id,
        'role', 'supplier'
      ) || COALESCE(p_metadata, '{}'::jsonb),
      p_idempotency_key := format('marketplace:%s:supplier:settlement', v_wp.id)
    );

  v_requester_batch := public.marketplace_create_posted_settlement_batch_v1(
    p_organization_id := v_contract.requester_organization_id,
    p_kind := 'billing',
    p_subject_id := v_contract.id,
    p_finance_event_id := v_requester_finance,
    p_finance_occurred_at := v_requester_finance_at,
    p_metadata := jsonb_build_object(
      'marketplace_contract_id', v_contract.id,
      'marketplace_work_package_id', v_wp.id,
      'direction', 'debit'
    ) || COALESCE(p_metadata, '{}'::jsonb),
    p_idempotency_key := format('marketplace:%s:requester:settlement:billing_batch', v_wp.id)
  );

  v_supplier_batch := public.marketplace_create_posted_settlement_batch_v1(
    p_organization_id := v_contract.supplier_organization_id,
    p_kind := 'payout',
    p_subject_id := v_contract.id,
    p_finance_event_id := v_supplier_finance,
    p_finance_occurred_at := v_supplier_finance_at,
    p_metadata := jsonb_build_object(
      'marketplace_contract_id', v_contract.id,
      'marketplace_work_package_id', v_wp.id,
      'direction', 'credit'
    ) || COALESCE(p_metadata, '{}'::jsonb),
    p_idempotency_key := format('marketplace:%s:supplier:settlement:payout_batch', v_wp.id)
  );

  UPDATE public.marketplace_work_packages
     SET status = 'settled',
         metadata = jsonb_set(
           COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
           '{settlement}',
           COALESCE(metadata->'settlement', '{}'::jsonb) || jsonb_build_object(
             'settled_at', now(),
             'requester_finance_event_id', v_requester_finance,
             'supplier_finance_event_id', v_supplier_finance,
             'requester_settlement_batch_id', v_requester_batch,
             'supplier_settlement_batch_id', v_supplier_batch,
             'amount', v_amount,
             'currency', v_currency
           ),
           TRUE
         ),
         updated_at = now()
   WHERE id = v_wp.id;

  UPDATE public.marketplace_contracts
     SET status = 'settled',
         completed_at = COALESCE(completed_at, now()),
         metadata = jsonb_set(
           COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
           '{settlement}',
           COALESCE(metadata->'settlement', '{}'::jsonb) || jsonb_build_object(
             'settled_at', now(),
             'amount', v_amount,
             'currency', v_currency
           ),
           TRUE
         ),
         updated_at = now()
   WHERE id = v_contract.id;

  UPDATE public.marketplace_requests
     SET status = 'settled',
         closed_at = COALESCE(closed_at, now()),
         metadata = jsonb_set(
           COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
           '{settlement}',
           COALESCE(metadata->'settlement', '{}'::jsonb) || jsonb_build_object(
             'settled_at', now(),
             'amount', v_amount,
             'currency', v_currency
           ),
           TRUE
         ),
         updated_at = now()
   WHERE id = v_request.id;

  PERFORM public.marketplace_append_event_v1(
    COALESCE(v_org_id, v_contract.requester_organization_id),
    'marketplace_work_package',
    v_wp.id,
    'settlement.finalized',
    jsonb_build_object(
      'requester_finance_event_id', v_requester_finance,
      'supplier_finance_event_id', v_supplier_finance
    )
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'id', v_wp.id,
    'status', 'settled',
    'requester_finance_event_id', v_requester_finance,
    'supplier_finance_event_id', v_supplier_finance,
    'requester_settlement_batch_id', v_requester_batch,
    'supplier_settlement_batch_id', v_supplier_batch
  );
END;
$function$;

-- A reversal uses the currency that was booked, also when the organization has changed its own since.
CREATE OR REPLACE FUNCTION public.marketplace_settlement_reverse_v1(p_work_package_id uuid, p_reason text DEFAULT NULL::text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_wp public.marketplace_work_packages%ROWTYPE;
  v_contract public.marketplace_contracts%ROWTYPE;
  v_award public.marketplace_awards%ROWTYPE;
  v_offer public.marketplace_offers%ROWTYPE;
  v_request public.marketplace_requests%ROWTYPE;
  v_amount NUMERIC := NULL;
  v_currency TEXT;
  v_requester_finance UUID;
  v_supplier_finance UUID;
  v_requester_finance_at TIMESTAMPTZ;
  v_supplier_finance_at TIMESTAMPTZ;
  v_requester_batch UUID;
  v_supplier_batch UUID;
  v_reason TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'authenticated_user_required' USING ERRCODE = '42501';
  END IF;

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_tenant_user_required' USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_resource_capability_v1('marketplace_contracts', 'write') THEN
    RAISE EXCEPTION 'marketplace_contracts.write capability required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_contracts.write', 'tenant', v_org_id);

  SELECT *
    INTO v_wp
    FROM public.marketplace_work_packages wp
   WHERE wp.id = p_work_package_id
     AND (
       wp.requester_organization_id = v_org_id
       OR wp.supplier_organization_id = v_org_id
     )
   FOR UPDATE;

  IF v_wp.id IS NULL THEN
    RAISE EXCEPTION 'settlement contract access denied' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_contract FROM public.marketplace_contracts WHERE id = v_wp.contract_id FOR UPDATE;
  IF v_contract.id IS NULL OR (
    v_org_id IS DISTINCT FROM v_contract.requester_organization_id
    AND v_org_id IS DISTINCT FROM v_contract.supplier_organization_id
  ) THEN
    RAISE EXCEPTION 'settlement contract access denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_award FROM public.marketplace_awards WHERE id = v_wp.award_id FOR UPDATE;
  SELECT * INTO v_offer FROM public.marketplace_offers WHERE id = v_award.offer_id FOR UPDATE;
  SELECT * INTO v_request FROM public.marketplace_requests WHERE id = v_wp.request_id FOR UPDATE;

  IF v_wp.status <> 'settled' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'work_package_not_settled'));
  END IF;

  BEGIN
    v_amount := COALESCE(
      NULLIF(v_offer.pricing->>'amount', '')::numeric,
      NULLIF(v_award.award_terms->>'amount', '')::numeric,
      NULLIF(v_contract.terms->>'amount', '')::numeric,
      NULLIF(v_request.request_details->>'amount', '')::numeric,
      NULLIF(v_request.request_details->>'budget_amount', '')::numeric
    );
  EXCEPTION
    WHEN others THEN
      v_amount := NULL;
  END;

  v_currency := COALESCE(
    NULLIF(v_offer.pricing->>'currency', ''),
    NULLIF(v_award.award_terms->>'currency', ''),
    NULLIF(v_contract.terms->>'currency', ''),
    NULLIF(v_request.request_details->>'currency', ''),
    (SELECT fe.currency
       FROM public.finance_events fe
      WHERE fe.organization_id = v_contract.requester_organization_id
        AND fe.subject_type = 'marketplace_contract'
        AND fe.subject_id = v_contract.id
        AND fe.idempotency_key = format('marketplace:%s:requester:settlement', v_wp.id)
      LIMIT 1),
    public.organization_currency_v1(v_contract.requester_organization_id)
  );

  IF v_amount IS NULL OR v_amount <= 0 THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'settlement_amount_missing'));
  END IF;

  SELECT finance_event_id, occurred_at
    INTO v_requester_finance, v_requester_finance_at
    FROM public.marketplace_record_finance_event_v1(
      p_organization_id := v_contract.requester_organization_id,
      p_event_type := 'marketplace_payable_reversal',
      p_direction := 'credit',
      p_amount := v_amount,
      p_currency := v_currency,
      p_subject_type := 'marketplace_contract',
      p_subject_id := v_contract.id,
      p_metadata := jsonb_build_object(
        'marketplace_contract_id', v_contract.id,
        'marketplace_work_package_id', v_wp.id,
        'reason', v_reason,
        'role', 'requester'
      ) || COALESCE(p_metadata, '{}'::jsonb),
      p_idempotency_key := format('marketplace:%s:requester:settlement_reversal', v_wp.id)
    );

  SELECT finance_event_id, occurred_at
    INTO v_supplier_finance, v_supplier_finance_at
    FROM public.marketplace_record_finance_event_v1(
      p_organization_id := v_contract.supplier_organization_id,
      p_event_type := 'marketplace_receivable_reversal',
      p_direction := 'debit',
      p_amount := v_amount,
      p_currency := v_currency,
      p_subject_type := 'marketplace_contract',
      p_subject_id := v_contract.id,
      p_metadata := jsonb_build_object(
        'marketplace_contract_id', v_contract.id,
        'marketplace_work_package_id', v_wp.id,
        'reason', v_reason,
        'role', 'supplier'
      ) || COALESCE(p_metadata, '{}'::jsonb),
      p_idempotency_key := format('marketplace:%s:supplier:settlement_reversal', v_wp.id)
    );

  v_requester_batch := public.marketplace_create_posted_settlement_batch_v1(
    p_organization_id := v_contract.requester_organization_id,
    p_kind := 'billing',
    p_subject_id := v_contract.id,
    p_finance_event_id := v_requester_finance,
    p_finance_occurred_at := v_requester_finance_at,
    p_metadata := jsonb_build_object(
      'marketplace_contract_id', v_contract.id,
      'marketplace_work_package_id', v_wp.id,
      'direction', 'credit',
      'reason', v_reason
    ) || COALESCE(p_metadata, '{}'::jsonb),
    p_idempotency_key := format('marketplace:%s:requester:settlement_reversal:billing_batch', v_wp.id)
  );

  v_supplier_batch := public.marketplace_create_posted_settlement_batch_v1(
    p_organization_id := v_contract.supplier_organization_id,
    p_kind := 'payout',
    p_subject_id := v_contract.id,
    p_finance_event_id := v_supplier_finance,
    p_finance_occurred_at := v_supplier_finance_at,
    p_metadata := jsonb_build_object(
      'marketplace_contract_id', v_contract.id,
      'marketplace_work_package_id', v_wp.id,
      'direction', 'debit',
      'reason', v_reason
    ) || COALESCE(p_metadata, '{}'::jsonb),
    p_idempotency_key := format('marketplace:%s:supplier:settlement_reversal:payout_batch', v_wp.id)
  );

  UPDATE public.marketplace_work_packages
     SET status = 'completed',
         metadata = jsonb_set(
           COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
           '{settlement_reversal}',
           COALESCE(metadata->'settlement_reversal', '{}'::jsonb) || jsonb_build_object(
             'reversed_at', now(),
             'requester_finance_event_id', v_requester_finance,
             'supplier_finance_event_id', v_supplier_finance,
             'requester_settlement_batch_id', v_requester_batch,
             'supplier_settlement_batch_id', v_supplier_batch,
             'reason', v_reason
           ),
           TRUE
         ),
         updated_at = now()
   WHERE id = v_wp.id;

  UPDATE public.marketplace_contracts
     SET status = 'completed',
         metadata = jsonb_set(
           COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
           '{settlement_reversal}',
           COALESCE(metadata->'settlement_reversal', '{}'::jsonb) || jsonb_build_object(
             'reversed_at', now(),
             'reason', v_reason
           ),
           TRUE
         ),
         updated_at = now()
   WHERE id = v_contract.id;

  UPDATE public.marketplace_requests
     SET status = 'completed',
         metadata = jsonb_set(
           COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
           '{settlement_reversal}',
           COALESCE(metadata->'settlement_reversal', '{}'::jsonb) || jsonb_build_object(
             'reversed_at', now(),
             'reason', v_reason
           ),
           TRUE
         ),
         updated_at = now()
   WHERE id = v_request.id;

  PERFORM public.marketplace_append_event_v1(
    COALESCE(v_org_id, v_contract.requester_organization_id),
    'marketplace_work_package',
    v_wp.id,
    'settlement.reversed',
    jsonb_build_object(
      'requester_finance_event_id', v_requester_finance,
      'supplier_finance_event_id', v_supplier_finance
    )
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'id', v_wp.id,
    'status', 'completed',
    'requester_finance_event_id', v_requester_finance,
    'supplier_finance_event_id', v_supplier_finance,
    'requester_settlement_batch_id', v_requester_batch,
    'supplier_settlement_batch_id', v_supplier_batch
  );
END;
$function$;

-- 6. Service catalog of a new organization --------------------------------------------------------

-- No organization is known here, so the built-in catalog names no currency or time zone.
-- The only caller, below, fills them in; values from the onboarding policy still win.
CREATE OR REPLACE FUNCTION public.onboarding_service_catalog_defaults_v1(p_policy jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_default JSONB := jsonb_build_object(
    'enabled', TRUE,
    'create_default_branch', TRUE,
    'branch', jsonb_build_object(
      'code', 'main',
      'name', 'Main warehouse',
      'branch_type', 'warehouse'
    ),
    'levels', jsonb_build_array(
      jsonb_build_object(
        'key', 'standard',
        'name', 'Standard delivery',
        'description', 'Default next-day delivery service level.',
        'metadata', jsonb_build_object(
          'tier', 'standard',
          'priority_rank', 10,
          'sla_minutes', 1440,
          'sla_label', '24h',
          'tone', 'good'
        )
      ),
      jsonb_build_object(
        'key', 'express',
        'name', 'Express delivery',
        'description', 'Default expedited delivery service level.',
        'metadata', jsonb_build_object(
          'tier', 'express',
          'priority_rank', 20,
          'sla_minutes', 480,
          'sla_label', '8h',
          'tone', 'warn'
        )
      ),
      jsonb_build_object(
        'key', 'same_day',
        'name', 'Same-day delivery',
        'description', 'Default same-day delivery service level.',
        'metadata', jsonb_build_object(
          'tier', 'same_day',
          'priority_rank', 30,
          'sla_minutes', 240,
          'sla_label', '4h',
          'tone', 'info'
        )
      )
    ),
    'offerings', jsonb_build_array(
      jsonb_build_object(
        'key', 'standard-main',
        'level_key', 'standard',
        'display', jsonb_build_object('name', 'Standard delivery', 'slug', 'standard-delivery', 'status', 'active'),
        'base_price', 25,
        'max_weight_kg', 30,
        'priority', 10
      ),
      jsonb_build_object(
        'key', 'express-main',
        'level_key', 'express',
        'display', jsonb_build_object('name', 'Express delivery', 'slug', 'express-delivery', 'status', 'active'),
        'base_price', 45,
        'max_weight_kg', 20,
        'priority', 20
      ),
      jsonb_build_object(
        'key', 'same-day-main',
        'level_key', 'same_day',
        'display', jsonb_build_object('name', 'Same-day delivery', 'slug', 'same-day-delivery', 'status', 'active'),
        'base_price', 65,
        'max_weight_kg', 15,
        'priority', 30
      )
    )
  );
  v_config JSONB := COALESCE(p_policy #> ARRAY['service_catalog_defaults'], '{}'::jsonb);
BEGIN
  IF v_config IS NULL OR jsonb_typeof(v_config) <> 'object' THEN
    RETURN v_default;
  END IF;

  RETURN public.jsonb_deep_merge(v_default, v_config);
END;
$function$;

-- Onboarding can run before the caller belongs to the organization, so section 1 is used here.
CREATE OR REPLACE FUNCTION public.bootstrap_tenant_service_catalog_defaults_v1(p_organization_id uuid, p_policy jsonb, p_trigger_source text DEFAULT 'manual'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_catalog JSONB := public.onboarding_service_catalog_defaults_v1(p_policy);
  v_enabled BOOLEAN := public.onboarding_policy_bool_v1(p_policy, ARRAY['service_catalog_defaults', 'enabled'], TRUE);
  v_create_branch BOOLEAN := public.onboarding_policy_bool_v1(p_policy, ARRAY['service_catalog_defaults', 'create_default_branch'], TRUE);
  v_branch_config JSONB := COALESCE(v_catalog #> ARRAY['branch'], '{}'::jsonb);
  v_branch_code TEXT;
  v_branch_name TEXT;
  v_branch_type TEXT;
  v_branch_timezone TEXT;
  v_branch_id UUID;
  v_level JSONB;
  v_level_key TEXT;
  v_level_name TEXT;
  v_level_id UUID;
  v_offering JSONB;
  v_offering_key TEXT;
  v_offering_branch_code TEXT;
  v_offering_branch_id UUID;
  v_offering_id UUID;
  v_level_count INTEGER := 0;
  v_offering_count INTEGER := 0;
BEGIN
  IF p_organization_id IS NULL THEN
    RAISE EXCEPTION 'bootstrap_tenant_service_catalog_defaults_v1: organization_id is required' USING ERRCODE = '23502';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = p_organization_id) THEN
    RAISE EXCEPTION 'bootstrap_tenant_service_catalog_defaults_v1: organization % not found', p_organization_id USING ERRCODE = '23503';
  END IF;

  IF v_enabled IS FALSE THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'enabled', FALSE,
      'organization_id', p_organization_id,
      'reason', 'disabled_by_policy'
    );
  END IF;

  v_branch_code := lower(NULLIF(btrim(COALESCE(v_branch_config->>'code', 'main')), ''));
  IF v_branch_code IS NULL THEN
    v_branch_code := 'main';
  END IF;
  v_branch_name := NULLIF(btrim(COALESCE(v_branch_config->>'name', 'Main warehouse')), '');
  IF v_branch_name IS NULL THEN
    v_branch_name := 'Main warehouse';
  END IF;
  v_branch_type := NULLIF(btrim(COALESCE(v_branch_config->>'branch_type', 'warehouse')), '');
  v_branch_timezone := COALESCE(
    NULLIF(btrim(v_branch_config->>'timezone'), ''),
    public.organization_timezone_v1(p_organization_id)
  );

  IF v_create_branch THEN
    INSERT INTO public.branches (
      organization_id,
      code,
      name,
      branch_type,
      timezone,
      metadata
    )
    VALUES (
      p_organization_id,
      v_branch_code,
      v_branch_name,
      v_branch_type,
      v_branch_timezone,
      jsonb_build_object(
        'onboarding', jsonb_build_object(
          'auto_provisioned', TRUE,
          'default_key', v_branch_code,
          'trigger_source', COALESCE(NULLIF(btrim(p_trigger_source), ''), 'manual')
        )
      )
    )
    ON CONFLICT (organization_id, code) DO NOTHING;
  END IF;

  SELECT b.id
    INTO v_branch_id
    FROM public.branches b
   WHERE b.organization_id = p_organization_id
     AND b.code = v_branch_code
   LIMIT 1;

  IF v_branch_id IS NULL THEN
    SELECT b.id
      INTO v_branch_id
      FROM public.branches b
     WHERE b.organization_id = p_organization_id
       AND b.is_active IS TRUE
     ORDER BY b.created_at ASC
     LIMIT 1;
  END IF;

  IF v_branch_id IS NULL THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'enabled', TRUE,
      'organization_id', p_organization_id,
      'branch_created_or_found', FALSE,
      'service_levels_created_or_found', 0,
      'service_offerings_created_or_found', 0,
      'reason', 'no_branch_available'
    );
  END IF;

  FOR v_level IN
    SELECT value
      FROM jsonb_array_elements(COALESCE(v_catalog->'levels', '[]'::jsonb))
  LOOP
    IF jsonb_typeof(v_level) <> 'object' THEN
      CONTINUE;
    END IF;

    v_level_key := lower(NULLIF(btrim(v_level->>'key'), ''));
    v_level_name := NULLIF(btrim(v_level->>'name'), '');
    IF v_level_key IS NULL OR v_level_name IS NULL THEN
      CONTINUE;
    END IF;

    INSERT INTO public.service_levels (
      organization_id,
      key,
      name,
      description,
      is_active,
      metadata
    )
    VALUES (
      p_organization_id,
      v_level_key,
      v_level_name,
      NULLIF(btrim(v_level->>'description'), ''),
      COALESCE((v_level->>'is_active')::BOOLEAN, TRUE),
      COALESCE(v_level->'metadata', '{}'::jsonb)
      || jsonb_build_object(
        'onboarding', jsonb_build_object(
          'auto_provisioned', TRUE,
          'default_key', v_level_key,
          'trigger_source', COALESCE(NULLIF(btrim(p_trigger_source), ''), 'manual')
        )
      )
    )
    ON CONFLICT (organization_id, key) DO NOTHING;

    SELECT sl.id
      INTO v_level_id
      FROM public.service_levels sl
     WHERE sl.organization_id = p_organization_id
       AND sl.key = v_level_key
     LIMIT 1;

    IF v_level_id IS NOT NULL THEN
      v_level_count := v_level_count + 1;
    END IF;
  END LOOP;

  FOR v_offering IN
    SELECT value
      FROM jsonb_array_elements(COALESCE(v_catalog->'offerings', '[]'::jsonb))
  LOOP
    IF jsonb_typeof(v_offering) <> 'object' THEN
      CONTINUE;
    END IF;

    v_level_key := lower(NULLIF(btrim(v_offering->>'level_key'), ''));
    IF v_level_key IS NULL THEN
      CONTINUE;
    END IF;

    SELECT sl.id
      INTO v_level_id
      FROM public.service_levels sl
     WHERE sl.organization_id = p_organization_id
       AND sl.key = v_level_key
       AND sl.is_active IS TRUE
     LIMIT 1;

    IF v_level_id IS NULL THEN
      CONTINUE;
    END IF;

    v_offering_key := NULLIF(btrim(COALESCE(v_offering->>'key', format('%s-main', v_level_key))), '');
    IF v_offering_key IS NULL THEN
      v_offering_key := format('%s-main', v_level_key);
    END IF;

    v_offering_branch_code := lower(NULLIF(btrim(COALESCE(v_offering->>'branch_code', v_branch_code)), ''));
    SELECT b.id
      INTO v_offering_branch_id
      FROM public.branches b
     WHERE b.organization_id = p_organization_id
       AND b.code = COALESCE(v_offering_branch_code, v_branch_code)
     LIMIT 1;

    IF v_offering_branch_id IS NULL THEN
      v_offering_branch_id := v_branch_id;
    END IF;

    SELECT so.id
      INTO v_offering_id
      FROM public.service_offerings so
     WHERE so.service_level_id = v_level_id
       AND so.branch_id = v_offering_branch_id
       AND so.zone_id IS NULL
       AND so.metadata #>> ARRAY['onboarding', 'default_key'] = v_offering_key
     LIMIT 1;

    IF v_offering_id IS NULL THEN
      INSERT INTO public.service_offerings (
        service_level_id,
        branch_id,
        zone_id,
        priority,
        is_active,
        metadata
      )
      VALUES (
        v_level_id,
        v_offering_branch_id,
        NULL,
        COALESCE((v_offering->>'priority')::INTEGER, 0),
        COALESCE((v_offering->>'is_active')::BOOLEAN, TRUE),
        jsonb_build_object(
          'display', COALESCE(
            v_offering->'display',
            jsonb_build_object(
              'name', initcap(replace(v_level_key, '_', ' ')),
              'slug', replace(v_level_key, '_', '-'),
              'status', 'active'
            )
          ),
          'base_price', COALESCE(v_offering->'base_price', '0'::jsonb),
          'currency', COALESCE(v_offering->'currency', to_jsonb(public.organization_currency_v1(p_organization_id))),
          'max_weight_kg', COALESCE(v_offering->'max_weight_kg', '30'::jsonb),
          'onboarding', jsonb_build_object(
            'auto_provisioned', TRUE,
            'default_key', v_offering_key,
            'trigger_source', COALESCE(NULLIF(btrim(p_trigger_source), ''), 'manual')
          )
        )
      )
      RETURNING id INTO v_offering_id;
    END IF;

    IF v_offering_id IS NOT NULL THEN
      v_offering_count := v_offering_count + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'enabled', TRUE,
    'organization_id', p_organization_id,
    'branch_id', v_branch_id,
    'service_levels_created_or_found', v_level_count,
    'service_offerings_created_or_found', v_offering_count
  );
END;
$function$;

COMMIT;
