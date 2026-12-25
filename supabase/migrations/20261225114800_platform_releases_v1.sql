-- Releases: what changed in each version, written by platform staff and read by every organization.
--
-- One row is one version. Each change can name a feature flag; an organization sees that change only once the flag is
-- on for it, so release notes never announce something a tenant does not have. Clients and senders see only the
-- areas they use (release_area lookup metadata.customer_visible).
--
-- Publishing needs English and Arabic. Who may write: the feature flag gate (platform staff with
-- feature_flags.write), because the same people control rollout.
--
-- Effective grants:
--   api.list_releases_v1(jsonb), api.save_release_v1(jsonb), api.set_release_status_v1(jsonb),
--   api.mark_releases_seen_v1()                 authenticated
--   public.release_changes_v1(jsonb, boolean)   owner only
--   platform_releases, platform_release_views   service_role
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

INSERT INTO public.lookup_definitions (category, description, owner_role, approval_policy, is_mutable)
VALUES
  ('release_status', 'Release notes lifecycle.', 'engineering', 'tier_1', FALSE),
  ('release_change_kind', 'What kind of change a release note describes.', 'engineering', 'tier_1', FALSE),
  ('release_area', 'Which app a release note is about. metadata.customer_visible shows it to clients and senders.', 'engineering', 'tier_1', FALSE)
ON CONFLICT (category) DO NOTHING;

INSERT INTO public.lookup_values (lookup_definition_id, value, label, status, sort_order, metadata)
SELECT ld.id, v.value, v.label, 'active', v.sort_order, v.metadata::jsonb
FROM public.lookup_definitions ld
JOIN (VALUES
  ('release_status', 'draft', 'Draft', 10, '{"label_ar":"مسودة","tone":"warn"}'),
  ('release_status', 'published', 'Published', 20, '{"label_ar":"منشور","tone":"good"}'),
  ('release_status', 'archived', 'Archived', 30, '{"label_ar":"مؤرشف","tone":"neutral"}'),
  ('release_change_kind', 'new', 'New', 10, '{"label_ar":"جديد","tone":"good"}'),
  ('release_change_kind', 'improved', 'Improved', 20, '{"label_ar":"تحسين","tone":"info"}'),
  ('release_change_kind', 'fixed', 'Fixed', 30, '{"label_ar":"إصلاح","tone":"neutral"}'),
  ('release_change_kind', 'security', 'Security', 40, '{"label_ar":"أمان","tone":"warn"}'),
  ('release_change_kind', 'action', 'Action needed', 50, '{"label_ar":"يتطلب إجراء","tone":"danger"}'),
  ('release_area', 'console', 'Console', 10, '{"label_ar":"لوحة التحكم","customer_visible":false}'),
  ('release_area', 'portal', 'Portal', 20, '{"label_ar":"البوابة","customer_visible":true}'),
  ('release_area', 'driver_app', 'Driver app', 30, '{"label_ar":"تطبيق السائق","customer_visible":false}'),
  ('release_area', 'tracking', 'Tracking page', 40, '{"label_ar":"صفحة التتبع","customer_visible":true}'),
  ('release_area', 'api', 'API and integrations', 50, '{"label_ar":"الواجهة البرمجية والتكاملات","customer_visible":true}')
) AS v(category, value, label, sort_order, metadata) ON v.category = ld.category
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

CREATE TABLE public.platform_releases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version text NOT NULL,
  title text NOT NULL DEFAULT '',
  title_ar text NOT NULL DEFAULT '',
  summary text NOT NULL DEFAULT '',
  summary_ar text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'draft',
  changes jsonb NOT NULL DEFAULT '[]'::jsonb,
  published_at timestamptz,
  published_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  updated_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT platform_releases_changes_array CHECK (jsonb_typeof(changes) = 'array')
);
COMMENT ON TABLE public.platform_releases IS
  'Product versions and their release notes. Reached only through the api release functions.';
COMMENT ON COLUMN public.platform_releases.changes IS
  'Ordered notes: [{kind, area, title, title_ar, body, body_ar, flag_key}]. kind and area are lookup values.';

CREATE UNIQUE INDEX platform_releases_version_unique ON public.platform_releases (lower(version));
CREATE INDEX idx_platform_releases_published ON public.platform_releases (published_at DESC) WHERE status = 'published';
CREATE INDEX idx_platform_releases__published_by__fk ON public.platform_releases (published_by);
CREATE INDEX idx_platform_releases__created_by__fk ON public.platform_releases (created_by);
CREATE INDEX idx_platform_releases__updated_by__fk ON public.platform_releases (updated_by);

CREATE TABLE public.platform_release_views (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  seen_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.platform_release_views IS
  'When each user last opened the releases page. Newer releases are marked as new for them.';

ALTER TABLE public.platform_releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_release_views ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_releases, public.platform_release_views FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.platform_releases, public.platform_release_views TO service_role;
CREATE POLICY platform_releases_service_policy ON public.platform_releases
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY platform_release_views_service_policy ON public.platform_release_views
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);

INSERT INTO public.lookup_column_contracts (table_schema, table_name, column_name, lookup_category)
VALUES ('public', 'platform_releases', 'status', 'release_status')
ON CONFLICT ON CONSTRAINT lookup_column_contracts_unique DO NOTHING;

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES
  ('public', 'platform_releases', TRUE, TRUE, TRUE, 'Product versions and release notes; platform staff only.'),
  ('public', 'platform_release_views', FALSE, FALSE, FALSE, 'One row per user: last visit to the releases page.');

CREATE TRIGGER trg_lookup_contract_2a3effc4ba94
BEFORE INSERT OR UPDATE OF status ON public.platform_releases
FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();
CREATE TRIGGER trg_platform_releases_set_updated_at
BEFORE UPDATE ON public.platform_releases
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER audit_row_change
BEFORE INSERT OR DELETE OR UPDATE ON public.platform_releases
FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
CREATE TRIGGER audit_truncate_change
AFTER TRUNCATE ON public.platform_releases
FOR EACH STATEMENT EXECUTE FUNCTION public.audit_capture_row_change();

-- Check and tidy the notes of one release. p_complete also requires both languages.
CREATE FUNCTION public.release_changes_v1(p_changes jsonb, p_complete boolean)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_change jsonb;
  v_clean jsonb;
  v_result jsonb := '[]'::jsonb;
BEGIN
  IF jsonb_typeof(COALESCE(p_changes, '[]'::jsonb)) <> 'array' OR jsonb_array_length(COALESCE(p_changes, '[]'::jsonb)) > 100 THEN
    RAISE EXCEPTION 'A release needs a list of at most 100 changes' USING ERRCODE = '22023';
  END IF;
  FOR v_change IN SELECT value FROM jsonb_array_elements(COALESCE(p_changes, '[]'::jsonb)) LOOP
    v_clean := jsonb_build_object(
      'kind', v_change->>'kind',
      'area', v_change->>'area',
      'title', left(btrim(COALESCE(v_change->>'title', '')), 200),
      'title_ar', left(btrim(COALESCE(v_change->>'title_ar', '')), 200),
      'body', left(btrim(COALESCE(v_change->>'body', '')), 4000),
      'body_ar', left(btrim(COALESCE(v_change->>'body_ar', '')), 4000),
      'flag_key', NULLIF(btrim(COALESCE(v_change->>'flag_key', '')), '')
    );
    IF (SELECT count(*) FROM public.lookup_values lv JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
         WHERE lv.status = 'active' AND ((ld.category = 'release_change_kind' AND lv.value = v_clean->>'kind')
            OR (ld.category = 'release_area' AND lv.value = v_clean->>'area'))) <> 2 THEN
      RAISE EXCEPTION 'Each change needs a known kind and area' USING ERRCODE = '22023';
    END IF;
    IF v_clean->>'flag_key' IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM public.feature_flags f WHERE f.name = v_clean->>'flag_key') THEN
      RAISE EXCEPTION 'Feature flag % does not exist', v_clean->>'flag_key' USING ERRCODE = '22023';
    END IF;
    IF p_complete AND (v_clean->>'title' = '' OR v_clean->>'title_ar' = ''
       OR (v_clean->>'body' = '') <> (v_clean->>'body_ar' = '')) THEN
      RAISE EXCEPTION 'Write every change in English and Arabic before publishing' USING ERRCODE = '22023';
    END IF;
    v_result := v_result || jsonb_build_array(v_clean);
  END LOOP;
  IF p_complete AND v_result = '[]'::jsonb THEN
    RAISE EXCEPTION 'Add at least one change before publishing' USING ERRCODE = '22023';
  END IF;
  RETURN v_result;
END;
$function$;

-- Readers get published releases with the changes that are on for them. {"manage": true} gives platform staff
-- every release with its flags. Flag names never reach readers.
CREATE FUNCTION api.list_releases_v1(p_args jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user uuid := auth.uid();
  v_limit integer := LEAST(GREATEST(COALESCE((p_args->>'limit')::integer, 50), 1), 200);
  v_offset integer := GREATEST(COALESCE((p_args->>'offset')::integer, 0), 0);
  v_platform boolean := public.is_platform_user() IS TRUE;
  v_customer boolean := public.current_user_scope_type() IN ('client', 'sender');
  v_flags jsonb;
  v_result jsonb;
BEGIN
  IF v_user IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.users u WHERE u.id = v_user AND lower(u.status) = 'active'
  ) THEN
    RAISE EXCEPTION 'Active user required' USING ERRCODE = '42501';
  END IF;

  IF (p_args->'manage') = 'true'::jsonb THEN
    PERFORM public.assert_feature_flags_write_v1();
    SELECT jsonb_build_object('total', (SELECT count(*) FROM public.platform_releases),
             'releases', COALESCE(jsonb_agg(to_jsonb(r) - 'sort_at' ORDER BY r.sort_at DESC, r.id), '[]'::jsonb))
      INTO v_result
      FROM (
        SELECT p.id, p.version, p.title, p.title_ar, p.summary, p.summary_ar, p.status, p.changes,
               p.published_at, p.created_at, p.updated_at, COALESCE(p.published_at, p.created_at) AS sort_at
          FROM public.platform_releases p
         ORDER BY COALESCE(p.published_at, p.created_at) DESC, p.id
         LIMIT v_limit OFFSET v_offset
      ) r;
    RETURN v_result;
  END IF;

  v_flags := public.current_feature_flags_v1();
  WITH visible AS MATERIALIZED (
    SELECT p.id, p.version, p.title, p.title_ar, p.summary, p.summary_ar, p.published_at, c.changes
      FROM public.platform_releases p
      CROSS JOIN LATERAL (
        SELECT jsonb_agg(change - 'flag_key' ORDER BY position) AS changes
          FROM jsonb_array_elements(p.changes) WITH ORDINALITY AS x(change, position)
         WHERE (change->>'flag_key' IS NULL OR v_platform OR v_flags->(change->>'flag_key') = 'true'::jsonb)
           AND (NOT v_customer OR EXISTS (
             SELECT 1 FROM public.lookup_values lv JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
              WHERE ld.category = 'release_area' AND lv.value = change->>'area'
                AND lv.metadata->'customer_visible' = 'true'::jsonb
           ))
      ) c
     WHERE p.status = 'published' AND c.changes IS NOT NULL
  ), page AS (
    SELECT * FROM visible ORDER BY published_at DESC, id LIMIT v_limit OFFSET v_offset
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM visible),
    'seen_at', (SELECT v.seen_at FROM public.platform_release_views v WHERE v.user_id = v_user),
    'releases', COALESCE(jsonb_agg(to_jsonb(page) ORDER BY published_at DESC, id), '[]'::jsonb)
  ) INTO v_result FROM page;
  RETURN v_result;
END;
$function$;

-- Create or edit one release. A published release can be corrected, and must stay complete in both languages.
CREATE FUNCTION api.save_release_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_id uuid := NULLIF(p_args->>'release_id', '')::uuid;
  v_version text := btrim(COALESCE(p_args->>'version', ''));
  v_title text := left(btrim(COALESCE(p_args->>'title', '')), 200);
  v_title_ar text := left(btrim(COALESCE(p_args->>'title_ar', '')), 200);
  v_summary text := left(btrim(COALESCE(p_args->>'summary', '')), 2000);
  v_summary_ar text := left(btrim(COALESCE(p_args->>'summary_ar', '')), 2000);
  v_current public.platform_releases%ROWTYPE;
  v_changes jsonb;
  v_live boolean := FALSE;
BEGIN
  PERFORM public.assert_feature_flags_write_v1();
  IF v_version !~ '^[0-9A-Za-z][0-9A-Za-z.+_-]{0,31}$' THEN
    RAISE EXCEPTION 'Enter a version such as 1.4.0' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.platform_releases r
              WHERE lower(r.version) = lower(v_version) AND r.id IS DISTINCT FROM v_id) THEN
    RAISE EXCEPTION 'Version % already exists', v_version USING ERRCODE = '23505';
  END IF;

  IF v_id IS NOT NULL THEN
    SELECT * INTO v_current FROM public.platform_releases WHERE id = v_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Release not found' USING ERRCODE = 'P0002';
    END IF;
    -- Two people editing the same release must not overwrite each other silently.
    IF (p_args->>'expected_updated_at')::timestamptz IS DISTINCT FROM v_current.updated_at THEN
      RAISE EXCEPTION 'Someone else changed this release. Reload it and try again' USING ERRCODE = '40001';
    END IF;
    v_live := v_current.status = 'published';
  END IF;

  v_changes := public.release_changes_v1(p_args->'changes', v_live);
  IF v_live AND (v_title = '' OR v_title_ar = '' OR (v_summary = '') <> (v_summary_ar = '')) THEN
    RAISE EXCEPTION 'Write the release in English and Arabic' USING ERRCODE = '22023';
  END IF;

  IF v_id IS NULL THEN
    INSERT INTO public.platform_releases (version, title, title_ar, summary, summary_ar, changes, created_by, updated_by)
    VALUES (v_version, v_title, v_title_ar, v_summary, v_summary_ar, v_changes, auth.uid(), auth.uid())
    RETURNING * INTO v_current;
  ELSE
    UPDATE public.platform_releases
       SET version = v_version, title = v_title, title_ar = v_title_ar, summary = v_summary, summary_ar = v_summary_ar,
           changes = v_changes, updated_by = auth.uid(), updated_at = clock_timestamp()
     WHERE id = v_id
    RETURNING * INTO v_current;
  END IF;
  RETURN jsonb_build_object('ok', true, 'release_id', v_current.id, 'status', v_current.status,
    'updated_at', v_current.updated_at);
END;
$function$;

-- {"release_id": ..., "status": "published" | "archived" | "draft"}. Archiving or returning to draft hides it.
CREATE FUNCTION api.set_release_status_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_status text := p_args->>'status';
  v_release public.platform_releases%ROWTYPE;
BEGIN
  PERFORM public.assert_feature_flags_write_v1();
  SELECT * INTO v_release FROM public.platform_releases
   WHERE id = NULLIF(p_args->>'release_id', '')::uuid FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Release not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_status IS NULL THEN
    RAISE EXCEPTION 'A status is required' USING ERRCODE = '22023';
  END IF;
  IF v_status = 'published' THEN
    PERFORM public.release_changes_v1(v_release.changes, TRUE);
    IF v_release.title = '' OR v_release.title_ar = ''
       OR (v_release.summary = '') <> (v_release.summary_ar = '') THEN
      RAISE EXCEPTION 'Write the release in English and Arabic before publishing' USING ERRCODE = '22023';
    END IF;
  END IF;

  -- The first publish date stays, so correcting an old release does not move it to the top.
  UPDATE public.platform_releases
     SET status = v_status,
         published_at = CASE WHEN v_status = 'published' THEN COALESCE(published_at, now()) ELSE published_at END,
         published_by = CASE WHEN v_status = 'published' THEN COALESCE(published_by, auth.uid()) ELSE published_by END,
         updated_by = auth.uid(), updated_at = clock_timestamp()
   WHERE id = v_release.id
  RETURNING * INTO v_release;
  RETURN jsonb_build_object('ok', true, 'release_id', v_release.id, 'status', v_release.status,
    'published_at', v_release.published_at, 'updated_at', v_release.updated_at);
END;
$function$;

CREATE FUNCTION api.mark_releases_seen_v1()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_seen timestamptz;
BEGIN
  INSERT INTO public.platform_release_views AS v (user_id, seen_at)
  SELECT u.id, now() FROM public.users u WHERE u.id = auth.uid() AND lower(u.status) = 'active'
  ON CONFLICT (user_id) DO UPDATE SET seen_at = EXCLUDED.seen_at
  RETURNING v.seen_at INTO v_seen;
  IF v_seen IS NULL THEN
    RAISE EXCEPTION 'Active user required' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object('ok', true, 'seen_at', v_seen);
END;
$function$;

REVOKE ALL ON FUNCTION
  public.release_changes_v1(jsonb, boolean),
  api.list_releases_v1(jsonb),
  api.save_release_v1(jsonb),
  api.set_release_status_v1(jsonb),
  api.mark_releases_seen_v1()
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  api.list_releases_v1(jsonb),
  api.save_release_v1(jsonb),
  api.set_release_status_v1(jsonb),
  api.mark_releases_seen_v1()
TO authenticated;

-- Menu: Releases in the Console's Platform group for everyone, and in the Portal's Support group.
-- A tenant's own copy of the menu replaces the global one, so each copy gets the item once.
DO $navigation$
DECLARE
  v_setting record;
  v_value jsonb;
  v_target record;
  v_sections jsonb;
  v_index integer;
BEGIN
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.schema_version, sv.value
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'ui_navigation'
     ORDER BY s.id
     FOR UPDATE OF s, sv
  LOOP
    v_value := v_setting.value;
    FOR v_target IN
      SELECT * FROM (VALUES
        ('console', 'platform', '{"id":"platform-releases","key":"platform-releases","href":"/platform/releases","route":"/platform/releases","icon":"history","label":"Releases","label_ar":"الإصدارات"}'::jsonb),
        ('portal', 'support', '{"id":"portal-releases","href":"/portal/releases","icon":"list","label":"What’s new","label_ar":"الجديد"}'::jsonb)
      ) AS t(app, section, item)
    LOOP
      v_sections := v_value #> ARRAY['apps', v_target.app, 'sections'];
      CONTINUE WHEN jsonb_typeof(v_sections) IS DISTINCT FROM 'array'
        OR jsonb_path_exists(v_sections, '$[*].items[*] ? (@.id == $id)', jsonb_build_object('id', v_target.item->>'id'));
      SELECT ordinality - 1 INTO v_index
        FROM jsonb_array_elements(v_sections) WITH ORDINALITY
       WHERE value->>'id' = v_target.section AND jsonb_typeof(value->'items') = 'array'
       LIMIT 1;
      CONTINUE WHEN v_index IS NULL;
      v_value := jsonb_set(v_value, ARRAY['apps', v_target.app, 'sections', v_index::text, 'items'],
        (v_sections #> ARRAY[v_index::text, 'items']) || jsonb_build_array(v_target.item));
    END LOOP;

    IF v_value IS DISTINCT FROM v_setting.value THEN
      PERFORM public.upsert_settings_value_v1(
        'ui_navigation', v_setting.scope_type, v_setting.scope_id, v_value,
        'migration:20261225114800_platform_releases_v1.sql', v_setting.schema_version,
        'Add the releases page to the Console and Portal menus'
      );
    END IF;
  END LOOP;
END;
$navigation$;

COMMIT;
