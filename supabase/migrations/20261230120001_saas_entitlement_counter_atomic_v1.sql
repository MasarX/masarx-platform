-- BILL-01/BILL-10: make entitlement counters unique, period-aware, and serialized.
-- This migration is append-only. Existing duplicate rows are consolidated by summing
-- their quantities before the natural key is installed.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- Counter readers and writers must see one stable row per tenant, metric, and period
-- while duplicate historical rows are consolidated and the unique key is installed.
LOCK TABLE public.saas_usage_counters IN ACCESS EXCLUSIVE MODE;

WITH duplicate_totals AS (
  SELECT organization_id, metric_key, period_start, sum(quantity) AS quantity
  FROM public.saas_usage_counters
  GROUP BY organization_id, metric_key, period_start
  HAVING count(*) > 1
), winners AS (
  SELECT DISTINCT ON (organization_id, metric_key, period_start)
    id, organization_id, metric_key, period_start
  FROM public.saas_usage_counters
  ORDER BY organization_id, metric_key, period_start, id
)
UPDATE public.saas_usage_counters AS c
SET quantity = d.quantity
FROM duplicate_totals AS d
JOIN winners AS w USING (organization_id, metric_key, period_start)
WHERE c.id = w.id;

DELETE FROM public.saas_usage_counters AS c
USING public.saas_usage_counters AS keep
WHERE c.organization_id = keep.organization_id
  AND c.metric_key = keep.metric_key
  AND c.period_start = keep.period_start
  AND c.id > keep.id;

DO $constraint$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.saas_usage_counters'::regclass
      AND conname = 'saas_usage_counters_org_metric_period_key'
  ) THEN
    ALTER TABLE public.saas_usage_counters
      ADD CONSTRAINT saas_usage_counters_org_metric_period_key
      UNIQUE (organization_id, metric_key, period_start);
  END IF;
END;
$constraint$;

CREATE OR REPLACE FUNCTION public.saas_entitlement_period_start_v1(
  p_at TIMESTAMPTZ,
  p_period TEXT
)
RETURNS DATE
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF p_period NOT IN ('day', 'month', 'year') THEN
    RAISE EXCEPTION 'Unknown entitlement period: %', p_period USING ERRCODE = '22023';
  END IF;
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
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_kind TEXT;
  v_filter JSONB;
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
        AND period_start = public.saas_entitlement_period_start_v1(p_at, p_period)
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

CREATE OR REPLACE FUNCTION public.saas_entitlement_usage_v1(
  p_organization_id UUID,
  p_key TEXT
)
RETURNS NUMERIC
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_policy JSONB;
  v_period TEXT;
BEGIN
  v_policy := COALESCE(public.resolve_settings('saas_entitlements_policy', 'tenant', p_organization_id), '{}'::jsonb);
  SELECT item->>'period' INTO v_period
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_policy->'limits') = 'array'
    THEN v_policy->'limits' ELSE '[]'::jsonb END) AS item
  WHERE item->>'metric_key' = p_key
    AND COALESCE((item->>'is_active')::boolean, TRUE)
  ORDER BY CASE item->>'period' WHEN 'day' THEN 1 WHEN 'month' THEN 2 WHEN 'year' THEN 3 ELSE 4 END
  LIMIT 1;
  RETURN public.saas_entitlement_usage_v1(
    p_organization_id, p_key, COALESCE(v_period, 'month'), now());
END;
$function$;

CREATE OR REPLACE FUNCTION public.check_plan_entitlement_v1(
  p_organization_id UUID,
  p_key TEXT,
  p_quantity NUMERIC DEFAULT 1
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_def public.saas_entitlements%ROWTYPE;
  v_sub RECORD;
  v_policy JSONB;
  v_override JSONB;
  v_limit NUMERIC;
  v_used NUMERIC;
  v_period TEXT := 'month';
  v_within BOOLEAN;
  v_reason TEXT;
  v_enforced BOOLEAN;
BEGIN
  SELECT * INTO v_def
  FROM public.saas_entitlements
  WHERE key = p_key AND is_active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unknown plan entitlement: %', p_key USING ERRCODE = '22023';
  END IF;

  SELECT s.status, s.plan_version_id, v.entitlements INTO v_sub
  FROM public.saas_subscriptions s
  JOIN public.saas_plan_versions v ON v.id = s.plan_version_id
  WHERE s.organization_id = p_organization_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('key', p_key, 'kind', v_def.kind, 'allowed', TRUE,
      'within_plan', TRUE, 'enforced', FALSE, 'reason', 'no_subscription',
      'plan_version_id', NULL, 'limit', NULL, 'period', v_period);
  END IF;

  v_policy := COALESCE(public.resolve_settings('saas_entitlements_policy', 'tenant', p_organization_id), '{}'::jsonb);
  v_enforced := COALESCE((v_policy->>'enabled')::boolean, TRUE)
    AND v_policy->>'enforcement_mode' = 'hard_fail';

  SELECT item INTO v_override
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_policy->'limits') = 'array'
    THEN v_policy->'limits' ELSE '[]'::jsonb END) AS item
  WHERE item->>'metric_key' = p_key
    AND COALESCE((item->>'is_active')::boolean, TRUE)
  ORDER BY CASE item->>'period' WHEN 'day' THEN 1 WHEN 'month' THEN 2 WHEN 'year' THEN 3 ELSE 4 END
  LIMIT 1;
  v_period := COALESCE(v_override->>'period', 'month');
  IF v_period NOT IN ('day', 'month', 'year') THEN
    RAISE EXCEPTION 'Invalid entitlement period for %: %', p_key, v_period USING ERRCODE = '22023';
  END IF;

  IF v_sub.status IN ('suspended', 'canceled') THEN
    v_within := FALSE;
    v_reason := 'subscription_' || v_sub.status;
  ELSIF v_def.kind = 'feature' THEN
    v_within := COALESCE((v_policy->'features'->>p_key)::boolean,
      (v_sub.entitlements->>p_key)::boolean, FALSE);
    v_reason := CASE WHEN v_within THEN 'included' ELSE 'not_in_plan' END;
  ELSE
    v_limit := CASE WHEN v_override IS NOT NULL THEN (v_override->>'max')::numeric
      ELSE (v_sub.entitlements->>p_key)::numeric END;
    IF v_limit IS NOT NULL THEN
      -- Every quota read and write uses the same transaction lock. This makes
      -- the before-write reservation and post-meter validation linearizable.
      PERFORM pg_advisory_xact_lock(hashtextextended(
        'saas_limit:' || p_organization_id || ':' || p_key, 0));
      v_used := public.saas_entitlement_usage_v1(
        p_organization_id, p_key, v_period, now());
    END IF;
    v_within := v_limit IS NULL
      OR v_used + GREATEST(COALESCE(p_quantity, 1), 0) <= v_limit;
    v_reason := CASE WHEN v_limit IS NULL THEN 'unlimited'
      WHEN v_within THEN 'within_limit' ELSE 'limit_reached' END;
  END IF;

  RETURN jsonb_build_object('key', p_key, 'kind', v_def.kind,
    'allowed', v_within OR NOT v_enforced, 'within_plan', v_within,
    'enforced', v_enforced, 'reason', v_reason,
    'plan_version_id', v_sub.plan_version_id, 'limit', v_limit,
    'used', v_used, 'period', v_period, 'agreed_limit', v_override IS NOT NULL);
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
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_policy JSONB;
  v_period TEXT;
  v_at TIMESTAMPTZ := COALESCE(p_at, now());
BEGIN
  IF p_organization_id IS NULL OR NULLIF(btrim(p_metric), '') IS NULL
    OR p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION 'billing_meter_invalid_event' USING ERRCODE = '23514';
  END IF;

  v_policy := COALESCE(public.resolve_settings('saas_entitlements_policy', 'tenant', p_organization_id), '{}'::jsonb);
  SELECT item->>'period' INTO v_period
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_policy->'limits') = 'array'
    THEN v_policy->'limits' ELSE '[]'::jsonb END) AS item
  WHERE item->>'metric_key' = p_metric
    AND COALESCE((item->>'is_active')::boolean, TRUE)
  ORDER BY CASE item->>'period' WHEN 'day' THEN 1 WHEN 'month' THEN 2 WHEN 'year' THEN 3 ELSE 4 END
  LIMIT 1;
  v_period := COALESCE(v_period, 'month');
  IF v_period NOT IN ('day', 'month', 'year') THEN
    RAISE EXCEPTION 'Invalid entitlement period for %: %', p_metric, v_period USING ERRCODE = '22023';
  END IF;

  -- The unique natural key plus an atomic upsert replaces the old SKIP LOCKED
  -- read/update path, which could create duplicate rows and lose quota usage.
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'saas_limit:' || p_organization_id || ':' || p_metric, 0));
  INSERT INTO public.saas_usage_counters (organization_id, metric_key, period_start, quantity)
  VALUES (p_organization_id, p_metric,
    public.saas_entitlement_period_start_v1(v_at, v_period), p_quantity)
  ON CONFLICT (organization_id, metric_key, period_start)
  DO UPDATE SET quantity = public.saas_usage_counters.quantity + EXCLUDED.quantity;
END;
$function$;

REVOKE ALL ON FUNCTION public.saas_entitlement_period_start_v1(TIMESTAMPTZ, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_entitlement_usage_v1(UUID, TEXT, TEXT, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
