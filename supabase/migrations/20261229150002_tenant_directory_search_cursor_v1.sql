-- Track 2 / SYS-09 / UI-13. Keep the legacy no-argument tenant read intact and
-- add a bounded directory contract for search, filters, and keyset pagination.
BEGIN;

CREATE INDEX IF NOT EXISTS organizations_tenant_directory_name_idx
  ON public.organizations (lower(name), id)
  WHERE id <> '00000000-0000-0000-0000-000000000000';
CREATE INDEX IF NOT EXISTS organizations_tenant_directory_search_idx
  ON public.organizations USING gin (lower(name) gin_trgm_ops, lower(COALESCE(slug, '')) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS organization_lifecycle_tenant_directory_status_idx
  ON public.organization_lifecycle (status, organization_id);

CREATE FUNCTION public.ui_platform_tenants_v1(
  p_search text,
  p_status text DEFAULT NULL,
  p_billing_status text DEFAULT NULL,
  p_cursor jsonb DEFAULT NULL,
  p_limit integer DEFAULT 50
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
  v_search text := NULLIF(btrim(p_search), '');
  v_cursor_name text;
  v_cursor_id uuid;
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

  WITH candidates AS MATERIALIZED (
    SELECT o.id, lower(o.name) AS sort_name
    FROM public.organizations o
    LEFT JOIN public.organization_lifecycle l ON l.organization_id = o.id
    WHERE o.id <> '00000000-0000-0000-0000-000000000000'
      AND (p_status IS NULL OR COALESCE(l.status, 'active') = p_status)
      AND (p_billing_status IS NULL OR o.billing_status = p_billing_status)
      AND (v_search IS NULL OR lower(o.name) LIKE '%' || lower(v_search) || '%'
        OR lower(COALESCE(o.slug, '')) LIKE '%' || lower(v_search) || '%'
        OR o.id::text = lower(v_search))
      AND (v_cursor_id IS NULL OR (lower(o.name), o.id) > (v_cursor_name, v_cursor_id))
    ORDER BY lower(o.name), o.id
    LIMIT v_limit + 1
  ), selected AS (
    SELECT t, c.sort_name, c.id
    FROM candidates c
    JOIN public.platform_tenant_rows_v1(NULL, public.current_user_org_id()) t
      ON (t->>'id')::uuid = c.id
    ORDER BY c.sort_name, c.id
    LIMIT v_limit
  )
  SELECT COALESCE(jsonb_agg(s.t ORDER BY s.sort_name, s.id), '[]'::jsonb),
    (SELECT count(*) > v_limit FROM candidates)
    INTO v_items, v_has_more
  FROM selected s;

  IF v_has_more THEN
    v_next_cursor := jsonb_build_object(
      'sort_key', 'name', 'sort_direction', 'asc',
      'sort_value', v_items -> (jsonb_array_length(v_items) - 1) ->> 'name',
      'id', v_items -> (jsonb_array_length(v_items) - 1) ->> 'id');
  END IF;

  RETURN jsonb_build_object(
    'generated_at', statement_timestamp(),
    'tenants', v_items,
    'has_more', v_has_more,
    'next_cursor', v_next_cursor
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.ui_platform_tenants_v1(text, text, text, jsonb, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_platform_tenants_v1(text, text, text, jsonb, integer) TO authenticated;

CREATE FUNCTION api.ui_platform_tenants_v1(
  p_search text,
  p_status text DEFAULT NULL,
  p_billing_status text DEFAULT NULL,
  p_cursor jsonb DEFAULT NULL,
  p_limit integer DEFAULT 50
) RETURNS jsonb LANGUAGE sql STABLE SET search_path TO public, pg_temp
AS $$ SELECT public.ui_platform_tenants_v1(p_search, p_status, p_billing_status, p_cursor, p_limit); $$;

REVOKE ALL ON FUNCTION api.ui_platform_tenants_v1(text, text, text, jsonb, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_platform_tenants_v1(text, text, text, jsonb, integer) TO authenticated;

COMMIT;
