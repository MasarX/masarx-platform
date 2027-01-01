-- SYS-01. Extend the shared directory page projection after the cursor and
-- tenant health migrations. The plan policy describes configured limits only.
-- Live usage and write decisions stay with the canonical entitlement resolver.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.platform_tenant_batch_v1(p_ids uuid[], p_own_organization_id uuid)
RETURNS SETOF jsonb LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp
AS $function$
  WITH access AS MATERIALIZED (
    SELECT auth.uid() IS NOT NULL AND public.current_user_org_id() IS NOT NULL
      AND public.is_platform_user()
      AND public.user_has_capability_v1('organizations.read')
      AND public.user_has_capability_v1('saas_plans.read') AS can_read_plans
  ), subscriptions AS (
    -- resolve_settings selects the tenant row as a whole, then global.
    -- Both settings joins are unique by category, scope type and scope hash.
    SELECT sub.organization_id, sub.status, plan.name_en, plan.name_ar,
      COALESCE(t.cached_value, g.cached_value) AS policy
    FROM public.saas_subscriptions sub
    LEFT JOIN public.saas_plan_versions v ON v.id = sub.plan_version_id
    LEFT JOIN public.saas_plans plan ON plan.id = v.plan_id
    LEFT JOIN public.settings t ON t.category = 'saas_entitlements_policy'
      AND t.scope_type = 'tenant' AND t.scope_hash = sub.organization_id
    LEFT JOIN public.settings g ON g.category = 'saas_entitlements_policy'
      AND g.scope_type = 'global' AND g.scope_id IS NULL
    WHERE (SELECT can_read_plans FROM access) IS TRUE
      AND (p_ids IS NULL OR sub.organization_id = ANY(p_ids))
  ), people AS (
    SELECT u.organization_id, count(*) FILTER (WHERE lower(u.status) = 'active') AS active_users,
      max(u.last_login_at) AS last_login_at
    FROM public.users u
    WHERE p_ids IS NULL OR u.organization_id = ANY(p_ids)
    GROUP BY 1
  ), support AS (
    SELECT DISTINCT s.organization_id FROM public.tenant_support_sessions s
    WHERE s.ended_at IS NULL AND s.expires_at > statement_timestamp()
      AND (p_ids IS NULL OR s.organization_id = ANY(p_ids))
  )
  SELECT jsonb_build_object(
    'id', o.id, 'name', o.name, 'slug', o.slug,
    'lifecycle_status', COALESCE(l.status, 'active'), 'lifecycle_reason', l.reason,
    'lifecycle_changed_at', l.changed_at, 'closure_scheduled_for', l.closure_scheduled_for,
    'billing_status', o.billing_status, 'created_at', o.created_at,
    'is_own_organization', o.id = p_own_organization_id,
    'active_users', COALESCE(p.active_users, 0), 'last_activity_at', GREATEST(p.last_login_at, h.last_at),
    'shipments_30d', h.recent, 'shipments_prev_30d', h.previous, 'open_exceptions', h.open_exceptions,
    'failed_webhooks_7d', h.failed_webhooks, 'failed_runs_7d', h.failed_runs,
    'health', h.health, 'health_score', h.health_score, 'health_dimensions', h.health_dimensions,
    'health_reason_codes', h.health_reason_codes, 'health_policy_scope', h.health_policy_scope,
    'support_session_active', s.organization_id IS NOT NULL)
  -- Omit the key entirely for directory-only readers. A null value means
  -- authorized staff found no subscription, including before first enrollment.
  || CASE WHEN (SELECT can_read_plans FROM access) IS TRUE THEN
    jsonb_build_object('plan_summary', CASE WHEN b.organization_id IS NOT NULL THEN
      jsonb_build_object('plan_name_en', b.name_en, 'plan_name_ar', b.name_ar, 'status', b.status,
        'entitlement_mode', CASE
          WHEN b.policy->'enabled' = 'false'::jsonb THEN 'disabled'
          WHEN b.policy->>'enforcement_mode' IN ('hard_fail', 'log_only') THEN b.policy->>'enforcement_mode'
        END)
    END)
  ELSE '{}'::jsonb END
  FROM public.platform_tenant_health_v1(p_ids, true) h
  LEFT JOIN subscriptions b ON b.organization_id = h.id
  JOIN public.organizations o ON o.id = h.id
  LEFT JOIN public.organization_lifecycle l ON l.organization_id = o.id
  LEFT JOIN people p ON p.organization_id = o.id
  LEFT JOIN support s ON s.organization_id = o.id
  ORDER BY lower(o.name), o.id;
$function$;
REVOKE ALL ON FUNCTION public.platform_tenant_batch_v1(uuid[], uuid) FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
