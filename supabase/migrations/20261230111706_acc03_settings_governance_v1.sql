-- ACC-03 part 2: governed hierarchy inheritance.
-- Parent locks and pins are durable version attributes. Descendant changes are
-- admitted only through these RPCs, which keep history and emit audit events.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

ALTER TABLE public.effective_settings_versions
  ADD COLUMN IF NOT EXISTS is_pinned BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.effective_settings
  ADD COLUMN IF NOT EXISTS is_pinned BOOLEAN NOT NULL DEFAULT FALSE;

-- Apply the organization store's category checks to every hierarchy writer.
CREATE TRIGGER validate_organization_setting_v1
  BEFORE INSERT OR UPDATE OF category, value ON public.effective_settings_versions
  FOR EACH ROW WHEN (NEW.category IN ('tenant_currency', 'tenant_default_timezone',
                                      'organization_business_profile', 'organization_sign_in_policy'))
  EXECUTE FUNCTION public.validate_organization_setting_v1();

CREATE OR REPLACE FUNCTION public.effective_settings_projection_validate_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_version public.effective_settings_versions;
BEGIN
  SELECT * INTO STRICT v_version FROM public.effective_settings_versions WHERE id = NEW.settings_version_id;
  -- The existing service writer omits is_pinned in its ON CONFLICT update.
  -- A new version supplies its own pin, never the previous projection's pin.
  IF TG_OP = 'UPDATE' AND OLD.settings_version_id <> NEW.settings_version_id THEN
    NEW.is_pinned := v_version.is_pinned;
  END IF;
  IF v_version.category <> NEW.category
     OR v_version.hierarchy_node_id <> NEW.hierarchy_node_id
     OR v_version.version <> NEW.version
     OR v_version.value IS DISTINCT FROM NEW.cached_value
     OR v_version.schema_version <> NEW.schema_version
     OR v_version.is_locked <> NEW.is_locked
     OR v_version.is_pinned <> NEW.is_pinned THEN
    RAISE EXCEPTION 'effective settings projection does not match version %', NEW.settings_version_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

-- Only the three authenticated commands below may call these invoker helpers.
-- The six-argument service writer and its caller/actor checks stay unchanged.
CREATE FUNCTION public.assert_effective_setting_change_v1(
  p_category TEXT, p_target_node_id UUID, p_govern BOOLEAN, p_expected_version_id UUID
)
RETURNS UUID LANGUAGE plpgsql SECURITY INVOKER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_org UUID;
  v_rule RECORD;
  v_effective RECORD;
  v_ancestor UUID;
BEGIN
  SELECT n.organization_id INTO v_org FROM public.hierarchy_nodes n
   WHERE n.id = p_target_node_id AND n.is_active FOR SHARE;
  IF NOT FOUND OR auth.role() IS DISTINCT FROM 'authenticated'
     OR public.effective_settings_can_read_v1(p_target_node_id) IS NOT TRUE
     OR (v_org IS NULL AND (NOT p_govern OR public.is_platform_user() IS NOT TRUE))
     OR (v_org IS NOT NULL AND (v_org IS DISTINCT FROM public.current_user_org_id()
         OR public.organization_membership_can_manage_v1(v_org) IS NOT TRUE)) THEN
    RAISE EXCEPTION 'effective settings change denied' USING ERRCODE = '42501';
  END IF;
  -- Reuse the registry's scope, capability and approval decisions.
  SELECT r.can_change, r.requires_approval INTO v_rule
    FROM api.organization_settings_read_v1(ARRAY[p_category]) r;
  IF NOT FOUND OR v_rule.can_change IS NOT TRUE THEN
    RAISE EXCEPTION 'effective settings change denied' USING ERRCODE = '42501';
  END IF;
  IF v_rule.requires_approval IS NOT FALSE THEN
    RAISE EXCEPTION 'organization_setting:approval_required' USING ERRCODE = '42501';
  END IF;

  -- Hold shared ancestor locks and the exclusive target lock through the write.
  FOR v_ancestor IN
    SELECT x.node_id FROM jsonb_to_recordset(public.resolve_effective_settings_lineage_v1(p_target_node_id))
      AS x(node_id UUID, depth INTEGER) WHERE x.depth > 0 ORDER BY x.depth DESC, x.node_id
  LOOP
    PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_category || ':' || v_ancestor::text, 0));
  END LOOP;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_category || ':' || p_target_node_id::text, 0));
  SELECT * INTO STRICT v_effective FROM public.resolve_effective_settings_v1(p_category, p_target_node_id);
  IF v_effective.locked AND (NOT p_govern OR v_effective.lock_node_id IS DISTINCT FROM p_target_node_id) THEN
    RAISE EXCEPTION 'effective settings parent is locked or pinned' USING ERRCODE = '42501';
  END IF;
  IF v_effective.settings_version_id IS DISTINCT FROM p_expected_version_id THEN
    RAISE EXCEPTION 'organization_setting:version_changed' USING ERRCODE = '40001';
  END IF;
  RETURN v_org;
END;
$function$;

CREATE FUNCTION public.append_effective_setting_v1(
  p_category TEXT, p_target_node_id UUID, p_value JSONB, p_schema_version INTEGER,
  p_is_locked BOOLEAN, p_is_pinned BOOLEAN
)
RETURNS TABLE (settings_id UUID, settings_version_id UUID, version INTEGER)
LANGUAGE plpgsql SECURITY INVOKER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_boundary TIMESTAMPTZ;
BEGIN
  IF p_value IS NULL OR p_schema_version IS NULL OR p_schema_version < 1 THEN
    RAISE EXCEPTION 'invalid effective settings value or schema version' USING ERRCODE = '22023';
  END IF;
  SELECT COALESCE(max(history.version), 0) + 1 INTO version
    FROM public.effective_settings_versions history
   WHERE history.category = p_category AND history.hierarchy_node_id = p_target_node_id;
  UPDATE public.effective_settings_versions history
     SET effective_until = GREATEST(clock_timestamp(), history.effective_from + interval '1 microsecond')
   WHERE history.category = p_category AND history.hierarchy_node_id = p_target_node_id
     AND history.effective_until IS NULL
   RETURNING history.effective_until INTO v_boundary;
  INSERT INTO public.effective_settings_versions
    (category, hierarchy_node_id, version, value, schema_version, is_locked, is_pinned, created_by_user_id, effective_from)
  VALUES (p_category, p_target_node_id, version, p_value, p_schema_version,
          p_is_locked, p_is_pinned, auth.uid(), COALESCE(v_boundary, clock_timestamp()))
  RETURNING id INTO settings_version_id;
  INSERT INTO public.effective_settings
    (category, hierarchy_node_id, settings_version_id, cached_value, version, schema_version, is_locked, is_pinned)
  VALUES (p_category, p_target_node_id, settings_version_id, p_value, version, p_schema_version,
          p_is_locked, p_is_pinned)
  ON CONFLICT (category, hierarchy_node_id) DO UPDATE SET
    settings_version_id = EXCLUDED.settings_version_id, cached_value = EXCLUDED.cached_value,
    version = EXCLUDED.version, schema_version = EXCLUDED.schema_version,
    is_locked = EXCLUDED.is_locked, is_pinned = EXCLUDED.is_pinned, updated_at = now()
  RETURNING id INTO settings_id;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION public.resolve_effective_settings_v1(
  p_category TEXT, p_target_node_id UUID
)
RETURNS TABLE (
  category TEXT, value JSONB, settings_id UUID, settings_version_id UUID,
  winning_node_id UUID, winning_layer TEXT, version INTEGER, inherited BOOLEAN,
  locked BOOLEAN, lock_state TEXT, lock_node_id UUID, lock_layer TEXT, lineage JSONB
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_lineage JSONB;
  v_winner RECORD;
  v_is_service BOOLEAN := COALESCE(auth.role(), '') = 'service_role' AND auth.uid() IS NULL;
BEGIN
  IF NULLIF(btrim(p_category), '') IS NULL OR p_target_node_id IS NULL THEN
    RAISE EXCEPTION 'resolve_effective_settings_v1 requires category and target node' USING ERRCODE = '22023';
  END IF;
  IF NOT v_is_service AND public.effective_settings_can_read_v1(p_target_node_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'effective settings target is outside the caller scope' USING ERRCODE = '42501';
  END IF;
  v_lineage := public.resolve_effective_settings_lineage_v1(p_target_node_id);
  IF jsonb_array_length(v_lineage) = 0 THEN
    RAISE EXCEPTION 'effective settings target node % was not found', p_target_node_id USING ERRCODE = '22023';
  END IF;
  -- Shortcuts change distance, never ancestry. Walk only active edges inside
  -- the resolved lineage, including intermediate nodes without settings.
  WITH RECURSIVE nodes AS (
    SELECT x.*, s.id, s.settings_version_id, s.cached_value, s.version, s.is_locked OR s.is_pinned AS governed
      FROM jsonb_to_recordset(v_lineage) AS x(node_id UUID, layer TEXT, depth INTEGER)
      LEFT JOIN public.effective_settings s ON s.hierarchy_node_id = x.node_id AND s.category = p_category
  ), dominated(node_id) AS (
    SELECT n.node_id FROM nodes n JOIN public.hierarchy_edges e ON e.child_node_id = n.node_id AND e.is_active
      JOIN nodes parent ON parent.node_id = e.parent_node_id AND parent.governed
    UNION
    SELECT n.node_id FROM nodes n JOIN public.hierarchy_edges e ON e.child_node_id = n.node_id AND e.is_active
      JOIN dominated d ON d.node_id = e.parent_node_id
  )
  SELECT x.* INTO v_winner FROM nodes x
   WHERE x.id IS NOT NULL AND NOT EXISTS (SELECT FROM dominated d WHERE d.node_id = x.node_id)
   ORDER BY CASE WHEN x.governed THEN -x.depth - 1 ELSE x.depth END,
     CASE x.layer WHEN 'user' THEN 70 WHEN 'team' THEN 60 WHEN 'client' THEN 50
       WHEN 'site' THEN 40 WHEN 'branch' THEN 30 WHEN 'region' THEN 20
       WHEN 'org' THEN 10 WHEN 'system' THEN 0 ELSE -1 END DESC, x.node_id
   LIMIT 1;
  category := p_category; lineage := v_lineage;
  value := v_winner.cached_value; settings_id := v_winner.id; settings_version_id := v_winner.settings_version_id;
  winning_node_id := v_winner.node_id; winning_layer := v_winner.layer; version := v_winner.version;
  inherited := COALESCE(v_winner.depth > 0, FALSE); locked := COALESCE(v_winner.governed, FALSE);
  lock_state := CASE WHEN locked THEN 'locked' ELSE 'unlocked' END;
  IF locked THEN lock_node_id := winning_node_id; lock_layer := winning_layer; END IF;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION public.effective_setting_override_v1(
  p_category TEXT, p_target_node_id UUID, p_value JSONB,
  p_schema_version INTEGER DEFAULT 1, p_change_reason TEXT DEFAULT NULL, p_expected_version_id UUID DEFAULT NULL
)
RETURNS TABLE (settings_id UUID, settings_version_id UUID, version INTEGER)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID;
  v_result RECORD;
BEGIN
  v_org := public.assert_effective_setting_change_v1(p_category, p_target_node_id, FALSE, p_expected_version_id);
  SELECT * INTO v_result FROM public.append_effective_setting_v1(
    p_category, p_target_node_id, p_value, p_schema_version, FALSE, FALSE
  );
  PERFORM public.record_audit_event_v1(
    'settings.override', 'effective_setting', v_result.settings_version_id::text, v_org,
    jsonb_build_object('category', p_category, 'node_id', p_target_node_id, 'version', v_result.version),
    jsonb_build_object('governance', 'hierarchy_override'), 'success', p_change_reason, auth.uid());
  RETURN QUERY SELECT v_result.settings_id, v_result.settings_version_id, v_result.version;
END;
$function$;

CREATE OR REPLACE FUNCTION public.effective_setting_reset_v1(
  p_category TEXT, p_target_node_id UUID, p_change_reason TEXT DEFAULT NULL, p_expected_version_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID;
  v_current public.effective_settings%ROWTYPE;
BEGIN
  v_org := public.assert_effective_setting_change_v1(p_category, p_target_node_id, FALSE, p_expected_version_id);
  SELECT * INTO v_current FROM public.effective_settings
   WHERE category = p_category AND hierarchy_node_id = p_target_node_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', TRUE, 'outcome', 'not_set'); END IF;
  DELETE FROM public.effective_settings WHERE id = v_current.id;
  UPDATE public.effective_settings_versions SET effective_until = GREATEST(clock_timestamp(), effective_from + interval '1 microsecond')
   WHERE id = v_current.settings_version_id AND effective_until IS NULL;
  PERFORM public.record_audit_event_v1(
    'settings.reset', 'effective_setting', v_current.settings_version_id::text, v_org,
    jsonb_build_object('category', p_category, 'node_id', p_target_node_id, 'version', v_current.version),
    jsonb_build_object('governance', 'hierarchy_reset'), 'success', p_change_reason, auth.uid());
  RETURN jsonb_build_object('ok', TRUE, 'outcome', 'removed');
END;
$function$;

CREATE OR REPLACE FUNCTION public.effective_setting_governance_v1(
  p_category TEXT, p_target_node_id UUID, p_is_locked BOOLEAN,
  p_is_pinned BOOLEAN, p_change_reason TEXT DEFAULT NULL, p_expected_version_id UUID DEFAULT NULL
)
RETURNS TABLE (settings_id UUID, settings_version_id UUID, version INTEGER)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID;
  v_current public.effective_settings%ROWTYPE;
  v_result RECORD;
BEGIN
  v_org := public.assert_effective_setting_change_v1(p_category, p_target_node_id, TRUE, p_expected_version_id);
  IF p_is_locked IS NULL OR p_is_pinned IS NULL OR p_expected_version_id IS NULL THEN
    RAISE EXCEPTION 'version, lock and pin state required' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO STRICT v_current FROM public.effective_settings
   WHERE category = p_category AND hierarchy_node_id = p_target_node_id;
  SELECT * INTO v_result FROM public.append_effective_setting_v1(
    p_category, p_target_node_id, v_current.cached_value, v_current.schema_version,
    p_is_locked, p_is_pinned
  );
  PERFORM public.record_audit_event_v1(
    'settings.governance_changed', 'effective_setting', v_result.settings_version_id::text, v_org,
    jsonb_build_object('category', p_category, 'node_id', p_target_node_id,
      'locked', COALESCE(p_is_locked, FALSE), 'pinned', COALESCE(p_is_pinned, FALSE), 'version', v_result.version),
    jsonb_build_object('governance', 'parent_lock_pin'), 'success', p_change_reason, auth.uid());
  RETURN QUERY SELECT v_result.settings_id, v_result.settings_version_id, v_result.version;
END;
$function$;

CREATE OR REPLACE FUNCTION api.organization_settings_hierarchy_read_v1(p_categories TEXT[] DEFAULT NULL)
RETURNS TABLE (
  category TEXT, target_node_id UUID, settings_version_id UUID, value JSONB, value_redacted BOOLEAN,
  schema_version INTEGER, lineage JSONB, winning_node_id UUID, winning_layer TEXT,
  inherited BOOLEAN, locked BOOLEAN, lock_node_id UUID, lock_layer TEXT,
  pinned BOOLEAN, pin_node_id UUID, pin_layer TEXT, can_override BOOLEAN, can_reset BOOLEAN, can_govern BOOLEAN
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_org UUID := public.current_user_org_id(); v_target UUID;
BEGIN
  IF auth.role() IS DISTINCT FROM 'authenticated' OR auth.uid() IS NULL OR v_org IS NULL
     OR public.user_has_capability_v1('settings.read', 'tenant', v_org) IS NOT TRUE THEN
    RAISE EXCEPTION 'Organization settings hierarchy read denied' USING ERRCODE = '42501';
  END IF;
  SELECT n.id INTO v_target FROM public.hierarchy_nodes n
   WHERE n.organization_id = v_org AND n.node_type = 'org' AND n.is_active
     AND n.source_table = 'organizations' AND n.source_id = v_org;
  IF v_target IS NULL THEN RETURN; END IF;
  RETURN QUERY
  SELECT r.category, v_target, res.settings_version_id, public.settings_preview_redact_v1(res.value),
         public.settings_preview_redact_v1(res.value) IS DISTINCT FROM res.value, winner.schema_version,
         path.steps, res.winning_node_id, res.winning_layer,
         res.inherited, res.locked, res.lock_node_id, res.lock_layer,
         COALESCE(winner.is_pinned, FALSE), CASE WHEN winner.is_pinned THEN res.winning_node_id END,
         CASE WHEN winner.is_pinned THEN res.winning_layer END,
         rights.manage AND NOT res.locked,
         rights.manage AND NOT res.locked AND path.has_own,
         rights.manage AND path.has_own AND (NOT res.locked OR res.lock_node_id = v_target)
    FROM api.organization_settings_read_v1(p_categories) r
    CROSS JOIN LATERAL public.resolve_effective_settings_v1(r.category, v_target) res
    LEFT JOIN public.effective_settings winner ON winner.id = res.settings_id
    CROSS JOIN LATERAL (
      SELECT r.can_change IS TRUE AND r.requires_approval IS FALSE
         AND public.organization_membership_can_manage_v1(v_org) IS TRUE AS manage
    ) rights
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('node_id', n.id, 'node_type', n.node_type,
        'layer', x.layer, 'depth', x.depth, 'label_en', n.label_en, 'label_ar', n.label_ar,
        'has_value', s.id IS NOT NULL, 'is_locked', COALESCE(s.is_locked, FALSE),
        'is_pinned', COALESCE(s.is_pinned, FALSE)) ORDER BY x.depth, n.id) AS steps,
        bool_or(n.id = v_target AND s.id IS NOT NULL) AS has_own
      FROM jsonb_to_recordset(res.lineage) x(node_id UUID, layer TEXT, depth INTEGER)
      JOIN public.hierarchy_nodes n ON n.id = x.node_id
      LEFT JOIN public.effective_settings s ON s.hierarchy_node_id = n.id AND s.category = r.category
    ) path;
END;
$function$;

CREATE OR REPLACE FUNCTION api.effective_setting_reset_v1(p_category TEXT, p_target_node_id UUID, p_change_reason TEXT DEFAULT NULL, p_expected_version_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.effective_setting_reset_v1($1, $2, $3, $4); $function$;
CREATE OR REPLACE FUNCTION api.effective_setting_override_v1(
  p_category TEXT, p_target_node_id UUID, p_value JSONB, p_schema_version INTEGER DEFAULT 1,
  p_change_reason TEXT DEFAULT NULL, p_expected_version_id UUID DEFAULT NULL
)
RETURNS TABLE (settings_id UUID, settings_version_id UUID, version INTEGER)
LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT * FROM public.effective_setting_override_v1($1, $2, $3, $4, $5, $6); $function$;
CREATE OR REPLACE FUNCTION api.effective_setting_governance_v1(
  p_category TEXT, p_target_node_id UUID, p_is_locked BOOLEAN, p_is_pinned BOOLEAN,
  p_change_reason TEXT DEFAULT NULL, p_expected_version_id UUID DEFAULT NULL
)
RETURNS TABLE (settings_id UUID, settings_version_id UUID, version INTEGER)
LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT * FROM public.effective_setting_governance_v1($1, $2, $3, $4, $5, $6); $function$;

REVOKE ALL ON FUNCTION public.assert_effective_setting_change_v1(TEXT, UUID, BOOLEAN, UUID),
  public.append_effective_setting_v1(TEXT, UUID, JSONB, INTEGER, BOOLEAN, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
REVOKE ALL ON FUNCTION public.effective_settings_projection_validate_v1() FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
REVOKE ALL ON FUNCTION public.effective_setting_override_v1(TEXT, UUID, JSONB, INTEGER, TEXT, UUID) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
REVOKE ALL ON FUNCTION public.effective_setting_reset_v1(TEXT, UUID, TEXT, UUID) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
REVOKE ALL ON FUNCTION public.effective_setting_governance_v1(TEXT, UUID, BOOLEAN, BOOLEAN, TEXT, UUID) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
REVOKE ALL ON FUNCTION api.organization_settings_hierarchy_read_v1(TEXT[]) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
REVOKE ALL ON FUNCTION api.effective_setting_reset_v1(TEXT, UUID, TEXT, UUID) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
REVOKE ALL ON FUNCTION api.effective_setting_override_v1(TEXT, UUID, JSONB, INTEGER, TEXT, UUID) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
REVOKE ALL ON FUNCTION api.effective_setting_governance_v1(TEXT, UUID, BOOLEAN, BOOLEAN, TEXT, UUID) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.effective_setting_override_v1(TEXT, UUID, JSONB, INTEGER, TEXT, UUID), public.effective_setting_reset_v1(TEXT, UUID, TEXT, UUID), public.effective_setting_governance_v1(TEXT, UUID, BOOLEAN, BOOLEAN, TEXT, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION api.organization_settings_hierarchy_read_v1(TEXT[]) TO authenticated;
GRANT EXECUTE ON FUNCTION api.effective_setting_reset_v1(TEXT, UUID, TEXT, UUID), api.effective_setting_override_v1(TEXT, UUID, JSONB, INTEGER, TEXT, UUID), api.effective_setting_governance_v1(TEXT, UUID, BOOLEAN, BOOLEAN, TEXT, UUID) TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
