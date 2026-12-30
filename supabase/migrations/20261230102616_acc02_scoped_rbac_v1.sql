-- ACC-01 part 2 and ACC-02: hierarchical scope-aware RBAC.
-- The existing RBAC assignment remains the write SSOT. Branch memberships are
-- exposed through the same role-key and scope contract for compatibility.
BEGIN;
SELECT pg_advisory_lock(hashtext('20261230102616_acc02_scoped_rbac_v1'));
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

ALTER TABLE public.rbac_user_role_assignments
  ADD COLUMN IF NOT EXISTS scope_node_id UUID;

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
   WHERE n.id = NEW.scope_node_id;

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
  ura.effective_from,
  ura.effective_to,
  ura.revoked_at,
  ura.metadata,
  'rbac_user_role_assignments'::TEXT AS source_table
FROM public.rbac_user_role_assignments ura
JOIN public.rbac_roles r ON r.id = ura.role_id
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
 AND hn.organization_id = b.organization_id;

COMMENT ON VIEW public.rbac_scoped_assignments_v1 IS
  'Canonical scoped RBAC read contract. role_key is shared by RBAC assignments and legacy branch memberships.';

CREATE OR REPLACE FUNCTION public.is_in_scope_v1(p_scope_node_id UUID, p_subject_user_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_subject UUID := COALESCE(p_subject_user_id, auth.uid());
  v_scope_org UUID;
BEGIN
  IF p_scope_node_id IS NULL OR v_subject IS NULL THEN
    RETURN FALSE;
  END IF;
  IF p_subject_user_id IS DISTINCT FROM auth.uid()
     AND NOT COALESCE(public.is_platform_user(), FALSE) THEN
    RETURN FALSE;
  END IF;
  IF COALESCE(public.is_platform_user(), FALSE) THEN
    RETURN TRUE;
  END IF;

  SELECT n.organization_id INTO v_scope_org
    FROM public.hierarchy_nodes n
   WHERE n.id = p_scope_node_id
     AND n.is_active
     AND n.node_type <> 'platform';
  IF v_scope_org IS NULL
     OR NOT public.organization_membership_is_active_v1(auth.uid(), v_scope_org) THEN
    RETURN FALSE;
  END IF;

  RETURN EXISTS (
    SELECT 1
      FROM public.hierarchy_closure c
      JOIN public.hierarchy_nodes u
        ON u.id = c.descendant_node_id
       AND u.node_type = 'user'
       AND u.source_table = 'users'
       AND u.source_id = v_subject
       AND u.organization_id = v_scope_org
       AND u.is_active
      JOIN public.organization_memberships m
        ON m.organization_id = u.organization_id
       AND m.user_id = v_subject
       AND m.is_active
       AND m.valid_from <= statement_timestamp()
       AND (m.valid_to IS NULL OR m.valid_to > statement_timestamp())
     WHERE c.ancestor_node_id = p_scope_node_id
       AND c.depth >= 0
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.is_in_scope_v1(p_scope_node_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.is_in_scope_v1(p_scope_node_id, auth.uid());
$function$;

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
       AND (a.scope_node_id IS NULL OR a.scope_node_id = p_scope_node_id
         OR EXISTS (
           SELECT 1 FROM public.hierarchy_closure c
            WHERE c.ancestor_node_id = a.scope_node_id
              AND c.descendant_node_id = p_scope_node_id
         ))
       AND a.role_key = r.key
       AND (a.effective_from IS NULL OR a.effective_from <= statement_timestamp())
       AND (a.effective_to IS NULL OR a.effective_to > statement_timestamp())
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
       AND (a.scope_node_id IS NULL OR a.scope_node_id = s.id
         OR EXISTS (
           SELECT 1
             FROM public.hierarchy_closure c
            WHERE c.ancestor_node_id = a.scope_node_id
              AND c.descendant_node_id = s.id
         ))
       AND (a.effective_from IS NULL OR a.effective_from <= statement_timestamp())
       AND (a.effective_to IS NULL OR a.effective_to > statement_timestamp())
  );
$function$;

-- Role assignment rows follow the same hierarchy boundary as branch rows.
DROP POLICY IF EXISTS rbac_user_role_assignments_select_policy ON public.rbac_user_role_assignments;
CREATE POLICY rbac_user_role_assignments_select_policy ON public.rbac_user_role_assignments
  FOR SELECT TO authenticated, ui_rpc_executor
  USING (
    public.is_platform_user()
    OR (
      public.organization_membership_is_active_v1(auth.uid(), organization_id)
      AND (scope_node_id IS NULL OR public.is_in_scope_v1(scope_node_id))
    )
  );

-- Hierarchical tenant isolation for legacy branch membership reads and writes.
DROP POLICY IF EXISTS branch_memberships_select_policy ON public.branch_memberships;
CREATE POLICY branch_memberships_select_policy ON public.branch_memberships
  FOR SELECT TO authenticated, ui_rpc_executor
  USING (
    public.ui_rpc_request_is_service_v1()
    OR public.is_platform_user()
    OR EXISTS (
      SELECT 1
        FROM public.hierarchy_nodes n
       WHERE n.source_table = 'branches'
         AND n.source_id = branch_memberships.branch_id
         AND public.is_in_scope_v1(n.id)
    )
  );

DROP POLICY IF EXISTS branch_memberships_write_policy ON public.branch_memberships;
CREATE POLICY branch_memberships_write_policy ON public.branch_memberships
  FOR ALL TO authenticated, ui_rpc_executor
  USING (
    public.ui_rpc_request_is_service_v1()
    OR (
      public.user_can_write()
      AND EXISTS (
        SELECT 1
          FROM public.hierarchy_nodes n
         WHERE n.source_table = 'branches'
           AND n.source_id = branch_memberships.branch_id
           AND public.is_in_scope_v1(n.id)
      )
    )
  )
  WITH CHECK (
    public.ui_rpc_request_is_service_v1()
    OR (
      public.user_can_write()
      AND EXISTS (
        SELECT 1
          FROM public.hierarchy_nodes n
         WHERE n.source_table = 'branches'
           AND n.source_id = branch_memberships.branch_id
           AND public.is_in_scope_v1(n.id)
      )
    )
  );

GRANT SELECT ON public.rbac_scoped_assignments_v1 TO authenticated, ui_rpc_executor;
GRANT ALL ON public.rbac_scoped_assignments_v1 TO service_role;

REVOKE ALL ON FUNCTION public.rbac_user_role_assignments_scope_validate_v1() FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
REVOKE ALL ON FUNCTION public.is_in_scope_v1(UUID), public.is_in_scope_v1(UUID, UUID), public.user_has_scoped_permission_v1(TEXT, UUID, UUID), public.user_has_scoped_role_v1(TEXT, UUID, UUID), public.user_has_permission_v1(TEXT, UUID, UUID) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.is_in_scope_v1(UUID), public.is_in_scope_v1(UUID, UUID), public.user_has_scoped_permission_v1(TEXT, UUID, UUID), public.user_has_scoped_role_v1(TEXT, UUID, UUID), public.user_has_permission_v1(TEXT, UUID, UUID) TO authenticated, service_role, ui_rpc_executor;

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'rbac_scoped_assignments_v1', FALSE, FALSE, FALSE, 'Canonical scoped RBAC role-key projection over RBAC assignments and branch memberships.')
ON CONFLICT (table_schema, table_name) DO UPDATE
SET notes = EXCLUDED.notes;

SELECT pg_advisory_unlock(hashtext('20261230102616_acc02_scoped_rbac_v1'));
COMMIT;
