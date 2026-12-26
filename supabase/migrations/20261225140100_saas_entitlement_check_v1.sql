-- The plan check other features call, and the counting behind it.
--   Database code: PERFORM public.assert_plan_entitlement_v1(<organization>, '<key>');
--   Browser code:  api.check_my_plan_entitlement_v1('<key>')
-- Limits only block once saas_entitlements_policy.enforcement_mode is hard_fail. Until then the
-- check reports what it would block. An organization without a subscription has no limits.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.saas_entitlement_usage_v1(p_organization_id UUID, p_key TEXT)
RETURNS NUMERIC LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_kind TEXT;
  v_filter JSONB;
BEGIN
  SELECT kind, source_filter INTO v_kind, v_filter FROM public.saas_entitlements WHERE key = p_key;
  IF v_kind = 'meter' THEN
    RETURN (SELECT COALESCE(sum(quantity), 0) FROM public.saas_usage_counters
            WHERE organization_id = p_organization_id AND metric_key = p_key
              AND period_start = date_trunc('month', now() AT TIME ZONE 'UTC')::date);
  END IF;
  RETURN CASE p_key
    WHEN 'branches.active' THEN (SELECT count(*) FROM public.branches
      WHERE organization_id = p_organization_id AND is_active)
    WHEN 'clients.active' THEN (SELECT count(*) FROM public.clients
      WHERE organization_id = p_organization_id AND status = 'active')
    ELSE CASE WHEN p_key IN ('users.active', 'drivers.active') THEN (SELECT count(*) FROM public.users
      WHERE organization_id = p_organization_id AND status IN ('active', 'invited') AND access_scope_type = 'tenant'
        AND (NOT v_filter ? 'user_types' OR v_filter->'user_types' ? user_type)
        AND NOT COALESCE(v_filter->'exclude_user_types' ? user_type, FALSE)) END
  END;
END;
$function$;

CREATE FUNCTION public.check_plan_entitlement_v1(p_organization_id UUID, p_key TEXT, p_quantity NUMERIC DEFAULT 1)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_def public.saas_entitlements%ROWTYPE;
  v_sub RECORD;
  v_policy JSONB;
  v_override JSONB;
  v_limit NUMERIC;
  v_used NUMERIC;
  v_within BOOLEAN;
  v_reason TEXT;
  v_enforced BOOLEAN;
BEGIN
  SELECT * INTO v_def FROM public.saas_entitlements WHERE key = p_key AND is_active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unknown plan entitlement: %', p_key USING ERRCODE = '22023';
  END IF;

  SELECT s.status, s.plan_version_id, v.entitlements INTO v_sub
  FROM public.saas_subscriptions s JOIN public.saas_plan_versions v ON v.id = s.plan_version_id
  WHERE s.organization_id = p_organization_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('key', p_key, 'kind', v_def.kind, 'allowed', TRUE, 'within_plan', TRUE,
      'enforced', FALSE, 'reason', 'no_subscription', 'plan_version_id', NULL, 'limit', NULL);
  END IF;

  v_policy := COALESCE(public.resolve_settings('saas_entitlements_policy', 'tenant', p_organization_id), '{}'::jsonb);
  v_enforced := COALESCE((v_policy->>'enabled')::boolean, TRUE) AND v_policy->>'enforcement_mode' = 'hard_fail';

  -- An agreed limit for this organization wins over its plan.
  SELECT item INTO v_override
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_policy->'limits') = 'array' THEN v_policy->'limits' ELSE '[]'::jsonb END) AS item
  WHERE item->>'metric_key' = p_key AND item->>'period' = 'month' AND COALESCE((item->>'is_active')::boolean, TRUE)
  LIMIT 1;

  IF v_sub.status IN ('suspended', 'canceled') THEN
    v_within := FALSE;
    v_reason := 'subscription_' || v_sub.status;
  ELSIF v_def.kind = 'feature' THEN
    v_within := COALESCE((v_policy->'features'->>p_key)::boolean, (v_sub.entitlements->>p_key)::boolean, FALSE);
    v_reason := CASE WHEN v_within THEN 'included' ELSE 'not_in_plan' END;
  ELSE
    v_limit := CASE WHEN v_override IS NOT NULL THEN (v_override->>'max')::numeric
                    ELSE (v_sub.entitlements->>p_key)::numeric END;
    IF v_limit IS NOT NULL THEN v_used := public.saas_entitlement_usage_v1(p_organization_id, p_key); END IF;
    v_within := v_limit IS NULL OR v_used + GREATEST(COALESCE(p_quantity, 1), 0) <= v_limit;
    v_reason := CASE WHEN v_limit IS NULL THEN 'unlimited' WHEN v_within THEN 'within_limit' ELSE 'limit_reached' END;
  END IF;

  RETURN jsonb_build_object('key', p_key, 'kind', v_def.kind, 'allowed', v_within OR NOT v_enforced,
    'within_plan', v_within, 'enforced', v_enforced, 'reason', v_reason, 'plan_version_id', v_sub.plan_version_id,
    'limit', v_limit, 'used', v_used, 'agreed_limit', v_override IS NOT NULL);
END;
$function$;

CREATE FUNCTION public.assert_plan_entitlement_v1(p_organization_id UUID, p_key TEXT, p_quantity NUMERIC DEFAULT 1)
RETURNS VOID LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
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

-- Any signed-in user may ask whether their own organization's plan allows something. No figures are returned.
CREATE FUNCTION api.check_my_plan_entitlement_v1(p_key TEXT)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_check JSONB;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL THEN
    RAISE EXCEPTION 'Sign in to check the plan' USING ERRCODE = '42501';
  END IF;
  v_check := public.check_plan_entitlement_v1(v_org, p_key);
  RETURN jsonb_build_object('key', p_key, 'allowed', v_check->'allowed', 'reason', v_check->'reason');
END;
$function$;

-------------------------------------------------------------------------------
-- Counting. usage_events is the ledger. The counters are its monthly totals.
-------------------------------------------------------------------------------
CREATE FUNCTION public.saas_count_usage_v1(p_organization_id UUID, p_metric TEXT, p_at TIMESTAMPTZ, p_quantity NUMERIC)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_period DATE := date_trunc('month', p_at AT TIME ZONE 'UTC')::date;
  v_id BIGINT;
BEGIN
  SELECT id INTO v_id FROM public.saas_usage_counters
  WHERE organization_id = p_organization_id AND metric_key = p_metric AND period_start = v_period
  LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF FOUND THEN
    UPDATE public.saas_usage_counters SET quantity = quantity + p_quantity WHERE id = v_id;
  ELSE
    INSERT INTO public.saas_usage_counters (organization_id, metric_key, period_start, quantity)
    VALUES (p_organization_id, p_metric, v_period, p_quantity);
  END IF;
END;
$function$;

CREATE FUNCTION public.saas_usage_events_count_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
BEGIN
  PERFORM public.saas_count_usage_v1(NEW.organization_id, NEW.metric_key, NEW.occurred_at, NEW.quantity);
  RETURN NULL;
END;
$function$;
CREATE TRIGGER saas_usage_events_count AFTER INSERT ON public.usage_events
  FOR EACH ROW EXECUTE FUNCTION public.saas_usage_events_count_v1();

CREATE FUNCTION public.saas_meter_shipments_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_row RECORD;
BEGIN
  FOR v_row IN SELECT organization_id, count(*) AS quantity FROM new_rows GROUP BY organization_id ORDER BY organization_id LOOP
    BEGIN
      INSERT INTO public.usage_events (organization_id, metric_key, quantity, unit, occurred_at, metadata)
      VALUES (v_row.organization_id, 'shipments.created', v_row.quantity, 'count', now(), '{"source":"shipments"}');
    EXCEPTION WHEN check_violation THEN
      -- A missing monthly partition must not stop shipments. The total is still counted.
      RAISE WARNING 'usage_events could not record % shipments: %', v_row.quantity, SQLERRM;
      PERFORM public.saas_count_usage_v1(v_row.organization_id, 'shipments.created', now(), v_row.quantity);
    END;
    PERFORM public.assert_plan_entitlement_v1(v_row.organization_id, 'shipments.created', 0);
  END LOOP;
  RETURN NULL;
END;
$function$;
CREATE TRIGGER saas_meter_shipments AFTER INSERT ON public.shipments
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.saas_meter_shipments_v1();

-- The row is already stored when these run, so the check asks for no extra quantity. The lock makes
-- two people adding the last seat take turns.
CREATE FUNCTION public.saas_limit_records_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_key TEXT := TG_ARGV[0];
BEGIN
  IF TG_TABLE_NAME = 'users' THEN
    SELECT key INTO v_key FROM public.saas_entitlements
    WHERE key IN ('users.active', 'drivers.active')
      AND (NOT source_filter ? 'user_types' OR source_filter->'user_types' ? NEW.user_type)
      AND NOT COALESCE(source_filter->'exclude_user_types' ? NEW.user_type, FALSE)
    LIMIT 1;
  END IF;
  IF v_key IS NOT NULL AND EXISTS (SELECT 1 FROM public.saas_subscriptions WHERE organization_id = NEW.organization_id) THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('saas_limit:' || NEW.organization_id || ':' || v_key, 0));
    PERFORM public.assert_plan_entitlement_v1(NEW.organization_id, v_key, 0);
  END IF;
  RETURN NULL;
END;
$function$;
CREATE TRIGGER saas_limit_branches_insert AFTER INSERT ON public.branches
  FOR EACH ROW WHEN (NEW.is_active) EXECUTE FUNCTION public.saas_limit_records_v1('branches.active');
CREATE TRIGGER saas_limit_branches_update AFTER UPDATE OF is_active ON public.branches
  FOR EACH ROW WHEN (NEW.is_active AND NOT OLD.is_active) EXECUTE FUNCTION public.saas_limit_records_v1('branches.active');
CREATE TRIGGER saas_limit_clients_insert AFTER INSERT ON public.clients
  FOR EACH ROW WHEN (NEW.status = 'active') EXECUTE FUNCTION public.saas_limit_records_v1('clients.active');
CREATE TRIGGER saas_limit_clients_update AFTER UPDATE OF status ON public.clients
  FOR EACH ROW WHEN (NEW.status = 'active' AND OLD.status IS DISTINCT FROM 'active') EXECUTE FUNCTION public.saas_limit_records_v1('clients.active');
CREATE TRIGGER saas_limit_users_insert AFTER INSERT ON public.users
  FOR EACH ROW WHEN (NEW.status IN ('active', 'invited') AND NEW.access_scope_type = 'tenant')
  EXECUTE FUNCTION public.saas_limit_records_v1();
CREATE TRIGGER saas_limit_users_update AFTER UPDATE OF status, user_type, access_scope_type ON public.users
  FOR EACH ROW WHEN (NEW.status IN ('active', 'invited') AND NEW.access_scope_type = 'tenant'
    AND (OLD.status NOT IN ('active', 'invited') OR OLD.user_type IS DISTINCT FROM NEW.user_type
      OR OLD.access_scope_type IS DISTINCT FROM NEW.access_scope_type))
  EXECUTE FUNCTION public.saas_limit_records_v1();

-- Count this month's shipments from before the trigger existed.
INSERT INTO public.saas_usage_counters (organization_id, metric_key, period_start, quantity)
SELECT organization_id, 'shipments.created', date_trunc('month', now() AT TIME ZONE 'UTC')::date, count(*)
FROM public.shipments
WHERE created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
GROUP BY organization_id;

REVOKE ALL ON FUNCTION public.saas_entitlement_usage_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.check_plan_entitlement_v1(UUID, TEXT, NUMERIC) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.assert_plan_entitlement_v1(UUID, TEXT, NUMERIC) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_count_usage_v1(UUID, TEXT, TIMESTAMPTZ, NUMERIC) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_usage_events_count_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_meter_shipments_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.saas_limit_records_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.check_my_plan_entitlement_v1(TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.check_plan_entitlement_v1(UUID, TEXT, NUMERIC) TO service_role;
GRANT EXECUTE ON FUNCTION public.assert_plan_entitlement_v1(UUID, TEXT, NUMERIC) TO service_role;
GRANT EXECUTE ON FUNCTION api.check_my_plan_entitlement_v1(TEXT) TO authenticated;

-- The UI executor writes the tables that now carry the plan limit trigger, so its plan gains one
-- EXECUTE dependency. Extend the sealed executor receipt by exactly that entry.
GRANT EXECUTE ON FUNCTION public.saas_limit_records_v1() TO ui_rpc_executor;
DO $receipt$
DECLARE
  prior_seal text;
  prior_before jsonb;
  prior_after jsonb;
  allowed_dependency jsonb := jsonb_build_array(jsonb_build_object(
    'object_kind', 'function', 'object_id', 'public.saas_limit_records_v1()'::regprocedure::oid,
    'privilege', 'EXECUTE', 'column_name', NULL));
  current_plan jsonb;
  expected_after jsonb;
  digest text;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid = 'public.marketplace_review_readback_state_v1'::regclass)
      IS DISTINCT FROM current_user::regrole::oid THEN
    RAISE EXCEPTION 'Plan limit receipt extension requires the existing receipt owner' USING ERRCODE = '42501';
  END IF;
  prior_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  IF prior_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || digest THEN
    RAISE EXCEPTION 'Marketplace predecessor receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT prior_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT prior_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
    INTO current_plan FROM public.ui_rpc_executor_privilege_plan_v1() AS p;
  SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
    entry->>'privilege', entry->>'column_name') INTO expected_after
  FROM jsonb_array_elements(prior_after || allowed_dependency) AS plan(entry);
  IF current_plan IS DISTINCT FROM expected_after THEN
    RAISE EXCEPTION 'Unexpected executor plan after adding the plan limit trigger';
  END IF;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value) VALUES (
    'saas_limit_records_extension_v1',
    jsonb_build_object('predecessor_seal', prior_seal, 'plan_before', prior_before,
      'plan_after', prior_after, 'added', allowed_dependency)
  );
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || allowed_dependency) AS plan(entry)
  ) WHERE key IN ('plan_before', 'plan_after');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || digest);
END;
$receipt$;

COMMIT;
