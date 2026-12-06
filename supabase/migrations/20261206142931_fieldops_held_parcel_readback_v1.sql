BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '10s';

-- Supports the shared per-parcel active-hold lookup in route_stop_state_readback_v1.
CREATE INDEX IF NOT EXISTS idx_shipment_holds_org_parcel_active_v1
  ON public.shipment_holds (organization_id, parcel_id, created_at DESC, id DESC)
  WHERE status IN ('open', 'escalated');

-- Shared by FieldOps stop detail/tasks and the Console route manifest.
-- Additive update on top of 20261205160248_route_stop_state_readback_v1.sql:
-- normalizes held parcel severity codes exclusively from the open/escalated
-- shipment_holds row (never falling through to stop failure reason_code) and
-- exposes additive hold_id and hold_status on held parcels.
CREATE OR REPLACE FUNCTION workflow_handlers.route_stop_state_readback_v1(
  p_stop_id UUID,
  p_include_parcels BOOLEAN,
  p_active_role TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE
  stop RECORD;
  attempt RECORD;
  recorded_status TEXT;
  state TEXT;
  proof JSONB;
  reason_code TEXT;
  closed_at TEXT;
  actions JSONB := '[]'::jsonb;
  parcels JSONB;
  actor UUID := auth.uid();
BEGIN
  SELECT rs.id, rs.organization_id, rs.client_id, rs.shipment_id, rs.metadata,
    rr.id AS route_id, rr.driver_user_id, rr.status AS run_status, rr.ended_at, rr.metadata AS run_metadata
  INTO stop
  FROM public.route_stops rs
  JOIN public.route_runs rr ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
  WHERE rs.id = p_stop_id
    AND actor IS NOT NULL
    AND rs.organization_id = public.current_user_org_id()
    AND public.current_user_scope_type() = 'tenant'
    AND (NOT COALESCE(auth.jwt() ? 'organization_id', FALSE)
         OR lower(auth.jwt()->>'organization_id') = rs.organization_id::text);
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF stop.driver_user_id IS DISTINCT FROM actor
     AND NOT COALESCE(public.route_run_actor_can_read_v1(stop.organization_id, stop.route_id, stop.driver_user_id), FALSE) THEN
    IF p_active_role IS NULL THEN
      RETURN NULL;
    END IF;
    BEGIN
      IF public.fieldops_route_read_role_v1(p_active_role, stop.organization_id, 'routes')
           NOT IN ('dispatcher', 'supervisor', 'loader') THEN
        RETURN NULL;
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      RETURN NULL;
    END;
  END IF;

  recorded_status := NULLIF(lower(btrim(stop.metadata->>'status')), '');
  proof := stop.metadata->'last_proof';
  state := CASE recorded_status
    WHEN 'done' THEN 'delivered'
    WHEN 'delivered' THEN 'delivered'
    WHEN 'failed' THEN 'failed'
    WHEN 'partial' THEN 'partial'
    WHEN 'held' THEN 'held'
    WHEN 'rto' THEN 'returned'
    WHEN 'returned' THEN 'returned'
    WHEN 'skipped' THEN 'skipped'
    WHEN 'canceled' THEN 'cancelled'
    WHEN 'cancelled' THEN 'cancelled'
    ELSE CASE WHEN COALESCE(recorded_status, 'pending') IN ('open', 'pending', 'assigned', 'in_progress')
      THEN 'open' ELSE 'unknown' END
  END;

  IF state = 'open' AND stop.run_status = 'completed'
     AND jsonb_typeof(stop.run_metadata #> '{route_closeout,remaining_stop_ids}') = 'array'
     AND (stop.run_metadata #> '{route_closeout,remaining_stop_ids}') ? stop.id::text THEN
    state := 'skipped';
    closed_at := to_jsonb(stop.ended_at) #>> '{}';
  END IF;

  IF state IN ('open', 'delivered', 'failed', 'partial') THEN
    SELECT CASE sa.delivery_attempt_outcome
        WHEN 'partial_delivery' THEN 'partial'
        WHEN 'not_delivered' THEN CASE WHEN sa.canonical_status = 'delivery_failed'
          OR sa.action_type = 'exception' THEN 'failed' END
        ELSE sa.delivery_attempt_outcome
      END AS outcome, sa.dispatch_exception_reason, sa.delivery_attempt_reason,
      sa.action_data, sa.delivery_attempted_at, sa.timestamp AS action_timestamp
    INTO attempt
    FROM public.shipment_actions sa
    WHERE sa.organization_id = stop.organization_id AND sa.client_id = stop.client_id
      AND sa.shipment_id = stop.shipment_id AND sa.action_data->>'route_stop_id' = stop.id::text
      AND (sa.delivery_attempt_outcome IS NOT NULL OR sa.action_data->>'outcome' IN ('delivered', 'failed', 'partial'))
    ORDER BY sa.timestamp DESC, sa.created_at DESC, sa.id DESC
    LIMIT 1;

    -- The canonical attempt also covers stops closed from the Console workflow.
    IF state = 'open' AND recorded_status IS NULL THEN
      state := CASE stop.metadata #>> '{delivery_completion,completion_kind}'
        WHEN 'full' THEN 'delivered'
        WHEN 'partial' THEN 'partial'
        ELSE CASE WHEN 'failed' IN (attempt.outcome, attempt.action_data->>'outcome') THEN 'failed' ELSE 'open' END
      END;
    END IF;
    IF state IN ('delivered', 'failed', 'partial') AND proof->>'outcome' = state THEN
      reason_code := COALESCE(NULLIF(proof #>> '{evidence,reason_code}', ''),
        NULLIF(proof #>> '{evidence,status_reason}', ''));
      closed_at := NULLIF(btrim(proof->>'submitted_at'), '');
    END IF;
    IF state IN ('delivered', 'partial') THEN
      closed_at := COALESCE(closed_at, NULLIF(btrim(stop.metadata #>> '{delivery_completion,completed_at}'), ''));
      reason_code := COALESCE(reason_code, stop.metadata #>> '{delivery_completion,status_reason}');
    END IF;
    IF state IN ('delivered', 'failed', 'partial')
       AND state IN (attempt.outcome, attempt.action_data->>'outcome') THEN
      reason_code := COALESCE(reason_code, attempt.dispatch_exception_reason, attempt.delivery_attempt_reason);
      closed_at := COALESCE(closed_at,
        NULLIF(btrim(attempt.action_data #>> '{delivery_completion,completed_at}'), ''),
        to_jsonb(attempt.delivery_attempted_at) #>> '{}',
        NULLIF(btrim(attempt.action_data #>> '{delivery_attempt,attempted_at}'), ''),
        to_jsonb(attempt.action_timestamp) #>> '{}');
    END IF;
  ELSIF state = 'returned' THEN
    SELECT to_jsonb(d.timestamp) #>> '{}' INTO closed_at
    FROM public.decision_log d
    WHERE d.organization_id = stop.organization_id AND d.resource_type = 'route_stop'
      AND d.resource_id = stop.id AND d.decision_category = 'fieldops_return_received'
      AND d.decision_point = 'mark_return_received' AND d.decision_outcome = 'rto'
    ORDER BY d.timestamp DESC, d.id DESC
    LIMIT 1;
  END IF;

  IF reason_code !~ '^[a-z0-9][a-z0-9_-]{0,63}$' THEN
    reason_code := NULL;
  END IF;
  IF closed_at IS NOT NULL AND NOT pg_input_is_valid(closed_at, 'timestamp with time zone') THEN
    closed_at := NULL;
  END IF;

  IF state IN ('open', 'held', 'failed', 'partial', 'skipped') THEN
    IF public.user_has_capability_v1('tasks.read', 'tenant', stop.organization_id)
       AND public.user_has_capability_v1('tasks.complete', 'tenant', stop.organization_id) THEN
      actions := actions || '["reschedule_stop"]'::jsonb;
    END IF;
    IF stop.shipment_id IS NOT NULL
       AND public.user_has_capability_v1('hold.write', 'tenant', stop.organization_id) THEN
      actions := actions || '["flag_damage_hold"]'::jsonb;
    END IF;
  END IF;
  IF state IN ('failed', 'partial', 'skipped', 'cancelled')
     AND public.user_has_capability_v1('returns.write', 'tenant', stop.organization_id) THEN
    actions := actions || '["mark_return_received"]'::jsonb;
  END IF;

  IF p_include_parcels THEN
    SELECT COALESCE(jsonb_agg((jsonb_build_object(
      'id', COALESCE(b.id, s.id),
      'state', CASE
        WHEN hold.id IS NOT NULL THEN 'held'
        WHEN b.status IN ('delivered', 'failed', 'missing', 'damaged') THEN b.status
        WHEN b.status IN ('rto', 'returned') THEN 'returned'
        WHEN state IN ('failed', 'returned') OR (b.id IS NULL AND state = 'delivered') THEN state
        WHEN b.status = 'scanned' THEN 'scanned'
        ELSE 'pending'
      END,
      'reason_code', CASE
        WHEN hold.id IS NOT NULL THEN CASE
          WHEN lower(btrim(hold.severity_id)) ~ '^[a-z0-9][a-z0-9_-]{0,63}$'
            THEN lower(btrim(hold.severity_id))
          ELSE NULL
        END
        WHEN state = 'failed' AND COALESCE(b.status, 'pending') IN ('pending', 'scanned') THEN reason_code
        ELSE NULL
      END,
      'closed_at', CASE
        WHEN hold.id IS NOT NULL THEN to_jsonb(hold.created_at) #>> '{}'
        WHEN b.status = 'delivered' THEN to_jsonb(b.delivered_at) #>> '{}'
        WHEN state IN ('failed', 'returned') AND COALESCE(b.status, 'pending') IN ('pending', 'scanned') THEN closed_at
        WHEN b.id IS NULL AND state = 'delivered' THEN closed_at
        ELSE NULL
      END
    ) || CASE
      WHEN hold.id IS NOT NULL THEN jsonb_build_object(
        'hold_id', hold.id,
        'hold_status', hold.status
      )
      ELSE '{}'::jsonb
    END) ORDER BY b.box_number, b.id), '[]'::jsonb)
    INTO parcels
    FROM public.shipments s
    LEFT JOIN public.shipment_boxes b
      ON b.shipment_id = s.id AND b.organization_id = s.organization_id AND b.client_id = s.client_id
    LEFT JOIN LATERAL (
      SELECT h.id, h.status, h.severity_id, h.created_at
      FROM public.shipment_holds h
      WHERE h.organization_id = s.organization_id AND h.parcel_id = COALESCE(b.id, s.id)
        AND h.status IN ('open', 'escalated')
      ORDER BY h.created_at DESC, h.id DESC
      LIMIT 1
    ) hold ON TRUE
    WHERE s.id = stop.shipment_id AND s.organization_id = stop.organization_id AND s.client_id = stop.client_id;
  END IF;

  RETURN jsonb_build_object(
    'state', state,
    'reason_code', reason_code,
    'closed_at', closed_at,
    'allowed_actions', actions
  ) || CASE WHEN p_include_parcels THEN jsonb_build_object('parcels', parcels) ELSE '{}'::jsonb END;
END;
$function$;

REVOKE ALL ON FUNCTION workflow_handlers.route_stop_state_readback_v1(UUID, BOOLEAN, TEXT)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION workflow_handlers.route_stop_state_readback_v1(UUID, BOOLEAN, TEXT)
  TO authenticated, service_role, ui_rpc_executor;

COMMIT;
