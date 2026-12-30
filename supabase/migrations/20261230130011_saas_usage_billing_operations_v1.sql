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
  period TEXT NOT NULL CHECK (period IN ('event', 'day', 'month', 'year')),
  name_en TEXT NOT NULL CHECK (btrim(name_en) <> ''),
  name_ar TEXT NOT NULL CHECK (btrim(name_ar) <> ''),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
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
  multiplier NUMERIC(12,4) NOT NULL DEFAULT 1 CHECK (multiplier > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, catalog_id)
);
CREATE UNIQUE INDEX saas_entitlement_overrides_scope_idx
  ON public.saas_entitlement_overrides (COALESCE(organization_id, '00000000-0000-0000-0000-000000000000'::uuid), catalog_id);
COMMENT ON TABLE public.saas_entitlement_overrides IS 'System (NULL organization) and tenant-specific entitlement choices resolved tenant-first.';

CREATE OR REPLACE FUNCTION public.validate_saas_entitlement_catalog_v1()
RETURNS trigger LANGUAGE plpgsql SET search_path TO public, pg_temp AS $function$
BEGIN
  IF NEW.operation_key <> lower(btrim(NEW.operation_key))
    OR NEW.resource_key <> lower(btrim(NEW.resource_key))
    OR NEW.unit <> lower(btrim(NEW.unit))
    OR NEW.period NOT IN ('event', 'day', 'month', 'year') THEN
    RAISE EXCEPTION 'entitlement_catalog_invalid' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$function$;
CREATE TRIGGER saas_entitlement_catalog_validate
  BEFORE INSERT OR UPDATE ON public.saas_entitlement_catalog
  FOR EACH ROW EXECUTE FUNCTION public.validate_saas_entitlement_catalog_v1();

INSERT INTO public.saas_entitlement_catalog (operation_key, resource_key, unit, period, name_en, name_ar)
VALUES
  ('shipments.created', 'shipment', 'count', 'month', 'Shipments created', 'الشحنات المنشأة'),
  ('tasks.completed', 'task', 'count', 'month', 'Tasks completed', 'المهام المكتملة'),
  ('scan_events.ingested', 'scan_event', 'count', 'month', 'Scan events ingested', 'أحداث المسح المستلمة'),
  ('location_pings.ingested', 'location_ping', 'count', 'month', 'Location pings ingested', 'نقاط الموقع المستلمة'),
  ('routes.optimized', 'route', 'count', 'month', 'Routes optimized', 'المسارات المحسّنة'),
  ('pod.artifacts.stored', 'pod_artifact', 'count', 'month', 'Proof artifacts stored', 'أدلة التسليم المحفوظة'),
  ('api.requests', 'api_request', 'count', 'month', 'API requests', 'طلبات الواجهة البرمجية')
ON CONFLICT (operation_key, resource_key, unit, period) DO NOTHING;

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

CREATE OR REPLACE FUNCTION public.enqueue_saas_renewal_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
BEGIN
  IF NEW.current_period_end IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.current_period_end IS DISTINCT FROM OLD.current_period_end) THEN
    INSERT INTO public.saas_billing_renewal_queue (organization_id, subscription_id, scheduled_for)
    VALUES (NEW.organization_id, NEW.organization_id, NEW.current_period_end)
    ON CONFLICT (subscription_id, scheduled_for) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TABLE public.saas_billing_operation_metrics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  operation_key TEXT NOT NULL,
  period_start TIMESTAMPTZ NOT NULL,
  request_count BIGINT NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  success_count BIGINT NOT NULL DEFAULT 0 CHECK (success_count >= 0),
  failure_count BIGINT NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  quantity NUMERIC(20,6) NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z][a-z0-9_]{2,63}$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, operation_key, period_start)
);
CREATE INDEX saas_billing_operation_metrics_org_time_idx
  ON public.saas_billing_operation_metrics (organization_id, period_start DESC, operation_key);

CREATE TABLE public.saas_billing_renewal_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  subscription_id UUID NOT NULL REFERENCES public.saas_subscriptions(organization_id) ON DELETE CASCADE,
  scheduled_for TIMESTAMPTZ NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'processing', 'succeeded', 'retrying', 'dead_letter')),
  attempt_count SMALLINT NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 8),
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z][a-z0-9_]{2,63}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (subscription_id, scheduled_for)
);
CREATE TRIGGER saas_billing_renewal_enqueue
  AFTER INSERT OR UPDATE OF current_period_end ON public.saas_subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.enqueue_saas_renewal_v1();

CREATE INDEX saas_billing_renewal_queue_due_idx
  ON public.saas_billing_renewal_queue (state, scheduled_for);

CREATE TABLE public.saas_billing_dunning_replays (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  invoice_id UUID NOT NULL REFERENCES public.saas_invoices(id) ON DELETE CASCADE,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'replaying', 'resolved', 'failed', 'dead_letter')),
  attempt_count SMALLINT NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 8),
  next_attempt_at TIMESTAMPTZ,
  last_error_code TEXT CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z][a-z0-9_]{2,63}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (invoice_id)
);
CREATE INDEX saas_billing_dunning_replays_due_idx
  ON public.saas_billing_dunning_replays (organization_id, state, next_attempt_at);

ALTER TABLE public.saas_entitlement_catalog ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_entitlement_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_billing_operation_metrics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_billing_renewal_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_billing_dunning_replays ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.saas_entitlement_catalog, public.saas_entitlement_overrides,
  public.saas_billing_operation_metrics, public.saas_billing_renewal_queue,
  public.saas_billing_dunning_replays FROM PUBLIC, anon, authenticated;

CREATE POLICY saas_entitlement_catalog_read ON public.saas_entitlement_catalog FOR SELECT TO authenticated, ui_rpc_executor
  USING (is_platform_user() OR (user_has_permission_v1('usage.read', current_user_org_id()) OR user_has_permission_v1('saas_billing.read', current_user_org_id())));
CREATE POLICY saas_entitlement_overrides_read ON public.saas_entitlement_overrides FOR SELECT TO authenticated, ui_rpc_executor
  USING (is_platform_user() OR ((organization_id IS NULL OR organization_id = current_user_org_id())
    AND (user_has_permission_v1('usage.read', current_user_org_id()) OR user_has_permission_v1('saas_billing.read', current_user_org_id()))));
CREATE POLICY saas_billing_operation_metrics_read ON public.saas_billing_operation_metrics FOR SELECT TO authenticated, ui_rpc_executor
  USING (is_platform_user() OR (organization_id = current_user_org_id() AND (user_has_permission_v1('usage.read', organization_id) OR user_has_permission_v1('saas_billing.read', organization_id))));
CREATE POLICY saas_billing_renewal_queue_read ON public.saas_billing_renewal_queue FOR SELECT TO authenticated, ui_rpc_executor
  USING (is_platform_user() OR (organization_id = current_user_org_id() AND user_has_permission_v1('saas_billing.read', organization_id)));
CREATE POLICY saas_billing_dunning_replays_read ON public.saas_billing_dunning_replays FOR SELECT TO authenticated, ui_rpc_executor
  USING (is_platform_user() OR (organization_id = current_user_org_id() AND user_has_permission_v1('saas_billing.read', organization_id)));

CREATE POLICY saas_entitlement_catalog_service ON public.saas_entitlement_catalog FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY saas_entitlement_overrides_service ON public.saas_entitlement_overrides FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY saas_billing_operation_metrics_service ON public.saas_billing_operation_metrics FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY saas_billing_renewal_queue_service ON public.saas_billing_renewal_queue FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY saas_billing_dunning_replays_service ON public.saas_billing_dunning_replays FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);
GRANT SELECT ON public.saas_entitlement_catalog, public.saas_entitlement_overrides,
  public.saas_billing_operation_metrics, public.saas_billing_renewal_queue,
  public.saas_billing_dunning_replays TO authenticated;
GRANT ALL ON public.saas_entitlement_catalog, public.saas_entitlement_overrides,
  public.saas_billing_operation_metrics, public.saas_billing_renewal_queue,
  public.saas_billing_dunning_replays TO service_role;

CREATE OR REPLACE FUNCTION public.record_saas_billing_operation_metric_v1(
  p_organization_id UUID, p_operation_key TEXT, p_quantity NUMERIC DEFAULT 1,
  p_succeeded BOOLEAN DEFAULT TRUE, p_error_code TEXT DEFAULT NULL, p_at TIMESTAMPTZ DEFAULT now()
) RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_start TIMESTAMPTZ := date_trunc('month', COALESCE(p_at, now()));
BEGIN
  IF p_organization_id IS NULL OR btrim(COALESCE(p_operation_key, '')) = '' OR p_quantity IS NULL OR p_quantity < 0 THEN
    RAISE EXCEPTION 'billing_metric_invalid' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.saas_billing_operation_metrics
    (organization_id, operation_key, period_start, request_count, success_count, failure_count, quantity, last_error_code)
  VALUES (p_organization_id, lower(btrim(p_operation_key)), v_start, 1,
    CASE WHEN p_succeeded THEN 1 ELSE 0 END, CASE WHEN p_succeeded THEN 0 ELSE 1 END,
    p_quantity, CASE WHEN p_succeeded THEN NULL ELSE NULLIF(lower(btrim(p_error_code)), '') END)
  ON CONFLICT (organization_id, operation_key, period_start) DO UPDATE SET
    request_count = saas_billing_operation_metrics.request_count + 1,
    success_count = saas_billing_operation_metrics.success_count + CASE WHEN p_succeeded THEN 1 ELSE 0 END,
    failure_count = saas_billing_operation_metrics.failure_count + CASE WHEN p_succeeded THEN 0 ELSE 1 END,
    quantity = saas_billing_operation_metrics.quantity + p_quantity,
    last_error_code = CASE WHEN p_succeeded THEN saas_billing_operation_metrics.last_error_code
      ELSE NULLIF(lower(btrim(p_error_code)), '') END, updated_at = now();
END;
$function$;
REVOKE ALL ON FUNCTION public.record_saas_billing_operation_metric_v1(UUID, TEXT, NUMERIC, BOOLEAN, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_saas_billing_operation_metric_v1(UUID, TEXT, NUMERIC, BOOLEAN, TEXT, TIMESTAMPTZ) TO service_role;

CREATE OR REPLACE FUNCTION api.saas_usage_history_v1(
  p_limit INTEGER DEFAULT 50, p_cursor JSONB DEFAULT NULL, p_metric_key TEXT DEFAULT NULL
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_org UUID := current_user_org_id(); v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
  v_at TIMESTAMPTZ; v_id UUID; v_rows JSONB; v_count INTEGER;
BEGIN
  IF v_org IS NULL OR NOT (user_has_permission_v1('usage.read', v_org) OR user_has_permission_v1('saas_billing.read', v_org)) THEN RAISE EXCEPTION 'usage_access_denied' USING ERRCODE = '42501'; END IF;
  IF p_cursor IS NOT NULL THEN
    IF jsonb_typeof(p_cursor) <> 'object'
      OR NULLIF(btrim(p_cursor->>'occurred_at'), '') IS NULL
      OR NULLIF(btrim(p_cursor->>'id'), '') IS NULL THEN
      RAISE EXCEPTION 'usage_cursor_invalid' USING ERRCODE = '22023';
    END IF;
    BEGIN v_at := (p_cursor->>'occurred_at')::timestamptz; v_id := (p_cursor->>'id')::uuid;
    EXCEPTION WHEN OTHERS THEN RAISE EXCEPTION 'usage_cursor_invalid' USING ERRCODE = '22023'; END;
    IF v_at IS NULL OR v_id IS NULL THEN RAISE EXCEPTION 'usage_cursor_invalid' USING ERRCODE = '22023'; END IF;
  END IF;
  WITH rows AS (
    SELECT u.id, u.metric_key, u.quantity, u.unit, u.occurred_at, u.subject_type,
      row_number() OVER (ORDER BY u.occurred_at DESC, u.id DESC) AS rn
    FROM public.usage_events u
    WHERE u.organization_id = v_org AND (p_metric_key IS NULL OR u.metric_key = lower(btrim(p_metric_key)))
      AND (v_at IS NULL OR (u.occurred_at, u.id) < (v_at, v_id))
    ORDER BY u.occurred_at DESC, u.id DESC LIMIT v_limit + 1
  ) SELECT COALESCE(jsonb_agg(jsonb_build_object('id', id, 'metric_key', metric_key, 'quantity', quantity,
      'unit', unit, 'occurred_at', occurred_at, 'subject_type', subject_type) ORDER BY rn), '[]'::jsonb), count(*)
    INTO v_rows, v_count FROM rows;
  RETURN jsonb_build_object('rows', CASE WHEN v_count > v_limit THEN v_rows - (v_count - 1) ELSE v_rows END,
    'has_more', v_count > v_limit,
    'cursor', CASE WHEN v_count > v_limit THEN jsonb_build_object('occurred_at', (v_rows->(v_limit-1))->>'occurred_at', 'id', (v_rows->(v_limit-1))->>'id') ELSE NULL END);
END;
$function$;

CREATE OR REPLACE FUNCTION api.saas_usage_projection_v1(
  p_period_start TIMESTAMPTZ DEFAULT date_trunc('month', now()), p_period_end TIMESTAMPTZ DEFAULT now()
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_org UUID := current_user_org_id(); v_rows JSONB;
BEGIN
  IF v_org IS NULL OR NOT (user_has_permission_v1('usage.read', v_org) OR user_has_permission_v1('saas_billing.read', v_org)) THEN RAISE EXCEPTION 'usage_access_denied' USING ERRCODE = '42501'; END IF;
  IF p_period_start IS NULL OR p_period_end IS NULL OR p_period_end <= p_period_start THEN RAISE EXCEPTION 'usage_period_invalid' USING ERRCODE = '22023'; END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('metric_key', x.metric_key, 'unit', x.unit, 'quantity', x.quantity, 'events', x.events) ORDER BY x.metric_key), '[]'::jsonb)
    INTO v_rows FROM (
      SELECT metric_key, max(unit) AS unit, sum(quantity) AS quantity, count(*) AS events
      FROM public.usage_events
      WHERE organization_id = v_org AND occurred_at >= p_period_start AND occurred_at < p_period_end
      GROUP BY metric_key
    ) AS x;
  RETURN jsonb_build_object('period_start', p_period_start, 'period_end', p_period_end, 'rows', v_rows);
END;
$function$;

CREATE OR REPLACE FUNCTION api.saas_billing_operations_dashboard_v1()
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_org UUID := current_user_org_id(); v_result JSONB;
BEGIN
  IF v_org IS NULL OR NOT user_has_permission_v1('saas_billing.read', v_org) THEN RAISE EXCEPTION 'billing_access_denied' USING ERRCODE = '42501'; END IF;
  SELECT jsonb_build_object('metrics', COALESCE((SELECT jsonb_agg(jsonb_build_object('operation_key', operation_key,
    'period_start', period_start, 'request_count', request_count, 'success_count', success_count,
    'failure_count', failure_count, 'quantity', quantity, 'last_error_code', last_error_code)
    ORDER BY period_start DESC, operation_key) FROM public.saas_billing_operation_metrics
    WHERE organization_id = v_org), '[]'::jsonb),
    'renewals', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', id, 'scheduled_for', scheduled_for, 'state', state,
      'attempt_count', attempt_count, 'last_error_code', last_error_code) ORDER BY scheduled_for DESC)
      FROM public.saas_billing_renewal_queue WHERE organization_id = v_org), '[]'::jsonb),
    'dunning', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', id, 'invoice_id', invoice_id, 'state', state,
      'attempt_count', attempt_count, 'next_attempt_at', next_attempt_at, 'last_error_code', last_error_code)
      ORDER BY updated_at DESC) FROM public.saas_billing_dunning_replays WHERE organization_id = v_org), '[]'::jsonb)) INTO v_result;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION api.saas_billing_dunning_replay_v1(p_id UUID, p_state TEXT DEFAULT 'replaying')
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_org UUID := current_user_org_id(); v_row public.saas_billing_dunning_replays%ROWTYPE;
BEGIN
  IF v_org IS NULL OR NOT user_has_permission_v1('saas_billing.write', v_org) THEN RAISE EXCEPTION 'billing_access_denied' USING ERRCODE = '42501'; END IF;
  IF p_state NOT IN ('replaying', 'resolved', 'failed', 'dead_letter') THEN RAISE EXCEPTION 'dunning_replay_state_invalid' USING ERRCODE = '22023'; END IF;
  UPDATE public.saas_billing_dunning_replays SET state = p_state,
    attempt_count = CASE WHEN p_state = 'replaying' THEN LEAST(attempt_count + 1, 8) ELSE attempt_count END, updated_at = now()
    WHERE id = p_id AND organization_id = v_org
      AND ((p_state = 'replaying' AND state IN ('pending', 'failed')) OR (p_state <> 'replaying' AND state = 'replaying'))
    RETURNING * INTO v_row;
  IF NOT FOUND THEN RAISE EXCEPTION 'dunning_replay_unavailable' USING ERRCODE = 'P0002'; END IF;
  RETURN jsonb_build_object('id', v_row.id, 'state', v_row.state, 'attempt_count', v_row.attempt_count);
END;
$function$;

REVOKE ALL ON FUNCTION api.saas_usage_history_v1(INTEGER, JSONB, TEXT), api.saas_usage_projection_v1(TIMESTAMPTZ, TIMESTAMPTZ), api.saas_billing_operations_dashboard_v1(), api.saas_billing_dunning_replay_v1(UUID, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.saas_usage_history_v1(INTEGER, JSONB, TEXT), api.saas_usage_projection_v1(TIMESTAMPTZ, TIMESTAMPTZ), api.saas_billing_operations_dashboard_v1() TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_billing_dunning_replay_v1(UUID, TEXT) TO authenticated;
SELECT public.refresh_api_contract_views_v1();
COMMIT;
