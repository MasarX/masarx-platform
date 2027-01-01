-- ACC-01 part 2 and ACC-02: hierarchical scope-aware RBAC.
-- The existing RBAC assignment remains the write SSOT. Branch memberships are
-- exposed through the same role-key and scope contract for compatibility.
BEGIN;
SELECT pg_advisory_lock(hashtext('20261230102546_acc02_scoped_rbac_v1'));
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

ALTER TABLE public.rbac_user_role_assignments
  ADD COLUMN IF NOT EXISTS scope_node_id UUID,
  -- Install independently of ACC-04. Until its start trigger exists, use assigned_at.
  ADD COLUMN IF NOT EXISTS effective_from TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS effective_to TIMESTAMPTZ;

DO $guard$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.rbac_user_role_assignments'::regclass
      AND conname = 'rbac_user_role_assignments_scope_node_fk'
  ) THEN
    ALTER TABLE public.rbac_user_role_assignments
      ADD CONSTRAINT rbac_user_role_assignments_scope_node_fk
      FOREIGN KEY (scope_node_id) REFERENCES public.hierarchy_nodes(id) ON DELETE RESTRICT;
  END IF;
END;
$guard$;

CREATE INDEX IF NOT EXISTS idx_rbac_user_role_assignments_scope
  ON public.rbac_user_role_assignments (organization_id, scope_node_id, user_id)
  WHERE revoked_at IS NULL AND scope_node_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.rbac_user_role_assignments_scope_validate_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_scope_org UUID;
  v_scope_type TEXT;
BEGIN
  IF NEW.scope_node_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT n.organization_id, n.node_type
    INTO v_scope_org, v_scope_type
    FROM public.hierarchy_nodes n
   WHERE n.id = NEW.scope_node_id AND n.is_active;

  IF v_scope_org IS NULL OR v_scope_type = 'platform' THEN
    RAISE EXCEPTION 'rbac assignment scope must be an organization hierarchy node'
      USING ERRCODE = '23514';
  END IF;
  IF v_scope_org IS DISTINCT FROM NEW.organization_id THEN
    RAISE EXCEPTION 'rbac assignment scope organization does not match assignment organization'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_rbac_user_role_assignments_scope_validate_v1
  ON public.rbac_user_role_assignments;
CREATE TRIGGER trg_rbac_user_role_assignments_scope_validate_v1
  BEFORE INSERT OR UPDATE OF organization_id, scope_node_id
  ON public.rbac_user_role_assignments
  FOR EACH ROW
  EXECUTE FUNCTION public.rbac_user_role_assignments_scope_validate_v1();

-- One read contract for role keys and hierarchy scopes. The branch source is
-- retained for old writers and is intentionally marked as a compatibility row.
CREATE OR REPLACE VIEW public.rbac_scoped_assignments_v1
WITH (security_invoker = true)
AS
SELECT
  ura.id,
  ura.organization_id,
  ura.user_id,
  r.key AS role_key,
  ura.role_id,
  ura.scope_node_id,
  ura.assigned_at,
  COALESCE(ura.effective_from, ura.assigned_at) AS effective_from,
  ura.effective_to,
  ura.revoked_at,
  ura.metadata,
  'rbac_user_role_assignments'::TEXT AS source_table
FROM public.rbac_user_role_assignments ura
JOIN public.rbac_roles r ON r.id = ura.role_id AND r.organization_id = ura.organization_id AND r.is_active
UNION ALL
SELECT
  bm.id,
  b.organization_id,
  bm.user_id,
  bm.role_key,
  NULL::UUID,
  hn.id,
  bm.created_at,
  bm.effective_from,
  bm.effective_to,
  CASE WHEN bm.is_active THEN NULL::TIMESTAMPTZ ELSE COALESCE(bm.effective_to, bm.updated_at) END,
  COALESCE(bm.metadata, '{}'::jsonb),
  'branch_memberships'::TEXT AS source_table
FROM public.branch_memberships bm
JOIN public.branches b ON b.id = bm.branch_id
JOIN public.hierarchy_nodes hn
  ON hn.source_table = 'branches'
 AND hn.source_id = bm.branch_id
 AND hn.organization_id = b.organization_id AND hn.is_active;

COMMENT ON VIEW public.rbac_scoped_assignments_v1 IS
  'Canonical scoped RBAC read contract. role_key is shared by RBAC assignments and legacy branch memberships.';

-- An unscoped reader (including FieldOps after ACC-04) cannot prove a
-- descendant relationship. Only the scoped projection may supply node roles.
CREATE OR REPLACE VIEW public.rbac_effective_assignments_v1 WITH (security_invoker = true) AS
SELECT organization_id, user_id, role_id
  FROM public.rbac_user_role_assignments ura
 WHERE ura.scope_node_id IS NULL AND ura.revoked_at IS NULL
   AND COALESCE(ura.effective_from, ura.assigned_at) <= now()
   AND (ura.effective_to IS NULL OR ura.effective_to > now());

REVOKE ALL ON public.rbac_effective_assignments_v1 FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT SELECT ON public.rbac_effective_assignments_v1 TO postgres;

-- A tenant-level decision never consumes a node grant. Keep ACC-04's
-- transaction-time window semantics even when no expiry sweep is installed.
CREATE OR REPLACE FUNCTION public.user_has_permission_v1(
  p_permission_key TEXT,
  p_organization_id UUID DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_perm TEXT := lower(NULLIF(btrim(p_permission_key), ''));
  v_org UUID := COALESCE(p_organization_id, public.current_user_org_id());
  v_user UUID := auth.uid();
  v_claims JSONB;
BEGIN
  BEGIN
    v_claims := NULLIF(current_setting('request.jwt.claims', true), '')::jsonb;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN FALSE;
  END;
  IF btrim(v_claims->>'role') = 'service_role' OR public.is_platform_user() THEN
    RETURN TRUE;
  END IF;
  IF v_perm IS NULL OR v_user IS NULL OR v_org IS NULL
     OR v_org IS DISTINCT FROM public.current_user_org_id()
     OR public.capability_level_in_reach_v1(v_perm, 'tenant') IS NOT TRUE THEN
    RETURN FALSE;
  END IF;

  RETURN EXISTS (
    SELECT 1
      FROM public.rbac_effective_assignments_v1 ura
      JOIN public.rbac_roles r ON r.id = ura.role_id AND r.organization_id = v_org AND r.is_active
      JOIN public.rbac_role_permissions rp ON rp.role_id = r.id AND rp.organization_id = v_org
      JOIN public.lookup_values lv ON lv.id = rp.permission_id
      JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
     WHERE ura.organization_id = v_org
       AND ura.user_id = v_user
       AND ld.category = 'rbac_permission'
       AND lv.value = v_perm
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.user_has_permission_v1(TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_has_permission_v1(TEXT, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.user_has_scoped_permission_v1(
  p_permission_key TEXT,
  p_scope_node_id UUID,
  p_organization_id UUID DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_permission TEXT := lower(NULLIF(btrim(COALESCE(p_permission_key, '')), ''));
  v_user UUID := auth.uid();
  v_org UUID := p_organization_id;
  v_scope_org UUID;
BEGIN
  IF v_permission IS NULL OR v_user IS NULL THEN
    RETURN FALSE;
  END IF;
  IF COALESCE(public.is_platform_user(), FALSE) THEN
    RETURN TRUE;
  END IF;

  IF public.capability_level_in_reach_v1(v_permission, 'tenant') IS NOT TRUE THEN
    RETURN FALSE;
  END IF;
  IF p_scope_node_id IS NULL THEN
    v_org := COALESCE(v_org, public.current_user_org_id());
    SELECT n.id, n.organization_id
      INTO p_scope_node_id, v_scope_org
      FROM public.hierarchy_nodes n
     WHERE n.organization_id = v_org
       AND n.node_type = 'org'
       AND n.is_active
     ORDER BY n.created_at
     LIMIT 1;
  ELSE
    SELECT n.organization_id INTO v_scope_org
      FROM public.hierarchy_nodes n
     WHERE n.id = p_scope_node_id
       AND n.node_type <> 'platform'
       AND n.is_active;
  END IF;
  IF v_scope_org IS NULL THEN
    RETURN FALSE;
  END IF;
  v_org := COALESCE(v_org, v_scope_org);
  IF v_org IS DISTINCT FROM v_scope_org
     OR NOT public.organization_membership_is_active_v1(v_user, v_org)
     OR NOT public.is_in_scope_v1(p_scope_node_id, v_user) THEN
    RETURN FALSE;
  END IF;

  RETURN EXISTS (
    SELECT 1
      FROM public.rbac_scoped_assignments_v1 a
      JOIN public.rbac_roles r
        ON r.organization_id = v_org
       AND r.key = a.role_key
       AND r.is_active
      JOIN public.rbac_role_permissions rp
        ON rp.role_id = r.id
       AND rp.organization_id = v_org
      JOIN public.lookup_values lv ON lv.id = rp.permission_id
      JOIN public.lookup_definitions ld
        ON ld.id = lv.lookup_definition_id
       AND ld.category = 'rbac_permission'
     WHERE a.organization_id = v_org
       AND a.user_id = v_user
       AND a.revoked_at IS NULL
       AND (a.scope_node_id IS NULL OR EXISTS (
           SELECT 1 FROM public.hierarchy_closure c
           JOIN public.hierarchy_nodes origin ON origin.id = c.ancestor_node_id
             AND origin.organization_id = v_org AND origin.is_active
            WHERE c.ancestor_node_id = a.scope_node_id
              AND c.descendant_node_id = p_scope_node_id
         ))
       AND a.effective_from <= now()
       AND (a.effective_to IS NULL OR a.effective_to > now())
       AND lv.value = v_permission
  );
END;
$function$;

-- Preserve the existing organization-wide predicate while offering an explicit
-- scoped overload for callers that already use the canonical permission helper.
CREATE OR REPLACE FUNCTION public.user_has_permission_v1(
  p_permission_key TEXT,
  p_organization_id UUID,
  p_scope_node_id UUID
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.user_has_scoped_permission_v1(p_permission_key, p_scope_node_id, p_organization_id);
$function$;

-- Role keys are resolved from the canonical RBAC projection, including branch compatibility rows.
CREATE OR REPLACE FUNCTION public.user_has_scoped_role_v1(
  p_role_key TEXT,
  p_scope_node_id UUID,
  p_user_id UUID DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
  WITH requested_scope AS (
    SELECT n.id, n.organization_id
      FROM public.hierarchy_nodes n
     WHERE n.id = p_scope_node_id
       AND n.organization_id IS NOT NULL
       AND n.node_type <> 'platform'
       AND n.is_active
  ),
  authorized_scope AS (
    SELECT s.id, s.organization_id
      FROM requested_scope s
     WHERE (p_user_id IS NULL OR p_user_id = auth.uid()
            OR COALESCE(public.is_platform_user(), FALSE))
       AND (
         COALESCE(public.is_platform_user(), FALSE)
         OR (
           public.organization_membership_is_active_v1(auth.uid(), s.organization_id)
           AND public.is_in_scope_v1(s.id, auth.uid())
         )
       )
  )
  SELECT EXISTS (
    SELECT 1
      FROM authorized_scope s
      JOIN public.rbac_scoped_assignments_v1 a
        ON a.organization_id = s.organization_id
       AND a.role_key = lower(NULLIF(btrim(p_role_key), ''))
       AND a.user_id = COALESCE(p_user_id, auth.uid())
     WHERE a.revoked_at IS NULL
       AND EXISTS (
         SELECT 1
           FROM public.organization_memberships subject_membership
          WHERE subject_membership.organization_id = s.organization_id
            AND subject_membership.user_id = a.user_id
            AND subject_membership.is_active
            AND subject_membership.valid_from <= statement_timestamp()
            AND (subject_membership.valid_to IS NULL
                 OR subject_membership.valid_to > statement_timestamp())
       )
       AND (a.scope_node_id IS NULL OR EXISTS (
           SELECT 1
             FROM public.hierarchy_closure c
             JOIN public.hierarchy_nodes origin ON origin.id = c.ancestor_node_id
               AND origin.organization_id = s.organization_id AND origin.is_active
            WHERE c.ancestor_node_id = a.scope_node_id
              AND c.descendant_node_id = s.id
         ))
       AND a.effective_from <= now()
       AND (a.effective_to IS NULL OR a.effective_to > now())
  );
$function$;

-- RLS also runs as the UI executor, which has no direct auth or hierarchy
-- access. Bind membership to the caller inside these narrow predicates.
CREATE FUNCTION public.rbac_assignment_visible_v1(p_org UUID, p_node UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
  SELECT public.current_user_scope_type() = 'tenant'
    AND public.organization_membership_is_active_v1(auth.uid(), p_org)
    AND (p_node IS NULL OR EXISTS (
      SELECT 1 FROM public.hierarchy_nodes n
       WHERE n.id = p_node AND n.organization_id = p_org AND n.is_active
         AND public.is_in_scope_v1(n.id)
    ));
$function$;

CREATE FUNCTION public.rbac_branch_visible_v1(p_branch UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.hierarchy_nodes n
      JOIN public.branches b ON b.id = n.source_id AND b.organization_id = n.organization_id
     WHERE n.source_table = 'branches' AND n.source_id = p_branch AND n.is_active
       AND public.is_in_scope_v1(n.id)
  );
$function$;

ALTER POLICY rbac_user_role_assignments_select_policy ON public.rbac_user_role_assignments
  USING ((SELECT public.is_platform_user()) OR public.rbac_assignment_visible_v1(organization_id, scope_node_id));

ALTER POLICY branch_memberships_select_policy ON public.branch_memberships
  USING ((SELECT public.is_platform_user()) OR public.rbac_branch_visible_v1(branch_id));

-- FOR ALL applies USING to reads too. Keep the existing write capability
-- requirement and check both the old and new branch on reassignment.
ALTER POLICY branch_memberships_write_policy ON public.branch_memberships
  USING (
    (SELECT public.user_can_write())
    AND (SELECT public.user_has_permission_v1('agreements.write', public.current_user_org_id()))
    AND ((SELECT public.is_platform_user()) OR public.rbac_branch_visible_v1(branch_id))
  )
  WITH CHECK (
    (SELECT public.user_can_write())
    AND (SELECT public.user_has_permission_v1('agreements.write', public.current_user_org_id()))
    AND ((SELECT public.is_platform_user()) OR public.rbac_branch_visible_v1(branch_id))
  );

REVOKE ALL ON public.rbac_scoped_assignments_v1 FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT SELECT ON public.rbac_scoped_assignments_v1 TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.rbac_user_role_assignments_scope_validate_v1() FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
REVOKE ALL ON FUNCTION public.user_has_scoped_permission_v1(TEXT, UUID, UUID), public.user_has_scoped_role_v1(TEXT, UUID, UUID),
  public.user_has_permission_v1(TEXT, UUID, UUID), public.rbac_assignment_visible_v1(UUID, UUID), public.rbac_branch_visible_v1(UUID)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.user_has_scoped_permission_v1(TEXT, UUID, UUID), public.user_has_scoped_role_v1(TEXT, UUID, UUID),
  public.user_has_permission_v1(TEXT, UUID, UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rbac_assignment_visible_v1(UUID, UUID), public.rbac_branch_visible_v1(UUID)
  TO authenticated, ui_rpc_executor;

-- The executor plan follows policy dependencies and resolves named calls
-- by function name. Only the policy helpers and the new overload may be added.
DO $receipt$
DECLARE
  prior_seal TEXT;
  digest TEXT;
  prior_after JSONB;
  live_plan JSONB;
  added JSONB;
  permitted OID[] := ARRAY[
    'public.rbac_assignment_visible_v1(uuid,uuid)'::regprocedure::oid,
    'public.rbac_branch_visible_v1(uuid)'::regprocedure::oid,
    'public.user_has_permission_v1(text,uuid,uuid)'::regprocedure::oid
  ];
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid = 'public.marketplace_review_readback_state_v1'::regclass)
      IS DISTINCT FROM current_user::regrole::oid THEN
    RAISE EXCEPTION 'Executor receipt owner mismatch' USING ERRCODE = '42501';
  END IF;
  prior_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  IF digest IS NULL OR prior_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || digest THEN
    RAISE EXCEPTION 'Executor receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT prior_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name),
         jsonb_agg(to_jsonb(p) ORDER BY object_id) FILTER (
           WHERE object_kind = 'function' AND privilege = 'EXECUTE' AND object_id = ANY(permitted))
    INTO live_plan, added FROM public.ui_rpc_executor_privilege_plan_v1() p;
  IF NOT EXISTS (SELECT FROM jsonb_array_elements(added) e WHERE (e->>'object_id')::oid = permitted[1])
     OR NOT EXISTS (SELECT FROM jsonb_array_elements(added) e WHERE (e->>'object_id')::oid = permitted[2])
     OR live_plan IS DISTINCT FROM (
       SELECT jsonb_agg(e ORDER BY e->>'object_kind', (e->>'object_id')::oid, e->>'privilege', e->>'column_name')
         FROM jsonb_array_elements(prior_after || added) e
     ) THEN
    RAISE EXCEPTION 'Unexpected scoped RBAC executor plan delta';
  END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(added) e WHERE (e->>'object_id')::oid = permitted[3]) THEN
    GRANT EXECUTE ON FUNCTION public.user_has_permission_v1(TEXT, UUID, UUID) TO ui_rpc_executor;
  END IF;
  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
    VALUES ('scoped_rbac_extension_v1', jsonb_build_object('predecessor_seal', prior_seal, 'added', added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(e ORDER BY e->>'object_kind', (e->>'object_id')::oid, e->>'privilege', e->>'column_name')
      FROM jsonb_array_elements(value || added) e
  ) WHERE key IN ('plan_before', 'plan_after');
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
                 'marketplace_review_readback_state_v1:sha256:' || digest);
END;
$receipt$;

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'rbac_scoped_assignments_v1', FALSE, FALSE, FALSE, 'Canonical scoped RBAC role-key projection over RBAC assignments and branch memberships.')
ON CONFLICT (table_schema, table_name) DO UPDATE
SET notes = EXCLUDED.notes;

SELECT pg_advisory_unlock(hashtext('20261230102546_acc02_scoped_rbac_v1'));
COMMIT;
