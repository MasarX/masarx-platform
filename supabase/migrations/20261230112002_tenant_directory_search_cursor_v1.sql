-- Track 2 / SYS-09 / UI-13. Keep the legacy no-argument tenant read intact and
-- add a bounded directory contract for search, filters, and keyset pagination.
BEGIN;

CREATE INDEX IF NOT EXISTS organizations_tenant_directory_name_idx
  ON public.organizations (lower(name), id)
  WHERE id <> '00000000-0000-0000-0000-000000000000';
CREATE INDEX IF NOT EXISTS organizations_tenant_directory_search_idx
  ON public.organizations USING gin (lower(name) gin_trgm_ops, lower(COALESCE(slug, '')) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS organizations_tenant_directory_id_search_idx
  ON public.organizations USING gin ((id::text) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS organization_lifecycle_tenant_directory_status_idx
  ON public.organization_lifecycle (status, organization_id);

-- Share the original health policy between directory counts, pages and legacy detail reads.
-- Count only the three signals needed for attention, never users, tasks or support sessions.
CREATE FUNCTION public.platform_tenant_activity_v1(p_ids uuid[], p_attention_only boolean DEFAULT false)
RETURNS TABLE (id uuid, recent bigint, previous bigint, last_at timestamptz,
  failed_webhooks bigint, failed_runs bigint, health text)
LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp
AS $function$
  WITH volume AS (
    SELECT s.organization_id, count(*) FILTER (WHERE s.created_at > now() - interval '30 days') AS recent,
      count(*) FILTER (WHERE s.created_at <= now() - interval '30 days') AS previous, max(s.created_at) AS last_at
    FROM public.shipments s
    WHERE s.created_at > now() - interval '60 days'
      AND (p_ids IS NULL OR s.organization_id = ANY(p_ids))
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
  ), signals AS (
    SELECT o.id, COALESCE(v.recent, 0) AS recent, COALESCE(v.previous, 0) AS previous, v.last_at,
      COALESCE(w.failed, 0) AS failed_webhooks, COALESCE(r.failed, 0) AS failed_runs,
      COALESCE(w.failed, 0) + COALESCE(r.failed, 0) >=
        (SELECT public.tenant_lifecycle_policy_v1('attention_failed_work_7d'))
        OR (COALESCE(v.previous, 0) > 0 AND COALESCE(v.recent, 0) = 0) AS needs_attention
    FROM public.organizations o
    LEFT JOIN volume v ON v.organization_id = o.id
    LEFT JOIN webhooks w ON w.organization_id = o.id
    LEFT JOIN runs r ON r.organization_id = o.id::text
    WHERE p_ids IS NULL OR o.id = ANY(p_ids)
  )
  SELECT s.id, s.recent, s.previous, s.last_at, s.failed_webhooks, s.failed_runs,
    CASE WHEN NOT public.organization_access_open_v1(s.id) THEN 'blocked'
      WHEN s.needs_attention THEN 'attention' ELSE 'good' END
  FROM signals s WHERE NOT p_attention_only OR s.needs_attention;
$function$;
REVOKE ALL ON FUNCTION public.platform_tenant_activity_v1(uuid[], boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.platform_tenant_activity_v1(uuid[], boolean) TO postgres;

CREATE FUNCTION public.platform_tenant_batch_v1(p_ids uuid[], p_own_organization_id uuid)
RETURNS SETOF jsonb LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp
AS $function$
  WITH people AS (
    SELECT u.organization_id, count(*) FILTER (WHERE lower(u.status) = 'active') AS active_users,
      max(u.last_login_at) AS last_login_at
    FROM public.users u
    WHERE p_ids IS NULL OR u.organization_id = ANY(p_ids)
    GROUP BY 1
  ), exceptions AS (
    SELECT t.organization_id, count(*) AS open
    FROM public.manual_review_tasks t
    WHERE t.resolved_at IS NULL AND (p_ids IS NULL OR t.organization_id = ANY(p_ids))
    GROUP BY 1
  )
  SELECT jsonb_build_object(
    'id', o.id, 'name', o.name, 'slug', o.slug,
    'lifecycle_status', COALESCE(l.status, 'active'),
    'lifecycle_reason', l.reason,
    'lifecycle_changed_at', l.changed_at,
    'closure_scheduled_for', l.closure_scheduled_for,
    'billing_status', o.billing_status,
    'created_at', o.created_at,
    'is_own_organization', o.id = p_own_organization_id,
    'active_users', COALESCE(p.active_users, 0),
    'last_activity_at', GREATEST(p.last_login_at, v.last_at),
    'shipments_30d', v.recent,
    'shipments_prev_30d', v.previous,
    'open_exceptions', COALESCE(e.open, 0),
    'failed_webhooks_7d', v.failed_webhooks,
    'failed_runs_7d', v.failed_runs,
    'health', v.health,
    'support_session_active', EXISTS (
      SELECT 1 FROM public.tenant_support_sessions s
      WHERE s.organization_id = o.id AND s.ended_at IS NULL AND s.expires_at > statement_timestamp()))
  FROM public.organizations o
  LEFT JOIN public.organization_lifecycle l ON l.organization_id = o.id
  LEFT JOIN people p ON p.organization_id = o.id
  JOIN public.platform_tenant_activity_v1(p_ids) v ON v.id = o.id
  LEFT JOIN exceptions e ON e.organization_id = o.id
  -- The all-zero organization owns shared records. It is not a tenant.
  WHERE o.id <> '00000000-0000-0000-0000-000000000000' AND (p_ids IS NULL OR o.id = ANY(p_ids))
  ORDER BY lower(o.name), o.id;
$function$;
REVOKE ALL ON FUNCTION public.platform_tenant_batch_v1(uuid[], uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.platform_tenant_batch_v1(uuid[], uuid) TO postgres;

CREATE OR REPLACE FUNCTION public.platform_tenant_rows_v1(p_organization_id uuid, p_own_organization_id uuid)
RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT * FROM public.platform_tenant_batch_v1(
    CASE WHEN p_organization_id IS NOT NULL THEN ARRAY[p_organization_id] END, p_own_organization_id);
$function$;
REVOKE ALL ON FUNCTION public.platform_tenant_rows_v1(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.platform_tenant_rows_v1(uuid, uuid) TO postgres;

CREATE FUNCTION public.ui_platform_tenants_v1(
  p_search text,
  p_status text DEFAULT NULL,
  p_billing_status text DEFAULT NULL,
  p_cursor jsonb DEFAULT NULL,
  p_limit integer DEFAULT 50,
  p_group text DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
  v_search text := NULLIF(btrim(p_search), '');
  v_cursor_name text;
  v_cursor_id uuid;
  v_counts jsonb;
  v_items jsonb := '[]'::jsonb;
  v_has_more boolean := false;
  v_next_cursor jsonb := NULL;
BEGIN
  PERFORM public.assert_platform_staff_v1('organizations.read');
  IF p_search IS NOT NULL AND length(p_search) > 200 THEN
    RAISE EXCEPTION 'ui_platform_tenants_v1 search is too long';
  END IF;
  IF p_status IS NOT NULL AND p_status NOT IN ('active', 'suspended', 'closing', 'closed', 'erased') THEN
    RAISE EXCEPTION 'ui_platform_tenants_v1 status is invalid';
  END IF;
  IF p_group IS NOT NULL AND p_group NOT IN ('total', 'active', 'attention', 'stopped') THEN
    RAISE EXCEPTION 'ui_platform_tenants_v1 group is invalid';
  END IF;
  IF p_cursor IS NOT NULL THEN
    IF jsonb_typeof(p_cursor) <> 'object'
       OR NULLIF(btrim(p_cursor->>'sort_value'), '') IS NULL
       OR NULLIF(btrim(p_cursor->>'id'), '') IS NULL THEN
      RAISE EXCEPTION 'ui_platform_tenants_v1 cursor must contain sort_value and id';
    END IF;
    IF COALESCE(p_cursor->>'sort_key', 'name') <> 'name'
       OR COALESCE(p_cursor->>'sort_direction', 'asc') <> 'asc' THEN
      RAISE EXCEPTION 'ui_platform_tenants_v1 cursor sort is invalid';
    END IF;
    v_cursor_name := lower(p_cursor->>'sort_value');
    BEGIN
      v_cursor_id := (p_cursor->>'id')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'ui_platform_tenants_v1 cursor id is invalid';
    END;
  END IF;

  v_search := replace(replace(replace(lower(v_search), '!', '!!'), '%', '!%'), '_', '!_');
  -- The picker omits p_group. Management requests counts on its first page only.
  WITH matches AS NOT MATERIALIZED (
    SELECT o.id, lower(o.name) AS sort_name, COALESCE(l.status, 'active') AS status
    FROM public.organizations o
    LEFT JOIN public.organization_lifecycle l ON l.organization_id = o.id
    WHERE o.id <> '00000000-0000-0000-0000-000000000000'
      AND (p_status IS NULL OR COALESCE(l.status, 'active') = p_status)
      AND (p_billing_status IS NULL OR o.billing_status = p_billing_status)
      AND (v_search IS NULL OR lower(o.name) LIKE '%' || v_search || '%' ESCAPE '!'
        OR lower(COALESCE(o.slug, '')) LIKE '%' || v_search || '%' ESCAPE '!'
        OR o.id::text LIKE '%' || v_search || '%' ESCAPE '!')
  ), attention AS MATERIALIZED (
    SELECT a.id FROM public.platform_tenant_activity_v1(
      CASE WHEN v_search IS NOT NULL OR p_status IS NOT NULL OR p_billing_status IS NOT NULL
        THEN ARRAY(SELECT id FROM matches) END, true) a
    WHERE a.health = 'attention' AND a.id <> '00000000-0000-0000-0000-000000000000'
      AND (p_group = 'attention' OR (p_group IS NOT NULL AND p_cursor IS NULL))
  ), candidates AS MATERIALIZED (
    SELECT m.id, m.sort_name FROM matches m
    WHERE (v_cursor_id IS NULL OR (m.sort_name, m.id) > (v_cursor_name, v_cursor_id))
      AND CASE p_group
        WHEN 'active' THEN m.status = 'active'
        WHEN 'stopped' THEN m.status IN ('suspended', 'closing')
        WHEN 'attention' THEN m.id IN (SELECT id FROM attention)
        ELSE true END
    ORDER BY m.sort_name, m.id
    LIMIT v_limit + 1
  ), page AS (
    SELECT id FROM candidates ORDER BY sort_name, id LIMIT v_limit
  )
  SELECT COALESCE(jsonb_agg(t ORDER BY lower(t->>'name'), (t->>'id')::uuid), '[]'::jsonb),
    (SELECT count(*) > v_limit FROM candidates),
    CASE WHEN p_group IS NOT NULL AND p_cursor IS NULL THEN (
      SELECT jsonb_build_object(
        'total', count(*), 'active', count(*) FILTER (WHERE status = 'active'),
        'stopped', count(*) FILTER (WHERE status IN ('suspended', 'closing')),
        'attention', (SELECT count(*) FROM attention))
      FROM matches
    ) END
    INTO v_items, v_has_more, v_counts
  FROM public.platform_tenant_batch_v1(ARRAY(SELECT id FROM page), public.current_user_org_id()) t;

  IF v_has_more THEN
    v_next_cursor := jsonb_build_object(
      'sort_key', 'name', 'sort_direction', 'asc',
      'sort_value', v_items -> (jsonb_array_length(v_items) - 1) ->> 'name',
      'id', v_items -> (jsonb_array_length(v_items) - 1) ->> 'id');
  END IF;

  RETURN jsonb_build_object(
    'generated_at', statement_timestamp(),
    'tenants', v_items,
    'counts', v_counts,
    'has_more', v_has_more,
    'next_cursor', v_next_cursor
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.ui_platform_tenants_v1(text, text, text, jsonb, integer, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_platform_tenants_v1(text, text, text, jsonb, integer, text) TO authenticated;

CREATE FUNCTION api.ui_platform_tenants_v1(
  p_search text,
  p_status text DEFAULT NULL,
  p_billing_status text DEFAULT NULL,
  p_cursor jsonb DEFAULT NULL,
  p_limit integer DEFAULT 50,
  p_group text DEFAULT NULL
) RETURNS jsonb LANGUAGE sql STABLE SET search_path TO public, pg_temp
AS $$ SELECT public.ui_platform_tenants_v1(p_search, p_status, p_billing_status, p_cursor, p_limit, p_group); $$;

REVOKE ALL ON FUNCTION api.ui_platform_tenants_v1(text, text, text, jsonb, integer, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_platform_tenants_v1(text, text, text, jsonb, integer, text) TO authenticated;

COMMIT;
