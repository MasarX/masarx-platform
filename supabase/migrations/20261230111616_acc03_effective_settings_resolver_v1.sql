-- ACC-03 part 1: effective settings over the canonical hierarchy.
-- Dependency: PR #3017 (t3/track-6-pr-6a-hierarchy-primitives) must land first.
-- This migration intentionally uses a later unique timestamp so the migration
-- runner applies hierarchy primitives before these settings tables. Rebase this
-- branch on main after #3017 lands and retain this ordering.
-- The platform node is the system layer. Values are append-only and the current
-- projection keeps reads set-based while preserving every prior version.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- A nullable FK would skip the platform node. Give every node a non-null
-- owner key so PostgreSQL protects even closed history during concurrent moves.
ALTER TABLE public.hierarchy_nodes
  ADD COLUMN settings_owner_key TEXT GENERATED ALWAYS AS (COALESCE(organization_id::text, 'platform')) STORED NOT NULL;
-- The primary key already guarantees uniqueness. Unlike edge_scope, this FK
-- target lets a detached node change type without changing its settings owner.
CREATE UNIQUE INDEX hierarchy_nodes_settings_owner_idx
  ON public.hierarchy_nodes (id, settings_owner_key);

CREATE TABLE public.effective_settings_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  category TEXT NOT NULL,
  hierarchy_node_id UUID NOT NULL,
  settings_owner_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  value JSONB NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  is_locked BOOLEAN NOT NULL DEFAULT FALSE,
  effective_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  effective_until TIMESTAMPTZ,
  created_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT effective_settings_versions_owner_fk FOREIGN KEY (hierarchy_node_id, settings_owner_key)
    REFERENCES public.hierarchy_nodes(id, settings_owner_key) ON UPDATE NO ACTION ON DELETE CASCADE,
  CONSTRAINT effective_settings_versions_category_ck CHECK (btrim(category) <> ''),
  CONSTRAINT effective_settings_versions_version_ck CHECK (version > 0 AND schema_version > 0),
  CONSTRAINT effective_settings_versions_value_ck CHECK (value IS NOT NULL),
  CONSTRAINT effective_settings_versions_dates_ck CHECK (effective_until IS NULL OR effective_until > effective_from),
  CONSTRAINT effective_settings_versions_unique_version UNIQUE (category, hierarchy_node_id, version)
);

CREATE UNIQUE INDEX effective_settings_versions_current_idx
  ON public.effective_settings_versions (category, hierarchy_node_id)
  WHERE effective_until IS NULL;
CREATE INDEX effective_settings_versions_node_idx
  ON public.effective_settings_versions (hierarchy_node_id, settings_owner_key);
CREATE INDEX effective_settings_versions_creator_idx
  ON public.effective_settings_versions (created_by_user_id);

CREATE TABLE public.effective_settings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  category TEXT NOT NULL,
  hierarchy_node_id UUID NOT NULL REFERENCES public.hierarchy_nodes(id) ON DELETE CASCADE,
  settings_version_id UUID NOT NULL REFERENCES public.effective_settings_versions(id),
  cached_value JSONB NOT NULL,
  version INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  is_locked BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT effective_settings_category_ck CHECK (btrim(category) <> ''),
  CONSTRAINT effective_settings_version_ck CHECK (version > 0 AND schema_version > 0),
  CONSTRAINT effective_settings_value_ck CHECK (cached_value IS NOT NULL),
  CONSTRAINT effective_settings_unique_node_category UNIQUE (category, hierarchy_node_id)
);
CREATE INDEX effective_settings_node_idx ON public.effective_settings (hierarchy_node_id);
CREATE INDEX effective_settings_version_idx ON public.effective_settings (settings_version_id);

COMMENT ON TABLE public.effective_settings_versions IS
  'Append-only settings values attached to hierarchy nodes, including parent lock state.';
COMMENT ON TABLE public.effective_settings IS
  'Current effective-settings projection. Resolver still derives inheritance from hierarchy closure.';
COMMENT ON COLUMN public.effective_settings_versions.is_locked IS
  'A locked parent prevents descendants from overriding this category until the parent is unlocked.';

CREATE OR REPLACE FUNCTION public.effective_settings_validate_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_node public.hierarchy_nodes;
  v_schema_version INTEGER;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.hierarchy_node_id IS DISTINCT FROM OLD.hierarchy_node_id THEN
    RAISE EXCEPTION 'effective settings version cannot change hierarchy node' USING ERRCODE = '23514';
  END IF;
  -- Direct inserts and the service/governance writers take the same node lock.
  SELECT * INTO v_node
    FROM public.hierarchy_nodes
   WHERE id = NEW.hierarchy_node_id AND is_active FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'effective settings require an active hierarchy node %', NEW.hierarchy_node_id
      USING ERRCODE = '23514';
  END IF;
  NEW.settings_owner_key := v_node.settings_owner_key;

  SELECT max(sr.version) INTO v_schema_version
    FROM public.schema_registry sr
   WHERE sr.category = NEW.category AND sr.is_active;
  IF v_schema_version IS NOT NULL AND NEW.schema_version > v_schema_version THEN
    RAISE EXCEPTION 'schema version % is not registered for category %', NEW.schema_version, NEW.category
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER effective_settings_versions_validate
  BEFORE INSERT OR UPDATE ON public.effective_settings_versions
  FOR EACH ROW EXECUTE FUNCTION public.effective_settings_validate_v1();

CREATE OR REPLACE FUNCTION public.effective_settings_projection_validate_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_version public.effective_settings_versions;
BEGIN
  SELECT * INTO STRICT v_version
    FROM public.effective_settings_versions
   WHERE id = NEW.settings_version_id;
  IF v_version.category <> NEW.category
     OR v_version.hierarchy_node_id <> NEW.hierarchy_node_id
     OR v_version.version <> NEW.version
     OR v_version.value IS DISTINCT FROM NEW.cached_value
     OR v_version.schema_version <> NEW.schema_version
     OR v_version.is_locked <> NEW.is_locked THEN
    RAISE EXCEPTION 'effective settings projection does not match version %', NEW.settings_version_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER effective_settings_projection_validate
  BEFORE INSERT OR UPDATE ON public.effective_settings
  FOR EACH ROW EXECUTE FUNCTION public.effective_settings_projection_validate_v1();

CREATE OR REPLACE FUNCTION public.resolve_effective_settings_lineage_v1(p_target_node_id UUID)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
  WITH RECURSIVE walk(node_id, depth, path) AS (
    SELECT n.id, 0, ARRAY[n.id]::uuid[]
      FROM public.hierarchy_nodes n
     WHERE n.id = p_target_node_id AND n.is_active
    UNION ALL
    SELECT e.parent_node_id, w.depth + 1, w.path || e.parent_node_id
      FROM walk w
      JOIN public.hierarchy_edges e
        ON e.child_node_id = w.node_id AND e.is_active
      JOIN public.hierarchy_nodes parent_node
        ON parent_node.id = e.parent_node_id AND parent_node.is_active
     WHERE w.depth < 100 AND NOT e.parent_node_id = ANY(w.path)
  ),
  shortest AS (
    SELECT DISTINCT ON (node_id) node_id, depth
      FROM walk
     ORDER BY node_id, depth
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'node_id', n.id,
        'node_type', n.node_type,
        'layer', CASE WHEN n.node_type = 'platform' THEN 'system' ELSE n.node_type END,
        'depth', s.depth
      )
      ORDER BY s.depth, n.node_type, n.id
    ), '[]'::jsonb
  )
    FROM shortest s
    JOIN public.hierarchy_nodes n ON n.id = s.node_id;
$function$;

-- Scope alone can include the platform root or a second membership. Only
-- resolve a tenant's ancestors after checking the target in the active tenant.
CREATE OR REPLACE FUNCTION public.effective_settings_can_read_v1(p_target_node_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path TO public, pg_temp
AS $function$
  SELECT auth.role() IN ('authenticated', 'service_role')
     AND auth.uid() IS NOT NULL
     AND public.current_user_org_id() IS NOT NULL
     AND public.is_in_scope_v1(p_target_node_id)
     AND EXISTS (
       SELECT 1 FROM public.hierarchy_nodes n
        WHERE n.id = p_target_node_id AND n.is_active
          AND (n.organization_id = public.current_user_org_id() OR public.is_platform_user())
     );
$function$;

CREATE OR REPLACE FUNCTION public.resolve_effective_settings_v1(
  p_category TEXT,
  p_target_node_id UUID
)
RETURNS TABLE (
  category TEXT,
  value JSONB,
  settings_id UUID,
  settings_version_id UUID,
  winning_node_id UUID,
  winning_layer TEXT,
  version INTEGER,
  inherited BOOLEAN,
  locked BOOLEAN,
  lock_state TEXT,
  lock_node_id UUID,
  lock_layer TEXT,
  lineage JSONB
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_lineage JSONB;
  v_lock_depth INTEGER;
  v_winner RECORD;
  v_is_service BOOLEAN := COALESCE(auth.role(), '') = 'service_role' AND auth.uid() IS NULL;
BEGIN
  IF NULLIF(btrim(p_category), '') IS NULL OR p_target_node_id IS NULL THEN
    RAISE EXCEPTION 'resolve_effective_settings_v1 requires category and target node'
      USING ERRCODE = '22023';
  END IF;
  IF NOT v_is_service AND public.effective_settings_can_read_v1(p_target_node_id) IS NOT TRUE THEN
    RAISE EXCEPTION 'effective settings target is outside the caller scope' USING ERRCODE = '42501';
  END IF;

  v_lineage := public.resolve_effective_settings_lineage_v1(p_target_node_id);
  IF jsonb_array_length(v_lineage) = 0 THEN
    RAISE EXCEPTION 'effective settings target node % was not found', p_target_node_id
      USING ERRCODE = '22023';
  END IF;

  SELECT min(x.depth)
    INTO v_lock_depth
    FROM jsonb_to_recordset(v_lineage) AS x(node_id UUID, node_type TEXT, layer TEXT, depth INTEGER)
    JOIN public.effective_settings s
      ON s.hierarchy_node_id = x.node_id
     AND s.category = p_category
     AND s.is_locked;

  SELECT s.id,
         s.settings_version_id,
         s.cached_value,
         s.version,
         s.is_locked,
         x.node_id,
         x.layer,
         x.depth,
         CASE WHEN x.depth = 0 THEN FALSE ELSE TRUE END AS inherited
    INTO v_winner
    FROM jsonb_to_recordset(v_lineage) AS x(node_id UUID, node_type TEXT, layer TEXT, depth INTEGER)
    JOIN public.effective_settings s
      ON s.hierarchy_node_id = x.node_id AND s.category = p_category
   WHERE v_lock_depth IS NULL OR x.depth >= v_lock_depth
   ORDER BY x.depth,
            CASE x.layer
              WHEN 'user' THEN 70 WHEN 'team' THEN 60 WHEN 'client' THEN 50
              WHEN 'site' THEN 40 WHEN 'branch' THEN 30 WHEN 'region' THEN 20
              WHEN 'org' THEN 10 WHEN 'system' THEN 0 ELSE -1 END DESC,
            x.node_id
   LIMIT 1;

  category := p_category;
  lineage := v_lineage;
  IF v_winner.id IS NULL THEN
    value := NULL;
    settings_id := NULL;
    settings_version_id := NULL;
    winning_node_id := NULL;
    winning_layer := NULL;
    version := NULL;
    inherited := FALSE;
    locked := v_lock_depth IS NOT NULL;
    lock_state := CASE WHEN v_lock_depth IS NULL THEN 'unlocked' ELSE 'locked' END;
    lock_node_id := NULL;
    lock_layer := NULL;
  ELSE
    value := v_winner.cached_value;
    settings_id := v_winner.id;
    settings_version_id := v_winner.settings_version_id;
    winning_node_id := v_winner.node_id;
    winning_layer := v_winner.layer;
    version := v_winner.version;
    inherited := v_winner.inherited;
    locked := v_lock_depth IS NOT NULL;
    lock_state := CASE WHEN v_lock_depth IS NULL THEN 'unlocked' ELSE 'locked' END;
    SELECT x.node_id, x.layer INTO lock_node_id, lock_layer
      FROM jsonb_to_recordset(v_lineage) AS x(node_id UUID, node_type TEXT, layer TEXT, depth INTEGER)
     WHERE x.depth = v_lock_depth
     ORDER BY x.layer, x.node_id
     LIMIT 1;
  END IF;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION public.resolve_effective_setting_v1(
  p_category TEXT,
  p_target_node_id UUID
)
RETURNS TABLE (
  category TEXT, value JSONB, settings_id UUID, settings_version_id UUID,
  winning_node_id UUID, winning_layer TEXT, version INTEGER, inherited BOOLEAN,
  locked BOOLEAN, lock_state TEXT, lock_node_id UUID, lock_layer TEXT, lineage JSONB
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT * FROM public.resolve_effective_settings_v1(p_category, p_target_node_id);
$function$;

CREATE OR REPLACE FUNCTION public.upsert_effective_setting_v1(
  p_category TEXT,
  p_target_node_id UUID,
  p_value JSONB,
  p_schema_version INTEGER DEFAULT 1,
  p_is_locked BOOLEAN DEFAULT FALSE,
  p_change_reason TEXT DEFAULT NULL
)
RETURNS TABLE (settings_id UUID, settings_version_id UUID, version INTEGER)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org_id UUID;
  v_version INTEGER;
  v_effective_from TIMESTAMPTZ;
  v_version_id UUID := gen_random_uuid();
  v_settings_id UUID;
  v_auth_role TEXT := COALESCE(auth.role(), '');
  v_actor UUID := auth.uid();
BEGIN
  IF v_auth_role <> 'service_role' THEN
    RAISE EXCEPTION 'effective settings writes require service role' USING ERRCODE = '42501';
  END IF;
  IF NULLIF(btrim(p_category), '') IS NULL OR p_target_node_id IS NULL OR p_value IS NULL THEN
    RAISE EXCEPTION 'upsert_effective_setting_v1 requires category, target node and value' USING ERRCODE = '22023';
  END IF;
  IF p_schema_version IS NULL OR p_schema_version < 1 THEN
    RAISE EXCEPTION 'schema version must be positive' USING ERRCODE = '22023';
  END IF;
  SELECT organization_id INTO v_org_id FROM public.hierarchy_nodes
   WHERE id = p_target_node_id AND is_active FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'effective settings require an active hierarchy node %', p_target_node_id
      USING ERRCODE = '23514';
  END IF;
  IF v_actor IS NOT NULL AND (
       v_org_id IS NULL
       OR v_org_id IS DISTINCT FROM public.current_user_org_id()
       OR public.organization_membership_can_manage_v1(v_org_id) IS NOT TRUE
     ) THEN
    RAISE EXCEPTION 'effective settings write is outside the caller organization' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_category || ':' || p_target_node_id::text, 0));
  SELECT COALESCE(max(history.version), 0) + 1 INTO v_version
    FROM public.effective_settings_versions history
   WHERE category = p_category AND hierarchy_node_id = p_target_node_id;
  -- now() is fixed for the transaction. Use one boundary for consecutive writes.
  UPDATE public.effective_settings_versions history
     SET effective_until = GREATEST(clock_timestamp(), history.effective_from + interval '1 microsecond')
   WHERE category = p_category AND hierarchy_node_id = p_target_node_id AND effective_until IS NULL
   RETURNING history.effective_until INTO v_effective_from;
  INSERT INTO public.effective_settings_versions
    (id, category, hierarchy_node_id, version, value, schema_version, is_locked, created_by_user_id, effective_from)
  VALUES
    (v_version_id, p_category, p_target_node_id, v_version, p_value, p_schema_version, p_is_locked, v_actor,
     COALESCE(v_effective_from, clock_timestamp()));

  INSERT INTO public.effective_settings
    (category, hierarchy_node_id, settings_version_id, cached_value, version, schema_version, is_locked)
  VALUES
    (p_category, p_target_node_id, v_version_id, p_value, v_version, p_schema_version, p_is_locked)
  ON CONFLICT (category, hierarchy_node_id) DO UPDATE SET
    settings_version_id = EXCLUDED.settings_version_id,
    cached_value = EXCLUDED.cached_value,
    version = EXCLUDED.version,
    schema_version = EXCLUDED.schema_version,
    is_locked = EXCLUDED.is_locked,
    updated_at = now()
  RETURNING id INTO v_settings_id;
  settings_id := v_settings_id;
  settings_version_id := v_version_id;
  version := v_version;
  RETURN NEXT;
END;
$function$;

ALTER TABLE public.effective_settings_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.effective_settings ENABLE ROW LEVEL SECURITY;
-- Policy roles follow the UI contract. Neither table is a registered executor resource.
REVOKE ALL ON TABLE public.effective_settings_versions, public.effective_settings FROM PUBLIC, anon, authenticated, ui_rpc_executor;
GRANT SELECT ON TABLE public.effective_settings_versions, public.effective_settings TO authenticated;
GRANT ALL ON TABLE public.effective_settings_versions, public.effective_settings TO service_role;
CREATE POLICY effective_settings_versions_service ON public.effective_settings_versions
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY effective_settings_versions_read ON public.effective_settings_versions
  FOR SELECT TO authenticated, ui_rpc_executor USING (public.effective_settings_can_read_v1(hierarchy_node_id));
CREATE POLICY effective_settings_service ON public.effective_settings
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY effective_settings_read ON public.effective_settings
  FOR SELECT TO authenticated, ui_rpc_executor USING (public.effective_settings_can_read_v1(hierarchy_node_id));

REVOKE ALL ON FUNCTION public.effective_settings_validate_v1(), public.effective_settings_projection_validate_v1() FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
REVOKE ALL ON FUNCTION public.resolve_effective_settings_lineage_v1(UUID), public.upsert_effective_setting_v1(TEXT, UUID, JSONB, INTEGER, BOOLEAN, TEXT) FROM PUBLIC, anon, authenticated, ui_rpc_executor;
REVOKE ALL ON FUNCTION public.effective_settings_can_read_v1(UUID) FROM PUBLIC, anon, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.effective_settings_can_read_v1(UUID) TO authenticated;
REVOKE ALL ON FUNCTION public.resolve_effective_settings_v1(TEXT, UUID), public.resolve_effective_setting_v1(TEXT, UUID) FROM PUBLIC, anon, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.resolve_effective_settings_v1(TEXT, UUID), public.resolve_effective_setting_v1(TEXT, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.resolve_effective_settings_lineage_v1(UUID), public.upsert_effective_setting_v1(TEXT, UUID, JSONB, INTEGER, BOOLEAN, TEXT) TO service_role;

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES
  ('public', 'effective_settings_versions', TRUE, FALSE, TRUE, 'Append-only hierarchical settings versions with parent lock state.'),
  ('public', 'effective_settings', TRUE, TRUE, TRUE, 'Current hierarchical settings projection resolved through hierarchy closure.')
ON CONFLICT (table_schema, table_name) DO UPDATE
SET created_at_required = EXCLUDED.created_at_required,
    updated_at_required = EXCLUDED.updated_at_required,
    audit_enabled = EXCLUDED.audit_enabled,
    notes = EXCLUDED.notes,
    updated_at = now();

SELECT * FROM public.apply_table_contracts('public');
SELECT * FROM public.ensure_audit_triggers();
SELECT public.refresh_api_contract_views_v1();

COMMIT;
