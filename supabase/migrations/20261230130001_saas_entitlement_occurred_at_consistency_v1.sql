-- BILL-01/BILL-10: evaluate delayed usage against its occurred_at period.
-- Counter writes already use the event instant. Entitlement checks must use that
-- same instant so a delayed event cannot be checked against the current period.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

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
  v_now TIMESTAMPTZ := COALESCE(p_at, now());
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
      PERFORM pg_advisory_xact_lock(hashtextextended(
        'saas_limit:' || p_organization_id || ':' || p_key, 0));
      v_used := public.saas_entitlement_usage_v1(
        p_organization_id, p_key, v_period, v_now);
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
    'used', v_used, 'period', v_period, 'agreed_limit', v_override IS NOT NULL,
    'occurred_at', v_now);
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
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.check_plan_entitlement_v1($1, $2, $3, now());
$function$;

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
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_operation TEXT := lower(NULLIF(btrim(COALESCE(p_operation_key, '')), ''));
  v_phase TEXT := lower(NULLIF(btrim(COALESCE(p_validation_phase, '')), ''));
  v_row public.saas_operation_entitlements%ROWTYPE;
  v_sub RECORD;
  v_check JSONB;
  v_status TEXT := 'none';
  v_recovery BOOLEAN := FALSE;
BEGIN
  IF v_phase NOT IN ('pre_write', 'post_meter')
    OR p_organization_id IS NULL OR v_operation IS NULL OR p_quantity IS NULL
    OR p_quantity < 0
    OR (v_phase = 'pre_write' AND p_quantity = 0)
    OR (v_phase = 'post_meter' AND p_quantity <> 0) THEN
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

  SELECT s.status, s.plan_version_id INTO v_sub
  FROM public.saas_subscriptions s
  WHERE s.organization_id = p_organization_id;
  IF FOUND THEN v_status := v_sub.status; END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.saas_billing_recovery_allowlist a
    WHERE a.operation_key = v_operation AND a.is_active
      AND v_status = ANY(a.allowed_standings)
  ) INTO v_recovery;

  IF v_status IN ('past_due', 'suspended') THEN
    IF v_recovery THEN
      RETURN jsonb_build_object('allowed', TRUE, 'reason', 'billing_recovery_allowlisted',
        'code', 'billing_recovery_allowed', 'operation_key', v_operation,
        'standing', v_status, 'recovery', TRUE, 'validation_phase', v_phase);
    END IF;
    RETURN jsonb_build_object('allowed', FALSE, 'reason', 'billing_recovery_required',
      'code', 'billing_entitlement_standing_denied', 'operation_key', v_operation,
      'standing', v_status, 'recovery', FALSE, 'validation_phase', v_phase);
  END IF;

  IF v_status IN ('canceled', 'unknown') THEN
    RETURN jsonb_build_object('allowed', FALSE, 'reason', 'subscription_inactive',
      'code', 'billing_entitlement_standing_denied', 'operation_key', v_operation,
      'standing', v_status, 'validation_phase', v_phase);
  END IF;

  IF v_row.entitlement_key IS NULL THEN
    RETURN jsonb_build_object('allowed', TRUE,
      'reason', CASE WHEN v_status = 'none' THEN 'no_subscription' ELSE 'billing_operation' END,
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

CREATE OR REPLACE FUNCTION public.saas_operation_entitlement_v1(
  p_organization_id UUID,
  p_operation_key TEXT,
  p_quantity NUMERIC,
  p_validation_phase TEXT
)
RETURNS JSONB
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.saas_operation_entitlement_v1($1, $2, $3, $4, now());
$function$;

CREATE OR REPLACE FUNCTION public.assert_saas_operation_entitlement_at_v1(
  p_organization_id UUID,
  p_operation_key TEXT,
  p_quantity NUMERIC,
  p_at TIMESTAMPTZ
)
RETURNS VOID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_check JSONB := public.saas_operation_entitlement_v1(
    p_organization_id, p_operation_key, p_quantity, 'pre_write', p_at);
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

  PERFORM public.assert_saas_operation_entitlement_at_v1(
    v_org_id, v_metric_key, v_quantity, v_occurred_at);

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
  PERFORM public.assert_saas_operation_entitlement_at_v1(NEW.organization_id, v_operation, 1, v_time);
  PERFORM public.record_usage_event_v1(jsonb_build_object(
    'organization_id', NEW.organization_id, 'metric_key', v_operation, 'quantity', 1, 'unit', 'count',
    'subject_type', TG_TABLE_NAME, 'subject_id', v_subject, 'actor_user_id', NULL,
    'idempotency_key', v_idempotency, 'occurred_at', v_time,
    'metadata', jsonb_build_object('source_table', TG_TABLE_NAME, 'source_trigger', TG_NAME)
  ));
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.saas_guard_task_completed_before_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  IF NEW.status = 'completed' AND OLD.status IS DISTINCT FROM 'completed' THEN
    PERFORM public.assert_saas_operation_entitlement_at_v1(
      NEW.organization_id, 'tasks.completed', 1, COALESCE(NEW.completed_at, now()));
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.saas_guard_route_optimized_before_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  IF NEW.status = 'solved' AND OLD.status IS DISTINCT FROM 'solved' THEN
    PERFORM public.assert_saas_operation_entitlement_at_v1(
      NEW.organization_id, 'routes.optimized', 1, COALESCE(NEW.solved_at, now()));
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.saas_guard_route_optimized_insert_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  IF NEW.status = 'solved' THEN
    PERFORM public.assert_saas_operation_entitlement_at_v1(
      NEW.organization_id, 'routes.optimized', 1, COALESCE(NEW.solved_at, now()));
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.check_plan_entitlement_v1(UUID, TEXT, NUMERIC, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_operation_entitlement_v1(UUID, TEXT, NUMERIC, TEXT, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.assert_saas_operation_entitlement_at_v1(UUID, TEXT, NUMERIC, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
