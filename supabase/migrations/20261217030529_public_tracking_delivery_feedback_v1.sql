-- Post-delivery feedback reuses the feedback_events ledger. Public tracking writes one rating
-- per delivered shipment through a verified session; operators read it through the registry executor.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.feedback_events
  ADD COLUMN driver_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  ADD CONSTRAINT feedback_events_comment_length_ck CHECK (comment IS NULL OR char_length(comment) <= 1000);
CREATE INDEX idx_feedback_events__driver_user_id__fk ON public.feedback_events (driver_user_id);
CREATE UNIQUE INDEX feedback_events_shipment_rating_uq ON public.feedback_events (organization_id, shipment_id)
  WHERE shipment_id IS NOT NULL AND rating IS NOT NULL;
COMMENT ON COLUMN public.feedback_events.driver_user_id IS
  'Driver attributed to the delivery when the rating was recorded; set by the server, never by the submitter.';

-- The existing tenant, client and sender read scope also governs registry executor reads.
ALTER POLICY feedback_events_select ON public.feedback_events TO authenticated, ui_rpc_executor;
CREATE POLICY ui_rpc_executor_trusted ON public.feedback_events FOR ALL TO ui_rpc_executor
  USING (public.is_platform_user() OR public.ui_rpc_request_is_service_v1())
  WITH CHECK (public.is_platform_user() OR public.ui_rpc_request_is_service_v1());
GRANT SELECT ON TABLE public.feedback_events TO ui_rpc_executor;

-- Feedback submissions have their own optional rate-limit window in the tracking policy.
UPDATE public.schema_registry
SET schema = jsonb_set(schema, '{properties,rate_limit,properties,feedback}', '{"$ref":"#/definitions/rate_limit"}'::jsonb)
WHERE category = 'public_tracking_policy' AND version = 1;

CREATE OR REPLACE FUNCTION public.public_tracking_build_payload_v1(p_session_id uuid, p_policy jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_session RECORD;
  v_policy JSONB := COALESCE(p_policy, '{}'::jsonb);
  v_phone_keep_last INT;
  v_email_keep_prefix INT;
  v_name_keep_prefix INT;
  v_short_addr_keep_last INT;
  v_timeline_limit INT;
  v_allowed_action_types TEXT[];
  v_timeline JSONB := '[]'::jsonb;
  v_available_dates JSONB := '[]'::jsonb;
  v_delivery_completion JSONB := NULL;
  v_reschedule_enabled BOOLEAN;
  v_location_change_enabled BOOLEAN;
  v_reschedule_horizon_days INT;
  v_short_national_address TEXT;
  v_feedback JSONB;
BEGIN
  SELECT
    ts.id,
    ts.organization_id,
    ts.client_id,
    ts.sender_id,
    ts.shipment_id,
    ts.recipient_id,
    ts.status AS session_status,
    ts.expires_at,
    s.tracking_number,
    s.client_reference_number,
    s.carrier_reference_number,
    s.status AS shipment_status,
    s.service_type,
    s.box_count,
    s.metadata AS shipment_metadata,
    s.created_at AS shipment_created_at,
    s.promised_delivery_date,
    s.promised_delivery_at,
    s.promised_window_start_at,
    s.promised_window_end_at,
    r.name AS recipient_name,
    r.phone_number AS recipient_phone,
    r.email AS recipient_email,
    a.city AS destination_city,
    a.district AS destination_district,
    a.building_number AS destination_building_number,
    a.postal_code AS destination_postal_code
  INTO v_session
  FROM public.tracking_sessions ts
  JOIN public.shipments s
    ON s.id = ts.shipment_id
   AND s.client_id = ts.client_id
  LEFT JOIN public.recipients r
    ON r.id = ts.recipient_id
  LEFT JOIN public.addresses a
    ON a.id = s.destination_address_id
   AND a.client_id = s.client_id
  WHERE ts.id = p_session_id
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_policy = '{}'::jsonb THEN
    v_policy := public.public_tracking_policy_v1(jsonb_build_object(
      'organization_id', v_session.organization_id,
      'client_id', v_session.client_id,
      'sender_id', v_session.sender_id
    ));
  END IF;

  v_phone_keep_last := public.public_tracking_int_v1(v_policy, ARRAY['masking','phone_keep_last'], 3, 1, 6);
  v_email_keep_prefix := public.public_tracking_int_v1(v_policy, ARRAY['masking','email_keep_prefix'], 1, 1, 8);
  v_name_keep_prefix := public.public_tracking_int_v1(v_policy, ARRAY['masking','name_keep_prefix'], 1, 1, 8);
  v_short_addr_keep_last := public.public_tracking_int_v1(v_policy, ARRAY['masking','short_national_address_keep_last'], 4, 1, 8);
  v_timeline_limit := public.public_tracking_int_v1(v_policy, ARRAY['timeline','max_items'], 12, 1, 50);
  v_allowed_action_types := public.public_tracking_text_array_v1(v_policy, ARRAY['timeline','allowed_action_types']);
  v_reschedule_enabled := public.public_tracking_bool_v1(v_policy, ARRAY['actions','reschedule','enabled'], TRUE);
  v_location_change_enabled := public.public_tracking_bool_v1(v_policy, ARRAY['actions','location_change','enabled'], TRUE);
  v_reschedule_horizon_days := public.public_tracking_int_v1(v_policy, ARRAY['actions','reschedule','horizon_days'], 7, 1, 60);

  v_short_national_address := NULLIF(
    trim(concat_ws(' ', NULLIF(v_session.destination_building_number, ''), NULLIF(v_session.destination_postal_code, ''))),
    ''
  );

  SELECT jsonb_strip_nulls(
           jsonb_build_object(
             'completion_kind', sa.delivery_completion_kind,
             'box_count',
               CASE
                 WHEN COALESCE(sa.action_data #>> ARRAY['delivery_completion','box_count'], '') ~ '^[0-9]+$'
                   THEN (sa.action_data #>> ARRAY['delivery_completion','box_count'])::int
                 ELSE NULL
               END,
             'delivered_box_count', sa.delivered_box_count,
             'remaining_box_count', sa.remaining_box_count,
             'delivered_box_numbers',
               CASE
                 WHEN jsonb_typeof(sa.action_data #> ARRAY['delivery_completion','delivered_box_numbers']) = 'array'
                   THEN sa.action_data #> ARRAY['delivery_completion','delivered_box_numbers']
                 ELSE NULL
               END
           )
         )
    INTO v_delivery_completion
    FROM public.shipment_actions sa
   WHERE sa.shipment_id = v_session.shipment_id
     AND sa.client_id = v_session.client_id
     AND (
       sa.delivery_completion_kind IS NOT NULL
       OR sa.delivered_box_count IS NOT NULL
       OR sa.remaining_box_count IS NOT NULL
       OR jsonb_typeof(sa.action_data #> ARRAY['delivery_completion','delivered_box_numbers']) = 'array'
     )
   ORDER BY sa.timestamp DESC, sa.created_at DESC
   LIMIT 1;

  IF v_delivery_completion IS NULL OR v_delivery_completion = '{}'::jsonb THEN
    SELECT jsonb_strip_nulls(
             jsonb_build_object(
               'completion_kind', NULLIF(v_session.shipment_metadata #>> ARRAY['delivery_completion','completion_kind'], ''),
               'box_count',
                 CASE
                   WHEN COALESCE(v_session.shipment_metadata #>> ARRAY['delivery_completion','box_count'], '') ~ '^[0-9]+$'
                     THEN (v_session.shipment_metadata #>> ARRAY['delivery_completion','box_count'])::int
                   ELSE NULL
                 END,
               'delivered_box_count',
                 CASE
                   WHEN COALESCE(v_session.shipment_metadata #>> ARRAY['delivery_completion','delivered_box_count'], '') ~ '^[0-9]+$'
                     THEN (v_session.shipment_metadata #>> ARRAY['delivery_completion','delivered_box_count'])::int
                   ELSE NULL
                 END,
               'remaining_box_count',
                 CASE
                   WHEN COALESCE(v_session.shipment_metadata #>> ARRAY['delivery_completion','remaining_box_count'], '') ~ '^[0-9]+$'
                     THEN (v_session.shipment_metadata #>> ARRAY['delivery_completion','remaining_box_count'])::int
                   ELSE NULL
                 END,
               'delivered_box_numbers',
                 CASE
                   WHEN jsonb_typeof(v_session.shipment_metadata #> ARRAY['delivery_completion','delivered_box_numbers']) = 'array'
                     THEN v_session.shipment_metadata #> ARRAY['delivery_completion','delivered_box_numbers']
                   ELSE NULL
                 END
             )
           )
      INTO v_delivery_completion;
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(
        jsonb_build_object(
          'action_type', sa.action_type,
          'action_category', sa.action_category,
          'status', sa.canonical_status,
          'timestamp', sa.timestamp,
          'summary', COALESCE(NULLIF(sa.canonical_status, ''), replace(sa.action_type, '_', ' ')),
          'delivery_completion',
            CASE
              WHEN sa.delivery_completion_kind IS NOT NULL
                OR sa.delivered_box_count IS NOT NULL
                OR sa.remaining_box_count IS NOT NULL
                OR jsonb_typeof(sa.action_data #> ARRAY['delivery_completion','delivered_box_numbers']) = 'array'
              THEN jsonb_strip_nulls(jsonb_build_object(
                'completion_kind', sa.delivery_completion_kind,
                'box_count',
                  CASE
                    WHEN COALESCE(sa.action_data #>> ARRAY['delivery_completion','box_count'], '') ~ '^[0-9]+$'
                      THEN (sa.action_data #>> ARRAY['delivery_completion','box_count'])::int
                    ELSE NULL
                  END,
                'delivered_box_count', sa.delivered_box_count,
                'remaining_box_count', sa.remaining_box_count,
                'delivered_box_numbers',
                  CASE
                    WHEN jsonb_typeof(sa.action_data #> ARRAY['delivery_completion','delivered_box_numbers']) = 'array'
                      THEN sa.action_data #> ARRAY['delivery_completion','delivered_box_numbers']
                    ELSE NULL
                  END
              ))
              ELSE NULL
            END
        )
      )
      ORDER BY sa.timestamp DESC
    ),
    '[]'::jsonb
  )
  INTO v_timeline
  FROM (
    SELECT
      sa.action_type,
      sa.action_category,
      sa.canonical_status,
      sa.timestamp,
      sa.delivery_completion_kind,
      sa.delivered_box_count,
      sa.remaining_box_count,
      sa.action_data,
      sa.created_at
    FROM public.shipment_actions sa
    WHERE sa.shipment_id = v_session.shipment_id
      AND sa.client_id = v_session.client_id
      AND (
        COALESCE(array_length(v_allowed_action_types, 1), 0) = 0
        OR sa.action_type = ANY(v_allowed_action_types)
      )
    ORDER BY sa.timestamp DESC
    LIMIT v_timeline_limit
  ) sa;

  IF v_reschedule_enabled THEN
    BEGIN
      SELECT COALESCE(
        jsonb_agg(to_jsonb(d.slot_date) ORDER BY d.slot_date ASC),
        '[]'::jsonb
      )
      INTO v_available_dates
      FROM (
        SELECT DISTINCT slot_date
        FROM public.list_delivery_slots_v1(jsonb_build_object(
          'shipment_id', v_session.shipment_id,
          'client_id', v_session.client_id,
          'start_date', workflow_now()::date,
          'days', v_reschedule_horizon_days,
          'include_unavailable', FALSE
        ))
        WHERE is_available IS TRUE
      ) d;
    EXCEPTION
      WHEN others THEN
        v_available_dates := '[]'::jsonb;
    END;
  END IF;

  -- The customer sees whether this delivered shipment can still be rated, or the rating already given.
  SELECT jsonb_strip_nulls(jsonb_build_object('rating', fe.rating, 'comment', fe.comment, 'submitted_at', fe.submitted_at))
    INTO v_feedback
    FROM public.feedback_events fe
   WHERE fe.organization_id = v_session.organization_id
     AND fe.shipment_id = v_session.shipment_id
     AND fe.rating IS NOT NULL;

  RETURN jsonb_build_object(
    'feedback', jsonb_build_object(
      'can_submit', v_session.shipment_status = 'delivered' AND v_feedback IS NULL,
      'submitted', v_feedback
    ),
    'shipment', jsonb_strip_nulls(jsonb_build_object(
      'tracking_number', v_session.tracking_number,
      'client_reference_number', NULLIF(btrim(v_session.client_reference_number), ''),
      'carrier_reference_number', NULLIF(btrim(v_session.carrier_reference_number), ''),
      'status', v_session.shipment_status,
      'service_type', v_session.service_type,
      'box_count', v_session.box_count,
      'delivery_completion', CASE WHEN v_delivery_completion = '{}'::jsonb THEN NULL ELSE v_delivery_completion END,
      'created_at', v_session.shipment_created_at,
      'promised_delivery_date', v_session.promised_delivery_date,
      'promised_delivery_at', v_session.promised_delivery_at,
      'promised_window_start_at', v_session.promised_window_start_at,
      'promised_window_end_at', v_session.promised_window_end_at
    )),
    'recipient', jsonb_strip_nulls(jsonb_build_object(
      'name', public.public_tracking_mask_name_v1(v_session.recipient_name, v_name_keep_prefix),
      'phone', public.public_tracking_mask_phone_v1(v_session.recipient_phone, v_phone_keep_last),
      'email', public.public_tracking_mask_email_v1(v_session.recipient_email, v_email_keep_prefix)
    )),
    'address', jsonb_strip_nulls(jsonb_build_object(
      'city', NULLIF(btrim(v_session.destination_city), ''),
      'district', NULLIF(btrim(v_session.destination_district), ''),
      'short_national_address', public.public_tracking_mask_short_national_address_v1(v_short_national_address, v_short_addr_keep_last)
    )),
    'timeline', COALESCE(v_timeline, '[]'::jsonb),
    'actions', jsonb_build_object(
      'reschedule', jsonb_build_object(
        'enabled', v_reschedule_enabled,
        'available_dates', COALESCE(v_available_dates, '[]'::jsonb)
      ),
      'location_change', jsonb_build_object(
        'enabled', v_location_change_enabled,
        'requires_map_pin', TRUE,
        'requires_short_national_address', TRUE
      )
    ),
    'session', jsonb_strip_nulls(jsonb_build_object(
      'status', v_session.session_status,
      'expires_at', v_session.expires_at
    )),
    'verification', jsonb_build_object(
      'phone_digits', public.public_tracking_int_v1(v_policy, ARRAY['lookup','verification_phone_digits'], 3, 3, 6)
    )
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.public_tracking_build_payload_v1(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_tracking_build_payload_v1(uuid, jsonb) TO service_role;

-- Customers rate a delivered shipment once through their verified tracking session.
CREATE FUNCTION api.public_tracking_submit_feedback_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_input jsonb := COALESCE(p_input, '{}'::jsonb);
  v_token text := NULLIF(btrim(COALESCE(v_input->>'session_token', '')), '');
  v_ip_hash text := NULLIF(btrim(COALESCE(v_input->>'ip_hash', '')), '');
  v_comment text;
  v_rate record;
  v_session record;
  v_shipment public.shipments%ROWTYPE;
  v_driver uuid;
  v_feedback public.feedback_events%ROWTYPE;
  v_error text;
BEGIN
  IF v_token IS NULL OR v_ip_hash IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'invalid_session'));
  END IF;

  SELECT * INTO v_rate
  FROM public.public_tracking_rate_limit_state_v1(public.public_tracking_policy_v1('{}'::jsonb), 'feedback', v_ip_hash)
  LIMIT 1;
  IF COALESCE(v_rate.recent_requests, 0) >= COALESCE(v_rate.max_requests, 1) THEN
    PERFORM public.public_tracking_log_event_v1('feedback', v_ip_hash, NULL, 'rate_limited');
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'rate_limited'));
  END IF;

  SELECT ts.id, ts.organization_id, ts.client_id, ts.sender_id, ts.recipient_id, ts.shipment_id
  INTO v_session
  FROM public.tracking_sessions ts
  WHERE ts.status = 'active'
    AND (ts.expires_at IS NULL OR ts.expires_at > workflow_now())
    AND ts.token_hash = crypt(v_token, ts.token_hash)
  ORDER BY ts.created_at DESC
  LIMIT 1;
  IF NOT FOUND THEN
    PERFORM public.public_tracking_log_event_v1('feedback', v_ip_hash, NULL, 'invalid_session');
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'invalid_session'));
  END IF;

  IF jsonb_typeof(v_input->'comment') = 'string' THEN
    v_comment := NULLIF(btrim(v_input->>'comment'), '');
  END IF;
  -- Ratings are whole stars; comments are optional trimmed text.
  IF jsonb_typeof(v_input->'rating') IS DISTINCT FROM 'number' OR v_input->>'rating' !~ '^[1-5]$'
    OR COALESCE(jsonb_typeof(v_input->'comment'), 'null') NOT IN ('string', 'null')
    OR char_length(v_comment) > 1000 THEN
    v_error := 'invalid_request';
  ELSE
    SELECT s.* INTO v_shipment
    FROM public.shipments s
    WHERE (s.id, s.client_id, s.organization_id) = (v_session.shipment_id, v_session.client_id, v_session.organization_id)
    FOR UPDATE;
    IF v_shipment.status IS DISTINCT FROM 'delivered' THEN
      v_error := 'not_delivered';
    END IF;
  END IF;

  IF v_error IS NULL THEN
    -- Attribute the rating as v_driver_directory attributes the delivery.
    SELECT assignment.driver_user_id INTO v_driver
    FROM public.route_stops stop
    JOIN public.route_run_assignments assignment
      ON assignment.organization_id = stop.organization_id AND assignment.route_run_id = stop.route_run_id
      AND assignment.driver_user_id IS NOT NULL
      AND assignment.assigned_at <= COALESCE(v_shipment.delivered_at, workflow_now())
      AND assignment.assignment_status IN ('accepted', 'completed')
      AND assignment.accepted_at <= COALESCE(v_shipment.delivered_at, workflow_now())
    WHERE (stop.organization_id, stop.client_id, stop.shipment_id) =
        (v_shipment.organization_id, v_shipment.client_id, v_shipment.id)
      AND stop.stop_kind = 'delivery'
      AND stop.created_at <= COALESCE(v_shipment.delivered_at, workflow_now())
    ORDER BY stop.created_at DESC, assignment.assigned_at DESC, stop.id
    LIMIT 1;

    INSERT INTO public.feedback_events (
      organization_id, client_id, sender_id, recipient_id, shipment_id, driver_user_id,
      channel, rating, comment, metadata
    )
    VALUES (
      v_shipment.organization_id, v_shipment.client_id, v_session.sender_id, v_session.recipient_id,
      v_shipment.id, v_driver, 'web', (v_input->>'rating')::int, v_comment,
      jsonb_build_object('source', 'public_tracking', 'tracking_session_id', v_session.id)
    )
    ON CONFLICT DO NOTHING
    RETURNING * INTO v_feedback;
    IF v_feedback.id IS NULL THEN
      v_error := 'already_submitted';
    END IF;
  END IF;

  PERFORM public.public_tracking_log_event_v1('feedback', v_ip_hash, NULL, COALESCE(v_error, 'accepted'),
    v_session.organization_id, v_session.client_id, v_session.shipment_id, v_session.id,
    CASE WHEN v_feedback.id IS NOT NULL THEN jsonb_build_object('feedback_id', v_feedback.id) ELSE '{}'::jsonb END);
  IF v_error IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', v_error));
  END IF;

  RETURN jsonb_build_object(
    'ok', true, 'feedback_id', v_feedback.id, 'rating', v_feedback.rating, 'created_at', v_feedback.created_at
  );
END;
$function$;

REVOKE ALL ON FUNCTION api.public_tracking_submit_feedback_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.public_tracking_submit_feedback_v1(jsonb) TO service_role;

CREATE OR REPLACE VIEW public.v_driver_directory WITH (security_invoker = true) AS
 WITH delivery_evidence AS (
         SELECT DISTINCT ON (shipment.organization_id, shipment.client_id, shipment.id) shipment.organization_id,
            shipment.client_id,
            shipment.id AS shipment_id,
            assignment.driver_user_id AS user_id,
            shipment.delivered_at,
            stop.planned_window_end_at
           FROM shipments shipment
             JOIN route_stops stop ON stop.organization_id = shipment.organization_id AND stop.client_id = shipment.client_id AND stop.shipment_id = shipment.id AND stop.stop_kind = 'delivery'::text AND stop.created_at <= shipment.delivered_at
             JOIN route_run_assignments assignment ON assignment.organization_id = stop.organization_id AND assignment.route_run_id = stop.route_run_id AND assignment.driver_user_id IS NOT NULL AND assignment.assigned_at <= shipment.delivered_at AND (assignment.assignment_status = ANY (ARRAY['accepted'::text, 'completed'::text])) AND assignment.accepted_at <= shipment.delivered_at
          WHERE shipment.delivered_at >= date_trunc('week'::text, statement_timestamp(), 'UTC'::text) AND shipment.delivered_at <= statement_timestamp()
          ORDER BY shipment.organization_id, shipment.client_id, shipment.id, stop.created_at DESC, assignment.assigned_at DESC, stop.id
        ), completion_kpis AS (
         SELECT delivery_evidence.organization_id,
            delivery_evidence.user_id,
            count(*) FILTER (WHERE delivery_evidence.delivered_at >= date_trunc('day'::text, statement_timestamp(), 'UTC'::text))::integer AS deliveries_today,
            count(*)::integer AS deliveries_week,
            avg((delivery_evidence.delivered_at <= delivery_evidence.planned_window_end_at)::integer) AS on_time_pct
           FROM delivery_evidence
          GROUP BY delivery_evidence.organization_id, delivery_evidence.user_id
        ), feedback_kpis AS (
         SELECT feedback.organization_id,
            feedback.driver_user_id AS user_id,
            round(avg(feedback.rating)::numeric, 1) AS customer_rating
           FROM feedback_events feedback
          WHERE feedback.driver_user_id IS NOT NULL AND feedback.rating IS NOT NULL
          GROUP BY feedback.organization_id, feedback.driver_user_id
        )
 SELECT driver.id,
    driver.organization_id,
    driver.user_id,
    driver.driver_code,
    driver.status,
    driver.hired_at,
    driver.terminated_at,
    driver.phone,
    driver.emergency_contact_name,
    driver.emergency_contact_phone,
    driver.license_number,
    driver.license_class,
    driver.license_expires_at,
    driver.created_at,
    driver.updated_at,
    driver.user_full_name,
    driver.user_email,
    driver.current_vehicle_id,
    driver.current_branch_id,
    driver.active_assignment_started_at,
    driver.vehicle_plate,
    driver.vehicle_label,
    driver.branch_label,
    driver.document_count,
    driver.expired_document_count,
    driver.expiring_document_count,
    driver.earliest_document_expiry,
    driver.compliance_event_count,
    driver.compliance_event_count_24h,
    driver.critical_compliance_count,
    driver.last_compliance_event_at,
    driver.hos_segment_count,
    driver.hos_segment_count_24h,
    driver.last_active_at,
    driver.hos_active_segment_id,
    driver.hos_active_duty_status,
    driver.hos_active_segment_started_at,
    driver.is_active,
    driver.is_suspended,
    driver.is_inactive,
    driver.has_expired_documents,
    driver.has_expiring_documents,
    driver.tenure_seconds,
    completion.deliveries_today,
    completion.deliveries_week,
    completion.on_time_pct,
    feedback.customer_rating
   FROM ( WITH active_assignment AS (
                 SELECT DISTINCT ON (va.assigned_to_user_id) va.assigned_to_user_id,
                    va.vehicle_id,
                    va.branch_id,
                    va.started_at
                   FROM vehicle_assignments va
                  WHERE va.status = 'active'::text AND va.ended_at IS NULL AND va.assigned_to_user_id IS NOT NULL
                  ORDER BY va.assigned_to_user_id, va.started_at DESC
                ), document_agg AS (
                 SELECT dd.user_id,
                    count(*) AS document_count,
                    count(*) FILTER (WHERE dd.expires_at IS NOT NULL AND dd.expires_at <= CURRENT_DATE) AS expired_document_count,
                    count(*) FILTER (WHERE dd.expires_at IS NOT NULL AND dd.expires_at > CURRENT_DATE AND dd.expires_at <= (CURRENT_DATE + '30 days'::interval)::date) AS expiring_document_count,
                    min(dd.expires_at) FILTER (WHERE dd.expires_at IS NOT NULL) AS earliest_document_expiry
                   FROM driver_documents dd
                  GROUP BY dd.user_id
                ), latest_license AS (
                 SELECT DISTINCT ON (dd.organization_id, dd.user_id) dd.organization_id,
                    dd.user_id,
                    dd.metadata ->> 'license_number'::text AS license_number,
                    dd.metadata ->> 'class'::text AS license_class,
                    dd.expires_at
                   FROM driver_documents dd
                  WHERE dd.doc_type = ANY (ARRAY['driver_license'::text, 'license'::text])
                  ORDER BY dd.organization_id, dd.user_id, dd.created_at DESC, dd.id
                ), compliance_agg AS (
                 SELECT dce.user_id,
                    count(*) AS compliance_event_count,
                    count(*) FILTER (WHERE dce.created_at >= (now() - '24:00:00'::interval)) AS compliance_event_count_24h,
                    count(*) FILTER (WHERE (dce.payload ->> 'severity'::text) = 'critical'::text) AS critical_compliance_count,
                    max(dce.created_at) AS last_compliance_event_at
                   FROM driver_compliance_events dce
                  GROUP BY dce.user_id
                ), hos_agg AS (
                 SELECT dhos.driver_id,
                    count(*) AS hos_segment_count,
                    count(*) FILTER (WHERE dhos.segment_start >= (now() - '24:00:00'::interval)) AS hos_segment_count_24h,
                    max(dhos.segment_start) AS last_active_at
                   FROM driver_hours_of_service dhos
                  GROUP BY dhos.driver_id
                ), hos_open AS (
                 SELECT DISTINCT ON (dhos.driver_id) dhos.driver_id,
                    dhos.id AS open_segment_id,
                    dhos.duty_status AS open_duty_status,
                    dhos.segment_start AS open_segment_start
                   FROM driver_hours_of_service dhos
                  WHERE dhos.segment_end IS NULL
                  ORDER BY dhos.driver_id, dhos.segment_start DESC
                )
         SELECT dp.id,
            dp.organization_id,
            dp.user_id,
            dp.driver_code,
            dp.status,
            dp.hired_at,
            dp.terminated_at,
            NULLIF(btrim(dp.metadata ->> 'phone'::text), ''::text) AS phone,
            NULLIF(btrim(dp.metadata ->> 'emergency_contact_name'::text), ''::text) AS emergency_contact_name,
            NULLIF(btrim(dp.metadata ->> 'emergency_contact_phone'::text), ''::text) AS emergency_contact_phone,
            COALESCE(NULLIF(btrim(ll.license_number), ''::text), NULLIF(btrim(dp.metadata ->> 'license_number'::text), ''::text)) AS license_number,
            COALESCE(NULLIF(btrim(ll.license_class), ''::text), NULLIF(btrim(dp.metadata ->> 'license_class'::text), ''::text)) AS license_class,
            COALESCE(ll.expires_at::text, NULLIF(btrim(dp.metadata ->> 'license_expires_at'::text), ''::text)) AS license_expires_at,
            dp.created_at,
            dp.updated_at,
            u.full_name AS user_full_name,
            u.email AS user_email,
            aa.vehicle_id AS current_vehicle_id,
            aa.branch_id AS current_branch_id,
            aa.started_at AS active_assignment_started_at,
            vh.plate_number AS vehicle_plate,
            vh.plate_number AS vehicle_label,
                CASE
                    WHEN br.code IS NOT NULL AND br.name IS NOT NULL THEN (br.code || ' · '::text) || br.name
                    WHEN br.name IS NOT NULL THEN br.name
                    WHEN br.code IS NOT NULL THEN br.code
                    ELSE NULL::text
                END AS branch_label,
            COALESCE(da.document_count, 0::bigint)::integer AS document_count,
            COALESCE(da.expired_document_count, 0::bigint)::integer AS expired_document_count,
            COALESCE(da.expiring_document_count, 0::bigint)::integer AS expiring_document_count,
            da.earliest_document_expiry,
            COALESCE(ca.compliance_event_count, 0::bigint)::integer AS compliance_event_count,
            COALESCE(ca.compliance_event_count_24h, 0::bigint)::integer AS compliance_event_count_24h,
            COALESCE(ca.critical_compliance_count, 0::bigint)::integer AS critical_compliance_count,
            ca.last_compliance_event_at,
            COALESCE(ha.hos_segment_count, 0::bigint)::integer AS hos_segment_count,
            COALESCE(ha.hos_segment_count_24h, 0::bigint)::integer AS hos_segment_count_24h,
            ha.last_active_at,
            ho.open_segment_id AS hos_active_segment_id,
            ho.open_duty_status AS hos_active_duty_status,
            ho.open_segment_start AS hos_active_segment_started_at,
            dp.status = 'active'::text AS is_active,
            dp.status = 'suspended'::text AS is_suspended,
            dp.status = 'inactive'::text AS is_inactive,
            COALESCE(da.expired_document_count, 0::bigint) > 0 AS has_expired_documents,
            COALESCE(da.expiring_document_count, 0::bigint) > 0 AS has_expiring_documents,
                CASE
                    WHEN dp.hired_at IS NULL THEN NULL::bigint
                    ELSE EXTRACT(epoch FROM now() - dp.hired_at)::bigint
                END AS tenure_seconds
           FROM driver_profiles dp
             LEFT JOIN users u ON u.id = dp.user_id
             LEFT JOIN active_assignment aa ON aa.assigned_to_user_id = dp.user_id
             LEFT JOIN vehicles vh ON vh.id = aa.vehicle_id
             LEFT JOIN branches br ON br.id = aa.branch_id
             LEFT JOIN document_agg da ON da.user_id = dp.user_id
             LEFT JOIN latest_license ll ON ll.organization_id = dp.organization_id AND ll.user_id = dp.user_id
             LEFT JOIN compliance_agg ca ON ca.user_id = dp.user_id
             LEFT JOIN hos_agg ha ON ha.driver_id = dp.id
             LEFT JOIN hos_open ho ON ho.driver_id = dp.id) driver
     LEFT JOIN completion_kpis completion USING (organization_id, user_id)
     LEFT JOIN feedback_kpis feedback USING (organization_id, user_id);

COMMENT ON COLUMN public.v_driver_directory.customer_rating IS
  'Average customer rating, to one decimal place, of feedback attributed to the driver.';

DO $registry$
DECLARE
  v_setting record;
  v_resource jsonb := jsonb_build_object(
    'key', 'feedback_events',
    'label', 'Delivery feedback',
    'id_column', 'id',
    'relation', 'public.feedback_events',
    'read_scope_types', jsonb_build_array('tenant', 'platform'),
    'scope_columns', jsonb_build_object('tenant', 'organization_id'),
    'default_sort', jsonb_build_object('column', 'submitted_at', 'direction', 'desc'),
    'capability_read', 'shipments.read',
    'select', jsonb_build_array('id', 'organization_id', 'client_id', 'shipment_id', 'driver_user_id',
      'channel', 'rating', 'comment', 'submitted_at', 'created_at'),
    'filters', jsonb_build_array(
      jsonb_build_object('key', 'shipment_id', 'column', 'shipment_id', 'op', 'eq'),
      jsonb_build_object('key', 'driver_user_id', 'column', 'driver_user_id', 'op', 'eq'),
      jsonb_build_object('key', 'rating', 'column', 'rating', 'op', 'eq'))
  );
BEGIN
  SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version INTO STRICT v_setting
  FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id
    AND sv.category = s.category AND sv.scope_hash = s.scope_hash AND sv.value = s.cached_value
  WHERE s.category = 'ui_read_registry' AND s.scope_type = public.get_root_scope_type_key_v1()
    AND s.scope_id IS NULL AND sv.approved_at IS NOT NULL AND sv.effective_until IS NULL
  FOR UPDATE OF s, sv;

  IF jsonb_typeof(v_setting.value->'resources') IS DISTINCT FROM 'array'
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_setting.value->'resources') r WHERE r->>'key' = 'feedback_events') THEN
    RAISE EXCEPTION 'Delivery feedback requires an approved read registry without a feedback_events resource';
  END IF;

  PERFORM public.upsert_settings_value_v1('ui_read_registry', v_setting.scope_type, v_setting.scope_id,
    jsonb_set(v_setting.value, '{resources}', (v_setting.value->'resources') || jsonb_build_array(v_resource)),
    'migration:20261217030529_public_tracking_delivery_feedback_v1.sql', v_setting.schema_version,
    'Register tenant-scoped delivery feedback readback');
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
END;
$registry$;

-- Extend the sealed executor receipt with only the feedback ledger read.
DO $receipt$
DECLARE
  prior_seal text;
  prior_before jsonb;
  prior_after jsonb;
  added jsonb := jsonb_build_array(jsonb_build_object(
    'object_kind', 'relation', 'object_id', 'public.feedback_events'::regclass::oid,
    'privilege', 'SELECT', 'column_name', NULL));
  current_plan jsonb;
  expected_after jsonb;
  digest text;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid = 'public.marketplace_review_readback_state_v1'::regclass)
      IS DISTINCT FROM current_user::regrole::oid THEN
    RAISE EXCEPTION 'Delivery feedback receipt requires the existing receipt owner' USING ERRCODE = '42501';
  END IF;
  prior_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  IF prior_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || digest THEN
    RAISE EXCEPTION 'Marketplace predecessor receipt integrity mismatch';
  END IF;

  SELECT value INTO STRICT prior_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT prior_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
    INTO current_plan FROM public.ui_rpc_executor_privilege_plan_v1() AS p;
  SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
    entry->>'privilege', entry->>'column_name') INTO expected_after
  FROM jsonb_array_elements(prior_after || added) AS plan(entry);
  IF current_plan IS DISTINCT FROM expected_after THEN
    RAISE EXCEPTION 'Unexpected executor plan delta for delivery feedback';
  END IF;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value) VALUES (
    'public_tracking_delivery_feedback_extension_v1',
    jsonb_build_object('predecessor_seal', prior_seal, 'plan_before', prior_before, 'plan_after', prior_after, 'added', added)
  );
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || added) AS plan(entry)
  ) WHERE key IN ('plan_before', 'plan_after');
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || digest);
END;
$receipt$;

COMMIT;
