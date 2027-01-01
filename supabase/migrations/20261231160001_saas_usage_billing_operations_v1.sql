-- BILL-12, BILL-14, BILL-15: tenant usage history/projections, billing operations
-- recovery state, metrics, and a validated row-driven entitlement catalog.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE TABLE public.saas_entitlement_catalog (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_key TEXT NOT NULL CHECK (operation_key ~ '^[a-z][a-z0-9_.-]{2,127}$'),
  resource_key TEXT NOT NULL CHECK (resource_key ~ '^[a-z][a-z0-9_.-]{1,127}$'),
  unit TEXT NOT NULL CHECK (unit ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  period TEXT NOT NULL,
  name_en TEXT NOT NULL CHECK (btrim(name_en) <> ''),
  name_ar TEXT NOT NULL CHECK (btrim(name_ar) <> ''),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (operation_key, resource_key, unit, period)
);
COMMENT ON TABLE public.saas_entitlement_catalog IS 'Validated billable operation catalog. Product behavior is selected by rows, with tenant overrides below.';

CREATE TABLE public.saas_entitlement_overrides (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID REFERENCES public.organizations(id) ON DELETE CASCADE,
  catalog_id UUID NOT NULL REFERENCES public.saas_entitlement_catalog(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  multiplier NUMERIC(12,4) NOT NULL DEFAULT 1 CHECK (multiplier > 0 AND multiplier <> 'NaN'::numeric),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (catalog_id, organization_id)
);
CREATE INDEX saas_entitlement_overrides_org_idx ON public.saas_entitlement_overrides (organization_id);
ALTER TABLE public.saas_entitlement_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_entitlement_overrides ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.saas_entitlement_catalog, public.saas_entitlement_overrides FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY saas_entitlement_catalog_internal ON public.saas_entitlement_catalog
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY saas_entitlement_overrides_internal ON public.saas_entitlement_overrides
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'saas_entitlement_catalog', TRUE, TRUE, TRUE, 'Metered operations and localized labels.'),
  ('public', 'saas_entitlement_overrides', TRUE, TRUE, TRUE, 'System and organization metering choices.')
ON CONFLICT (table_schema, table_name) DO UPDATE SET notes = EXCLUDED.notes, updated_at = now();
SELECT * FROM public.apply_table_contracts('public');
SELECT * FROM public.ensure_audit_triggers();

INSERT INTO public.lookup_definitions (category, description, owner_role, approval_policy, is_mutable)
VALUES ('saas_meter_period', 'Aggregation window for a metered operation', 'finance', 'tier_1', FALSE);
INSERT INTO public.lookup_values (lookup_definition_id, value, label, sort_order, is_default, status)
SELECT d.id, p.value, p.label, p.ordinal, p.value = 'month', 'active'
FROM public.lookup_definitions d CROSS JOIN (VALUES
  ('event', 'Event', 10), ('day', 'Day', 20), ('month', 'Month', 30), ('year', 'Year', 40)
) p(value, label, ordinal) WHERE d.category = 'saas_meter_period';
INSERT INTO public.lookup_column_contracts (table_schema, table_name, column_name, lookup_category) VALUES
  ('public', 'saas_entitlement_catalog', 'period', 'saas_meter_period'),
  ('public', 'saas_entitlement_catalog', 'operation_key', 'usage_metric'),
  ('public', 'saas_entitlement_catalog', 'unit', 'usage_unit')
ON CONFLICT ON CONSTRAINT lookup_column_contracts_unique DO NOTHING;
SELECT public.apply_lookup_column_contracts('public');

INSERT INTO public.saas_entitlement_catalog (operation_key, resource_key, unit, period, name_en, name_ar)
VALUES
  ('shipments.created', 'shipment', 'count', 'month', 'Shipments created', 'الشحنات المنشأة'),
  ('tasks.completed', 'task', 'count', 'month', 'Tasks completed', 'المهام المكتملة'),
  ('scan_events.ingested', 'scan_event', 'count', 'month', 'Scan events ingested', 'أحداث المسح المستلمة'),
  ('location_pings.ingested', 'location_ping', 'count', 'month', 'Location pings ingested', 'نقاط الموقع المستلمة'),
  ('routes.optimized', 'route', 'count', 'month', 'Routes optimized', 'المسارات المحسّنة'),
  ('pod.artifacts.stored', 'pod_artifact', 'count', 'month', 'Proof artifacts stored', 'أدلة التسليم المحفوظة'),
  ('api.requests', 'api_request', 'count', 'month', 'API requests', 'طلبات الواجهة البرمجية');

CREATE OR REPLACE FUNCTION public.resolve_saas_entitlement_v1(
  p_organization_id UUID, p_operation_key TEXT, p_resource_key TEXT, p_unit TEXT, p_period TEXT
) RETURNS TABLE (catalog_id UUID, operation_key TEXT, resource_key TEXT, unit TEXT, period TEXT, enabled BOOLEAN, multiplier NUMERIC)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT c.id, c.operation_key, c.resource_key, c.unit, c.period,
    COALESCE(t.enabled, g.enabled, c.is_active), COALESCE(t.multiplier, g.multiplier, 1)
  FROM public.saas_entitlement_catalog c
  LEFT JOIN public.saas_entitlement_overrides t
    ON t.catalog_id = c.id AND t.organization_id = p_organization_id
  LEFT JOIN public.saas_entitlement_overrides g
    ON g.catalog_id = c.id AND g.organization_id IS NULL
  WHERE c.operation_key = lower(btrim(p_operation_key))
    AND c.resource_key = lower(btrim(p_resource_key)) AND c.unit = lower(btrim(p_unit))
    AND c.period = lower(btrim(p_period)) AND c.is_active
  LIMIT 1;
$function$;
REVOKE ALL ON FUNCTION public.resolve_saas_entitlement_v1(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_saas_entitlement_v1(UUID, TEXT, TEXT, TEXT, TEXT) TO service_role;

-- A ledger entry need not identify its resource. Never join it to multiple catalog rows.
CREATE FUNCTION public.saas_usage_labels_v1(p_metric TEXT, p_unit TEXT)
RETURNS JSONB LANGUAGE sql STABLE SET search_path TO public, pg_temp AS $function$
  SELECT CASE WHEN count(*) = 1 THEN jsonb_build_object('name_en', min(name_en), 'name_ar', min(name_ar))
    ELSE '{}'::jsonb END
  FROM public.saas_entitlement_catalog
  WHERE operation_key = p_metric AND unit = p_unit AND period = 'month' AND is_active;
$function$;
REVOKE ALL ON FUNCTION public.saas_usage_labels_v1(TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.saas_usage_org_v1()
RETURNS UUID LANGUAGE plpgsql STABLE SET search_path TO public, pg_temp AS $function$
DECLARE v_org UUID := public.current_user_org_id();
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR COALESCE(public.current_user_scope_type(), '') NOT IN ('tenant', 'platform') THEN
    RAISE EXCEPTION 'usage_access_denied' USING ERRCODE = '42501';
  END IF;
  IF public.user_has_permission_v1('usage.read', v_org) IS NOT TRUE THEN
    PERFORM public.assert_capability_v1('saas_billing.read', 'tenant', v_org);
  END IF;
  RETURN v_org;
END;
$function$;
REVOKE ALL ON FUNCTION public.saas_usage_org_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE INDEX usage_events_org_page_idx ON public.usage_events (organization_id, occurred_at DESC, id DESC);
CREATE FUNCTION api.saas_usage_history_v1(
  p_limit INTEGER DEFAULT 25, p_cursor JSONB DEFAULT NULL, p_metric_key TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp SET timezone TO 'UTC' AS $function$
DECLARE
  v_org UUID := public.saas_usage_org_v1();
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
  v_at TIMESTAMPTZ; v_id UUID; v_rows JSONB; v_more BOOLEAN;
BEGIN
  IF p_cursor IS NOT NULL THEN
    BEGIN
      v_at := (p_cursor->>'occurred_at')::timestamptz;
      v_id := (p_cursor->>'id')::uuid;
    EXCEPTION WHEN data_exception THEN RAISE EXCEPTION 'usage_cursor_invalid' USING ERRCODE = '22023'; END;
    IF v_at IS NULL OR NOT isfinite(v_at) OR v_id IS NULL OR p_cursor->>'occurred_at' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T.*(Z|[+-][0-9]{2}:[0-9]{2})$' THEN
      RAISE EXCEPTION 'usage_cursor_invalid' USING ERRCODE = '22023';
    END IF;
  END IF;
  WITH page AS MATERIALIZED (
    SELECT u.id, u.metric_key, u.quantity, u.unit, u.occurred_at
    FROM public.usage_events u
    WHERE u.organization_id = v_org AND (p_metric_key IS NULL OR u.metric_key = lower(btrim(p_metric_key)))
      AND (v_at IS NULL OR (u.occurred_at, u.id) < (v_at, v_id))
    ORDER BY u.occurred_at DESC, u.id DESC LIMIT v_limit + 1
  ), labels AS MATERIALIZED (
    SELECT metric_key, unit, public.saas_usage_labels_v1(metric_key, unit) AS names
    FROM page GROUP BY metric_key, unit
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(p) || l.names ORDER BY p.occurred_at DESC, p.id DESC), '[]'::jsonb),
    count(*) > v_limit INTO v_rows, v_more
  FROM page p JOIN labels l ON l.metric_key = p.metric_key AND l.unit IS NOT DISTINCT FROM p.unit;
  RETURN jsonb_build_object('rows', CASE WHEN v_more THEN v_rows - v_limit ELSE v_rows END,
    'has_more', v_more, 'cursor', CASE WHEN v_more THEN jsonb_build_object(
      'occurred_at', v_rows->(v_limit-1)->>'occurred_at', 'id', v_rows->(v_limit-1)->>'id') END);
END;
$function$;

CREATE FUNCTION api.saas_usage_projection_v1(
  p_period_start TIMESTAMPTZ DEFAULT date_trunc('month', now(), 'UTC'),
  p_period_end TIMESTAMPTZ DEFAULT NULL, p_as_of TIMESTAMPTZ DEFAULT now()
) RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp SET timezone TO 'UTC' AS $function$
DECLARE
  v_org UUID := public.saas_usage_org_v1();
  v_end TIMESTAMPTZ := COALESCE(p_period_end, p_period_start + interval '1 month');
  v_until TIMESTAMPTZ := LEAST(p_as_of, v_end);
  v_rows JSONB;
BEGIN
  IF p_period_start IS NULL OR NOT isfinite(p_period_start) OR p_as_of IS NULL OR NOT isfinite(p_as_of)
    OR v_end <= p_period_start OR v_end > p_period_start + interval '1 month' OR v_until < p_period_start THEN
    RAISE EXCEPTION 'usage_period_invalid' USING ERRCODE = '22023';
  END IF;
  WITH totals AS (
    SELECT metric_key, unit, sum(quantity) AS quantity, count(*) AS events
    FROM public.usage_events
    WHERE organization_id = v_org AND occurred_at >= p_period_start AND occurred_at < v_until
    GROUP BY metric_key, unit
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(t) || public.saas_usage_labels_v1(t.metric_key, t.unit) ||
    jsonb_build_object('projected_quantity', round(t.quantity * extract(epoch FROM v_end - p_period_start)
      / NULLIF(extract(epoch FROM v_until - p_period_start), 0), 6)) ORDER BY t.metric_key, t.unit), '[]'::jsonb)
  INTO v_rows FROM totals t;
  RETURN jsonb_build_object('period_start', p_period_start, 'period_end', v_end, 'as_of', v_until, 'rows', v_rows);
END;
$function$;

-- Requires #3057 payment scheduling and #3059 durable billing runs. Neither runner is replaced.
CREATE INDEX saas_payment_dunning_org_recent_idx
  ON public.saas_payment_dunning (organization_id, updated_at DESC, invoice_id) WHERE state <> 'resolved';

CREATE FUNCTION api.saas_billing_operations_dashboard_v1()
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_org UUID := public.saas_usage_org_v1(); v_result JSONB;
BEGIN
  PERFORM public.assert_capability_v1('saas_billing.read', 'tenant', v_org);
  WITH receipts AS MATERIALIZED (
    SELECT id, subscription_period_end, status, attempt_count, next_attempt_at, completed_at,
      CASE WHEN last_error_code ~ '^[0-9A-Z]{5}$' THEN last_error_code END AS last_error_code
    FROM public.saas_billing_run_receipts WHERE organization_id = v_org
    ORDER BY subscription_period_end DESC, id LIMIT 50
  ), recent AS MATERIALIZED (
    SELECT invoice_id, state, attempt_no, next_attempt_at, grace_until, updated_at, provider_key
    FROM public.saas_payment_dunning WHERE organization_id = v_org AND state <> 'resolved'
    ORDER BY updated_at DESC, invoice_id LIMIT 50
  ), unpaid AS (
    SELECT d.invoice_id, i.invoice_number, d.state, d.attempt_no, d.next_attempt_at, d.grace_until, d.updated_at,
      (i.due_at <= now() AND d.state = 'retrying' AND d.next_attempt_at > now()
        AND policy.attempt_no <= adapter.max_retries AND adapter.enabled) IS TRUE AS can_replay
    FROM recent d JOIN public.saas_invoices i ON i.id = d.invoice_id AND i.organization_id = v_org AND i.status = 'open'
    JOIN public.saas_payment_adapters adapter ON adapter.provider_key = d.provider_key
    LEFT JOIN public.saas_payment_retry_policies policy
      ON policy.provider_key = d.provider_key AND policy.attempt_no = d.attempt_no + 1
  )
  SELECT jsonb_build_object(
    'next_renewal', (SELECT current_period_end FROM public.saas_subscriptions WHERE organization_id = v_org
      AND canceled_at IS NULL AND NOT cancel_at_period_end AND status <> 'suspended'),
    'metrics', (SELECT jsonb_build_object('runs', count(*), 'succeeded', count(*) FILTER (WHERE status = 'succeeded'),
      'retry', count(*) FILTER (WHERE status = 'retry'), 'dead_letter', count(*) FILTER (WHERE status = 'dead_letter'),
      'p95_delay_seconds', percentile_disc(0.95) WITHIN GROUP (ORDER BY
        GREATEST(0, extract(epoch FROM completed_at - subscription_period_end)))
        FILTER (WHERE status = 'succeeded' AND completed_at IS NOT NULL)) FROM receipts),
    'renewals', COALESCE((SELECT jsonb_agg(to_jsonb(r) ORDER BY subscription_period_end DESC, id) FROM receipts r), '[]'::jsonb),
    'dunning', COALESCE((SELECT jsonb_agg(to_jsonb(u) ORDER BY updated_at DESC, invoice_id) FROM unpaid u), '[]'::jsonb))
  INTO v_result;
  RETURN v_result;
END;
$function$;

-- Release a scheduled retry once. Only the payment worker advances the attempt or applies grace.
CREATE FUNCTION api.saas_billing_dunning_replay_v1(p_invoice_id UUID, p_attempt_no INTEGER)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_org UUID := public.current_user_org_id(); v_result JSONB;
BEGIN
  PERFORM public.assert_capability_v1('saas_billing.write', 'tenant', v_org);
  IF auth.uid() IS NULL OR v_org IS NULL OR COALESCE(public.current_user_scope_type(), '') NOT IN ('tenant', 'platform') THEN
    RAISE EXCEPTION 'billing_access_denied' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.saas_invoices WHERE organization_id = v_org AND id = p_invoice_id AND status = 'open' AND due_at <= now() FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'dunning_replay_unavailable' USING ERRCODE = 'P0002'; END IF;
  UPDATE public.saas_payment_dunning d SET state = 'due', next_attempt_at = now(), updated_at = now()
  FROM public.saas_payment_retry_policies policy
  JOIN public.saas_payment_adapters adapter ON adapter.provider_key = policy.provider_key
    AND adapter.enabled AND policy.attempt_no <= adapter.max_retries
  WHERE d.organization_id = v_org AND d.invoice_id = p_invoice_id AND d.state = 'retrying'
    AND d.next_attempt_at > now() AND d.attempt_no = p_attempt_no
    AND policy.provider_key = d.provider_key AND policy.attempt_no = d.attempt_no + 1
  RETURNING jsonb_build_object('invoice_id', d.invoice_id, 'state', d.state, 'attempt_no', d.attempt_no) INTO v_result;
  IF NOT FOUND THEN RAISE EXCEPTION 'dunning_replay_unavailable' USING ERRCODE = 'P0002'; END IF;
  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION api.saas_usage_history_v1(INTEGER, JSONB, TEXT),
  api.saas_usage_projection_v1(TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ), api.saas_billing_operations_dashboard_v1(),
  api.saas_billing_dunning_replay_v1(UUID, INTEGER) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.saas_usage_history_v1(INTEGER, JSONB, TEXT),
  api.saas_usage_projection_v1(TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ), api.saas_billing_operations_dashboard_v1(),
  api.saas_billing_dunning_replay_v1(UUID, INTEGER) TO authenticated;
COMMIT;
