-- Shared tenant entitlement read contract for Console, Portal and FieldOps.
-- State is derived server-side from the subscription and canonical usage rows.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '10s';

-- A draft plan does not start a subscription. Keep the existing no-limit
-- behavior until first enrollment, unless staff end it for this tenant.
INSERT INTO public.feature_flags (name, description, scope_type, enabled, rollout_percentage)
VALUES ('saas_unenrolled_operations', 'Allow operations before first subscription', 'global', true, 100)
ON CONFLICT (name) DO NOTHING;

CREATE FUNCTION public.ui_entitlement_state_v1(p_summary jsonb, p_billing_status text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, pg_temp AS $function$
  -- An excluded feature denies just that feature. Only a usage overage
  -- can limit other operations, even when the policy enforces both.
  WITH checks AS (
    SELECT item, item->>'kind' IN ('gauge', 'meter') AND item->'within_plan' = 'false'::jsonb AS over_quota
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_summary->'usage') = 'array'
      THEN p_summary->'usage' ELSE '[]'::jsonb END) item
  )
  SELECT CASE
    WHEN jsonb_typeof(p_summary #> '{subscription,status}') IS DISTINCT FROM 'string'
      OR lower(trim(p_summary #>> '{subscription,status}')) NOT IN ('active', 'trialing', 'past_due', 'suspended')
      OR coalesce(lower(trim(p_billing_status)), '') NOT IN ('active', 'trial', 'suspended') THEN 'unknown'
    WHEN count(*) = 0 OR bool_or(
      coalesce(item->>'kind', '') NOT IN ('gauge', 'meter', 'feature')
      OR jsonb_typeof(item->'within_plan') IS DISTINCT FROM 'boolean'
      OR jsonb_typeof(item->'enforced') IS DISTINCT FROM 'boolean'
    ) THEN 'unknown'
    WHEN lower(trim(p_billing_status)) = 'suspended'
      OR lower(trim(p_summary #>> '{subscription,status}')) = 'suspended' THEN 'suspended'
    WHEN lower(trim(p_summary #>> '{subscription,status}')) = 'past_due' THEN 'past_due'
    WHEN bool_or(over_quota AND item->'enforced' = 'true'::jsonb) THEN 'hard_limit'
    WHEN lower(trim(p_billing_status)) = 'trial'
      OR lower(trim(p_summary #>> '{subscription,status}')) = 'trialing' THEN 'trial'
    WHEN bool_or(over_quota) THEN 'soft_limit'
    ELSE 'healthy'
  END FROM checks;
$function$;
REVOKE ALL ON FUNCTION public.ui_entitlement_state_v1(jsonb, text) FROM PUBLIC, anon, authenticated, service_role;

-- Only the summary and write guard call this function, with the server's
-- own plan summary. Each active metric must occur exactly once and belong
-- to the current plan. A missing catalog must never pass an empty aggregate.
CREATE FUNCTION public.resolve_tenant_entitlement_state_v1(p_org uuid, p_summary jsonb, p_billing text)
RETURNS text LANGUAGE plpgsql STABLE SET search_path TO public, pg_temp AS $function$
DECLARE
  v_plan uuid;
  v_status text;
  v_valid boolean;
BEGIN
  IF p_org IS NULL OR jsonb_typeof(p_summary->'usage') IS DISTINCT FROM 'array' THEN
    RETURN 'unknown';
  END IF;
  SELECT plan_version_id, status INTO v_plan, v_status
    FROM public.saas_subscriptions WHERE organization_id = p_org;
  IF NOT FOUND THEN
    -- All enrollment paths log a plan event, including free trials.
    -- Profile and payment-method edits can precede the first subscription.
    IF p_billing IS DISTINCT FROM 'active'
       OR p_summary->'subscription' IS DISTINCT FROM 'null'::jsonb
       OR public.feature_flag_enabled_v1('saas_unenrolled_operations', p_org) IS NOT TRUE
       OR EXISTS (SELECT 1 FROM public.saas_subscription_events WHERE organization_id = p_org
         AND (plan_version_id IS NOT NULL OR event_type NOT IN ('billing_details.updated',
           'payment_method.add', 'payment_method.default', 'payment_method.remove', 'limits.agreed')))
       OR EXISTS (SELECT 1 FROM public.saas_invoices WHERE organization_id = p_org) THEN
      RETURN 'unknown';
    END IF;
  ELSIF p_summary #>> '{subscription,status}' IS DISTINCT FROM v_status
     OR p_summary #>> '{subscription,plan,plan_version_id}' IS DISTINCT FROM v_plan::text THEN
    RETURN 'unknown';
  END IF;

  SELECT count(*) > 0 AND count(*) = count(DISTINCT e.key)
    AND count(*) = (SELECT count(*) FROM public.saas_entitlements WHERE is_active)
    AND bool_and((
      item->>'kind' = e.kind
      AND jsonb_typeof(item->'used') IN ('number', 'null')
      AND jsonb_typeof(item->'limit') IN ('number', 'null')
      AND CASE WHEN v_plan IS NULL THEN
        item @> '{"reason":"no_subscription","allowed":true,"within_plan":true,"enforced":false,"plan_version_id":null,"limit":null}'
      ELSE
        item->>'plan_version_id' = v_plan::text
        AND CASE
          WHEN v_status = 'suspended' THEN
            item @> '{"reason":"subscription_suspended","within_plan":false,"limit":null}'
          WHEN e.kind = 'feature' THEN
            item->'limit' = 'null'::jsonb AND item->'used' = 'null'::jsonb
            AND item->>'reason' = CASE WHEN item->'within_plan' = 'true'::jsonb THEN 'included' ELSE 'not_in_plan' END
          WHEN item->'limit' = 'null'::jsonb THEN
            item @> '{"reason":"unlimited","within_plan":true}'
          ELSE
            jsonb_typeof(item->'used') = 'number'
            AND item->'within_plan' = to_jsonb(item->'used' <= item->'limit')
            AND item->>'reason' = CASE WHEN item->'within_plan' = 'true'::jsonb THEN 'within_limit' ELSE 'limit_reached' END
        END
        AND item->'allowed' = to_jsonb(item->'within_plan' = 'true'::jsonb OR item->'enforced' = 'false'::jsonb)
      END
    ) IS TRUE)
  INTO v_valid
  FROM jsonb_array_elements(p_summary->'usage') item
  LEFT JOIN public.saas_entitlements e ON e.is_active AND e.key = item->>'key';
  IF v_valid IS NOT TRUE THEN RETURN 'unknown'; END IF;
  IF v_plan IS NULL THEN RETURN 'healthy'; END IF;
  RETURN public.ui_entitlement_state_v1(p_summary, p_billing);
END;
$function$;
REVOKE ALL ON FUNCTION public.resolve_tenant_entitlement_state_v1(uuid, jsonb, text)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.ui_entitlement_summary_v1(p_organization_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_current_org uuid := public.current_user_org_id();
  v_org uuid := coalesce(p_organization_id, v_current_org);
  v_allowed boolean := current_setting('role') = 'service_role';
  v_summary jsonb;
  v_state text;
  v_billing text;
BEGIN
  -- A picker selection never changes the caller's identity. During support
  -- the current org is the visited tenant and platform scope is suspended.
  IF NOT v_allowed AND auth.uid() IS NOT NULL AND v_current_org IS NOT NULL THEN
    v_allowed := v_org = v_current_org OR (
      v_org <> '00000000-0000-0000-0000-000000000000'::uuid
      AND public.is_platform_user()
      AND public.user_has_capability_v1('organizations.read')
      AND public.user_has_capability_v1('saas_plans.read')
    );
  END IF;
  IF v_org IS NULL OR v_allowed IS NOT TRUE THEN
    RAISE EXCEPTION 'tenant_entitlement_forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT o.billing_status INTO v_billing FROM public.organizations o WHERE o.id = v_org;
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002'; END IF;
  v_summary := public.saas_organization_plan_summary_v1(v_org);
  v_state := public.resolve_tenant_entitlement_state_v1(v_org, v_summary, v_billing);
  -- Plan names, dates and usage belong to the capability-checked billing APIs.
  RETURN jsonb_build_object(
    'organization_id', v_org,
    'state', v_state,
    'recovery_href', '/portal/billing');
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_entitlement_summary_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_entitlement_summary_v1(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.ui_entitlement_summary_v1(uuid) TO service_role;

CREATE FUNCTION api.ui_entitlement_summary_v1(p_organization_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, pg_temp AS $function$
  SELECT public.ui_entitlement_summary_v1(p_organization_id);
$function$;
REVOKE ALL ON FUNCTION api.ui_entitlement_summary_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_entitlement_summary_v1(uuid) TO authenticated;

COMMIT;
