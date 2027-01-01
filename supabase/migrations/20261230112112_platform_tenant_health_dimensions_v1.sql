-- Track 2 / SYS-10. The directory and detail RPCs use the same effective policy.
BEGIN;

-- Counts and attention filters need the score, but not the JSON breakdown,
-- user activity or support sessions. NULL ids means all tenants, '{}' means none.
CREATE FUNCTION public.platform_tenant_health_v1(p_ids uuid[], p_details boolean)
RETURNS TABLE (id uuid, recent bigint, previous bigint, last_at timestamptz,
  failed_webhooks bigint, failed_runs bigint, open_exceptions bigint,
  health text, health_score integer, health_dimensions jsonb, health_reason_codes jsonb, health_policy_scope text)
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp
AS $function$
  WITH volume AS (
    SELECT s.organization_id, count(*) FILTER (WHERE s.created_at > now() - interval '30 days') AS recent,
      count(*) FILTER (WHERE s.created_at <= now() - interval '30 days') AS previous, max(s.created_at) AS last_at
    FROM public.shipments s
    WHERE s.created_at > now() - interval '60 days'
      AND (p_ids IS NULL OR s.organization_id = ANY(p_ids))
    GROUP BY 1
  ), exceptions AS (
    SELECT t.organization_id, count(*) AS open
    FROM public.manual_review_tasks t
    WHERE t.resolved_at IS NULL AND (p_ids IS NULL OR t.organization_id = ANY(p_ids))
    GROUP BY 1
  ), webhooks AS (
    SELECT w.organization_id, count(*) AS failed
    FROM public.webhook_inbox w
    WHERE w.created_at > now() - interval '7 days' AND w.processing_status = 'failed'
      AND (p_ids IS NULL OR w.organization_id = ANY(p_ids))
    GROUP BY 1
  ), runs AS (
    SELECT lower(COALESCE(r.context ->> 'organization_id', r.context #>> '{payload,organization_id}')) AS organization_id,
      count(*) AS failed
    FROM public.workflow_runs r
    WHERE r.created_at > now() - interval '7 days' AND r.workflow_status = 'failed'
      AND (p_ids IS NULL OR lower(COALESCE(r.context ->> 'organization_id', r.context #>> '{payload,organization_id}'))
        = ANY(p_ids::text[]))
    GROUP BY 1
  ), policies AS MATERIALIZED (
    -- Evaluate the access signal from the joined lifecycle and billing rows,
    -- matching organization_access_open_v1 without per-tenant lookups.
    SELECT o.id, lower(COALESCE(o.billing_status, '')) <> 'suspended'
        AND COALESCE(l.status, 'active') NOT IN ('suspended', 'closed', 'erased') AS access_open,
      COALESCE(v.recent, 0) AS shipments_30d, COALESCE(v.previous, 0) AS shipments_prev_30d,
      v.last_at, COALESCE(e.open, 0) AS open_exceptions,
      COALESCE(w.failed, 0) AS failed_webhooks_7d, COALESCE(r.failed, 0) AS failed_runs_7d,
      CASE WHEN t.id IS NULL THEN g.cached_value
        ELSE public.deep_merge_jsonb(g.cached_value, t.cached_value) END AS policy,
      CASE WHEN t.id IS NULL THEN 'global' ELSE 'tenant' END AS policy_scope
    FROM public.organizations o
    LEFT JOIN public.organization_lifecycle l ON l.organization_id = o.id
    LEFT JOIN volume v ON v.organization_id = o.id
    LEFT JOIN exceptions e ON e.organization_id = o.id
    LEFT JOIN webhooks w ON w.organization_id = o.id
    LEFT JOIN runs r ON r.organization_id = o.id::text
    LEFT JOIN public.settings g ON g.category = 'tenant_health_score_policy'
      AND g.scope_type = 'global' AND g.scope_id IS NULL
    LEFT JOIN public.settings t ON t.category = 'tenant_health_score_policy'
      AND t.scope_type = 'tenant' AND t.scope_hash = o.id
    WHERE o.id <> '00000000-0000-0000-0000-000000000000' AND (p_ids IS NULL OR o.id = ANY(p_ids))
  ), dimensions AS (
    SELECT p.id,
      d.key,
      d.value,
      CASE d.key
        WHEN 'access' THEN CASE WHEN p.access_open THEN 100::numeric ELSE 0::numeric END
        WHEN 'volume' THEN CASE
          WHEN p.shipments_prev_30d = 0 OR p.shipments_30d >= p.shipments_prev_30d * (d.value ->> 'ratio_min')::numeric
            THEN 100::numeric ELSE 0::numeric END
        WHEN 'failed_work' THEN GREATEST(0::numeric, 100 - (p.failed_webhooks_7d + p.failed_runs_7d) * 100::numeric /
          NULLIF((d.value ->> 'count_limit')::numeric, 0))
        WHEN 'exceptions' THEN GREATEST(0::numeric, 100 - p.open_exceptions * 100::numeric /
          NULLIF((d.value ->> 'count_limit')::numeric, 0))
      END AS score
    FROM policies p
    CROSS JOIN LATERAL jsonb_each(COALESCE(p.policy -> 'dimensions', '{}'::jsonb)) d
    WHERE d.value->'enabled' = 'true'::jsonb
  ), scored AS (
    SELECT d.id,
      round(sum(d.score * (d.value ->> 'weight')::numeric) /
        NULLIF(sum((d.value ->> 'weight')::numeric), 0))::integer AS score,
      jsonb_agg(jsonb_build_object(
        'key', d.key, 'score', round(d.score)::integer, 'weight', (d.value ->> 'weight')::numeric,
        'reason_code', d.value ->> 'reason_code', 'triggered', d.score < 100
      ) ORDER BY d.key) FILTER (WHERE p_details) AS details,
      jsonb_agg(d.value ->> 'reason_code' ORDER BY d.key) FILTER (WHERE p_details AND d.score < 100) AS reasons
    FROM dimensions d
    GROUP BY d.id
  )
  SELECT p.id, p.shipments_30d, p.shipments_prev_30d, p.last_at, p.failed_webhooks_7d,
    p.failed_runs_7d, p.open_exceptions,
    CASE
      WHEN s.score IS NULL THEN CASE WHEN p.access_open THEN 'attention' ELSE 'blocked' END
      WHEN s.score >= (p.policy #>> '{thresholds,good_min}')::numeric THEN 'good'
      WHEN s.score >= (p.policy #>> '{thresholds,attention_min}')::numeric THEN 'attention'
      ELSE 'blocked'
    END, s.score, COALESCE(s.details, '[]'::jsonb), COALESCE(s.reasons, '[]'::jsonb), p.policy_scope
  FROM policies p LEFT JOIN scored s ON s.id = p.id;
$function$;
REVOKE ALL ON FUNCTION public.platform_tenant_health_v1(uuid[], boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.platform_tenant_health_v1(uuid[], boolean) TO postgres;

CREATE OR REPLACE FUNCTION public.platform_tenant_activity_v1(p_ids uuid[], p_attention_only boolean DEFAULT false)
RETURNS TABLE (id uuid, recent bigint, previous bigint, last_at timestamptz,
  failed_webhooks bigint, failed_runs bigint, health text)
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT h.id, h.recent, h.previous, h.last_at, h.failed_webhooks, h.failed_runs, h.health
  FROM public.platform_tenant_health_v1(p_ids, false) h
  WHERE NOT p_attention_only OR h.health = 'attention';
$function$;
REVOKE ALL ON FUNCTION public.platform_tenant_activity_v1(uuid[], boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.platform_tenant_activity_v1(uuid[], boolean) TO postgres;

-- Legacy list/detail already pass NULL or a singleton array to this same page reader.
CREATE OR REPLACE FUNCTION public.platform_tenant_batch_v1(p_ids uuid[], p_own_organization_id uuid)
RETURNS SETOF jsonb LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp
AS $function$
  WITH people AS (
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
  FROM public.platform_tenant_health_v1(p_ids, true) h
  JOIN public.organizations o ON o.id = h.id
  LEFT JOIN public.organization_lifecycle l ON l.organization_id = o.id
  LEFT JOIN people p ON p.organization_id = o.id
  LEFT JOIN support s ON s.organization_id = o.id
  ORDER BY lower(o.name), o.id;
$function$;
REVOKE ALL ON FUNCTION public.platform_tenant_batch_v1(uuid[], uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.platform_tenant_batch_v1(uuid[], uuid) TO postgres;

COMMIT;
