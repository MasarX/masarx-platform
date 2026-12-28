-- The remaining lookups of a workflow run and of its outbound calls that reach a record by id read it only in the organization that
-- owns the run or the call. A record of another organization gets the answer of a record that does not exist.
-- A reply that stops messages also counts when the message source belongs to no sender: it is stored for the recipients with that
-- number in the organization of the source.
-- Five steps change only the shipment that they checked, and shipment history uses that same organization and client scope. An id that two shipments share from before 20261228060200 leads to no other one.
-- A new address version names a client of its own organization, one that the caller can read. Shipments, addresses and recipients
-- already have a key that binds the client to the organization.
--
-- Bodies start from the live definitions. One internal helper is added; no existing signature, data or grant changes are made, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- Records a shipment action only after the caller has named the checked scope.
CREATE OR REPLACE FUNCTION workflow_handlers.record_shipment_action_v2(
  p_organization_id UUID,
  p_client_id UUID,
  p_shipment_id UUID,
  p_action_type TEXT,
  p_action_category TEXT,
  p_action_data JSONB DEFAULT '{}'::jsonb,
  p_notes TEXT DEFAULT NULL,
  p_canonical_status TEXT DEFAULT NULL,
  p_performed_by_system TEXT DEFAULT 'workflow_handlers',
  p_assigned_to UUID DEFAULT NULL,
  p_action_timestamp TIMESTAMPTZ DEFAULT NULL
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, workflow_handlers, extensions, pg_temp
AS $function$
DECLARE
  v_action_id UUID;
  v_idempotency_key TEXT := NULLIF(btrim(COALESCE(p_action_data->>'idempotency_key', '')), '');
  v_shipment public.shipments%ROWTYPE;
BEGIN
  IF p_shipment_id IS NULL OR NULLIF(btrim(COALESCE(p_action_type, '')), '') IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT *
    INTO v_shipment
    FROM public.shipments
   WHERE id = p_shipment_id
     AND organization_id = p_organization_id
     AND client_id = p_client_id
   LIMIT 1;

  IF v_shipment.id IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_idempotency_key IS NOT NULL THEN
    SELECT sa.id
      INTO v_action_id
      FROM public.shipment_actions sa
     WHERE sa.shipment_id = p_shipment_id
       AND sa.organization_id = p_organization_id
       AND sa.client_id = p_client_id
       AND sa.action_type = p_action_type
       AND sa.action_category = p_action_category
       AND sa.action_data->>'idempotency_key' = v_idempotency_key
     ORDER BY sa.created_at DESC
     LIMIT 1;

    IF v_action_id IS NOT NULL THEN
      RETURN v_action_id;
    END IF;
  END IF;

  INSERT INTO public.shipment_actions (
    shipment_id,
    organization_id,
    client_id,
    action_type,
    action_category,
    canonical_status,
    assigned_to,
    performed_by_system,
    action_data,
    notes,
    timestamp
  ) VALUES (
    p_shipment_id,
    v_shipment.organization_id,
    v_shipment.client_id,
    p_action_type,
    p_action_category,
    p_canonical_status,
    p_assigned_to,
    p_performed_by_system,
    COALESCE(p_action_data, '{}'::jsonb),
    p_notes,
    COALESCE(p_action_timestamp, now())
  )
  RETURNING id INTO v_action_id;

  RETURN v_action_id;
END;
$function$;
REVOKE ALL ON FUNCTION workflow_handlers.record_shipment_action_v2(uuid, uuid, uuid, text, text, jsonb, text, text, text, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION workflow_handlers.record_shipment_action_v2(uuid, uuid, uuid, text, text, jsonb, text, text, text, uuid, timestamptz) TO service_role;


CREATE OR REPLACE FUNCTION public.send_comms_reply_core_impl(p_webhook_id uuid, p_webhook_source_id uuid, p_comm jsonb, p_organization_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_policy_row RECORD;
    v_policy JSONB := '{}'::jsonb;
    v_intents JSONB := '{}'::jsonb;
    v_match_text TEXT;
    v_policy_scope_type TEXT;
    v_policy_scope_id UUID;
    v_policy_settings_id UUID;
    v_policy_settings_version_id UUID;
    v_policy_version INT;
    v_scope_path JSONB := '[]'::jsonb;
    v_settings_resolution_id UUID;

    v_reply_text TEXT := lower(COALESCE(p_comm->>'reply_text', ''));
    v_reply_payload TEXT := lower(COALESCE(p_comm->>'reply_payload', ''));
    v_recipient_raw TEXT := NULLIF(p_comm->>'recipient', '');
    v_recipient TEXT := public.normalize_phone_number(v_recipient_raw);
    v_message_id TEXT := NULLIF(p_comm->>'message_id', '');

    v_intent TEXT := 'fallback';
    v_intent_cfg JSONB := '{}'::jsonb;
    v_template TEXT;
    v_not_found_template TEXT;
    v_requires_shipment BOOLEAN := FALSE;
    v_stop_workflow BOOLEAN := FALSE;
    v_opt_out BOOLEAN := FALSE;
    v_wants_stop BOOLEAN := FALSE;
    v_allow_opted_out_send BOOLEAN := FALSE;

    v_message TEXT;
    v_eta TEXT;
    v_tracking TEXT;
    v_status TEXT;
    v_shipment RECORD;
    v_shipment_id UUID := NULL;
    v_lookup_reason TEXT := NULL;

    v_sender_id UUID := NULL;
    v_client_id UUID := NULL;
    v_auth_config_id UUID := NULL;

    v_recipient_id UUID := NULL;
    v_recipient_ids UUID[] := '{}';
    v_is_opted_out BOOLEAN := FALSE;
    v_inbound_at TIMESTAMPTZ := NULL;

    v_dry_run BOOLEAN := FALSE;
    v_outbound_call_id UUID := NULL;
    v_queued BOOLEAN := FALSE;
    v_error TEXT := NULL;
    v_decision_inputs JSONB;
    v_corr UUID := NULL;
    v_render_context JSONB;

    -- Disambiguation session
    v_session RECORD;
    v_session_id UUID := NULL;
    v_session_shipments JSONB := '[]'::jsonb;
    v_selection_raw TEXT := NULL;
    v_selection_norm TEXT := NULL;
    v_selected JSONB := NULL;
    v_selected_shipment_id UUID := NULL;
    v_multi_cfg JSONB := '{}'::jsonb;
    v_multi_template TEXT := NULL;
    v_multi_invalid_template TEXT := NULL;
    v_multi_ttl_seconds INT := NULL;
    v_multi_max_options INT := NULL;
    v_options_text TEXT := NULL;
    v_match_n INT := 0;
    v_has_more BOOLEAN := FALSE;

    -- Rate limit
    v_rate_cfg JSONB := '{}'::jsonb;
    v_rate_enabled BOOLEAN := FALSE;
    v_rate_window_seconds INT := NULL;
    v_rate_max_replies INT := NULL;
    v_rate_result JSONB := NULL;
BEGIN
    -- Resolve sender/client context from webhook source (prevents cross-client leakage within org).
    SELECT ws.sender_id, s.client_id
      INTO v_sender_id, v_client_id
      FROM public.webhook_sources ws
      LEFT JOIN public.senders s ON s.id = ws.sender_id
     WHERE ws.id = p_webhook_source_id;

    -- Resolve comms_reply_policy via full ladder starting at source scope.
    SELECT *
      INTO v_policy_row
      FROM public.resolve_settings_row('comms_reply_policy', 'source', p_webhook_source_id)
      LIMIT 1;

    IF NOT FOUND OR v_policy_row.value IS NULL THEN
        RETURN jsonb_build_object('status', 'skipped', 'reason', 'policy_missing');
    END IF;

    v_policy := v_policy_row.value;
    v_policy_scope_type := v_policy_row.scope_type;
    v_policy_scope_id := v_policy_row.scope_id;
    v_policy_settings_id := v_policy_row.settings_id;
    v_policy_settings_version_id := v_policy_row.settings_version_id;
    v_policy_version := v_policy_row.version;
    v_scope_path := COALESCE(v_policy_row.scope_path, '[]'::jsonb);

    v_auth_config_id := NULLIF(v_policy->>'auth_config_id', '')::UUID;
    v_intents := COALESCE(v_policy->'intents', '{}'::jsonb);
    v_dry_run := COALESCE((v_policy->>'dry_run')::BOOLEAN, FALSE);

    v_settings_resolution_id := public.log_settings_resolution(
        p_organization_id := p_organization_id,
        p_category := 'comms_reply_policy',
        p_winning_scope_type := v_policy_scope_type,
        p_winning_scope_id := v_policy_scope_id,
        p_winning_settings_id := v_policy_settings_id,
        p_winning_settings_version_id := v_policy_settings_version_id,
        p_winning_version := v_policy_version,
        p_scope_path := v_scope_path,
        p_inputs := jsonb_strip_nulls(jsonb_build_object(
            'webhook_id', p_webhook_id,
            'webhook_source_id', p_webhook_source_id,
            'sender_id', v_sender_id,
            'client_id', v_client_id,
            'recipient', v_recipient,
            'message_id', v_message_id
        )),
        p_merge_notes := NULL
    );

    -- Parse inbound timestamp (epoch seconds) when provided.
    BEGIN
      IF NULLIF(p_comm->>'timestamp', '') IS NOT NULL THEN
        v_inbound_at := to_timestamp((p_comm->>'timestamp')::DOUBLE PRECISION);
      END IF;
    EXCEPTION
      WHEN others THEN
        v_inbound_at := NULL;
    END;

    -- Resolve recipient_id for consent + disambiguation (client-scoped).
    IF v_client_id IS NOT NULL AND v_recipient IS NOT NULL THEN
        SELECT id
          INTO v_recipient_id
          FROM public.recipients
         WHERE client_id = v_client_id
           AND public.normalize_phone_number(phone_number) = v_recipient
         ORDER BY created_at, id
         LIMIT 1;
        v_recipient_ids := ARRAY(SELECT public.recipient_same_number_ids_v1(v_recipient_id) WHERE v_recipient_id IS NOT NULL);
    ELSIF v_recipient IS NOT NULL THEN
        -- A source without a sender serves every client of its organization, so the wish holds for the number there.
        v_recipient_ids := ARRAY(
          SELECT r.id
            FROM public.webhook_sources ws
            JOIN public.recipients r
              ON r.organization_id = COALESCE(NULLIF(ws.organization_id, '00000000-0000-0000-0000-000000000000'), p_organization_id)
           WHERE ws.id = p_webhook_source_id
             AND public.normalize_phone_number(r.phone_number) = v_recipient
           ORDER BY r.id);
    END IF;

    -- Record WhatsApp session start/refresh for compliance (inbound message opens a window).
    IF v_recipient_id IS NOT NULL THEN
      PERFORM public.touch_recipient_channel_session(v_recipient_id, 'whatsapp', v_inbound_at);
    END IF;

    v_is_opted_out := EXISTS (
        SELECT 1
          FROM public.recipient_preferences
         WHERE recipient_id = ANY (v_recipient_ids)
           AND channel = 'whatsapp'
           AND opted_out);

    v_match_text := trim(both ' ' FROM (v_reply_text || ' ' || v_reply_payload));
    v_wants_stop := EXISTS (
        SELECT 1
          FROM jsonb_each(v_intents) i
          CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(i.value->'keywords', '[]'::jsonb)) kw
         WHERE i.key <> 'fallback'
           AND i.value->>'opt_out' = 'true'
           AND v_match_text LIKE '%' || lower(kw) || '%');

    -- Check for an active disambiguation session first (two-way). A wish to stop is not a choice from its list.
    IF v_client_id IS NOT NULL AND v_recipient_id IS NOT NULL AND NOT v_wants_stop THEN
      SELECT id, requested_intent, state
        INTO v_session
        FROM public.comms_reply_sessions
       WHERE client_id = v_client_id
         AND recipient_id = v_recipient_id
         AND (webhook_source_id IS NULL OR webhook_source_id = p_webhook_source_id)
         AND session_type = 'shipment_disambiguation'
         AND resolved_at IS NULL
         AND expires_at > now()
       ORDER BY created_at DESC
       LIMIT 1;

      IF FOUND THEN
        v_session_id := v_session.id;
        v_session_shipments := COALESCE(v_session.state->'shipments', '[]'::jsonb);
        v_intent := COALESCE(NULLIF(v_session.requested_intent, ''), 'fallback');

        v_selection_raw := NULLIF(p_comm->>'reply_payload', '');
        IF v_selection_raw IS NULL THEN
          v_selection_raw := NULLIF(p_comm->>'reply_text', '');
        END IF;

        v_selection_norm := NULL;
        IF v_selection_raw IS NOT NULL THEN
          v_selection_norm := regexp_replace(upper(btrim(v_selection_raw)), '[^A-Z0-9]', '', 'g');
        END IF;

        -- Numeric selection (1..N) or tracking number match.
        IF v_selection_norm IS NOT NULL AND v_selection_norm ~ '^[0-9]+$' THEN
          v_selected := (
            SELECT elem
            FROM jsonb_array_elements(v_session_shipments) WITH ORDINALITY AS t(elem, idx)
            WHERE t.idx = v_selection_norm::INT
            LIMIT 1
          );
        END IF;

        IF v_selected IS NULL AND v_selection_norm IS NOT NULL THEN
          v_selected := (
            SELECT elem
            FROM jsonb_array_elements(v_session_shipments) AS elem
            WHERE regexp_replace(upper(COALESCE(elem->>'tracking_number', '')), '[^A-Z0-9]', '', 'g') = v_selection_norm
            LIMIT 1
          );
        END IF;

        IF v_selected IS NOT NULL THEN
          BEGIN
            v_selected_shipment_id := NULLIF(v_selected->>'shipment_id', '')::UUID;
          EXCEPTION
            WHEN others THEN
              v_selected_shipment_id := NULL;
          END;

          IF v_selected_shipment_id IS NOT NULL THEN
            v_lookup_reason := 'disambiguation_session';
            v_shipment_id := v_selected_shipment_id;

            SELECT s.tracking_number,
                   s.status,
                   s.promised_delivery_date
              INTO v_shipment
              FROM public.shipments s
             WHERE s.id = v_selected_shipment_id
               AND s.organization_id = p_organization_id
               AND s.client_id = v_client_id
               AND (v_sender_id IS NULL OR s.sender_id = v_sender_id);

            IF FOUND THEN
              v_tracking := v_shipment.tracking_number;
              v_status := v_shipment.status;
              v_eta := CASE
                WHEN v_shipment.promised_delivery_date IS NOT NULL
                  THEN to_char(v_shipment.promised_delivery_date, 'YYYY-MM-DD')
                ELSE NULL
              END;

              UPDATE public.comms_reply_sessions
                 SET resolved_at = now(),
                     updated_at = now(),
                     state = jsonb_set(
                       COALESCE(state, '{}'::jsonb),
                       '{selection}',
                       jsonb_build_object(
                         'shipment_id', v_selected_shipment_id,
                         'tracking_number', v_tracking,
                         'raw', v_selection_raw
                       ),
                       TRUE
                     )
               WHERE id = v_session_id;
            ELSE
              v_error := 'disambiguation_shipment_not_found';
              v_shipment_id := NULL;
            END IF;
          END IF;
        END IF;

        IF v_selected IS NULL THEN
          v_lookup_reason := 'disambiguation_selection_invalid';
        END IF;
      END IF;
    END IF;

    -- Determine intent via keyword match (policy-driven), checking both text and payload,
    -- unless a disambiguation session already picked the intent.
    IF v_session_id IS NULL THEN
      FOR v_intent IN
          SELECT key
          FROM jsonb_object_keys(v_intents) AS key
          WHERE key <> 'fallback'
      LOOP
          IF EXISTS (
              SELECT 1
              FROM jsonb_array_elements_text(COALESCE(v_intents->v_intent->'keywords', '[]'::jsonb)) AS kw
              WHERE v_match_text LIKE '%' || lower(kw) || '%'
          ) THEN
              EXIT;
          END IF;
          v_intent := 'fallback';
      END LOOP;
    END IF;

    v_intent_cfg := COALESCE(v_intents->v_intent, '{}'::jsonb);
    v_template := NULLIF(v_intent_cfg->>'template', '');
    v_not_found_template := NULLIF(v_intent_cfg->>'not_found_template', '');
    v_requires_shipment := COALESCE(
        NULLIF(v_intent_cfg->>'requires_shipment', '')::BOOLEAN,
        (v_intent_cfg ? 'not_found_template')
    );
    v_stop_workflow := COALESCE(NULLIF(v_intent_cfg->>'stop_workflow', '')::BOOLEAN, FALSE);
    v_opt_out := COALESCE(NULLIF(v_intent_cfg->>'opt_out', '')::BOOLEAN, FALSE);
    v_allow_opted_out_send := COALESCE(NULLIF(v_intent_cfg->>'allow_opted_out_send', '')::BOOLEAN, v_opt_out);

    -- Apply opt-out action if policy intent requires it.
    IF v_opt_out AND cardinality(v_recipient_ids) > 0 THEN
        PERFORM public.set_recipient_opt_out(r.id, 'whatsapp', TRUE)
           FROM unnest(CASE WHEN v_recipient_id IS NULL THEN v_recipient_ids ELSE ARRAY[v_recipient_id] END) r(id);
        v_is_opted_out := TRUE;
    END IF;

    IF v_template IS NULL THEN
        RETURN jsonb_strip_nulls(jsonb_build_object(
            'status', 'skipped',
            'reason', 'template_missing',
            'intent', v_intent,
            'policy_scope', v_policy_scope_type
        ));
    END IF;

    -- Enforce opt-out (unless this intent explicitly allows sending while opted out).
    IF v_is_opted_out AND NOT v_allow_opted_out_send THEN
        v_error := 'recipient_opted_out';
    END IF;

    -- Shipment lookup when required (org + client + sender + normalized phone scoped), unless session picked a shipment.
    IF v_requires_shipment AND v_error IS NULL AND v_shipment_id IS NULL AND v_session_id IS NULL THEN
        IF p_organization_id IS NULL THEN
            v_lookup_reason := 'organization_missing_for_lookup';
        ELSIF v_client_id IS NULL THEN
            v_lookup_reason := 'client_missing_for_lookup';
        ELSIF v_recipient IS NOT NULL THEN
            -- Probe (limit 2) to detect ambiguity without requiring disambiguation config.
            WITH probe AS (
              SELECT s.id,
                     s.tracking_number,
                     s.status,
                     s.created_at
                FROM public.shipments s
                JOIN public.recipients r ON r.id = s.recipient_id
                   WHERE s.organization_id = p_organization_id
                     AND s.client_id = v_client_id
                     AND (v_sender_id IS NULL OR s.sender_id = v_sender_id)
                     AND r.client_id = v_client_id
                     AND r.organization_id = p_organization_id
                     AND public.normalize_phone_number(r.phone_number) = v_recipient
               ORDER BY s.created_at DESC
               LIMIT 2
            )
            SELECT
              COALESCE(
                jsonb_agg(
                  jsonb_build_object(
                    'shipment_id', id,
                    'tracking_number', tracking_number,
                    'status', status
                  )
                  ORDER BY created_at DESC
                ),
                '[]'::jsonb
              ) AS shipments,
              count(*) AS n
              INTO v_session_shipments, v_match_n
            FROM probe;

            IF v_match_n = 0 THEN
              v_lookup_reason := 'shipment_not_found';
            ELSIF v_match_n = 1 THEN
              v_selected := v_session_shipments->0;
              BEGIN
                v_shipment_id := NULLIF(v_selected->>'shipment_id', '')::UUID;
              EXCEPTION
                WHEN others THEN
                  v_shipment_id := NULL;
              END;

              IF v_shipment_id IS NOT NULL THEN
                v_lookup_reason := 'shipment_single_match';
                SELECT s.tracking_number,
                       s.status,
                       s.promised_delivery_date
                  INTO v_shipment
                  FROM public.shipments s
                 WHERE s.id = v_shipment_id
                   AND s.organization_id = p_organization_id
                   AND s.client_id = v_client_id
                   AND (v_sender_id IS NULL OR s.sender_id = v_sender_id);

                IF FOUND THEN
                  v_tracking := v_shipment.tracking_number;
                  v_status := v_shipment.status;
                  v_eta := CASE
                    WHEN v_shipment.promised_delivery_date IS NOT NULL
                      THEN to_char(v_shipment.promised_delivery_date, 'YYYY-MM-DD')
                    ELSE NULL
                  END;
                END IF;
              END IF;
            ELSE
              v_multi_cfg := COALESCE(v_intent_cfg->'multiple_shipments', '{}'::jsonb);
              v_multi_template := NULLIF(v_multi_cfg->>'template', '');
              v_multi_invalid_template := NULLIF(v_multi_cfg->>'invalid_selection_template', '');
              v_multi_ttl_seconds := NULLIF(v_multi_cfg->>'ttl_seconds', '')::INT;
              v_multi_max_options := NULLIF(v_multi_cfg->>'max_options', '')::INT;

              IF v_multi_template IS NULL THEN
                v_error := 'multiple_shipments_template_missing';
              ELSIF v_multi_ttl_seconds IS NULL OR v_multi_ttl_seconds <= 0 THEN
                v_error := 'multiple_shipments_ttl_invalid';
              ELSIF v_multi_max_options IS NULL OR v_multi_max_options <= 0 THEN
                v_error := 'multiple_shipments_max_options_invalid';
              ELSIF v_recipient_id IS NULL THEN
                v_error := 'recipient_unresolved_for_disambiguation';
              ELSE
                -- Fetch up to max_options+1 for options rendering; keep the list bounded.
                WITH matches AS (
                  SELECT s.id,
                         s.tracking_number,
                         s.status,
                         s.created_at
                    FROM public.shipments s
                    JOIN public.recipients r ON r.id = s.recipient_id
                   WHERE s.organization_id = p_organization_id
                     AND s.client_id = v_client_id
                     AND (v_sender_id IS NULL OR s.sender_id = v_sender_id)
                     AND r.client_id = v_client_id
                     AND r.organization_id = p_organization_id
                     AND public.normalize_phone_number(r.phone_number) = v_recipient
                   ORDER BY s.created_at DESC
                   LIMIT (v_multi_max_options + 1)
                )
                SELECT
                  COALESCE(
                    jsonb_agg(
                      jsonb_build_object(
                        'shipment_id', id,
                        'tracking_number', tracking_number,
                        'status', status
                      )
                      ORDER BY created_at DESC
                    ),
                    '[]'::jsonb
                  ) AS shipments,
                  count(*) AS n
                  INTO v_session_shipments, v_match_n
                FROM matches;

                IF jsonb_array_length(v_session_shipments) > v_multi_max_options THEN
                  v_has_more := TRUE;
                  SELECT COALESCE(jsonb_agg(elem ORDER BY idx), '[]'::jsonb)
                    INTO v_session_shipments
                    FROM jsonb_array_elements(v_session_shipments) WITH ORDINALITY AS t(elem, idx)
                    WHERE idx <= v_multi_max_options;
                END IF;

                v_session_id := public.create_comms_reply_shipment_disambiguation_session(
                  p_organization_id,
                  v_client_id,
                  p_webhook_source_id,
                  v_recipient_id,
                  v_recipient,
                  v_intent,
                  v_session_shipments,
                  v_multi_ttl_seconds
                );

                -- Render numbered options for the template context.
                SELECT string_agg(line, E'\n' ORDER BY idx)
                  INTO v_options_text
                  FROM (
                    SELECT
                      idx,
                      format('%s) %s', idx, COALESCE(elem->>'tracking_number', '')) AS line
                    FROM jsonb_array_elements(v_session_shipments) WITH ORDINALITY AS t(elem, idx)
                  ) AS x;

                v_message := v_multi_template;
                v_lookup_reason := 'multiple_shipments_disambiguation';
              END IF;
            END IF;
        END IF;
    END IF;

    IF v_requires_shipment AND v_error IS NULL AND v_shipment_id IS NULL AND v_message IS NULL AND v_session_id IS NULL THEN
        IF v_not_found_template IS NULL THEN
            v_error := 'not_found_template_missing';
        ELSE
            v_message := v_not_found_template;
        END IF;
    ELSIF v_message IS NULL THEN
        v_message := v_template;
    END IF;

    -- If we are in an active disambiguation session but selection was invalid, use policy templates.
    IF v_session_id IS NOT NULL AND v_shipment_id IS NULL AND v_lookup_reason = 'disambiguation_selection_invalid' THEN
      v_multi_cfg := COALESCE(v_intent_cfg->'multiple_shipments', '{}'::jsonb);
      v_multi_template := NULLIF(v_multi_cfg->>'template', '');
      v_multi_invalid_template := NULLIF(v_multi_cfg->>'invalid_selection_template', '');

      SELECT string_agg(line, E'\n' ORDER BY idx)
        INTO v_options_text
        FROM (
          SELECT
            idx,
            format('%s) %s', idx, COALESCE(elem->>'tracking_number', '')) AS line
          FROM jsonb_array_elements(v_session_shipments) WITH ORDINALITY AS t(elem, idx)
        ) AS x;

      IF v_multi_invalid_template IS NOT NULL THEN
        v_message := v_multi_invalid_template;
      ELSIF v_multi_template IS NOT NULL THEN
        v_message := v_multi_template;
      ELSE
        v_error := 'multiple_shipments_template_missing';
      END IF;
    END IF;

    -- Token rendering: support legacy {token} placeholders via {{token}} + render_template().
    v_render_context := jsonb_strip_nulls(jsonb_build_object(
        'tracking_number', v_tracking,
        'status', v_status,
        'eta', v_eta,
        'recipient', v_recipient,
        'message_id', v_message_id,
        'lookup_reason', v_lookup_reason,
        'shipment_options', v_options_text,
        'session_id', v_session_id,
        'has_more', v_has_more
    ));
    IF v_message IS NOT NULL THEN
        v_message := regexp_replace(v_message, '\{([A-Za-z0-9_]+)\}', '{{\1}}', 'g');
        v_message := trim(both '"' FROM public.render_template(to_jsonb(v_message), v_render_context)::TEXT);
    END IF;

    BEGIN
        v_corr := (p_comm->>'correlation_id')::UUID;
    EXCEPTION
        WHEN others THEN
            v_corr := NULL;
    END;

    -- Policy-driven rate limiting (only for actual sends).
    v_rate_cfg := COALESCE(v_policy->'reply_rate_limit', '{}'::jsonb);
    v_rate_enabled := COALESCE(NULLIF(v_rate_cfg->>'enabled', '')::BOOLEAN, FALSE);
    v_rate_window_seconds := NULLIF(v_rate_cfg->>'window_seconds', '')::INT;
    v_rate_max_replies := NULLIF(v_rate_cfg->>'max_replies', '')::INT;

    IF NOT v_dry_run AND v_error IS NULL THEN
        IF v_recipient IS NULL THEN
            v_error := 'recipient_missing';
        ELSIF v_auth_config_id IS NULL THEN
            v_error := 'auth_config_missing';
        ELSIF v_message IS NULL OR btrim(v_message) = '' THEN
            v_error := 'message_empty';
        ELSE
            IF v_rate_enabled THEN
              IF v_rate_window_seconds IS NULL OR v_rate_window_seconds <= 0 THEN
                v_error := 'reply_rate_limit_window_invalid';
              ELSIF v_rate_max_replies IS NULL OR v_rate_max_replies < 0 THEN
                v_error := 'reply_rate_limit_max_invalid';
              ELSE
                v_rate_result := public.check_and_increment_comms_reply_rate_limit(
                  p_organization_id,
                  p_webhook_source_id,
                  v_recipient,
                  v_rate_window_seconds,
                  v_rate_max_replies
                );
                IF NOT COALESCE((v_rate_result->>'allowed')::BOOLEAN, FALSE) THEN
                  v_error := COALESCE(v_rate_result->>'reason', 'rate_limited');
                END IF;
              END IF;
            END IF;

            IF v_error IS NULL THEN
              BEGIN
                  v_outbound_call_id := public.enqueue_comms_whatsapp(
                      v_auth_config_id,
                      v_recipient,
                      v_message,
                      v_corr,
                      v_shipment_id,
                      jsonb_strip_nulls(jsonb_build_object(
                          'source', 'send_comms_reply',
                          'webhook_id', p_webhook_id,
                          'webhook_source_id', p_webhook_source_id,
                          'organization_id', p_organization_id,
                          'sender_id', v_sender_id,
                          'client_id', v_client_id,
                          'recipient_id', v_recipient_id,
                          'intent', v_intent,
                          'opt_out', v_opt_out,
                          'allow_opted_out_send', v_allow_opted_out_send,
                          'policy_scope', v_policy_scope_type,
                          'message_id', v_message_id,
                          'session_id', v_session_id
                      ))
                  );
                  v_queued := v_outbound_call_id IS NOT NULL;
              EXCEPTION
                  WHEN others THEN
                      v_error := SQLERRM;
                      v_queued := FALSE;
              END;
            END IF;
        END IF;
    END IF;

    v_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'intent', v_intent,
        'message', v_message,
        'recipient', v_recipient,
        'recipient_id', v_recipient_id,
        'message_id', v_message_id,
        'shipment_id', v_shipment_id,
        'dry_run', v_dry_run,
        'queued', v_queued,
        'outbound_call_id', v_outbound_call_id,
        'requires_shipment', v_requires_shipment,
        'lookup_reason', v_lookup_reason,
        'stop_workflow', v_stop_workflow,
        'opt_out', v_opt_out,
        'error', v_error,
        'policy_scope', v_policy_scope_type,
        'settings_resolution_id', v_settings_resolution_id,
        'session_id', v_session_id,
        'rate_limit', v_rate_result
    ));

    PERFORM public.log_decision(
        p_organization_id := p_organization_id,
        p_decision_category := 'communication_reply',
        p_resource_type := 'webhook_inbox',
        p_resource_id := p_webhook_id,
        p_decision_point := 'auto_reply',
        p_decision_outcome := CASE
            WHEN v_error IS NOT NULL THEN 'reply_skipped'
            WHEN v_dry_run THEN 'reply_dry_run'
            WHEN v_queued THEN 'reply_queued'
            ELSE 'reply_pending'
        END,
        p_performed_by_system := 'comms_reply_workflow',
        p_correlation_id := v_corr,
        p_decision_inputs := v_decision_inputs,
        p_decision_reason := v_error,
        p_settings_resolution_id := v_settings_resolution_id
    );

    RETURN jsonb_strip_nulls(jsonb_build_object(
        'intent', v_intent,
        'message', v_message,
        'queued', v_queued,
        'outbound_call_id', v_outbound_call_id,
        'error', v_error,
        'shipment_id', v_shipment_id,
        'policy_scope', v_policy_scope_type,
        'settings_resolution_id', v_settings_resolution_id,
        'stop_workflow', v_stop_workflow,
        'opt_out', v_opt_out,
        'session_id', v_session_id,
        'rate_limit', v_rate_result
    ));
END;
$function$;

CREATE OR REPLACE FUNCTION public.webhook_inbox_is_terminal_shipment_create_failure_v1(p_webhook_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public.webhook_inbox wi
      JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id
      LEFT JOIN public.v_webhook_inbox_directory wid ON wid.id = wi.id
     WHERE wi.id = p_webhook_id
       AND wi.processing_status IN ('failed', 'dead_letter')
       AND wid.shipment_id IS NULL
       AND NOT EXISTS (
         SELECT 1
           FROM public.shipments s
          WHERE ws.organization_id IN (s.organization_id, '00000000-0000-0000-0000-000000000000')
            AND (s.metadata->>'source_webhook_id' = wi.id::TEXT
             OR s.metadata#>>'{webhook,id}' = wi.id::TEXT
             OR s.metadata#>>'{source,webhook_id}' = wi.id::TEXT)
       )
       AND lower(btrim(COALESCE(
             NULLIF(wid.mapping_target, ''),
             NULLIF(wid.canonical_intent, ''),
             NULLIF(wi.event_type, ''),
             NULLIF(wi.raw_payload->>'event_type', ''),
             NULLIF(wi.transformed_payload->>'event_type', ''),
             ''
           ))) IN ('shipment.create', 'shipments.create', 'shipment.created')
       AND (
         wi.error_message ILIKE '%missing required webhook shipment recipient/address%'
         OR wi.error_message ILIKE '%missing required context%'
         OR wi.error_message ILIKE '%did not enqueue shipment materialization workflow%'
         OR EXISTS (
           SELECT 1
             FROM public.workflow_run_steps wrs
             JOIN public.workflow_runs wr ON wr.id = wrs.workflow_run_id
            WHERE wrs.handler_key = 'shipment_create'
              AND wrs.step_status = 'failed'
              AND wrs.operation_result->>'webhook_id' = wi.id::TEXT
              -- A source and a run of the platform may serve any organization.
              AND (ws.organization_id = '00000000-0000-0000-0000-000000000000'
                   OR public.resolve_workflow_context_org_id(wr.context, wr.workflow_template_id) IN (ws.organization_id, '00000000-0000-0000-0000-000000000000'))
         )
       )
  );
$function$;

CREATE OR REPLACE FUNCTION public.resolve_outbound_failover_candidate_v1(p_job_id uuid, p_trigger text DEFAULT 'http_failure'::text, p_status_code integer DEFAULT NULL::integer, p_error text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_job public.outbound_calls%ROWTYPE;
  v_org UUID;
  v_owner_org UUID;
  v_request RECORD;
  v_current_provider public.providers%ROWTYPE;
  v_current_template public.operation_templates%ROWTYPE;
  v_current_circuit public.circuit_breaker_state%ROWTYPE;
  v_policy_row RECORD;
  v_policy JSONB := '{}'::jsonb;
  v_context JSONB := '{}'::jsonb;
  v_current_allowed JSONB := '["healthy"]'::jsonb;
  v_candidate_allowed JSONB := '["healthy","degraded"]'::jsonb;
  v_trigger_codes JSONB := '[0,408,409,425,429]'::jsonb;
  v_trigger_ranges JSONB := '[[500,599]]'::jsonb;
  v_enabled BOOLEAN := TRUE;
  v_same_provider_type_only BOOLEAN := TRUE;
  v_max_failover_hops INT := 2;
  v_failover_delay_seconds INT := 0;
  v_existing_hops INT := 0;
  v_current_healthy BOOLEAN := TRUE;
  v_failure_eligible BOOLEAN := FALSE;
  v_candidate RECORD;
BEGIN
  SELECT *
  INTO v_job
  FROM public.outbound_calls
  WHERE id = p_job_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('applied', FALSE, 'reason', 'job_not_found');
  END IF;

  IF v_job.call_type <> 'provider_api' OR v_job.target_type <> 'provider' THEN
    RETURN jsonb_build_object('applied', FALSE, 'reason', 'unsupported_call_type');
  END IF;

  SELECT *
  INTO v_current_provider
  FROM public.providers
  WHERE id = v_job.target_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('applied', FALSE, 'reason', 'provider_not_found');
  END IF;

  BEGIN
    SELECT *
    INTO v_current_template
    FROM public.operation_templates
    WHERE id = NULLIF(v_job.context->>'operation_template_id', '')::UUID;
  EXCEPTION
    WHEN others THEN
      v_current_template := NULL;
  END;

  IF v_current_template.id IS NULL THEN
    SELECT *
    INTO v_current_template
    FROM public.operation_templates
    WHERE provider_id = v_current_provider.id
      AND operation_name = COALESCE(NULLIF(v_job.context->>'operation_name', ''), v_job.call_type)
    ORDER BY updated_at DESC
    LIMIT 1;
  END IF;

  IF v_current_template.id IS NULL THEN
    RETURN jsonb_build_object('applied', FALSE, 'reason', 'operation_template_missing');
  END IF;

  v_org := public.resolve_organization_id_strict('provider', v_current_provider.id);
  -- The rules of the organization that makes the call decide. The provider can be a shared one of the platform.
  SELECT public.resolve_workflow_context_org_id(r.context, r.workflow_template_id)
  INTO v_owner_org
  FROM public.workflow_run_steps s
  JOIN public.workflow_runs r ON r.id = s.workflow_run_id
  WHERE s.id = v_job.workflow_run_step_id;
  v_owner_org := COALESCE(v_owner_org, public.resolve_workflow_context_org_id(v_job.context, NULL), v_org);
  v_context := jsonb_strip_nulls(COALESCE(v_job.context, '{}'::jsonb) || jsonb_build_object(
    'organization_id', v_owner_org,
    'provider_id', v_current_provider.id,
    'provider_type', v_current_provider.provider_type,
    'operation_name', v_current_template.operation_name,
    'status_code', p_status_code,
    'trigger', COALESCE(NULLIF(btrim(p_trigger), ''), 'http_failure')
  ));

  IF v_context ? 'api_gateway_request_id' THEN
    BEGIN
      SELECT agr.organization_id, agr.client_id, agr.sender_id, agr.source_id
      INTO v_request
      FROM public.api_gateway_requests agr
      WHERE agr.id = NULLIF(v_context->>'api_gateway_request_id', '')::UUID
        AND (agr.organization_id = v_owner_org OR v_owner_org = '00000000-0000-0000-0000-000000000000');

      IF FOUND THEN
        v_context := jsonb_strip_nulls(v_context || jsonb_build_object(
          'organization_id', COALESCE(v_request.organization_id, v_owner_org),
          'client_id', v_request.client_id,
          'sender_id', v_request.sender_id,
          'source_id', v_request.source_id
        ));
      END IF;
    EXCEPTION
      WHEN others THEN
        NULL;
    END;
  END IF;

  SELECT *
  INTO v_policy_row
  FROM public.resolve_settings_row_from_context('provider_failover_policy', v_context)
  LIMIT 1;

  IF FOUND AND v_policy_row.value IS NOT NULL THEN
    v_policy := v_policy_row.value;
  END IF;

  v_enabled := COALESCE((v_policy->>'enabled')::BOOLEAN, TRUE);
  v_same_provider_type_only := COALESCE((v_policy->>'same_provider_type_only')::BOOLEAN, TRUE);
  v_max_failover_hops := GREATEST(COALESCE((v_policy->>'max_failover_hops')::INT, 2), 0);
  v_failover_delay_seconds := GREATEST(COALESCE((v_policy->>'failover_delay_seconds')::INT, 0), 0);
  v_current_allowed := COALESCE(v_policy->'current_provider_allowed_health_statuses', v_current_allowed);
  v_candidate_allowed := COALESCE(v_policy->'candidate_allowed_health_statuses', v_candidate_allowed);
  v_trigger_codes := COALESCE(v_policy->'trigger_status_codes', v_trigger_codes);
  v_trigger_ranges := COALESCE(v_policy->'trigger_status_ranges', v_trigger_ranges);
  v_existing_hops := COALESCE(jsonb_array_length(COALESCE(v_job.context#>'{failover,history}', '[]'::jsonb)), 0);

  IF NOT v_enabled THEN
    RETURN jsonb_build_object('applied', FALSE, 'reason', 'policy_disabled');
  END IF;

  IF v_existing_hops >= v_max_failover_hops THEN
    RETURN jsonb_build_object('applied', FALSE, 'reason', 'max_failover_hops_exhausted');
  END IF;

  SELECT *
  INTO v_current_circuit
  FROM public.circuit_breaker_state
  WHERE provider_id = v_current_provider.id
    AND operation_name = v_current_template.operation_name;

  v_current_healthy := EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(v_current_allowed) AS allowed(status)
    WHERE allowed.status = COALESCE(v_current_provider.health_status, 'healthy')
  );

  IF FOUND AND (v_current_circuit.state = 'open' OR v_current_circuit.manual_intervention_required) THEN
    v_current_healthy := FALSE;
  END IF;

  IF p_status_code IS NOT NULL THEN
    v_failure_eligible := EXISTS (
      SELECT 1
      FROM jsonb_array_elements_text(v_trigger_codes) AS code(value)
      WHERE (code.value)::INT = p_status_code
    ) OR EXISTS (
      SELECT 1
      FROM jsonb_array_elements(v_trigger_ranges) AS range_row(bounds)
      WHERE jsonb_typeof(range_row.bounds) = 'array'
        AND jsonb_array_length(range_row.bounds) = 2
        AND p_status_code BETWEEN (range_row.bounds->>0)::INT AND (range_row.bounds->>1)::INT
    );
  END IF;

  IF COALESCE(NULLIF(btrim(p_trigger), ''), 'http_failure') = 'claim_pending_edge_jobs' AND v_current_healthy THEN
    RETURN jsonb_build_object('applied', FALSE, 'reason', 'current_provider_healthy');
  END IF;

  IF COALESCE(NULLIF(btrim(p_trigger), ''), 'http_failure') <> 'claim_pending_edge_jobs'
     AND NOT v_failure_eligible
     AND v_current_healthy THEN
    RETURN jsonb_build_object('applied', FALSE, 'reason', 'failure_not_eligible');
  END IF;

  SELECT
    p.id AS provider_id,
    p.name AS provider_name,
    p.health_status AS provider_health_status,
    p.priority_rank,
    ot.id AS operation_template_id,
    ot.operation_name
  INTO v_candidate
  FROM public.providers p
  JOIN public.operation_templates ot
    ON ot.provider_id = p.id
   AND ot.operation_name = v_current_template.operation_name
   AND COALESCE(ot.call_type, 'provider_api') = COALESCE(v_current_template.call_type, 'provider_api')
  LEFT JOIN public.circuit_breaker_state cbs
    ON cbs.provider_id = p.id
   AND cbs.operation_name = ot.operation_name
  WHERE p.organization_id = v_org
    AND p.enabled = TRUE
    AND p.id <> v_current_provider.id
    AND (
      NOT v_same_provider_type_only
      OR p.provider_type = v_current_provider.provider_type
    )
    AND EXISTS (
      SELECT 1
      FROM jsonb_array_elements_text(v_candidate_allowed) AS allowed(status)
      WHERE allowed.status = COALESCE(p.health_status, 'healthy')
    )
    AND COALESCE(cbs.state, 'closed') <> 'open'
    AND COALESCE(cbs.manual_intervention_required, FALSE) = FALSE
  ORDER BY p.priority_rank DESC, p.updated_at DESC, ot.updated_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('applied', FALSE, 'reason', 'no_candidate');
  END IF;

  RETURN jsonb_build_object(
    'applied', TRUE,
    'delay_seconds', v_failover_delay_seconds,
    'from_provider_id', v_current_provider.id,
    'from_provider_name', v_current_provider.name,
    'from_operation_template_id', v_current_template.id,
    'to_provider_id', v_candidate.provider_id,
    'to_provider_name', v_candidate.provider_name,
    'to_provider_health_status', v_candidate.provider_health_status,
    'to_operation_template_id', v_candidate.operation_template_id,
    'operation_name', v_candidate.operation_name,
    'trigger', COALESCE(NULLIF(btrim(p_trigger), ''), 'http_failure'),
    'status_code', p_status_code,
    'error', p_error
  );
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.process_comms_outbound_response_v1(p_job outbound_calls, p_template operation_templates, p_response jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_provider_id UUID := NULL;
  v_org_id UUID := NULL;
  v_client_id UUID := NULL;
  v_sender_id UUID := NULL;
  v_period_type TEXT := NULL;
  v_policy_row RECORD;
  v_policy JSONB := NULL;
  v_policy_ctx JSONB := '{}'::jsonb;

  v_parsed JSONB := '{}'::jsonb;
  v_provider_message_id TEXT := NULL;
  v_attempt_number INT := COALESCE(p_job.retry_count, 0) + 1;
BEGIN
  IF p_job.target_type = 'provider' THEN
    v_provider_id := p_job.target_id;
  END IF;

  IF v_provider_id IS NULL THEN
    RETURN jsonb_build_object('handled', FALSE, 'reason', 'missing_provider');
  END IF;

  BEGIN
    v_org_id := NULLIF(p_job.context->>'organization_id', '')::UUID;
  EXCEPTION
    WHEN others THEN v_org_id := NULL;
  END;
  IF v_org_id IS NULL THEN
    v_org_id := public.resolve_organization_id_strict('outbound_call', p_job.id);
  END IF;

  BEGIN
    v_client_id := NULLIF(p_job.context->>'client_id', '')::UUID;
  EXCEPTION
    WHEN others THEN v_client_id := NULL;
  END;

  BEGIN
    v_sender_id := NULLIF(p_job.context->>'sender_id', '')::UUID;
  EXCEPTION
    WHEN others THEN v_sender_id := NULL;
  END;

  IF v_sender_id IS NULL AND p_job.shipment_id IS NOT NULL THEN
    SELECT s.sender_id INTO v_sender_id
      FROM public.shipments s
     WHERE s.id = p_job.shipment_id
       AND s.organization_id = v_org_id
     LIMIT 1;
  END IF;

  IF v_client_id IS NULL AND p_job.shipment_id IS NOT NULL THEN
    SELECT s.client_id INTO v_client_id
      FROM public.shipments s
     WHERE s.id = p_job.shipment_id
       AND s.organization_id = v_org_id
     LIMIT 1;
  END IF;

  -- Usage is counted only for a client and a sender of the organization of the call.
  v_client_id := (SELECT c.id FROM public.clients c WHERE c.id = v_client_id AND c.organization_id = v_org_id);
  v_sender_id := (SELECT s.id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE s.id = v_sender_id AND c.organization_id = v_org_id);

  -- Parse provider response using the canonical mapping_config when present.
  IF p_template.mapping_config_id IS NOT NULL THEN
    v_parsed := public.apply_mapping_config(COALESCE(p_response, '{}'::jsonb), p_template.mapping_config_id);
  END IF;

  v_provider_message_id := NULLIF(COALESCE(v_parsed->>'message_id', v_parsed->>'id'), '');

  -- SSOT: Always write comms_attempts for comms_* calls (never blocked by usage policy).
  INSERT INTO public.comms_attempts (
    outbound_call_id,
    provider_id,
    attempt_number,
    status,
    provider_message_id,
    cost,
    timestamp
  )
  VALUES (
    p_job.id,
    v_provider_id,
    v_attempt_number,
    'sent',
    v_provider_message_id,
    p_job.cost,
    now()
  )
  ON CONFLICT (outbound_call_id, attempt_number) DO UPDATE
    SET status = EXCLUDED.status,
        provider_message_id = COALESCE(public.comms_attempts.provider_message_id, EXCLUDED.provider_message_id),
        cost = COALESCE(public.comms_attempts.cost, EXCLUDED.cost);

  v_policy_ctx := jsonb_strip_nulls(
    COALESCE(p_job.context, '{}'::jsonb)
    || jsonb_build_object(
      'organization_id', v_org_id,
      'client_id', v_client_id,
      'sender_id', v_sender_id
    )
  );

  SELECT *
    INTO v_policy_row
    FROM public.resolve_settings_row_from_context('provider_usage_policy', v_policy_ctx)
    LIMIT 1;

  IF NOT FOUND OR v_policy_row.value IS NULL THEN
    PERFORM public.log_decision(
      p_organization_id := v_org_id,
      p_decision_category := 'provider_usage_tracking',
      p_resource_type := 'outbound_call',
      p_resource_id := p_job.id,
      p_decision_point := 'usage_policy',
      p_decision_outcome := 'skipped_policy_missing',
      p_performed_by_system := 'process_comms_outbound_response_v1',
      p_correlation_id := p_job.correlation_id,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'provider_id', v_provider_id,
        'client_id', v_client_id,
        'sender_id', v_sender_id
      )),
      p_decision_reason := 'provider_usage_policy_missing'
    );

    RETURN jsonb_strip_nulls(jsonb_build_object(
      'handled', TRUE,
      'provider_message_id', v_provider_message_id,
      'attempt_number', v_attempt_number,
      'usage_tracking', 'skipped_policy_missing'
    ));
  END IF;

  v_policy := v_policy_row.value;
  v_period_type := lower(NULLIF(v_policy->>'period_type', ''));
  IF v_period_type IS NULL OR v_period_type NOT IN ('hour', 'day', 'month') THEN
    PERFORM public.log_decision(
      p_organization_id := v_org_id,
      p_decision_category := 'provider_usage_tracking',
      p_resource_type := 'outbound_call',
      p_resource_id := p_job.id,
      p_decision_point := 'usage_policy',
      p_decision_outcome := 'skipped_policy_invalid',
      p_performed_by_system := 'process_comms_outbound_response_v1',
      p_correlation_id := p_job.correlation_id,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'period_type', v_period_type,
        'provider_id', v_provider_id,
        'client_id', v_client_id,
        'sender_id', v_sender_id
      )),
      p_decision_reason := 'provider_usage_policy_invalid_period_type'
    );

    RETURN jsonb_strip_nulls(jsonb_build_object(
      'handled', TRUE,
      'provider_message_id', v_provider_message_id,
      'attempt_number', v_attempt_number,
      'usage_tracking', 'skipped_policy_invalid'
    ));
  END IF;

  PERFORM public.upsert_provider_usage_tracking(
    p_organization_id := v_org_id,
    p_client_id := v_client_id,
    p_sender_id := v_sender_id,
    p_provider_id := v_provider_id,
    p_period_type := v_period_type,
    p_event_time := now(),
    p_call_count_delta := 1,
    p_actual_cost_delta := COALESCE(p_job.cost, 0)
  );

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'handled', TRUE,
    'provider_message_id', v_provider_message_id,
    'attempt_number', v_attempt_number,
    'usage_tracking', 'ok'
  ));
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_warehouse_transfer_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SET search_path TO 'workflow_handlers', 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_meta JSONB := COALESCE(p_step.metadata, '{}'::jsonb);
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);

  v_action TEXT := lower(NULLIF(btrim(COALESCE(v_meta->>'action', '')), ''));
  v_context_key TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'context_key', '')), ''), 'warehouse_transfer');
  v_actor_system TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'actor_system', '')), ''), 'workflow_engine');
  v_default_idempotency TEXT := format('workflow_run:%s:step:%s', p_run.id, p_step.id);

  v_effective_at_context_key TEXT := NULLIF(btrim(COALESCE(v_meta->>'effective_at_context_key', '')), '');
  v_task_context_key TEXT := COALESCE(NULLIF(btrim(COALESCE(v_meta->>'task_context_key', '')), ''), v_effective_at_context_key);
  v_capture_phase TEXT := lower(NULLIF(btrim(COALESCE(v_meta->>'capture_phase', '')), ''));
  v_effective_at TIMESTAMPTZ := NULL;

  v_input JSONB := '{}'::jsonb;
  v_to_status TEXT := NULLIF(btrim(COALESCE(v_meta->>'to_status', '')), '');
  v_from_status TEXT := lower(NULLIF(btrim(COALESCE(v_meta->>'from_status', '')), ''));
  v_set_dispatched BOOLEAN := FALSE;
  v_set_received BOOLEAN := FALSE;
  v_set_reconciled BOOLEAN := FALSE;

  v_transfer_id UUID := NULL;
  v_org_id UUID := NULL;
  v_expected_manifest_count INTEGER := 0;
  v_received_count INTEGER := NULL;
  v_damaged_count INTEGER := NULL;
  v_missing_count INTEGER := NULL;
  v_unmanifested_count INTEGER := NULL;
  v_abs_variance_count INTEGER := 0;
  v_allowed_variance_count INTEGER := 0;
  v_has_discrepancy BOOLEAN := FALSE;
  v_has_unmanifested_hold BOOLEAN := FALSE;
  v_requires_supervisor_approval BOOLEAN := FALSE;
  v_notes TEXT := NULL;

  v_transfer public.warehouse_transfers%ROWTYPE;
  v_policy_ctx JSONB := '{}'::jsonb;
  v_policy_row RECORD;
  v_policy_value JSONB := '{}'::jsonb;
  v_policy_settings_resolution_id UUID := NULL;
  v_task_id UUID := NULL;
  v_task_event public.task_events%ROWTYPE;
  v_task_payload JSONB := '{}'::jsonb;
  v_phase_summary JSONB := '{}'::jsonb;
  v_existing_context_value JSONB := '{}'::jsonb;
  v_context_value JSONB := '{}'::jsonb;

  v_out RECORD;
  v_resp public.workflow_handler_response;
BEGIN
  IF v_action IS NULL THEN
    RAISE EXCEPTION 'warehouse_transfer: missing metadata.action (expected transition) (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
  END IF;
  IF v_action IS DISTINCT FROM 'transition' THEN
    RAISE EXCEPTION 'warehouse_transfer: unsupported action % (expected transition)', v_action
      USING ERRCODE = '23514';
  END IF;

  IF jsonb_typeof(v_ctx) IS DISTINCT FROM 'object' THEN
    v_ctx := '{}'::jsonb;
  END IF;

  BEGIN v_transfer_id := NULLIF(btrim(COALESCE(v_ctx->>'warehouse_transfer_id', '')), '')::uuid; EXCEPTION WHEN others THEN v_transfer_id := NULL; END;
  BEGIN v_org_id := NULLIF(btrim(COALESCE(v_ctx->>'organization_id', '')), '')::uuid; EXCEPTION WHEN others THEN v_org_id := NULL; END;

  IF v_transfer_id IS NULL THEN
    RAISE EXCEPTION 'warehouse_transfer: warehouse_transfer_id missing from workflow context (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
  END IF;
  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'warehouse_transfer: organization_id missing from workflow context (workflow_run_id=% step_id=%)', p_run.id, p_step.id;
  END IF;

  SELECT *
    INTO v_transfer
    FROM public.warehouse_transfers wt
   WHERE wt.id = public.workflow_run_record_id_v1(p_run, 'public.warehouse_transfers', v_transfer_id::text)
   LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'warehouse_transfer: warehouse_transfer_id % not found', v_transfer_id USING ERRCODE = '23503';
  END IF;

  BEGIN v_set_dispatched := COALESCE((v_meta->>'set_dispatched_at')::boolean, FALSE); EXCEPTION WHEN others THEN v_set_dispatched := FALSE; END;
  BEGIN v_set_received := COALESCE((v_meta->>'set_received_at')::boolean, FALSE); EXCEPTION WHEN others THEN v_set_received := FALSE; END;
  BEGIN v_set_reconciled := COALESCE((v_meta->>'set_reconciled_at')::boolean, FALSE); EXCEPTION WHEN others THEN v_set_reconciled := FALSE; END;

  IF v_effective_at_context_key IS NOT NULL AND jsonb_typeof(v_ctx->v_effective_at_context_key) = 'object' THEN
    BEGIN v_effective_at := NULLIF(btrim(COALESCE((v_ctx->v_effective_at_context_key)#>>'{last_event,created_at}', '')), '')::timestamptz; EXCEPTION WHEN others THEN v_effective_at := NULL; END;
    IF v_effective_at IS NULL THEN
      BEGIN v_effective_at := NULLIF(btrim(COALESCE((v_ctx->v_effective_at_context_key)#>>'{completed_at}', '')), '')::timestamptz; EXCEPTION WHEN others THEN v_effective_at := NULL; END;
    END IF;
  END IF;
  v_effective_at := COALESCE(v_effective_at, now());

  IF v_capture_phase IN ('receive', 'reconcile') THEN
    SELECT COUNT(*)::integer
      INTO v_expected_manifest_count
      FROM public.warehouse_transfer_items wti
     WHERE wti.transfer_id = v_transfer_id;

    v_policy_ctx := jsonb_strip_nulls(jsonb_build_object(
      'organization_id', v_org_id,
      'resource_id', v_transfer.to_branch_id
    ));

    SELECT *
      INTO v_policy_row
      FROM public.resolve_warehouse_transfer_policy(v_policy_ctx)
      LIMIT 1;

    IF FOUND AND v_policy_row.value IS NOT NULL THEN
      v_policy_value := v_policy_row.value;
      v_policy_settings_resolution_id := public.log_settings_resolution(
        p_organization_id := v_org_id,
        p_category := 'warehouse_transfer_policy',
        p_winning_scope_type := v_policy_row.scope_type,
        p_winning_scope_id := v_policy_row.scope_id,
        p_winning_settings_id := v_policy_row.settings_id,
        p_winning_settings_version_id := v_policy_row.settings_version_id,
        p_winning_version := v_policy_row.version,
        p_scope_path := v_policy_row.scope_path,
        p_inputs := jsonb_strip_nulls(jsonb_build_object(
          'warehouse_transfer_id', v_transfer_id,
          'capture_phase', v_capture_phase,
          'expected_manifest_count', v_expected_manifest_count
        )),
        p_merge_notes := NULL
      );
    END IF;

    IF v_task_context_key IS NULL THEN
      RAISE EXCEPTION 'warehouse_transfer: task_context_key/effective_at_context_key required for capture_phase=%', v_capture_phase
        USING ERRCODE = '23514';
    END IF;

    BEGIN
      v_task_id := NULLIF(btrim(COALESCE((v_ctx->v_task_context_key)->>'task_id', '')), '')::uuid;
    EXCEPTION
      WHEN others THEN
        v_task_id := NULL;
    END;
    IF v_task_id IS NULL THEN
      RAISE EXCEPTION 'warehouse_transfer: task_id missing from context key % for capture_phase=%', v_task_context_key, v_capture_phase
        USING ERRCODE = '23514';
    END IF;

    SELECT *
      INTO v_task_event
      FROM public.task_events te
     WHERE te.task_id = public.workflow_run_record_id_v1(p_run, 'public.tasks', v_task_id::text)
     ORDER BY te.task_version DESC
     LIMIT 1;

    v_task_payload := COALESCE(v_task_event.payload, '{}'::jsonb);

    BEGIN v_received_count := NULLIF(btrim(COALESCE(v_task_payload->>'received_shipment_count', v_task_payload#>>'{counts,received_shipment_count}', v_task_payload->>'actual_received_count', v_task_payload#>>'{counts,actual_received_count}', v_task_payload->>'actual_count', v_task_payload#>>'{counts,actual_count}', '')), '')::integer; EXCEPTION WHEN others THEN v_received_count := NULL; END;
    BEGIN v_damaged_count := NULLIF(btrim(COALESCE(v_task_payload->>'damaged_shipment_count', v_task_payload#>>'{counts,damaged_shipment_count}', '')), '')::integer; EXCEPTION WHEN others THEN v_damaged_count := NULL; END;
    BEGIN v_missing_count := NULLIF(btrim(COALESCE(v_task_payload->>'missing_shipment_count', v_task_payload#>>'{counts,missing_shipment_count}', '')), '')::integer; EXCEPTION WHEN others THEN v_missing_count := NULL; END;
    BEGIN v_unmanifested_count := NULLIF(btrim(COALESCE(v_task_payload->>'unmanifested_shipment_count', v_task_payload#>>'{counts,unmanifested_shipment_count}', '')), '')::integer; EXCEPTION WHEN others THEN v_unmanifested_count := NULL; END;

    IF v_received_count IS NULL THEN
      IF v_missing_count IS NOT NULL OR v_unmanifested_count IS NOT NULL THEN
        v_received_count := GREATEST(v_expected_manifest_count - COALESCE(v_missing_count, 0), 0) + COALESCE(v_unmanifested_count, 0);
      ELSIF v_capture_phase = 'reconcile' THEN
        v_received_count := NULLIF(v_transfer.received_shipment_count, 0);
      END IF;
    END IF;
    IF v_received_count IS NULL THEN
      v_received_count := v_expected_manifest_count;
    END IF;

    v_damaged_count := COALESCE(v_damaged_count, CASE WHEN v_capture_phase = 'reconcile' THEN v_transfer.damaged_shipment_count ELSE 0 END, 0);
    v_missing_count := COALESCE(v_missing_count, GREATEST(v_expected_manifest_count - v_received_count, 0), 0);
    v_unmanifested_count := COALESCE(v_unmanifested_count, GREATEST(v_received_count - v_expected_manifest_count, 0), 0);

    IF v_received_count < 0 OR v_damaged_count < 0 OR v_missing_count < 0 OR v_unmanifested_count < 0 THEN
      RAISE EXCEPTION 'warehouse_transfer: capture counts must be >= 0 for phase %', v_capture_phase USING ERRCODE = '23514';
    END IF;

    BEGIN v_allowed_variance_count := GREATEST(COALESCE(NULLIF(btrim(COALESCE(v_policy_value #>> '{reconcile,allowed_variance_count}', '')), '')::integer, 0), 0); EXCEPTION WHEN others THEN v_allowed_variance_count := 0; END;
    BEGIN v_requires_supervisor_approval := COALESCE((v_policy_value #>> '{reconcile,require_supervisor_approval}')::boolean, FALSE); EXCEPTION WHEN others THEN v_requires_supervisor_approval := FALSE; END;
    BEGIN v_has_unmanifested_hold := COALESCE((v_policy_value #>> '{receive,require_hold_for_unmanifested}')::boolean, FALSE); EXCEPTION WHEN others THEN v_has_unmanifested_hold := FALSE; END;

    v_abs_variance_count := abs(v_expected_manifest_count - v_received_count);
    v_has_discrepancy := (
      v_abs_variance_count > 0
      OR v_damaged_count > 0
      OR v_missing_count > 0
      OR v_unmanifested_count > 0
    );
    v_has_unmanifested_hold := v_has_unmanifested_hold AND v_unmanifested_count > 0;
    v_requires_supervisor_approval := (
      v_capture_phase = 'reconcile'
      AND v_requires_supervisor_approval IS TRUE
      AND (
        v_abs_variance_count > v_allowed_variance_count
        OR v_damaged_count > 0
        OR v_missing_count > 0
        OR v_unmanifested_count > 0
      )
    );

    v_notes := NULLIF(
      btrim(
        COALESCE(
          v_task_payload->>'notes',
          v_task_payload->>'exception_notes',
          v_task_payload->>'reconcile_notes',
          v_task_payload#>>'{counts,notes}',
          ''
        )
      ),
      ''
    );

    v_phase_summary := jsonb_strip_nulls(jsonb_build_object(
      'phase', v_capture_phase,
      'task_id', v_task_id,
      'task_event_id', v_task_event.id,
      'effective_at', v_effective_at,
      'expected_manifest_count', v_expected_manifest_count,
      'received_shipment_count', v_received_count,
      'damaged_shipment_count', v_damaged_count,
      'missing_shipment_count', v_missing_count,
      'unmanifested_shipment_count', v_unmanifested_count,
      'variance_shipment_count', v_expected_manifest_count - v_received_count,
      'abs_variance_count', v_abs_variance_count,
      'allowed_variance_count', v_allowed_variance_count,
      'has_discrepancy', v_has_discrepancy,
      'has_unmanifested_hold', CASE WHEN v_capture_phase = 'receive' THEN v_has_unmanifested_hold ELSE NULL END,
      'requires_supervisor_approval', CASE WHEN v_capture_phase = 'reconcile' THEN v_requires_supervisor_approval ELSE NULL END,
      'notes', v_notes,
      'damaged_shipments', CASE WHEN jsonb_typeof(v_task_payload->'damaged_shipments') = 'array' THEN v_task_payload->'damaged_shipments' ELSE NULL END,
      'missing_shipments', CASE WHEN jsonb_typeof(v_task_payload->'missing_shipments') = 'array' THEN v_task_payload->'missing_shipments' ELSE NULL END,
      'unmanifested_shipments', CASE WHEN jsonb_typeof(v_task_payload->'unmanifested_shipments') = 'array' THEN v_task_payload->'unmanifested_shipments' ELSE NULL END,
      'settings_resolution_id', v_policy_settings_resolution_id
    ));
  END IF;

  v_input := jsonb_strip_nulls(jsonb_build_object(
    'organization_id', v_org_id,
    'warehouse_transfer_id', v_transfer_id,
    'from_status', v_from_status,
    'to_status', lower(btrim(COALESCE(v_to_status, ''))),
    'effective_at', v_effective_at,
    'set_dispatched_at', v_set_dispatched,
    'set_received_at', v_set_received,
    'set_reconciled_at', v_set_reconciled,
    'capture_phase', v_capture_phase,
    'phase_summary', CASE WHEN v_capture_phase IS NOT NULL THEN v_phase_summary ELSE NULL END,
    'settings_resolution_id', v_policy_settings_resolution_id,
    'idempotency_key', v_default_idempotency,
    'actor_system', v_actor_system
  ));

  SELECT *
    INTO v_out
    FROM public.transition_warehouse_transfer_v1(v_input)
   LIMIT 1;

  IF jsonb_typeof(v_ctx->v_context_key) = 'object' THEN
    v_existing_context_value := v_ctx->v_context_key;
  END IF;

  v_context_value := jsonb_strip_nulls(jsonb_build_object(
    'warehouse_transfer_id', v_out.warehouse_transfer_id,
    'updated', v_out.updated,
    'status', v_out.status,
    'dispatched_at', v_out.dispatched_at,
    'received_at', v_out.received_at,
    'effective_at', v_effective_at
  ));
  IF v_capture_phase IS NOT NULL THEN
    v_context_value := public.jsonb_deep_merge(
      v_context_value,
      jsonb_build_object(v_capture_phase, v_phase_summary)
    );
  END IF;

  v_resp.status := 'completed';
  v_resp.workflow_status := NULL;
  v_resp.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'action', v_action,
    'warehouse_transfer_id', v_out.warehouse_transfer_id,
    'updated', v_out.updated,
    'status', v_out.status,
    'dispatched_at', v_out.dispatched_at,
    'received_at', v_out.received_at,
    'capture_phase', v_capture_phase,
    'phase_summary', CASE WHEN v_capture_phase IS NOT NULL THEN v_phase_summary ELSE NULL END,
    'settings_resolution_id', v_policy_settings_resolution_id
  ));
  v_resp.context_patch := jsonb_strip_nulls(jsonb_build_object(
    v_context_key,
    public.jsonb_deep_merge(v_existing_context_value, v_context_value)
  ));
  RETURN v_resp;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_shipment_modify_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
  v_policy JSONB := public.resolve_shipment_operation_policy_v1(v_ctx);
  v_target RECORD;
  v_result public.workflow_handler_response;
  v_changes JSONB := COALESCE(v_ctx->'modify', v_ctx->'shipment_patch', v_ctx->'changes', '{}'::jsonb);
  v_allowed JSONB := COALESCE(v_policy#>'{modify,allowed_fields}', '[]'::jsonb);
  v_allowed_statuses JSONB := COALESCE(v_policy#>'{modify,allowed_statuses}', '[]'::jsonb);
  v_key TEXT;
  v_invalid TEXT[] := ARRAY[]::TEXT[];
  v_metadata_patch JSONB := NULL;
  v_action_id UUID;
  v_event_id TEXT := workflow_handlers.resolve_event_id_v1(v_ctx);
  v_cod_amount NUMERIC := NULL;
  v_has_cod_amount BOOLEAN := FALSE;
  v_reference_patch JSONB := '{}'::jsonb;
  v_reference_sync JSONB := jsonb_build_object('processed', 0, 'deleted', 0);
  v_client_reference_number TEXT := NULL;
  v_carrier_reference_number TEXT := NULL;
  v_constraint_name TEXT := NULL;
BEGIN
  SELECT *
    INTO v_target
    FROM workflow_handlers.resolve_shipment_target_v1(v_ctx)
   LIMIT 1;

  IF v_target.shipment_id IS NULL THEN
    v_result.status := 'failed';
    v_result.last_error := 'shipment_not_found';
    v_result.operation_result := jsonb_build_object('error', 'shipment_not_found');
    RETURN v_result;
  END IF;

  IF NOT workflow_handlers.shipment_status_allowed_v1(v_target.status, v_allowed_statuses) THEN
    v_result.status := 'failed';
    v_result.last_error := 'shipment_status_not_allowed';
    v_result.operation_result := jsonb_build_object('error', 'shipment_status_not_allowed', 'status', v_target.status);
    RETURN v_result;
  END IF;

  IF jsonb_typeof(v_changes) <> 'object' THEN
    v_result.status := 'failed';
    v_result.last_error := 'modify_patch_invalid';
    v_result.operation_result := jsonb_build_object('error', 'modify_patch_invalid');
    RETURN v_result;
  END IF;

  FOR v_key IN
    SELECT jsonb_object_keys(v_changes)
  LOOP
    IF NOT EXISTS (
      SELECT 1
        FROM jsonb_array_elements_text(v_allowed) AS x(value)
       WHERE x.value = v_key
    ) THEN
      v_invalid := array_append(v_invalid, v_key);
    END IF;
  END LOOP;

  IF array_length(v_invalid, 1) IS NOT NULL THEN
    v_result.status := 'failed';
    v_result.last_error := 'modify_fields_not_allowed';
    v_result.operation_result := jsonb_build_object('error', 'modify_fields_not_allowed', 'fields', to_jsonb(v_invalid));
    RETURN v_result;
  END IF;

  IF jsonb_typeof(v_changes->'metadata') = 'object' THEN
    v_metadata_patch := v_changes->'metadata';
  END IF;

  IF v_changes ? 'cod_amount' AND NULLIF(v_changes->>'cod_amount', '') IS NOT NULL THEN
    BEGIN
      v_cod_amount := NULLIF(v_changes->>'cod_amount', '')::NUMERIC;
      v_has_cod_amount := TRUE;
    EXCEPTION
      WHEN others THEN
        v_result.status := 'failed';
        v_result.last_error := 'cod_amount_invalid';
        v_result.operation_result := jsonb_build_object('error', 'cod_amount_invalid', 'value', v_changes->>'cod_amount');
        RETURN v_result;
    END;
  END IF;

  v_reference_patch := public.merge_shipment_reference_patch_v1(v_changes);
  v_client_reference_number := COALESCE(
    public.jsonb_first_nonempty_text_v1(v_changes->'client_reference_number'),
    public.jsonb_first_nonempty_text_v1(v_reference_patch->'client_reference_number')
  );
  v_carrier_reference_number := COALESCE(
    public.jsonb_first_nonempty_text_v1(v_changes->'carrier_reference_number'),
    public.jsonb_first_nonempty_text_v1(v_reference_patch->'carrier_reference_number')
  );

  BEGIN
    UPDATE public.shipments
       SET service_type = COALESCE(NULLIF(v_changes->>'service_type', ''), public.shipments.service_type),
           service_level = COALESCE(NULLIF(v_changes->>'service_level', ''), public.shipments.service_level),
           special_instructions = COALESCE(NULLIF(v_changes->>'special_instructions', ''), public.shipments.special_instructions),
           cod_amount = CASE WHEN v_has_cod_amount THEN v_cod_amount ELSE public.shipments.cod_amount END,
           client_reference_number = COALESCE(v_client_reference_number, public.shipments.client_reference_number),
           carrier_reference_number = COALESCE(v_carrier_reference_number, public.shipments.carrier_reference_number),
           metadata = CASE
             WHEN v_metadata_patch IS NULL THEN public.shipments.metadata
             ELSE public.deep_merge_jsonb(COALESCE(public.shipments.metadata, '{}'::jsonb), v_metadata_patch)
           END,
           updated_at = now()
     WHERE id = v_target.shipment_id
       AND organization_id = v_target.organization_id
       AND client_id = v_target.client_id;
  EXCEPTION
    WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_constraint_name = CONSTRAINT_NAME;
      v_result.status := 'failed';
      v_result.last_error := CASE
        WHEN public.shipment_client_reference_conflict_exists_v1(
          v_target.client_id,
          v_target.shipment_id,
          v_client_reference_number
        ) THEN 'client_reference_number_conflict'
        WHEN v_constraint_name = 'uniq_shipments_client_client_reference_upper'
          THEN 'client_reference_number_conflict'
        ELSE 'shipment_modify_conflict'
      END;
      v_result.operation_result := jsonb_strip_nulls(jsonb_build_object(
        'error', v_result.last_error,
        'constraint', v_constraint_name,
        'client_reference_number', v_client_reference_number
      ));
      RETURN v_result;
  END;

  IF jsonb_typeof(v_reference_patch) = 'object' AND v_reference_patch <> '{}'::jsonb THEN
    v_reference_sync := public.sync_shipment_reference_numbers_v1(
      v_target.organization_id,
      v_target.client_id,
      v_target.shipment_id,
      v_reference_patch,
      'workflow',
      p_run.id,
      jsonb_build_object('handler_key', 'shipment_modify')
    );
  END IF;

  v_action_id := workflow_handlers.record_shipment_action_v2(
    v_target.organization_id,
    v_target.client_id,
    v_target.shipment_id,
    'modify',
    'administrative',
    jsonb_strip_nulls(jsonb_build_object(
      'idempotency_key', v_event_id,
      'changes', v_changes,
      'reference_sync', v_reference_sync
    )),
    NULL,
    NULL,
    'workflow_handlers.execute_shipment_modify_v1',
    NULL,
    NULL
  );

  v_result.status := 'completed';
  v_result.retry_attempt := 1;
  v_result.max_retries := 1;
  v_result.context_patch := jsonb_build_object('shipment', jsonb_build_object('id', v_target.shipment_id, 'tracking_number', v_target.tracking_number));
  v_result.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'shipment_id', v_target.shipment_id,
    'shipment_action_id', v_action_id,
    'operation', 'modified',
    'reference_sync', v_reference_sync
  ));
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_shipment_update_address_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
  v_payload JSONB := workflow_handlers.resolve_input_payload_v1(v_ctx);
  v_policy JSONB := public.resolve_shipment_operation_policy_v1(v_ctx);
  v_target RECORD;
  v_result public.workflow_handler_response;
  v_address JSONB := COALESCE(
    v_ctx->'address',
    v_ctx->'destination_address',
    v_ctx#>'{shipment,address}',
    v_ctx#>'{shipment,destination_address}',
    v_payload->'address',
    v_payload->'destination_address',
    v_payload#>'{shipment,address}',
    v_payload#>'{shipment,destination_address}',
    v_payload#>'{shipment,recipient,address}',
    '{}'::jsonb
  );
  v_allowed_statuses JSONB := COALESCE(v_policy#>'{address,allowed_statuses}', '[]'::jsonb);
  v_validation_status TEXT := COALESCE(NULLIF(v_policy#>>'{address,validation_status}', ''), 'pending');
  v_line1 TEXT;
  v_line2 TEXT;
  v_city TEXT;
  v_province TEXT;
  v_country TEXT;
  v_default_country_code TEXT := COALESCE(
    NULLIF(v_policy#>>'{address,default_country_code}', ''),
    NULLIF(public.resolve_shipment_operation_policy_v1('{}'::jsonb)#>>'{address,default_country_code}', '')
  );
  v_postal_code TEXT;
  v_district TEXT;
  v_building_number TEXT;
  v_directions TEXT;
  v_address_id UUID;
  v_short_code TEXT;
  v_coordinates geography;
  v_geocode_template_name TEXT := COALESCE(
    NULLIF(v_policy#>>'{address,geocode_template_name}', ''),
    NULLIF(v_policy#>>'{geocode,workflow_template_name}', ''),
    'workflow_geocoding_standard'
  );
  v_geocode_template_id UUID;
  v_geocode_run_id UUID;
  v_action_id UUID;
  v_event_id TEXT := workflow_handlers.resolve_event_id_v1(v_ctx);
BEGIN
  SELECT *
    INTO v_target
    FROM workflow_handlers.resolve_shipment_target_v1(v_ctx)
   LIMIT 1;

  IF v_target.shipment_id IS NULL THEN
    v_result.status := 'failed';
    v_result.last_error := 'shipment_not_found';
    v_result.operation_result := jsonb_build_object('error', 'shipment_not_found');
    RETURN v_result;
  END IF;

  IF NOT workflow_handlers.shipment_status_allowed_v1(v_target.status, v_allowed_statuses) THEN
    v_result.status := 'failed';
    v_result.last_error := 'shipment_status_not_allowed';
    v_result.operation_result := jsonb_build_object(
      'error',
      'shipment_status_not_allowed',
      'status',
      v_target.status
    );
    RETURN v_result;
  END IF;

  IF jsonb_typeof(v_address) <> 'object' THEN
    v_result.status := 'failed';
    v_result.last_error := 'address_payload_invalid';
    v_result.operation_result := jsonb_build_object('error', 'address_payload_invalid');
    RETURN v_result;
  END IF;

  v_line1 := COALESCE(NULLIF(v_address->>'line1', ''), NULLIF(v_address->>'addressLine1', ''));
  v_line2 := COALESCE(NULLIF(v_address->>'line2', ''), NULLIF(v_address->>'addressLine2', ''));
  v_city := COALESCE(NULLIF(v_address->>'city', ''), NULLIF(v_address->>'arabicCityName', ''));
  v_province := COALESCE(NULLIF(v_address->>'province', ''), NULLIF(v_address->>'region', ''), v_city);
  v_country := COALESCE(
    NULLIF(v_address->>'country', ''),
    NULLIF(v_address->>'country_code', ''),
    NULLIF(v_address->>'countryCode', ''),
    v_default_country_code
  );
  v_postal_code := COALESCE(NULLIF(v_address->>'postal_code', ''), NULLIF(v_address->>'zipCode', ''));
  v_district := NULLIF(v_address->>'district', '');
  v_building_number := NULLIF(v_address->>'building_number', '');
  v_directions := COALESCE(NULLIF(v_address->>'additional_directions', ''), NULLIF(v_address->>'notes', ''));

  IF v_line1 IS NULL OR v_city IS NULL OR v_country IS NULL THEN
    v_result.status := 'failed';
    v_result.last_error := 'address_fields_missing';
    v_result.operation_result := jsonb_build_object('error', 'address_fields_missing');
    RETURN v_result;
  END IF;

  v_short_code := public.address_sa_short_code_from_payload_v1(v_address);
  v_coordinates := public.address_coordinates_from_payload_v1(v_address);

  INSERT INTO public.addresses (
    organization_id,
    client_id,
    raw_input,
    normalized_line1,
    normalized_line2,
    district,
    city,
    province,
    postal_code,
    country,
    building_number,
    additional_directions,
    validation_status,
    sa_short_code,
    coordinates
  ) VALUES (
    v_target.organization_id,
    v_target.client_id,
    COALESCE(NULLIF(v_address->>'raw_input', ''), v_address::TEXT),
    v_line1,
    v_line2,
    v_district,
    v_city,
    v_province,
    v_postal_code,
    v_country,
    v_building_number,
    v_directions,
    v_validation_status,
    v_short_code,
    v_coordinates
  )
  RETURNING id INTO v_address_id;

  UPDATE public.shipments
     SET destination_address_id = v_address_id,
         updated_at = now()
   WHERE id = v_target.shipment_id
     AND organization_id = v_target.organization_id
     AND client_id = v_target.client_id;

  IF COALESCE((v_policy#>>'{address,re_geocode}')::BOOLEAN, TRUE) THEN
    SELECT id
      INTO v_geocode_template_id
      FROM public.workflow_templates
     WHERE name = v_geocode_template_name
       AND status = 'active'
     ORDER BY updated_at DESC NULLS LAST
     LIMIT 1;

    IF v_geocode_template_id IS NOT NULL THEN
      v_geocode_run_id := start_workflow_run(
        v_geocode_template_id,
        jsonb_build_object(
          'organization_id', v_target.organization_id,
          'client_id', v_target.client_id,
          'sender_id', v_target.sender_id,
          'shipment_id', v_target.shipment_id,
          'destination_address_id', v_address_id
        )
      );
    END IF;
  END IF;

  v_action_id := workflow_handlers.record_shipment_action_v2(
    v_target.organization_id,
    v_target.client_id,
    v_target.shipment_id,
    'address_update',
    'administrative',
    jsonb_strip_nulls(
      jsonb_build_object(
        'idempotency_key', v_event_id,
        'address_id', v_address_id,
        'geocode_workflow_run_id', v_geocode_run_id
      )
    ),
    NULL,
    NULL,
    'workflow_handlers.execute_shipment_update_address_v1',
    NULL,
    NULL
  );

  v_result.status := 'completed';
  v_result.retry_attempt := 1;
  v_result.max_retries := 1;
  v_result.context_patch := jsonb_build_object(
    'shipment',
    jsonb_build_object(
      'id',
      v_target.shipment_id,
      'tracking_number',
      v_target.tracking_number,
      'destination_address_id',
      v_address_id
    )
  );
  v_result.operation_result := jsonb_strip_nulls(
    jsonb_build_object(
      'shipment_id',
      v_target.shipment_id,
      'address_id',
      v_address_id,
      'shipment_action_id',
      v_action_id,
      'geocode_workflow_run_id',
      v_geocode_run_id
    )
  );
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_shipment_update_driver_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
  v_payload JSONB := workflow_handlers.resolve_input_payload_v1(v_ctx);
  v_policy JSONB := public.resolve_shipment_operation_policy_v1(v_ctx);
  v_target RECORD;
  v_result public.workflow_handler_response;
  v_allowed_statuses JSONB := COALESCE(v_policy#>'{driver,allowed_statuses}', '[]'::jsonb);
  v_allow_unassign BOOLEAN := COALESCE((v_policy#>>'{driver,allow_unassign}')::BOOLEAN, TRUE);
  v_driver_user_id UUID := NULL;
  v_driver_status TEXT := NULL;
  v_action_id UUID;
  v_event_id TEXT := workflow_handlers.resolve_event_id_v1(v_ctx);
BEGIN
  SELECT * INTO v_target FROM workflow_handlers.resolve_shipment_target_v1(v_ctx) LIMIT 1;
  IF v_target.shipment_id IS NULL THEN
    v_result.status := 'failed';
    v_result.last_error := 'shipment_not_found';
    v_result.operation_result := jsonb_build_object('error', 'shipment_not_found');
    RETURN v_result;
  END IF;

  IF NOT workflow_handlers.shipment_status_allowed_v1(v_target.status, v_allowed_statuses) THEN
    v_result.status := 'failed';
    v_result.last_error := 'shipment_status_not_allowed';
    v_result.operation_result := jsonb_build_object('error', 'shipment_status_not_allowed', 'status', v_target.status);
    RETURN v_result;
  END IF;

  BEGIN
    v_driver_user_id := COALESCE(
      NULLIF(v_ctx->>'driver_user_id', '')::UUID,
      NULLIF(v_ctx#>>'{driver,id}', '')::UUID,
      NULLIF(v_ctx#>>'{driver,user_id}', '')::UUID,
      NULLIF(v_payload->>'driver_user_id', '')::UUID,
      NULLIF(v_payload#>>'{driver,id}', '')::UUID,
      NULLIF(v_payload#>>'{driver,user_id}', '')::UUID,
      NULLIF(v_payload#>>'{shipment,driver,id}', '')::UUID,
      NULLIF(v_payload#>>'{shipment,driver,user_id}', '')::UUID
    );
  EXCEPTION
    WHEN others THEN
      v_driver_user_id := NULL;
  END;

  IF v_driver_user_id IS NULL AND NOT v_allow_unassign THEN
    v_result.status := 'failed';
    v_result.last_error := 'driver_required';
    v_result.operation_result := jsonb_build_object('error', 'driver_required');
    RETURN v_result;
  END IF;

  IF v_driver_user_id IS NOT NULL THEN
    SELECT lower(COALESCE(u.status, ''))
      INTO v_driver_status
      FROM public.users u
     WHERE u.id = v_driver_user_id
       AND u.organization_id = v_target.organization_id
     LIMIT 1;

    IF v_driver_status IS NULL THEN
      v_result.status := 'failed';
      v_result.last_error := 'driver_not_found';
      v_result.operation_result := jsonb_build_object('error', 'driver_not_found');
      RETURN v_result;
    END IF;

    IF v_driver_status <> 'active' THEN
      v_result.status := 'failed';
      v_result.last_error := 'driver_not_active';
      v_result.operation_result := jsonb_build_object('error', 'driver_not_active', 'status', v_driver_status);
      RETURN v_result;
    END IF;
  END IF;

  UPDATE public.shipments
     SET driver_user_id = v_driver_user_id,
         updated_at = now(),
         metadata = public.deep_merge_jsonb(COALESCE(metadata, '{}'::jsonb), jsonb_strip_nulls(jsonb_build_object('driver_user_id', v_driver_user_id)))
   WHERE id = v_target.shipment_id
     AND organization_id = v_target.organization_id
     AND client_id = v_target.client_id;

  v_action_id := workflow_handlers.record_shipment_action_v2(
    v_target.organization_id,
    v_target.client_id,
    v_target.shipment_id,
    'driver_update',
    'operational',
    jsonb_strip_nulls(jsonb_build_object('idempotency_key', v_event_id, 'driver_user_id', v_driver_user_id)),
    NULL,
    NULL,
    'workflow_handlers.execute_shipment_update_driver_v1',
    v_driver_user_id,
    NULL
  );

  v_result.status := 'completed';
  v_result.retry_attempt := 1;
  v_result.max_retries := 1;
  v_result.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'shipment_id', v_target.shipment_id,
    'driver_user_id', v_driver_user_id,
    'shipment_action_id', v_action_id
  ));
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.execute_shipment_created_notification_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
  v_meta JSONB := COALESCE(v_ctx->'payload'->'resource'->'metadata', '{}'::jsonb);
  v_shipment_id UUID := COALESCE(
    public.workflow_run_record_id_v1(p_run, 'public.shipments', v_ctx#>>'{shipment,id}'),
    public.workflow_run_record_id_v1(p_run, 'public.shipments', v_ctx->>'shipment_id'),
    public.workflow_run_record_id_v1(p_run, 'public.shipments', v_ctx->>'planned_shipment_id'),
    public.workflow_run_record_id_v1(p_run, 'public.shipments', v_ctx#>>'{workflow,context_patch,shipment,id}')
  );
  v_org_id UUID := NULL;
  v_client_id UUID := NULL;
  v_sender_id UUID := NULL;
  v_recipient_id UUID := NULL;
  v_settings RECORD;
  v_settings_resolution_id UUID := NULL;
  v_scope_path JSONB := '[]'::jsonb;
  v_shipment RECORD;
  v_recipient RECORD;
  v_policy JSONB := '{}'::jsonb;
  v_render_context JSONB := '{}'::jsonb;
  v_tracking_link_base TEXT := 'https://nzxmhryhtqlzoshjkyozkpup.example.invalid';
  v_tracking_link_path TEXT := '/track/';
  v_tracking_link TEXT := NULL;
  v_message_template TEXT := 'Your shipment {{tracking_number}} is ready. Track it here: {{tracking_link}}';
  v_message TEXT := NULL;
  v_priority INT := 80;
  v_max_retries INT := 3;
  v_enabled BOOLEAN := TRUE;
  v_channel TEXT := 'sms';
  v_outbound_id UUID := NULL;
  v_decision_outcome TEXT := 'skipped';
  v_decision_reason TEXT := NULL;
  v_corr UUID := NULL;
  v_response public.workflow_handler_response;
BEGIN
  BEGIN
    v_corr := NULLIF(v_ctx->>'correlation_id', '')::UUID;
  EXCEPTION
    WHEN others THEN
      v_corr := NULL;
  END;

  IF v_shipment_id IS NULL THEN
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object('queued', FALSE, 'reason', 'shipment_missing');
    RETURN v_response;
  END IF;

  SELECT s.id, s.organization_id, s.client_id, s.sender_id, s.tracking_number, s.recipient_id, s.metadata
    INTO v_shipment
    FROM public.shipments s
   WHERE s.id = v_shipment_id
   ORDER BY s.organization_id = public.resolve_workflow_context_org_id(p_run.context, p_run.workflow_template_id) DESC NULLS LAST
   LIMIT 1;

  IF v_shipment.id IS NULL THEN
    v_response.status := 'completed';
    v_response.operation_result := jsonb_build_object('queued', FALSE, 'reason', 'shipment_not_found');
    RETURN v_response;
  END IF;

  v_org_id := v_shipment.organization_id;
  v_client_id := v_shipment.client_id;
  v_sender_id := v_shipment.sender_id;
  v_recipient_id := COALESCE(
    v_shipment.recipient_id,
    public.workflow_run_record_id_v1(p_run, 'public.recipients', v_meta->>'recipient_id'),
    public.workflow_run_record_id_v1(p_run, 'public.recipients', v_ctx->>'recipient_id'),
    public.workflow_run_record_id_v1(p_run, 'public.recipients', v_ctx#>>'{workflow,context_patch,shipment,recipient_id}')
  );

  IF v_shipment.recipient_id IS NULL AND v_recipient_id IS NOT NULL THEN
    UPDATE public.shipments
       SET recipient_id = v_recipient_id,
           updated_at = now()
     WHERE id = v_shipment_id
       AND organization_id = v_org_id
       AND client_id = v_client_id
       AND recipient_id IS NULL;
  END IF;

  SELECT r.id, NULLIF(btrim(r.name), '') AS name, NULLIF(btrim(r.email), '') AS email, NULLIF(btrim(r.phone_number), '') AS phone_number
    INTO v_recipient
    FROM public.recipients r
   WHERE r.id = v_recipient_id
   LIMIT 1;

  v_render_context := jsonb_strip_nulls(jsonb_build_object(
    'shipment_id', v_shipment_id,
    'tracking_number', v_shipment.tracking_number,
    'tracking_link', NULL,
    'recipient_id', v_recipient_id,
    'recipient_name', v_recipient.name,
    'organization_id', v_org_id,
    'client_id', v_client_id,
    'sender_id', v_sender_id
  ));

  SELECT *
    INTO v_settings
    FROM public.resolve_settings_row_from_context(
      'shipment_created_notification_policy',
      jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_org_id,
        'client_id', v_client_id,
        'sender_id', v_sender_id
      ))
    )
   LIMIT 1;

  IF v_settings.settings_id IS NOT NULL THEN
    v_scope_path := COALESCE(v_settings.scope_path, '[]'::jsonb);
    v_settings_resolution_id := public.log_settings_resolution(
      p_organization_id := v_org_id,
      p_category := 'shipment_created_notification_policy',
      p_winning_scope_type := v_settings.scope_type,
      p_winning_scope_id := v_settings.scope_id,
      p_winning_settings_id := v_settings.settings_id,
      p_winning_settings_version_id := v_settings.settings_version_id,
      p_winning_version := v_settings.version,
      p_scope_path := v_scope_path,
      p_inputs := jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_org_id,
        'client_id', v_client_id,
        'sender_id', v_sender_id,
        'shipment_id', v_shipment_id
      )),
      p_merge_notes := NULL
    );

    v_policy := COALESCE(v_settings.value, '{}'::jsonb);
    BEGIN
      v_enabled := COALESCE(NULLIF(v_policy->>'enabled', '')::BOOLEAN, TRUE);
    EXCEPTION
      WHEN others THEN
        v_enabled := TRUE;
    END;
    BEGIN
      v_priority := COALESCE(NULLIF(v_policy->>'priority', '')::INT, v_priority);
    EXCEPTION
      WHEN others THEN
        v_priority := 80;
    END;
    BEGIN
      v_max_retries := COALESCE(NULLIF(v_policy->>'max_retries', '')::INT, v_max_retries);
    EXCEPTION
      WHEN others THEN
        v_max_retries := 3;
    END;

    v_channel := lower(COALESCE(NULLIF(btrim(v_policy->>'channel'), ''), 'sms'));
    v_tracking_link_base := COALESCE(NULLIF(btrim(v_policy->>'tracking_link_base_url'), ''), v_tracking_link_base);
    v_tracking_link_path := COALESCE(NULLIF(btrim(v_policy->>'tracking_link_path'), ''), v_tracking_link_path);
    v_message_template := COALESCE(NULLIF(v_policy->>'message_template', ''), v_message_template);
  END IF;

  IF NOT v_enabled THEN
    v_decision_outcome := 'skipped';
    v_decision_reason := 'policy_disabled';
  ELSIF v_channel <> 'sms' THEN
    v_decision_outcome := 'skipped';
    v_decision_reason := 'unsupported_channel';
  ELSIF v_recipient_id IS NULL THEN
    v_decision_outcome := 'skipped';
    v_decision_reason := 'recipient_missing';
  ELSIF v_recipient.id IS NULL THEN
    v_decision_outcome := 'skipped';
    v_decision_reason := 'recipient_not_found';
  ELSIF v_recipient.phone_number IS NULL THEN
    v_decision_outcome := 'skipped';
    v_decision_reason := 'recipient_phone_missing';
  ELSE
    v_tracking_link := rtrim(v_tracking_link_base, '/') || '/' || ltrim(v_tracking_link_path, '/');
    v_render_context := jsonb_strip_nulls(v_render_context || jsonb_build_object('tracking_link', v_tracking_link));
    v_message := trim(both '"' FROM public.render_template(to_jsonb(v_message_template), v_render_context)::text);
    IF v_message IS NULL OR btrim(v_message) = '' THEN
      v_decision_outcome := 'skipped';
      v_decision_reason := 'message_template_empty';
    ELSE
      BEGIN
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
          context,
          correlation_id,
          shipment_id
        )
        VALUES (
          'comms_sms',
          'recipient',
          v_recipient_id,
          'POST',
          'comms://sms',
          '{}'::jsonb,
          jsonb_strip_nulls(jsonb_build_object(
            'stage', 'shipment_created',
            'message', v_message,
            'tracking_number', v_shipment.tracking_number,
            'tracking_link', v_tracking_link,
            'shipment_id', v_shipment_id,
            'recipient_id', v_recipient_id,
            'payload', jsonb_strip_nulls(jsonb_build_object(
              'shipment_id', v_shipment_id,
              'tracking_number', v_shipment.tracking_number,
              'tracking_link', v_tracking_link
            ))
          )),
          GREATEST(COALESCE(v_priority, 80), 0),
          GREATEST(COALESCE(v_max_retries, 3), 0),
          jsonb_strip_nulls(jsonb_build_object(
            'source', 'shipment_created_notification',
            'workflow_run_id', p_run.id,
            'workflow_run_step_id', p_step.id,
            'settings_resolution_id', v_settings_resolution_id
          )),
          v_corr,
          v_shipment_id
        )
        RETURNING id INTO v_outbound_id;

        v_decision_outcome := 'queued';
        v_decision_reason := 'shipment_created_notification_enqueued';
      EXCEPTION
        WHEN others THEN
          v_decision_outcome := 'failed';
          v_decision_reason := SQLERRM;
      END;
    END IF;
  END IF;

  BEGIN
    PERFORM public.log_decision(
      p_organization_id := v_org_id,
      p_decision_category := 'outbound_call',
      p_resource_type := 'shipment',
      p_resource_id := v_shipment_id,
      p_decision_point := 'shipment_created_notification',
      p_decision_outcome := v_decision_outcome,
      p_performed_by_system := 'workflow_handlers.execute_shipment_created_notification_v1',
      p_correlation_id := v_corr,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'shipment_id', v_shipment_id,
        'tracking_number', v_shipment.tracking_number,
        'tracking_link', v_tracking_link,
        'recipient_id', v_recipient_id,
        'channel', 'sms',
        'outbound_call_id', v_outbound_id,
        'settings_resolution_id', v_settings_resolution_id
      )),
      p_decision_reason := v_decision_reason,
      p_settings_resolution_id := v_settings_resolution_id
    );
  EXCEPTION
    WHEN others THEN
      NULL;
  END;

  v_response.status := 'completed';
  v_response.operation_result := jsonb_strip_nulls(jsonb_build_object(
    'queued', v_decision_outcome = 'queued',
    'channel', 'sms',
    'outbound_call_id', v_outbound_id,
    'tracking_number', v_shipment.tracking_number,
    'tracking_link', v_tracking_link,
    'recipient_id', v_recipient_id,
    'reason', CASE WHEN v_decision_outcome = 'queued' THEN NULL ELSE v_decision_reason END
  ));
  v_response.context_patch := jsonb_build_object('shipment_created_notification', v_response.operation_result);
  RETURN v_response;
END;
$function$;

CREATE OR REPLACE FUNCTION public.tabular_import_write_shipment_v1(p_payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_payload JSONB := COALESCE(p_payload, '{}'::jsonb);
  v_org UUID;
  v_client UUID;
  v_sender UUID;
  v_tracking TEXT;
  v_client_reference TEXT;
  v_carrier_reference TEXT;
  v_service_type TEXT;
  v_status TEXT;
  v_recipient_id UUID;
  v_destination_address_id UUID;
  v_origin_address_id UUID;
  v_cod_amount NUMERIC;
  v_cod_amount_text TEXT;
  v_cod_currency TEXT;
  v_box_count INT;
  v_box_count_text TEXT;
  v_promised_delivery_date DATE;
  v_promised_delivery_date_text TEXT;
  v_special_instructions TEXT;
  v_shipment_payload JSONB;
  v_template_id UUID;
  v_correlation_id UUID := gen_random_uuid();
  v_run_id UUID;
  v_run_context JSONB := '{}'::jsonb;
  v_progress JSONB;
  v_create_result JSONB := '{}'::jsonb;
  v_shipment_id UUID;
  v_result JSONB;
  v_workflow_status TEXT;
  v_operation TEXT;
  v_is_duplicate_reuse BOOLEAN := FALSE;
  v_attempt INT;
  -- Set by shipment_import_execute_own_row_v1. The workflow assigns the tracking number.
  v_create_only BOOLEAN := COALESCE(p_payload#>>'{create_rules,reject_existing}', '') = 'true';
BEGIN
  IF jsonb_typeof(v_payload) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'tabular_import_write_shipment_v1 requires payload object';
  END IF;

  v_org := NULLIF(btrim(COALESCE(v_payload->>'organization_id', '')), '')::UUID;
  v_client := NULLIF(btrim(COALESCE(v_payload->>'client_id', '')), '')::UUID;
  v_sender := NULLIF(btrim(COALESCE(v_payload->>'sender_id', '')), '')::UUID;
  v_tracking := NULLIF(btrim(COALESCE(v_payload->>'tracking_number', '')), '');
  v_client_reference := NULLIF(btrim(COALESCE(v_payload->>'client_reference_number', '')), '');
  v_carrier_reference := NULLIF(btrim(COALESCE(v_payload->>'carrier_reference_number', '')), '');
  v_service_type := COALESCE(NULLIF(btrim(COALESCE(v_payload->>'service_type', '')), ''), 'delivery');
  v_status := COALESCE(NULLIF(btrim(COALESCE(v_payload->>'status', '')), ''), 'pending');
  v_recipient_id := public.mapping_studio_try_uuid_v1(v_payload->>'recipient_id');
  v_destination_address_id := public.mapping_studio_try_uuid_v1(v_payload->>'destination_address_id');
  v_origin_address_id := public.mapping_studio_try_uuid_v1(v_payload->>'origin_address_id');
  v_cod_amount_text := NULLIF(btrim(COALESCE(v_payload->>'cod_amount', '')), '');
  v_cod_currency := NULLIF(btrim(COALESCE(v_payload->>'cod_currency', '')), '');
  v_box_count_text := NULLIF(btrim(COALESCE(v_payload->>'box_count', '')), '');
  v_promised_delivery_date_text := NULLIF(btrim(COALESCE(v_payload->>'promised_delivery_date', '')), '');
  v_special_instructions := NULLIF(btrim(COALESCE(v_payload->>'special_instructions', '')), '');

  IF v_org IS NULL OR v_client IS NULL OR (v_tracking IS NULL AND NOT v_create_only) THEN
    RAISE EXCEPTION 'tabular_import_write_shipment_v1 requires organization_id, client_id, and tracking_number';
  END IF;

  IF v_cod_amount_text IS NOT NULL THEN
    IF v_cod_amount_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
      v_cod_amount := v_cod_amount_text::NUMERIC;
    ELSE
      RAISE EXCEPTION 'tabular_import_write_shipment_v1 cod_amount must be numeric';
    END IF;
  END IF;

  IF v_box_count_text IS NOT NULL THEN
    IF v_box_count_text ~ '^[0-9]+$' THEN
      v_box_count := v_box_count_text::INT;
    ELSE
      RAISE EXCEPTION 'tabular_import_write_shipment_v1 box_count must be an integer';
    END IF;
    IF v_box_count < 1 THEN
      RAISE EXCEPTION 'tabular_import_write_shipment_v1 box_count must be at least 1';
    END IF;
  END IF;

  IF v_promised_delivery_date_text IS NOT NULL THEN
    BEGIN
      v_promised_delivery_date := v_promised_delivery_date_text::DATE;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'tabular_import_write_shipment_v1 promised_delivery_date must be a date';
    END;
  END IF;

  SELECT id
    INTO v_template_id
    FROM public.workflow_templates
   WHERE name = 'shipment_manual_create_v1'
     AND status = 'active'
   LIMIT 1;

  IF v_template_id IS NULL THEN
    RAISE EXCEPTION 'tabular_import_write_shipment_v1 workflow template shipment_manual_create_v1 not found';
  END IF;

  v_shipment_payload := jsonb_strip_nulls(jsonb_build_object(
    'tracking_number', v_tracking,
    'client_reference_number', v_client_reference,
    'carrier_reference_number', v_carrier_reference,
    'service_type', v_service_type,
    'status', v_status,
    'recipient_id', v_recipient_id,
    'destination_address_id', v_destination_address_id,
    'origin_address_id', v_origin_address_id,
    'cod_amount', v_cod_amount,
    'cod_currency', v_cod_currency,
    'box_count', v_box_count,
    'promised_delivery_date', v_promised_delivery_date,
    'special_instructions', v_special_instructions
  ));

  v_run_id := public.start_workflow_run(
    v_template_id,
    jsonb_strip_nulls(jsonb_build_object(
      'trigger_source', 'import',
      'correlation_id', v_correlation_id,
      'organization_id', v_org,
      'client_id', v_client,
      'sender_id', v_sender,
      'recipient_id', v_recipient_id,
      'destination_address_id', v_destination_address_id,
      'origin_address_id', v_origin_address_id,
      'planned_tracking_number', v_tracking,
      'client_reference_number', v_client_reference,
      'carrier_reference_number', v_carrier_reference,
      'service_type', v_service_type,
      'initial_status', v_status,
      'create_rules', v_payload->'create_rules',
      'shipment', v_shipment_payload,
      'metadata', jsonb_strip_nulls(jsonb_build_object(
        'source', 'tabular_import',
        'correlation_id', v_correlation_id
      )),
      'payload', jsonb_build_object(
        'resource', jsonb_strip_nulls(
          v_payload || jsonb_build_object(
            'shipment', v_shipment_payload,
            'tracking_number', v_tracking,
            'client_reference_number', v_client_reference,
            'carrier_reference_number', v_carrier_reference,
            'recipient_id', v_recipient_id,
            'destination_address_id', v_destination_address_id,
            'origin_address_id', v_origin_address_id,
            'metadata', jsonb_strip_nulls(
              COALESCE(
                CASE
                  WHEN jsonb_typeof(v_payload->'metadata') = 'object' THEN v_payload->'metadata'
                  ELSE '{}'::jsonb
                END,
                '{}'::jsonb
              ) || jsonb_build_object(
                'source', 'tabular_import',
                'correlation_id', v_correlation_id
              )
            ),
            'references', jsonb_strip_nulls(jsonb_build_object(
              'client_reference_number', v_client_reference,
              'carrier_reference_number', v_carrier_reference
            ))
          )
        )
      )
    ))
  );

  UPDATE public.workflow_runs
     SET triggered_by_request_id = COALESCE(triggered_by_request_id, v_correlation_id),
         updated_at = now()
   WHERE id = v_run_id;

  FOR v_attempt IN 1..6 LOOP
    SELECT public.progress_workflow_run(v_run_id) INTO v_progress;

    SELECT workflow_status, context
      INTO v_workflow_status, v_run_context
      FROM public.workflow_runs
     WHERE id = v_run_id;

    EXIT WHEN v_workflow_status IN ('completed', 'failed', 'waiting', 'blocked');
  END LOOP;

  SELECT step.operation_result
    INTO v_create_result
    FROM public.workflow_run_steps step
   WHERE step.workflow_run_id = v_run_id
     AND step.handler_key = 'shipment_create'
   ORDER BY step.sequence_order
   LIMIT 1;

  BEGIN
    v_shipment_id := COALESCE(
      NULLIF(v_run_context#>>'{shipment,id}', '')::UUID,
      NULLIF(v_run_context#>>'{workflow,context_patch,shipment,id}', '')::UUID,
      NULLIF(v_create_result->>'shipment_id', '')::UUID,
      NULLIF(v_run_context->>'planned_shipment_id', '')::UUID
    );
  EXCEPTION
    WHEN OTHERS THEN
      v_shipment_id := NULL;
  END;

  IF v_create_only THEN
    IF v_create_result->>'shipment_id' IS NULL THEN
      RAISE EXCEPTION 'shipment_create_failed';
    END IF;
    -- Workflow runs are readable across the organization, so the contact details leave the run once used.
    UPDATE public.workflow_runs SET context = context #- '{payload,resource,recipient}' WHERE id = v_run_id;
  END IF;

  IF v_shipment_id IS NULL AND v_client IS NOT NULL THEN
    SELECT resolved.shipment_id, resolved.operation
      INTO v_shipment_id, v_operation
      FROM public.resolve_shipment_create_duplicate_v1(
        v_client,
        COALESCE(NULLIF(v_run_context#>>'{shipment,tracking_number}', ''), v_tracking),
        v_client_reference
      ) AS resolved
     LIMIT 1;
  END IF;

  v_operation := COALESCE(v_create_result->>'operation', v_operation);
  v_is_duplicate_reuse :=
    COALESCE(v_operation, '') IN ('reused', 'reused_client_reference')
    OR COALESCE(NULLIF(v_create_result->>'duplicate_reused', '')::BOOLEAN, FALSE);

  IF v_shipment_id IS NULL THEN
    RAISE EXCEPTION 'tabular_import_write_shipment_v1 failed to resolve shipment id from workflow run % status %',
      v_run_id,
      COALESCE(v_workflow_status, 'unknown');
  END IF;

  UPDATE public.shipments
     SET recipient_id = CASE WHEN v_is_duplicate_reuse THEN recipient_id ELSE COALESCE(recipient_id, v_recipient_id) END,
         destination_address_id = CASE WHEN v_is_duplicate_reuse THEN destination_address_id ELSE COALESCE(destination_address_id, v_destination_address_id) END,
         origin_address_id = CASE WHEN v_is_duplicate_reuse THEN origin_address_id ELSE COALESCE(origin_address_id, v_origin_address_id) END,
         cod_amount = CASE WHEN v_is_duplicate_reuse THEN cod_amount ELSE COALESCE(v_cod_amount, cod_amount) END,
         cod_currency = CASE WHEN v_is_duplicate_reuse THEN cod_currency ELSE COALESCE(v_cod_currency, cod_currency) END,
         box_count = CASE WHEN v_is_duplicate_reuse THEN box_count ELSE COALESCE(v_box_count, box_count) END,
         promised_delivery_date = CASE WHEN v_is_duplicate_reuse THEN promised_delivery_date ELSE COALESCE(v_promised_delivery_date, promised_delivery_date) END,
         special_instructions = CASE WHEN v_is_duplicate_reuse THEN special_instructions ELSE COALESCE(v_special_instructions, special_instructions) END,
         metadata = jsonb_strip_nulls(
           (
             CASE
               WHEN v_is_duplicate_reuse THEN COALESCE(metadata, '{}'::jsonb)
               ELSE COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
                 'source', 'tabular_import',
                 'workflow_run_id', v_run_id,
                 'workflow_template_id', v_template_id,
                 'correlation_id', v_correlation_id
               )
             END
           ) || jsonb_build_object(
             'import_workflow_runs',
             COALESCE(
               CASE
                 WHEN jsonb_typeof(metadata->'import_workflow_runs') = 'array' THEN metadata->'import_workflow_runs'
                 ELSE '[]'::jsonb
               END,
               '[]'::jsonb
             ) || jsonb_build_array(
               jsonb_strip_nulls(
                 jsonb_build_object(
                   'workflow_run_id', v_run_id,
                   'workflow_template_id', v_template_id,
                   'workflow_status', v_workflow_status,
                   'correlation_id', v_correlation_id,
                   'operation', v_operation,
                   'source', 'tabular_import'
                 )
               )
             )
           )
         ),
         updated_at = now()
   WHERE id = v_shipment_id
     AND organization_id = v_org
     AND client_id = v_client;

  SELECT to_jsonb(s.*)
    INTO v_result
    FROM public.shipments s
   WHERE s.id = v_shipment_id
     AND s.organization_id = v_org
     AND s.client_id = v_client;

  IF v_result IS NULL THEN
    RAISE EXCEPTION 'tabular_import_write_shipment_v1 failed to load shipment %', v_shipment_id;
  END IF;

  RETURN jsonb_strip_nulls(
    v_result || jsonb_build_object(
      'workflow_run_id', v_run_id,
      'workflow_template_id', v_template_id,
      'workflow_status', v_workflow_status,
      'correlation_id', v_correlation_id,
      'operation', v_operation
    )
  );
END;
$function$;

ALTER POLICY address_versions_insert ON public.address_versions
  WITH CHECK (
    public.user_has_resource_capability_v1('addresses', 'write')
    AND (public.is_platform_user() OR (public.current_user_scope_type() = 'tenant' AND organization_id = public.current_user_org_id()))
    AND EXISTS (SELECT 1 FROM public.clients c WHERE c.id = address_versions.client_id AND c.organization_id = address_versions.organization_id)
  );

COMMIT;
