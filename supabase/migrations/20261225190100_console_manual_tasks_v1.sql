-- Let Console V2 create a task by hand and put an assigned task back in its queue.
--
-- public.create_task_v1 accepts any task type, organization, resource, metadata and workflow start, and does
-- not check tasks.write, so the browser does not get it. It gets create_manual_task_v1: tenant staff with
-- tasks.write, only task types the task_type_catalog marks "manual_create", no linked resource, client or
-- sender (a client or sender link would show the task in the Portal).
--
-- Effective grants: EXECUTE to authenticated and service_role on the three api wrappers and their public
-- functions below. create_task_as_service_v1 and task_assignee_allowed_v1 are internal: no role can call them. api.tasks_controls_v1 keeps its grants.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

-- Creates a task through create_task_system_v1 for a caller a server function has already checked.
CREATE FUNCTION public.create_task_as_service_v1(p_payload jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_actor constant uuid := auth.uid();
  v_claims constant text := COALESCE(current_setting('request.jwt.claims', true), '');
  v_role constant text := COALESCE(current_setting('request.jwt.claim.role', true), '');
  v_sub constant text := COALESCE(current_setting('request.jwt.claim.sub', true), '');
  v_actor_setting constant text := COALESCE(current_setting('app.actor_user_id', true), '');
  v_task_id uuid;
BEGIN
  -- An error rolls these transaction-local settings back with the caller's savepoint.
  PERFORM set_config('app.actor_user_id', COALESCE(v_actor::text, v_actor_setting), true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  SELECT made.task_id INTO v_task_id FROM public.create_task_system_v1(p_payload) made;
  PERFORM set_config('request.jwt.claims', v_claims, true);
  PERFORM set_config('request.jwt.claim.role', v_role, true);
  PERFORM set_config('request.jwt.claim.sub', v_sub, true);
  PERFORM set_config('app.actor_user_id', v_actor_setting, true);
  RETURN v_task_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.create_task_as_service_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- Who can be given a task: active staff of its organization, drivers included. A client or sender user cannot open one.
CREATE FUNCTION public.task_assignee_allowed_v1(p_user_id uuid, p_organization_id uuid)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.id = p_user_id AND u.organization_id = p_organization_id
      AND lower(COALESCE(NULLIF(btrim(u.status), ''), 'active')) = 'active'
      AND lower(COALESCE(NULLIF(btrim(u.access_scope_type), ''), 'tenant')) NOT IN ('client', 'sender'));
$function$;
REVOKE ALL ON FUNCTION public.task_assignee_allowed_v1(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The task types and queues a person may pick, from the tenant's task type catalog.
CREATE FUNCTION public.ui_get_manual_task_options_v1()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org constant uuid := public.current_user_org_id();
  v_types jsonb;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR NOT public.user_has_permission_v1('tasks.write', v_org) THEN
    RAISE EXCEPTION 'manual_task_forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT COALESCE(r.value->'task_types', '[]'::jsonb) INTO v_types
  FROM public.resolve_settings_row_from_bound_policy_context_v1(
    'task_type_catalog', jsonb_build_object('organization_id', v_org)) r
  LIMIT 1;
  v_types := COALESCE(v_types, '[]'::jsonb);
  RETURN jsonb_build_object(
    'task_types', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
          'key', item->>'key', 'name', item->>'name',
          'default_queue_key', COALESCE(item#>>'{metadata,assignment_defaults,queue_key}', item->>'default_queue_key'),
          'allowed_actions', COALESCE(item#>'{metadata,allowed_actions}', '["resolve","escalate"]'::jsonb)
        ) ORDER BY ordinal)
      FROM jsonb_array_elements(v_types) WITH ORDINALITY AS items(item, ordinal)
      WHERE item#>>'{metadata,manual_create}' = 'true' AND COALESCE(item->>'enabled', 'true') = 'true'
    ), '[]'::jsonb),
    'queues', COALESCE((
      SELECT jsonb_agg(queue_key ORDER BY queue_key)
      FROM (SELECT DISTINCT NULLIF(btrim(item->>'default_queue_key'), '') AS queue_key
            FROM jsonb_array_elements(v_types) AS items(item)
            WHERE COALESCE(item->>'enabled', 'true') = 'true') queues
      WHERE queue_key IS NOT NULL
    ), '[]'::jsonb));
END;
$function$;

CREATE FUNCTION public.create_manual_task_v1(
  p_task_type_key text,
  p_subject text,
  p_description text,
  p_reference text,
  p_queue_key text,
  p_priority integer,
  p_due_at timestamptz,
  p_assigned_to uuid,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_actor constant uuid := auth.uid();
  v_org constant uuid := public.current_user_org_id();
  v_options jsonb := public.ui_get_manual_task_options_v1();
  v_type jsonb;
  v_subject constant text := NULLIF(btrim(p_subject), '');
  v_description constant text := NULLIF(btrim(p_description), '');
  v_reference constant text := NULLIF(btrim(p_reference), '');
  v_queue text := NULLIF(btrim(p_queue_key), '');
  v_key constant text := NULLIF(btrim(p_idempotency_key), '');
  v_task_key text;
  v_hash text;
  v_existing public.tasks%ROWTYPE;
  v_task_id uuid;
BEGIN
  SELECT item INTO v_type FROM jsonb_array_elements(v_options->'task_types') AS items(item)
  WHERE item->>'key' = p_task_type_key;
  IF v_type IS NULL THEN
    RAISE EXCEPTION 'manual_task_type_not_allowed' USING ERRCODE = '22023';
  END IF;
  IF v_subject IS NULL OR length(v_subject) > 200 THEN
    RAISE EXCEPTION 'manual_task_subject_invalid' USING ERRCODE = '22023';
  END IF;
  IF length(v_description) > 2000 OR length(v_reference) > 80 THEN
    RAISE EXCEPTION 'manual_task_text_too_long' USING ERRCODE = '22023';
  END IF;
  IF v_key IS NULL OR length(v_key) > 200 THEN
    RAISE EXCEPTION 'manual_task_idempotency_key_invalid' USING ERRCODE = '22023';
  END IF;
  IF p_priority IS NOT NULL AND p_priority NOT BETWEEN 0 AND 100 THEN
    RAISE EXCEPTION 'manual_task_priority_invalid' USING ERRCODE = '22023';
  END IF;
  v_queue := COALESCE(v_queue, v_type->>'default_queue_key');
  IF v_queue IS NOT NULL AND NOT (v_options->'queues' ? v_queue) AND v_queue IS DISTINCT FROM v_type->>'default_queue_key' THEN
    RAISE EXCEPTION 'manual_task_queue_not_allowed' USING ERRCODE = '22023';
  END IF;
  IF p_assigned_to IS NOT NULL AND NOT public.task_assignee_allowed_v1(p_assigned_to, v_org) THEN
    RAISE EXCEPTION 'manual_task_assignee_forbidden' USING ERRCODE = '42501';
  END IF;

  v_task_key := 'manual:' || v_actor || ':' || v_key;
  v_hash := encode(extensions.digest(convert_to(jsonb_build_array(p_task_type_key, v_subject, v_description,
    v_reference, v_queue, p_priority, p_due_at, p_assigned_to)::text, 'UTF8'), 'sha256'), 'hex');
  PERFORM pg_advisory_xact_lock(hashtextextended(v_org::text || ':' || v_task_key, 0));
  SELECT * INTO v_existing FROM public.tasks t WHERE t.organization_id = v_org AND t.idempotency_key = v_task_key;
  IF FOUND THEN
    IF v_existing.metadata->>'request_hash' IS DISTINCT FROM v_hash THEN
      RAISE EXCEPTION 'manual_task_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_build_object('status', 'existing', 'task_id', v_existing.id);
  END IF;
  IF p_due_at IS NOT NULL AND p_due_at <= now() THEN
    RAISE EXCEPTION 'manual_task_due_in_past' USING ERRCODE = '22023';
  END IF;

  v_task_id := public.create_task_as_service_v1(jsonb_build_object(
    'task_type_key', p_task_type_key,
    'context', jsonb_build_object('organization_id', v_org),
    'queue_key', v_queue,
    'priority', p_priority,
    'sla_minutes', CASE WHEN p_due_at IS NOT NULL
      THEN GREATEST(1, ceil(extract(epoch FROM p_due_at - now()) / 60)::int) END,
    'idempotency_key', v_task_key,
    'actor_system', 'console_manual_task',
    'metadata', jsonb_strip_nulls(jsonb_build_object(
      'source', 'console_manual', 'subject', v_subject, 'description', v_description, 'reference', v_reference,
      'allowed_actions', v_type->'allowed_actions', 'created_by_user_id', v_actor, 'request_hash', v_hash))));
  IF p_assigned_to IS NOT NULL THEN
    PERFORM public.assign_task_v1(v_task_id, p_assigned_to, v_task_key || ':assign', NULL);
  END IF;
  RETURN jsonb_build_object('status', 'created', 'task_id', v_task_id);
END;
$function$;

CREATE FUNCTION api.ui_get_manual_task_options_v1()
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_get_manual_task_options_v1(); $function$;

CREATE FUNCTION api.create_manual_task_v1(
  p_task_type_key text, p_subject text, p_idempotency_key text, p_description text DEFAULT NULL,
  p_reference text DEFAULT NULL, p_queue_key text DEFAULT NULL, p_priority integer DEFAULT NULL,
  p_due_at timestamptz DEFAULT NULL, p_assigned_to uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.create_manual_task_v1(p_task_type_key, p_subject, p_description, p_reference, p_queue_key,
    p_priority, p_due_at, p_assigned_to, p_idempotency_key);
$function$;

-- public.unassign_task_v1 already checks the tenant and tasks.write, and is already granted to authenticated.
CREATE FUNCTION api.unassign_task_v1(p_task_id uuid, p_idempotency_key text DEFAULT NULL, p_notes text DEFAULT NULL)
RETURNS TABLE(task_id uuid, task_event_id uuid)
LANGUAGE sql SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $function$ SELECT * FROM public.unassign_task_v1(p_task_id, p_idempotency_key, p_notes); $function$;

REVOKE ALL ON FUNCTION public.ui_get_manual_task_options_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.create_manual_task_v1(text, text, text, text, text, integer, timestamptz, uuid, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.ui_get_manual_task_options_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.create_manual_task_v1(text, text, text, text, text, text, integer, timestamptz, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.unassign_task_v1(uuid, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_get_manual_task_options_v1() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_manual_task_v1(text, text, text, text, text, integer, timestamptz, uuid, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_get_manual_task_options_v1() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.create_manual_task_v1(text, text, text, text, text, text, integer, timestamptz, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.unassign_task_v1(uuid, text, text) TO authenticated, service_role;

-- The tasks read hides metadata. Show the title, note and actions of tasks people wrote themselves.
-- Same view with one column appended; replacing it keeps its existing grants.
CREATE OR REPLACE VIEW api.tasks_controls_v1 WITH (security_invoker = true) AS
 WITH task_projection AS (
         SELECT t.id,
            t.organization_id,
            t.client_id,
            t.sender_id,
            t.task_type_id,
            t.resource_type,
            t.resource_id,
            t.status,
            t.status_reason,
            t.priority,
            t.queue_key,
            t.assigned_to,
            t.assigned_at,
            t.sla_minutes,
            t.sla_due_at,
            t.started_at,
            t.completed_at,
            t.canceled_at,
            t.workflow_run_id,
            t.idempotency_key,
            t.version,
            t.metadata,
            t.created_at,
            t.updated_at,
            t.task_type_key,
            t.sla_breached_at,
                CASE
                    WHEN t.resource_type = 'route_stop'::text AND stop_rr.id IS NOT NULL THEN rs.planned_window_start_at
                    WHEN t.resource_type = 'route_run'::text AND direct_rr.id IS NOT NULL THEN direct_rr.planned_start_at
                    ELSE NULL::timestamp with time zone
                END AS planned_at,
            COALESCE(NULLIF(t.metadata ->> 'area'::text, ''::text), NULLIF(t.metadata #>> '{address,district}'::text[], ''::text), NULLIF(t.metadata #>> '{address,city}'::text[], ''::text), NULLIF(t.metadata ->> 'city'::text, ''::text), ''::text) AS area,
            COALESCE(NULLIF(t.metadata ->> 'reference'::text, ''::text), NULLIF(t.metadata #>> '{customer,reference}'::text[], ''::text), t.id::text) AS sort_code
           FROM public.tasks t
             LEFT JOIN public.route_stops rs ON t.resource_type = 'route_stop'::text AND t.resource_id = rs.id AND t.organization_id = rs.organization_id AND (t.client_id IS NULL OR t.client_id = rs.client_id)
             LEFT JOIN public.route_runs stop_rr ON t.resource_type = 'route_stop'::text AND stop_rr.id = rs.route_run_id AND stop_rr.organization_id = rs.organization_id AND public.route_run_actor_can_read_v1(stop_rr.organization_id, stop_rr.id, stop_rr.driver_user_id)
             LEFT JOIN public.route_runs direct_rr ON t.resource_type = 'route_run'::text AND t.resource_id = direct_rr.id AND t.organization_id = direct_rr.organization_id AND public.route_run_actor_can_read_v1(direct_rr.organization_id, direct_rr.id, direct_rr.driver_user_id)
          WHERE ( SELECT auth.role()) = 'service_role'::text OR ( SELECT public.user_has_capability_v1('tasks.read'::text, public.current_user_scope_type(), public.current_user_scope_id())) AND (( SELECT public.is_platform_user()) OR ( SELECT public.current_user_scope_type()) = 'tenant'::text AND t.organization_id = ( SELECT public.current_user_org_id()) OR ( SELECT public.current_user_scope_type()) = 'client'::text AND t.client_id = ( SELECT public.current_user_client_id()) OR ( SELECT public.current_user_scope_type()) = 'sender'::text AND t.sender_id = ( SELECT public.current_user_sender_id()))
        ), classified AS (
         SELECT task_projection.id,
            task_projection.organization_id,
            task_projection.client_id,
            task_projection.sender_id,
            task_projection.task_type_id,
            task_projection.resource_type,
            task_projection.resource_id,
            task_projection.status,
            task_projection.status_reason,
            task_projection.priority,
            task_projection.queue_key,
            task_projection.assigned_to,
            task_projection.assigned_at,
            task_projection.sla_minutes,
            task_projection.sla_due_at,
            task_projection.started_at,
            task_projection.completed_at,
            task_projection.canceled_at,
            task_projection.workflow_run_id,
            task_projection.idempotency_key,
            task_projection.version,
            task_projection.metadata,
            task_projection.created_at,
            task_projection.updated_at,
            task_projection.task_type_key,
            task_projection.sla_breached_at,
            task_projection.planned_at,
            task_projection.area,
            task_projection.sort_code,
                CASE
                    WHEN task_projection.planned_at IS NULL THEN 'later'::text
                    WHEN task_projection.planned_at <= (statement_timestamp() + '01:00:00'::interval) THEN 'now'::text
                    WHEN task_projection.planned_at::date = CURRENT_DATE THEN 'today'::text
                    ELSE 'later'::text
                END AS urgency
           FROM task_projection
        )
 SELECT classified.id,
    classified.organization_id,
    classified.client_id,
    classified.sender_id,
    classified.task_type_id,
    classified.resource_type,
    classified.resource_id,
    classified.status,
    classified.status_reason,
    classified.priority,
    classified.queue_key,
    classified.assigned_to,
    classified.assigned_at,
    classified.sla_minutes,
    classified.sla_due_at,
    classified.started_at,
    classified.completed_at,
    classified.canceled_at,
    classified.workflow_run_id,
    classified.idempotency_key,
    classified.version,
    classified.metadata,
    classified.created_at,
    classified.updated_at,
    classified.task_type_key,
    classified.sla_breached_at,
    classified.planned_at,
    classified.area,
    classified.sort_code,
    classified.urgency,
        CASE classified.urgency
            WHEN 'now'::text THEN 0
            WHEN 'today'::text THEN 1
            ELSE 2
        END AS urgency_order,
    jsonb_build_array(
        CASE classified.urgency
            WHEN 'now'::text THEN 0
            WHEN 'today'::text THEN 1
            ELSE 2
        END, - classified.priority::numeric,
        CASE
            WHEN classified.planned_at IS NULL THEN 1
            ELSE 0
        END, COALESCE(EXTRACT(epoch FROM classified.planned_at), 0::numeric), classified.sort_code, classified.id::text) AS smart_order,
    jsonb_build_array(- classified.priority::numeric, classified.sort_code, classified.id::text) AS sort_priority,
    jsonb_build_array(
        CASE
            WHEN classified.planned_at IS NULL THEN 1
            ELSE 0
        END, COALESCE(EXTRACT(epoch FROM classified.planned_at), 0::numeric), classified.sort_code, classified.id::text) AS sort_eta,
    jsonb_build_array(classified.area, classified.sort_code, classified.id::text) AS sort_area,
        CASE
            WHEN classified.urgency = 'now'::text THEN 1
            ELSE 0
        END AS urgency_now,
        CASE
            WHEN classified.urgency = 'today'::text THEN 1
            ELSE 0
        END AS urgency_today,
        CASE
            WHEN classified.urgency = 'later'::text THEN 1
            ELSE 0
        END AS urgency_later,
    NULLIF(btrim(COALESCE(classified.metadata ->> 'reference'::text, classified.metadata #>> '{customer,reference}'::text[], ''::text)), ''::text) AS reference,
        CASE
            WHEN classified.resource_type = 'route_stop'::text AND exposed_rr.id IS NOT NULL THEN exposed_rs.stop_kind
            ELSE NULL::text
        END AS stop_kind,
        CASE
            WHEN classified.task_type_key = 'dispatch_exception_review'::text OR (classified.metadata ->> 'source'::text) = 'console_manual'::text THEN NULLIF(btrim(classified.metadata ->> 'subject'::text), ''::text)
            ELSE NULL::text
        END AS subject,
        CASE
            WHEN classified.task_type_key = 'dispatch_exception_review'::text THEN NULLIF(btrim(classified.metadata ->> 'dispatch_exception_reason'::text), ''::text)
            ELSE NULL::text
        END AS dispatch_exception_reason,
        CASE
            WHEN classified.task_type_key = 'dispatch_exception_review'::text AND jsonb_typeof(classified.metadata -> 'allowed_ndr_actions'::text) = 'array'::text THEN classified.metadata -> 'allowed_ndr_actions'::text
            WHEN (classified.metadata ->> 'source'::text) = 'console_manual'::text AND jsonb_typeof(classified.metadata -> 'allowed_actions'::text) = 'array'::text THEN classified.metadata -> 'allowed_actions'::text
            ELSE NULL::jsonb
        END AS allowed_actions,
        CASE
            WHEN classified.task_type_key = 'dispatch_exception_review'::text AND jsonb_typeof(classified.metadata -> 'evidence_required'::text) = 'boolean'::text THEN (classified.metadata ->> 'evidence_required'::text)::boolean
            ELSE NULL::boolean
        END AS evidence_required,
        CASE
            WHEN (classified.metadata ->> 'source'::text) = 'console_manual'::text THEN NULLIF(btrim(classified.metadata ->> 'description'::text), ''::text)
            ELSE NULL::text
        END AS description
   FROM classified
     LEFT JOIN public.route_stops exposed_rs ON classified.resource_type = 'route_stop'::text AND classified.resource_id = exposed_rs.id AND classified.organization_id = exposed_rs.organization_id AND (classified.client_id IS NULL OR classified.client_id = exposed_rs.client_id)
     LEFT JOIN public.route_runs exposed_rr ON classified.resource_type = 'route_stop'::text AND exposed_rr.id = exposed_rs.route_run_id AND exposed_rr.organization_id = exposed_rs.organization_id AND public.route_run_actor_can_read_v1(exposed_rr.organization_id, exposed_rr.id, exposed_rr.driver_user_id);


DO $settings$
DECLARE
  v_setting record;
  v_next jsonb;
BEGIN
  FOR v_setting IN
    SELECT s.category, s.scope_type, s.scope_id, sv.value, sv.schema_version
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
      AND sv.category = s.category AND sv.scope_hash = s.scope_hash
    WHERE (s.category = 'ui_read_registry'
        AND ((s.scope_type = public.get_root_scope_type_key_v1() AND s.scope_id IS NULL) OR s.scope_type = 'tenant'))
      OR s.category = 'task_type_catalog'
    ORDER BY s.category, s.scope_id NULLS FIRST
    FOR UPDATE OF s, sv
  LOOP
    IF v_setting.category = 'ui_read_registry' THEN
      SELECT jsonb_set(v_setting.value, '{resources}', jsonb_agg(CASE
          WHEN r->>'key' = 'tasks' AND NOT (r->'select' ? 'description')
            THEN jsonb_set(r, '{select}', (r->'select') || '["description"]'::jsonb)
          ELSE r END ORDER BY ordinal))
        INTO v_next
      FROM jsonb_array_elements(v_setting.value->'resources') WITH ORDINALITY AS resources(r, ordinal);
    ELSE
      SELECT jsonb_set(v_setting.value, '{task_types}', jsonb_agg(CASE
          WHEN item->>'key' = 'manual_review' AND item#>'{metadata,manual_create}' IS NULL
            THEN jsonb_set(item, '{metadata}', COALESCE(item->'metadata', '{}'::jsonb) || '{"manual_create":true}'::jsonb)
          ELSE item END ORDER BY ordinal))
        INTO v_next
      FROM jsonb_array_elements(v_setting.value->'task_types') WITH ORDINALITY AS items(item, ordinal);
      IF v_next IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_next->'task_types') item WHERE item->>'key' = 'general_task'
      ) THEN
        v_next := jsonb_set(v_next, '{task_types}', $json$[{
          "key":"general_task","name":"General task",
          "description":"A piece of work a person writes down for the team.",
          "enabled":true,"default_priority":50,"default_queue_key":"default",
          "metadata":{"manual_create":true,"allowed_actions":["resolve","escalate","snooze"],
            "console_path":"/workflows/review-queue","console_focus_param":"focus","console_focus_source":"id"}
        }]$json$::jsonb || (v_next->'task_types'));
      END IF;
    END IF;
    IF v_next IS NOT NULL AND v_next IS DISTINCT FROM v_setting.value THEN
      PERFORM public.upsert_settings_value_v1(v_setting.category, v_setting.scope_type, v_setting.scope_id, v_next,
        'migration:20261225190100_console_manual_tasks_v1.sql', v_setting.schema_version,
        'Let staff create tasks by hand and read their notes');
    END IF;
  END LOOP;
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
END;
$settings$;

COMMIT;
