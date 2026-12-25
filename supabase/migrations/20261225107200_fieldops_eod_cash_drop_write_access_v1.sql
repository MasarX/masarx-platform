-- Migration: Harden FieldOps EOD reconciliation and cash-drop writers
-- Purpose:
--   - Enforce server-side RBAC permission gates (cash_drop.write / tasks.complete)
--     and strict tenant-scope + JWT organization-claim checks directly on
--     sign_fieldops_cash_drop_v2, submit_fieldops_eod_recon_v1, and
--     submit_fieldops_eod_recon_v2.
--   - Enforce caller-owned route and tenant-scoped branch checks prior to
--     idempotency lookup, actor-bound idempotency replay across all three
--     writers, and caller-owned photo artifact binding on cash drops.
--   - Preserve exact signatures, parameter names, and return shapes for
--     rollback compatibility.

BEGIN;
SET LOCAL lock_timeout = '30s';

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
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (auth.jwt() ? 'organization_id'
         AND (
           jsonb_typeof(auth.jwt()->'organization_id') IS DISTINCT FROM 'string'
           OR lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::text
         )) THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v2 requires organization context' USING ERRCODE = '42501';
  END IF;

  IF public.user_has_permission_v1('cash_drop.write', v_org) IS NOT TRUE THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v2 requires cash_drop.write permission' USING ERRCODE = '42501';
  END IF;

  IF p_idempotency_key IS NULL OR p_expected_amount IS NULL OR p_actual_amount IS NULL
     OR p_expected_amount < 0 OR p_actual_amount < 0 THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v2 requires a key and non-negative amounts' USING ERRCODE = '22023';
  END IF;

  IF p_route_run_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.route_runs rr
    WHERE rr.id = p_route_run_id
      AND rr.organization_id = v_org
      AND rr.driver_user_id = v_user_id
      AND (
        rr.branch_id IS NULL
        OR EXISTS (
          SELECT 1
          FROM public.branches b
          WHERE b.id = rr.branch_id
            AND b.organization_id = v_org
        )
      )
  ) THEN
    RAISE EXCEPTION 'cash_drop_route_unavailable' USING ERRCODE = '42501';
  END IF;

  v_variance := p_actual_amount - p_expected_amount;
  PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text || ':fieldops_cash_drop:' || p_idempotency_key::text, 0));
  v_decision_id := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_cash_drop', p_idempotency_key);
  IF v_decision_id IS NOT NULL THEN
    SELECT dl.decision_inputs INTO v_existing_inputs
    FROM public.decision_log dl
    WHERE dl.organization_id = v_org AND dl.id = v_decision_id;

    IF v_existing_inputs IS NULL
       OR v_existing_inputs->>'actor_user_id' IS DISTINCT FROM v_user_id::text THEN
      RAISE EXCEPTION 'cash_drop_idempotency_actor_mismatch' USING ERRCODE = '42501';
    END IF;

    IF v_existing_inputs->>'currency' IS DISTINCT FROM v_currency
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

  -- A later assignment cannot invalidate a committed handover without a route.
  IF p_route_run_id IS NULL AND EXISTS (
    SELECT 1 FROM public.route_runs rr
    WHERE rr.organization_id = v_org AND rr.driver_user_id = v_user_id
      AND rr.status IN ('in_progress', 'active', 'planned')
  ) THEN
    RAISE EXCEPTION 'cash_drop_route_required' USING ERRCODE = '22023';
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

  IF v_variance <> 0 AND (v_supervisor IS NULL OR p_photo_id IS NULL) THEN
    RAISE EXCEPTION 'sign_fieldops_cash_drop_v2: variance % requires supervisor_name + photo_id', v_variance
      USING ERRCODE = '22023';
  END IF;

  IF p_photo_id IS NOT NULL THEN
    SELECT a.storage_key INTO v_photo_storage_key
    FROM public.artifacts a
    WHERE a.id = p_photo_id
      AND a.organization_id = v_org
      AND a.created_by_user_id = v_user_id
      AND a.storage_bucket = 'fieldops-evidence'
      AND a.storage_key LIKE (v_org::text || '/cash-drop/%')
      AND a.source_system = 'fieldops_mobile_v2'
      AND a.metadata->>'artifact_kind' = 'cash_drop_envelope'
      AND (
        NULLIF(btrim(COALESCE(a.metadata->>'route_run_id', '')), '') IS NULL
        OR a.metadata->>'route_run_id' = p_route_run_id::text
      );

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
  'Records a currency-bound cash handover with cash_drop.write, caller-owned evidence and actor-bound replay. A new handover requires a caller-owned route if the driver has a planned, active or in-progress assignment.';
REVOKE ALL ON FUNCTION public.sign_fieldops_cash_drop_v2(INT, INT, TEXT, UUID, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sign_fieldops_cash_drop_v2(INT, INT, TEXT, UUID, TEXT, UUID, UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION api.sign_fieldops_cash_drop_v2(INT, INT, TEXT, UUID, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.sign_fieldops_cash_drop_v2(INT, INT, TEXT, UUID, TEXT, UUID, UUID) TO authenticated, service_role;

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
  v_existing_inputs JSONB;
  v_existing_declared NUMERIC;
  v_existing_counted  NUMERIC;
  v_decision_id UUID;
  v_declared    NUMERIC := p_cash_declared;
  v_counted     NUMERIC := p_cash_counted;
  v_cash        JSONB;
  v_live_recon  JSONB;
  v_legacy_cash_counted NUMERIC;
  v_unknown_count BOOLEAN;
  v_variance    NUMERIC;
  v_has_variance BOOLEAN;
  v_outcome     TEXT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (auth.jwt() ? 'organization_id'
         AND (
           jsonb_typeof(auth.jwt()->'organization_id') IS DISTINCT FROM 'string'
           OR lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::text
         )) THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v1 requires organization context' USING ERRCODE = '42501';
  END IF;

  IF public.user_has_permission_v1('tasks.complete', v_org) IS NOT TRUE THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v1 requires tasks.complete permission' USING ERRCODE = '42501';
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
       AND (
         rr.branch_id IS NULL
         OR EXISTS (
           SELECT 1
           FROM public.branches b
           WHERE b.id = rr.branch_id
             AND b.organization_id = v_org
         )
       )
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
           COALESCE(bool_or(counted IS NULL), FALSE),
           CASE WHEN count(*) <= 1 THEN COALESCE(min(declared), 0) END,
           CASE WHEN count(*) = 0 THEN 0 WHEN count(*) = 1 THEN min(counted) END
      INTO v_cash, v_has_variance, v_unknown_count, v_declared, v_counted
      FROM jsonb_to_recordset(p_cash_by_currency) AS entry(currency TEXT, declared NUMERIC, counted NUMERIC);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text || ':fieldops_eod_recon:' || p_idempotency_key::text, 0));
  v_existing := public.fieldops_v2_existing_decision_v1(v_org, 'fieldops_eod_recon', p_idempotency_key);
  IF v_existing IS NOT NULL THEN
    SELECT dl.decision_inputs INTO v_existing_inputs
    FROM public.decision_log dl
    WHERE dl.id = v_existing AND dl.organization_id = v_org;

    IF v_existing_inputs IS NULL
       OR v_existing_inputs->>'actor_user_id' IS DISTINCT FROM v_user_id::text THEN
      RAISE EXCEPTION 'submit_fieldops_eod_recon: idempotency key belongs to another actor'
        USING ERRCODE = '42501';
    END IF;

    IF v_cash IS NOT NULL THEN
      IF NOT (
        v_existing_inputs @> jsonb_build_object(
          'actor_user_id', v_user_id,
          'route_run_id', p_route_run_id,
          'parcels_count', p_parcels_count,
          'mismatch_count', p_mismatch_count,
          'wallet_status', v_wallet
        )
        AND v_existing_inputs ? 'cash_by_currency'
        AND v_existing_inputs->'cash_by_currency' = v_cash
      ) THEN
        RAISE EXCEPTION 'submit_fieldops_eod_recon_v2: idempotency key already used for different inputs'
          USING ERRCODE = '22023';
      END IF;
    ELSE
      v_existing_declared := CASE
        WHEN COALESCE(v_existing_inputs->>'cash_declared', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
          THEN (v_existing_inputs->>'cash_declared')::numeric
      END;
      v_existing_counted := CASE
        WHEN COALESCE(v_existing_inputs->>'cash_counted', '') ~ '^-?[0-9]+(\.[0-9]+)?$'
          THEN (v_existing_inputs->>'cash_counted')::numeric
      END;

      IF NOT (
        v_existing_inputs->>'route_run_id' IS NOT DISTINCT FROM p_route_run_id::text
        AND v_existing_inputs->>'parcels_count' IS NOT DISTINCT FROM p_parcels_count::text
        AND v_existing_inputs->>'mismatch_count' IS NOT DISTINCT FROM p_mismatch_count::text
        AND v_existing_declared IS NOT DISTINCT FROM p_cash_declared
        AND v_existing_counted IS NOT DISTINCT FROM p_cash_counted
        AND v_existing_inputs->>'wallet_status' IS NOT DISTINCT FROM v_wallet
        AND NOT (v_existing_inputs ? 'cash_by_currency')
      ) THEN
        RAISE EXCEPTION 'submit_fieldops_eod_recon_v1: idempotency key already used for different inputs'
          USING ERRCODE = '22023';
      END IF;
    END IF;

    RETURN jsonb_build_object(
      'decision_log_id', v_existing,
      'ok', TRUE,
      'state', 'replayed',
      'route_run_id', p_route_run_id
    );
  END IF;

  IF v_cash IS NOT NULL THEN
    v_live_recon := public.resolve_fieldops_eor_v1(
      'driver', jsonb_build_object('route_run_id', p_route_run_id)
    )->'recon';
    IF jsonb_typeof(v_live_recon->'cash_by_currency') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'submit_fieldops_eod_recon_v2: route cash currency is missing'
        USING ERRCODE = '22023';
    END IF;
    IF (SELECT jsonb_agg(entry - 'counted' ORDER BY entry->>'currency')
          FROM jsonb_array_elements(v_live_recon->'cash_by_currency') AS entry)
       IS DISTINCT FROM
       (SELECT jsonb_agg(entry - 'counted' ORDER BY entry->>'currency')
          FROM jsonb_array_elements(v_cash) AS entry) THEN
      RAISE EXCEPTION 'submit_fieldops_eod_recon_v2: route cash changed, refresh reconciliation'
        USING ERRCODE = '22023';
    END IF;
    v_legacy_cash_counted := (v_live_recon->>'legacy_cash_counted')::numeric;
    IF v_unknown_count AND v_legacy_cash_counted IS NULL THEN
      RAISE EXCEPTION 'submit_fieldops_eod_recon_v2: counted cash is missing'
        USING ERRCODE = '22023';
    END IF;
    IF jsonb_array_length(v_cash) <> 1 THEN
      -- Save the figures the previous FieldOps release would have submitted.
      v_declared := (v_live_recon->>'cash_declared')::numeric;
      v_counted := (v_live_recon->>'cash_counted')::numeric;
    END IF;
  END IF;
  v_variance := v_counted - v_declared;
  IF v_cash IS NULL OR v_cash = '[]'::jsonb THEN
    v_has_variance := v_variance <> 0;
  END IF;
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
                               'legacy_cash_counted', v_legacy_cash_counted,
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
  'Owner-only write implementation for FieldOps reconciliation RPCs. Enforces tenant scope, tasks.complete permission, route ownership, and actor-bound idempotency.';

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
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (auth.jwt() ? 'organization_id'
         AND (
           jsonb_typeof(auth.jwt()->'organization_id') IS DISTINCT FROM 'string'
           OR lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::text
         )) THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v1 requires organization context' USING ERRCODE = '42501';
  END IF;

  IF public.user_has_permission_v1('tasks.complete', v_org) IS NOT TRUE THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v1 requires tasks.complete permission' USING ERRCODE = '42501';
  END IF;

  RETURN public.fieldops_eod_recon_write_v1(
    p_parcels_count, p_mismatch_count, p_cash_declared, p_cash_counted,
    p_wallet_status, p_idempotency_key, p_route_run_id, NULL
  );
END;
$$;

COMMENT ON FUNCTION public.submit_fieldops_eod_recon_v1(INT, INT, NUMERIC, NUMERIC, TEXT, UUID, UUID) IS
  'Route-scoped FieldOps end-of-day reconciliation gated by tenant scope, tasks.complete permission, assigned route ownership, and actor-bound idempotency.';
REVOKE ALL ON FUNCTION public.submit_fieldops_eod_recon_v1(INT, INT, NUMERIC, NUMERIC, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_eod_recon_v1(INT, INT, NUMERIC, NUMERIC, TEXT, UUID, UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION api.submit_fieldops_eod_recon_v1(INT, INT, NUMERIC, NUMERIC, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.submit_fieldops_eod_recon_v1(INT, INT, NUMERIC, NUMERIC, TEXT, UUID, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.submit_fieldops_eod_recon_v2(
  p_parcels_count INT,
  p_mismatch_count INT,
  p_cash_by_currency JSONB,
  p_wallet_status TEXT,
  p_idempotency_key UUID,
  p_route_run_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v2 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  v_org := public.current_user_org_id();
  IF v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR (auth.jwt() ? 'organization_id'
         AND (
           jsonb_typeof(auth.jwt()->'organization_id') IS DISTINCT FROM 'string'
           OR lower(auth.jwt()->>'organization_id') IS DISTINCT FROM v_org::text
         )) THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v2 requires organization context' USING ERRCODE = '42501';
  END IF;

  IF public.user_has_permission_v1('tasks.complete', v_org) IS NOT TRUE THEN
    RAISE EXCEPTION 'submit_fieldops_eod_recon_v2 requires tasks.complete permission' USING ERRCODE = '42501';
  END IF;

  RETURN public.fieldops_eod_recon_write_v1(
    p_parcels_count, p_mismatch_count, NULL, NULL, p_wallet_status,
    p_idempotency_key, p_route_run_id, COALESCE(p_cash_by_currency, 'null'::jsonb)
  );
END;
$$;

COMMENT ON FUNCTION public.submit_fieldops_eod_recon_v2(INT, INT, JSONB, TEXT, UUID, UUID) IS
  'Route-scoped FieldOps end-of-day reconciliation by currency gated by tenant scope, tasks.complete permission, assigned route ownership, and actor-bound idempotency.';
REVOKE ALL ON FUNCTION public.submit_fieldops_eod_recon_v2(INT, INT, JSONB, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_eod_recon_v2(INT, INT, JSONB, TEXT, UUID, UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION api.submit_fieldops_eod_recon_v2(INT, INT, JSONB, TEXT, UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.submit_fieldops_eod_recon_v2(INT, INT, JSONB, TEXT, UUID, UUID) TO authenticated, service_role;

COMMIT;
