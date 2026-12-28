-- Issue #1267: Eliminate the shipment row lock on public tracking polls.
-- Replaces FOR SHARE OF s in public_tracking_live_payload_v1 with:
--   1. A lock-free read-only fast path for non-area polls, active cooldowns, and
--      cached cells still inside their 60-second refresh interval.
--   2. A per-shipment non-blocking advisory lock (pg_try_advisory_xact_lock) only
--      during the periodic cell refresh, paired with pg_advisory_xact_lock in
--      remove_ended_public_tracking_live_cell_v1 so leaving out_for_delivery
--      still removes any concurrent cell without locking public.shipments on reads.
--   3. UPDATE-first cell refreshes so periodic updates never invoke the parent
--      shipments FK lock, plus a bounded lock_timeout guard on first-time INSERT
--      so a concurrent FOR UPDATE on shipments can never deadlock with the trigger.
BEGIN;

SET LOCAL lock_timeout TO '30s';

CREATE OR REPLACE FUNCTION public.remove_ended_public_tracking_live_cell_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'public_tracking_live_cell:' || OLD.client_id::text || ':' || OLD.id::text,
      0::bigint
    )
  );

  WITH removed AS (
    DELETE FROM public.public_tracking_live_cells
    WHERE (client_id, shipment_id) = (OLD.client_id, OLD.id)
    RETURNING shipment_id, client_id, sampled_at
  )
  INSERT INTO public.public_tracking_live_cell_cooldowns AS cooldown (shipment_id, client_id, sampled_at)
  SELECT removed.shipment_id, removed.client_id, removed.sampled_at
  FROM removed
  ON CONFLICT (shipment_id, client_id) DO UPDATE
  SET sampled_at = greatest(cooldown.sampled_at, EXCLUDED.sampled_at);

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.remove_ended_public_tracking_live_cell_v1()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.remove_ended_public_tracking_live_cell_v1() TO postgres, ui_rpc_executor;

CREATE OR REPLACE FUNCTION public.public_tracking_live_payload_v1(p_session_id uuid, p_policy jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_session record;
  v_stop record;
  v_ping record;
  v_existing_cell record;
  v_cell jsonb;
  v_new_bounds jsonb;
  v_stops_ahead integer;
  v_at_previous boolean;
  v_grid_m integer;
  v_lat_step numeric;
  v_lng_step numeric;
  v_south numeric;
  v_west numeric;
  v_eta_start timestamptz;
  v_eta_end timestamptz;
  v_status text;
  v_now timestamptz := workflow_now();
  v_stale_before timestamptz;
  v_refresh_before timestamptz;
  v_lock_key bigint;
  v_still_active boolean;
  v_updated integer;
  v_prev_lock_timeout text;
BEGIN
  IF NOT public.public_tracking_bool_v1(p_policy, '{live_delivery,eta_enabled}', true) THEN
    RETURN NULL;
  END IF;

  SELECT ts.*, s.promised_window_start_at, s.promised_window_end_at
  INTO v_session
  FROM public.tracking_sessions ts
  JOIN public.shipments s ON (s.id, s.client_id, s.organization_id) =
    (ts.shipment_id, ts.client_id, ts.organization_id)
  WHERE ts.id = p_session_id AND ts.status = 'active'
    AND (ts.expires_at IS NULL OR ts.expires_at > v_now)
    AND s.status = 'out_for_delivery';

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT rs.*, rr.driver_user_id, rr.started_at,
         COALESCE(assignment.is_partner, false) AS partner_run
  INTO v_stop
  FROM public.route_stops rs
  JOIN public.route_runs rr ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
  LEFT JOIN LATERAL (
    SELECT COALESCE(public.lookup_value_meta_bool(
      'route_assignment_mode', rra.assignment_mode, 'is_partner', true
    ), true) AS is_partner
    FROM public.route_run_assignments rra
    WHERE rra.route_run_id = rr.id AND rra.organization_id = rr.organization_id
      AND rra.assignment_status IN ('assigned', 'acknowledged', 'accepted')
    ORDER BY rra.assignment_version DESC
    LIMIT 1
  ) assignment ON true
  WHERE (rs.shipment_id, rs.client_id, rs.organization_id) =
    (v_session.shipment_id, v_session.client_id, v_session.organization_id)
    AND rs.stop_kind = 'delivery'
    AND rs.metadata->>'shipment_action' IS NULL
    AND rr.status = 'in_progress' AND rr.started_at IS NOT NULL AND rr.ended_at IS NULL
  ORDER BY rs.created_at DESC, rs.id DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  WITH open_stops AS (
    SELECT rs.sequence_order, t.status_reason
    FROM public.route_stops rs
    LEFT JOIN LATERAL (
      SELECT tasks.status, tasks.status_reason
      FROM public.tasks
      JOIN public.task_types tt ON tt.id = tasks.task_type_id
      WHERE tasks.organization_id = v_stop.organization_id
        AND tt.organization_id = v_stop.organization_id AND tt.key = 'route_stop_execute'
        AND tasks.resource_type = 'route_stop' AND tasks.resource_id = rs.id
      ORDER BY tasks.created_at DESC, tasks.id DESC
      LIMIT 1
    ) t ON true
    WHERE rs.route_run_id = v_stop.route_run_id AND rs.organization_id = v_stop.organization_id
      AND rs.sequence_order <= v_stop.sequence_order
      AND rs.metadata->>'shipment_action' IS NULL
      AND (t.status IS NULL OR t.status NOT IN ('completed', 'canceled'))
  )
  SELECT count(*) FILTER (WHERE sequence_order < v_stop.sequence_order),
         COALESCE(bool_or(status_reason = 'arrived') FILTER (WHERE sequence_order < v_stop.sequence_order), false)
  INTO v_stops_ahead, v_at_previous
  FROM open_stops
  HAVING bool_or(sequence_order = v_stop.sequence_order);

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT v_now - make_interval(secs =>
           public.public_tracking_int_v1(p_policy, '{live_delivery,stale_after_seconds}', max_age_seconds, 60, max_age_seconds)),
         v_now - refresh_interval
    INTO STRICT v_stale_before, v_refresh_before
  FROM public.public_tracking_live_cell_limits_v1();

  SELECT p.actor_user_id, p.captured_at,
         ST_Y(p.coordinates::geometry)::numeric AS latitude,
         ST_X(p.coordinates::geometry)::numeric AS longitude
  INTO v_ping
  FROM public.location_pings p
  WHERE p.organization_id = v_stop.organization_id AND p.route_run_id = v_stop.route_run_id
    AND p.actor_user_id = v_stop.driver_user_id
    AND p.captured_at >= greatest(v_stop.started_at, v_stale_before)
    AND p.captured_at <= v_now
  ORDER BY p.captured_at DESC, p.id DESC
  LIMIT 1;

  IF v_ping.captured_at IS NULL THEN
    v_eta_start := COALESCE(v_stop.planned_window_start_at,
      v_session.promised_window_start_at);
    v_eta_end := COALESCE(v_stop.planned_window_end_at,
      v_session.promised_window_end_at);
    IF v_eta_start IS NULL OR v_eta_end IS NULL OR v_eta_end < v_eta_start THEN
      RETURN NULL;
    END IF;
    v_status := 'paused';
  ELSE
    v_eta_start := date_trunc('minute', v_ping.captured_at) + make_interval(mins =>
      v_stops_ahead * public.public_tracking_int_v1(p_policy, '{live_delivery,minutes_per_stop}', 8, 1, 60)
    );
    v_eta_end := v_eta_start + make_interval(mins =>
      public.public_tracking_int_v1(p_policy, '{live_delivery,eta_window_minutes}', 15, 1, 60)
    );
    v_status := 'hidden';

    IF public.public_tracking_bool_v1(p_policy, '{live_delivery,area_enabled}', false)
       AND (NOT v_stop.partner_run
         OR public.public_tracking_bool_v1(p_policy, '{live_delivery,partner_area_enabled}', false))
       AND NOT v_at_previous THEN
      IF v_stops_ahead > public.public_tracking_int_v1(p_policy, '{live_delivery,max_stops_ahead}', 3, 0, 20) THEN
        v_status := 'too_far';
      ELSIF public.public_tracking_int_v1(p_policy, '{live_delivery,max_stops_ahead}', 3, 0, 20) > 0
            AND abs(v_ping.latitude) < 85 THEN
        -- Fast read-only path: when an existing cell is still inside its refresh interval,
        -- return it with zero writes and zero locks on shipments or live_cells.
        SELECT cell.bounds, cell.sampled_at, cell.route_run_id, cell.actor_user_id, cell.captured_at
        INTO v_existing_cell
        FROM public.public_tracking_live_cells cell
        WHERE (cell.client_id, cell.shipment_id) = (v_stop.client_id, v_stop.shipment_id);

        IF FOUND AND v_existing_cell.sampled_at > v_refresh_before THEN
          IF v_existing_cell.route_run_id = v_stop.route_run_id
             AND v_existing_cell.actor_user_id = v_stop.driver_user_id
             AND v_existing_cell.captured_at >= v_stale_before THEN
            v_cell := v_existing_cell.bounds;
            v_status := 'live';
          END IF;
        ELSIF NOT EXISTS (
          SELECT 1
          FROM public.public_tracking_live_cell_cooldowns cooldown
          WHERE (cooldown.shipment_id, cooldown.client_id) = (v_stop.shipment_id, v_stop.client_id)
            AND cooldown.sampled_at > v_refresh_before
        ) THEN
          -- Refresh path (at most once per refresh interval): coordinate with end-of-delivery cleanup
          -- via a non-blocking per-shipment advisory lock instead of locking the shipment row.
          v_lock_key := pg_catalog.hashtextextended(
            'public_tracking_live_cell:' || v_stop.client_id::text || ':' || v_stop.shipment_id::text,
            0::bigint
          );

          IF pg_catalog.pg_try_advisory_xact_lock(v_lock_key) THEN
            -- Re-check shipment status and cooldown under the advisory lock before writing.
            SELECT EXISTS (
              SELECT 1
              FROM public.shipments s
              WHERE (s.id, s.client_id, s.organization_id) =
                (v_stop.shipment_id, v_stop.client_id, v_stop.organization_id)
                AND s.status = 'out_for_delivery'
            ) INTO v_still_active;

            IF NOT v_still_active THEN
              RETURN NULL;
            END IF;

            IF NOT EXISTS (
              SELECT 1
              FROM public.public_tracking_live_cell_cooldowns cooldown
              WHERE (cooldown.shipment_id, cooldown.client_id) = (v_stop.shipment_id, v_stop.client_id)
                AND cooldown.sampled_at > v_refresh_before
            ) THEN
              v_grid_m := public.public_tracking_int_v1(p_policy, '{live_delivery,grid_m}', 500, 300, 2000);
              -- Use fixed latitude bands and integral thousandths of a degree.
              v_lat_step := ceil(v_grid_m / 110.0) / 1000;
              v_south := floor(v_ping.latitude / v_lat_step) * v_lat_step;
              v_lng_step := ceil(v_grid_m / (110 * cos(radians(greatest(abs(v_south), abs(v_south + v_lat_step))::float8)))) / 1000;
              v_west := floor(v_ping.longitude / v_lng_step) * v_lng_step;
              v_new_bounds := jsonb_build_object(
                'south', round(v_south, 3), 'west', round(v_west, 3),
                'north', round(v_south + v_lat_step, 3), 'east', round(v_west + v_lng_step, 3)
              );

              -- Prefer UPDATE over INSERT so periodic refreshes never trigger the parent shipment FK lock.
              UPDATE public.public_tracking_live_cells cell
              SET route_run_id = v_stop.route_run_id,
                  actor_user_id = v_ping.actor_user_id,
                  captured_at = v_ping.captured_at,
                  sampled_at = v_now,
                  bounds = v_new_bounds
              WHERE (cell.client_id, cell.shipment_id) = (v_stop.client_id, v_stop.shipment_id)
                AND cell.sampled_at <= v_refresh_before;
              GET DIAGNOSTICS v_updated = ROW_COUNT;

              IF v_updated = 0 THEN
                -- Only insert when no row currently exists. Guard with a brief lock timeout so a
                -- concurrent exclusive shipment row lock can never deadlock with the end-of-delivery trigger.
                IF NOT EXISTS (
                  SELECT 1
                  FROM public.public_tracking_live_cells cell
                  WHERE (cell.client_id, cell.shipment_id) = (v_stop.client_id, v_stop.shipment_id)
                ) THEN
                  v_prev_lock_timeout := current_setting('lock_timeout');
                  BEGIN
                    PERFORM set_config('lock_timeout', '50ms', true);
                    INSERT INTO public.public_tracking_live_cells AS cell
                      (client_id, shipment_id, route_run_id, actor_user_id, captured_at, sampled_at, bounds)
                    VALUES (
                      v_stop.client_id, v_stop.shipment_id, v_stop.route_run_id, v_ping.actor_user_id,
                      v_ping.captured_at, v_now, v_new_bounds
                    )
                    ON CONFLICT (client_id, shipment_id) DO UPDATE
                    SET route_run_id = EXCLUDED.route_run_id, actor_user_id = EXCLUDED.actor_user_id,
                        captured_at = EXCLUDED.captured_at, sampled_at = EXCLUDED.sampled_at, bounds = EXCLUDED.bounds
                    WHERE cell.sampled_at <= v_refresh_before;
                  EXCEPTION
                    WHEN lock_not_available OR deadlock_detected THEN
                      NULL;
                  END;
                  PERFORM set_config('lock_timeout', v_prev_lock_timeout, true);
                END IF;
              END IF;
            END IF;
          END IF;

          SELECT cell.bounds INTO v_cell
          FROM public.public_tracking_live_cells cell
          WHERE (cell.client_id, cell.shipment_id) = (v_stop.client_id, v_stop.shipment_id)
            AND cell.route_run_id = v_stop.route_run_id AND cell.actor_user_id = v_stop.driver_user_id
            AND cell.captured_at >= v_stale_before;
          IF v_cell IS NOT NULL THEN
            v_status := 'live';
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'area', v_cell, 'status', v_status,
    'eta_window_start_at', v_eta_start, 'eta_window_end_at', v_eta_end,
    'stops_ahead', v_stops_ahead,
    'updated_at', date_trunc('minute', COALESCE(v_ping.captured_at, v_stop.updated_at))
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.public_tracking_live_payload_v1(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_tracking_live_payload_v1(uuid, jsonb) TO service_role;

COMMIT;
