-- Shared tenant entitlement read contract for Console, Portal and FieldOps.
-- State is derived server-side from the subscription and canonical usage rows.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE FUNCTION public.ui_entitlement_state_v1(p_summary jsonb, p_billing_status text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, pg_temp AS $function$
  SELECT CASE
    WHEN jsonb_typeof(p_summary->'usage') IS DISTINCT FROM 'array'
      OR jsonb_typeof(p_summary #> '{subscription,status}') IS DISTINCT FROM 'string'
      OR lower(trim(p_summary #>> '{subscription,status}')) NOT IN ('active', 'trialing', 'past_due', 'suspended')
      OR coalesce(lower(trim(p_billing_status)), '') NOT IN ('active', 'trial', 'suspended') THEN 'unknown'
    -- Only expand arrays after checking their shape. Missing keys produce SQL NULL.
    WHEN EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_summary->'usage') item
      WHERE jsonb_typeof(item->'within_plan') IS DISTINCT FROM 'boolean'
         OR jsonb_typeof(item->'enforced') IS DISTINCT FROM 'boolean'
    ) THEN 'unknown'
    WHEN lower(trim(p_billing_status)) = 'suspended'
      OR lower(trim(p_summary #>> '{subscription,status}')) = 'suspended' THEN 'suspended'
    WHEN lower(trim(p_summary #>> '{subscription,status}')) = 'past_due' THEN 'past_due'
    WHEN lower(trim(p_billing_status)) = 'trial'
      OR lower(trim(p_summary #>> '{subscription,status}')) = 'trialing' THEN 'trial'
    WHEN p_summary->'usage' @> '[{"within_plan":false,"enforced":true}]' THEN 'hard_limit'
    WHEN p_summary->'usage' @> '[{"within_plan":false}]' THEN 'soft_limit'
    ELSE 'healthy'
  END;
$function$;
REVOKE ALL ON FUNCTION public.ui_entitlement_state_v1(jsonb, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.ui_entitlement_summary_v1(p_organization_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_org uuid := coalesce(p_organization_id, public.current_user_org_id());
  v_summary jsonb;
  v_state text;
  v_billing text;
BEGIN
  IF v_org IS NULL OR (
    public.request_role_is_service_v1() IS NOT TRUE
    AND (auth.uid() IS NULL OR (v_org IS DISTINCT FROM public.current_user_org_id()
      AND public.is_platform_user() IS NOT TRUE))
  ) THEN
    RAISE EXCEPTION 'tenant_entitlement_forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT o.billing_status INTO v_billing FROM public.organizations o WHERE o.id = v_org;
  IF NOT FOUND THEN RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002'; END IF;
  v_summary := public.saas_organization_plan_summary_v1(v_org);
  v_state := public.ui_entitlement_state_v1(v_summary, v_billing);
  RETURN jsonb_build_object(
    'organization_id', v_org,
    'state', v_state,
    'recovery_href', '/portal/billing',
    'subscription_status', v_summary #>> '{subscription,status}',
    'plan_key', v_summary #>> '{subscription,plan,plan_key}',
    'plan_name_en', v_summary #>> '{subscription,plan,name_en}',
    'plan_name_ar', v_summary #>> '{subscription,plan,name_ar}',
    'current_period_end', v_summary #>> '{subscription,current_period_end}',
    'usage', coalesce(v_summary->'usage', '[]'::jsonb));
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_entitlement_summary_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_entitlement_summary_v1(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.ui_entitlement_summary_v1(uuid) TO service_role;

CREATE FUNCTION api.ui_entitlement_summary_v1()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT public.ui_entitlement_summary_v1(public.current_user_org_id());
$function$;
REVOKE ALL ON FUNCTION api.ui_entitlement_summary_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_entitlement_summary_v1() TO authenticated;

COMMIT;
