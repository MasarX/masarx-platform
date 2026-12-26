-- Give a task only to active staff of its organization.
--
-- assign_task_v1 checked the organization alone, so a client or sender user, or someone suspended, could be given a
-- task they cannot open. It now asks task_assignee_allowed_v1 (20261226190100). Drivers have organization scope, so
-- route and stop tasks still reach them. A repeated call with a key that was already used answers as before, even when
-- the person has left since.
--
-- resolve_task_assignee_user_v1 picks the person a task type names by default. It skips the same people, so a task
-- with a wrong default stays in its queue and does not stop the delivery work that made it.
--
-- Bodies start from the live definitions. No signature or grant changes: assign_task_v1 is for authenticated and
-- service_role, resolve_task_assignee_user_v1 for service_role.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.assign_task_v1(p_task_id uuid, p_assigned_to uuid, p_idempotency_key text DEFAULT NULL::text, p_notes text DEFAULT NULL::text)
 RETURNS TABLE(task_id uuid, task_event_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := NULL;
  v_claims JSONB := NULL;
  v_jwt_role TEXT := NULL;
  v_is_platform BOOLEAN := FALSE;
  v_actor_system TEXT := NULLIF(btrim(COALESCE(current_setting('app.actor_system', true), '')), '');
  v_task public.tasks%ROWTYPE;
  v_org_id UUID;
  v_idempotency TEXT := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
  v_decision_id UUID;
  v_next_version INT;
BEGIN
  SELECT auth.uid() INTO v_user_id;
  BEGIN
    v_claims := current_setting('request.jwt.claims', true)::jsonb;
  EXCEPTION
    WHEN others THEN
      v_claims := NULL;
  END;
  v_jwt_role := NULLIF(btrim(COALESCE(v_claims->>'role', '')), '');

  IF v_user_id IS NULL THEN
    IF v_jwt_role IS DISTINCT FROM 'service_role' THEN
      RAISE EXCEPTION 'assign_task_v1 requires an authenticated user or service_role context';
    END IF;
  ELSE
    v_is_platform := public.is_platform_user();

    IF NOT public.user_can_write() THEN
      RAISE EXCEPTION 'assign_task_v1 requires tenant/platform write scope';
    END IF;
  END IF;
  IF p_task_id IS NULL THEN
    RAISE EXCEPTION 'assign_task_v1 requires task_id';
  END IF;
  IF p_assigned_to IS NULL THEN
    RAISE EXCEPTION 'assign_task_v1 requires assigned_to';
  END IF;

  SELECT *
    INTO v_task
    FROM public.tasks t
   WHERE t.id = p_task_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'assign_task_v1 task not found: %', p_task_id;
  END IF;

  v_org_id := v_task.organization_id;
  IF v_user_id IS NOT NULL
     AND COALESCE(v_is_platform, FALSE) IS NOT TRUE
     AND v_org_id <> public.current_user_org_id() THEN
    RAISE EXCEPTION 'assign_task_v1 task % is outside current tenant scope', p_task_id
      USING ERRCODE = '42501';
  END IF;

  IF v_user_id IS NOT NULL AND NOT public.user_has_permission_v1('tasks.write', v_org_id) THEN
    RAISE EXCEPTION 'assign_task_v1 requires tasks.write permission' USING ERRCODE = '42501';
  END IF;

  IF v_idempotency IS NOT NULL THEN
    SELECT te.id
      INTO task_event_id
      FROM public.task_events te
     WHERE te.task_id = v_task.id
       AND te.idempotency_key = v_idempotency
     LIMIT 1;

    IF FOUND THEN
      task_id := v_task.id;
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;

  IF NOT public.task_assignee_allowed_v1(p_assigned_to, v_org_id) THEN
    RAISE EXCEPTION 'assign_task_v1 assigned_to user % is not active staff of organization_id %', p_assigned_to, v_org_id
      USING ERRCODE = '42501';
  END IF;

  v_next_version := v_task.version + 1;

  UPDATE public.tasks
     SET assigned_to = p_assigned_to,
         assigned_at = now(),
         version = v_next_version
   WHERE id = v_task.id
   RETURNING * INTO v_task;

  v_decision_id := public.log_decision(
    p_organization_id := v_org_id,
    p_decision_category := 'task',
    p_resource_type := 'task',
    p_resource_id := v_task.id,
    p_decision_point := 'assign',
    p_decision_outcome := 'assigned',
    p_performed_by_system := COALESCE(v_actor_system, 'assign_task_v1'),
    p_correlation_id := public.current_correlation_id(),
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'assigned_to', p_assigned_to,
      'notes', p_notes
    )),
    p_decision_reason := NULL,
    p_settings_resolution_id := NULL
  );

  INSERT INTO public.task_events (
    task_id,
    organization_id,
    event_type,
    from_status,
    to_status,
    actor_user_id,
    actor_system,
    payload,
    idempotency_key,
    task_version,
    decision_log_id,
    settings_resolution_id
  )
  VALUES (
    v_task.id,
    v_org_id,
    'assigned',
    v_task.status,
    v_task.status,
    v_user_id,
    v_actor_system,
    jsonb_strip_nulls(jsonb_build_object(
      'assigned_to', p_assigned_to,
      'notes', p_notes,
      'correlation_id', public.current_correlation_id()
    )),
    v_idempotency,
    v_next_version,
    v_decision_id,
    NULL
  )
  RETURNING id INTO task_event_id;

  task_id := v_task.id;
  RETURN NEXT;
END;
$function$;
REVOKE ALL ON FUNCTION public.assign_task_v1(uuid, uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assign_task_v1(uuid, uuid, text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.resolve_task_assignee_user_v1(p_organization_id uuid, p_branch_id uuid DEFAULT NULL::uuid, p_assignment jsonb DEFAULT '{}'::jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_assignment JSONB := COALESCE(p_assignment, '{}'::jsonb);
  v_claims JSONB := NULL;
  v_role TEXT := NULL;
  v_assigned_to_user_id UUID := NULL;
  v_branch_role_key TEXT := NULL;
  v_user_type TEXT := NULL;
  v_resolved_user_id UUID := NULL;
BEGIN
  BEGIN
    v_claims := current_setting('request.jwt.claims', true)::jsonb;
  EXCEPTION
    WHEN others THEN
      v_claims := NULL;
  END;
  v_role := NULLIF(btrim(COALESCE(v_claims->>'role', '')), '');

  IF session_user IS DISTINCT FROM 'postgres'
     AND session_user IS DISTINCT FROM 'supabase_admin'
     AND v_role IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'resolve_task_assignee_user_v1 requires service_role context';
  END IF;

  IF p_organization_id IS NULL THEN
    RAISE EXCEPTION 'resolve_task_assignee_user_v1 requires organization_id' USING ERRCODE = '23514';
  END IF;

  IF jsonb_typeof(v_assignment) <> 'object' THEN
    RETURN NULL;
  END IF;

  BEGIN
    v_assigned_to_user_id := NULLIF(v_assignment->>'assigned_to_user_id', '')::uuid;
  EXCEPTION
    WHEN others THEN
      v_assigned_to_user_id := NULL;
  END;
  v_branch_role_key := lower(NULLIF(btrim(COALESCE(v_assignment->>'assigned_to_branch_role_key', '')), ''));
  v_user_type := lower(NULLIF(btrim(COALESCE(v_assignment->>'assigned_to_user_type', '')), ''));

  IF v_assigned_to_user_id IS NOT NULL THEN
    SELECT u.id
      INTO v_resolved_user_id
      FROM public.users u
     WHERE u.id = v_assigned_to_user_id
       AND u.organization_id = p_organization_id
       AND public.task_assignee_allowed_v1(u.id, p_organization_id)
     LIMIT 1;

    RETURN v_resolved_user_id;
  END IF;

  IF p_branch_id IS NOT NULL AND v_branch_role_key IS NOT NULL THEN
    SELECT bm.user_id
      INTO v_resolved_user_id
      FROM public.branch_memberships bm
      JOIN public.users u
        ON u.id = bm.user_id
     WHERE bm.branch_id = p_branch_id
       AND bm.role_key = v_branch_role_key
       AND bm.is_active = TRUE
       AND bm.effective_from <= now()
       AND (bm.effective_to IS NULL OR bm.effective_to > now())
       AND u.organization_id = p_organization_id
       AND public.task_assignee_allowed_v1(u.id, p_organization_id)
     ORDER BY bm.effective_from DESC, bm.created_at DESC, bm.user_id
     LIMIT 1;

    IF v_resolved_user_id IS NOT NULL THEN
      RETURN v_resolved_user_id;
    END IF;
  END IF;

  IF v_user_type IS NOT NULL THEN
    SELECT u.id
      INTO v_resolved_user_id
      FROM public.users u
     WHERE u.organization_id = p_organization_id
       AND lower(COALESCE(NULLIF(btrim(u.user_type), ''), '')) = v_user_type
       AND public.task_assignee_allowed_v1(u.id, p_organization_id)
     ORDER BY
       CASE
         WHEN lower(COALESCE(NULLIF(btrim(u.access_scope_type), ''), 'tenant')) = 'tenant' THEN 0
         ELSE 1
       END,
       u.created_at,
       u.id
     LIMIT 1;
  END IF;

  RETURN v_resolved_user_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.resolve_task_assignee_user_v1(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_task_assignee_user_v1(uuid, uuid, jsonb) TO service_role;

COMMIT;
