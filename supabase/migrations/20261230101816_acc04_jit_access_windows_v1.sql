-- ACC-04 JIT access windows.
-- Add time-bounded role assignments without rewriting the assignment history.

BEGIN;

SELECT pg_advisory_xact_lock(hashtext('20261230101816_acc04_jit_access_windows_v1'));
SET LOCAL search_path TO public, extensions, pg_temp;

ALTER TABLE public.rbac_user_role_assignments
  ADD COLUMN IF NOT EXISTS effective_from TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS effective_to TIMESTAMPTZ;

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
      FROM public.rbac_user_role_assignments ura
      JOIN public.rbac_roles r ON r.id = ura.role_id
      JOIN public.rbac_role_permissions rp ON rp.role_id = r.id
      JOIN public.lookup_values lv ON lv.id = rp.permission_id
      JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
     WHERE ura.organization_id = v_org
       AND ura.user_id = v_user
       AND ura.revoked_at IS NULL
       AND ura.effective_from <= now()
       AND (ura.effective_to IS NULL OR ura.effective_to > now())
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

  -- The grant RPC reuses an unrevoked assignment. A renewal gets the full
  -- approved duration even if the previous window ended before the next sweep.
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
     AND revoked_at IS NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'capability_grant_requests: approved assignment % is missing or revoked', v_assignment_id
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
  ), revoked AS (
    UPDATE public.rbac_user_role_assignments ura
       SET revoked_at = v_now,
           metadata = COALESCE(ura.metadata, '{}'::jsonb) || jsonb_build_object(
             'revocation_reason', 'effective_window_expired',
             'expired_at', v_now
           ),
           updated_at = v_now
      FROM expired
     WHERE ura.id = expired.id
     RETURNING ura.id, ura.organization_id, ura.user_id, ura.role_id
  ), audit_rows AS MATERIALIZED (
    SELECT id, organization_id, gen_random_uuid() AS correlation_id,
           jsonb_build_object('user_id', user_id, 'role_id', role_id,
                              'reason', 'effective_window_expired', 'expired_at', v_now) AS details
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
  SELECT COALESCE(array_agg(id ORDER BY id), '{}'::uuid[]) INTO v_ids FROM audit_rows;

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

-- Permission checks enforce the boundary immediately, independently of the audit sweep.
SELECT cron.schedule(
  'rbac_assignment_expiry',
  '* * * * *',
  'SELECT public.expire_rbac_user_role_assignments_v1()'
);

COMMIT;
