-- BILL-01/BILL-10: centralized standing, operation entitlement, and write-boundary metering.
-- Operation keys and billing recovery access are data rows so new operations do not require code branches.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE TABLE public.saas_operation_entitlements (
  operation_key TEXT PRIMARY KEY CHECK (operation_key ~ '^[a-z][a-z0-9_.]*$'),
  entitlement_key TEXT REFERENCES public.saas_entitlements(key) ON DELETE RESTRICT,
  operation_kind TEXT NOT NULL DEFAULT 'write' CHECK (operation_kind IN ('write', 'read')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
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
  ('pod.artifacts.stored', 'pod.artifacts.stored', 'write'),
  ('api.requests', 'api.requests', 'write'),
  ('shipments.created', 'shipments.created', 'write'),
  ('billing.subscription.read', NULL, 'read'),
  ('billing.invoice.read', NULL, 'read'),
  ('billing.invoice.report_payment', NULL, 'write'),
  ('billing.payment_method.update', NULL, 'write'),
  ('billing.profile.update', NULL, 'write'),
  ('saas_billing.read', NULL, 'read'),
  ('saas_billing.write', NULL, 'write')
ON CONFLICT (operation_key) DO UPDATE
SET entitlement_key = EXCLUDED.entitlement_key,
    operation_kind = EXCLUDED.operation_kind,
    is_active = TRUE,
    updated_at = now();

INSERT INTO public.saas_billing_recovery_allowlist (operation_key)
VALUES
  ('billing.subscription.read'),
  ('billing.invoice.read'),
  ('billing.invoice.report_payment'),
  ('billing.payment_method.update'),
  ('billing.profile.update'),
  ('saas_billing.read'),
  ('saas_billing.write')
ON CONFLICT (operation_key) DO UPDATE SET is_active = TRUE, updated_at = now();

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
SELECT public.apply_table_contracts('public');

CREATE OR REPLACE FUNCTION public.saas_operation_entitlement_v1(
  p_organization_id UUID,
  p_operation_key TEXT,
  p_quantity NUMERIC DEFAULT 1
)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_operation TEXT := lower(NULLIF(btrim(COALESCE(p_operation_key, '')), ''));
  v_row public.saas_operation_entitlements%ROWTYPE;
  v_sub RECORD;
  v_check JSONB;
  v_status TEXT := 'none';
  v_recovery BOOLEAN := FALSE;
BEGIN
  IF p_organization_id IS NULL OR v_operation IS NULL OR p_quantity IS NULL OR p_quantity <= 0 THEN
    RETURN jsonb_build_object('allowed', FALSE, 'reason', 'invalid_request', 'code', 'billing_entitlement_invalid_request');
  END IF;

  SELECT * INTO v_row
  FROM public.saas_operation_entitlements
  WHERE operation_key = v_operation AND is_active;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('allowed', FALSE, 'reason', 'unknown_operation', 'code', 'billing_entitlement_unknown_operation',
      'operation_key', v_operation);
  END IF;

  SELECT s.status, s.plan_version_id
    INTO v_sub
  FROM public.saas_subscriptions s
  WHERE s.organization_id = p_organization_id;
  IF FOUND THEN v_status := v_sub.status; END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.saas_billing_recovery_allowlist a
    WHERE a.operation_key = v_operation AND a.is_active AND v_status = ANY(a.allowed_standings)
  ) INTO v_recovery;

  IF v_status IN ('past_due', 'suspended') THEN
    IF v_recovery THEN
      RETURN jsonb_build_object('allowed', TRUE, 'reason', 'billing_recovery_allowlisted', 'code', 'billing_recovery_allowed',
        'operation_key', v_operation, 'standing', v_status, 'recovery', TRUE);
    END IF;
    RETURN jsonb_build_object('allowed', FALSE, 'reason', 'billing_recovery_required', 'code', 'billing_entitlement_standing_denied',
      'operation_key', v_operation, 'standing', v_status, 'recovery', FALSE);
  END IF;

  IF v_status IN ('canceled', 'unknown') THEN
    RETURN jsonb_build_object('allowed', FALSE, 'reason', 'subscription_inactive', 'code', 'billing_entitlement_standing_denied',
      'operation_key', v_operation, 'standing', v_status);
  END IF;

  IF v_row.entitlement_key IS NULL THEN
    RETURN jsonb_build_object('allowed', TRUE, 'reason', CASE WHEN v_status = 'none' THEN 'no_subscription' ELSE 'billing_operation' END,
      'code', 'billing_entitlement_allowed', 'operation_key', v_operation, 'standing', v_status);
  END IF;

  v_check := public.check_plan_entitlement_v1(p_organization_id, v_row.entitlement_key, p_quantity);
  RETURN v_check || jsonb_build_object('operation_key', v_operation, 'standing', v_status,
    'code', CASE WHEN (v_check->>'allowed')::boolean THEN 'billing_entitlement_allowed' ELSE 'billing_entitlement_limit_denied' END);
END;
$function$;

CREATE OR REPLACE FUNCTION public.assert_saas_operation_entitlement_v1(
  p_organization_id UUID,
  p_operation_key TEXT,
  p_quantity NUMERIC DEFAULT 1
)
RETURNS VOID
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_check JSONB := public.saas_operation_entitlement_v1(p_organization_id, p_operation_key, p_quantity);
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

CREATE OR REPLACE FUNCTION api.check_my_operation_entitlement_v1(
  p_operation_key TEXT,
  p_quantity NUMERIC DEFAULT 1
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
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
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_event JSONB := COALESCE(p_event, '{}'::jsonb);
  v_event_id UUID := gen_random_uuid();
  v_org_id UUID;
  v_client_id UUID;
  v_sender_id UUID;
  v_metric_key TEXT;
  v_quantity NUMERIC := 1;
  v_unit TEXT;
  v_subject_type TEXT;
  v_subject_id UUID;
  v_actor_user_id UUID;
  v_idempotency_key TEXT;
  v_metadata JSONB := '{}'::jsonb;
  v_occurred_at TIMESTAMPTZ;
  v_partition_base TEXT;
  v_hash_parent RECORD;
  v_remainder INT;
  v_expected_partition TEXT;
  v_missing BOOLEAN := FALSE;
BEGIN
  IF jsonb_typeof(v_event) <> 'object' THEN
    RAISE EXCEPTION 'billing_meter_invalid_event' USING ERRCODE = '23514';
  END IF;
  BEGIN v_org_id := NULLIF(v_event->>'organization_id', '')::uuid; EXCEPTION WHEN others THEN v_org_id := NULL; END;
  BEGIN v_client_id := NULLIF(v_event->>'client_id', '')::uuid; EXCEPTION WHEN others THEN v_client_id := NULL; END;
  BEGIN v_sender_id := NULLIF(v_event->>'sender_id', '')::uuid; EXCEPTION WHEN others THEN v_sender_id := NULL; END;
  BEGIN v_actor_user_id := NULLIF(v_event->>'actor_user_id', '')::uuid; EXCEPTION WHEN others THEN v_actor_user_id := NULL; END;
  BEGIN v_subject_id := NULLIF(v_event->>'subject_id', '')::uuid; EXCEPTION WHEN others THEN v_subject_id := NULL; END;
  v_metric_key := lower(NULLIF(btrim(COALESCE(v_event->>'metric_key', '')), ''));
  v_unit := lower(NULLIF(btrim(COALESCE(v_event->>'unit', '')), ''));
  v_subject_type := lower(NULLIF(btrim(COALESCE(v_event->>'subject_type', '')), ''));
  v_idempotency_key := NULLIF(btrim(COALESCE(v_event->>'idempotency_key', '')), '');
  BEGIN v_quantity := NULLIF(v_event->>'quantity', '')::numeric; EXCEPTION WHEN others THEN v_quantity := 1; END;
  BEGIN v_occurred_at := NULLIF(v_event->>'occurred_at', '')::timestamptz; EXCEPTION WHEN others THEN v_occurred_at := NULL; END;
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

  PERFORM public.assert_saas_operation_entitlement_v1(v_org_id, v_metric_key, v_quantity);

  v_partition_base := public.generate_partition_name_range_monthly('usage_events', v_occurred_at);
  FOR v_hash_parent IN
    SELECT c.relname FROM pg_class c JOIN pg_inherits i ON i.inhrelid = c.oid
    JOIN pg_class p ON p.oid = i.inhparent WHERE p.relname = 'usage_events' AND c.relkind = 'r' ORDER BY c.relname
  LOOP
    SELECT COALESCE(NULLIF(regexp_replace(v_hash_parent.relname, '.*_p([0-9]+)$', '\\1'),''), '0')::int INTO v_remainder;
    v_expected_partition := format('%s_p%s', v_partition_base, v_remainder);
    IF to_regclass('public.' || v_expected_partition) IS NULL THEN v_missing := TRUE; EXIT; END IF;
  END LOOP;
  IF v_missing THEN PERFORM public.create_next_partitions(); END IF;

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

CREATE OR REPLACE FUNCTION public.saas_meter_operation_row_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_operation TEXT := TG_ARGV[0];
  v_subject UUID := COALESCE(NEW.id, gen_random_uuid());
  v_time TIMESTAMPTZ := COALESCE(NEW.created_at, now());
  v_idempotency TEXT := format('billing:%s:%s', v_operation, v_subject);
BEGIN
  PERFORM public.assert_saas_operation_entitlement_v1(NEW.organization_id, v_operation, 1);
  PERFORM public.record_usage_event_v1(jsonb_build_object(
    'organization_id', NEW.organization_id,
    'metric_key', v_operation,
    'quantity', 1,
    'unit', 'count',
    'subject_type', TG_TABLE_NAME,
    'subject_id', v_subject,
    'actor_user_id', NULL,
    'idempotency_key', v_idempotency,
    'occurred_at', v_time,
    'metadata', jsonb_build_object('source_table', TG_TABLE_NAME, 'source_trigger', TG_NAME)
  ));
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.saas_guard_operation_row_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_organization_id UUID;
BEGIN
  v_organization_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.organization_id ELSE NEW.organization_id END;
  PERFORM public.assert_saas_operation_entitlement_v1(v_organization_id, TG_ARGV[0], 1);
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$function$;

-- Tenant billing writes remain available during recovery, while unrelated operational
-- writes are denied by the same standing guard used by metered boundaries.
DROP TRIGGER IF EXISTS saas_guard_billing_profile_v1 ON public.saas_billing_profiles;
CREATE TRIGGER saas_guard_billing_profile_v1
  BEFORE INSERT OR UPDATE ON public.saas_billing_profiles FOR EACH ROW
  EXECUTE FUNCTION public.saas_guard_operation_row_v1('billing.profile.update');
DROP TRIGGER IF EXISTS saas_guard_payment_method_v1 ON public.saas_payment_methods;
CREATE TRIGGER saas_guard_payment_method_v1
  BEFORE INSERT OR UPDATE OR DELETE ON public.saas_payment_methods FOR EACH ROW
  EXECUTE FUNCTION public.saas_guard_operation_row_v1('billing.payment_method.update');
DROP TRIGGER IF EXISTS saas_guard_payment_report_v1 ON public.saas_payments;
CREATE TRIGGER saas_guard_payment_report_v1
  BEFORE INSERT OR UPDATE ON public.saas_payments FOR EACH ROW
  EXECUTE FUNCTION public.saas_guard_operation_row_v1('billing.invoice.report_payment');

-- A single row trigger function handles the common meter/guard contract. The task trigger uses a
-- dedicated function because PostgreSQL WHEN clauses cannot inspect OLD on INSERT and UPDATE alike.
DROP TRIGGER IF EXISTS saas_guard_scan_events_ingested_v1 ON public.scan_events;
CREATE TRIGGER saas_guard_scan_events_ingested_v1
  BEFORE INSERT ON public.scan_events FOR EACH ROW
  EXECUTE FUNCTION public.saas_meter_operation_row_v1('scan_events.ingested');
DROP TRIGGER IF EXISTS saas_guard_location_pings_ingested_v1 ON public.location_pings;
CREATE TRIGGER saas_guard_location_pings_ingested_v1
  BEFORE INSERT ON public.location_pings FOR EACH ROW
  EXECUTE FUNCTION public.saas_meter_operation_row_v1('location_pings.ingested');
DROP TRIGGER IF EXISTS saas_guard_artifact_stored_v1 ON public.artifacts;
CREATE TRIGGER saas_guard_artifact_stored_v1
  BEFORE INSERT ON public.artifacts FOR EACH ROW
  EXECUTE FUNCTION public.saas_meter_operation_row_v1('pod.artifacts.stored');
DROP TRIGGER IF EXISTS saas_guard_api_request_v1 ON public.api_gateway_requests;
CREATE TRIGGER saas_guard_api_request_v1
  BEFORE INSERT ON public.api_gateway_requests FOR EACH ROW
  EXECUTE FUNCTION public.saas_meter_operation_row_v1('api.requests');

-- Task completion and route optimization are state transitions, so meter after the transition while
-- retaining a fail-closed BEFORE guard.
CREATE OR REPLACE FUNCTION public.saas_guard_task_completed_before_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  IF NEW.status = 'completed' AND OLD.status IS DISTINCT FROM 'completed' THEN
    PERFORM public.assert_saas_operation_entitlement_v1(NEW.organization_id, 'tasks.completed', 1);
  END IF;
  RETURN NEW;
END;
$function$;
CREATE OR REPLACE FUNCTION public.saas_meter_task_completed_after_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  IF NEW.status = 'completed' AND OLD.status IS DISTINCT FROM 'completed' THEN
    PERFORM public.record_usage_event_v1(jsonb_build_object(
      'organization_id', NEW.organization_id, 'metric_key', 'tasks.completed', 'quantity', 1, 'unit', 'count',
      'subject_type', 'tasks', 'subject_id', NEW.id, 'actor_user_id', NEW.assigned_to,
      'idempotency_key', format('billing:tasks.completed:%s', NEW.id), 'occurred_at', COALESCE(NEW.completed_at, now()),
      'metadata', jsonb_build_object('source_table', 'tasks', 'source_trigger', TG_NAME)
    ));
  END IF;
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS saas_guard_task_completed_before_v1 ON public.tasks;
CREATE TRIGGER saas_guard_task_completed_before_v1
  BEFORE UPDATE OF status ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.saas_guard_task_completed_before_v1();
DROP TRIGGER IF EXISTS saas_meter_task_completed_after_v1 ON public.tasks;
CREATE TRIGGER saas_meter_task_completed_after_v1
  AFTER UPDATE OF status ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.saas_meter_task_completed_after_v1();

CREATE OR REPLACE FUNCTION public.saas_guard_route_optimized_before_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  IF NEW.status = 'solved' AND OLD.status IS DISTINCT FROM 'solved' THEN
    PERFORM public.assert_saas_operation_entitlement_v1(NEW.organization_id, 'routes.optimized', 1);
  END IF;
  RETURN NEW;
END;
$function$;
CREATE OR REPLACE FUNCTION public.saas_guard_route_optimized_insert_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  IF NEW.status = 'solved' THEN
    PERFORM public.assert_saas_operation_entitlement_v1(NEW.organization_id, 'routes.optimized', 1);
  END IF;
  RETURN NEW;
END;
$function$;
CREATE OR REPLACE FUNCTION public.saas_meter_route_optimized_after_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  IF NEW.status = 'solved' AND OLD.status IS DISTINCT FROM 'solved' THEN
    PERFORM public.record_usage_event_v1(jsonb_build_object(
      'organization_id', NEW.organization_id, 'metric_key', 'routes.optimized', 'quantity', 1, 'unit', 'count',
      'subject_type', 'route_plans', 'subject_id', NEW.id, 'actor_user_id', NEW.requested_by_user_id,
      'idempotency_key', format('billing:routes.optimized:%s', NEW.id), 'occurred_at', COALESCE(NEW.solved_at, now()),
      'metadata', jsonb_build_object('source_table', 'route_plans', 'source_trigger', TG_NAME)
    ));
  END IF;
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS saas_guard_route_optimized_before_v1 ON public.route_plans;
CREATE TRIGGER saas_guard_route_optimized_before_v1
  BEFORE UPDATE OF status ON public.route_plans FOR EACH ROW EXECUTE FUNCTION public.saas_guard_route_optimized_before_v1();
DROP TRIGGER IF EXISTS saas_guard_route_optimized_insert_v1 ON public.route_plans;
CREATE TRIGGER saas_guard_route_optimized_insert_v1
  BEFORE INSERT ON public.route_plans FOR EACH ROW EXECUTE FUNCTION public.saas_guard_route_optimized_insert_v1();
DROP TRIGGER IF EXISTS saas_meter_route_optimized_after_v1 ON public.route_plans;
CREATE TRIGGER saas_meter_route_optimized_after_v1
  AFTER UPDATE OF status ON public.route_plans FOR EACH ROW EXECUTE FUNCTION public.saas_meter_route_optimized_after_v1();
DROP TRIGGER IF EXISTS saas_meter_route_optimized_insert_v1 ON public.route_plans;
CREATE TRIGGER saas_meter_route_optimized_insert_v1
  AFTER INSERT ON public.route_plans FOR EACH ROW WHEN (NEW.status = 'solved')
  EXECUTE FUNCTION public.saas_meter_operation_row_v1('routes.optimized');

REVOKE ALL ON FUNCTION public.saas_operation_entitlement_v1(UUID, TEXT, NUMERIC) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.assert_saas_operation_entitlement_v1(UUID, TEXT, NUMERIC) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_meter_operation_row_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_guard_operation_row_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_guard_task_completed_before_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_meter_task_completed_after_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_guard_route_optimized_before_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_guard_route_optimized_insert_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_meter_route_optimized_after_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.check_my_operation_entitlement_v1(TEXT, NUMERIC) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.saas_operation_entitlement_v1(UUID, TEXT, NUMERIC) TO service_role;
GRANT EXECUTE ON FUNCTION public.assert_saas_operation_entitlement_v1(UUID, TEXT, NUMERIC) TO service_role;
GRANT EXECUTE ON FUNCTION api.check_my_operation_entitlement_v1(TEXT, NUMERIC) TO authenticated;
GRANT EXECUTE ON FUNCTION public.record_usage_event_v1(JSONB) TO service_role;

COMMIT;
