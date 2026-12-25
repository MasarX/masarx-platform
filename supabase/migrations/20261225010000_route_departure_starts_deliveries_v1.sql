-- Confirming departure moves the run's delivery shipments out for delivery.
--
-- Departure only updated route_runs. The out_for_delivery effect was mapped to completing a
-- warehouse_load_vehicle task, which no runtime path creates, so shipments stayed pending and customer
-- live tracking, which requires out_for_delivery, never started.
--
-- The target status stays in task_completion_effects_policy (warehouse_load_vehicle). The statuses that
-- may move are a new departure section of shipment_operation_policy, beside the other operations.
--
-- Effective grants: both functions run as their owner; confirm_route_run_departure_v1 keeps service_role
-- only, and route_run_start_deliveries_v1 has no application grant.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

UPDATE public.schema_registry
   SET schema = jsonb_set(schema, '{properties,departure}', '{
     "type": "object",
     "required": ["allowed_statuses"],
     "properties": {"allowed_statuses": {"type": "array", "items": {"type": "string", "minLength": 1}, "uniqueItems": true}},
     "additionalProperties": false
   }'::jsonb)
 WHERE category = 'shipment_operation_policy' AND version = 1;

DO $migration$
DECLARE
  v_setting RECORD;
BEGIN
  SELECT sv.value, sv.schema_version
    INTO STRICT v_setting
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
   WHERE s.category = 'shipment_operation_policy'
     AND s.scope_type = 'global'
     FOR UPDATE OF s;

  IF NOT v_setting.value ? 'departure' THEN
    PERFORM public.upsert_settings_value_v1(
      'shipment_operation_policy', 'global', NULL::uuid,
      v_setting.value || jsonb_build_object('departure', jsonb_build_object(
        'allowed_statuses',
        jsonb_build_array('pending', 'created', 'pending_dispatch', 'in_transit', 'delivery_failed')
      )),
      'migration:20261225010000_route_departure_starts_deliveries_v1.sql', v_setting.schema_version,
      'List the shipment statuses that route departure may move out for delivery'
    );
  END IF;
END;
$migration$;

CREATE OR REPLACE FUNCTION public.route_run_start_deliveries_v1(
  p_route_run_id UUID,
  p_actor_user_id UUID,
  p_departed_at TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, workflow_handlers, extensions, pg_temp
AS $function$
DECLARE
  v_system CONSTANT TEXT := 'route_departure';
  v_ship RECORD;
  v_scope JSONB := NULL;
  v_ship_scope JSONB;
  v_effect_row RECORD;
  v_effect JSONB := '{}'::jsonb;
  v_effect_resolution_id UUID;
  v_guard_row RECORD;
  v_allowed_statuses JSONB := '[]'::jsonb;
  v_target_status TEXT;
  v_action_id UUID;
  v_updated INT := 0;
  v_skipped JSONB := '[]'::jsonb;
BEGIN
  -- Take the row locks in one order before reading any status.
  PERFORM 1
    FROM public.shipments s
   WHERE (s.id, s.client_id) IN (
     SELECT rs.shipment_id, rs.client_id
       FROM public.route_stops rs
      WHERE rs.route_run_id = p_route_run_id
        AND rs.stop_kind = 'delivery'
        AND rs.metadata->>'shipment_action' IS NULL
   )
   ORDER BY s.id
     FOR UPDATE OF s;

  FOR v_ship IN
    SELECT DISTINCT ON (s.client_id, s.sender_id, s.id)
           s.id, s.organization_id, s.client_id, s.sender_id, s.status, rs.id AS route_stop_id
      FROM public.route_stops rs
      JOIN public.shipments s
        ON s.id = rs.shipment_id
       AND s.client_id = rs.client_id
       AND s.organization_id = rs.organization_id
      LEFT JOIN LATERAL (
        SELECT t.status
          FROM public.tasks t
          JOIN public.task_types tt ON tt.id = t.task_type_id AND tt.organization_id = t.organization_id
         WHERE t.organization_id = rs.organization_id
           AND tt.key = 'route_stop_execute'
           AND t.resource_type = 'route_stop'
           AND t.resource_id = rs.id
         ORDER BY t.created_at DESC, t.id DESC
         LIMIT 1
      ) task ON TRUE
     WHERE rs.route_run_id = p_route_run_id
       AND rs.stop_kind = 'delivery'
       AND rs.metadata->>'shipment_action' IS NULL
       AND COALESCE(task.status, '') NOT IN ('completed', 'canceled')
     ORDER BY s.client_id, s.sender_id, s.id, rs.sequence_order, rs.id
  LOOP
    v_ship_scope := jsonb_strip_nulls(jsonb_build_object(
      'organization_id', v_ship.organization_id,
      'client_id', v_ship.client_id,
      'sender_id', v_ship.sender_id
    ));

    IF v_scope IS DISTINCT FROM v_ship_scope THEN
      v_scope := v_ship_scope;

      SELECT * INTO v_effect_row
        FROM public.resolve_settings_row_from_policy_context_v1('task_completion_effects_policy', v_scope)
       LIMIT 1;
      v_effect := COALESCE(v_effect_row.value #> '{task_type_map,warehouse_load_vehicle}', '{}'::jsonb);
      v_target_status := lower(NULLIF(btrim(COALESCE(v_effect->>'shipment_status', '')), ''));
      v_effect_resolution_id := NULL;
      IF v_effect_row.settings_id IS NOT NULL THEN
        v_effect_resolution_id := public.log_settings_resolution(
          p_organization_id := v_ship.organization_id,
          p_category := 'task_completion_effects_policy',
          p_winning_scope_type := v_effect_row.scope_type,
          p_winning_scope_id := v_effect_row.scope_id,
          p_winning_settings_id := v_effect_row.settings_id,
          p_winning_settings_version_id := v_effect_row.settings_version_id,
          p_winning_version := v_effect_row.version,
          p_scope_path := v_effect_row.scope_path,
          p_inputs := jsonb_build_object('task_type_key', 'warehouse_load_vehicle', 'route_run_id', p_route_run_id)
        );
      END IF;

      SELECT * INTO v_guard_row
        FROM public.resolve_settings_row_from_context('shipment_operation_policy', v_scope)
       LIMIT 1;
      -- Rows saved before this section existed fall back to the global list.
      IF NOT COALESCE(v_guard_row.value ? 'departure', FALSE) THEN
        SELECT * INTO v_guard_row
          FROM public.resolve_settings_row_from_context('shipment_operation_policy', '{}'::jsonb)
         LIMIT 1;
      END IF;
      v_allowed_statuses := COALESCE(v_guard_row.value #> '{departure,allowed_statuses}', '[]'::jsonb);
    END IF;

    IF v_ship.status = v_target_status THEN
      CONTINUE;
    END IF;

    IF v_target_status IS NULL
       OR NOT workflow_handlers.shipment_status_allowed_v1(v_ship.status, v_allowed_statuses) THEN
      PERFORM public.log_decision(
        p_organization_id := v_ship.organization_id,
        p_decision_category := 'dispatch',
        p_resource_type := 'shipment',
        p_resource_id := v_ship.id,
        p_decision_point := v_system,
        p_decision_outcome := 'skipped',
        p_performed_by_system := v_system,
        p_correlation_id := public.current_correlation_id(),
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'route_run_id', p_route_run_id,
          'route_stop_id', v_ship.route_stop_id,
          'actor_user_id', p_actor_user_id,
          'previous_status', v_ship.status,
          'target_status', v_target_status,
          'allowed_statuses', v_allowed_statuses,
          'shipment_operation_policy_version_id', v_guard_row.settings_version_id
        )),
        p_decision_reason := CASE WHEN v_target_status IS NULL THEN 'no_effect_spec'
                                  ELSE 'shipment_status_not_allowed' END,
        p_settings_resolution_id := v_effect_resolution_id
      );
      v_skipped := v_skipped || jsonb_build_array(
        jsonb_build_object('shipment_id', v_ship.id, 'status', v_ship.status)
      );
      CONTINUE;
    END IF;

    UPDATE public.shipments s
       SET status = v_target_status,
           status_updated_at = p_departed_at,
           updated_at = workflow_now()
     WHERE s.id = v_ship.id
       AND s.client_id = v_ship.client_id;

    v_action_id := workflow_handlers.record_shipment_action_v1(
      p_shipment_id := v_ship.id,
      p_action_type := COALESCE(lower(NULLIF(btrim(COALESCE(v_effect->>'action_type', '')), '')), 'status_change'),
      p_action_category := COALESCE(lower(NULLIF(btrim(COALESCE(v_effect->>'action_category', '')), '')), 'operational'),
      p_action_data := jsonb_strip_nulls(jsonb_build_object(
        'idempotency_key', format('route-departure:%s', p_route_run_id),
        'route_run_id', p_route_run_id,
        'route_stop_id', v_ship.route_stop_id,
        'actor_user_id', p_actor_user_id,
        'previous_status', v_ship.status,
        'settings_resolution_id', v_effect_resolution_id
      )),
      p_canonical_status := v_target_status,
      p_performed_by_system := v_system,
      p_action_timestamp := p_departed_at
    );

    UPDATE public.shipment_actions sa
       SET performed_by_user_id = p_actor_user_id
     WHERE sa.id = v_action_id;

    PERFORM public.log_decision(
      p_organization_id := v_ship.organization_id,
      p_decision_category := 'dispatch',
      p_resource_type := 'shipment',
      p_resource_id := v_ship.id,
      p_decision_point := v_system,
      p_decision_outcome := 'status_changed',
      p_performed_by_system := v_system,
      p_correlation_id := public.current_correlation_id(),
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'route_run_id', p_route_run_id,
        'route_stop_id', v_ship.route_stop_id,
        'actor_user_id', p_actor_user_id,
        'previous_status', v_ship.status,
        'new_status', v_target_status,
        'shipment_action_id', v_action_id,
        'shipment_operation_policy_version_id', v_guard_row.settings_version_id
      )),
      p_decision_reason := NULL,
      p_settings_resolution_id := v_effect_resolution_id
    );
    v_updated := v_updated + 1;
  END LOOP;

  RETURN jsonb_build_object('updated_count', v_updated, 'skipped', v_skipped);
END;
$function$;

COMMENT ON FUNCTION public.route_run_start_deliveries_v1(UUID, UUID, TIMESTAMPTZ)
  IS 'Internal departure step. Moves the shipments of a run''s open delivery stops to the policy status for a loaded vehicle, only from the statuses in shipment_operation_policy.departure, with a shipment action, domain event and decision for each.';

REVOKE ALL ON FUNCTION public.route_run_start_deliveries_v1(UUID, UUID, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.confirm_route_run_departure_v1(
  p_input JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
SET row_security = on
AS $function$
DECLARE
  v_actor_id UUID := auth.uid();
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_org_id UUID := public.current_user_org_id();
  v_input JSONB := COALESCE(p_input, '{}'::jsonb);
  v_route_run_id UUID := NULL;
  v_route_stop_id UUID := NULL;
  v_task_id UUID := NULL;
  v_ops_session_id UUID := NULL;
  v_route_run public.route_runs%ROWTYPE;
  v_has_routes_write BOOLEAN := FALSE;
  v_scan_out JSONB := '{}'::jsonb;
  v_existing_departure JSONB := '{}'::jsonb;
  v_route_departure JSONB := '{}'::jsonb;
  v_effective_status TEXT := NULL;
BEGIN
  IF jsonb_typeof(v_input) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'confirm_route_run_departure_v1 requires object input'
      USING ERRCODE = '22023';
  END IF;

  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'confirm_route_run_departure_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  IF v_scope_type = 'tenant' AND v_scope_id IS NULL THEN
    v_scope_id := v_org_id;
  END IF;

  PERFORM public.assert_capability_v1('tasks.complete', v_scope_type, v_scope_id);
  v_has_routes_write := public.user_has_capability_v1('routes.write', v_scope_type, v_scope_id);

  BEGIN
    v_route_run_id := NULLIF(btrim(COALESCE(v_input->>'route_run_id', '')), '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'confirm_route_run_departure_v1 invalid route_run_id'
      USING ERRCODE = '22P02';
  END;
  BEGIN
    v_route_stop_id := NULLIF(btrim(COALESCE(v_input->>'route_stop_id', '')), '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'confirm_route_run_departure_v1 invalid route_stop_id'
      USING ERRCODE = '22P02';
  END;
  BEGIN
    v_task_id := NULLIF(btrim(COALESCE(v_input->>'task_id', '')), '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'confirm_route_run_departure_v1 invalid task_id'
      USING ERRCODE = '22P02';
  END;
  BEGIN
    v_ops_session_id := NULLIF(btrim(COALESCE(v_input->>'ops_session_id', '')), '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'confirm_route_run_departure_v1 invalid ops_session_id'
      USING ERRCODE = '22P02';
  END;

  IF v_route_run_id IS NULL THEN
    RAISE EXCEPTION 'confirm_route_run_departure_v1 requires route_run_id'
      USING ERRCODE = '23514';
  END IF;

  SELECT *
    INTO v_route_run
    FROM public.route_runs rr
   WHERE rr.id = v_route_run_id
   LIMIT 1
   FOR UPDATE OF rr;

  IF v_route_run.id IS NULL THEN
    RAISE EXCEPTION 'confirm_route_run_departure_v1 route_run % not found', v_route_run_id
      USING ERRCODE = '23503';
  END IF;

  IF NOT public.is_platform_user() AND v_org_id IS NOT NULL AND v_route_run.organization_id IS DISTINCT FROM v_org_id THEN
    RAISE EXCEPTION 'confirm_route_run_departure_v1 route_run % is outside the current organization', v_route_run_id
      USING ERRCODE = '42501';
  END IF;

  IF NOT public.route_run_actor_can_read_v1(
    v_route_run.organization_id,
    v_route_run.id,
    v_route_run.driver_user_id
  ) THEN
    RAISE EXCEPTION 'confirm_route_run_departure_v1 route_run % is not visible to the current actor', v_route_run_id
      USING ERRCODE = '42501';
  END IF;

  IF v_scope_type = 'tenant'
     AND v_route_run.driver_user_id IS NOT NULL
     AND v_route_run.driver_user_id <> v_actor_id
     AND NOT v_has_routes_write THEN
    RAISE EXCEPTION 'confirm_route_run_departure_v1 requires route ownership'
      USING ERRCODE = '42501';
  END IF;

  IF lower(COALESCE(v_route_run.status, '')) IN ('completed', 'canceled') THEN
    RAISE EXCEPTION 'confirm_route_run_departure_v1 cannot mutate terminal route_run status %', v_route_run.status
      USING ERRCODE = '23514';
  END IF;

  IF v_route_stop_id IS NOT NULL THEN
    PERFORM 1
      FROM public.route_stops rs
     WHERE rs.id = v_route_stop_id
       AND rs.route_run_id = v_route_run.id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'confirm_route_run_departure_v1 route_stop % is outside route_run %', v_route_stop_id, v_route_run_id
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF v_task_id IS NOT NULL THEN
    PERFORM 1
      FROM public.tasks t
      JOIN public.route_stops rs
        ON t.resource_type = 'route_stop'
       AND rs.id = t.resource_id
     WHERE t.id = v_task_id
       AND rs.route_run_id = v_route_run.id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'confirm_route_run_departure_v1 task % is outside route_run %', v_task_id, v_route_run_id
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF v_ops_session_id IS NOT NULL THEN
    PERFORM 1
      FROM public.ops_sessions s
     WHERE s.id = v_ops_session_id
       AND s.organization_id = v_route_run.organization_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'confirm_route_run_departure_v1 ops_session % not found for route organization', v_ops_session_id
        USING ERRCODE = '23503';
    END IF;
  END IF;

  v_scan_out := COALESCE(public.route_run_scan_out_reconciliation_v1(v_route_run.id), '{}'::jsonb);
  IF COALESCE((v_scan_out->>'ready_for_departure')::BOOLEAN, FALSE) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION
      'confirm_route_run_departure_v1 route_run % is not ready for departure (missing %, unexpected %)',
      v_route_run.id,
      COALESCE(v_scan_out->>'missing_stop_count', '0'),
      COALESCE(v_scan_out->>'unexpected_scan_count', '0')
      USING ERRCODE = '23514';
  END IF;

  v_existing_departure := COALESCE(v_route_run.metadata->'route_departure', '{}'::jsonb);
  IF jsonb_typeof(v_existing_departure) IS DISTINCT FROM 'object' THEN
    v_existing_departure := '{}'::jsonb;
  END IF;

  IF NULLIF(COALESCE(v_existing_departure->>'confirmed_at', ''), '') IS NOT NULL THEN
    RETURN jsonb_strip_nulls(
      jsonb_build_object(
        'route_run_id', v_route_run.id,
        'status', v_route_run.status,
        'started_at', v_route_run.started_at,
        'scan_out', v_scan_out,
        'route_departure', v_existing_departure
      )
    );
  END IF;

  v_effective_status :=
    CASE
      WHEN lower(COALESCE(v_route_run.status, '')) = 'planned' THEN 'in_progress'
      ELSE v_route_run.status
    END;

  v_route_departure := jsonb_strip_nulls(
    jsonb_build_object(
      'confirmed_at', workflow_now(),
      'confirmed_by_user_id', v_actor_id,
      'route_stop_id', v_route_stop_id,
      'task_id', v_task_id,
      'ops_session_id', v_ops_session_id,
      'scan_out', v_scan_out
    )
  );

  v_route_departure := v_route_departure || jsonb_build_object(
    'shipment_status',
    public.route_run_start_deliveries_v1(
      v_route_run.id, v_actor_id, (v_route_departure->>'confirmed_at')::timestamptz
    )
  );

  UPDATE public.route_runs rr
     SET status = v_effective_status,
         started_at = COALESCE(rr.started_at, workflow_now()),
         metadata = jsonb_set(
           COALESCE(rr.metadata, '{}'::jsonb),
           '{route_departure}',
           v_route_departure,
           TRUE
         ),
         updated_at = workflow_now()
   WHERE rr.id = v_route_run.id;

  RETURN jsonb_strip_nulls(
    jsonb_build_object(
      'route_run_id', v_route_run.id,
      'status', v_effective_status,
      'started_at', COALESCE(v_route_run.started_at, workflow_now()),
      'scan_out', v_scan_out,
      'route_departure', v_route_departure
    )
  );
END;
$function$;

COMMENT ON FUNCTION public.confirm_route_run_departure_v1(JSONB)
  IS 'Confirm route departure after canonical route-load scans reconcile to the planned route_stop shipment set. Moves the open delivery stops'' shipments out for delivery in the same transaction and persists the departure audit snapshot under route_runs.metadata.route_departure.';

REVOKE ALL ON FUNCTION public.confirm_route_run_departure_v1(JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.confirm_route_run_departure_v1(JSONB) FROM anon;
REVOKE ALL ON FUNCTION public.confirm_route_run_departure_v1(JSONB) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_route_run_departure_v1(JSONB) TO service_role;

COMMIT;
