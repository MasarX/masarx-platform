-- ACC-04 JIT access windows.
-- Add time-bounded role assignments without rewriting the assignment history.

BEGIN;

SELECT pg_advisory_xact_lock(hashtext('20261230101924_acc04_jit_access_windows_v1'));
SET LOCAL search_path TO public, extensions, pg_temp;

ALTER TABLE public.rbac_user_role_assignments
  ADD COLUMN IF NOT EXISTS effective_from TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS effective_to TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS scope_node_id UUID,
  -- Removed only when the hierarchy FK and tenant validation are installed.
  ADD CONSTRAINT rbac_user_role_assignments_unscoped_ck CHECK (scope_node_id IS NULL);

UPDATE public.rbac_user_role_assignments
   SET effective_from = assigned_at
 WHERE effective_from IS NULL;

ALTER TABLE public.rbac_user_role_assignments
  ALTER COLUMN effective_from SET NOT NULL;

CREATE OR REPLACE FUNCTION public.rbac_user_role_assignments_set_effective_from_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF NEW.effective_from IS NULL THEN
    NEW.effective_from := COALESCE(NEW.assigned_at, now());
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_rbac_user_role_assignments_set_effective_from_v1
  ON public.rbac_user_role_assignments;
CREATE TRIGGER trg_rbac_user_role_assignments_set_effective_from_v1
  BEFORE INSERT OR UPDATE OF assigned_at, effective_from ON public.rbac_user_role_assignments
  FOR EACH ROW
  EXECUTE FUNCTION public.rbac_user_role_assignments_set_effective_from_v1();

REVOKE ALL ON FUNCTION public.rbac_user_role_assignments_set_effective_from_v1() FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE public.rbac_user_role_assignments
  DROP CONSTRAINT IF EXISTS rbac_user_role_assignments_effective_range_ck;
ALTER TABLE public.rbac_user_role_assignments
  ADD CONSTRAINT rbac_user_role_assignments_effective_range_ck
  CHECK (effective_to IS NULL OR effective_to > effective_from);

CREATE INDEX IF NOT EXISTS idx_rbac_user_role_assignments_expiry
  ON public.rbac_user_role_assignments (effective_to)
  WHERE revoked_at IS NULL AND effective_to IS NOT NULL;

-- Permission checks and FieldOps must agree even before the expiry sweep.
-- Only internal callers can read this projection. Each reader still binds the
-- organization, user and role to its own request and permission checks.
CREATE VIEW public.rbac_effective_assignments_v1 WITH (security_invoker = true) AS
SELECT organization_id, user_id, role_id
FROM public.rbac_user_role_assignments
WHERE scope_node_id IS NULL AND revoked_at IS NULL AND effective_from <= now()
  AND (effective_to IS NULL OR effective_to > now());

REVOKE ALL ON public.rbac_effective_assignments_v1 FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.rbac_effective_assignments_v1 TO postgres;

CREATE OR REPLACE FUNCTION public.user_has_permission_v1(
  p_permission_key TEXT,
  p_organization_id UUID DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_perm TEXT := lower(NULLIF(btrim(COALESCE(p_permission_key, '')), ''));
  v_org UUID := COALESCE(p_organization_id, public.current_user_org_id());
  v_user UUID := auth.uid();
  v_claims JSONB := NULL;
  v_role TEXT := NULL;
  v_exists BOOLEAN := FALSE;
BEGIN
  BEGIN
    v_claims := current_setting('request.jwt.claims', true)::jsonb;
  EXCEPTION WHEN others THEN
    v_claims := NULL;
  END;
  v_role := NULLIF(btrim(COALESCE(v_claims->>'role', '')), '');

  IF v_role IS NOT DISTINCT FROM 'service_role' THEN
    RETURN TRUE;
  END IF;

  IF COALESCE(public.is_platform_user(), FALSE) IS TRUE THEN
    RETURN TRUE;
  END IF;

  IF v_perm IS NULL OR v_user IS NULL OR v_org IS NULL
     OR v_org IS DISTINCT FROM public.current_user_org_id()
     OR NOT public.capability_level_in_reach_v1(v_perm, 'tenant') THEN
    RETURN FALSE;
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM public.rbac_effective_assignments_v1 ura
      JOIN public.rbac_roles r ON r.id = ura.role_id
      JOIN public.rbac_role_permissions rp ON rp.role_id = r.id
      JOIN public.lookup_values lv ON lv.id = rp.permission_id
      JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
     WHERE ura.organization_id = v_org
       AND ura.user_id = v_user
       AND r.organization_id = v_org
       AND r.is_active = TRUE
       AND rp.organization_id = v_org
       AND ld.category = 'rbac_permission'
       AND lv.value = v_perm
  ) INTO v_exists;

  RETURN v_exists;
END;
$function$;

REVOKE ALL ON FUNCTION public.user_has_permission_v1(TEXT, UUID) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.user_has_permission_v1(TEXT, UUID) TO authenticated, service_role;

COMMENT ON FUNCTION public.user_has_permission_v1(TEXT, UUID)
  IS 'RBAC predicate with tenant isolation, revocation, and effective access-window enforcement.';

CREATE OR REPLACE FUNCTION public.fieldops_outbox_device_eligible_v1(p_device_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, pg_temp
AS $function$
  SELECT public.current_user_scope_type() = 'tenant' AND EXISTS (
    SELECT 1
    FROM public.user_devices d
    JOIN public.users u
      ON u.id = d.user_id AND u.organization_id = d.organization_id AND u.status = 'active'
    JOIN public.rbac_effective_assignments_v1 a
      ON a.organization_id = d.organization_id AND a.user_id = d.user_id
    JOIN public.rbac_roles r ON r.id = a.role_id AND r.organization_id = a.organization_id AND r.is_active
    WHERE d.id = p_device_id
      AND d.organization_id = public.current_user_org_id()
      AND d.user_id = auth.uid()
      AND d.revoked_at IS NULL
      AND (d.active_role_id IS NULL OR d.active_role_id = r.id)
      AND lower(COALESCE(NULLIF(r.metadata->>'mobile_v2_role', ''), r.key)) IN ('driver', 'rider')
      AND (NOT (auth.jwt() ? 'organization_id') OR lower(auth.jwt()->>'organization_id') = d.organization_id::TEXT)
  );
$function$;
REVOKE ALL ON FUNCTION public.fieldops_outbox_device_eligible_v1(UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_outbox_device_eligible_v1(UUID) TO postgres;

-- The same role must supply the permission and the active membership at this branch.
CREATE OR REPLACE FUNCTION public.fieldops_hub_pickup_branches_v1(p_org uuid, p_permission text, p_user_id uuid)
RETURNS SETOF uuid LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT DISTINCT b.id
  FROM public.users u
  JOIN public.organizations o ON o.id = u.organization_id
    AND lower(COALESCE(o.billing_status, 'active')) <> 'suspended'
  JOIN public.rbac_effective_assignments_v1 a ON a.user_id = u.id AND a.organization_id = p_org
  JOIN public.rbac_roles r ON r.id = a.role_id AND r.organization_id = p_org AND r.is_active
  JOIN public.rbac_role_permissions rp ON rp.role_id = r.id AND rp.organization_id = p_org
  JOIN public.lookup_values p ON p.id = rp.permission_id AND p.value = p_permission AND p.status = 'active'
  JOIN public.lookup_definitions d ON d.id = p.lookup_definition_id AND d.category = 'rbac_permission'
  JOIN public.branch_memberships bm ON bm.user_id = u.id AND bm.role_key = r.key AND bm.is_active
    AND bm.effective_from <= statement_timestamp() AND (bm.effective_to IS NULL OR bm.effective_to > statement_timestamp())
  JOIN public.branches b ON b.id = bm.branch_id AND b.organization_id = p_org AND b.is_active
  WHERE u.id = p_user_id AND u.organization_id = p_org AND u.status = 'active'
    AND u.access_scope_type = 'tenant' AND COALESCE(u.access_scope_id, u.organization_id) = p_org
    AND u.user_type NOT IN ('driver', 'rider', 'customer', 'client_admin', 'client_user', 'sender_admin', 'sender_user')
    AND COALESCE(r.metadata->>'mobile_v2_role', r.key) NOT IN ('driver', 'rider', 'customer')
    AND (p_user_id IS DISTINCT FROM auth.uid() OR NOT COALESCE(auth.jwt() ? 'organization_id', false)
      OR lower(auth.jwt()->>'organization_id') = p_org::text);
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_branches_v1(uuid, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_branches_v1(uuid, text, uuid) TO postgres;

-- Return the held roles that grant all of the screen's permissions. With no
-- saved selection, the caller may use their sole eligible mobile persona.
CREATE OR REPLACE FUNCTION public.fieldops_read_role_ids_v1(
  p_org UUID,
  p_role TEXT,
  p_permissions TEXT[]
)
RETURNS UUID[]
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_saved_role TEXT;
  v_sole_role TEXT;
  v_held_role_ids UUID[];
BEGIN
  IF v_user_id IS NULL OR p_org IS NULL
     OR p_org IS DISTINCT FROM public.current_user_org_id()
     OR p_org IS DISTINCT FROM public.current_user_scope_id()
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR (auth.jwt() ? 'organization_id'
         AND (
           jsonb_typeof(auth.jwt()->'organization_id') IS DISTINCT FROM 'string'
           OR lower(btrim(auth.jwt()->>'organization_id')) IS DISTINCT FROM p_org::text
         )) THEN
    RAISE EXCEPTION 'FieldOps screen read requires tenant access' USING ERRCODE = '42501';
  END IF;

  IF p_permissions IS NULL OR cardinality(p_permissions) = 0 THEN
    RETURN ARRAY[]::UUID[];
  END IF;

  SELECT lower(btrim(active_role.role_key)) INTO v_saved_role
  FROM public.mobile_v2_active_role active_role
  WHERE active_role.user_id = v_user_id AND active_role.organization_id = p_org;

  WITH held AS (
    -- Match auth_get_active_role_v1 and auth_set_active_role_v1. Only an
    -- absent or empty alias falls back to the key. Stored spaces matter.
    SELECT r.id, lower(COALESCE(NULLIF(r.metadata->>'mobile_v2_role', ''), r.key)) AS persona
    FROM public.rbac_effective_assignments_v1 a
    JOIN public.rbac_roles r ON r.id = a.role_id AND r.organization_id = a.organization_id
    WHERE a.user_id = v_user_id AND a.organization_id = p_org AND r.is_active
  )
  SELECT array_agg(id) FILTER (WHERE persona = p_role),
         CASE WHEN count(DISTINCT persona) = 1 THEN min(persona) END
  INTO v_held_role_ids, v_sole_role
  FROM held
  -- Use the personas offered by auth_get_active_role_v1. Console roles
  -- such as dispatcher cannot be selected in the FieldOps role switcher.
  WHERE persona IN ('driver', 'loader', 'rider', 'supervisor');

  IF v_held_role_ids IS NULL OR COALESCE(v_saved_role, v_sole_role) IS DISTINCT FROM p_role THEN
    RAISE EXCEPTION 'FieldOps screen read requires an authorized active role' USING ERRCODE = '42501';
  END IF;

  RETURN ARRAY(
    SELECT rp.role_id
    FROM public.rbac_role_permissions rp
    JOIN public.lookup_values permission ON permission.id = rp.permission_id
      AND permission.organization_id IS NULL AND permission.value = ANY(p_permissions)
      AND permission.status = 'active'
      AND (permission.effective_from IS NULL OR permission.effective_from <= now())
      AND (permission.effective_until IS NULL OR permission.effective_until > now())
    JOIN public.lookup_definitions definition ON definition.id = permission.lookup_definition_id
      AND definition.category = 'rbac_permission'
    WHERE rp.organization_id = p_org AND rp.role_id = ANY(v_held_role_ids)
    GROUP BY rp.role_id
    HAVING count(DISTINCT permission.value) = (
      SELECT count(DISTINCT req_perm) FROM unnest(p_permissions) AS req_perm
    )
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.fieldops_read_role_ids_v1(UUID, TEXT, TEXT[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_read_role_ids_v1(UUID, TEXT, TEXT[]) TO postgres;

-- Share warehouse membership and permission checks with the manifest readers.
CREATE OR REPLACE FUNCTION public.warehouse_manifest_branch_ids_v1(
  p_permission_key TEXT,
  p_role_ids UUID[]
)
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT b.id
  FROM public.branches b
  WHERE b.is_active
    AND b.organization_id = public.current_user_org_id()
    AND b.organization_id = public.current_user_scope_id()
    AND public.current_user_scope_type() = 'tenant'
    AND (
      (NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb ? 'organization_id') IS NOT TRUE
      OR (
        jsonb_typeof(NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb->'organization_id') = 'string'
        AND lower(btrim(NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb->>'organization_id')) = b.organization_id::text
      )
    )
    AND EXISTS (
      SELECT 1
      FROM public.rbac_effective_assignments_v1 a
      JOIN public.rbac_roles r ON r.id = a.role_id AND r.organization_id = a.organization_id AND r.is_active
      JOIN public.rbac_role_permissions rp ON rp.role_id = r.id AND rp.organization_id = a.organization_id
      JOIN public.lookup_values permission ON permission.id = rp.permission_id
        AND permission.organization_id IS NULL AND permission.value = p_permission_key
        AND permission.status = 'active'
        AND (permission.effective_from IS NULL OR permission.effective_from <= now())
        AND (permission.effective_until IS NULL OR permission.effective_until > now())
      JOIN public.lookup_definitions definition ON definition.id = permission.lookup_definition_id
        AND definition.category = 'rbac_permission'
      JOIN public.branch_memberships bm ON bm.branch_id = b.id AND bm.user_id = a.user_id AND bm.role_key = r.key
      WHERE a.organization_id = b.organization_id AND a.user_id = auth.uid()
        AND (p_role_ids IS NULL OR a.role_id = ANY(p_role_ids))
        AND bm.is_active AND bm.effective_from <= now()
        AND (bm.effective_to IS NULL OR bm.effective_to > now())
    );
$function$;
REVOKE ALL ON FUNCTION public.warehouse_manifest_branch_ids_v1(TEXT, UUID[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.warehouse_manifest_branch_ids_v1(TEXT, UUID[]) TO postgres;

CREATE OR REPLACE FUNCTION public.fieldops_route_read_role_v1(
  p_active_role TEXT,
  p_organization_id UUID,
  p_loader_read_resource TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_role TEXT := lower(btrim(COALESCE(p_active_role, 'driver')));
BEGIN
  IF v_user_id IS NULL
     OR p_organization_id IS NULL
     OR p_organization_id IS DISTINCT FROM public.current_user_org_id()
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR (auth.jwt() ? 'organization_id'
         AND lower(auth.jwt()->>'organization_id') IS DISTINCT FROM p_organization_id::text) THEN
    RAISE EXCEPTION 'FieldOps route read requires tenant access' USING ERRCODE = '42501';
  END IF;

  -- A driver or rider view can only read runs assigned to the caller.
  IF v_role IN ('driver', 'rider') THEN
    RETURN v_role;
  END IF;

  IF v_role NOT IN ('loader', 'supervisor', 'dispatcher')
     OR NOT EXISTS (
       SELECT 1
       FROM public.mobile_v2_active_role active_role
       JOIN public.rbac_effective_assignments_v1 assignment
         ON assignment.user_id = active_role.user_id
        AND assignment.organization_id = active_role.organization_id
       JOIN public.rbac_roles role
         ON role.id = assignment.role_id
        AND role.organization_id = assignment.organization_id
        AND role.is_active
       WHERE active_role.user_id = v_user_id
         AND active_role.organization_id = p_organization_id
         AND active_role.role_key = v_role
         AND lower(COALESCE(NULLIF(role.metadata->>'mobile_v2_role', ''), role.key)) = v_role
     )
     OR NOT COALESCE(CASE WHEN v_role = 'loader' AND p_loader_read_resource = 'tasks'
       THEN public.user_has_permission_v1('tasks.read', p_organization_id)
       ELSE public.user_has_resource_capability_v1('routes', 'read', 'tenant', p_organization_id)
     END, FALSE) THEN
    RAISE EXCEPTION 'FieldOps route read requires an authorized active role' USING ERRCODE = '42501';
  END IF;

  RETURN v_role;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.fieldops_route_read_role_v1(TEXT, UUID, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_route_read_role_v1(TEXT, UUID, TEXT) TO postgres;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_supervisor_queue_v1(
  p_active_role TEXT DEFAULT 'supervisor', p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID := public.current_user_org_id();
  v_queue JSONB;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_supervisor_queue_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL THEN
    RETURN jsonb_build_object('supervisor_name', NULL, 'queue', '[]'::jsonb, 'active_id', NULL, 'can_decide', FALSE);
  END IF;
  IF public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR NOT EXISTS (
       SELECT 1 FROM public.rbac_effective_assignments_v1 a
       JOIN public.rbac_roles r ON r.id = a.role_id AND r.organization_id = a.organization_id AND r.is_active
       WHERE a.user_id = v_user_id AND a.organization_id = v_org
         AND lower(COALESCE(NULLIF(r.metadata->>'mobile_v2_role', ''), r.key)) = 'supervisor'
     )
     OR NOT COALESCE(public.user_has_resource_capability_v1('routes', 'read', 'tenant', v_org), FALSE) THEN
    RAISE EXCEPTION 'FieldOps supervisor queue requires an authorized tenant supervisor' USING ERRCODE = '42501';
  END IF;

  WITH approvals AS (
    SELECT 'run:' || rr.id::text AS item_id, 'route_change' AS kind, rr.driver_user_id AS driver_id,
           'RUN-' || substr(rr.id::text, 1, 8) AS ref, COALESCE(rr.updated_at, rr.created_at) AS at_ts,
           concat_ws(' · ', 'Route run awaiting review', NULLIF(rr.status, ''), rr.planned_date::text) AS detail,
           'route_run' AS resource_type, rr.id AS resource_id
    FROM public.route_runs rr
    WHERE rr.organization_id = v_org AND rr.status IN ('pending_review', 'requires_review', 'awaiting_approval')
    UNION ALL
    SELECT 'incident:' || inc.id::text, 'incident', inc.reported_by_user_id,
           'INC-' || substr(inc.id::text, 1, 8), inc.created_at,
           concat_ws(' · ', NULLIF(inc.type_id, ''), 'severity ' || COALESCE(inc.severity, 'low'),
                     NULLIF(btrim(COALESCE(inc.statement, '')), '')),
           'fieldops_incident', inc.id
    FROM public.fieldops_v2_incidents inc WHERE inc.organization_id = v_org
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', a.item_id, 'kind', a.kind, 'driver', COALESCE(u.full_name, '—'), 'ref', a.ref,
    'atMs', (extract(epoch FROM a.at_ts) * 1000)::bigint, 'detail', COALESCE(a.detail, ''),
    'reviewState', d.action) ORDER BY a.at_ts DESC), '[]'::jsonb)
  INTO v_queue
  FROM approvals a
  LEFT JOIN public.users u ON u.id = a.driver_id AND u.organization_id = v_org
  LEFT JOIN public.fieldops_supervisor_decisions d
    ON d.organization_id = v_org AND d.resource_type = a.resource_type AND d.resource_id = a.resource_id
  WHERE d.action IS NULL OR d.action IN ('clarify', 'answer');

  RETURN jsonb_build_object('supervisor_name', public.fieldops_v2_user_first_name_v1(v_user_id),
    'queue', v_queue, 'active_id', v_queue->0->>'id',
    'can_decide', COALESCE(public.fieldops_supervisor_can_decide_v1(v_org), FALSE));
END;
$function$;
REVOKE ALL ON FUNCTION public.resolve_fieldops_supervisor_queue_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_supervisor_queue_v1(TEXT, JSONB) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.capability_grant_request_apply_duration_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_duration_text TEXT := NULLIF(btrim(COALESCE(NEW.metadata->>'duration_hours', '')), '');
  v_duration_hours INTEGER;
  v_assignment_id UUID;
  v_scope UUID;
BEGIN
  IF v_duration_text IS NULL THEN
    RETURN NEW;
  END IF;

  IF v_duration_text !~ '^[0-9]{1,3}$' THEN
    RAISE EXCEPTION 'capability_grant_requests: duration_hours must be an integer from 1 through 720'
      USING ERRCODE = '22023';
  END IF;

  v_duration_hours := v_duration_text::INTEGER;
  IF v_duration_hours NOT BETWEEN 1 AND 720 THEN
    RAISE EXCEPTION 'capability_grant_requests: duration_hours must be between 1 and 720 hours'
      USING ERRCODE = '22023';
  END IF;

  v_assignment_id := NULLIF(NEW.metadata->>'approved_assignment_id', '')::uuid;
  IF v_assignment_id IS NULL THEN
    RAISE EXCEPTION 'capability_grant_requests: approved request with duration_hours requires approved_assignment_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT scope_node_id INTO v_scope FROM public.rbac_user_role_assignments
   WHERE id = v_assignment_id AND organization_id = NEW.organization_id
     AND user_id = NEW.target_user_id AND revoked_at IS NULL FOR UPDATE;
  IF v_scope IS NOT NULL THEN
    RAISE EXCEPTION 'capability_grant_requests: duration requires an unscoped assignment' USING ERRCODE = '42501';
  END IF;
  -- Only the grant RPC can replace an elapsed window. Never revive one in place.
  UPDATE public.rbac_user_role_assignments
     SET effective_to = GREATEST(effective_from, now()) + make_interval(hours => v_duration_hours),
         metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
           'duration_hours', v_duration_hours,
           'access_window_source', 'capability_grant_request'
         ),
         updated_at = now()
   WHERE id = v_assignment_id
     AND organization_id = NEW.organization_id
     AND user_id = NEW.target_user_id
     AND scope_node_id IS NULL AND revoked_at IS NULL AND (effective_to IS NULL OR effective_to > now());

  IF NOT FOUND THEN
    RAISE EXCEPTION 'capability_grant_requests: approved assignment % is missing, expired or revoked', v_assignment_id
      USING ERRCODE = '23503';
  END IF;

  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_capability_grant_request_apply_duration_v1
  ON public.capability_grant_requests;
CREATE TRIGGER trg_capability_grant_request_apply_duration_v1
  AFTER UPDATE OF status, metadata ON public.capability_grant_requests
  FOR EACH ROW
  WHEN (NEW.status = 'approved' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.capability_grant_request_apply_duration_v1();

REVOKE ALL ON FUNCTION public.capability_grant_request_apply_duration_v1() FROM PUBLIC, anon, authenticated, service_role;

-- Grant and sweep lock their candidates first. Only the transition to revoked emits audit rows.
CREATE FUNCTION public.rbac_expire_locked_assignments_v1(p_ids UUID[], p_now TIMESTAMPTZ)
RETURNS UUID[] LANGUAGE sql SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  WITH revoked AS (
    UPDATE public.rbac_user_role_assignments ura
       SET revoked_at = p_now,
           metadata = COALESCE(ura.metadata, '{}'::jsonb) || jsonb_build_object(
             'revocation_reason', 'effective_window_expired',
             'expired_at', p_now
           ),
           updated_at = p_now
     WHERE ura.id = ANY(p_ids) AND ura.revoked_at IS NULL AND ura.effective_to <= p_now
     RETURNING ura.id, ura.organization_id, ura.user_id, ura.role_id
  ), audit_rows AS MATERIALIZED (
    SELECT id, organization_id, gen_random_uuid() AS correlation_id,
           jsonb_build_object('user_id', user_id, 'role_id', role_id,
                              'reason', 'effective_window_expired', 'expired_at', p_now) AS details
      FROM revoked
  ), decisions AS (
    INSERT INTO public.decision_log (
      id, organization_id, decision_category, resource_type, resource_id,
      decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
    )
    SELECT gen_random_uuid(), organization_id, 'access_policy.rbac_revoke_role',
           'rbac_user_role_assignment', id, 'expire_rbac_user_role_assignments_v1',
           'revoked', details, 'expire_rbac_user_role_assignments_v1', correlation_id
      FROM audit_rows
  ), events AS (
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    )
    SELECT organization_id, 'rbac_user_role_assignment.expired',
           'rbac_user_role_assignment', id, details, correlation_id, 'pending'
      FROM audit_rows
  )
  SELECT COALESCE(array_agg(id ORDER BY id), '{}'::uuid[]) FROM audit_rows;
$function$;
REVOKE ALL ON FUNCTION public.rbac_expire_locked_assignments_v1(UUID[], TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.rbac_expire_locked_assignments_v1(UUID[], TIMESTAMPTZ) TO postgres;

CREATE OR REPLACE FUNCTION public.expire_rbac_user_role_assignments_v1(
  p_now TIMESTAMPTZ DEFAULT now(),
  p_limit INTEGER DEFAULT 1000
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_now TIMESTAMPTZ := COALESCE(p_now, now());
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 1000), 1), 10000);
  v_ids UUID[] := '{}'::uuid[];
BEGIN
  WITH expired AS (
    SELECT id
      FROM public.rbac_user_role_assignments
     WHERE revoked_at IS NULL
       AND effective_to IS NOT NULL
       AND effective_to <= v_now
     ORDER BY effective_to, id
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  )
  SELECT public.rbac_expire_locked_assignments_v1(array_agg(id), v_now) INTO v_ids FROM expired;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'revoked_count', cardinality(v_ids),
    'assignment_ids', to_jsonb(v_ids),
    'as_of', v_now,
    'limit', v_limit
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.expire_rbac_user_role_assignments_v1(TIMESTAMPTZ, INTEGER) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.expire_rbac_user_role_assignments_v1(TIMESTAMPTZ, INTEGER) TO service_role;

COMMENT ON FUNCTION public.expire_rbac_user_role_assignments_v1(TIMESTAMPTZ, INTEGER)
  IS 'Idempotently revokes expired RBAC assignments in a bounded batch while preserving assignment and audit history.';

CREATE OR REPLACE FUNCTION public.rbac_grant_role_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_correlation_id UUID := gen_random_uuid();
  v_decision_id UUID := gen_random_uuid();
  v_target_org UUID;
  v_grant_user UUID := NULLIF(p_args->>'user_id', '')::uuid;
  v_role_id UUID := NULLIF(p_args->>'role_id', '')::uuid;
  v_assignment_id UUID;
  v_end TIMESTAMPTZ;
  v_scope UUID;
  v_details JSONB;
  v_action TEXT;
  v_idempotent BOOLEAN := FALSE;
  v_user_org UUID;
  v_role_org UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'rbac_grant_role_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('access_policy.approve');
  PERFORM public.assert_organization_level_v1('rbac_grant_role_v1');

  IF v_grant_user IS NULL THEN
    RAISE EXCEPTION 'rbac_grant_role_v1 requires user_id'
      USING ERRCODE = '23502';
  END IF;
  IF v_role_id IS NULL THEN
    RAISE EXCEPTION 'rbac_grant_role_v1 requires role_id'
      USING ERRCODE = '23502';
  END IF;

  v_target_org := COALESCE(NULLIF(p_args->>'organization_id', '')::uuid, v_org_id);
  IF v_target_org IS NULL THEN
    RAISE EXCEPTION 'rbac_grant_role_v1 cannot resolve target organization'
      USING ERRCODE = '23502';
  END IF;
  IF v_org_id IS NOT NULL
     AND v_target_org <> v_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'rbac_grant_role_v1 organization_id outside tenant scope'
      USING ERRCODE = '42501';
  END IF;

  -- Pre-flight org consistency (also enforced by trigger; surfaces clearer error).
  SELECT u.organization_id INTO v_user_org FROM public.users u WHERE u.id = v_grant_user;
  SELECT r.organization_id INTO v_role_org FROM public.rbac_roles r WHERE r.id = v_role_id;
  IF v_user_org IS DISTINCT FROM v_target_org THEN
    RAISE EXCEPTION 'rbac_grant_role_v1 user % not found', v_grant_user
      USING ERRCODE = '23503';
  END IF;
  IF v_role_org IS DISTINCT FROM v_target_org THEN
    RAISE EXCEPTION 'rbac_grant_role_v1 role % not found', v_role_id
      USING ERRCODE = '23503';
  END IF;
  -- Serialize grants even when the prior row has just been swept. A sweep skips our locked row.
  PERFORM pg_advisory_xact_lock(hashtextextended(v_grant_user::text || ':' || v_role_id::text, 0));
  SELECT id, effective_to, scope_node_id INTO v_assignment_id, v_end, v_scope
    FROM public.rbac_user_role_assignments
   WHERE organization_id = v_target_org AND user_id = v_grant_user
     AND role_id = v_role_id AND revoked_at IS NULL
   FOR UPDATE;
  IF v_scope IS NOT NULL OR p_args->>'scope_node_id' IS NOT NULL THEN
    RAISE EXCEPTION 'rbac_grant_role_v1 requires an unscoped assignment' USING ERRCODE = '42501';
  END IF;
  IF v_end <= now() THEN
    PERFORM public.rbac_expire_locked_assignments_v1(ARRAY[v_assignment_id], now());
    v_assignment_id := NULL;
  END IF;

  v_idempotent := v_assignment_id IS NOT NULL;
  IF v_idempotent THEN
    v_action := 'noop';
  ELSE
    INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
    VALUES (v_target_org, v_grant_user, v_role_id, v_user_id) RETURNING id INTO v_assignment_id;
    v_action := 'granted';
  END IF;
  v_details := jsonb_build_object('user_id', v_grant_user, 'role_id', v_role_id, 'idempotent_no_op', v_idempotent);
  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, v_target_org, 'access_policy.rbac_grant_role', 'rbac_user_role_assignment', v_assignment_id,
    'rbac_grant_role_v1', v_action, v_details, 'rbac_grant_role_v1', v_correlation_id
  );
  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_target_org, 'rbac_user_role_assignment.' || v_action, 'rbac_user_role_assignment', v_assignment_id,
    v_details, v_correlation_id, 'pending'
  );
  RETURN jsonb_build_object('ok', true, 'rbac_user_role_assignment_id', v_assignment_id, 'action', v_action,
    'idempotent_no_op', v_idempotent, 'correlation_id', v_correlation_id, 'settings_resolution_id', v_decision_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.rbac_grant_role_v1(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rbac_grant_role_v1(jsonb) TO anon, authenticated, service_role;

-- Permission checks enforce the boundary immediately, independently of the audit sweep.
SELECT cron.schedule(
  'rbac_assignment_expiry',
  '* * * * *',
  'SELECT public.expire_rbac_user_role_assignments_v1()'
);

COMMIT;
