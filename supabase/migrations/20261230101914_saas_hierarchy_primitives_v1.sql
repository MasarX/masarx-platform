-- Track 6 / ACC-01 part 1: multi-organization membership and hierarchy primitives.
-- The existing users.organization_id remains the compatibility default. These rows
-- make additional organization memberships and arbitrary configured hierarchy levels
-- explicit without changing existing shipment, branch, or client contracts.
BEGIN;
SELECT pg_advisory_lock(hashtext('20261230101914_saas_hierarchy_primitives_v1'));
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE TABLE public.organization_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  role_key TEXT NOT NULL DEFAULT 'member',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_to TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  updated_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT organization_memberships_role_ck CHECK (btrim(role_key) <> '' AND role_key = lower(role_key)),
  CONSTRAINT organization_memberships_valid_range_ck CHECK (valid_to IS NULL OR valid_to > valid_from),
  CONSTRAINT organization_memberships_metadata_object_ck CHECK (jsonb_typeof(metadata) = 'object'),
  CONSTRAINT organization_memberships_unique_user_org UNIQUE (organization_id, user_id)
);

CREATE INDEX organization_memberships_user_active_idx
  ON public.organization_memberships (user_id, is_active, valid_to);
CREATE INDEX organization_memberships_org_active_idx
  ON public.organization_memberships (organization_id, is_active, valid_to);
CREATE INDEX organization_memberships_creator_idx ON public.organization_memberships (created_by_user_id);
CREATE INDEX organization_memberships_updater_idx ON public.organization_memberships (updated_by_user_id);

CREATE OR REPLACE FUNCTION public.organization_memberships_set_audit_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN NEW.created_by_user_id := COALESCE(NEW.created_by_user_id, auth.uid()); END IF;
  NEW.updated_by_user_id := COALESCE(auth.uid(), NEW.updated_by_user_id, NEW.created_by_user_id);
  NEW.updated_at := now();
  RETURN NEW;
END;
$function$;
CREATE TRIGGER organization_memberships_set_audit BEFORE INSERT OR UPDATE ON public.organization_memberships
  FOR EACH ROW EXECUTE FUNCTION public.organization_memberships_set_audit_v1();

CREATE TABLE public.hierarchy_nodes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID REFERENCES public.organizations(id) ON DELETE CASCADE,
  node_type TEXT NOT NULL,
  -- A nullable organization in a composite FK would exempt the platform root.
  edge_scope TEXT GENERATED ALWAYS AS (node_type || ':' || COALESCE(organization_id::text, '')) STORED NOT NULL,
  node_key TEXT NOT NULL,
  label_en TEXT NOT NULL,
  label_ar TEXT NOT NULL,
  source_table TEXT,
  source_id UUID,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  updated_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT hierarchy_nodes_edge_scope_key UNIQUE (id, edge_scope),
  CONSTRAINT hierarchy_nodes_type_ck CHECK (node_type IN ('platform','org','region','hub','branch','site','warehouse','client','team','user')),
  CONSTRAINT hierarchy_nodes_key_ck CHECK (btrim(node_key) <> ''),
  CONSTRAINT hierarchy_nodes_label_en_ck CHECK (btrim(label_en) <> ''),
  CONSTRAINT hierarchy_nodes_label_ar_ck CHECK (btrim(label_ar) <> ''),
  CONSTRAINT hierarchy_nodes_metadata_object_ck CHECK (jsonb_typeof(metadata) = 'object'),
  CONSTRAINT hierarchy_nodes_platform_scope_ck CHECK ((node_type = 'platform') = (organization_id IS NULL)),
  CONSTRAINT hierarchy_nodes_source_pair_ck CHECK ((source_table IS NULL) = (source_id IS NULL))
);

CREATE UNIQUE INDEX hierarchy_nodes_org_type_key_idx
  ON public.hierarchy_nodes (organization_id, node_type, node_key)
  WHERE organization_id IS NOT NULL;
CREATE UNIQUE INDEX hierarchy_nodes_source_idx
  ON public.hierarchy_nodes (source_table, source_id, organization_id)
  WHERE source_id IS NOT NULL;
CREATE UNIQUE INDEX hierarchy_nodes_platform_idx
  ON public.hierarchy_nodes (node_type)
  WHERE node_type = 'platform';
CREATE INDEX hierarchy_nodes_org_type_idx ON public.hierarchy_nodes (organization_id, node_type, is_active);
CREATE INDEX hierarchy_nodes_creator_idx ON public.hierarchy_nodes (created_by_user_id);
CREATE INDEX hierarchy_nodes_updater_idx ON public.hierarchy_nodes (updated_by_user_id);

CREATE TABLE public.hierarchy_edges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_node_id UUID NOT NULL,
  child_node_id UUID NOT NULL,
  parent_scope TEXT NOT NULL,
  child_scope TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  updated_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT hierarchy_edges_parent_fk FOREIGN KEY (parent_node_id, parent_scope)
    REFERENCES public.hierarchy_nodes(id, edge_scope) ON DELETE CASCADE,
  CONSTRAINT hierarchy_edges_child_fk FOREIGN KEY (child_node_id, child_scope)
    REFERENCES public.hierarchy_nodes(id, edge_scope) ON DELETE CASCADE,
  CONSTRAINT hierarchy_edges_distinct_nodes_ck CHECK (parent_node_id <> child_node_id),
  CONSTRAINT hierarchy_edges_metadata_object_ck CHECK (jsonb_typeof(metadata) = 'object'),
  CONSTRAINT hierarchy_edges_unique_pair UNIQUE (parent_node_id, child_node_id)
);
CREATE INDEX hierarchy_edges_parent_idx ON public.hierarchy_edges (parent_node_id, parent_scope, is_active);
CREATE INDEX hierarchy_edges_child_idx ON public.hierarchy_edges (child_node_id, child_scope, is_active);
CREATE INDEX hierarchy_edges_creator_idx ON public.hierarchy_edges (created_by_user_id);
CREATE INDEX hierarchy_edges_updater_idx ON public.hierarchy_edges (updated_by_user_id);

CREATE TABLE public.hierarchy_closure (
  ancestor_node_id UUID NOT NULL REFERENCES public.hierarchy_nodes(id) ON DELETE CASCADE,
  descendant_node_id UUID NOT NULL REFERENCES public.hierarchy_nodes(id) ON DELETE CASCADE,
  depth INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (ancestor_node_id, descendant_node_id),
  CONSTRAINT hierarchy_closure_depth_ck CHECK (depth >= 0),
  CONSTRAINT hierarchy_closure_self_depth_ck CHECK ((ancestor_node_id = descendant_node_id) = (depth = 0))
);
CREATE INDEX hierarchy_closure_descendant_idx ON public.hierarchy_closure (descendant_node_id, depth);

CREATE OR REPLACE FUNCTION public.organization_membership_is_active_v1(p_user_id UUID, p_org_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, pg_temp
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.organization_memberships m
     WHERE m.user_id = p_user_id AND m.organization_id = p_org_id
       AND m.is_active AND m.valid_from <= statement_timestamp()
       AND (m.valid_to IS NULL OR m.valid_to > statement_timestamp())
  );
$function$;

CREATE OR REPLACE FUNCTION public.organization_membership_can_manage_v1(p_org_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
  SELECT COALESCE(public.is_platform_user(), FALSE) OR EXISTS (
    SELECT 1 FROM public.organization_memberships m
     WHERE m.user_id = auth.uid() AND m.organization_id = p_org_id
       AND m.is_active AND m.valid_from <= statement_timestamp()
       AND (m.valid_to IS NULL OR m.valid_to > statement_timestamp())
       AND m.role_key IN ('owner', 'org_admin', 'super_admin')
  );
$function$;

CREATE OR REPLACE FUNCTION public.hierarchy_node_validate_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_source_org UUID;
BEGIN
  -- Give a useful error for visible edges. The scope FKs also cover edges
  -- committed after a repeatable-read transaction took its snapshot.
  IF TG_OP = 'UPDATE' AND (NEW.organization_id IS DISTINCT FROM OLD.organization_id OR NEW.node_type <> OLD.node_type)
     AND EXISTS (SELECT 1 FROM public.hierarchy_edges WHERE parent_node_id = OLD.id OR child_node_id = OLD.id) THEN
    RAISE EXCEPTION 'detach hierarchy node before changing organization or type' USING ERRCODE = '23514';
  END IF;
  IF NEW.node_type = 'platform' THEN
    IF NEW.organization_id IS NOT NULL OR NEW.source_id IS NOT NULL THEN
      RAISE EXCEPTION 'platform hierarchy node cannot be tenant or source scoped' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.organization_id IS NULL THEN
    RAISE EXCEPTION 'hierarchy node % requires organization_id', NEW.node_type USING ERRCODE = '23502';
  END IF;
  IF NEW.source_table IS NOT NULL THEN
    IF NEW.source_table NOT IN ('organizations', 'branches', 'clients', 'users') THEN
      RAISE EXCEPTION 'unsupported hierarchy source table %', NEW.source_table USING ERRCODE = '23514';
    END IF;
    IF NEW.source_table = 'organizations' THEN
      SELECT o.id INTO v_source_org FROM public.organizations o WHERE o.id = NEW.source_id;
      IF NEW.node_type <> 'org' OR v_source_org IS NULL OR v_source_org IS DISTINCT FROM NEW.organization_id THEN
        RAISE EXCEPTION 'organization hierarchy source does not match node' USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.source_table = 'branches' THEN
      SELECT b.organization_id INTO v_source_org FROM public.branches b WHERE b.id = NEW.source_id;
      IF NEW.node_type <> 'branch' OR v_source_org IS NULL OR v_source_org IS DISTINCT FROM NEW.organization_id THEN
        RAISE EXCEPTION 'branch hierarchy source does not match node' USING ERRCODE = '23514';
      END IF;
    ELSIF NEW.source_table = 'clients' THEN
      SELECT c.organization_id INTO v_source_org FROM public.clients c WHERE c.id = NEW.source_id;
      IF NEW.node_type <> 'client' OR v_source_org IS NULL OR v_source_org IS DISTINCT FROM NEW.organization_id THEN
        RAISE EXCEPTION 'client hierarchy source does not match node' USING ERRCODE = '23514';
      END IF;
    ELSE
      SELECT u.organization_id INTO v_source_org FROM public.users u WHERE u.id = NEW.source_id;
      IF NEW.node_type <> 'user' OR v_source_org IS NULL
         OR (v_source_org IS DISTINCT FROM NEW.organization_id
             AND NOT public.organization_membership_is_active_v1(NEW.source_id, NEW.organization_id)) THEN
        RAISE EXCEPTION 'user hierarchy source does not match node' USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  IF TG_OP = 'INSERT' AND NEW.created_by_user_id IS NULL THEN NEW.created_by_user_id := auth.uid(); END IF;
  NEW.updated_by_user_id := COALESCE(auth.uid(), NEW.updated_by_user_id, NEW.created_by_user_id);
  NEW.updated_at := now();
  RETURN NEW;
END;
$function$;
CREATE TRIGGER hierarchy_nodes_validate BEFORE INSERT OR UPDATE ON public.hierarchy_nodes
  FOR EACH ROW EXECUTE FUNCTION public.hierarchy_node_validate_v1();

CREATE OR REPLACE FUNCTION public.hierarchy_rebuild_closure_v1()
RETURNS VOID LANGUAGE sql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
  DELETE FROM public.hierarchy_closure WHERE ancestor_node_id IS NOT NULL;
  INSERT INTO public.hierarchy_closure (ancestor_node_id, descendant_node_id, depth)
  SELECT n.id, n.id, 0 FROM public.hierarchy_nodes n;
  WITH RECURSIVE walk(ancestor_node_id, descendant_node_id, depth) AS (
    SELECT e.parent_node_id, e.child_node_id, 1
      FROM public.hierarchy_edges e WHERE e.is_active
    UNION
    SELECT w.ancestor_node_id, e.child_node_id, w.depth + 1
      FROM walk w JOIN public.hierarchy_edges e ON e.parent_node_id = w.descendant_node_id
       WHERE e.is_active AND w.depth < 100
  )
  INSERT INTO public.hierarchy_closure (ancestor_node_id, descendant_node_id, depth)
  SELECT ancestor_node_id, descendant_node_id, min(depth) FROM walk
   GROUP BY ancestor_node_id, descendant_node_id
  ON CONFLICT (ancestor_node_id, descendant_node_id) DO UPDATE SET depth = EXCLUDED.depth;
$function$;

CREATE OR REPLACE FUNCTION public.hierarchy_edge_validate_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_parent public.hierarchy_nodes; v_child public.hierarchy_nodes; v_node public.hierarchy_nodes;
BEGIN
  -- Lock both endpoints in UUID order, regardless of edge direction.
  FOR v_node IN
    SELECT * FROM public.hierarchy_nodes WHERE id IN (NEW.parent_node_id, NEW.child_node_id)
    ORDER BY id FOR KEY SHARE
  LOOP
    IF v_node.id = NEW.parent_node_id THEN v_parent := v_node; END IF;
    IF v_node.id = NEW.child_node_id THEN v_child := v_node; END IF;
  END LOOP;
  IF v_parent.id IS NULL OR v_child.id IS NULL THEN
    RAISE EXCEPTION 'missing hierarchy edge endpoint' USING ERRCODE = '23503';
  END IF;
  NEW.parent_scope := v_parent.edge_scope;
  NEW.child_scope := v_child.edge_scope;
  IF v_parent.organization_id IS DISTINCT FROM v_child.organization_id
     AND v_parent.node_type <> 'platform' THEN
    RAISE EXCEPTION 'hierarchy edge crosses organizations' USING ERRCODE = '42501';
  END IF;
  IF NOT (
    (v_parent.node_type = 'platform' AND v_child.node_type = 'org') OR
    (v_parent.node_type = 'org' AND v_child.node_type IN ('region','hub','branch','site','warehouse','client','team','user')) OR
    (v_parent.node_type = 'region' AND v_child.node_type IN ('hub','branch','site','warehouse','client','team','user')) OR
    (v_parent.node_type = 'hub' AND v_child.node_type IN ('branch','site','warehouse','client','team','user')) OR
    (v_parent.node_type = 'branch' AND v_child.node_type IN ('site','warehouse','client','team','user')) OR
    (v_parent.node_type = 'site' AND v_child.node_type IN ('warehouse','client','team','user')) OR
    (v_parent.node_type = 'warehouse' AND v_child.node_type IN ('client','team','user')) OR
    (v_parent.node_type = 'client' AND v_child.node_type IN ('team','user')) OR
    (v_parent.node_type = 'team' AND v_child.node_type = 'user')
  ) THEN RAISE EXCEPTION 'invalid hierarchy parent-child types: % -> %', v_parent.node_type, v_child.node_type USING ERRCODE = '23514'; END IF;
  IF EXISTS (SELECT 1 FROM public.hierarchy_closure c WHERE c.ancestor_node_id = NEW.child_node_id AND c.descendant_node_id = NEW.parent_node_id) THEN
    RAISE EXCEPTION 'hierarchy edge would create a cycle' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.created_by_user_id IS NULL THEN NEW.created_by_user_id := auth.uid(); END IF;
  NEW.updated_by_user_id := COALESCE(auth.uid(), NEW.updated_by_user_id, NEW.created_by_user_id);
  NEW.updated_at := now();
  RETURN NEW;
END;
$function$;
CREATE TRIGGER hierarchy_edges_validate BEFORE INSERT OR UPDATE ON public.hierarchy_edges
  FOR EACH ROW EXECUTE FUNCTION public.hierarchy_edge_validate_v1();

CREATE OR REPLACE FUNCTION public.hierarchy_edges_rebuild_closure_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
BEGIN
  PERFORM public.hierarchy_rebuild_closure_v1();
  RETURN NULL;
END;
$function$;
CREATE OR REPLACE FUNCTION public.is_in_scope_v1(p_scope_node_id UUID, p_subject_user_id UUID)
RETURNS BOOLEAN LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE v_subject UUID := COALESCE(p_subject_user_id, auth.uid());
BEGIN
  IF p_scope_node_id IS NULL OR v_subject IS NULL THEN RETURN FALSE; END IF;
  IF p_subject_user_id IS DISTINCT FROM auth.uid() AND NOT COALESCE(public.is_platform_user(), FALSE) THEN RETURN FALSE; END IF;
  IF COALESCE(public.is_platform_user(), FALSE) THEN RETURN TRUE; END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.hierarchy_closure c
    JOIN public.hierarchy_nodes u ON u.id = c.descendant_node_id
     AND u.node_type = 'user' AND u.source_table = 'users' AND u.source_id = v_subject
    WHERE c.ancestor_node_id = p_scope_node_id AND u.is_active
      AND public.organization_membership_is_active_v1(v_subject, u.organization_id)
  );
END;
$function$;
CREATE OR REPLACE FUNCTION public.is_in_scope_v1(p_scope_node_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, pg_temp
AS $function$ SELECT public.is_in_scope_v1(p_scope_node_id, auth.uid()); $function$;

-- Safe, idempotent compatibility backfill. Branch memberships take precedence for
-- a user's parent, while users without one remain directly under their organization.
INSERT INTO public.hierarchy_nodes (node_type, node_key, label_en, label_ar, metadata)
SELECT 'platform', 'platform', 'Platform', 'المنصة', jsonb_build_object('backfill', 'ACC-01')
WHERE NOT EXISTS (SELECT 1 FROM public.hierarchy_nodes WHERE node_type = 'platform');
INSERT INTO public.hierarchy_nodes (organization_id, node_type, node_key, label_en, label_ar, source_table, source_id, metadata)
SELECT o.id, 'org', o.slug, o.name, o.name, 'organizations', o.id, jsonb_build_object('backfill', 'users.organization_id')
  FROM public.organizations o ON CONFLICT DO NOTHING;
DO $backfill_branches$
BEGIN
  IF to_regclass('public.branches') IS NOT NULL THEN
    INSERT INTO public.hierarchy_nodes (organization_id, node_type, node_key, label_en, label_ar, source_table, source_id, metadata)
    SELECT b.organization_id, 'branch', b.code, b.name, b.name, 'branches', b.id, jsonb_build_object('backfill', 'branches')
      FROM public.branches b ON CONFLICT DO NOTHING;
  END IF;
END;
$backfill_branches$;
INSERT INTO public.organization_memberships (organization_id, user_id, role_key, metadata)
SELECT u.organization_id,
       u.id,
       CASE WHEN lower(u.user_type) IN ('ops_admin', 'super_admin', 'platform_admin') THEN 'org_admin'
            ELSE COALESCE(NULLIF(lower(u.user_type), ''), 'member') END,
       jsonb_build_object('backfill', 'users.organization_id')
  FROM public.users u
 WHERE u.organization_id IS NOT NULL
 ON CONFLICT (organization_id, user_id) DO NOTHING;
INSERT INTO public.hierarchy_nodes (organization_id, node_type, node_key, label_en, label_ar, source_table, source_id, metadata)
SELECT c.organization_id, 'client', c.slug, c.name, c.name, 'clients', c.id, jsonb_build_object('backfill', 'clients')
  FROM public.clients c ON CONFLICT DO NOTHING;
INSERT INTO public.hierarchy_nodes (organization_id, node_type, node_key, label_en, label_ar, source_table, source_id, metadata)
SELECT u.organization_id, 'user', u.id::text, COALESCE(NULLIF(u.full_name, ''), u.email), COALESCE(NULLIF(u.full_name, ''), u.email), 'users', u.id, jsonb_build_object('backfill', 'users.organization_id')
  FROM public.users u ON CONFLICT DO NOTHING;

INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id, metadata)
SELECT p.id, c.id, jsonb_build_object('backfill', 'platform_to_org')
  FROM public.hierarchy_nodes p CROSS JOIN public.hierarchy_nodes c
 WHERE p.node_type = 'platform' AND c.node_type = 'org' ON CONFLICT DO NOTHING;
INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id, metadata)
SELECT p.id, c.id, jsonb_build_object('backfill', 'org_to_branch_or_client')
  FROM public.hierarchy_nodes p JOIN public.hierarchy_nodes c ON c.organization_id = p.organization_id
 WHERE p.node_type = 'org' AND c.node_type IN ('branch','client') ON CONFLICT DO NOTHING;
DO $backfill_branch_memberships$
BEGIN
  IF to_regclass('public.branch_memberships') IS NOT NULL THEN
    INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id, metadata)
    SELECT bnode.id, unode.id, jsonb_build_object('backfill', 'branch_memberships')
      FROM public.branch_memberships bm
      JOIN public.hierarchy_nodes bnode ON bnode.source_table = 'branches' AND bnode.source_id = bm.branch_id
      JOIN public.hierarchy_nodes unode ON unode.source_table = 'users' AND unode.source_id = bm.user_id
                                    AND unode.organization_id = bnode.organization_id
     WHERE bm.is_active ON CONFLICT DO NOTHING;
  END IF;
END;
$backfill_branch_memberships$;
INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id, metadata)
SELECT onode.id, unode.id, jsonb_build_object('backfill', 'users.organization_id')
  FROM public.hierarchy_nodes onode JOIN public.hierarchy_nodes unode ON unode.organization_id = onode.organization_id
 WHERE onode.node_type = 'org' AND unode.node_type = 'user'
   AND NOT EXISTS (SELECT 1 FROM public.hierarchy_edges e WHERE e.child_node_id = unode.id AND e.is_active)
 ON CONFLICT DO NOTHING;
-- Rebuild once after the bulk load, then once per statement. A caller cannot defer revocation.
SELECT public.hierarchy_rebuild_closure_v1();
CREATE TRIGGER hierarchy_edges_rebuild_closure AFTER INSERT OR UPDATE OR DELETE ON public.hierarchy_edges
  FOR EACH STATEMENT EXECUTE FUNCTION public.hierarchy_edges_rebuild_closure_v1();
CREATE TRIGGER hierarchy_nodes_rebuild_closure AFTER INSERT ON public.hierarchy_nodes
  FOR EACH STATEMENT EXECUTE FUNCTION public.hierarchy_edges_rebuild_closure_v1();

ALTER TABLE public.organization_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hierarchy_nodes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hierarchy_edges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hierarchy_closure ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.organization_memberships, public.hierarchy_nodes, public.hierarchy_edges, public.hierarchy_closure FROM PUBLIC, anon, authenticated, ui_rpc_executor;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.organization_memberships, public.hierarchy_nodes, public.hierarchy_edges TO authenticated;
GRANT SELECT ON TABLE public.hierarchy_closure TO authenticated;
GRANT ALL ON TABLE public.organization_memberships, public.hierarchy_nodes, public.hierarchy_edges, public.hierarchy_closure TO service_role;

-- Policies follow the executor role contract. Only registered UI resources receive executor grants.
CREATE POLICY organization_memberships_service ON public.organization_memberships FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY organization_memberships_read ON public.organization_memberships FOR SELECT TO authenticated, ui_rpc_executor
  USING (user_id = (SELECT auth.uid()) OR public.organization_membership_can_manage_v1(organization_id));
CREATE POLICY organization_memberships_write ON public.organization_memberships FOR ALL TO authenticated, ui_rpc_executor
  USING (public.organization_membership_can_manage_v1(organization_id))
  WITH CHECK (public.organization_membership_can_manage_v1(organization_id));
CREATE POLICY hierarchy_nodes_service ON public.hierarchy_nodes FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY hierarchy_nodes_read ON public.hierarchy_nodes FOR SELECT TO authenticated, ui_rpc_executor
  USING (node_type = 'platform' OR public.is_in_scope_v1(id));
CREATE POLICY hierarchy_nodes_write ON public.hierarchy_nodes FOR ALL TO authenticated, ui_rpc_executor
  USING (organization_id IS NOT NULL AND public.organization_membership_can_manage_v1(organization_id))
  WITH CHECK (organization_id IS NOT NULL AND public.organization_membership_can_manage_v1(organization_id));
CREATE POLICY hierarchy_edges_service ON public.hierarchy_edges FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY hierarchy_edges_read ON public.hierarchy_edges FOR SELECT TO authenticated, ui_rpc_executor
  -- A common ancestor (including the platform root) grants no sibling access.
  USING (public.is_in_scope_v1(parent_node_id) AND public.is_in_scope_v1(child_node_id));
CREATE POLICY hierarchy_edges_write ON public.hierarchy_edges FOR ALL TO authenticated, ui_rpc_executor
  USING (EXISTS (SELECT 1 FROM public.hierarchy_nodes n WHERE n.id = parent_node_id AND n.organization_id IS NOT NULL AND public.organization_membership_can_manage_v1(n.organization_id)))
  WITH CHECK (EXISTS (SELECT 1 FROM public.hierarchy_nodes n WHERE n.id = parent_node_id AND n.organization_id IS NOT NULL AND public.organization_membership_can_manage_v1(n.organization_id)));
CREATE POLICY hierarchy_closure_service ON public.hierarchy_closure FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);
CREATE POLICY hierarchy_closure_read ON public.hierarchy_closure FOR SELECT TO authenticated, ui_rpc_executor
  USING (public.is_in_scope_v1(ancestor_node_id) AND public.is_in_scope_v1(descendant_node_id));

-- Legacy fixtures used both spellings. Simple views preserve those read/insert
-- contracts while the canonical storage remains organization_memberships.
CREATE VIEW public.user_org_membership WITH (security_invoker = true) AS
  SELECT id, organization_id, user_id, role_key AS role, is_active, valid_from, valid_to, metadata,
         created_by_user_id, updated_by_user_id, created_at, updated_at
    FROM public.organization_memberships;
CREATE VIEW public.organization_members WITH (security_invoker = true) AS SELECT * FROM public.user_org_membership;
REVOKE ALL ON public.user_org_membership, public.organization_members FROM PUBLIC, anon, authenticated, ui_rpc_executor;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_org_membership, public.organization_members TO authenticated;
GRANT ALL ON public.user_org_membership, public.organization_members TO service_role;

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES
  ('public', 'organization_memberships', TRUE, TRUE, TRUE, 'Multi-organization membership with validity and actor metadata.'),
  ('public', 'hierarchy_nodes', TRUE, TRUE, TRUE, 'Tenant hierarchy nodes; labels carry EN and AR copy.'),
  ('public', 'hierarchy_edges', TRUE, TRUE, TRUE, 'Validated parent-child hierarchy edges.'),
  ('public', 'hierarchy_closure', TRUE, FALSE, FALSE, 'Derived transitive hierarchy closure.'),
  ('public', 'user_org_membership', FALSE, FALSE, FALSE, 'Compatibility view over organization_memberships.'),
  ('public', 'organization_members', FALSE, FALSE, FALSE, 'Compatibility view over organization_memberships.')
ON CONFLICT (table_schema, table_name) DO NOTHING;

REVOKE ALL ON FUNCTION public.organization_memberships_set_audit_v1(), public.hierarchy_node_validate_v1(), public.hierarchy_rebuild_closure_v1(), public.hierarchy_edge_validate_v1(), public.hierarchy_edges_rebuild_closure_v1(),
  public.organization_membership_is_active_v1(UUID, UUID) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
REVOKE ALL ON FUNCTION public.organization_membership_can_manage_v1(UUID), public.is_in_scope_v1(UUID), public.is_in_scope_v1(UUID, UUID) FROM PUBLIC, anon, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.organization_membership_can_manage_v1(UUID), public.is_in_scope_v1(UUID), public.is_in_scope_v1(UUID, UUID) TO authenticated;

SELECT * FROM public.apply_table_contracts('public');
SELECT * FROM public.ensure_audit_triggers();
SELECT public.refresh_api_contract_views_v1();
SELECT pg_advisory_unlock(hashtext('20261230101914_saas_hierarchy_primitives_v1'));
COMMIT;
