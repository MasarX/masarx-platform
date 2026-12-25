BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.enqueue_comms_attempt_v1(
  p_args JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_args JSONB := COALESCE(p_args, '{}'::jsonb);
  v_user_id UUID := auth.uid();
  v_scope_type TEXT := COALESCE(public.current_user_scope_type(), 'global');
  v_scope_id UUID := public.current_user_scope_id();
  v_user_org_id UUID := public.current_user_org_id();
  v_shipment_id UUID := NULL;
  v_shipment public.shipments%ROWTYPE;
  v_requested_channel TEXT := lower(NULLIF(btrim(COALESCE(v_args->>'channel', '')), ''));
  v_call_types CONSTANT JSONB := jsonb_build_object(
    'sms', 'comms_sms', 'whatsapp', 'comms_whatsapp', 'email', 'comms_email',
    'voice', 'comms_voice', 'call', 'comms_voice'
  );
  v_channel TEXT;
  v_call_type TEXT;
  v_preview BOOLEAN := COALESCE(v_args->'dry_run' = 'true'::jsonb, FALSE);
  v_queue_entry JSONB;
  v_template_id UUID := NULL;
  v_template_key TEXT := NULL;
  v_template public.message_templates%ROWTYPE;
  v_message_text TEXT := NULL;
  v_recipient public.recipients%ROWTYPE;
  v_recipient_override JSONB := COALESCE(v_args->'recipient_override', '{}'::jsonb);
  v_correlation_id UUID := gen_random_uuid();
  v_policy JSONB := '{}'::jsonb;
  v_allowed_channels JSONB := '[]'::jsonb;
  v_allow_operator BOOLEAN := FALSE;
  v_settings_resolution_id UUID := NULL;
  v_provider_id UUID := NULL;
  v_operation public.operation_templates%ROWTYPE;
  v_headers JSONB := '{}'::jsonb;
  v_body JSONB := '{}'::jsonb;
  v_render_context JSONB := '{}'::jsonb;
  v_outbound_call_id UUID := NULL;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'enqueue_comms_attempt_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  IF public.user_has_resource_capability_v1('comms', 'write') IS NOT TRUE THEN
    RAISE EXCEPTION 'enqueue_comms_attempt_v1 requires comms.write capability'
      USING ERRCODE = '42501';
  END IF;

  BEGIN
    v_shipment_id := NULLIF(v_args->>'shipment_id', '')::UUID;
  EXCEPTION
    WHEN others THEN
      v_shipment_id := NULL;
  END;

  BEGIN
    v_template_id := NULLIF(v_args->>'template_id', '')::UUID;
  EXCEPTION
    WHEN others THEN
      v_template_id := NULL;
  END;

  v_template_key := NULLIF(btrim(COALESCE(v_args->>'template_key', '')), '');
  v_message_text := NULLIF(COALESCE(v_args->>'message_text', ''), '');

  IF v_shipment_id IS NULL
     OR (v_args ? 'channel' AND v_requested_channel IS NULL)
     OR (v_args ? 'dry_run' AND jsonb_typeof(v_args->'dry_run') <> 'boolean') THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code', 'invalid_request')
    );
  END IF;

  SELECT *
    INTO v_shipment
    FROM public.shipments s
   WHERE s.id = v_shipment_id
     AND (
       public.is_platform_user()
       OR (
         v_scope_type = 'tenant'
         AND s.organization_id = v_user_org_id
       )
       OR (
         v_scope_type = 'client'
         AND s.client_id = v_scope_id
       )
       OR (
         v_scope_type = 'sender'
         AND s.sender_id = v_scope_id
       )
     )
   LIMIT 1;

  IF v_shipment.id IS NULL THEN
    RAISE EXCEPTION 'enqueue_comms_attempt_v1 forbidden or shipment not found: %', v_shipment_id
      USING ERRCODE = '42501';
  END IF;

  SELECT r.*
    INTO v_recipient
    FROM public.recipients r
   WHERE r.id = v_shipment.recipient_id
     AND r.organization_id = v_shipment.organization_id
     AND r.client_id = v_shipment.client_id
   LIMIT 1;

  SELECT rp.value, rp.settings_version_id
    INTO v_policy, v_settings_resolution_id
    FROM public.resolve_communication_policy(
      jsonb_build_object(
        'organization_id', v_shipment.organization_id,
        'client_id', v_shipment.client_id,
        'sender_id', v_shipment.sender_id,
        'shipment_id', v_shipment.id
      )
    ) AS rp
   LIMIT 1;

  v_policy := COALESCE(v_policy, '{}'::jsonb);
  v_allowed_channels := COALESCE(v_policy->'allowed_channels', '[]'::jsonb);

  BEGIN
    v_allow_operator := COALESCE(NULLIF(v_policy->>'allow_operator_initiated_send', '')::BOOLEAN, FALSE);
  EXCEPTION
    WHEN others THEN
      v_allow_operator := FALSE;
  END;

  IF v_allow_operator IS DISTINCT FROM TRUE THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object(
        'code', 'comms_operator_initiated_disabled',
        'policy_key', 'communication_policy.allow_operator_initiated_send'
      ),
      'correlation_id', v_correlation_id::text
    );
  END IF;

  IF v_recipient.id IS NULL THEN
    RETURN jsonb_build_object(
      'ok', FALSE, 'error', jsonb_build_object('code', 'comms_recipient_unavailable'),
      'correlation_id', v_correlation_id::text
    );
  END IF;

  IF jsonb_typeof(v_allowed_channels) <> 'array' THEN
    v_allowed_channels := '[]'::jsonb;
  END IF;

  IF v_requested_channel IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(v_allowed_channels) AS ch(value)
    WHERE lower(ch.value) = v_requested_channel
  ) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object(
        'code', 'comms_channel_not_allowed',
        'channel', v_requested_channel,
        'allowed_channels', v_allowed_channels
      ),
      'correlation_id', v_correlation_id::text
    );
  END IF;

  -- Explicit choices restrict the candidates. A refusal covers both voice aliases.
  WITH candidates AS (
    SELECT lower(ch.value) AS channel, ch.position, v_call_types->>lower(ch.value) AS call_type
      FROM jsonb_array_elements_text(v_allowed_channels) WITH ORDINALITY AS ch(value, position)
     WHERE v_requested_channel IS NULL OR lower(ch.value) = v_requested_channel
  )
  SELECT c.channel, c.call_type
    INTO v_channel, v_call_type
    FROM candidates c
    CROSS JOIN LATERAL (
      SELECT bool_or(pref.opted_out) AS refused, bool_or(pref.is_primary) AS preferred
        FROM public.recipient_preferences pref
       WHERE pref.recipient_id = v_recipient.id
         AND v_call_types->>lower(pref.channel) = c.call_type
    ) consent
   WHERE c.call_type IS NOT NULL
     AND consent.refused IS NOT TRUE
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_each_text(v_call_types) AS equivalent(channel, call_type)
        WHERE equivalent.call_type = c.call_type
          AND (COALESCE(v_recipient.communication_preferences->(equivalent.channel || '_opt_in'), 'true'::jsonb) <> 'true'::jsonb
               OR COALESCE(v_recipient.communication_preferences #> ARRAY[equivalent.channel, 'enabled'], 'true'::jsonb) <> 'true'::jsonb)
     )
     AND NULLIF(btrim(CASE WHEN c.channel = 'email'
           THEN COALESCE(v_recipient_override->>'email', v_recipient.email)
           ELSE COALESCE(v_recipient_override->>'phone_number', v_recipient.phone_number)
         END), '') IS NOT NULL
   ORDER BY (c.call_type = v_call_types->>lower(btrim(v_recipient.preferred_comm_channel))) DESC NULLS LAST,
            (consent.preferred IS TRUE) DESC, c.position
   LIMIT 1;

  IF v_channel IS NULL THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code', CASE
        WHEN v_requested_channel IS NOT NULL AND NOT (v_call_types ? v_requested_channel)
          THEN 'comms_channel_not_supported'
        ELSE 'comms_no_eligible_channel'
      END, 'channel', v_requested_channel),
      'correlation_id', v_correlation_id::text
    );
  END IF;

  BEGIN
    v_provider_id := NULLIF(v_args->>'provider_id', '')::UUID;
  EXCEPTION
    WHEN others THEN
      v_provider_id := NULL;
  END;

  IF v_provider_id IS NULL THEN
    BEGIN
      v_provider_id := NULLIF(v_policy #>> ARRAY['operator_initiated', v_channel, 'provider_id'], '')::UUID;
    EXCEPTION
      WHEN others THEN
        v_provider_id := NULL;
    END;
  END IF;

  IF v_provider_id IS NULL THEN
    SELECT p.id
      INTO v_provider_id
      FROM public.providers p
      JOIN public.operation_templates ot
        ON ot.provider_id = p.id
     WHERE p.organization_id = v_shipment.organization_id
       AND p.provider_type = 'comms'
       AND p.enabled IS TRUE
       AND ot.call_type = v_call_type
     ORDER BY p.priority_rank DESC, p.updated_at DESC NULLS LAST
     LIMIT 1;
  END IF;

  IF v_provider_id IS NULL THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code', 'comms_provider_missing', 'channel', v_channel),
      'correlation_id', v_correlation_id::text
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.providers p
    WHERE p.id = v_provider_id
      AND p.organization_id = v_shipment.organization_id
  ) THEN
    RAISE EXCEPTION 'enqueue_comms_attempt_v1 provider is outside shipment organization'
      USING ERRCODE = '42501';
  END IF;

  SELECT ot.*
    INTO v_operation
    FROM public.operation_templates ot
    JOIN public.providers p ON p.id = ot.provider_id
   WHERE ot.provider_id = v_provider_id
     AND p.organization_id = v_shipment.organization_id
     AND ot.call_type = v_call_type
   ORDER BY ot.updated_at DESC NULLS LAST
   LIMIT 1;

  IF v_operation.id IS NULL THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code', 'comms_operation_template_missing', 'channel', v_channel),
      'correlation_id', v_correlation_id::text
    );
  END IF;

  IF v_template_id IS NULL AND v_template_key IS NULL THEN
    -- When consent changes the transport, use its own configured template.
    SELECT mt.*
      INTO v_template
      FROM jsonb_array_elements_text(NULLIF(v_policy->'templates', 'null'::jsonb))
           WITH ORDINALITY AS item(value, position)
      JOIN public.message_templates mt
        ON mt.organization_id = v_shipment.organization_id
       AND mt.template_name = item.value
       AND mt.archived IS DISTINCT FROM TRUE
       AND v_call_types->>lower(mt.channel) = v_call_type
     ORDER BY item.position
     LIMIT 1;
  ELSE
    SELECT mt.*
      INTO v_template
      FROM public.message_templates mt
     WHERE mt.organization_id = v_shipment.organization_id
       AND mt.archived IS DISTINCT FROM TRUE
       AND (mt.id = v_template_id OR (v_template_id IS NULL AND mt.template_name = v_template_key))
     LIMIT 1;
  END IF;

  v_render_context := jsonb_strip_nulls(jsonb_build_object(
    'shipment_id', v_shipment.id,
    'tracking_number', v_shipment.tracking_number,
    'client_reference_number', v_shipment.client_reference_number,
    'carrier_reference_number', v_shipment.carrier_reference_number,
    'recipient_name', v_recipient.name,
    'recipient_email', CASE WHEN v_channel = 'email' THEN COALESCE(v_recipient_override->>'email', v_recipient.email) END,
    'recipient_phone', COALESCE(v_recipient_override->>'phone_number', v_recipient.phone_number),
    'channel', v_channel
  ));

  IF v_message_text IS NULL AND v_template.id IS NOT NULL THEN
    v_template_id := v_template.id;
    v_message_text := trim(both '"' FROM public.render_template(to_jsonb(v_template.body_template), v_render_context)::text);
  END IF;

  IF v_message_text IS NULL OR btrim(v_message_text) = '' THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'error', jsonb_build_object('code', 'comms_template_missing', 'channel', v_channel),
      'correlation_id', v_correlation_id::text
    );
  END IF;

  v_render_context := jsonb_strip_nulls(v_render_context || jsonb_build_object(
    'message_text', v_message_text,
    'template_id', v_template_id
  ));

  IF v_operation.headers_template IS NOT NULL THEN
    v_headers := COALESCE(public.render_template(v_operation.headers_template, v_render_context), '{}'::jsonb);
  END IF;

  IF v_operation.body_template IS NOT NULL THEN
    v_body := COALESCE(public.render_template(v_operation.body_template, v_render_context), '{}'::jsonb);
  ELSE
    v_body := jsonb_strip_nulls(jsonb_build_object(
      'message_text', v_message_text,
      'template_id', v_template_id,
      'recipient', jsonb_strip_nulls(jsonb_build_object(
        'id', v_recipient.id,
        'phone_number', COALESCE(v_recipient_override->>'phone_number', v_recipient.phone_number),
        'email', COALESCE(v_recipient_override->>'email', v_recipient.email)
      ))
    ));
  END IF;

  -- Preview performs the same scoped checks and returns no contact or rendered content.
  IF v_preview THEN
    RETURN jsonb_build_object('ok', TRUE, 'status', 'preview', 'channel', v_channel,
                              'shipment_id', v_shipment.id);
  END IF;

  INSERT INTO public.outbound_calls (
    call_type,
    target_type,
    target_id,
    method,
    url,
    headers,
    body,
    priority,
    max_retries,
    correlation_id,
    shipment_id,
    context
  )
  VALUES (
    v_call_type,
    'provider',
    v_provider_id,
    v_operation.method,
    v_operation.url_template,
    COALESCE(v_headers, '{}'::jsonb),
    COALESCE(v_body, '{}'::jsonb),
    100,
    3,
    v_correlation_id,
    v_shipment.id,
    jsonb_strip_nulls(jsonb_build_object(
      'source', 'console.shipments_drawer.send_now',
      'requested_by_user_id', v_user_id,
      'recipient_id', v_recipient.id,
      'client_id', v_shipment.client_id,
      'sender_id', v_shipment.sender_id,
      'channel', v_channel,
      'template_id', v_template_id,
      'operation_template_id', v_operation.id,
      'settings_resolution_id', v_settings_resolution_id
    ))
  )
  RETURNING id, jsonb_build_object('id', id, 'shipment_id', shipment_id, 'channel', context->>'channel')
       INTO v_outbound_call_id, v_queue_entry;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'comms_attempt_id', v_outbound_call_id,
    'outbound_call_id', v_outbound_call_id,
    'queue_entry', v_queue_entry,
    'shipment_id', v_shipment.id,
    'channel', v_channel,
    'template_id', v_template_id,
    'status', 'queued',
    'correlation_id', v_correlation_id::text,
    'settings_resolution_id', v_settings_resolution_id
  );
END;
$function$;

COMMENT ON FUNCTION public.enqueue_comms_attempt_v1(JSONB)
  IS 'Preview with dry_run=true or enqueue an operator message. Omit channel to resolve current recipient preferences and policy. Explicit channels must still be eligible.';

REVOKE ALL ON FUNCTION public.enqueue_comms_attempt_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.enqueue_comms_attempt_v1(JSONB) TO authenticated, service_role;

COMMIT;
