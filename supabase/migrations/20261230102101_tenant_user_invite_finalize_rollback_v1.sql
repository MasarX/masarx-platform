-- Keep the application transaction and the seat reservation truthful when the
-- external Auth boundary fails after tenant_user_invite_apply_v1 committed.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- The wrapper serializes the email's preflight/apply pair and attests ownership
-- from the database state immediately before the canonical apply function runs.
ALTER FUNCTION public.tenant_user_invite_apply_v1(jsonb)
  RENAME TO tenant_user_invite_apply_base_v1;

CREATE FUNCTION public.tenant_user_invite_apply_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org_id UUID := NULLIF(p_args->>'organization_id', '')::uuid;
  v_email TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'email', '')), ''));
  v_auth_user_id UUID := NULLIF(p_args->>'auth_user_id', '')::uuid;
  v_before_user_id UUID;
  v_before_assignment_id UUID;
  v_user_id UUID;
  v_assignment_id UUID;
  v_role_key TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'role_key', '')), ''));
  v_result JSONB;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'tenant_user_invite_apply:' || COALESCE(v_org_id::text, '') || ':' || COALESCE(v_email, ''), 0));

  SELECT u.id INTO v_before_user_id
    FROM public.users u
   WHERE u.organization_id = v_org_id
     AND (lower(u.email) = v_email OR (v_email IS NULL AND u.id = v_auth_user_id))
   ORDER BY (lower(u.email) = v_email) DESC
   LIMIT 1
   FOR UPDATE;
  IF v_before_user_id IS NULL AND v_auth_user_id IS NOT NULL THEN
    SELECT u.id INTO v_before_user_id FROM public.users u WHERE u.id = v_auth_user_id FOR UPDATE;
  END IF;

  IF v_before_user_id IS NOT NULL THEN
    SELECT a.id INTO v_before_assignment_id
      FROM public.rbac_user_role_assignments a
      JOIN public.rbac_roles r ON r.id = a.role_id
     WHERE a.organization_id = v_org_id AND a.user_id = v_before_user_id
       AND a.revoked_at IS NULL AND r.key = v_role_key
     LIMIT 1
     FOR UPDATE;
  END IF;

  v_result := public.tenant_user_invite_apply_base_v1(p_args);
  v_user_id := NULLIF(v_result->>'user_id', '')::uuid;
  v_assignment_id := NULLIF(v_result->>'rbac_user_role_assignment_id', '')::uuid;

  RETURN v_result || jsonb_build_object(
    'created_user', v_before_user_id IS NULL AND v_user_id IS NOT NULL,
    'created_assignment', v_before_assignment_id IS NULL AND v_assignment_id IS NOT NULL
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.tenant_user_invite_apply_base_v1(jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_apply_base_v1(jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.tenant_user_invite_apply_v1(jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_apply_v1(jsonb) TO service_role;

CREATE OR REPLACE FUNCTION api.tenant_user_invite_apply_v1(p_args jsonb)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$ SELECT public.tenant_user_invite_apply_v1(COALESCE($1, '{}'::jsonb)) $$;
REVOKE ALL ON FUNCTION api.tenant_user_invite_apply_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.tenant_user_invite_apply_v1(jsonb) TO service_role;

CREATE FUNCTION public.tenant_user_invite_rollback_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org_id UUID := NULLIF(p_args->>'organization_id', '')::uuid;
  v_email TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'email', '')), ''));
  v_user_id UUID := NULLIF(p_args->>'auth_user_id', '')::uuid;
  v_assignment_id UUID := NULLIF(p_args->>'assignment_id', '')::uuid;
  v_created_user BOOLEAN := COALESCE((p_args->>'created_user')::boolean, FALSE);
  v_created_assignment BOOLEAN := COALESCE((p_args->>'created_assignment')::boolean, FALSE);
  v_reservation_id UUID := NULLIF(p_args->>'reservation_id', '')::uuid;
  v_release_code TEXT := COALESCE(NULLIF(btrim(p_args->>'release_code'), ''), 'invite_failed');
  v_reservation public.tenant_user_invite_seat_reservations%ROWTYPE;
  v_assignment public.rbac_user_role_assignments%ROWTYPE;
  v_user public.users%ROWTYPE;
  v_deleted_assignment BOOLEAN := FALSE;
BEGIN
  IF NOT public.request_role_is_service_v1() THEN
    RAISE EXCEPTION 'tenant_user_invite:service_required' USING ERRCODE = '42501';
  END IF;
  IF v_org_id IS NULL OR v_email IS NULL
     OR (v_user_id IS NULL AND (v_created_user OR v_created_assignment)) THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'rollback_input_invalid', 'ownership_attested', FALSE);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    'tenant_user_invite_apply:' || v_org_id::text || ':' || v_email, 0));

  IF v_reservation_id IS NOT NULL THEN
    SELECT * INTO v_reservation
      FROM public.tenant_user_invite_seat_reservations
     WHERE id = v_reservation_id
     FOR UPDATE;
    IF NOT FOUND OR v_reservation.organization_id IS DISTINCT FROM v_org_id
       OR lower(v_reservation.email) IS DISTINCT FROM v_email
       OR (v_reservation.auth_user_id IS NOT NULL AND v_reservation.auth_user_id IS DISTINCT FROM v_user_id) THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'reservation_ownership_mismatch', 'ownership_attested', FALSE);
    END IF;
  END IF;

  IF v_created_assignment AND v_assignment_id IS NOT NULL THEN
    SELECT * INTO v_assignment
      FROM public.rbac_user_role_assignments a
     WHERE a.id = v_assignment_id AND a.organization_id = v_org_id
       AND a.user_id = v_user_id AND a.revoked_at IS NULL
     FOR UPDATE;
    IF FOUND AND (v_assignment.metadata->>'source') = 'tenant_user_invite_apply_v1' THEN
      DELETE FROM public.rbac_user_role_assignments WHERE id = v_assignment_id;
      v_deleted_assignment := TRUE;
    ELSIF FOUND THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'rollback_ownership_conflict', 'ownership_attested', FALSE);
    END IF;
  END IF;

  IF v_created_user THEN
    SELECT * INTO v_user FROM public.users u
     WHERE u.id = v_user_id AND u.organization_id = v_org_id AND lower(u.email) = v_email
     FOR UPDATE;
    IF FOUND THEN
      IF EXISTS (
        SELECT 1 FROM public.rbac_user_role_assignments a
         WHERE a.organization_id = v_org_id AND a.user_id = v_user_id AND a.revoked_at IS NULL
      ) THEN
        RETURN jsonb_build_object('ok', FALSE, 'code', 'rollback_ownership_conflict', 'ownership_attested', FALSE);
      END IF;
      DELETE FROM public.users WHERE id = v_user_id;
    END IF;
  END IF;

  IF v_reservation_id IS NOT NULL THEN
    IF v_reservation.status IN ('reserved', 'finalized') THEN
      UPDATE public.tenant_user_invite_seat_reservations
         SET status = 'released', release_code = v_release_code,
             expires_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE id = v_reservation_id;
    ELSIF v_reservation.status <> 'released' THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'reservation_not_active', 'status', v_reservation.status,
        'ownership_attested', FALSE);
    END IF;
  END IF;

  RETURN jsonb_build_object('ok', TRUE, 'status', 'released', 'ownership_attested', TRUE,
    'reservation_id', v_reservation_id, 'deleted_assignment', v_deleted_assignment,
    'deleted_user', v_created_user);
END;
$function$;

REVOKE ALL ON FUNCTION public.tenant_user_invite_rollback_v1(jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_rollback_v1(jsonb) TO service_role;

CREATE OR REPLACE FUNCTION api.tenant_user_invite_rollback_v1(p_args jsonb)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO public, pg_temp
AS $$ SELECT public.tenant_user_invite_rollback_v1(p_args) $$;
REVOKE ALL ON FUNCTION api.tenant_user_invite_rollback_v1(jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.tenant_user_invite_rollback_v1(jsonb) TO service_role;
COMMIT;
