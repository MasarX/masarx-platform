-- Shared tenant entitlement read contract for Console, Portal and FieldOps.
-- State is derived server-side from the subscription and canonical usage rows.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE FUNCTION public.ui_entitlement_state_v1(p_summary jsonb, p_billing_status text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, pg_temp AS $function$
  SELECT CASE
    WHEN p_summary IS NULL OR jsonb_typeof(p_summary) <> 'object'
      OR jsonb_typeof(p_summary->'subscription') <> 'object'
      OR nullif(lower(trim(p_summary #>> '{subscription,status}')), '') IS NULL
      OR nullif(lower(trim(p_billing_status)), '') IS NULL
      OR (p_summary ? 'usage' AND jsonb_typeof(p_summary->'usage') <> 'array')
      OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(coalesce(p_summary->'usage', '[]'::jsonb)) item
        WHERE jsonb_typeof(item) <> 'object'
          OR jsonb_typeof(item->'within_plan') <> 'boolean'
          OR jsonb_typeof(item->'enforced') <> 'boolean'
      ) THEN 'unknown'
    WHEN nullif(lower(trim(p_billing_status)), '') NOT IN ('active', 'trial', 'suspended')
      OR nullif(lower(trim(p_summary #>> '{subscription,status}')), '')
        NOT IN ('active', 'trialing', 'past_due', 'suspended') THEN 'unknown'
    WHEN lower(trim(p_billing_status)) = 'suspended'
      OR lower(trim(p_summary #>> '{subscription,status}')) = 'suspended' THEN 'suspended'
    WHEN lower(trim(p_summary #>> '{subscription,status}')) = 'past_due' THEN 'past_due'
    WHEN lower(trim(p_billing_status)) = 'trial'
      OR lower(trim(p_summary #>> '{subscription,status}')) = 'trialing' THEN 'trial'
    WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(p_summary->'usage', '[]'::jsonb)) item
      WHERE (item->>'within_plan')::boolean = false
        AND (item->>'enforced')::boolean = true) THEN 'hard_limit'
    WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(p_summary->'usage', '[]'::jsonb)) item
      WHERE (item->>'within_plan')::boolean = false) THEN 'soft_limit'
    ELSE 'healthy'
  END;
$function$;

CREATE FUNCTION public.ui_entitlement_summary_v1(p_organization_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_org uuid := coalesce(p_organization_id, public.current_user_org_id());
  v_summary jsonb;
  v_state text;
  v_billing text;
BEGIN
  IF v_org IS NULL OR (auth.uid() IS NOT NULL AND v_org <> public.current_user_org_id()
      AND NOT public.is_platform_user()) THEN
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

-- Keep the directory row and the detail resolver on one server-owned projection.
CREATE OR REPLACE FUNCTION public.platform_tenant_rows_v1(p_organization_id uuid, p_own_organization_id uuid)
RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_catalog, pg_temp
AS $function$
  WITH people AS (
    SELECT u.organization_id, count(*) FILTER (WHERE lower(u.status) = 'active') AS active_users,
      max(u.last_login_at) AS last_login_at FROM public.users u
    WHERE p_organization_id IS NULL OR u.organization_id = p_organization_id GROUP BY 1
  ), volume AS (
    SELECT s.organization_id, count(*) FILTER (WHERE s.created_at > now() - interval '30 days') AS recent,
      count(*) FILTER (WHERE s.created_at <= now() - interval '30 days') AS previous, max(s.created_at) AS last_at
    FROM public.shipments s WHERE s.created_at > now() - interval '60 days'
      AND (p_organization_id IS NULL OR s.organization_id = p_organization_id) GROUP BY 1
  ), exceptions AS (
    SELECT t.organization_id, count(*) AS open FROM public.manual_review_tasks t
    WHERE t.resolved_at IS NULL AND (p_organization_id IS NULL OR t.organization_id = p_organization_id) GROUP BY 1
  ), webhooks AS (
    SELECT w.organization_id, count(*) AS failed FROM public.webhook_inbox w
    WHERE w.created_at > now() - interval '7 days' AND w.processing_status = 'failed'
      AND (p_organization_id IS NULL OR w.organization_id = p_organization_id) GROUP BY 1
  ), runs AS (
    SELECT lower(coalesce(r.context ->> 'organization_id', r.context #>> '{payload,organization_id}')) AS organization_id,
      count(*) AS failed FROM public.workflow_runs r
    WHERE r.created_at > now() - interval '7 days' AND r.workflow_status = 'failed' GROUP BY 1
  ), summaries AS (
    SELECT o.id, public.saas_organization_plan_summary_v1(o.id) AS summary
    FROM public.organizations o
    WHERE o.id <> '00000000-0000-0000-0000-000000000000'
      AND (p_organization_id IS NULL OR o.id = p_organization_id)
  )
  SELECT jsonb_build_object(
    'id', o.id, 'name', o.name, 'slug', o.slug, 'lifecycle_status', coalesce(l.status, 'active'),
    'lifecycle_reason', l.reason, 'lifecycle_changed_at', l.changed_at, 'closure_scheduled_for', l.closure_scheduled_for,
    'billing_status', o.billing_status, 'created_at', o.created_at, 'is_own_organization', o.id = p_own_organization_id,
    'active_users', coalesce(p.active_users, 0), 'last_activity_at', greatest(p.last_login_at, v.last_at),
    'shipments_30d', coalesce(v.recent, 0), 'shipments_prev_30d', coalesce(v.previous, 0),
    'open_exceptions', coalesce(e.open, 0), 'failed_webhooks_7d', coalesce(w.failed, 0), 'failed_runs_7d', coalesce(r.failed, 0),
    'health', CASE WHEN NOT public.organization_access_open_v1(o.id) THEN 'blocked'
      WHEN coalesce(w.failed, 0) + coalesce(r.failed, 0) >= public.tenant_lifecycle_policy_v1('attention_failed_work_7d')
        OR (coalesce(v.previous, 0) > 0 AND coalesce(v.recent, 0) = 0) THEN 'attention' ELSE 'good' END,
    'support_session_active', EXISTS (SELECT 1 FROM public.tenant_support_sessions s
      WHERE s.organization_id = o.id AND s.ended_at IS NULL AND s.expires_at > statement_timestamp()),
    'entitlement_state', public.ui_entitlement_state_v1(su.summary, o.billing_status),
    'plan_key', su.summary #>> '{subscription,plan,plan_key}',
    'subscription_status', su.summary #>> '{subscription,status}',
    'entitlement_usage', coalesce(su.summary->'usage', '[]'::jsonb))
  FROM public.organizations o JOIN summaries su ON su.id = o.id
  LEFT JOIN public.organization_lifecycle l ON l.organization_id = o.id
  LEFT JOIN people p ON p.organization_id = o.id LEFT JOIN volume v ON v.organization_id = o.id
  LEFT JOIN exceptions e ON e.organization_id = o.id LEFT JOIN webhooks w ON w.organization_id = o.id
  LEFT JOIN runs r ON r.organization_id = o.id::text
  WHERE p_organization_id IS NULL OR o.id = p_organization_id ORDER BY lower(o.name), o.id;
$function$;

COMMIT;
