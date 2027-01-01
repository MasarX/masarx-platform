-- Track 2 PR 2B / SYS-10: calculate platform tenant health from policy rows.
BEGIN;
SET search_path TO public, extensions, pg_temp;

CREATE OR REPLACE FUNCTION public.platform_tenant_rows_v1(p_organization_id uuid, p_own_organization_id uuid)
RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, public, extensions, pg_temp
AS $function$
  WITH people AS (
    SELECT u.organization_id, count(*) FILTER (WHERE lower(u.status) = 'active') AS active_users,
      max(u.last_login_at) AS last_login_at
    FROM public.users u
    WHERE p_organization_id IS NULL OR u.organization_id = p_organization_id
    GROUP BY 1
  ), volume AS (
    SELECT s.organization_id, count(*) FILTER (WHERE s.created_at > now() - interval '30 days') AS recent,
      count(*) FILTER (WHERE s.created_at <= now() - interval '30 days') AS previous, max(s.created_at) AS last_at
    FROM public.shipments s
    WHERE s.created_at > now() - interval '60 days'
      AND (p_organization_id IS NULL OR s.organization_id = p_organization_id)
    GROUP BY 1
  ), exceptions AS (
    SELECT t.organization_id, count(*) AS open
    FROM public.manual_review_tasks t
    WHERE t.resolved_at IS NULL AND (p_organization_id IS NULL OR t.organization_id = p_organization_id)
    GROUP BY 1
  ), webhooks AS (
    SELECT w.organization_id, count(*) AS failed
    FROM public.webhook_inbox w
    WHERE w.created_at > now() - interval '7 days' AND w.processing_status = 'failed'
      AND (p_organization_id IS NULL OR w.organization_id = p_organization_id)
    GROUP BY 1
  ), runs AS (
    SELECT lower(COALESCE(r.context ->> 'organization_id', r.context #>> '{payload,organization_id}')) AS organization_id,
      count(*) AS failed
    FROM public.workflow_runs r
    WHERE r.created_at > now() - interval '7 days' AND r.workflow_status = 'failed'
    GROUP BY 1
  ), base AS (
    SELECT o.*, COALESCE(l.status, 'active') AS lifecycle_status, l.reason AS lifecycle_reason,
      l.changed_at AS lifecycle_changed_at, l.closure_scheduled_for,
      COALESCE(p.active_users, 0)::numeric AS active_users, p.last_login_at,
      COALESCE(v.recent, 0)::numeric AS shipments_30d, COALESCE(v.previous, 0)::numeric AS shipments_prev_30d,
      v.last_at, COALESCE(e.open, 0)::numeric AS open_exceptions,
      COALESCE(w.failed, 0)::numeric AS failed_webhooks_7d, COALESCE(r.failed, 0)::numeric AS failed_runs_7d
    FROM public.organizations o
    LEFT JOIN public.organization_lifecycle l ON l.organization_id = o.id
    LEFT JOIN people p ON p.organization_id = o.id
    LEFT JOIN volume v ON v.organization_id = o.id
    LEFT JOIN exceptions e ON e.organization_id = o.id
    LEFT JOIN webhooks w ON w.organization_id = o.id
    LEFT JOIN runs r ON r.organization_id = o.id::text
    WHERE o.id <> '00000000-0000-0000-0000-000000000000' AND (p_organization_id IS NULL OR o.id = p_organization_id)
  ), policies AS (
    -- This category allows exactly two levels. Read both in bulk and use
    -- the same merge function as the settings resolver and write guard.
    SELECT b.*, CASE WHEN t.id IS NULL THEN g.cached_value
      ELSE public.deep_merge_jsonb(g.cached_value, t.cached_value) END AS policy,
      CASE WHEN t.id IS NULL THEN 'global' ELSE 'tenant' END AS policy_scope
    FROM base b
    LEFT JOIN public.settings g ON g.category = 'tenant_health_score_policy'
      AND g.scope_type = 'global' AND g.scope_id IS NULL
    LEFT JOIN public.settings t ON t.category = 'tenant_health_score_policy'
      AND t.scope_type = 'tenant' AND t.scope_hash = b.id
  ), dimensions AS (
    SELECT p.id,
      d.key,
      d.value,
      CASE d.key
        WHEN 'access' THEN CASE WHEN public.organization_access_open_v1(p.id) THEN 100::numeric ELSE 0::numeric END
        WHEN 'volume' THEN CASE
          WHEN p.shipments_prev_30d = 0 OR p.shipments_30d >= p.shipments_prev_30d * (d.value ->> 'ratio_min')::numeric
            THEN 100::numeric ELSE 0::numeric END
        WHEN 'failed_work' THEN GREATEST(0::numeric, 100 - (p.failed_webhooks_7d + p.failed_runs_7d) * 100 /
          NULLIF((d.value ->> 'count_limit')::numeric, 0))
        WHEN 'exceptions' THEN GREATEST(0::numeric, 100 - p.open_exceptions * 100 /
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
      ) ORDER BY d.key) AS details,
      array_remove(array_agg(CASE WHEN d.score < 100 THEN d.value ->> 'reason_code' END ORDER BY d.key), NULL) AS reasons
    FROM dimensions d
    GROUP BY d.id
  )
  SELECT jsonb_build_object(
    'id', p.id, 'name', p.name, 'slug', p.slug,
    'lifecycle_status', p.lifecycle_status, 'lifecycle_reason', p.lifecycle_reason,
    'lifecycle_changed_at', p.lifecycle_changed_at, 'closure_scheduled_for', p.closure_scheduled_for,
    'billing_status', p.billing_status, 'created_at', p.created_at,
    'is_own_organization', p.id = p_own_organization_id,
    'active_users', p.active_users, 'last_activity_at', GREATEST(p.last_login_at, p.last_at),
    'shipments_30d', p.shipments_30d, 'shipments_prev_30d', p.shipments_prev_30d,
    'open_exceptions', p.open_exceptions, 'failed_webhooks_7d', p.failed_webhooks_7d,
    'failed_runs_7d', p.failed_runs_7d,
    'health_score', s.score,
    'health', CASE
      WHEN s.score IS NULL THEN CASE WHEN public.organization_access_open_v1(p.id) THEN 'attention' ELSE 'blocked' END
      WHEN s.score >= (p.policy #>> '{thresholds,good_min}')::numeric THEN 'good'
      WHEN s.score >= (p.policy #>> '{thresholds,attention_min}')::numeric THEN 'attention'
      ELSE 'blocked'
    END,
    'health_reason_codes', COALESCE(to_jsonb(s.reasons), '[]'::jsonb),
    'health_dimensions', COALESCE(s.details, '[]'::jsonb),
    'health_policy_scope', p.policy_scope,
    'support_session_active', EXISTS (
      SELECT 1 FROM public.tenant_support_sessions ts
      WHERE ts.organization_id = p.id AND ts.ended_at IS NULL AND ts.expires_at > statement_timestamp()))
  FROM policies p LEFT JOIN scored s ON s.id = p.id
  ORDER BY lower(p.name), p.id;
$function$;

REVOKE ALL ON FUNCTION public.platform_tenant_rows_v1(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.platform_tenant_rows_v1(uuid, uuid) TO postgres;

COMMIT;
