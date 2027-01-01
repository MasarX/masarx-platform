BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';
CREATE TABLE IF NOT EXISTS public.platform_announcements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID REFERENCES public.organizations(id) ON DELETE CASCADE,
  title_en TEXT NOT NULL,
  title_ar TEXT NOT NULL,
  body_en TEXT NOT NULL,
  body_ar TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  audience JSONB NOT NULL DEFAULT '{}'::jsonb,
  requires_ack BOOLEAN NOT NULL DEFAULT FALSE,
  auto_clear BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at IS NULL OR ends_at > starts_at),
  CHECK (jsonb_typeof(audience) = 'object')
);
CREATE INDEX IF NOT EXISTS idx_platform_announcements_scope_window
  ON public.platform_announcements (organization_id, starts_at, ends_at);

-- The shared severity catalog also includes error. Keep announcement choices
-- stable as the catalog grows and use apply_lookup_column_contracts' trigger name.
INSERT INTO public.lookup_column_contracts (table_schema, table_name, column_name, lookup_category, allowed_values)
VALUES ('public', 'platform_announcements', 'severity', 'severity_level', ARRAY['info', 'warning', 'critical']);
CREATE TRIGGER trg_lookup_contract_f16d58e0e17c
  BEFORE INSERT OR UPDATE OF severity ON public.platform_announcements
  FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();

CREATE TABLE IF NOT EXISTS public.maintenance_windows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID REFERENCES public.organizations(id) ON DELETE CASCADE,
  title_en TEXT NOT NULL,
  title_ar TEXT NOT NULL,
  body_en TEXT NOT NULL,
  body_ar TEXT NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  audience JSONB NOT NULL DEFAULT '{}'::jsonb,
  requires_ack BOOLEAN NOT NULL DEFAULT FALSE,
  auto_clear BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES auth.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CHECK (jsonb_typeof(audience) = 'object')
);
CREATE INDEX IF NOT EXISTS idx_maintenance_windows_scope_window
  ON public.maintenance_windows (organization_id, starts_at, ends_at);
CREATE TABLE IF NOT EXISTS public.platform_announcement_acknowledgements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  announcement_id UUID REFERENCES public.platform_announcements(id) ON DELETE CASCADE,
  maintenance_window_id UUID REFERENCES public.maintenance_windows(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  acknowledged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((announcement_id IS NULL) <> (maintenance_window_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_announcement_ack_user
  ON public.platform_announcement_acknowledgements (announcement_id, user_id)
  WHERE announcement_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_maintenance_window_ack_user
  ON public.platform_announcement_acknowledgements (maintenance_window_id, user_id)
  WHERE maintenance_window_id IS NOT NULL;
ALTER TABLE public.platform_announcements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.maintenance_windows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_announcement_acknowledgements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_announcements, public.maintenance_windows, public.platform_announcement_acknowledgements FROM PUBLIC, anon, authenticated;
CREATE POLICY platform_announcements_service ON public.platform_announcements FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY maintenance_windows_service ON public.maintenance_windows FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY announcement_ack_service ON public.platform_announcement_acknowledgements FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES
  ('public', 'platform_announcements', TRUE, TRUE, TRUE, 'Row-driven global or tenant announcement content with audience selectors.'),
  ('public', 'maintenance_windows', TRUE, TRUE, TRUE, 'Row-driven maintenance windows with UTC instants and IANA display zone.'),
  ('public', 'platform_announcement_acknowledgements', TRUE, FALSE, TRUE, 'Per-user acknowledgement receipt for announcements and maintenance windows.')
ON CONFLICT (table_schema, table_name) DO NOTHING;
SELECT * FROM public.apply_table_contracts('public');
-- Register before reconciliation so only rows actually written by ON CONFLICT
-- are audited, with the final timestamps from the BEFORE UPDATE triggers.
CREATE TRIGGER audit_row_change AFTER INSERT OR UPDATE OR DELETE ON public.platform_announcements
  FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
CREATE TRIGGER audit_row_change AFTER INSERT OR UPDATE OR DELETE ON public.maintenance_windows
  FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
CREATE TRIGGER audit_row_change AFTER INSERT OR UPDATE OR DELETE ON public.platform_announcement_acknowledgements
  FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
SELECT * FROM public.ensure_audit_triggers();

-- Both the read and receipt paths must admit the same active account and audience.
CREATE FUNCTION public.announcement_audience_matches_v1(p_org UUID, p_audience JSONB, p_product TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE SET search_path = public, pg_temp AS $$
  SELECT auth.uid() IS NOT NULL AND public.current_user_org_id() IS NOT NULL
    AND (p_org IS NULL OR p_org = public.current_user_org_id() OR public.is_platform_user())
    AND (NOT p_audience ? 'products' OR p_audience->'products' = '[]' OR p_audience->'products' ? p_product)
    AND (NOT p_audience ? 'user_ids' OR p_audience->'user_ids' = '[]' OR p_audience->'user_ids' ? auth.uid()::text)
    AND (NOT p_audience ? 'roles' OR p_audience->'roles' = '[]' OR EXISTS (
      SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND p_audience->'roles' ? u.user_type
    ));
$$;

CREATE FUNCTION public.assert_announcement_writer_v1(p_org UUID, p_args JSONB)
RETURNS VOID LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
DECLARE
  v_audience JSONB := COALESCE(p_args->'audience', '{}'::jsonb);
BEGIN
  IF public.user_can_write() IS NOT TRUE
    OR (public.is_platform_user() IS NOT TRUE AND (p_org IS NULL OR p_org IS DISTINCT FROM public.current_user_org_id())) THEN
    RAISE EXCEPTION 'announcement:write_forbidden' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(v_audience) <> 'object' OR EXISTS (
    SELECT 1 FROM jsonb_each(v_audience) selector
    WHERE selector.key NOT IN ('products', 'user_ids', 'roles')
      OR jsonb_typeof(selector.value) <> 'array'
      OR jsonb_path_exists(selector.value, '$[*] ? (@.type() != "string")')
  ) THEN
    RAISE EXCEPTION 'announcement:invalid_audience' USING ERRCODE = '22023';
  END IF;
  IF NULLIF(btrim(p_args->>'title_en'), '') IS NULL
    OR NULLIF(btrim(p_args->>'title_ar'), '') IS NULL
    OR NULLIF(btrim(p_args->>'body_en'), '') IS NULL
    OR NULLIF(btrim(p_args->>'body_ar'), '') IS NULL THEN
    RAISE EXCEPTION 'announcement:content_required' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_timezone_names z
     WHERE z.name = COALESCE(NULLIF(p_args->>'timezone', ''), 'UTC')
       AND z.name !~ '^(posix|right)/'
  ) THEN
    RAISE EXCEPTION 'announcement:invalid_timezone' USING ERRCODE = '22023';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.ui_active_announcements_v1(p_product TEXT DEFAULT 'console')
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH rows AS (
    SELECT a.id, 'announcement'::text AS kind, a.organization_id, a.title_en, a.title_ar, a.body_en, a.body_ar,
      a.severity, a.starts_at, a.ends_at, a.timezone, a.audience - 'user_ids' AS audience, a.requires_ack, a.auto_clear,
      (ack.announcement_id IS NOT NULL) AS acknowledged
    FROM public.platform_announcements a
    LEFT JOIN public.platform_announcement_acknowledgements ack ON ack.announcement_id = a.id AND ack.user_id = auth.uid()
    WHERE a.starts_at <= now() AND (a.ends_at IS NULL OR a.ends_at > now() OR NOT a.auto_clear)
      AND public.announcement_audience_matches_v1(a.organization_id, a.audience, p_product)
      AND (NOT a.requires_ack OR ack.announcement_id IS NULL)
    UNION ALL
    SELECT m.id, 'maintenance'::text, m.organization_id, m.title_en, m.title_ar, m.body_en, m.body_ar,
      'warning'::text, m.starts_at, m.ends_at, m.timezone, m.audience - 'user_ids', m.requires_ack, m.auto_clear,
      (ack.maintenance_window_id IS NOT NULL)
    FROM public.maintenance_windows m
    LEFT JOIN public.platform_announcement_acknowledgements ack ON ack.maintenance_window_id = m.id AND ack.user_id = auth.uid()
    WHERE m.starts_at <= now() AND (m.ends_at > now() OR NOT m.auto_clear)
      AND public.announcement_audience_matches_v1(m.organization_id, m.audience, p_product)
      AND (NOT m.requires_ack OR ack.maintenance_window_id IS NULL)
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(rows) ORDER BY starts_at DESC), '[]'::jsonb) FROM rows;
$$;
CREATE OR REPLACE FUNCTION public.ui_announcement_acknowledge_v1(p_id UUID, p_kind TEXT DEFAULT 'announcement')
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'announcement:unauthenticated' USING ERRCODE = '42501'; END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('maintenance', 'announcement') THEN
    RAISE EXCEPTION 'announcement:invalid_kind' USING ERRCODE = '22023';
  END IF;
  -- Receipts are per account across products. Product selection only filters the banner list.
  IF p_kind = 'maintenance' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.maintenance_windows m
       WHERE m.id = p_id AND m.starts_at <= now()
         AND (m.ends_at IS NULL OR m.ends_at > now() OR NOT m.auto_clear)
         AND public.announcement_audience_matches_v1(m.organization_id, m.audience - 'products', NULL)
    ) THEN
      RAISE EXCEPTION 'announcement:not_found' USING ERRCODE = 'P0002';
    END IF;
    INSERT INTO public.platform_announcement_acknowledgements (maintenance_window_id, user_id)
    VALUES (p_id, auth.uid()) ON CONFLICT DO NOTHING;
  ELSE
    IF NOT EXISTS (
      SELECT 1 FROM public.platform_announcements a
       WHERE a.id = p_id AND a.starts_at <= now()
         AND (a.ends_at IS NULL OR a.ends_at > now() OR NOT a.auto_clear)
         AND public.announcement_audience_matches_v1(a.organization_id, a.audience - 'products', NULL)
    ) THEN
      RAISE EXCEPTION 'announcement:not_found' USING ERRCODE = 'P0002';
    END IF;
    INSERT INTO public.platform_announcement_acknowledgements (announcement_id, user_id)
    VALUES (p_id, auth.uid()) ON CONFLICT DO NOTHING;
  END IF;
  RETURN jsonb_build_object('ok', TRUE, 'id', p_id, 'kind', p_kind);
END;
$$;
CREATE OR REPLACE FUNCTION public.ui_platform_announcement_upsert_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id UUID := NULLIF(p_args->>'id', '')::UUID;
  v_org UUID := NULLIF(p_args->>'organization_id', '')::UUID;
  v_existing_org UUID;
  v_row public.platform_announcements;
BEGIN
  PERFORM public.assert_announcement_writer_v1(v_org, p_args);

  IF v_id IS NOT NULL THEN
    SELECT a.organization_id
      INTO v_existing_org
      FROM public.platform_announcements a
     WHERE a.id = v_id
     FOR UPDATE;

    IF FOUND AND NOT public.is_platform_user()
      AND (v_existing_org IS NULL OR v_existing_org IS DISTINCT FROM public.current_user_org_id()) THEN
      RAISE EXCEPTION 'announcement:write_forbidden' USING ERRCODE = '42501';
    END IF;
  END IF;

  INSERT INTO public.platform_announcements (
    id, organization_id, title_en, title_ar, body_en, body_ar, severity,
    starts_at, ends_at, timezone, audience, requires_ack, auto_clear, created_by
  )
  VALUES (
    COALESCE(v_id, gen_random_uuid()), v_org, btrim(p_args->>'title_en'),
    btrim(p_args->>'title_ar'), btrim(p_args->>'body_en'), btrim(p_args->>'body_ar'),
    COALESCE(NULLIF(p_args->>'severity', ''), 'info'), (p_args->>'starts_at')::timestamptz,
    NULLIF(p_args->>'ends_at', '')::timestamptz, COALESCE(NULLIF(p_args->>'timezone', ''), 'UTC'),
    COALESCE(p_args->'audience', '{}'::jsonb), COALESCE((p_args->>'requires_ack')::boolean, FALSE),
    COALESCE((p_args->>'auto_clear')::boolean, TRUE), auth.uid()
  )
  ON CONFLICT (id) DO UPDATE SET
    organization_id = EXCLUDED.organization_id,
    title_en = EXCLUDED.title_en,
    title_ar = EXCLUDED.title_ar,
    body_en = EXCLUDED.body_en,
    body_ar = EXCLUDED.body_ar,
    severity = EXCLUDED.severity,
    starts_at = EXCLUDED.starts_at,
    ends_at = EXCLUDED.ends_at,
    timezone = EXCLUDED.timezone,
    audience = EXCLUDED.audience,
    requires_ack = EXCLUDED.requires_ack,
    auto_clear = EXCLUDED.auto_clear
  WHERE public.is_platform_user()
    OR (
      platform_announcements.organization_id IS NOT NULL
      AND platform_announcements.organization_id = public.current_user_org_id()
      AND EXCLUDED.organization_id = public.current_user_org_id()
    )
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'announcement:write_forbidden' USING ERRCODE = '42501';
  END IF;

  RETURN to_jsonb(v_row);
END;
$$;

CREATE OR REPLACE FUNCTION public.ui_maintenance_window_upsert_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_id UUID := NULLIF(p_args->>'id', '')::UUID;
  v_org UUID := NULLIF(p_args->>'organization_id', '')::UUID;
  v_existing_org UUID;
  v_row public.maintenance_windows;
BEGIN
  PERFORM public.assert_announcement_writer_v1(v_org, p_args);

  IF v_id IS NOT NULL THEN
    SELECT m.organization_id
      INTO v_existing_org
      FROM public.maintenance_windows m
     WHERE m.id = v_id
     FOR UPDATE;

    IF FOUND AND NOT public.is_platform_user()
      AND (v_existing_org IS NULL OR v_existing_org IS DISTINCT FROM public.current_user_org_id()) THEN
      RAISE EXCEPTION 'announcement:write_forbidden' USING ERRCODE = '42501';
    END IF;
  END IF;

  INSERT INTO public.maintenance_windows (
    id, organization_id, title_en, title_ar, body_en, body_ar, starts_at,
    ends_at, timezone, audience, requires_ack, auto_clear, created_by
  )
  VALUES (
    COALESCE(v_id, gen_random_uuid()), v_org, btrim(p_args->>'title_en'),
    btrim(p_args->>'title_ar'), btrim(p_args->>'body_en'), btrim(p_args->>'body_ar'),
    (p_args->>'starts_at')::timestamptz, (p_args->>'ends_at')::timestamptz,
    COALESCE(NULLIF(p_args->>'timezone', ''), 'UTC'), COALESCE(p_args->'audience', '{}'::jsonb),
    COALESCE((p_args->>'requires_ack')::boolean, FALSE), COALESCE((p_args->>'auto_clear')::boolean, TRUE),
    auth.uid()
  )
  ON CONFLICT (id) DO UPDATE SET
    organization_id = EXCLUDED.organization_id,
    title_en = EXCLUDED.title_en,
    title_ar = EXCLUDED.title_ar,
    body_en = EXCLUDED.body_en,
    body_ar = EXCLUDED.body_ar,
    starts_at = EXCLUDED.starts_at,
    ends_at = EXCLUDED.ends_at,
    timezone = EXCLUDED.timezone,
    audience = EXCLUDED.audience,
    requires_ack = EXCLUDED.requires_ack,
    auto_clear = EXCLUDED.auto_clear
  WHERE public.is_platform_user()
    OR (
      maintenance_windows.organization_id IS NOT NULL
      AND maintenance_windows.organization_id = public.current_user_org_id()
      AND EXCLUDED.organization_id = public.current_user_org_id()
    )
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'announcement:write_forbidden' USING ERRCODE = '42501';
  END IF;

  RETURN to_jsonb(v_row);
END;
$$;

REVOKE ALL ON FUNCTION public.announcement_audience_matches_v1(UUID, JSONB, TEXT), public.assert_announcement_writer_v1(UUID, JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.ui_active_announcements_v1(TEXT), public.ui_announcement_acknowledge_v1(UUID, TEXT), public.ui_platform_announcement_upsert_v1(JSONB), public.ui_maintenance_window_upsert_v1(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ui_active_announcements_v1(TEXT), public.ui_announcement_acknowledge_v1(UUID, TEXT), public.ui_platform_announcement_upsert_v1(JSONB), public.ui_maintenance_window_upsert_v1(JSONB) TO authenticated, service_role;
COMMIT;
