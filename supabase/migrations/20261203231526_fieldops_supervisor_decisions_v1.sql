BEGIN;
SET LOCAL lock_timeout = '30s';

-- Queue state outlives audit partitions and is writable only by the decision RPC.
CREATE TABLE public.fieldops_supervisor_decisions (
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  resource_type TEXT NOT NULL,
  resource_id UUID NOT NULL,
  action TEXT NOT NULL,
  decision_log_id UUID NOT NULL,
  PRIMARY KEY (organization_id, resource_type, resource_id)
);

ALTER TABLE public.fieldops_supervisor_decisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.fieldops_supervisor_decisions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE public.fieldops_supervisor_decisions TO postgres;
CREATE POLICY fieldops_supervisor_decisions_internal ON public.fieldops_supervisor_decisions
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

INSERT INTO public.table_contracts (
  table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes
)
VALUES (
  'public', 'fieldops_supervisor_decisions', false, false, false,
  'Internal approvals queue state. Decision reason, actor and timestamp are recorded in decision_log.'
);

CREATE OR REPLACE FUNCTION public.submit_fieldops_supervisor_decision_v1(
  p_item_id TEXT,
  p_action TEXT,
  p_reason TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_actor UUID := auth.uid();
  v_org UUID := public.current_user_org_id();
  v_reason TEXT := NULLIF(regexp_replace(p_reason, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '');
  v_item_id UUID;
  v_type TEXT;
  v_prior public.fieldops_supervisor_decisions;
  v_decision_id UUID;
BEGIN
  PERFORM public.fieldops_route_read_role_v1('supervisor', v_org, 'routes');
  IF public.current_user_scope_id() IS DISTINCT FROM v_org
     OR public.user_can_write() IS NOT TRUE THEN
    RAISE EXCEPTION 'FieldOps review requires an authorized tenant supervisor' USING ERRCODE = '42501';
  END IF;

  IF p_item_id IS NULL OR p_item_id !~ '^(run|incident):[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
     OR p_action IS NULL OR p_action NOT IN ('approve', 'clarify', 'reject')
     OR v_reason IS NULL THEN
    RAISE EXCEPTION 'FieldOps review requires a queue item, a valid action and a reason' USING ERRCODE = '22023';
  END IF;

  v_item_id := split_part(p_item_id, ':', 2)::UUID;

  -- Lock the tenant's source row so simultaneous decisions serialize for this item.
  IF split_part(p_item_id, ':', 1) = 'run' THEN
    v_type := 'route_run';
    PERFORM 1 FROM public.route_runs rr
    WHERE rr.id = v_item_id AND rr.organization_id = v_org
      AND rr.status IN ('pending_review', 'requires_review', 'awaiting_approval')
    FOR UPDATE;
  ELSE
    v_type := 'fieldops_incident';
    PERFORM 1 FROM public.fieldops_v2_incidents inc
    WHERE inc.id = v_item_id AND inc.organization_id = v_org
    FOR UPDATE;
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'FieldOps item is outside the supervisor queue' USING ERRCODE = '42501';
  END IF;

  SELECT d.* INTO v_prior
  FROM public.fieldops_supervisor_decisions d
  WHERE d.organization_id = v_org AND d.resource_type = v_type AND d.resource_id = v_item_id;
  IF v_prior.decision_log_id IS NULL THEN
    v_decision_id := public.log_decision(
      p_organization_id := v_org,
      p_decision_category := 'fieldops_supervisor_decision',
      p_resource_type := v_type,
      p_resource_id := v_item_id,
      p_decision_point := 'review_exception',
      p_decision_outcome := p_action,
      p_performed_by_system := 'fieldops_mobile_v2',
      p_decision_inputs := jsonb_build_object('actor_user_id', v_actor),
      p_decision_reason := v_reason
    );
    INSERT INTO public.fieldops_supervisor_decisions
      (organization_id, resource_type, resource_id, action, decision_log_id)
    VALUES (v_org, v_type, v_item_id, p_action, v_decision_id);
  ELSIF v_prior.action = p_action AND EXISTS (
    SELECT 1 FROM public.decision_log dl
    WHERE dl.id = v_prior.decision_log_id AND dl.organization_id = v_org
      AND dl.resource_type = v_type AND dl.resource_id = v_item_id
      AND dl.decision_category = 'fieldops_supervisor_decision'
      AND dl.decision_reason = v_reason AND dl.decision_inputs->>'actor_user_id' = v_actor::TEXT
  ) THEN
    v_decision_id := v_prior.decision_log_id;
  ELSE
    RAISE EXCEPTION 'FieldOps item already has a supervisor decision' USING ERRCODE = '23505';
  END IF;

  RETURN jsonb_build_object('item_id', p_item_id, 'action', p_action, 'decision_log_id', v_decision_id);
END;
$function$;

REVOKE ALL ON FUNCTION public.submit_fieldops_supervisor_decision_v1(TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.submit_fieldops_supervisor_decision_v1(TEXT, TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION api.submit_fieldops_supervisor_decision_v1(
  p_item_id TEXT,
  p_action TEXT,
  p_reason TEXT
)
RETURNS JSONB
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.submit_fieldops_supervisor_decision_v1(p_item_id, p_action, p_reason);
$function$;

REVOKE ALL ON FUNCTION api.submit_fieldops_supervisor_decision_v1(TEXT, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.submit_fieldops_supervisor_decision_v1(TEXT, TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_supervisor_queue_v1(
  p_active_role TEXT DEFAULT 'supervisor',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org UUID;
  v_first_name TEXT;
  v_queue JSONB := '[]'::jsonb;
  v_active_id TEXT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_supervisor_queue_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;
  v_org := public.current_user_org_id();

  IF v_org IS NULL THEN
    RETURN jsonb_build_object(
      'supervisor_name', NULL,
      'queue', '[]'::jsonb,
      'active_id', NULL
    );
  END IF;

  IF public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_scope_id() IS DISTINCT FROM v_org
     OR NOT EXISTS (
       SELECT 1
       FROM public.rbac_user_role_assignments assignment
       JOIN public.rbac_roles role
         ON role.id = assignment.role_id
        AND role.organization_id = assignment.organization_id
        AND role.is_active
       WHERE assignment.user_id = v_user_id
         AND assignment.organization_id = v_org
         AND assignment.revoked_at IS NULL
         AND lower(COALESCE(NULLIF(role.metadata->>'mobile_v2_role', ''), role.key)) = 'supervisor'
     )
     OR NOT COALESCE(public.user_has_resource_capability_v1('routes', 'read', 'tenant', v_org), FALSE) THEN
    RAISE EXCEPTION 'FieldOps supervisor queue requires an authorized tenant supervisor'
      USING ERRCODE = '42501';
  END IF;

  v_first_name := public.fieldops_v2_user_first_name_v1(v_user_id);

  -- Union two real approval sources, newest first:
  --   route_runs awaiting review  -> kind = route_change
  --   fieldops_v2_incidents       -> kind = incident
  -- Each row maps to the MobileV2SupervisorItem envelope.
  WITH approvals AS (
    SELECT
      'run:' || rr.id::text                                        AS item_id,
      'route_change'                                               AS kind,
      COALESCE(u.full_name, '—')                                   AS driver,
      'RUN-' || substr(rr.id::text, 1, 8)                          AS ref,
      COALESCE(rr.updated_at, rr.created_at)                       AS at_ts,
      CONCAT_WS(' · ',
        'Route run awaiting review',
        NULLIF(rr.status, ''),
        rr.planned_date::text
      )                                                            AS detail
    FROM public.route_runs rr
    LEFT JOIN public.users u
      ON u.id = rr.driver_user_id
     AND u.organization_id = v_org
    WHERE rr.organization_id = v_org
      AND rr.status IN ('pending_review', 'requires_review', 'awaiting_approval')
      AND NOT EXISTS (
        SELECT 1 FROM public.fieldops_supervisor_decisions d
        WHERE d.organization_id = v_org AND d.resource_type = 'route_run' AND d.resource_id = rr.id
      )

    UNION ALL

    SELECT
      'incident:' || inc.id::text                                  AS item_id,
      'incident'                                                   AS kind,
      COALESCE(u.full_name, '—')                                   AS driver,
      'INC-' || substr(inc.id::text, 1, 8)                         AS ref,
      inc.created_at                                               AS at_ts,
      CONCAT_WS(' · ',
        NULLIF(inc.type_id, ''),
        'severity ' || COALESCE(inc.severity, 'low'),
        NULLIF(btrim(COALESCE(inc.statement, '')), '')
      )                                                            AS detail
    FROM public.fieldops_v2_incidents inc
    LEFT JOIN public.users u
      ON u.id = inc.reported_by_user_id
     AND u.organization_id = v_org
    WHERE inc.organization_id = v_org
      AND NOT EXISTS (
        SELECT 1 FROM public.fieldops_supervisor_decisions d
        WHERE d.organization_id = v_org AND d.resource_type = 'fieldops_incident' AND d.resource_id = inc.id
      )
  )
  SELECT
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id',     a.item_id,
          'kind',   a.kind,
          'driver', a.driver,
          'ref',    a.ref,
          'atMs',   (extract(epoch FROM a.at_ts) * 1000)::bigint,
          'detail', COALESCE(a.detail, '')
        )
        ORDER BY a.at_ts DESC
      ),
      '[]'::jsonb
    )
    INTO v_queue
    FROM approvals a;

  v_active_id := v_queue->0->>'id';

  RETURN jsonb_build_object(
    'supervisor_name', v_first_name,
    'queue', v_queue,
    'active_id', v_active_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_fieldops_supervisor_queue_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_supervisor_queue_v1(TEXT, JSONB) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_tasks_v1(
  p_active_role TEXT DEFAULT 'driver',
  p_context JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE (
  task_id TEXT,
  type TEXT,
  title TEXT,
  sub TEXT,
  urgency TEXT,
  cta TEXT,
  route TEXT,
  eta_iso TIMESTAMPTZ,
  priority INT,
  area TEXT,
  code TEXT,
  action TEXT,
  tone TEXT,
  meta JSONB
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_caller_org UUID;
  v_active_role TEXT;
  v_now TIMESTAMPTZ := now();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_tasks_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  v_caller_org := public.current_user_org_id();
  IF v_caller_org IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_tasks_v1: caller has no organization context' USING ERRCODE = '42501';
  END IF;

  v_active_role := public.fieldops_route_read_role_v1(p_active_role, v_caller_org, 'tasks');

  IF v_active_role IN ('driver', 'rider') THEN
    RETURN QUERY
    SELECT
      ('stop:' || rs.id::text) AS task_id,
      COALESCE(rs.stop_kind, 'delivery') AS type,
      CASE
        WHEN lower(COALESCE(rs.stop_kind, '')) = 'pickup'
        THEN COALESCE(NULLIF(btrim(s.client_reference_number), ''), NULLIF(btrim(s.tracking_number), ''), 'STOP-' || substr(rs.id::text, 1, 6))
        ELSE COALESCE(NULLIF(btrim(s.tracking_number), ''), NULLIF(btrim(s.client_reference_number), ''), 'STOP-' || substr(rs.id::text, 1, 6))
      END AS title,
      CONCAT_WS(
        ' ' || chr(183) || ' ',
        NULLIF(s.service_level, ''),
        CASE WHEN s.cod_amount IS NOT NULL AND s.cod_amount > 0
             THEN 'COD ' || s.cod_amount::text || ' ' || COALESCE(s.cod_currency, 'SAR')
             ELSE NULL END,
        NULLIF(rs.metadata->>'area', '')
      ) AS sub,
      public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now) AS urgency,
      CASE lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending'))
        WHEN 'done' THEN 'Done'
        WHEN 'failed' THEN 'Failed'
        WHEN 'partial' THEN 'Partial'
        ELSE CASE
          WHEN rs.planned_window_start_at IS NOT NULL
           AND rs.planned_window_start_at <= v_now + INTERVAL '60 minutes' THEN 'Start'
          ELSE 'Open'
        END
      END AS cta,
      ('/mobile/stop/' || rs.id::text) AS route,
      rs.planned_window_start_at AS eta_iso,
      public.fieldops_v2_priority_int(s.priority_score) AS priority,
      NULLIF(rs.metadata->>'area', '') AS area,
      s.tracking_number AS code,
      lower(rs.stop_kind) AS action,
      CASE lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending'))
        WHEN 'done' THEN 'success'
        WHEN 'failed' THEN 'danger'
        WHEN 'partial' THEN 'warning'
        ELSE public.fieldops_v2_resolve_tone(
          public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now),
          public.fieldops_v2_priority_int(s.priority_score),
          rs.planned_window_start_at,
          v_now
        )
      END AS tone,
      jsonb_strip_nulls(jsonb_build_object(
        'route_run_id', rr.id,
        'route_run_status', rr.status,
        'route_stop_status', lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending')),
        'shipment_id', rs.shipment_id,
        'client_id', rs.client_id,
        'sequence_order', rs.sequence_order,
        'service_level', s.service_level,
        'cod_amount', s.cod_amount,
        'cod_currency', s.cod_currency,
        'box_count', s.box_count,
        'shipment_status', s.status,
        'client_reference_number', NULLIF(btrim(s.client_reference_number), ''),
        'tracking_number', NULLIF(btrim(s.tracking_number), ''),
        'display_reference', CASE
          WHEN lower(COALESCE(rs.stop_kind, '')) = 'pickup'
          THEN COALESCE(NULLIF(btrim(s.client_reference_number), ''), NULLIF(btrim(s.tracking_number), ''))
          ELSE COALESCE(NULLIF(btrim(s.tracking_number), ''), NULLIF(btrim(s.client_reference_number), ''))
        END,
        'destination_address_id', s.destination_address_id,
        'address_validation_status', da.validation_status,
        'short_address', NULLIF(da.sa_short_code, ''),
        'short_national_address', NULLIF(da.sa_short_code, ''),
        'latitude', geo.latitude,
        'longitude', geo.longitude,
        'destination_latitude', geo.latitude,
        'destination_longitude', geo.longitude,
        'geocoding_status', CASE
          WHEN da.id IS NULL THEN NULL
          WHEN geo.latitude IS NULL OR geo.longitude IS NULL THEN 'needs_review'
          ELSE 'geocoded'
        END,
        'geocoding_accuracy', geo.accuracy_type,
        'geocoding_confidence', geo.confidence_score,
        'geocoding_accuracy_m', geo.accuracy_m,
        'geocoding_provider', geo.provider_name,
        'geocoding_match_strategy', COALESCE(
          geo.match_strategy,
          CASE WHEN NULLIF(da.sa_short_code, '') IS NOT NULL THEN 'sa_short_code' ELSE NULL END
        )
      )) AS meta
    FROM public.route_runs rr
    JOIN public.route_stops rs
      ON rs.route_run_id = rr.id
     AND rs.organization_id = rr.organization_id
    LEFT JOIN public.shipments s
      ON s.id = rs.shipment_id
     AND s.client_id = rs.client_id
    LEFT JOIN public.addresses da
      ON da.id = s.destination_address_id
     AND da.client_id = s.client_id
     AND da.organization_id = rr.organization_id
    LEFT JOIN LATERAL (
      SELECT
        g.provider_name,
        g.confidence_score,
        g.accuracy_type,
        ST_Y(g.coordinates::geometry) AS latitude,
        ST_X(g.coordinates::geometry) AS longitude,
        CASE
          WHEN jsonb_typeof(g.metadata->'accuracy_m') = 'number'
          THEN (g.metadata->>'accuracy_m')::NUMERIC
          WHEN jsonb_typeof(g.metadata->'accuracyM') = 'number'
          THEN (g.metadata->>'accuracyM')::NUMERIC
          ELSE NULL
        END AS accuracy_m,
        COALESCE(
          NULLIF(g.metadata->>'match_strategy', ''),
          NULLIF(g.metadata->>'match_type', ''),
          NULLIF(g.metadata->>'source', '')
        ) AS match_strategy
      FROM public.geocodes g
      WHERE g.address_id = da.id
        AND g.client_id = da.client_id
        AND g.organization_id = da.organization_id
      ORDER BY
        CASE WHEN COALESCE(g.is_primary, FALSE) THEN 0 ELSE 1 END,
        g.geocoded_at DESC NULLS LAST
      LIMIT 1
    ) geo ON TRUE
    WHERE rr.organization_id = v_caller_org
      AND rr.driver_user_id = v_user_id
      AND (
        rr.status NOT IN ('completed', 'cancelled', 'closed')
        OR (
          rr.status = 'completed'
          AND lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending')) IN ('done', 'failed', 'partial')
          AND COALESCE(rr.updated_at, rr.ended_at, rr.created_at) >= v_now - INTERVAL '12 hours'
        )
      )
    ORDER BY
      CASE public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now)
        WHEN 'now' THEN 0
        WHEN 'today' THEN 1
        ELSE 2
      END,
      public.fieldops_v2_priority_int(s.priority_score) DESC,
      rs.planned_window_start_at NULLS LAST,
      rs.sequence_order;

  ELSIF v_active_role = 'loader' THEN
    RETURN QUERY
    SELECT
      ('stop:' || rs.id::text) AS task_id,
      COALESCE(rs.stop_kind, 'pickup') AS type,
      CASE
        WHEN lower(COALESCE(rs.stop_kind, '')) = 'pickup'
        THEN COALESCE(NULLIF(btrim(s.client_reference_number), ''), NULLIF(btrim(s.tracking_number), ''), 'STOP-' || substr(rs.id::text, 1, 6))
        ELSE COALESCE(NULLIF(btrim(s.tracking_number), ''), NULLIF(btrim(s.client_reference_number), ''), 'STOP-' || substr(rs.id::text, 1, 6))
      END AS title,
      CONCAT_WS(' ' || chr(183) || ' ', NULLIF(s.service_level, ''), 'box ' || s.box_count::text) AS sub,
      public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now) AS urgency,
      CASE lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending'))
        WHEN 'done' THEN 'Done'
        WHEN 'failed' THEN 'Failed'
        WHEN 'partial' THEN 'Partial'
        ELSE 'Scan'
      END AS cta,
      ('/mobile/loader-scan?stop=' || rs.id::text) AS route,
      rs.planned_window_start_at AS eta_iso,
      public.fieldops_v2_priority_int(s.priority_score) AS priority,
      NULLIF(rs.metadata->>'area', '') AS area,
      s.tracking_number AS code,
      'load_scan' AS action,
      CASE lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending'))
        WHEN 'done' THEN 'success'
        WHEN 'failed' THEN 'danger'
        WHEN 'partial' THEN 'warning'
        ELSE public.fieldops_v2_resolve_tone(
          public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now),
          public.fieldops_v2_priority_int(s.priority_score),
          rs.planned_window_start_at,
          v_now
        )
      END AS tone,
      jsonb_build_object(
        'route_run_id', rr.id,
        'route_stop_status', lower(COALESCE(NULLIF(btrim(rs.metadata->>'status'), ''), 'pending')),
        'shipment_id', rs.shipment_id,
        'client_id', rs.client_id,
        'box_count', s.box_count,
        'shipment_status', s.status,
        'client_reference_number', NULLIF(btrim(s.client_reference_number), ''),
        'tracking_number', NULLIF(btrim(s.tracking_number), ''),
        'display_reference', CASE
          WHEN lower(COALESCE(rs.stop_kind, '')) = 'pickup'
          THEN COALESCE(NULLIF(btrim(s.client_reference_number), ''), NULLIF(btrim(s.tracking_number), ''))
          ELSE COALESCE(NULLIF(btrim(s.tracking_number), ''), NULLIF(btrim(s.client_reference_number), ''))
        END,
        'destination_address_id', s.destination_address_id,
        'address_validation_status', da.validation_status,
        'short_address', NULLIF(da.sa_short_code, ''),
        'short_national_address', NULLIF(da.sa_short_code, ''),
        'latitude', geo.latitude,
        'longitude', geo.longitude,
        'destination_latitude', geo.latitude,
        'destination_longitude', geo.longitude,
        'geocoding_status', CASE
          WHEN da.id IS NULL THEN NULL
          WHEN geo.latitude IS NULL OR geo.longitude IS NULL THEN 'needs_review'
          ELSE 'geocoded'
        END,
        'geocoding_accuracy', geo.accuracy_type,
        'geocoding_confidence', geo.confidence_score,
        'geocoding_accuracy_m', geo.accuracy_m,
        'geocoding_provider', geo.provider_name,
        'geocoding_match_strategy', COALESCE(
          geo.match_strategy,
          CASE WHEN NULLIF(da.sa_short_code, '') IS NOT NULL THEN 'sa_short_code' ELSE NULL END
        )
      ) AS meta
    FROM public.route_runs rr
    JOIN public.route_stops rs
      ON rs.route_run_id = rr.id
     AND rs.organization_id = rr.organization_id
    LEFT JOIN public.shipments s
      ON s.id = rs.shipment_id
     AND s.client_id = rs.client_id
    LEFT JOIN public.addresses da
      ON da.id = s.destination_address_id
     AND da.client_id = s.client_id
     AND da.organization_id = rr.organization_id
    LEFT JOIN LATERAL (
      SELECT
        g.provider_name,
        g.confidence_score,
        g.accuracy_type,
        ST_Y(g.coordinates::geometry) AS latitude,
        ST_X(g.coordinates::geometry) AS longitude,
        CASE
          WHEN jsonb_typeof(g.metadata->'accuracy_m') = 'number'
          THEN (g.metadata->>'accuracy_m')::NUMERIC
          WHEN jsonb_typeof(g.metadata->'accuracyM') = 'number'
          THEN (g.metadata->>'accuracyM')::NUMERIC
          ELSE NULL
        END AS accuracy_m,
        COALESCE(
          NULLIF(g.metadata->>'match_strategy', ''),
          NULLIF(g.metadata->>'match_type', ''),
          NULLIF(g.metadata->>'source', '')
        ) AS match_strategy
      FROM public.geocodes g
      WHERE g.address_id = da.id
        AND g.client_id = da.client_id
        AND g.organization_id = da.organization_id
      ORDER BY
        CASE WHEN COALESCE(g.is_primary, FALSE) THEN 0 ELSE 1 END,
        g.geocoded_at DESC NULLS LAST
      LIMIT 1
    ) geo ON TRUE
    WHERE rr.organization_id = v_caller_org
      AND rr.status IN ('planned', 'loading', 'in_progress', 'started')
      AND rs.stop_kind IN ('pickup', 'load', 'transfer')
    ORDER BY
      CASE public.fieldops_v2_classify_urgency(rs.planned_window_start_at, v_now)
        WHEN 'now' THEN 0
        WHEN 'today' THEN 1
        ELSE 2
      END,
      public.fieldops_v2_priority_int(s.priority_score) DESC,
      rs.sequence_order;

  ELSIF v_active_role = 'supervisor' THEN
    RETURN QUERY
    SELECT
      ('run:' || rr.id::text) AS task_id,
      'route_review' AS type,
      COALESCE('Run ' || substr(rr.id::text, 1, 8), 'Run') AS title,
      CONCAT_WS(' ' || chr(183) || ' ', rr.status, rr.planned_date::text) AS sub,
      public.fieldops_v2_classify_urgency(rr.planned_start_at, v_now) AS urgency,
      'Review' AS cta,
      ('/mobile/supervisor-today?run=' || rr.id::text) AS route,
      rr.planned_start_at AS eta_iso,
      public.fieldops_v2_priority_int(
        CASE
          WHEN rr.metadata ? 'priority_score'
          THEN (rr.metadata->>'priority_score')::numeric::int
          ELSE 50
        END
      ) AS priority,
      NULLIF(rr.metadata->>'area', '') AS area,
      ('RUN-' || substr(rr.id::text, 1, 6)) AS code,
      'review' AS action,
      public.fieldops_v2_resolve_tone(
        public.fieldops_v2_classify_urgency(rr.planned_start_at, v_now),
        public.fieldops_v2_priority_int(
          CASE
            WHEN rr.metadata ? 'priority_score'
            THEN (rr.metadata->>'priority_score')::numeric::int
            ELSE 50
          END
        ),
        rr.planned_start_at,
        v_now
      ) AS tone,
      jsonb_build_object(
        'route_run_id', rr.id,
        'route_run_status', rr.status,
        'driver_user_id', rr.driver_user_id,
        'branch_id', rr.branch_id
      ) AS meta
    FROM public.route_runs rr
    WHERE rr.organization_id = v_caller_org
      AND rr.status IN ('pending_review', 'requires_review', 'awaiting_approval')
      AND NOT EXISTS (
        SELECT 1 FROM public.fieldops_supervisor_decisions d
        WHERE d.organization_id = v_caller_org AND d.resource_type = 'route_run' AND d.resource_id = rr.id
      )
    ORDER BY
      CASE public.fieldops_v2_classify_urgency(rr.planned_start_at, v_now)
        WHEN 'now' THEN 0
        WHEN 'today' THEN 1
        ELSE 2
      END,
      rr.planned_start_at NULLS LAST;

  ELSE
    RETURN;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_fieldops_tasks_v1(TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_tasks_v1(TEXT, JSONB) TO authenticated, service_role;

COMMIT;
