-- Public tracking contact: a verified tracking session can open (or add to) a support case for its
-- shipment, or send a masked in-app message to the courier on the active delivery run. Both reuse the
-- support case, event and message ledgers. No phone number of the customer or the courier is read or
-- returned; the session, the shipment and the active run decide every routing field.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- Contact has its own per-IP window, a per-case message window and per-target switches in the tracking policy.
UPDATE public.schema_registry
SET schema = jsonb_set(
  jsonb_set(
    jsonb_set(schema, '{properties,rate_limit,properties,contact}', '{"$ref":"#/definitions/rate_limit"}'::jsonb),
    '{properties,rate_limit,properties,contact_case}', '{"$ref":"#/definitions/rate_limit"}'::jsonb),
  '{properties,contact}',
  '{"type":"object","additionalProperties":false,"properties":{"support_enabled":{"type":"boolean"},"courier_enabled":{"type":"boolean"}}}'::jsonb)
WHERE category = 'public_tracking_policy' AND version = 1;

-- The active courier is the driver of the in-progress run that holds the shipment's delivery stop,
-- matching the live-delivery lookup. Only identifiers are returned, never contact details.
CREATE FUNCTION public.public_tracking_active_courier_v1(p_organization_id uuid, p_client_id uuid, p_shipment_id uuid)
RETURNS TABLE (route_run_id uuid, driver_user_id uuid)
LANGUAGE sql
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT rr.id, rr.driver_user_id
  FROM public.shipments s
  JOIN public.route_stops rs
    ON (rs.shipment_id, rs.client_id, rs.organization_id) = (s.id, s.client_id, s.organization_id)
   AND rs.stop_kind = 'delivery'
   AND rs.metadata->>'shipment_action' IS NULL
  JOIN public.route_runs rr
    ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
  WHERE (s.id, s.client_id, s.organization_id) = (p_shipment_id, p_client_id, p_organization_id)
    AND s.status = 'out_for_delivery'
    AND rr.status = 'in_progress' AND rr.started_at IS NOT NULL AND rr.ended_at IS NULL
    AND rr.driver_user_id IS NOT NULL
  ORDER BY rs.created_at DESC, rs.id DESC
  LIMIT 1;
$function$;

REVOKE ALL ON FUNCTION public.public_tracking_active_courier_v1(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_tracking_active_courier_v1(uuid, uuid, uuid) TO service_role;

-- Restated from the replayed catalog body of 20261217030529_public_tracking_delivery_feedback_v1.sql; only the contact block is new.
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
  v_can_contact_support BOOLEAN;
  v_can_message_courier BOOLEAN;
  v_support_case_open BOOLEAN;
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

  -- Contact capability is boolean only: courier messaging needs an active courier, and no contact detail is returned.
  v_can_contact_support := public.public_tracking_bool_v1(v_policy, ARRAY['contact','support_enabled'], TRUE);
  v_can_message_courier := public.public_tracking_bool_v1(v_policy, ARRAY['contact','courier_enabled'], TRUE)
    AND EXISTS (
      SELECT 1
      FROM public.public_tracking_active_courier_v1(v_session.organization_id, v_session.client_id, v_session.shipment_id)
    );
  v_support_case_open := EXISTS (
    SELECT 1
    FROM public.support_cases sc
    WHERE (sc.organization_id, sc.client_id, sc.resource_type, sc.resource_id) =
        (v_session.organization_id, v_session.client_id, 'shipment', v_session.shipment_id)
      AND sc.request_source = 'public_tracking_contact'
      AND sc.request_type_key = 'contact_support'
      AND sc.status IN ('open', 'in_progress')
  );

  RETURN jsonb_build_object(
    'contact', jsonb_build_object(
      'can_contact_support', v_can_contact_support,
      'can_message_courier', v_can_message_courier,
      'support_case_open', v_support_case_open
    ),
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

-- A verified session contacts support or the active courier. Every message is an inbound in-app
-- message on a shipment support case, so operators see the whole conversation in the support queue.
CREATE FUNCTION api.public_tracking_submit_contact_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_input jsonb := COALESCE(p_input, '{}'::jsonb);
  v_token text := NULLIF(btrim(COALESCE(v_input->>'session_token', '')), '');
  v_ip_hash text := NULLIF(btrim(COALESCE(v_input->>'ip_hash', '')), '');
  v_target text;
  v_subject text;
  v_message text;
  v_request_type text;
  v_rate record;
  v_session record;
  v_policy jsonb;
  v_route_run_id uuid;
  v_driver_user_id uuid;
  v_case public.support_cases%ROWTYPE;
  v_window_seconds int;
  v_max_messages int;
  v_message_id uuid;
  v_created_at timestamptz;
  v_error text;
BEGIN
  IF v_token IS NULL OR v_ip_hash IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'invalid_session'));
  END IF;

  SELECT * INTO v_rate
  FROM public.public_tracking_rate_limit_state_v1(public.public_tracking_policy_v1('{}'::jsonb), 'contact', v_ip_hash)
  LIMIT 1;
  IF COALESCE(v_rate.recent_requests, 0) >= COALESCE(v_rate.max_requests, 1) THEN
    PERFORM public.public_tracking_log_event_v1('contact', v_ip_hash, NULL, 'rate_limited');
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'rate_limited'));
  END IF;

  SELECT ts.id, ts.organization_id, ts.client_id, ts.sender_id, ts.recipient_id, ts.shipment_id, s.tracking_number
  INTO v_session
  FROM public.tracking_sessions ts
  JOIN public.shipments s ON (s.id, s.client_id, s.organization_id) = (ts.shipment_id, ts.client_id, ts.organization_id)
  WHERE ts.status = 'active'
    AND (ts.expires_at IS NULL OR ts.expires_at > workflow_now())
    AND ts.token_hash = crypt(v_token, ts.token_hash)
  ORDER BY ts.created_at DESC
  LIMIT 1;
  IF NOT FOUND THEN
    PERFORM public.public_tracking_log_event_v1('contact', v_ip_hash, NULL, 'invalid_session');
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'invalid_session'));
  END IF;

  v_policy := public.public_tracking_policy_v1(jsonb_build_object(
    'organization_id', v_session.organization_id, 'client_id', v_session.client_id, 'sender_id', v_session.sender_id));
  IF jsonb_typeof(v_input->'target') = 'string' THEN
    v_target := v_input->>'target';
  END IF;
  IF jsonb_typeof(v_input->'subject') = 'string' THEN
    v_subject := NULLIF(btrim(v_input->>'subject'), '');
  END IF;
  IF jsonb_typeof(v_input->'message') = 'string' THEN
    v_message := NULLIF(btrim(v_input->>'message'), '');
  END IF;

  -- Messages are required trimmed text up to 1,000 characters; a subject is optional and only for support.
  IF v_target IS NULL OR v_target NOT IN ('support', 'courier')
    OR v_message IS NULL OR char_length(v_message) > 1000
    OR COALESCE(jsonb_typeof(v_input->'subject'), 'null') NOT IN ('string', 'null')
    OR char_length(v_subject) > 200
    OR (v_target = 'courier' AND v_subject IS NOT NULL) THEN
    v_error := 'invalid_request';
  ELSIF NOT public.public_tracking_bool_v1(v_policy, ARRAY['contact', v_target || '_enabled'], TRUE) THEN
    v_error := 'disabled';
  ELSIF v_target = 'courier' THEN
    SELECT c.route_run_id, c.driver_user_id INTO v_route_run_id, v_driver_user_id
    FROM public.public_tracking_active_courier_v1(v_session.organization_id, v_session.client_id, v_session.shipment_id) c;
    IF NOT FOUND THEN
      v_error := 'no_active_courier';
    END IF;
  END IF;

  IF v_error IS NULL THEN
    v_request_type := CASE v_target WHEN 'support' THEN 'contact_support' ELSE 'courier_message' END;
    -- One open case per shipment and target (and per courier run), so concurrent first messages share it.
    PERFORM pg_advisory_xact_lock(hashtext('public_tracking_contact:' || v_session.shipment_id || ':' || v_request_type));
    SELECT sc.* INTO v_case
    FROM public.support_cases sc
    WHERE (sc.organization_id, sc.client_id, sc.resource_type, sc.resource_id) =
        (v_session.organization_id, v_session.client_id, 'shipment', v_session.shipment_id)
      AND sc.request_source = 'public_tracking_contact'
      AND sc.request_type_key = v_request_type
      AND sc.status IN ('open', 'in_progress')
      AND (v_target = 'support' OR (
        sc.metadata->>'route_run_id' = v_route_run_id::text
        AND sc.metadata->>'driver_user_id' = v_driver_user_id::text))
    ORDER BY sc.created_at DESC, sc.id DESC
    LIMIT 1
    FOR UPDATE;

    IF v_case.id IS NOT NULL THEN
      v_window_seconds := public.public_tracking_int_v1(v_policy, ARRAY['rate_limit', 'contact_case', 'window_seconds'], 3600, 1, 86400);
      v_max_messages := public.public_tracking_int_v1(v_policy, ARRAY['rate_limit', 'contact_case', 'max_requests'], 5, 1, 1000);
      IF (SELECT count(*) FROM public.support_messages m
          WHERE m.support_case_id = v_case.id AND m.actor_system = 'public_tracking'
            AND m.created_at >= workflow_now() - make_interval(secs => v_window_seconds)) >= v_max_messages THEN
        v_error := 'rate_limited';
      END IF;
    ELSE
      INSERT INTO public.support_cases (
        organization_id, client_id, sender_id, resource_type, resource_id, status, priority, subject, channel,
        opened_at, metadata, created_at, updated_at
      )
      VALUES (
        v_session.organization_id, v_session.client_id, v_session.sender_id, 'shipment', v_session.shipment_id,
        'open', 'medium', v_subject, 'in_app', workflow_now(),
        jsonb_strip_nulls(jsonb_build_object(
          'source', 'public_tracking_contact', 'request_type', v_request_type,
          'tracking_number', v_session.tracking_number, 'session_id', v_session.id,
          'recipient_id', v_session.recipient_id,
          'route_run_id', v_route_run_id, 'driver_user_id', v_driver_user_id)),
        workflow_now(), workflow_now()
      )
      RETURNING * INTO v_case;

      INSERT INTO public.support_case_events (
        support_case_id, organization_id, event_type, from_status, to_status, actor_system, payload, case_version, created_at
      )
      VALUES (
        v_case.id, v_case.organization_id, 'support_case.created', NULL, 'open', 'public_tracking',
        jsonb_build_object('request_type', v_request_type, 'channel', 'in_app', 'priority', v_case.priority),
        v_case.version, workflow_now()
      );
    END IF;
  END IF;

  IF v_error IS NULL THEN
    v_message_id := public.public_tracking_emit_support_message_v1(
      v_case.id, v_case.organization_id, 'inbound', 'in_app', 'public_tracking', v_message,
      jsonb_strip_nulls(jsonb_build_object(
        'target', v_target, 'masked', true, 'tracking_session_id', v_session.id,
        'route_run_id', v_route_run_id, 'driver_user_id', v_driver_user_id)));
    SELECT m.created_at INTO v_created_at FROM public.support_messages m WHERE m.id = v_message_id;

    UPDATE public.support_cases SET version = version + 1, updated_at = workflow_now()
    WHERE id = v_case.id
    RETURNING * INTO v_case;
    -- The event repeats the message routing so client and sender readers see it as customer-facing.
    INSERT INTO public.support_case_events (
      support_case_id, organization_id, event_type, from_status, to_status, actor_system, payload, case_version, created_at
    )
    VALUES (
      v_case.id, v_case.organization_id, 'support_case.message_sent', v_case.status, v_case.status, 'public_tracking',
      jsonb_build_object('support_message_id', v_message_id, 'direction', 'inbound', 'channel', 'in_app',
        'has_body', true, 'target', v_target),
      v_case.version, workflow_now()
    );
  END IF;

  PERFORM public.public_tracking_log_event_v1('contact', v_ip_hash, NULL, COALESCE(v_error, 'accepted'),
    v_session.organization_id, v_session.client_id, v_session.shipment_id, v_session.id,
    jsonb_strip_nulls(jsonb_build_object('target', v_target, 'support_case_id', v_case.id, 'support_message_id', v_message_id)));
  IF v_error IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', v_error));
  END IF;

  IF v_target = 'courier' THEN
    RETURN jsonb_build_object('ok', true, 'target', v_target, 'message_id', v_message_id,
      'created_at', v_created_at, 'masked_channel', 'in_app');
  END IF;
  RETURN jsonb_build_object('ok', true, 'target', v_target, 'support_case_id', v_case.id,
    'message_id', v_message_id, 'created_at', v_created_at);
END;
$function$;

REVOKE ALL ON FUNCTION api.public_tracking_submit_contact_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.public_tracking_submit_contact_v1(jsonb) TO service_role;

COMMIT;
