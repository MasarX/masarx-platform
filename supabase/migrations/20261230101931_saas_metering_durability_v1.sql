-- BILL-03, BILL-04, BILL-05: durable SaaS metering and period-aware quotas.
-- This migration is append-only. Existing duplicate counters are consolidated by
-- summing their quantities before the natural key is installed.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

-- Freeze counter writers while duplicate rows are consolidated. Row-level
-- locks are insufficient here because a writer can insert a new duplicate
-- between the snapshot used by the aggregate and the DELETE of the losers.
-- ACCESS EXCLUSIVE also blocks the existing usage-event trigger path, and the
-- lock is held through the unique-constraint install and transaction commit.
LOCK TABLE public.saas_usage_counters IN ACCESS EXCLUSIVE MODE;

-- The original counter table stored only a DATE. Add the policy period as a
-- validated dimension before consolidation so day, month, and year rows that
-- share a boundary date remain distinct. Existing counters are monthly by the
-- original contract and receive that explicit period value.
ALTER TABLE public.saas_usage_counters
  ADD COLUMN period TEXT NOT NULL DEFAULT 'month',
  ADD CONSTRAINT saas_usage_counters_period_ck
    CHECK (period IN ('day', 'month', 'year'));

-- Preserve all usage while making the counter key unique.
WITH duplicate_totals AS (
  SELECT organization_id, metric_key, period, period_start, sum(quantity) AS quantity
  FROM public.saas_usage_counters
  GROUP BY organization_id, metric_key, period, period_start
  HAVING count(*) > 1
), winners AS (
  SELECT DISTINCT ON (organization_id, metric_key, period, period_start)
    id, organization_id, metric_key, period, period_start
  FROM public.saas_usage_counters
  ORDER BY organization_id, metric_key, period, period_start, id
)
UPDATE public.saas_usage_counters AS c
SET quantity = d.quantity
FROM duplicate_totals AS d
JOIN winners AS w USING (organization_id, metric_key, period, period_start)
WHERE c.id = w.id;

DELETE FROM public.saas_usage_counters AS c
USING public.saas_usage_counters AS keep
WHERE c.organization_id = keep.organization_id
  AND c.metric_key = keep.metric_key
  AND c.period = keep.period
  AND c.period_start = keep.period_start
  AND c.id > keep.id;

ALTER TABLE public.saas_usage_counters
  ADD CONSTRAINT saas_usage_counters_org_metric_period_start_key
  UNIQUE (organization_id, metric_key, period, period_start);

-- The shipment meter writes now, so keep the current and future monthly ledger
-- partitions available before enabling the fail-closed trigger below.
UPDATE public.partitioning_config
SET partitions_ahead = GREATEST(COALESCE(partitions_ahead, 0), 4), updated_at = now()
WHERE table_name = 'usage_events';
SELECT * FROM public.create_next_partitions();

CREATE OR REPLACE FUNCTION public.saas_entitlement_period_start_v1(
  p_at TIMESTAMPTZ,
  p_period TEXT
)
RETURNS DATE
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path TO public, pg_temp
AS $function$
BEGIN
  IF p_period NOT IN ('day', 'month', 'year') THEN
    RAISE EXCEPTION 'Unknown entitlement period: %', p_period USING ERRCODE = '22023';
  END IF;
  -- Counter periods are UTC instants. This keeps a quota boundary stable when
  -- a tenant's display timezone crosses a DST transition.
  RETURN date_trunc(p_period, p_at AT TIME ZONE 'UTC')::date;
END;
$function$;

CREATE OR REPLACE FUNCTION public.saas_entitlement_usage_v1(
  p_organization_id UUID,
  p_key TEXT,
  p_period TEXT,
  p_at TIMESTAMPTZ
)
RETURNS NUMERIC
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_kind TEXT;
  v_filter JSONB;
  v_start DATE := public.saas_entitlement_period_start_v1(p_at, p_period);
BEGIN
  SELECT kind, source_filter INTO v_kind, v_filter
  FROM public.saas_entitlements
  WHERE key = p_key;

  IF v_kind = 'meter' THEN
    RETURN (
      SELECT COALESCE(sum(quantity), 0)
      FROM public.saas_usage_counters
      WHERE organization_id = p_organization_id
        AND metric_key = p_key
        AND period = p_period
        AND period_start = v_start
    );
  END IF;

  RETURN CASE p_key
    WHEN 'branches.active' THEN (SELECT count(*) FROM public.branches
      WHERE organization_id = p_organization_id AND is_active)
    WHEN 'clients.active' THEN (SELECT count(*) FROM public.clients
      WHERE organization_id = p_organization_id AND status = 'active')
    ELSE CASE WHEN p_key IN ('users.active', 'drivers.active') THEN (SELECT count(*) FROM public.users
      WHERE organization_id = p_organization_id AND status IN ('active', 'invited')
        AND access_scope_type = 'tenant'
        AND (NOT v_filter ? 'user_types' OR v_filter->'user_types' ? user_type)
        AND NOT COALESCE(v_filter->'exclude_user_types' ? user_type, FALSE)) END
  END;
END;
$function$;

-- Duplicate caps on one window are equivalent to the lowest cap. Only
-- metrics without an active override use the original monthly plan window.
CREATE FUNCTION public.saas_entitlement_limits_v1(p_policy JSONB, p_key TEXT)
RETURNS TABLE(period TEXT, cap NUMERIC)
LANGUAGE sql IMMUTABLE SET search_path TO public, pg_temp AS $function$
  WITH limits AS (
    SELECT item->>'period' AS period, min((item->>'max')::numeric) AS cap
    FROM jsonb_array_elements(NULLIF(p_policy->'limits', 'null'::jsonb)) AS item
    WHERE item->>'metric_key' = p_key AND COALESCE((item->>'is_active')::boolean, TRUE)
    GROUP BY item->>'period'
  )
  SELECT * FROM limits
  UNION ALL SELECT 'month', NULL::numeric WHERE NOT EXISTS (SELECT FROM limits);
$function$;

-- Evaluate every window. The scalar API reports the first violation in
-- day/month/year order, or the first healthy period when they all fit.
CREATE FUNCTION public.saas_entitlement_window_v1(
  p_organization_id UUID, p_key TEXT, p_policy JSONB, p_quantity NUMERIC, p_at TIMESTAMPTZ
)
RETURNS TABLE(period TEXT, cap NUMERIC, used NUMERIC)
LANGUAGE sql STABLE SET search_path TO public, pg_temp AS $function$
  WITH usage AS MATERIALIZED (
    SELECT l.period, l.cap,
      public.saas_entitlement_usage_v1(p_organization_id, p_key, l.period, p_at) AS used
    FROM public.saas_entitlement_limits_v1(p_policy, p_key) l
  )
  SELECT u.* FROM usage u
  ORDER BY (u.used + p_quantity > u.cap) DESC NULLS LAST, u.period COLLATE "C"
  LIMIT 1;
$function$;

CREATE OR REPLACE FUNCTION public.saas_entitlement_usage_v1(
  p_organization_id UUID,
  p_key TEXT
)
RETURNS NUMERIC
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  -- The billing overview pairs this value with the zero-quantity check.
  SELECT w.used FROM public.saas_entitlement_window_v1(p_organization_id, p_key,
    public.resolve_settings('saas_entitlements_policy', 'tenant', p_organization_id), 0, now()) w;
$function$;

CREATE OR REPLACE FUNCTION public.check_plan_entitlement_v1(
  p_organization_id UUID,
  p_key TEXT,
  p_quantity NUMERIC,
  p_at TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_def public.saas_entitlements%ROWTYPE;
  v_sub RECORD;
  v_policy JSONB;
  v_override NUMERIC;
  v_limit NUMERIC;
  v_used NUMERIC;
  v_period TEXT := 'month';
  v_within BOOLEAN;
  v_reason TEXT;
  v_enforced BOOLEAN;
  v_now TIMESTAMPTZ := COALESCE(p_at, now());
  v_quantity NUMERIC := GREATEST(COALESCE(p_quantity, 1), 0);
BEGIN
  SELECT * INTO v_def FROM public.saas_entitlements WHERE key = p_key AND is_active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unknown plan entitlement: %', p_key USING ERRCODE = '22023';
  END IF;

  SELECT s.status, s.plan_version_id, v.entitlements INTO v_sub
  FROM public.saas_subscriptions s
  JOIN public.saas_plan_versions v ON v.id = s.plan_version_id
  WHERE s.organization_id = p_organization_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('key', p_key, 'kind', v_def.kind, 'allowed', TRUE, 'within_plan', TRUE,
      'enforced', FALSE, 'reason', 'no_subscription', 'plan_version_id', NULL, 'limit', NULL,
      'period', v_period);
  END IF;

  v_policy := COALESCE(public.resolve_settings('saas_entitlements_policy', 'tenant', p_organization_id), '{}'::jsonb);
  v_enforced := COALESCE((v_policy->>'enabled')::boolean, TRUE)
    AND v_policy->>'enforcement_mode' = 'hard_fail';

  IF v_sub.status IN ('suspended', 'canceled') THEN
    v_within := FALSE;
    v_reason := 'subscription_' || v_sub.status;
  ELSIF v_def.kind = 'feature' THEN
    v_within := COALESCE((v_policy->'features'->>p_key)::boolean,
      (v_sub.entitlements->>p_key)::boolean, FALSE);
    v_reason := CASE WHEN v_within THEN 'included' ELSE 'not_in_plan' END;
  ELSE
    -- One lock covers all periods, including overlapping UTC boundaries.
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'saas_limit:' || p_organization_id || ':' || p_key, 0));
    SELECT w.period, w.cap, w.used INTO STRICT v_period, v_override, v_used
    FROM public.saas_entitlement_window_v1(p_organization_id, p_key, v_policy, v_quantity, v_now) w;
    v_limit := COALESCE(v_override, (v_sub.entitlements->>p_key)::numeric);
    IF v_limit IS NULL THEN v_used := NULL; END IF;
    v_within := v_limit IS NULL OR v_used + v_quantity <= v_limit;
    v_reason := CASE WHEN v_limit IS NULL THEN 'unlimited'
      WHEN v_within THEN 'within_limit' ELSE 'limit_reached' END;
  END IF;

  RETURN jsonb_build_object('key', p_key, 'kind', v_def.kind, 'allowed', v_within OR NOT v_enforced,
    'within_plan', v_within, 'enforced', v_enforced, 'reason', v_reason,
    'plan_version_id', v_sub.plan_version_id, 'limit', v_limit, 'used', v_used,
    'period', v_period, 'agreed_limit', v_override IS NOT NULL);
END;
$function$;

CREATE OR REPLACE FUNCTION public.check_plan_entitlement_v1(
  p_organization_id UUID,
  p_key TEXT,
  p_quantity NUMERIC DEFAULT 1
)
RETURNS JSONB
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
  SELECT public.check_plan_entitlement_v1($1, $2, $3, now());
$function$;

CREATE OR REPLACE FUNCTION public.assert_plan_entitlement_v1(
  p_organization_id UUID,
  p_key TEXT,
  p_quantity NUMERIC DEFAULT 1
)
RETURNS VOID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_check JSONB := public.check_plan_entitlement_v1(p_organization_id, p_key, p_quantity);
BEGIN
  IF NOT (v_check->>'allowed')::boolean THEN
    RAISE EXCEPTION 'plan_limit: %',
      CASE v_check->>'reason'
        WHEN 'limit_reached' THEN format('%s has reached the plan limit of %s',
          (SELECT name_en FROM public.saas_entitlements WHERE key = p_key), v_check->>'limit')
        WHEN 'not_in_plan' THEN format('%s is not in the current plan',
          (SELECT name_en FROM public.saas_entitlements WHERE key = p_key))
        ELSE 'The MasarX subscription is not active' END
      USING ERRCODE = 'P0001', DETAIL = v_check::text, HINT = 'Open Plan and billing to change the plan.';
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.saas_count_usage_v1(
  p_organization_id UUID,
  p_metric TEXT,
  p_at TIMESTAMPTZ,
  p_quantity NUMERIC
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_policy JSONB;
BEGIN
  -- Direct ledger writes must serialize with a concurrent quota check too.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'saas_limit:' || p_organization_id || ':' || p_metric, 0));
  v_policy := public.resolve_settings('saas_entitlements_policy', 'tenant', p_organization_id);
  INSERT INTO public.saas_usage_counters (organization_id, metric_key, period, period_start, quantity)
  SELECT p_organization_id, p_metric, l.period,
    public.saas_entitlement_period_start_v1(p_at, l.period), p_quantity
  FROM public.saas_entitlement_limits_v1(v_policy, p_metric) l
  ORDER BY l.period COLLATE "C"
  ON CONFLICT (organization_id, metric_key, period, period_start)
  DO UPDATE SET quantity = public.saas_usage_counters.quantity + EXCLUDED.quantity;
END;
$function$;

CREATE OR REPLACE FUNCTION public.saas_meter_shipments_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_row RECORD;
  v_now TIMESTAMPTZ := now();
BEGIN
  FOR v_row IN
    SELECT organization_id, count(*) AS quantity
    FROM new_rows
    GROUP BY organization_id
    ORDER BY organization_id
  LOOP
    -- Serialize the meter write and quota check. A missing partition is a
    -- retryable ledger outage, so the shipment transaction must fail closed.
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'saas_limit:' || v_row.organization_id || ':shipments.created', 0));
    BEGIN
      INSERT INTO public.usage_events (organization_id, metric_key, quantity, unit, occurred_at, metadata)
      VALUES (v_row.organization_id, 'shipments.created', v_row.quantity, 'count', v_now,
        '{"source":"shipments"}');
    EXCEPTION WHEN check_violation THEN
      IF SQLERRM LIKE 'no partition of relation%' THEN
        RAISE EXCEPTION 'saas_meter_shipments_v1 usage ledger partition is unavailable'
          USING ERRCODE = '55000',
            DETAIL = format('organization_id=%s quantity=%s; shipment transaction was rolled back',
              v_row.organization_id, v_row.quantity),
            HINT = 'Retry the shipment transaction after partition maintenance succeeds.';
      END IF;
      RAISE;
    END;
    PERFORM public.assert_plan_entitlement_v1(v_row.organization_id, 'shipments.created', 0);
  END LOOP;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.saas_entitlement_limits_v1(JSONB, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_entitlement_window_v1(UUID, TEXT, JSONB, NUMERIC, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_entitlement_period_start_v1(TIMESTAMPTZ, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_entitlement_usage_v1(UUID, TEXT, TEXT, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_entitlement_usage_v1(UUID, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.check_plan_entitlement_v1(UUID, TEXT, NUMERIC, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.check_plan_entitlement_v1(UUID, TEXT, NUMERIC)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.assert_plan_entitlement_v1(UUID, TEXT, NUMERIC)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_count_usage_v1(UUID, TEXT, TIMESTAMPTZ, NUMERIC)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_meter_shipments_v1()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.check_plan_entitlement_v1(UUID, TEXT, NUMERIC) TO service_role;
GRANT EXECUTE ON FUNCTION public.check_plan_entitlement_v1(UUID, TEXT, NUMERIC, TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION public.assert_plan_entitlement_v1(UUID, TEXT, NUMERIC) TO service_role;
GRANT EXECUTE ON FUNCTION api.check_my_plan_entitlement_v1(TEXT) TO authenticated;

COMMIT;
