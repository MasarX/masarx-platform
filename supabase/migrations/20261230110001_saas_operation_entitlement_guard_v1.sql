-- BILL-01/BILL-10: centralized standing, operation entitlement, and write-boundary metering.
-- Operation keys and billing recovery access are data rows so new operations do not require code branches.
BEGIN;
SET LOCAL search_path TO public, pg_temp;
SET LOCAL lock_timeout = '30s';

-- Requires the period-aware meter and shipment postcheck in #3012.
-- Refuse a partial install before enabling any operational triggers.
DO $prerequisite$
BEGIN
  PERFORM 'public.check_plan_entitlement_v1(uuid,text,numeric,timestamptz)'::regprocedure;
  PERFORM 'public.saas_entitlement_window_v1(uuid,text,jsonb,numeric,timestamptz)'::regprocedure;
END;
$prerequisite$;

CREATE TABLE public.saas_operation_entitlements (
  operation_key TEXT PRIMARY KEY CHECK (operation_key ~ '^[a-z][a-z0-9_.]*$'),
  entitlement_key TEXT REFERENCES public.saas_entitlements(key) ON DELETE RESTRICT,
  operation_kind TEXT NOT NULL DEFAULT 'write' CHECK (operation_kind IN ('write', 'read')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX saas_operation_entitlements_key_idx ON public.saas_operation_entitlements(entitlement_key);
COMMENT ON TABLE public.saas_operation_entitlements IS
  'Central operation-to-entitlement map. Every metered write boundary must have an active row.';

CREATE TABLE public.saas_billing_recovery_allowlist (
  operation_key TEXT PRIMARY KEY REFERENCES public.saas_operation_entitlements(operation_key) ON DELETE CASCADE,
  allowed_standings TEXT[] NOT NULL DEFAULT ARRAY['past_due', 'suspended']::TEXT[],
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (allowed_standings <@ ARRAY['past_due', 'suspended']::TEXT[] AND cardinality(allowed_standings) > 0)
);
COMMENT ON TABLE public.saas_billing_recovery_allowlist IS
  'Explicit billing-only operations available while an organization is past_due or suspended.';

ALTER TABLE public.saas_operation_entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saas_billing_recovery_allowlist ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.saas_operation_entitlements, public.saas_billing_recovery_allowlist
  FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY saas_operation_entitlements_internal ON public.saas_operation_entitlements
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY saas_billing_recovery_allowlist_internal ON public.saas_billing_recovery_allowlist
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

INSERT INTO public.saas_entitlements (key, kind, name_en, name_ar, source_filter, sort_order)
VALUES
  ('tasks.completed', 'meter', 'Completed tasks per month', 'المهام المكتملة شهرياً', '{}', 60),
  ('scan_events.ingested', 'meter', 'Scan events per month', 'أحداث المسح شهرياً', '{}', 70),
  ('location_pings.ingested', 'meter', 'Location pings per month', 'نقاط الموقع شهرياً', '{}', 80),
  ('routes.optimized', 'meter', 'Route optimizations per month', 'تحسينات المسارات شهرياً', '{}', 90),
  ('pod.artifacts.stored', 'meter', 'POD artifacts per month', 'ملفات إثبات التسليم شهرياً', '{}', 100),
  ('api.requests', 'meter', 'API requests per month', 'طلبات API شهرياً', '{}', 110)
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.saas_operation_entitlements (operation_key, entitlement_key, operation_kind)
VALUES
  ('tasks.completed', 'tasks.completed', 'write'),
  ('scan_events.ingested', 'scan_events.ingested', 'write'),
  ('location_pings.ingested', 'location_pings.ingested', 'write'),
  ('routes.optimized', 'routes.optimized', 'write'),
  ('artifacts.stored', NULL, 'write'),
  ('pod.artifacts.stored', 'pod.artifacts.stored', 'write'),
  ('api.requests', 'api.requests', 'write'),
  ('shipments.created', 'shipments.created', 'write'),
  ('billing.subscription.read', NULL, 'read'),
  ('billing.invoice.read', NULL, 'read'),
  ('billing.invoice.report_payment', NULL, 'write'),
  ('billing.payment_method.update', NULL, 'write'),
  ('billing.profile.update', NULL, 'write'),
  ('saas_billing.read', NULL, 'read'),
  ('saas_billing.write', NULL, 'write');

INSERT INTO public.saas_billing_recovery_allowlist (operation_key)
VALUES
  ('billing.subscription.read'),
  ('billing.invoice.read'),
  ('billing.invoice.report_payment'),
  ('billing.payment_method.update'),
  ('billing.profile.update'),
  ('saas_billing.read'),
  ('saas_billing.write');

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES
  ('public', 'saas_operation_entitlements', TRUE, TRUE, TRUE, 'Row-driven operation to entitlement guard catalog.'),
  ('public', 'saas_billing_recovery_allowlist', TRUE, TRUE, TRUE, 'Explicit billing recovery operations by subscription standing.')
ON CONFLICT (table_schema, table_name) DO UPDATE
SET created_at_required = EXCLUDED.created_at_required,
    updated_at_required = EXCLUDED.updated_at_required,
    audit_enabled = EXCLUDED.audit_enabled,
    notes = EXCLUDED.notes,
    updated_at = now();
SELECT * FROM public.apply_table_contracts('public');
SELECT * FROM public.ensure_audit_triggers();

CREATE OR REPLACE FUNCTION public.saas_operation_entitlement_v1(
  p_organization_id UUID,
  p_operation_key TEXT,
  p_quantity NUMERIC,
  p_validation_phase TEXT,
  p_at TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_operation TEXT := lower(NULLIF(btrim(COALESCE(p_operation_key, '')), ''));
  v_phase TEXT := lower(NULLIF(btrim(COALESCE(p_validation_phase, '')), ''));
  v_row public.saas_operation_entitlements%ROWTYPE;
  v_check JSONB;
  v_status TEXT := 'none';
BEGIN
  IF v_phase IS NULL OR v_phase NOT IN ('pre_write', 'standing')
    OR p_organization_id IS NULL OR v_operation IS NULL OR p_quantity IS NULL
    OR p_quantity <= 0 OR p_quantity >= 'Infinity'::numeric OR p_at IS NULL OR NOT isfinite(p_at) THEN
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

  SELECT s.status INTO v_status
  FROM public.saas_subscriptions s
  WHERE s.organization_id = p_organization_id;
  IF NOT FOUND THEN v_status := 'none'; END IF;

  IF v_status IN ('past_due', 'suspended') THEN
    IF EXISTS (
      SELECT 1 FROM public.saas_billing_recovery_allowlist a
      WHERE a.operation_key = v_operation AND a.is_active
        AND v_status = ANY(a.allowed_standings)
    ) THEN
      RETURN jsonb_build_object('allowed', TRUE, 'reason', 'billing_recovery_allowlisted',
        'code', 'billing_recovery_allowed', 'operation_key', v_operation,
        'standing', v_status, 'recovery', TRUE, 'validation_phase', v_phase);
    END IF;
    RETURN jsonb_build_object('allowed', FALSE, 'reason', 'billing_recovery_required',
      'code', 'billing_entitlement_standing_denied', 'operation_key', v_operation,
      'standing', v_status, 'recovery', FALSE, 'validation_phase', v_phase);
  END IF;

  IF v_status NOT IN ('active', 'trialing', 'none') THEN
    RETURN jsonb_build_object('allowed', FALSE, 'reason', 'subscription_inactive',
      'code', 'billing_entitlement_standing_denied', 'operation_key', v_operation,
      'standing', v_status, 'validation_phase', v_phase);
  END IF;

  IF v_phase = 'standing' OR v_row.entitlement_key IS NULL THEN
    RETURN jsonb_build_object('allowed', TRUE,
      'reason', CASE WHEN v_status = 'none' THEN 'no_subscription' WHEN v_phase = 'standing' THEN 'good_standing' ELSE 'billing_operation' END,
      'code', 'billing_entitlement_allowed', 'operation_key', v_operation,
      'standing', v_status, 'validation_phase', v_phase);
  END IF;

  v_check := public.check_plan_entitlement_v1(
    p_organization_id, v_row.entitlement_key, p_quantity, p_at);
  RETURN v_check || jsonb_build_object('operation_key', v_operation,
    'standing', v_status,
    'code', CASE WHEN (v_check->>'allowed')::boolean
      THEN 'billing_entitlement_allowed' ELSE 'billing_entitlement_limit_denied' END,
    'validation_phase', v_phase);
END;
$function$;

CREATE FUNCTION public.saas_operation_entitlement_v1(
  p_organization_id UUID, p_operation_key TEXT, p_quantity NUMERIC DEFAULT 1
) RETURNS JSONB LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT public.saas_operation_entitlement_v1($1, $2, $3, 'pre_write', now());
$function$;

CREATE FUNCTION public.saas_require_operation_v1(v_check JSONB)
RETURNS VOID LANGUAGE plpgsql SET search_path TO public, pg_temp AS $function$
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

CREATE FUNCTION public.assert_saas_operation_entitlement_v1(
  p_organization_id UUID, p_operation_key TEXT, p_quantity NUMERIC, p_at TIMESTAMPTZ
) RETURNS VOID LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT public.saas_require_operation_v1(
    public.saas_operation_entitlement_v1($1, $2, $3, 'pre_write', $4));
$function$;

CREATE FUNCTION public.assert_saas_operation_entitlement_v1(
  p_organization_id UUID, p_operation_key TEXT, p_quantity NUMERIC DEFAULT 1
) RETURNS VOID LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT public.assert_saas_operation_entitlement_v1($1, $2, $3, now());
$function$;

CREATE OR REPLACE FUNCTION api.check_my_operation_entitlement_v1(
  p_operation_key TEXT,
  p_quantity NUMERIC DEFAULT 1
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_check JSONB;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL THEN
    RAISE EXCEPTION 'billing_entitlement_auth_required' USING ERRCODE = '42501';
  END IF;
  v_check := public.saas_operation_entitlement_v1(v_org, p_operation_key, p_quantity);
  RETURN jsonb_build_object('operation_key', v_check->'operation_key', 'allowed', v_check->'allowed',
    'reason', v_check->'reason', 'code', v_check->'code', 'standing', v_check->'standing');
END;
$function$;

-- Recreate the usage writer so direct service writes are also guarded. Dedupe is checked first so
-- retries of an already accepted event remain idempotent after a tenant changes standing.
CREATE OR REPLACE FUNCTION public.record_usage_event_v1(p_event JSONB)
RETURNS TABLE (usage_event_id UUID, created BOOLEAN)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_event JSONB := COALESCE(p_event, '{}'::jsonb);
  v_event_id UUID := gen_random_uuid();
  v_org_id UUID;
  v_client_id UUID;
  v_sender_id UUID;
  v_metric_key TEXT;
  v_quantity NUMERIC;
  v_unit TEXT;
  v_subject_type TEXT;
  v_subject_id UUID;
  v_actor_user_id UUID;
  v_idempotency_key TEXT;
  v_metadata JSONB;
  v_occurred_at TIMESTAMPTZ;
BEGIN
  IF jsonb_typeof(v_event) <> 'object' THEN
    RAISE EXCEPTION 'billing_meter_invalid_event' USING ERRCODE = '23514';
  END IF;
  v_org_id := NULLIF(v_event->>'organization_id', '')::uuid;
  v_client_id := NULLIF(v_event->>'client_id', '')::uuid;
  v_sender_id := NULLIF(v_event->>'sender_id', '')::uuid;
  v_actor_user_id := NULLIF(v_event->>'actor_user_id', '')::uuid;
  v_subject_id := NULLIF(v_event->>'subject_id', '')::uuid;
  v_metric_key := lower(NULLIF(btrim(COALESCE(v_event->>'metric_key', '')), ''));
  v_unit := lower(NULLIF(btrim(COALESCE(v_event->>'unit', '')), ''));
  v_subject_type := lower(NULLIF(btrim(COALESCE(v_event->>'subject_type', '')), ''));
  v_idempotency_key := NULLIF(btrim(COALESCE(v_event->>'idempotency_key', '')), '');
  v_quantity := NULLIF(v_event->>'quantity', '')::numeric;
  v_occurred_at := NULLIF(v_event->>'occurred_at', '')::timestamptz;
  IF v_org_id IS NULL OR v_metric_key IS NULL OR v_quantity IS NULL OR v_quantity <= 0 OR v_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'billing_meter_invalid_event' USING ERRCODE = '23514';
  END IF;
  IF v_sender_id IS NOT NULL AND v_client_id IS NULL THEN
    RAISE EXCEPTION 'billing_meter_invalid_scope' USING ERRCODE = '23514';
  END IF;
  v_occurred_at := COALESCE(v_occurred_at, now());
  v_metadata := COALESCE(v_event->'metadata', '{}'::jsonb);
  IF jsonb_typeof(v_metadata) <> 'object' THEN v_metadata := '{}'::jsonb; END IF;

  INSERT INTO public.usage_event_dedupe(organization_id, idempotency_key, usage_event_id, occurred_at, created_at)
  VALUES (v_org_id, v_idempotency_key, v_event_id, v_occurred_at, now())
  ON CONFLICT (organization_id, idempotency_key) DO NOTHING;
  IF NOT FOUND THEN
    SELECT d.usage_event_id INTO v_event_id FROM public.usage_event_dedupe d
    WHERE d.organization_id = v_org_id AND d.idempotency_key = v_idempotency_key;
    RETURN QUERY SELECT v_event_id, FALSE;
    RETURN;
  END IF;

  PERFORM public.assert_saas_operation_entitlement_v1(
    v_org_id, v_metric_key, v_quantity, v_occurred_at);

  -- Partitions are maintained ahead of time. Any ledger failure must roll
  -- back the dedupe claim, the counter and the operation together.
  INSERT INTO public.usage_events(
    id, organization_id, client_id, sender_id, metric_key, quantity, unit, subject_type, subject_id,
    actor_user_id, idempotency_key, metadata, occurred_at, received_at, created_at
  ) VALUES (
    v_event_id, v_org_id, v_client_id, v_sender_id, v_metric_key, v_quantity, v_unit, v_subject_type, v_subject_id,
    v_actor_user_id, v_idempotency_key, v_metadata, v_occurred_at, now(), now()
  );
  RETURN QUERY SELECT v_event_id, TRUE;
END;
$function$;

-- The shipment statement meter owns the grouped quota check. Checking only
-- standing here keeps its sorted lock order and its plan_limit error contract.
CREATE FUNCTION public.saas_guard_operation_row_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_org UUID := CASE WHEN TG_OP = 'DELETE' THEN OLD.organization_id ELSE NEW.organization_id END;
BEGIN
  PERFORM public.saas_require_operation_v1(
    public.saas_operation_entitlement_v1(v_org, TG_ARGV[0], 1, 'standing', now()));
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER saas_guard_shipments_created_before_v1
  BEFORE INSERT ON public.shipments FOR EACH ROW
  EXECUTE FUNCTION public.saas_guard_operation_row_v1('shipments.created');

-- Tenant billing writes remain available during recovery, while unrelated operational
-- writes are denied by the same standing guard used by metered boundaries.
CREATE TRIGGER saas_guard_billing_profile_v1
  BEFORE INSERT OR UPDATE ON public.saas_billing_profiles FOR EACH ROW
  EXECUTE FUNCTION public.saas_guard_operation_row_v1('billing.profile.update');
CREATE TRIGGER saas_guard_payment_method_v1
  BEFORE INSERT OR UPDATE OR DELETE ON public.saas_payment_methods FOR EACH ROW
  EXECUTE FUNCTION public.saas_guard_operation_row_v1('billing.payment_method.update');
CREATE TRIGGER saas_guard_payment_report_v1
  BEFORE INSERT OR UPDATE ON public.saas_payments FOR EACH ROW
  EXECUTE FUNCTION public.saas_guard_operation_row_v1('billing.invoice.report_payment');

-- Both trigger phases use the same event timestamp. now() is transaction
-- stable when a source has no completion time. Only an accepted row is billed,
-- including when an INSERT ... ON CONFLICT skips a candidate row.
CREATE FUNCTION public.saas_meter_operation_row_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_operation TEXT := TG_ARGV[0];
  v_time TIMESTAMPTZ;
  v_actor UUID;
  v_key TEXT;
  v_subject UUID := NEW.id;
  v_type TEXT := TG_TABLE_NAME;
BEGIN
  IF v_operation = 'routes.optimized' THEN
    IF NEW.status IS DISTINCT FROM 'solved' OR (TG_OP = 'UPDATE' AND OLD.status = 'solved') THEN
      RETURN NEW;
    END IF;
    v_time := COALESCE(NEW.solved_at, now());
    v_actor := NEW.requested_by_user_id;
  ELSIF v_operation = 'tasks.completed' THEN
    IF NEW.status IS DISTINCT FROM 'completed' OR (TG_OP = 'UPDATE' AND OLD.status = 'completed') THEN
      RETURN NEW;
    END IF;
    v_time := COALESCE(NEW.completed_at, now());
    v_actor := NEW.assigned_to;
  ELSIF v_operation = 'pod.artifacts.stored' THEN
    -- A task and its shipment action can share one proof. The FK only
    -- checks the artifact UUID, so verify ownership before claiming it.
    PERFORM 1 FROM public.artifacts
      WHERE id = NEW.artifact_id AND organization_id = NEW.organization_id FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'billing_meter_invalid_scope' USING ERRCODE = '23514';
    END IF;
    v_subject := NEW.artifact_id;
    v_type := 'artifacts';
    v_time := CASE WHEN TG_OP = 'INSERT' THEN NEW.created_at ELSE now() END;
  ELSE
    v_time := COALESCE(NEW.created_at, now());
  END IF;

  IF TG_WHEN = 'BEFORE' THEN
    PERFORM public.assert_saas_operation_entitlement_v1(NEW.organization_id, v_operation, 1, v_time);
  ELSE
    v_key := format('billing:%s:%s', v_operation, v_subject);
    IF v_operation IN ('scan_events.ingested', 'location_pings.ingested') THEN
      -- Dedupe already scopes by organization. Complete the source PK with
      -- the UTC microseconds of capture, independent of session time zone.
      v_key := v_key || ':' || encode(pg_catalog.timestamptz_send(NEW.captured_at), 'hex');
    END IF;
    PERFORM public.record_usage_event_v1(jsonb_build_object(
      'organization_id', NEW.organization_id, 'metric_key', v_operation, 'quantity', 1, 'unit', 'count',
      'subject_type', v_type, 'subject_id', v_subject, 'actor_user_id', v_actor,
      'idempotency_key', v_key, 'occurred_at', v_time,
      'metadata', jsonb_build_object('source_table', TG_TABLE_NAME, 'source_trigger', TG_NAME)
    ));
  END IF;
  RETURN NEW;
END;
$function$;

-- Check standing up front. The ledger checks quota atomically after dedupe
-- so replaying a captured row at the limit does not require another slot.
CREATE TRIGGER saas_guard_scan_events_ingested_v1
  BEFORE INSERT ON public.scan_events FOR EACH ROW
  EXECUTE FUNCTION public.saas_guard_operation_row_v1('scan_events.ingested');
CREATE TRIGGER saas_meter_scan_events_ingested_v1
  AFTER INSERT ON public.scan_events FOR EACH ROW
  EXECUTE FUNCTION public.saas_meter_operation_row_v1('scan_events.ingested');

CREATE TRIGGER saas_guard_location_pings_ingested_v1
  BEFORE INSERT ON public.location_pings FOR EACH ROW
  EXECUTE FUNCTION public.saas_guard_operation_row_v1('location_pings.ingested');
CREATE TRIGGER saas_meter_location_pings_ingested_v1
  AFTER INSERT ON public.location_pings FOR EACH ROW
  EXECUTE FUNCTION public.saas_meter_operation_row_v1('location_pings.ingested');

CREATE TRIGGER saas_guard_artifact_stored_v1
  BEFORE INSERT ON public.artifacts FOR EACH ROW
  EXECUTE FUNCTION public.saas_guard_operation_row_v1('artifacts.stored');
CREATE TRIGGER saas_guard_pod_link_v1
  BEFORE INSERT OR UPDATE OF relation_type, organization_id, artifact_id ON public.artifact_links
  FOR EACH ROW WHEN (NEW.relation_type = 'pod')
  EXECUTE FUNCTION public.saas_guard_operation_row_v1('pod.artifacts.stored');
CREATE TRIGGER saas_meter_artifact_stored_v1
  AFTER INSERT OR UPDATE OF relation_type, organization_id, artifact_id ON public.artifact_links
  FOR EACH ROW WHEN (NEW.relation_type = 'pod')
  EXECUTE FUNCTION public.saas_meter_operation_row_v1('pod.artifacts.stored');

CREATE TRIGGER saas_guard_api_request_v1
  BEFORE INSERT ON public.api_gateway_requests FOR EACH ROW
  EXECUTE FUNCTION public.saas_meter_operation_row_v1('api.requests');
CREATE TRIGGER saas_meter_api_request_v1
  AFTER INSERT ON public.api_gateway_requests FOR EACH ROW
  EXECUTE FUNCTION public.saas_meter_operation_row_v1('api.requests');

CREATE TRIGGER saas_guard_task_completed_v1
  BEFORE INSERT OR UPDATE OF status ON public.tasks FOR EACH ROW
  EXECUTE FUNCTION public.saas_meter_operation_row_v1('tasks.completed');
CREATE TRIGGER saas_meter_task_completed_v1
  AFTER INSERT OR UPDATE OF status ON public.tasks FOR EACH ROW
  EXECUTE FUNCTION public.saas_meter_operation_row_v1('tasks.completed');

CREATE TRIGGER saas_guard_route_optimized_v1
  BEFORE INSERT OR UPDATE OF status ON public.route_plans FOR EACH ROW
  EXECUTE FUNCTION public.saas_meter_operation_row_v1('routes.optimized');
CREATE TRIGGER saas_meter_route_optimized_v1
  AFTER INSERT OR UPDATE OF status ON public.route_plans FOR EACH ROW
  EXECUTE FUNCTION public.saas_meter_operation_row_v1('routes.optimized');

REVOKE ALL ON FUNCTION public.saas_operation_entitlement_v1(UUID, TEXT, NUMERIC, TEXT, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_require_operation_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.assert_saas_operation_entitlement_v1(UUID, TEXT, NUMERIC, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.record_usage_event_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_operation_entitlement_v1(UUID, TEXT, NUMERIC) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.assert_saas_operation_entitlement_v1(UUID, TEXT, NUMERIC) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_meter_operation_row_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_guard_operation_row_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.check_my_operation_entitlement_v1(TEXT, NUMERIC) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.saas_operation_entitlement_v1(UUID, TEXT, NUMERIC) TO service_role;
GRANT EXECUTE ON FUNCTION public.assert_saas_operation_entitlement_v1(UUID, TEXT, NUMERIC) TO service_role;
GRANT EXECUTE ON FUNCTION api.check_my_operation_entitlement_v1(TEXT, NUMERIC) TO authenticated;
GRANT EXECUTE ON FUNCTION public.record_usage_event_v1(JSONB) TO service_role;

COMMIT;
