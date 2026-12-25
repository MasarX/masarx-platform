-- Portal senders and client admins create shipments with recipient and cash on delivery.
-- shipments.create is narrower than shipments.write: it only adds shipments in the caller's own scope.
-- Additive: one capability key, one nullable recipient column, private validators and one read.
-- The prior release keeps working: signatures are unchanged and callers that send neither object are unaffected.
BEGIN;
SET LOCAL search_path TO public, workflow_handlers, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-------------------------------------------------------------------------------
-- 1) Capability: shipments.create, granted to sender_user and client_admin.
-------------------------------------------------------------------------------

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, status, metadata)
SELECT ld.id,
       'shipments.create',
       'Shipments Create',
       'Create a new shipment in the caller''s own client or sender scope. Does not allow editing, status changes or cancellation.',
       'active',
       '{"resource":"shipments","action":"create"}'::jsonb
  FROM public.lookup_definitions ld
 WHERE ld.category = 'rbac_permission'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.rbac_role_template_permissions (role_template_id, permission_id, metadata)
SELECT template.id, permission.id, jsonb_build_object('seed', TRUE, 'source', 'portal_sender_shipment_create_v1')
  FROM public.rbac_role_templates template
  JOIN public.lookup_definitions definition ON definition.category = 'rbac_permission'
  JOIN public.lookup_values permission ON permission.lookup_definition_id = definition.id
   AND permission.organization_id IS NULL AND permission.value = 'shipments.create'
 WHERE template.key = 'super_admin'
ON CONFLICT (role_template_id, permission_id) DO NOTHING;

DO $grant_shipment_create$
DECLARE
  v_actor CONSTANT TEXT := 'migration:20261224230000_portal_sender_shipment_create_v1.sql';
  v_key CONSTANT TEXT := 'shipments.create';
  v_row RECORD;
  v_value JSONB;
  v_roles JSONB;
  v_capabilities JSONB;
  v_entry JSONB;
  v_keys JSONB;
  v_next_roles JSONB;
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.value, COALESCE(sv.schema_version, 1) AS schema_version
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE s.category = 'access_control_policy'
       AND jsonb_typeof(sv.value) = 'object'
     ORDER BY s.scope_type, s.scope_id
  LOOP
    v_value := v_row.value;
    v_roles := v_value->'roles';

    -- Only rows that define one of these roles carry its capability list.
    IF jsonb_typeof(v_roles) IS DISTINCT FROM 'array' OR NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_roles) AS role_item WHERE role_item->>'key' IN ('sender_user', 'client_admin')
    ) THEN
      CONTINUE;
    END IF;

    v_next_roles := '[]'::jsonb;
    FOR v_entry IN SELECT role_item FROM jsonb_array_elements(v_roles) AS role_item LOOP
      IF v_entry->>'key' IN ('sender_user', 'client_admin') THEN
        v_keys := CASE
          WHEN jsonb_typeof(v_entry->'capability_keys') = 'array' THEN v_entry->'capability_keys'
          ELSE '[]'::jsonb
        END;
        IF NOT (v_keys ? v_key) THEN
          v_entry := jsonb_set(v_entry, '{capability_keys}', v_keys || to_jsonb(v_key), TRUE);
        END IF;
      END IF;
      v_next_roles := v_next_roles || jsonb_build_array(v_entry);
    END LOOP;
    v_value := jsonb_set(v_value, '{roles}', v_next_roles, TRUE);

    v_capabilities := v_value->'capabilities';
    IF jsonb_typeof(v_capabilities) = 'array' AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_capabilities) AS item WHERE item->>'key' = v_key
    ) THEN
      v_value := jsonb_set(
        v_value,
        '{capabilities}',
        v_capabilities || jsonb_build_array(jsonb_build_object(
          'key', v_key,
          'label', 'Shipments create'
        )),
        TRUE
      );
    END IF;

    IF v_value IS DISTINCT FROM v_row.value THEN
      PERFORM public.upsert_settings_value_v1(
        'access_control_policy',
        v_row.scope_type,
        v_row.scope_id,
        v_value,
        v_actor,
        v_row.schema_version,
        'Grant shipments.create to sender_user and client_admin'
      );
    END IF;
  END LOOP;
END;
$grant_shipment_create$;

-------------------------------------------------------------------------------
-- 2) Recipients entered for one sender stay that sender's.
--    The client-wide phone match would hand a sender the name and email another sender recorded.
--    phone_number_normalized stays the client-wide match key, unique per client, so it is NULL on a
--    sender's own rows. Code that must see every row for a number compares normalize_phone_number(phone_number).
-------------------------------------------------------------------------------

ALTER TABLE public.recipients
  ADD COLUMN owner_sender_id UUID REFERENCES public.senders(id);

COMMENT ON COLUMN public.recipients.owner_sender_id
  IS 'Sender that entered this recipient while creating a shipment. NULL for recipients shared by the whole client.';

CREATE OR REPLACE FUNCTION public.recipients_set_phone_normalized_trg()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $function$
BEGIN
  NEW.phone_number_normalized := CASE
    WHEN NEW.owner_sender_id IS NULL THEN public.normalize_phone_number(NEW.phone_number)
  END;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE TRIGGER trg_recipients_set_phone_normalized
BEFORE INSERT OR UPDATE OF phone_number, owner_sender_id ON public.recipients
FOR EACH ROW
EXECUTE FUNCTION public.recipients_set_phone_normalized_trg();

COMMENT ON COLUMN public.recipients.phone_number_normalized
  IS 'Digits of phone_number for recipients shared by the whole client; NULL when owner_sender_id is set.';

CREATE INDEX idx_recipients_any_phone
  ON public.recipients (public.normalize_phone_number(phone_number), client_id);
CREATE INDEX idx_recipients_owner_sender
  ON public.recipients (owner_sender_id)
  WHERE owner_sender_id IS NOT NULL;

-- Consent and reply windows belong to the phone number, so every row for it carries the same state.
CREATE FUNCTION public.recipients_copy_channel_state_trg()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_number CONSTANT TEXT := public.normalize_phone_number(NEW.phone_number);
BEGIN
  -- Waits for an opt-out in progress on the number, and makes a later one wait for this row.
  PERFORM 1
     FROM public.recipients r
    WHERE r.client_id = NEW.client_id
      AND public.normalize_phone_number(r.phone_number) = v_number
      AND r.id <> NEW.id
    ORDER BY r.id
      FOR SHARE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.recipient_preferences (recipient_id, channel, is_primary, language, opted_out, opted_out_at)
  SELECT DISTINCT ON (p.channel) NEW.id, p.channel, FALSE, NEW.preferred_language, TRUE, p.opted_out_at
    FROM public.recipients r
    JOIN public.recipient_preferences p ON p.recipient_id = r.id AND p.opted_out
   WHERE r.client_id = NEW.client_id
     AND public.normalize_phone_number(r.phone_number) = v_number
     AND r.id <> NEW.id
   ORDER BY p.channel, p.opted_out_at DESC NULLS LAST
  ON CONFLICT (recipient_id, channel) DO UPDATE
  SET opted_out = TRUE, opted_out_at = EXCLUDED.opted_out_at, updated_at = now()
  WHERE NOT recipient_preferences.opted_out;

  INSERT INTO public.recipient_channel_sessions (recipient_id, channel, last_inbound_at)
  SELECT NEW.id, session.channel, max(session.last_inbound_at)
    FROM public.recipients r
    JOIN public.recipient_channel_sessions session ON session.recipient_id = r.id
   WHERE r.client_id = NEW.client_id
     AND public.normalize_phone_number(r.phone_number) = v_number
     AND r.id <> NEW.id
   GROUP BY session.channel
  ON CONFLICT (recipient_id, channel) DO NOTHING;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.recipients_copy_channel_state_trg() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER trg_recipients_copy_channel_state
AFTER INSERT OR UPDATE OF phone_number ON public.recipients
FOR EACH ROW
EXECUTE FUNCTION public.recipients_copy_channel_state_trg();

-- The same number can have a client-wide row and one per sender: consent and reply windows reach them all.
-- Full current definitions, so the deploy screen can read them.
CREATE OR REPLACE FUNCTION public.set_recipient_opt_out(p_recipient_id uuid, p_channel text, p_opted_out boolean)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_language TEXT;
BEGIN
  IF p_recipient_id IS NULL THEN
    RAISE EXCEPTION 'recipient_id_missing';
  END IF;
  IF p_channel IS NULL OR btrim(p_channel) = '' THEN
    RAISE EXCEPTION 'channel_missing';
  END IF;

  SELECT NULLIF(preferred_language, '') INTO v_language
  FROM public.recipients
  WHERE id = p_recipient_id;

  v_language := COALESCE(v_language, 'en');

  PERFORM 1
     FROM public.recipients target
     JOIN public.recipients same_number
       ON same_number.client_id = target.client_id
      AND public.normalize_phone_number(same_number.phone_number) = public.normalize_phone_number(target.phone_number)
    WHERE target.id = p_recipient_id
    ORDER BY same_number.id
      FOR NO KEY UPDATE OF same_number;

  INSERT INTO public.recipient_preferences (
    recipient_id,
    channel,
    is_primary,
    language,
    quiet_hours_enabled,
    opted_out,
    opted_out_at,
    created_at,
    updated_at
  )
  VALUES (
    p_recipient_id,
    lower(btrim(p_channel)),
    FALSE,
    v_language,
    FALSE,
    COALESCE(p_opted_out, FALSE),
    CASE WHEN COALESCE(p_opted_out, FALSE) THEN now() ELSE NULL END,
    now(),
    now()
  )
  ON CONFLICT (recipient_id, channel)
  DO UPDATE SET
    opted_out = EXCLUDED.opted_out,
    opted_out_at = CASE WHEN EXCLUDED.opted_out THEN now() ELSE NULL END,
    updated_at = now();

  -- The same number can have a client-wide row and one per sender.
  INSERT INTO public.recipient_preferences (recipient_id, channel, is_primary, language, opted_out, opted_out_at)
  SELECT same_number.id, lower(btrim(p_channel)), FALSE, v_language, COALESCE(p_opted_out, FALSE),
         CASE WHEN COALESCE(p_opted_out, FALSE) THEN now() END
    FROM public.recipients target
    JOIN public.recipients same_number
      ON same_number.client_id = target.client_id
     AND public.normalize_phone_number(same_number.phone_number) = public.normalize_phone_number(target.phone_number)
     AND same_number.id <> target.id
   WHERE target.id = p_recipient_id
  ON CONFLICT (recipient_id, channel) DO UPDATE
  SET opted_out = EXCLUDED.opted_out, opted_out_at = EXCLUDED.opted_out_at, updated_at = now();
END;
$function$;

CREATE OR REPLACE FUNCTION public.touch_recipient_channel_session(p_recipient_id uuid, p_channel text, p_last_inbound_at timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_channel TEXT := lower(trim(p_channel));
  v_inbound TIMESTAMPTZ := COALESCE(p_last_inbound_at, v_now);
BEGIN
  IF p_recipient_id IS NULL THEN
    RAISE EXCEPTION 'recipient_id_missing';
  END IF;
  IF v_channel IS NULL OR v_channel = '' THEN
    RAISE EXCEPTION 'channel_missing';
  END IF;

  INSERT INTO public.recipient_channel_sessions (
    recipient_id,
    channel,
    last_inbound_at,
    created_at,
    updated_at
  )
  VALUES (
    p_recipient_id,
    v_channel,
    v_inbound,
    v_now,
    v_now
  )
  ON CONFLICT (recipient_id, channel) DO UPDATE
  SET last_inbound_at = GREATEST(
        COALESCE(public.recipient_channel_sessions.last_inbound_at, '-infinity'::timestamptz),
        EXCLUDED.last_inbound_at
      ),
      updated_at = v_now;

  -- The same number can have a client-wide row and one per sender.
  INSERT INTO public.recipient_channel_sessions (recipient_id, channel, last_inbound_at, created_at, updated_at)
  SELECT same_number.id, v_channel, v_inbound, v_now, v_now
    FROM public.recipients target
    JOIN public.recipients same_number
      ON same_number.client_id = target.client_id
     AND public.normalize_phone_number(same_number.phone_number) = public.normalize_phone_number(target.phone_number)
     AND same_number.id <> target.id
   WHERE target.id = p_recipient_id
  ON CONFLICT (recipient_id, channel) DO UPDATE
  SET last_inbound_at = GREATEST(
        COALESCE(public.recipient_channel_sessions.last_inbound_at, '-infinity'::timestamptz),
        EXCLUDED.last_inbound_at
      ),
      updated_at = v_now;
END;
$function$;

-- Messages and searches by number reach every row for it. The oldest row keeps an open reply session.
CREATE OR REPLACE FUNCTION public.enqueue_comms_whatsapp(p_auth_config_id uuid, p_recipient text, p_message_text text, p_correlation_id uuid DEFAULT NULL::uuid, p_shipment_id uuid DEFAULT NULL::uuid, p_context jsonb DEFAULT '{}'::jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_provider_id UUID;
    v_api_key TEXT;
    v_auth_credentials JSONB := NULL;
    v_base_url TEXT;
    v_defaults JSONB;
    v_messaging_product TEXT;
    v_whatsapp JSONB;
    v_messages_path TEXT;
    v_api_key_header TEXT;
    v_headers_template JSONB;
    v_body_template JSONB;
    v_headers JSONB;
    v_body JSONB;
    v_url TEXT;
    v_outbound_call_id UUID;
    v_render_context JSONB;

    -- Compliance policy (resolved via ladder using resolve_settings)
    v_compliance JSONB;
    v_scope_type TEXT := 'global';
    v_scope_id UUID := NULL;
    v_enforce_text_session BOOLEAN := TRUE;
    v_session_window_seconds INT;
    v_allow_webhook_session_evidence BOOLEAN := TRUE;
    v_allowed_sources JSONB;
    v_source TEXT;
    v_allow_outside_session BOOLEAN := FALSE;
    v_webhook_id UUID := NULL;
    v_webhook_created_at TIMESTAMPTZ := NULL;
    v_recipient_id UUID := NULL;
    v_client_id UUID := NULL;
    v_org_id UUID := NULL;
    v_last_inbound TIMESTAMPTZ := NULL;
    v_recipient_norm TEXT := public.normalize_phone_number(p_recipient);

    v_auth JSONB := '{}'::jsonb;
    v_operation_template_id UUID := NULL;
BEGIN
    IF p_auth_config_id IS NULL THEN
        RAISE EXCEPTION 'auth_config_missing';
    END IF;
    IF p_recipient IS NULL OR btrim(p_recipient) = '' THEN
        RAISE EXCEPTION 'recipient_missing';
    END IF;
    IF p_message_text IS NULL THEN
        RAISE EXCEPTION 'message_missing';
    END IF;

    -- Enrich context with shipment-derived client/recipient + org when available.
    IF p_shipment_id IS NOT NULL THEN
      SELECT s.client_id, s.recipient_id
        INTO v_client_id, v_recipient_id
        FROM public.shipments s
       WHERE s.id = p_shipment_id;
    END IF;

    BEGIN
      v_client_id := COALESCE(v_client_id, NULLIF(p_context->>'client_id', '')::UUID);
    EXCEPTION
      WHEN others THEN
        v_client_id := v_client_id;
    END;

    BEGIN
      v_recipient_id := COALESCE(v_recipient_id, NULLIF(p_context->>'recipient_id', '')::UUID);
    EXCEPTION
      WHEN others THEN
        v_recipient_id := v_recipient_id;
    END;

    BEGIN
      v_org_id := NULLIF(p_context->>'organization_id', '')::UUID;
    EXCEPTION
      WHEN others THEN
        v_org_id := NULL;
    END;
    IF v_org_id IS NULL AND v_client_id IS NOT NULL THEN
      SELECT organization_id
        INTO v_org_id
        FROM public.clients
       WHERE id = v_client_id;
    END IF;

    -- Select best available scope, then resolve policy via ladder.
    BEGIN
      v_scope_id := NULLIF(p_context->>'webhook_source_id', '')::UUID;
      IF v_scope_id IS NOT NULL THEN
        v_scope_type := 'source';
      END IF;
    EXCEPTION
      WHEN others THEN
        v_scope_id := NULL;
    END;

    IF v_scope_id IS NULL THEN
      BEGIN
        v_scope_id := NULLIF(p_context->>'sender_id', '')::UUID;
        IF v_scope_id IS NOT NULL THEN
          v_scope_type := 'sender';
        END IF;
      EXCEPTION
        WHEN others THEN
          v_scope_id := NULL;
      END;
    END IF;

    IF v_scope_id IS NULL AND v_client_id IS NOT NULL THEN
      v_scope_type := 'client';
      v_scope_id := v_client_id;
    END IF;

    IF v_scope_id IS NULL AND v_org_id IS NOT NULL THEN
      v_scope_type := 'tenant';
      v_scope_id := v_org_id;
    END IF;

    v_compliance := public.resolve_settings('whatsapp_compliance_policy', v_scope_type, v_scope_id);
    IF v_compliance IS NULL THEN
      v_compliance := public.resolve_settings('whatsapp_compliance_policy', 'global', NULL);
    END IF;

    IF v_compliance IS NULL THEN
      RAISE EXCEPTION 'whatsapp_compliance_policy_missing';
    END IF;

    v_enforce_text_session := COALESCE(NULLIF(v_compliance->>'enforce_text_session', '')::BOOLEAN, TRUE);
    v_session_window_seconds := NULLIF(v_compliance->>'session_window_seconds', '')::INT;
    v_allow_webhook_session_evidence := COALESCE(NULLIF(v_compliance->>'allow_webhook_session_evidence', '')::BOOLEAN, TRUE);
    IF v_session_window_seconds IS NULL OR v_session_window_seconds <= 0 THEN
      RAISE EXCEPTION 'whatsapp_compliance_policy_invalid_session_window';
    END IF;

    v_allowed_sources := COALESCE(v_compliance->'allow_freeform_outside_session_sources', '[]'::jsonb);
    v_source := NULLIF(p_context->>'source', '');
    IF v_source IS NOT NULL THEN
      v_allow_outside_session := EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(v_allowed_sources) AS s(val)
        WHERE lower(s.val) = lower(v_source)
      );
    END IF;

    -- Enforce session window for freeform-text sends unless explicitly allowed by policy.
    IF v_enforce_text_session AND NOT v_allow_outside_session THEN
      BEGIN
        v_webhook_id := NULLIF(p_context->>'webhook_id', '')::UUID;
      EXCEPTION
        WHEN others THEN
          v_webhook_id := NULL;
      END;

      BEGIN
        v_recipient_id := COALESCE(v_recipient_id, NULLIF(p_context->>'recipient_id', '')::UUID);
      EXCEPTION
        WHEN others THEN
          v_recipient_id := v_recipient_id;
      END;

      IF v_recipient_id IS NULL AND v_client_id IS NULL THEN
        BEGIN
          v_client_id := NULLIF(p_context->>'client_id', '')::UUID;
        EXCEPTION
          WHEN others THEN
            v_client_id := NULL;
        END;
      END IF;

      IF v_recipient_id IS NULL AND v_client_id IS NOT NULL AND v_recipient_norm IS NOT NULL THEN
        SELECT id
          INTO v_recipient_id
          FROM public.recipients
         WHERE client_id = v_client_id
           AND public.normalize_phone_number(phone_number) = v_recipient_norm
         ORDER BY created_at DESC
         LIMIT 1;
      END IF;

      IF v_recipient_id IS NULL THEN
        IF v_allow_webhook_session_evidence AND v_webhook_id IS NOT NULL THEN
          SELECT created_at
            INTO v_webhook_created_at
            FROM public.webhook_inbox
           WHERE id = v_webhook_id;

          IF v_webhook_created_at IS NULL THEN
            RAISE EXCEPTION 'whatsapp_session_missing';
          END IF;

          IF v_webhook_created_at < (now() - make_interval(secs => v_session_window_seconds)) THEN
            RAISE EXCEPTION 'whatsapp_session_expired_template_required';
          END IF;
        ELSE
          RAISE EXCEPTION 'whatsapp_compliance_recipient_unresolved';
        END IF;
      END IF;

      IF v_recipient_id IS NOT NULL THEN
        SELECT last_inbound_at
          INTO v_last_inbound
          FROM public.recipient_channel_sessions
         WHERE recipient_id = v_recipient_id
           AND channel = 'whatsapp'
         LIMIT 1;

        IF v_last_inbound IS NULL THEN
          RAISE EXCEPTION 'whatsapp_session_missing';
        END IF;

        IF v_last_inbound < (now() - make_interval(secs => v_session_window_seconds)) THEN
          RAISE EXCEPTION 'whatsapp_session_expired_template_required';
        END IF;
      END IF;
    END IF;

    -- Resolve provider + validate api_key presence (do not persist it in outbound_calls).
    -- Use the Vault-backed credential resolver (with legacy fallback handled in the resolver itself).
    SELECT pac.provider_id, public.get_provider_auth_credentials(pac.id)
      INTO v_provider_id, v_auth_credentials
      FROM public.provider_auth_configs pac
     WHERE pac.id = p_auth_config_id;

    v_api_key := NULLIF(COALESCE(v_auth_credentials->>'api_key', v_auth_credentials->>'value'), '');

    IF v_provider_id IS NULL THEN
        RAISE EXCEPTION 'provider_missing_for_auth_config';
    END IF;
    IF v_api_key IS NULL THEN
        RAISE EXCEPTION 'api_key_missing';
    END IF;

    -- Attach an operation_template_id to the job context when possible so that outbound
    -- response processing can reuse the canonical response mapping (no hardcoded parsing).
    BEGIN
      v_operation_template_id := NULLIF(p_context->>'operation_template_id', '')::UUID;
    EXCEPTION
      WHEN others THEN
        v_operation_template_id := NULL;
    END;

    IF v_operation_template_id IS NULL THEN
      SELECT ot.id
        INTO v_operation_template_id
        FROM public.operation_templates ot
       WHERE ot.provider_id = v_provider_id
         AND ot.call_type = 'comms_whatsapp'
       ORDER BY ot.updated_at DESC
       LIMIT 1;
    END IF;

    SELECT COALESCE(metadata->>'base_url', metadata->>'baseUrl')
      INTO v_base_url
      FROM public.providers
     WHERE id = v_provider_id;

    IF v_base_url IS NULL THEN
        RAISE EXCEPTION 'base_url_missing';
    END IF;

    SELECT cached_value
      INTO v_defaults
      FROM public.settings
     WHERE category = 'provider_defaults'
       AND scope_type = 'resource'
       AND scope_id = v_provider_id
     ORDER BY last_updated DESC NULLS LAST
     LIMIT 1;

    v_defaults := COALESCE(v_defaults, '{}'::jsonb);
    v_messaging_product := NULLIF(COALESCE(v_defaults->>'messaging_product', v_defaults->>'messagingProduct'), '');
    IF v_messaging_product IS NULL THEN
        RAISE EXCEPTION 'messaging_product_missing';
    END IF;

    v_whatsapp := COALESCE(v_defaults->'whatsapp', '{}'::jsonb);
    v_messages_path := NULLIF(COALESCE(v_whatsapp->>'messages_path', v_whatsapp->>'messagesPath'), '');
    v_api_key_header := NULLIF(COALESCE(v_whatsapp->>'api_key_header', v_whatsapp->>'apiKeyHeader'), '');
    v_headers_template := COALESCE(v_whatsapp->'headers_template', v_whatsapp->'headersTemplate');
    v_body_template := COALESCE(v_whatsapp->'text_body_template', v_whatsapp->'textBodyTemplate');

    IF v_messages_path IS NULL THEN
        RAISE EXCEPTION 'whatsapp_messages_path_missing';
    END IF;
    IF v_api_key_header IS NULL THEN
        RAISE EXCEPTION 'whatsapp_api_key_header_missing';
    END IF;
    IF v_headers_template IS NULL OR jsonb_typeof(v_headers_template) <> 'object' THEN
        RAISE EXCEPTION 'whatsapp_headers_template_missing';
    END IF;
    IF v_body_template IS NULL OR jsonb_typeof(v_body_template) <> 'object' THEN
        RAISE EXCEPTION 'whatsapp_text_body_template_missing';
    END IF;

    v_url := regexp_replace(v_base_url, '/+$', '') || '/' || regexp_replace(v_messages_path, '^/+', '');

    v_render_context := jsonb_strip_nulls(jsonb_build_object(
        'recipient', v_recipient_norm,
        'message_text', p_message_text,
        'messaging_product', v_messaging_product
    ));

    v_headers := public.render_template(v_headers_template, v_render_context);
    v_body := public.render_template(v_body_template, v_render_context);

    -- Dispatch-time auth injection (no secrets stored in outbound_calls).
    v_auth := jsonb_build_object(
      'mode', 'api_key_header',
      'auth_type', 'api_key',
      'auth_config_id', p_auth_config_id,
      'header', v_api_key_header,
      'credential_key', 'api_key'
    );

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
        shipment_id,
        correlation_id,
        context
    )
    VALUES (
        'comms_whatsapp',
        'provider',
        v_provider_id,
        'POST',
        v_url,
        COALESCE(v_headers, '{}'::jsonb),
        COALESCE(v_body, '{}'::jsonb),
        100,
        2,
        p_shipment_id,
        p_correlation_id,
        jsonb_strip_nulls(COALESCE(p_context, '{}'::jsonb) || jsonb_build_object('auth', v_auth, 'operation_template_id', v_operation_template_id))
    )
    RETURNING id INTO v_outbound_call_id;

    RETURN v_outbound_call_id;
END;
$function$;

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
    END IF;

    -- Record WhatsApp session start/refresh for compliance (inbound message opens a window).
    IF v_recipient_id IS NOT NULL THEN
      PERFORM public.touch_recipient_channel_session(v_recipient_id, 'whatsapp', v_inbound_at);
    END IF;

    IF v_recipient_id IS NOT NULL THEN
        SELECT opted_out
          INTO v_is_opted_out
          FROM public.recipient_preferences
         WHERE recipient_id = v_recipient_id
           AND channel = 'whatsapp'
         ORDER BY updated_at DESC NULLS LAST
         LIMIT 1;
        v_is_opted_out := COALESCE(v_is_opted_out, FALSE);
    END IF;

    -- Check for an active disambiguation session first (two-way).
    IF v_client_id IS NOT NULL AND v_recipient_id IS NOT NULL THEN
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
      v_match_text := trim(both ' ' FROM (v_reply_text || ' ' || v_reply_payload));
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

    IF v_template IS NULL THEN
        RETURN jsonb_strip_nulls(jsonb_build_object(
            'status', 'skipped',
            'reason', 'template_missing',
            'intent', v_intent,
            'policy_scope', v_policy_scope_type
        ));
    END IF;

    -- Apply opt-out action if policy intent requires it.
    IF v_opt_out AND v_recipient_id IS NOT NULL THEN
        PERFORM public.set_recipient_opt_out(v_recipient_id, 'whatsapp', TRUE);
        v_is_opted_out := TRUE;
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

CREATE OR REPLACE FUNCTION public.ui_search_shipment_identifier_ids_v1(p_queries text[])
 RETURNS uuid[]
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_can_read_audit_log BOOLEAN := FALSE;
  v_can_read_requests BOOLEAN := FALSE;
  v_has_uuid_query BOOLEAN := FALSE;
  v_ids UUID[] := ARRAY[]::uuid[];
  v_correlation_ids UUID[] := ARRAY[]::uuid[];
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'ui_search_shipment_identifier_ids_v1 requires authenticated user';
  END IF;

  IF COALESCE(array_length(p_queries, 1), 0) = 0 THEN
    RETURN ARRAY[]::uuid[];
  END IF;

  IF v_scope_type = 'tenant' AND v_scope_id IS NULL THEN
    v_scope_id := public.current_user_org_id();
  END IF;

  PERFORM public.assert_capability_v1('shipments.read', v_scope_type, v_scope_id);
  v_can_read_audit_log := public.user_has_capability_v1('audit_log.read', v_scope_type, v_scope_id);
  v_can_read_requests := public.user_has_capability_v1('requests.read', v_scope_type, v_scope_id);

  SELECT EXISTS (
    SELECT 1
      FROM unnest(COALESCE(p_queries, ARRAY[]::TEXT[])) AS query_text
     WHERE btrim(query_text) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  )
    INTO v_has_uuid_query;

  WITH normalized_queries AS (
    SELECT DISTINCT
      btrim(query_text) AS raw_query,
      upper(NULLIF(btrim(query_text), '')) AS reference_upper,
      public.normalize_phone_number(query_text) AS phone_normalized,
      CASE
        WHEN btrim(query_text) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          THEN btrim(query_text)::uuid
        ELSE NULL::uuid
      END AS query_uuid
    FROM unnest(COALESCE(p_queries, ARRAY[]::TEXT[])) AS query_text
    WHERE NULLIF(btrim(query_text), '') IS NOT NULL
  ),
  visible_shipments AS (
    SELECT
      s.id,
      s.organization_id,
      s.client_id,
      s.sender_id,
      s.recipient_id,
      s.tracking_upper,
      upper(NULLIF(btrim(s.client_reference_number), '')) AS client_reference_upper,
      upper(NULLIF(btrim(s.carrier_reference_number), '')) AS carrier_reference_upper,
      upper(NULLIF(btrim(s.lmd_system_reference), '')) AS lmd_reference_upper
    FROM public.shipments s
    WHERE public.is_platform_user()
       OR (
         v_scope_type = 'tenant'
         AND s.organization_id = v_scope_id
       )
       OR (
         v_scope_type = 'client'
         AND s.client_id = v_scope_id
       )
       OR (
         v_scope_type = 'sender'
         AND s.sender_id = v_scope_id
       )
  ),
  matched_shipments AS (
    SELECT DISTINCT vs.id
    FROM visible_shipments vs
    JOIN normalized_queries nq
      ON (
        (nq.query_uuid IS NOT NULL AND vs.id = nq.query_uuid)
        OR (nq.reference_upper IS NOT NULL AND vs.tracking_upper = nq.reference_upper)
        OR (nq.reference_upper IS NOT NULL AND vs.client_reference_upper = nq.reference_upper)
        OR (nq.reference_upper IS NOT NULL AND vs.carrier_reference_upper = nq.reference_upper)
        OR (nq.reference_upper IS NOT NULL AND vs.lmd_reference_upper = nq.reference_upper)
      )

    UNION

    SELECT DISTINCT vs.id
    FROM visible_shipments vs
    JOIN public.shipment_reference_numbers srn
      ON srn.shipment_id = vs.id
     AND srn.client_id = vs.client_id
    JOIN normalized_queries nq
      ON nq.reference_upper IS NOT NULL
     AND srn.reference_value_upper = nq.reference_upper

    UNION

    SELECT DISTINCT vs.id
    FROM visible_shipments vs
    JOIN public.recipients r
      ON r.id = vs.recipient_id
     AND r.client_id = vs.client_id
    JOIN normalized_queries nq
      ON nq.phone_normalized IS NOT NULL
     AND public.normalize_phone_number(r.phone_number) = nq.phone_normalized
  )
  SELECT COALESCE(array_agg(matched_shipments.id ORDER BY matched_shipments.id), ARRAY[]::uuid[])
    INTO v_ids
    FROM matched_shipments;

  -- PL/pgSQL prepares statements lazily. Returning here keeps the correlation
  -- statement and its relation locks entirely off the non-UUID execution path.
  IF NOT v_has_uuid_query THEN
    RETURN COALESCE(v_ids, ARRAY[]::uuid[]);
  END IF;

  WITH normalized_queries AS (
    SELECT DISTINCT btrim(query_text)::uuid AS query_uuid
    FROM unnest(COALESCE(p_queries, ARRAY[]::TEXT[])) AS query_text
    WHERE btrim(query_text) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ),
  visible_shipments AS (
    SELECT
      s.id,
      s.organization_id
    FROM public.shipments s
    WHERE public.is_platform_user()
       OR (
         v_scope_type = 'tenant'
         AND s.organization_id = v_scope_id
       )
       OR (
         v_scope_type = 'client'
         AND s.client_id = v_scope_id
       )
       OR (
         v_scope_type = 'sender'
         AND s.sender_id = v_scope_id
       )
  ),
  matched_correlations AS (
    SELECT DISTINCT vs.id
    FROM visible_shipments vs
    JOIN normalized_queries nq ON TRUE
    JOIN public.workflow_runs wr
      ON (v_can_read_audit_log OR v_can_read_requests)
     AND wr.triggered_by_request_id = nq.query_uuid
     AND (
       wr.context->>'shipment_id' = vs.id::text
       OR wr.context->'shipment'->>'id' = vs.id::text
       OR wr.context->'transformed_payload'->>'shipment_id' = vs.id::text
     )

    UNION

    SELECT DISTINCT vs.id
    FROM visible_shipments vs
    JOIN normalized_queries nq ON TRUE
    JOIN public.decision_log dl
      ON v_can_read_audit_log
     AND dl.organization_id = vs.organization_id
     AND dl.correlation_id = nq.query_uuid
     AND (
       (dl.resource_type = 'shipment' AND dl.resource_id = vs.id)
       OR EXISTS (
         SELECT 1
         FROM public.workflow_runs wr
         WHERE wr.triggered_by_request_id = dl.correlation_id
           AND (
             wr.context->>'shipment_id' = vs.id::text
             OR wr.context->'shipment'->>'id' = vs.id::text
             OR wr.context->'transformed_payload'->>'shipment_id' = vs.id::text
           )
       )
     )

    UNION

    SELECT DISTINCT vs.id
    FROM visible_shipments vs
    JOIN normalized_queries nq ON TRUE
    JOIN public.domain_events de
      ON v_can_read_requests
     AND de.organization_id = vs.organization_id
     AND de.correlation_id = nq.query_uuid
     AND de.resource_type = 'shipment'
     AND de.resource_id = vs.id

    UNION

    SELECT DISTINCT vs.id
    FROM visible_shipments vs
    JOIN normalized_queries nq ON TRUE
    JOIN public.outbound_calls oc
      ON (v_can_read_audit_log OR v_can_read_requests)
     AND oc.correlation_id = nq.query_uuid
     AND oc.shipment_id = vs.id
  )
  SELECT COALESCE(array_agg(matched_correlations.id ORDER BY matched_correlations.id), ARRAY[]::uuid[])
    INTO v_correlation_ids
    FROM matched_correlations;

  SELECT COALESCE(array_agg(DISTINCT matched_id ORDER BY matched_id), ARRAY[]::uuid[])
    INTO v_ids
    FROM unnest(
      COALESCE(v_ids, ARRAY[]::uuid[])
      || COALESCE(v_correlation_ids, ARRAY[]::uuid[])
    ) AS matched_id;

  RETURN COALESCE(v_ids, ARRAY[]::uuid[]);
END;
$function$;

-- Client-wide intake that compares phone_number itself keeps to client-wide recipients.
CREATE OR REPLACE FUNCTION workflow_handlers.execute_logistics_customer_migration_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_import_job_id UUID;
  v_runtime_run public.workflow_runs%ROWTYPE;
  v_runtime_step public.workflow_run_steps%ROWTYPE;
  v_engine_lineage_ok BOOLEAN := FALSE;
  v_request public.logistics_migration_requests%ROWTYPE;
  v_job public.import_jobs%ROWTYPE;
  v_source public.logistics_migration_sources%ROWTYPE;
  v_profile public.logistics_migration_profiles%ROWTYPE;
  v_plugin public.integration_plugins%ROWTYPE;
  v_version public.integration_plugin_versions%ROWTYPE;
  v_binding public.integration_plugin_bindings%ROWTYPE;
  v_readiness JSONB;
  v_payload JSONB := COALESCE(p_operation_result->'payload', '{}'::jsonb);
  v_dry_run BOOLEAN := COALESCE((p_operation_result->>'dry_run')::BOOLEAN, FALSE);
  v_mode TEXT := CASE WHEN COALESCE((p_operation_result->>'dry_run')::BOOLEAN, FALSE) THEN 'dry_run' ELSE 'execute' END;
  v_max_recipients INT;
  v_max_payload_bytes INT;
  v_payload_bytes INT;
  v_expected_run_id UUID;
  v_profile_contract JSONB;
  v_config_hash TEXT;
  v_payload_hash TEXT;
  v_mapped JSONB;
  v_validation JSONB;
  v_validation_errors JSONB := '[]'::jsonb;
  v_client JSONB;
  v_recipients JSONB;
  v_recipient JSONB;
  v_recipient_index INT;
  v_recipient_count INT := 0;
  v_client_result JSONB;
  v_recipient_result JSONB;
  v_imported_client_id UUID;
  v_imported_recipient_id UUID;
  v_imported_recipient_ids JSONB := '[]'::jsonb;
  v_item_id UUID;
  v_item_ids JSONB := '[]'::jsonb;
  v_seen_external_ids TEXT[] := ARRAY[]::TEXT[];
  v_seen_phone_numbers TEXT[] := ARRAY[]::TEXT[];
  v_external_id TEXT;
  v_phone_number TEXT;
  v_redaction_summary JSONB;
  v_result_summary JSONB;
  v_decision_id UUID := gen_random_uuid();
  v_response workflow_handler_response;
  v_error_state TEXT;
BEGIN
  IF p_run.id IS NULL
     OR p_step.id IS NULL
     OR COALESCE(NULLIF(current_setting('masarx.workflow_engine', TRUE), ''), '0') <> '1'
     OR COALESCE(NULLIF(current_setting('app.workflow_run_id', TRUE), ''), '') <> p_run.id::TEXT
     OR COALESCE(NULLIF(current_setting('app.workflow_run_step_id', TRUE), ''), '') <> p_step.id::TEXT
     OR COALESCE(NULLIF(current_setting('masarx.workflow_run_step_id', TRUE), ''), '') <> p_step.id::TEXT
  THEN
    v_response.status := 'failed';
    v_response.operation_result := jsonb_build_object(
      'error', jsonb_build_object('code', 'workflow_engine_context_required')
    );
    v_response.context_patch := '{}'::jsonb;
    v_response.last_error := 'workflow_engine_context_required';
    RETURN v_response;
  END IF;

  SELECT *
    INTO v_runtime_run
    FROM public.workflow_runs
   WHERE id = p_run.id;

  SELECT *
    INTO v_runtime_step
    FROM public.workflow_run_steps
   WHERE id = p_step.id
     AND workflow_run_id = p_run.id;

  SELECT EXISTS (
    SELECT 1
      FROM public.workflow_templates wt
      JOIN public.workflow_template_steps wts
        ON wts.workflow_template_id = wt.id
     WHERE wt.id = v_runtime_run.workflow_template_id
       AND wt.name = 'customer_logistics_migration_v1'
       AND wt.status = 'active'
       AND wts.id = v_runtime_step.workflow_template_step_id
       AND wts.sequence_order = 1
       AND wts.handler_key = 'logistics_customer_migration'
       AND wts.enabled IS TRUE
       AND v_runtime_run.workflow_status = 'in_progress'
       AND v_runtime_run.current_step_id = v_runtime_step.workflow_template_step_id
       AND v_runtime_step.step_status = 'in_progress'
       AND v_runtime_step.handler_key = 'logistics_customer_migration'
       AND v_runtime_step.operation_started_at IS NOT NULL
  )
    INTO v_engine_lineage_ok;

  IF v_runtime_run.id IS NULL
     OR v_runtime_step.id IS NULL
     OR v_engine_lineage_ok IS NOT TRUE
     OR NULLIF(v_runtime_run.context->>'import_job_id', '') IS NULL
  THEN
    v_response.status := 'failed';
    v_response.operation_result := jsonb_build_object(
      'error', jsonb_build_object('code', 'workflow_engine_lineage_mismatch')
    );
    v_response.context_patch := '{}'::jsonb;
    v_response.last_error := 'workflow_engine_lineage_mismatch';
    RETURN v_response;
  END IF;

  v_import_job_id := NULLIF(v_runtime_run.context->>'import_job_id', '')::UUID;

  IF v_import_job_id IS NULL THEN
    RAISE EXCEPTION 'execute_logistics_customer_migration_v1 requires import_job_id';
  END IF;

  SELECT * INTO v_request
    FROM public.logistics_migration_requests
   WHERE import_job_id = v_import_job_id
   FOR UPDATE;
  SELECT * INTO v_job FROM public.import_jobs WHERE id = v_import_job_id FOR UPDATE;

  IF v_request.import_job_id IS NULL OR v_job.id IS NULL THEN
    RAISE EXCEPTION 'customer migration import job % not found', v_import_job_id;
  END IF;

  SELECT * INTO v_source FROM public.logistics_migration_sources WHERE id = v_request.source_id;
  SELECT * INTO v_profile FROM public.logistics_migration_profiles WHERE id = v_request.profile_id;
  SELECT * INTO v_plugin FROM public.integration_plugins WHERE id = v_request.plugin_id;
  SELECT * INTO v_version FROM public.integration_plugin_versions WHERE id = v_request.plugin_version_id;
  SELECT * INTO v_binding FROM public.integration_plugin_bindings WHERE id = v_request.plugin_binding_id;

  v_expected_run_id := CASE
    WHEN v_dry_run THEN v_request.preview_workflow_run_id
    ELSE v_request.execution_workflow_run_id
  END;

  IF v_source.id IS NULL
     OR v_profile.id IS NULL
     OR v_plugin.id IS NULL
     OR v_version.id IS NULL
     OR v_binding.id IS NULL
     OR v_job.organization_id IS DISTINCT FROM v_request.organization_id
     OR v_job.kind IS DISTINCT FROM 'client_customer_migration'
     OR v_job.source IS DISTINCT FROM 'manual'
     OR v_job.status IS DISTINCT FROM 'queued'
     OR v_source.organization_id IS DISTINCT FROM v_request.organization_id
     OR v_source.status IS DISTINCT FROM 'active'
     OR v_source.plugin_key IS DISTINCT FROM 'customer-logistics-migration'
     OR v_profile.organization_id IS DISTINCT FROM v_request.organization_id
     OR v_profile.source_id IS DISTINCT FROM v_source.id
     OR v_profile.status IS DISTINCT FROM 'active'
     OR v_profile.target_entity IS DISTINCT FROM 'client_customer'
     OR v_source.plugin_id IS DISTINCT FROM v_plugin.id
     OR v_source.plugin_binding_id IS DISTINCT FROM v_binding.id
     OR v_plugin.organization_id IS DISTINCT FROM v_request.organization_id
     OR v_plugin.plugin_key IS DISTINCT FROM 'customer-logistics-migration'
     OR v_plugin.plugin_kind IS DISTINCT FROM 'api'
     OR v_plugin.status IS DISTINCT FROM 'active'
     OR v_plugin.active_version_id IS DISTINCT FROM v_version.id
     OR v_version.plugin_id IS DISTINCT FROM v_plugin.id
     OR v_version.status IS DISTINCT FROM 'active'
     OR COALESCE((v_version.validation_summary->>'ok')::BOOLEAN, FALSE) IS NOT TRUE
     OR v_binding.plugin_version_id IS DISTINCT FROM v_version.id
     OR v_binding.organization_id IS DISTINCT FROM v_request.organization_id
     OR lower(v_binding.scope_type) IS DISTINCT FROM 'tenant'
     OR v_binding.scope_id IS DISTINCT FROM v_request.organization_id
     OR v_binding.binding_type IS DISTINCT FROM 'api_route'
     OR v_binding.enabled IS NOT TRUE
     OR v_runtime_run.entry_point IS DISTINCT FROM 'manual'
     OR COALESCE(v_runtime_run.context->>'trigger_source', '') <> 'manual'
     OR COALESCE(v_runtime_run.context->>'source_id', '') <> v_request.source_id::TEXT
     OR COALESCE(v_runtime_run.context->>'profile_id', '') <> v_request.profile_id::TEXT
     OR COALESCE(v_runtime_run.context->>'plugin_id', '') <> v_request.plugin_id::TEXT
     OR COALESCE(v_runtime_run.context->>'plugin_version_id', '') <> v_request.plugin_version_id::TEXT
     OR COALESCE(v_runtime_run.context->>'plugin_binding_id', '') <> v_request.plugin_binding_id::TEXT
     OR COALESCE(v_runtime_run.context->>'profile_config_sha256', '') <> v_request.profile_config_sha256
     OR COALESCE(v_runtime_run.context->>'payload_sha256', '') <> v_request.payload_sha256
     OR COALESCE(v_runtime_run.context->>'external_batch_id', '') <> v_request.external_batch_id
     OR COALESCE(v_runtime_run.context->>'mode', '') <> v_mode
     OR COALESCE(v_runtime_run.context->>'contract', '') <> 'customer_logistics_migration_v1'
     OR v_expected_run_id IS DISTINCT FROM v_runtime_run.id
  THEN
    RAISE EXCEPTION 'customer migration canonical lineage mismatch';
  END IF;

  v_readiness := public.onboarding_integration_plugin_readiness_v1(
    'tenant',
    v_request.organization_id
  );
  IF NOT EXISTS (
    SELECT 1
      FROM jsonb_array_elements(
        COALESCE(v_readiness->'items', '[]'::jsonb)
      ) AS readiness_item(value)
     WHERE readiness_item.value->>'plugin_key' = 'customer-logistics-migration'
       AND readiness_item.value->>'status' = 'healthy'
       AND readiness_item.value->>'plugin_id' = v_plugin.id::TEXT
       AND readiness_item.value->>'effective_version_id' = v_version.id::TEXT
       AND readiness_item.value->>'active_version_id' = v_version.id::TEXT
  ) THEN
    RAISE EXCEPTION 'customer migration canonical onboarding readiness blocked';
  END IF;

  v_profile_contract := public.validate_logistics_customer_migration_profile_v1(
    v_profile.mapping_rules,
    v_profile.validation_rules
  );
  IF COALESCE((v_profile_contract->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
    RAISE EXCEPTION 'customer migration profile contract invalid';
  END IF;

  v_max_recipients := (v_profile.validation_rules#>>'{limits,max_recipients}')::INT;
  v_max_payload_bytes := (v_profile.validation_rules#>>'{limits,max_payload_bytes}')::INT;
  v_payload_bytes := octet_length(v_payload::TEXT);

  v_config_hash := public.integration_plugin_hash_payload_v1(jsonb_build_object(
    'source_id', v_source.id,
    'profile_id', v_profile.id,
    'plugin_id', v_plugin.id,
    'plugin_version_id', v_version.id,
    'mapping_rules', v_profile.mapping_rules,
    'validation_rules', v_profile.validation_rules
  ));
  v_payload_hash := public.integration_plugin_hash_payload_v1(v_payload);

  IF v_config_hash <> v_request.profile_config_sha256
     OR v_payload_hash <> v_request.payload_sha256
  THEN
    RAISE EXCEPTION 'customer migration execution identity mismatch';
  END IF;

  v_validation_errors := '[]'::jsonb;
  IF v_payload_bytes > v_max_payload_bytes THEN
    v_mapped := '{}'::jsonb;
    v_validation_errors := jsonb_build_array(jsonb_build_object(
      'path', '$',
      'code', 'max_payload_bytes',
      'maximum', v_max_payload_bytes,
      'actual', v_payload_bytes
    ));
  ELSE
    v_mapped := public.apply_logistics_customer_migration_profile_v1(
      v_payload,
      v_profile.mapping_rules,
      v_max_recipients
    );
  END IF;

  v_client := COALESCE(v_mapped->'client', '{}'::jsonb);
  v_recipients := COALESCE(v_mapped->'recipients', '[]'::jsonb);
  v_recipient_count := CASE WHEN jsonb_typeof(v_recipients) = 'array' THEN jsonb_array_length(v_recipients) ELSE 0 END;

  IF jsonb_array_length(v_validation_errors) = 0
     AND v_recipient_count > v_max_recipients
  THEN
    v_validation_errors := v_validation_errors || jsonb_build_array(jsonb_build_object(
      'path', '$.recipients',
      'code', 'max_items',
      'maximum', v_max_recipients,
      'actual', v_recipient_count
    ));
  END IF;

  IF jsonb_array_length(v_validation_errors) = 0 THEN
    v_validation := public.validate_logistics_customer_migration_mapped_v1(v_mapped, v_profile.validation_rules);
    v_validation_errors := COALESCE(v_validation->'errors', '[]'::jsonb);
  ELSE
    v_validation := jsonb_build_object('ok', FALSE, 'errors', v_validation_errors);
  END IF;

  IF lower(v_profile.validation_rules #>> '{conflict_policy,client_slug}') = 'fail'
     AND NULLIF(btrim(COALESCE(v_client->>'slug', '')), '') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM public.clients c
        WHERE c.organization_id = v_request.organization_id
          AND lower(c.slug) = lower(v_client->>'slug')
     )
  THEN
    v_validation_errors := v_validation_errors || jsonb_build_array(
      jsonb_build_object('path', '$.client.slug', 'code', 'target_conflict')
    );
  END IF;

  FOR v_recipient, v_recipient_index IN
    SELECT value, ordinality::INT FROM jsonb_array_elements(v_recipients) WITH ORDINALITY
  LOOP
    v_external_id := NULLIF(btrim(COALESCE(v_recipient->>'external_id', '')), '');
    v_phone_number := NULLIF(btrim(COALESCE(v_recipient->>'phone_number', '')), '');

    IF lower(v_profile.validation_rules #>> '{conflict_policy,recipient_external_id}') = 'fail'
       AND v_external_id IS NOT NULL
    THEN
      IF v_external_id = ANY(v_seen_external_ids)
         OR EXISTS (
           SELECT 1 FROM public.recipients r
            WHERE r.organization_id = v_request.organization_id
              AND r.external_id = v_external_id
         )
      THEN
        v_validation_errors := v_validation_errors || jsonb_build_array(
          jsonb_build_object('path', format('$.recipients[%s].external_id', v_recipient_index - 1), 'code', 'target_conflict')
        );
      ELSE
        v_seen_external_ids := array_append(v_seen_external_ids, v_external_id);
      END IF;
    END IF;

    IF lower(v_profile.validation_rules #>> '{conflict_policy,recipient_phone_number}') = 'fail'
       AND v_phone_number IS NOT NULL
    THEN
      IF v_phone_number = ANY(v_seen_phone_numbers)
         OR EXISTS (
           SELECT 1 FROM public.recipients r
            WHERE r.organization_id = v_request.organization_id
              AND r.phone_number = v_phone_number
              AND r.owner_sender_id IS NULL
         )
      THEN
        v_validation_errors := v_validation_errors || jsonb_build_array(
          jsonb_build_object('path', format('$.recipients[%s].phone_number', v_recipient_index - 1), 'code', 'target_conflict')
        );
      ELSE
        v_seen_phone_numbers := array_append(v_seen_phone_numbers, v_phone_number);
      END IF;
    END IF;
  END LOOP;

  v_validation := v_validation || jsonb_build_object(
    'ok', jsonb_array_length(v_validation_errors) = 0,
    'errors', v_validation_errors,
    'limits', jsonb_build_object(
      'max_recipients', v_max_recipients,
      'max_payload_bytes', v_max_payload_bytes,
      'payload_bytes', v_payload_bytes
    )
  );
  v_redaction_summary := jsonb_build_object(
    'secret_fields_redacted', CASE WHEN public.redact_sensitive_json(v_payload) IS DISTINCT FROM v_payload THEN 1 ELSE 0 END,
    'payload_sample', 'not_stored'
  );

  IF jsonb_array_length(v_validation_errors) > 0 THEN
    UPDATE public.import_jobs
       SET status = 'failed',
           started_at = COALESCE(started_at, now()),
           completed_at = now(),
           row_count = 1 + v_recipient_count,
           error_count = jsonb_array_length(v_validation_errors),
           error_summary = jsonb_build_object('code', 'validation_failed', 'errors', v_validation_errors),
           updated_at = now()
     WHERE id = v_import_job_id;

    UPDATE public.logistics_migration_requests
       SET decision_log_id = v_decision_id,
           validation_summary = v_validation,
           result_summary = jsonb_build_object('preview', v_dry_run, 'imported_clients', 0, 'imported_recipients', 0),
           redaction_summary = v_redaction_summary,
           updated_at = now()
     WHERE import_job_id = v_import_job_id;

    INSERT INTO public.decision_log (
      id, organization_id, decision_category, resource_type, resource_id,
      decision_point, decision_outcome, decision_inputs, decision_reason,
      performed_by_system, correlation_id, timestamp
    ) VALUES (
      v_decision_id, v_request.organization_id, 'imports.validate', 'import_job', v_import_job_id,
      'execute_logistics_customer_migration_v1', 'failed',
      jsonb_build_object('mode', v_mode, 'error_count', jsonb_array_length(v_validation_errors)),
      'Stored migration validation rules failed closed.', 'workflow_engine', p_run.id, now()
    );

    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      v_request.organization_id, 'import_job.failed', 'import_job', v_import_job_id,
      jsonb_build_object('mode', v_mode, 'code', 'validation_failed'), p_run.id, 'pending'
    );

    v_response.status := 'failed';
    v_response.operation_result := jsonb_build_object(
      'import_job_id', v_import_job_id,
      'mode', v_mode,
      'validation_summary', v_validation,
      'redaction_summary', v_redaction_summary,
      'error', jsonb_build_object('code', 'validation_failed')
    );
    v_response.context_patch := jsonb_build_object('import_job_id', v_import_job_id, 'mode', v_mode);
    v_response.last_error := 'validation_failed';
    RETURN v_response;
  END IF;

  INSERT INTO public.logistics_migration_items (
    import_job_id, organization_id, item_key, target_type, target_id,
    external_id, status, result_summary, raw_sha256
  ) VALUES (
    v_import_job_id, v_request.organization_id, 'client', 'client', NULL,
    NULLIF(v_client->>'slug', ''), CASE WHEN v_dry_run THEN 'would_create' ELSE 'created' END,
    jsonb_build_object('mapped', TRUE), public.integration_plugin_hash_payload_v1(v_client)
  )
  ON CONFLICT (import_job_id, item_key) DO UPDATE
     SET target_id = EXCLUDED.target_id,
         external_id = EXCLUDED.external_id,
         status = EXCLUDED.status,
         result_summary = EXCLUDED.result_summary,
         raw_sha256 = EXCLUDED.raw_sha256,
         updated_at = now()
  RETURNING id INTO v_item_id;
  v_item_ids := v_item_ids || jsonb_build_array(v_item_id);

  IF v_dry_run THEN
    FOR v_recipient, v_recipient_index IN
      SELECT value, ordinality::INT FROM jsonb_array_elements(v_recipients) WITH ORDINALITY
    LOOP
      INSERT INTO public.logistics_migration_items (
        import_job_id, organization_id, item_key, target_type, target_id,
        external_id, status, result_summary, raw_sha256
      ) VALUES (
        v_import_job_id, v_request.organization_id, format('recipient:%s', v_recipient_index),
        'recipient', NULL, NULLIF(v_recipient->>'external_id', ''), 'would_create',
        jsonb_build_object('mapped', TRUE), public.integration_plugin_hash_payload_v1(v_recipient)
      )
      ON CONFLICT (import_job_id, item_key) DO UPDATE
         SET target_id = NULL,
             external_id = EXCLUDED.external_id,
             status = 'would_create',
             result_summary = EXCLUDED.result_summary,
             raw_sha256 = EXCLUDED.raw_sha256,
             updated_at = now()
      RETURNING id INTO v_item_id;
      v_item_ids := v_item_ids || jsonb_build_array(v_item_id);
    END LOOP;

    v_result_summary := jsonb_build_object(
      'preview', TRUE,
      'would_create_clients', 1,
      'would_import_recipients', v_recipient_count
    );

    UPDATE public.import_jobs
       SET status = 'queued',
           row_count = 1 + v_recipient_count,
           error_count = 0,
           error_summary = '{}'::jsonb,
           updated_at = now()
     WHERE id = v_import_job_id;
  ELSE
    UPDATE public.import_jobs
       SET status = 'running',
           started_at = COALESCE(started_at, now()),
           completed_at = NULL,
           row_count = 1 + v_recipient_count,
           error_count = 0,
           error_summary = '{}'::jsonb,
           updated_at = now()
     WHERE id = v_import_job_id;

    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      v_request.organization_id, 'import_job.running', 'import_job', v_import_job_id,
      jsonb_build_object('kind', v_job.kind, 'source', v_job.source), p_run.id, 'pending'
    );

    v_client_result := public.client_create_v1(jsonb_strip_nulls(jsonb_build_object(
      'organization_id', v_request.organization_id,
      'name', v_client->>'name',
      'slug', v_client->>'slug',
      'sla_tier', NULLIF(v_client->>'sla_tier', ''),
      'settings_override', jsonb_build_object(
        'import_job_id', v_import_job_id,
        'migration_source_id', v_source.id,
        'migration_profile_id', v_profile.id
      )
    )));
    v_imported_client_id := NULLIF(v_client_result->>'client_id', '')::UUID;

    UPDATE public.logistics_migration_items
       SET target_id = v_imported_client_id,
           status = 'created',
           result_summary = jsonb_build_object('client_id', v_imported_client_id),
           updated_at = now()
     WHERE import_job_id = v_import_job_id
       AND item_key = 'client';

    FOR v_recipient, v_recipient_index IN
      SELECT value, ordinality::INT FROM jsonb_array_elements(v_recipients) WITH ORDINALITY
    LOOP
      v_recipient_result := public.recipient_create_v1(jsonb_strip_nulls(jsonb_build_object(
        'client_id', v_imported_client_id,
        'external_id', NULLIF(v_recipient->>'external_id', ''),
        'name', v_recipient->>'name',
        'phone_number', v_recipient->>'phone_number',
        'email', NULLIF(v_recipient->>'email', ''),
        'preferred_language', NULLIF(v_recipient->>'preferred_language', '')
      )));
      v_imported_recipient_id := NULLIF(v_recipient_result->>'recipient_id', '')::UUID;
      v_imported_recipient_ids := v_imported_recipient_ids || jsonb_build_array(v_imported_recipient_id);

      INSERT INTO public.logistics_migration_items (
        import_job_id, organization_id, item_key, target_type, target_id,
        external_id, status, result_summary, raw_sha256
      ) VALUES (
        v_import_job_id, v_request.organization_id, format('recipient:%s', v_recipient_index),
        'recipient', v_imported_recipient_id, NULLIF(v_recipient->>'external_id', ''), 'created',
        jsonb_build_object('recipient_id', v_imported_recipient_id),
        public.integration_plugin_hash_payload_v1(v_recipient)
      )
      ON CONFLICT (import_job_id, item_key) DO UPDATE
         SET target_id = EXCLUDED.target_id,
             external_id = EXCLUDED.external_id,
             status = 'created',
             result_summary = EXCLUDED.result_summary,
             raw_sha256 = EXCLUDED.raw_sha256,
             updated_at = now()
      RETURNING id INTO v_item_id;
      v_item_ids := v_item_ids || jsonb_build_array(v_item_id);
    END LOOP;

    v_result_summary := jsonb_build_object(
      'preview', FALSE,
      'imported_clients', 1,
      'imported_recipients', jsonb_array_length(v_imported_recipient_ids)
    );

    UPDATE public.import_jobs
       SET status = 'completed',
           completed_at = now(),
           row_count = 1 + v_recipient_count,
           error_count = 0,
           error_summary = '{}'::jsonb,
           updated_at = now()
     WHERE id = v_import_job_id;
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, decision_reason,
    performed_by_system, correlation_id, timestamp
  ) VALUES (
    v_decision_id, v_request.organization_id, 'imports.execute', 'import_job', v_import_job_id,
    'execute_logistics_customer_migration_v1', CASE WHEN v_dry_run THEN 'validated' ELSE 'completed' END,
    jsonb_build_object('mode', v_mode, 'source_id', v_source.id, 'profile_id', v_profile.id),
    'Workflow-engine customer logistics migration.', 'workflow_engine', p_run.id, now()
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_request.organization_id,
    CASE WHEN v_dry_run THEN 'import_job.preview_validated' ELSE 'import_job.completed' END,
    'import_job', v_import_job_id,
    jsonb_build_object('mode', v_mode, 'row_count', 1 + v_recipient_count), p_run.id, 'pending'
  );

  UPDATE public.logistics_migration_requests
     SET imported_client_id = v_imported_client_id,
         decision_log_id = v_decision_id,
         validation_summary = v_validation,
         result_summary = v_result_summary,
         redaction_summary = v_redaction_summary,
         updated_at = now()
   WHERE import_job_id = v_import_job_id;

  v_response.status := 'completed';
  v_response.workflow_status := 'completed';
  v_response.operation_result := jsonb_build_object(
    'import_job_id', v_import_job_id,
    'mode', v_mode,
    'imported_client_id', v_imported_client_id,
    'imported_recipient_ids', v_imported_recipient_ids,
    'migration_item_ids', v_item_ids,
    'decision_log_id', v_decision_id,
    'validation_summary', v_validation,
    'result_summary', v_result_summary,
    'redaction_summary', v_redaction_summary
  );
  v_response.context_patch := jsonb_build_object(
    'import_job_id', v_import_job_id,
    'mode', v_mode,
    'result_summary', v_result_summary
  );
  RETURN v_response;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_error_state = RETURNED_SQLSTATE;
  v_decision_id := gen_random_uuid();

  IF v_import_job_id IS NOT NULL THEN
    UPDATE public.import_jobs
       SET status = 'failed',
           started_at = COALESCE(started_at, now()),
           completed_at = now(),
           error_count = GREATEST(COALESCE(error_count, 0), 1),
           error_summary = jsonb_build_object('code', 'migration_execution_failed', 'sqlstate', v_error_state),
           updated_at = now()
     WHERE id = v_import_job_id;

    UPDATE public.logistics_migration_requests
       SET decision_log_id = v_decision_id,
           result_summary = jsonb_build_object('preview', v_dry_run, 'failed', TRUE),
           updated_at = now()
     WHERE import_job_id = v_import_job_id;

    IF v_request.organization_id IS NOT NULL THEN
      INSERT INTO public.decision_log (
        id, organization_id, decision_category, resource_type, resource_id,
        decision_point, decision_outcome, decision_inputs, decision_reason,
        performed_by_system, correlation_id, timestamp
      ) VALUES (
        v_decision_id, v_request.organization_id, 'imports.execute', 'import_job', v_import_job_id,
        'execute_logistics_customer_migration_v1', 'failed',
        jsonb_build_object('mode', v_mode, 'sqlstate', v_error_state),
        'Migration execution failed closed.', 'workflow_engine', p_run.id, now()
      );

      INSERT INTO public.domain_events (
        organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
      ) VALUES (
        v_request.organization_id, 'import_job.failed', 'import_job', v_import_job_id,
        jsonb_build_object('mode', v_mode, 'code', 'migration_execution_failed'), p_run.id, 'pending'
      );
    END IF;
  END IF;

  v_response.status := 'failed';
  v_response.operation_result := jsonb_build_object(
    'import_job_id', v_import_job_id,
    'mode', v_mode,
    'decision_log_id', v_decision_id,
    'error', jsonb_build_object('code', 'migration_execution_failed')
  );
  v_response.context_patch := jsonb_build_object('import_job_id', v_import_job_id, 'mode', v_mode);
  v_response.last_error := 'migration_execution_failed';
  RETURN v_response;
END;
$function$;

CREATE OR REPLACE FUNCTION workflow_handlers.process_api_gateway_shipment_create_v1(p_job outbound_calls, p_response jsonb DEFAULT '{}'::jsonb, p_request api_gateway_requests DEFAULT NULL::api_gateway_requests, p_route api_routes DEFAULT NULL::api_routes)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_result JSONB := jsonb_build_object('handled', FALSE, 'handler', 'api_gateway');
  v_request public.api_gateway_requests := p_request;
  v_route public.api_routes := p_route;
  v_policy JSONB;
  v_post JSONB;
  v_extract JSONB;
  v_mode TEXT;

  v_request_id UUID;
  v_org UUID;
  v_client UUID;
  v_sender UUID;
  v_source UUID;
  v_corr UUID;
  v_request_body JSONB;

  v_recipient_name TEXT;
  v_recipient_phone TEXT;
  v_recipient_phone_e164 TEXT;
  v_client_reference TEXT;
  v_recipient_id UUID;

  v_origin JSONB;
  v_destination JSONB;
  v_origin_address_id UUID;
  v_destination_address_id UUID;

  v_provider_id UUID;
  v_provider_name TEXT;
  v_provider_shipment_id TEXT;
  v_provider_reference_id TEXT;
  v_tracking_number TEXT;
  v_carrier_reference TEXT;

  v_provider_service_type_raw TEXT;
  v_provider_service_type_norm TEXT;
  v_service_type_mapping_id UUID;
  v_provider_service_level_raw TEXT;
  v_provider_service_level_norm TEXT;
  v_service_level_mapping_id UUID;

  v_service_type TEXT;
  v_service_level TEXT;
  v_shipment_status TEXT;
  v_promised_delivery_date DATE;
  v_special_instructions TEXT;
  v_cod_amount NUMERIC;
  v_box_count INT;
  v_has_requested_box_count BOOLEAN;
  v_previous_box_count INT;
  v_materialized_box_count BIGINT;
  v_highest_box_number INT;

  v_service_offering_id UUID;
  v_service_offering_service_level_id UUID;
  v_service_offering_service_level_key TEXT;
  v_service_offering_branch_id UUID;
  v_service_offering_zone_id UUID;
  v_service_offering_display_name TEXT;
  v_service_offering_resolution_source TEXT;

  v_shipment_id UUID;
  v_operation TEXT := 'inserted';

  v_shipment_metadata JSONB;
  v_ref_meta JSONB;
  v_refs JSONB := '{}'::jsonb;

  v_label_enabled BOOLEAN;
  v_label_type TEXT;
  v_label_job_id UUID;

  v_geocode_enabled BOOLEAN;
  v_geocode_template_name TEXT;
  v_geocode_template_id UUID;
  v_geocode_run_id UUID;
BEGIN
  BEGIN
    v_request_id := COALESCE(
      p_request.id,
      NULLIF(p_job.context->>'api_gateway_request_id', '')::UUID
    );
  EXCEPTION
    WHEN others THEN
      v_request_id := p_request.id;
  END;

  IF v_request.id IS NULL AND v_request_id IS NOT NULL THEN
    SELECT *
      INTO v_request
      FROM public.api_gateway_requests
     WHERE id = v_request_id;
  END IF;

  IF v_request.id IS NULL THEN
    RETURN v_result || jsonb_build_object('handled', FALSE, 'reason', 'request_not_found');
  END IF;

  IF v_route.id IS NULL THEN
    SELECT *
      INTO v_route
      FROM public.api_routes
     WHERE id = v_request.route_id;
  END IF;

  IF v_route.id IS NULL THEN
    RETURN v_result || jsonb_build_object('handled', FALSE, 'reason', 'route_not_found');
  END IF;

  v_policy := COALESCE(v_route.policy, '{}'::jsonb);
  v_post := COALESCE(v_policy->'postprocess', '{}'::jsonb);

  IF COALESCE((v_post->>'enabled')::BOOLEAN, FALSE) IS FALSE THEN
    RETURN v_result || jsonb_build_object('handled', FALSE, 'reason', 'postprocess_disabled');
  END IF;

  v_mode := COALESCE(NULLIF(v_post->>'mode', ''), '');
  IF v_mode <> 'shipment_create_v1' THEN
    RETURN v_result || jsonb_build_object('handled', FALSE, 'reason', 'postprocess_mode_mismatch', 'mode', v_mode);
  END IF;

  v_org := v_request.organization_id;
  v_client := v_request.client_id;
  v_sender := v_request.sender_id;
  v_source := v_request.source_id;
  v_corr := COALESCE(p_job.correlation_id, v_request.correlation_id);
  v_provider_id := p_job.target_id;
  v_request_body := COALESCE(p_job.body, v_request.request_body, '{}'::jsonb);
  v_extract := COALESCE(v_post->'extract', '{}'::jsonb);

  SELECT name INTO v_provider_name
  FROM public.providers
  WHERE id = v_provider_id;

  v_recipient_name := workflow_handlers.resolve_path_text(v_request_body, v_extract->>'recipient_name_path');
  v_recipient_phone := workflow_handlers.resolve_path_text(v_request_body, v_extract->>'recipient_phone_path');
  IF v_recipient_phone IS NOT NULL THEN
    v_recipient_phone_e164 := public.normalize_phone_number_e164_v1(
      v_recipient_phone,
      NULLIF(v_policy #>> '{recipient_phone,default_country_code}', '')
    );
  END IF;
  v_client_reference := workflow_handlers.resolve_path_text(v_request_body, v_extract->>'client_reference_path');

  v_provider_shipment_id := workflow_handlers.resolve_path_text(p_response, v_extract->>'provider_shipment_id_path');
  v_provider_reference_id := workflow_handlers.resolve_path_text(p_response, v_extract->>'provider_reference_id_path');
  v_tracking_number := workflow_handlers.resolve_path_text(p_response, v_extract->>'provider_tracking_number_path');

  IF v_tracking_number IS NULL OR btrim(v_tracking_number) = '' THEN
    v_tracking_number := v_provider_shipment_id;
  END IF;

  v_carrier_reference := COALESCE(NULLIF(v_provider_reference_id, ''), NULLIF(v_provider_shipment_id, ''));

  v_shipment_status := COALESCE(NULLIF(v_post->>'shipment_status', ''), 'pending');
  v_service_type := COALESCE(NULLIF(v_post->>'service_type', ''), 'delivery');

  v_provider_service_type_raw := workflow_handlers.resolve_path_text(v_request_body, v_extract->>'service_type_path');
  SELECT provider_value_normalized, canonical_value, mapping_id
    INTO v_provider_service_type_norm, v_service_type, v_service_type_mapping_id
    FROM public.resolve_field_mapping_enum_v1(
      'service_type',
      v_provider_name,
      'inbound',
      v_provider_service_type_raw
    );

  IF v_provider_service_type_norm IS NOT NULL AND v_provider_name IS NOT NULL THEN
    IF v_service_type IS NOT NULL
       AND public.is_active_lookup_value_v1('service_type', v_service_type, TRUE) IS FALSE THEN
      PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'transformation',
        p_resource_type := 'api_gateway_request',
        p_resource_id := v_request.id,
        p_decision_point := 'service_type_mapping',
        p_decision_outcome := 'unmapped',
        p_performed_by_system := 'workflow_handlers.process_api_gateway_shipment_create_v1',
        p_correlation_id := v_corr,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'provider_name', v_provider_name,
          'provider_service_type', v_provider_service_type_raw,
          'provider_service_type_normalized', v_provider_service_type_norm,
          'mapping_id', v_service_type_mapping_id,
          'canonical_service_type_candidate', v_service_type,
          'mapping_issue', 'invalid_canonical_lookup_value'
        ))
      );
      v_service_type := COALESCE(NULLIF(v_post->>'service_type', ''), 'delivery');
    ELSIF v_service_type IS NULL THEN
      v_service_type := COALESCE(NULLIF(v_post->>'service_type', ''), 'delivery');
      PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'transformation',
        p_resource_type := 'api_gateway_request',
        p_resource_id := v_request.id,
        p_decision_point := 'service_type_mapping',
        p_decision_outcome := 'unmapped',
        p_performed_by_system := 'workflow_handlers.process_api_gateway_shipment_create_v1',
        p_correlation_id := v_corr,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'provider_name', v_provider_name,
          'provider_service_type', v_provider_service_type_raw,
          'provider_service_type_normalized', v_provider_service_type_norm
        ))
      );
    ELSE
      PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'transformation',
        p_resource_type := 'api_gateway_request',
        p_resource_id := v_request.id,
        p_decision_point := 'service_type_mapping',
        p_decision_outcome := 'mapped',
        p_performed_by_system := 'workflow_handlers.process_api_gateway_shipment_create_v1',
        p_correlation_id := v_corr,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'provider_name', v_provider_name,
          'provider_service_type', v_provider_service_type_raw,
          'provider_service_type_normalized', v_provider_service_type_norm,
          'mapping_id', v_service_type_mapping_id,
          'canonical_service_type', v_service_type
        ))
      );
    END IF;
  END IF;

  v_provider_service_level_raw := workflow_handlers.resolve_path_text(v_request_body, v_extract->>'service_level_path');
  SELECT provider_value_normalized, canonical_value, mapping_id
    INTO v_provider_service_level_norm, v_service_level, v_service_level_mapping_id
    FROM public.resolve_field_mapping_enum_v1(
      'service_level',
      v_provider_name,
      'inbound',
      v_provider_service_level_raw
    );

  IF v_provider_service_level_norm IS NOT NULL AND v_provider_name IS NOT NULL THEN
    IF v_service_level IS NOT NULL
       AND public.is_active_lookup_value_v1('service_level', v_service_level, TRUE) IS FALSE THEN
      PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'transformation',
        p_resource_type := 'api_gateway_request',
        p_resource_id := v_request.id,
        p_decision_point := 'service_level_mapping',
        p_decision_outcome := 'unmapped',
        p_performed_by_system := 'workflow_handlers.process_api_gateway_shipment_create_v1',
        p_correlation_id := v_corr,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'provider_name', v_provider_name,
          'provider_service_level', v_provider_service_level_raw,
          'provider_service_level_normalized', v_provider_service_level_norm,
          'mapping_id', v_service_level_mapping_id,
          'canonical_service_level_candidate', v_service_level,
          'mapping_issue', 'invalid_canonical_lookup_value'
        ))
      );
      v_service_level := NULL;
    ELSIF v_service_level IS NULL THEN
      PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'transformation',
        p_resource_type := 'api_gateway_request',
        p_resource_id := v_request.id,
        p_decision_point := 'service_level_mapping',
        p_decision_outcome := 'unmapped',
        p_performed_by_system := 'workflow_handlers.process_api_gateway_shipment_create_v1',
        p_correlation_id := v_corr,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'provider_name', v_provider_name,
          'provider_service_level', v_provider_service_level_raw,
          'provider_service_level_normalized', v_provider_service_level_norm
        ))
      );
    ELSE
      PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'transformation',
        p_resource_type := 'api_gateway_request',
        p_resource_id := v_request.id,
        p_decision_point := 'service_level_mapping',
        p_decision_outcome := 'mapped',
        p_performed_by_system := 'workflow_handlers.process_api_gateway_shipment_create_v1',
        p_correlation_id := v_corr,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'provider_name', v_provider_name,
          'provider_service_level', v_provider_service_level_raw,
          'provider_service_level_normalized', v_provider_service_level_norm,
          'mapping_id', v_service_level_mapping_id,
          'canonical_service_level', v_service_level
        ))
      );
    END IF;
  END IF;

  IF v_service_type IS NULL THEN
    v_service_type := COALESCE(NULLIF(v_post->>'service_type', ''), 'delivery');
  END IF;

  v_special_instructions := NULLIF(workflow_handlers.resolve_path_text(v_request_body, v_extract->>'special_instructions_path'), '');

  BEGIN
    v_box_count := NULLIF(workflow_handlers.resolve_path_text(v_request_body, v_extract->>'box_count_path'), '')::INT;
  EXCEPTION
    WHEN others THEN
      v_box_count := NULL;
  END;
  v_has_requested_box_count := COALESCE(v_box_count > 0, FALSE);
  IF NOT v_has_requested_box_count THEN
    v_box_count := 1;
  END IF;

  BEGIN
    v_cod_amount := NULLIF(workflow_handlers.resolve_path_text(v_request_body, v_extract->>'cod_amount_path'), '')::NUMERIC;
  EXCEPTION
    WHEN others THEN
      v_cod_amount := NULL;
  END;

  BEGIN
    v_promised_delivery_date := COALESCE(
      NULLIF(workflow_handlers.resolve_path_text(p_response, v_extract->>'promised_delivery_date_path'), ''),
      NULLIF(workflow_handlers.resolve_path_text(v_request_body, v_extract->>'promised_delivery_date_path'), '')
    )::timestamptz::date;
  EXCEPTION
    WHEN others THEN
      BEGIN
        v_promised_delivery_date := COALESCE(
          NULLIF(workflow_handlers.resolve_path_text(p_response, v_extract->>'promised_delivery_date_path'), ''),
          NULLIF(workflow_handlers.resolve_path_text(v_request_body, v_extract->>'promised_delivery_date_path'), '')
        )::date;
      EXCEPTION
        WHEN others THEN
          v_promised_delivery_date := NULL;
      END;
  END;

  IF v_org IS NULL OR v_client IS NULL OR v_tracking_number IS NULL OR btrim(v_tracking_number) = '' THEN
    RETURN v_result || jsonb_build_object(
      'handled', TRUE,
      'postprocess', jsonb_build_object('status', 'skipped', 'reason', 'missing_scope_or_tracking')
    );
  END IF;

  IF v_recipient_phone_e164 IS NOT NULL THEN
    SELECT id INTO v_recipient_id
    FROM public.recipients
    WHERE client_id = v_client
      AND organization_id = v_org
      AND owner_sender_id IS NULL
      AND (
        phone_number = v_recipient_phone_e164
        OR phone_number_normalized = public.normalize_phone_number(v_recipient_phone_e164)
      )
    ORDER BY created_at DESC
    LIMIT 1;
  END IF;

  IF v_recipient_id IS NULL AND v_recipient_phone_e164 IS NULL THEN
    PERFORM public.log_decision(
      p_organization_id := v_org,
      p_decision_category := 'transformation',
      p_resource_type := 'api_gateway_request',
      p_resource_id := v_request.id,
      p_decision_point := 'recipient_phone_normalization',
      p_decision_outcome := 'failed',
      p_performed_by_system := 'workflow_handlers.process_api_gateway_shipment_create_v1',
      p_correlation_id := v_corr,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'recipient_phone', v_recipient_phone,
        'provider_name', v_provider_name,
        'reason', 'recipient_phone_not_e164_normalizable'
      ))
    );

    RETURN v_result || jsonb_build_object(
      'handled', TRUE,
      'postprocess', jsonb_build_object(
        'status', 'skipped',
        'reason', 'recipient_phone_not_e164_normalizable'
      )
    );
  END IF;

  IF v_recipient_id IS NULL THEN
    INSERT INTO public.recipients (
      organization_id,
      client_id,
      name,
      phone_number,
      preferred_language,
      created_at,
      updated_at
    ) VALUES (
      v_org,
      v_client,
      COALESCE(NULLIF(v_recipient_name, ''), 'Unknown'),
      v_recipient_phone_e164,
      'en',
      now(),
      now()
    )
    RETURNING id INTO v_recipient_id;
  ELSE
    UPDATE public.recipients
    SET name = COALESCE(NULLIF(v_recipient_name, ''), name),
        updated_at = now()
    WHERE id = v_recipient_id;
  END IF;

  IF jsonb_typeof(p_job.context->'api_gateway_materialized') = 'object' THEN
    BEGIN
      v_origin_address_id := NULLIF(p_job.context #>> '{api_gateway_materialized,origin_address_id}', '')::UUID;
    EXCEPTION
      WHEN others THEN
        v_origin_address_id := NULL;
    END;

    BEGIN
      v_destination_address_id := NULLIF(p_job.context #>> '{api_gateway_materialized,destination_address_id}', '')::UUID;
    EXCEPTION
      WHEN others THEN
        v_destination_address_id := NULL;
    END;

    v_origin := jsonb_strip_nulls(jsonb_build_object(
      'address_id', v_origin_address_id
    ));
    v_destination := jsonb_strip_nulls(jsonb_build_object(
      'address_id', v_destination_address_id,
      'provided_coordinates', p_job.context #> '{api_gateway_materialized,destination_provided_coordinates}'
    ));
  END IF;

  IF v_destination_address_id IS NULL THEN
    v_origin := workflow_handlers.api_gateway_materialize_address_v1(v_org, v_client, v_request_body, v_extract, 'origin');
    v_destination := workflow_handlers.api_gateway_materialize_address_v1(v_org, v_client, v_request_body, v_extract, 'destination');

    BEGIN
      v_origin_address_id := NULLIF(v_origin->>'address_id', '')::UUID;
    EXCEPTION
      WHEN others THEN
        v_origin_address_id := NULL;
    END;
    BEGIN
      v_destination_address_id := NULLIF(v_destination->>'address_id', '')::UUID;
    EXCEPTION
      WHEN others THEN
        v_destination_address_id := NULL;
    END;
  END IF;

  SELECT resolved.service_offering_id,
         resolved.service_level_id,
         resolved.service_level_key,
         resolved.branch_id,
         resolved.zone_id,
         resolved.display_name,
         resolved.resolution_source
    INTO v_service_offering_id,
         v_service_offering_service_level_id,
         v_service_offering_service_level_key,
         v_service_offering_branch_id,
         v_service_offering_zone_id,
         v_service_offering_display_name,
         v_service_offering_resolution_source
    FROM public.resolve_api_gateway_shipment_service_offering_v1(
      v_org,
      v_source,
      NULLIF(btrim(COALESCE(v_service_level, '')), ''),
      v_request_body,
      v_policy,
      p_job.context
    ) AS resolved
   LIMIT 1;

  IF v_service_offering_id IS NOT NULL THEN
    v_service_level := COALESCE(NULLIF(btrim(COALESCE(v_service_level, '')), ''), v_service_offering_service_level_key);
  END IF;

  v_shipment_metadata := jsonb_strip_nulls(jsonb_build_object(
    'source', jsonb_strip_nulls(jsonb_build_object(
      'type', 'api_gateway',
      'api_gateway_request_id', v_request.id,
      'route_id', v_route.id
    )),
    'provider', jsonb_strip_nulls(jsonb_build_object(
      'id', v_provider_id,
      'name', v_provider_name,
      'shipment_id', v_provider_shipment_id,
      'reference_id', v_provider_reference_id
    )),
    'service_offering_id', v_service_offering_id,
    'service_level_id', v_service_offering_service_level_id,
    'service_level_key', COALESCE(NULLIF(btrim(COALESCE(v_service_level, '')), ''), v_service_offering_service_level_key),
    'service_offering_branch_id', v_service_offering_branch_id,
    'service_offering_zone_id', v_service_offering_zone_id,
    'service_offering_display_name', v_service_offering_display_name,
    'promised_delivery_date', v_promised_delivery_date,
    'planning', jsonb_strip_nulls(jsonb_build_object(
      'service_offering_resolution_source', v_service_offering_resolution_source
    ))
  ));

  SELECT resolved.shipment_id, resolved.operation
    INTO v_shipment_id, v_operation
    FROM public.resolve_shipment_create_duplicate_v1(
      v_client,
      v_tracking_number,
      v_client_reference
    ) AS resolved
   LIMIT 1;

  IF v_operation IS NULL THEN
    v_operation := 'inserted';
  END IF;

  IF v_shipment_id IS NULL THEN
    BEGIN
      INSERT INTO public.shipments (
        id,
        organization_id,
        client_id,
        sender_id,
        service_type,
        tracking_number,
        carrier_reference_number,
        client_reference_number,
        box_count,
        promised_delivery_date,
        service_level,
        branch_id,
        zone_id,
        special_instructions,
        cod_amount,
        recipient_id,
        destination_address_id,
        origin_address_id,
        status,
        status_updated_at,
        metadata,
        created_at,
        updated_at
      ) VALUES (
        gen_random_uuid(),
        v_org,
        v_client,
        v_sender,
        v_service_type,
        v_tracking_number,
        NULLIF(btrim(v_carrier_reference), ''),
        NULLIF(btrim(v_client_reference), ''),
        v_box_count,
        v_promised_delivery_date,
        NULLIF(btrim(v_service_level), ''),
        v_service_offering_branch_id,
        v_service_offering_zone_id,
        NULLIF(btrim(v_special_instructions), ''),
        v_cod_amount,
        v_recipient_id,
        v_destination_address_id,
        v_origin_address_id,
        v_shipment_status,
        now(),
        v_shipment_metadata,
        now(),
        now()
      )
      RETURNING id INTO v_shipment_id;
    EXCEPTION
      WHEN unique_violation THEN
        SELECT resolved.shipment_id, resolved.operation
          INTO v_shipment_id, v_operation
          FROM public.resolve_shipment_create_duplicate_v1(
            v_client,
            v_tracking_number,
            v_client_reference
          ) AS resolved
         LIMIT 1;

        IF v_shipment_id IS NULL THEN
          RAISE;
        END IF;
    END;
  END IF;

  IF v_shipment_id IS NULL THEN
    RAISE EXCEPTION 'api_gateway shipment_create: failed to resolve shipment materialization';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM public.shipment_actions sa
     WHERE sa.shipment_id = v_shipment_id
       AND sa.action_type = 'api_gateway_materialized'
       AND sa.action_data->>'api_gateway_request_id' = v_request.id::text
  ) THEN
    INSERT INTO public.shipment_actions (
      id,
      shipment_id,
      organization_id,
      client_id,
      action_type,
      action_category,
      canonical_status,
      action_data,
      timestamp,
      created_at,
      performed_by_system
    )
    VALUES (
      gen_random_uuid(),
      v_shipment_id,
      v_org,
      v_client,
      'api_gateway_materialized',
      'operational',
      v_shipment_status,
      jsonb_strip_nulls(jsonb_build_object(
        'api_gateway_request_id', v_request.id,
        'outbound_call_id', p_job.id,
        'route_id', v_route.id,
        'source_id', v_source,
        'sender_id', v_sender,
        'provider_id', v_provider_id,
        'provider_name', v_provider_name,
        'provider_shipment_id', NULLIF(btrim(v_provider_shipment_id), ''),
        'provider_reference_id', NULLIF(btrim(v_provider_reference_id), ''),
        'provider_tracking_number', NULLIF(btrim(v_tracking_number), ''),
        'client_reference_number', NULLIF(btrim(v_client_reference), ''),
        'recipient_id', v_recipient_id,
        'origin_address_id', v_origin_address_id,
        'destination_address_id', v_destination_address_id,
        'cod_amount', v_cod_amount,
        'service_offering_id', v_service_offering_id,
        'service_offering_branch_id', v_service_offering_branch_id,
        'service_offering_zone_id', v_service_offering_zone_id,
        'promised_delivery_date', v_promised_delivery_date,
        'operation', v_operation,
        'correlation_id', v_corr
      )),
      now(),
      now(),
      'workflow_handlers.process_api_gateway_shipment_create_v1'
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM public.decision_log dl
     WHERE dl.resource_type = 'shipment'
       AND dl.resource_id = v_shipment_id
       AND dl.decision_point = 'api_gateway_materialization'
       AND dl.decision_inputs->>'api_gateway_request_id' = v_request.id::text
  ) THEN
    PERFORM public.log_decision(
      p_organization_id := v_org,
      p_decision_category := 'shipment_create',
      p_resource_type := 'shipment',
      p_resource_id := v_shipment_id,
      p_decision_point := 'api_gateway_materialization',
      p_decision_outcome := CASE
        WHEN v_operation = 'inserted' THEN 'materialized'
        ELSE 'linked_existing_shipment'
      END,
      p_performed_by_system := 'workflow_handlers.process_api_gateway_shipment_create_v1',
      p_correlation_id := v_corr,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'api_gateway_request_id', v_request.id,
        'outbound_call_id', p_job.id,
        'route_id', v_route.id,
        'source_id', v_source,
        'sender_id', v_sender,
        'provider_id', v_provider_id,
        'provider_name', v_provider_name,
        'provider_shipment_id', NULLIF(btrim(v_provider_shipment_id), ''),
        'provider_reference_id', NULLIF(btrim(v_provider_reference_id), ''),
        'provider_tracking_number', NULLIF(btrim(v_tracking_number), ''),
        'client_reference_number', NULLIF(btrim(v_client_reference), ''),
        'recipient_id', v_recipient_id,
        'origin_address_id', v_origin_address_id,
        'destination_address_id', v_destination_address_id,
        'cod_amount', v_cod_amount,
        'operation', v_operation
      )),
      p_decision_reason := 'API Gateway provider success materialized canonical shipment readback',
      p_settings_resolution_id := NULL
    );
  END IF;

  IF v_operation = 'reused' THEN
    PERFORM public.log_decision(
      p_organization_id := v_org,
      p_decision_category := 'shipment_create',
      p_resource_type := 'shipment',
      p_resource_id := v_shipment_id,
      p_decision_point := 'tracking_unique',
      p_decision_outcome := 'reused_existing_shipment',
      p_performed_by_system := 'workflow_handlers.process_api_gateway_shipment_create_v1',
      p_correlation_id := v_corr,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'api_gateway_request_id', v_request.id,
        'route_id', v_route.id,
        'provider_id', v_provider_id,
        'provider_shipment_id', NULLIF(btrim(v_provider_shipment_id), ''),
        'provider_reference_id', NULLIF(btrim(v_provider_reference_id), ''),
        'provider_tracking_number', NULLIF(btrim(v_tracking_number), ''),
        'client_reference_number', NULLIF(btrim(v_client_reference), '')
      )),
      p_decision_reason := 'tracking_number already exists for this client',
      p_settings_resolution_id := NULL
    );
  ELSIF v_operation = 'reused_client_reference' THEN
    PERFORM public.log_decision(
      p_organization_id := v_org,
      p_decision_category := 'shipment_create',
      p_resource_type := 'shipment',
      p_resource_id := v_shipment_id,
      p_decision_point := 'client_reference_unique',
      p_decision_outcome := 'reused_existing_shipment',
      p_performed_by_system := 'workflow_handlers.process_api_gateway_shipment_create_v1',
      p_correlation_id := v_corr,
      p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
        'api_gateway_request_id', v_request.id,
        'route_id', v_route.id,
        'provider_id', v_provider_id,
        'provider_shipment_id', NULLIF(btrim(v_provider_shipment_id), ''),
        'provider_reference_id', NULLIF(btrim(v_provider_reference_id), ''),
        'provider_tracking_number', NULLIF(btrim(v_tracking_number), ''),
        'client_reference_number', NULLIF(btrim(v_client_reference), '')
      )),
      p_decision_reason := 'client_reference_number already exists for this client',
      p_settings_resolution_id := NULL
    );
  END IF;

  IF v_operation IN ('reused', 'reused_client_reference') THEN
    -- Take the same shipment lock as label preparation before counting its rows.
    SELECT s.box_count
      INTO STRICT v_previous_box_count
      FROM public.shipments s
     WHERE s.id = v_shipment_id
       AND s.client_id = v_client
     FOR UPDATE;

    SELECT count(*), max(sb.box_number)
      INTO v_materialized_box_count, v_highest_box_number
      FROM public.shipment_boxes sb
     WHERE sb.shipment_id = v_shipment_id;

    IF v_materialized_box_count > 0 THEN
      IF NOT v_has_requested_box_count THEN
        v_box_count := GREATEST(v_previous_box_count, v_materialized_box_count, v_highest_box_number);
      ELSIF v_box_count < GREATEST(v_materialized_box_count, v_highest_box_number) THEN
        RAISE EXCEPTION 'shipment_box_count_below_materialized_boxes: shipment %', v_shipment_id;
      END IF;
    END IF;

    UPDATE public.shipments
    SET carrier_reference_number = COALESCE(public.shipments.carrier_reference_number, NULLIF(btrim(v_carrier_reference), '')),
        client_reference_number = COALESCE(public.shipments.client_reference_number, NULLIF(btrim(v_client_reference), '')),
        recipient_id = COALESCE(public.shipments.recipient_id, v_recipient_id),
        destination_address_id = COALESCE(public.shipments.destination_address_id, v_destination_address_id),
        origin_address_id = COALESCE(public.shipments.origin_address_id, v_origin_address_id),
        sender_id = COALESCE(public.shipments.sender_id, v_sender),
        status = COALESCE(NULLIF(public.shipments.status, ''), v_shipment_status),
        status_updated_at = now(),
        promised_delivery_date = COALESCE(public.shipments.promised_delivery_date, v_promised_delivery_date),
        service_level = COALESCE(NULLIF(public.shipments.service_level, ''), NULLIF(btrim(v_service_level), '')),
        branch_id = COALESCE(public.shipments.branch_id, v_service_offering_branch_id),
        zone_id = COALESCE(public.shipments.zone_id, v_service_offering_zone_id),
        special_instructions = COALESCE(NULLIF(public.shipments.special_instructions, ''), NULLIF(btrim(v_special_instructions), '')),
        cod_amount = COALESCE(public.shipments.cod_amount, v_cod_amount),
        box_count = CASE
          WHEN v_materialized_box_count > 0 THEN v_box_count
          WHEN public.shipments.box_count IS NULL OR public.shipments.box_count <= 1 THEN GREATEST(COALESCE(v_box_count, 1), 1)
          ELSE public.shipments.box_count
        END,
        service_type = CASE
          WHEN public.shipments.service_type = 'delivery' AND v_service_type IS NOT NULL AND v_service_type <> 'delivery' THEN v_service_type
          ELSE public.shipments.service_type
        END,
        metadata = COALESCE(public.shipments.metadata, '{}'::jsonb) || COALESCE(v_shipment_metadata, '{}'::jsonb),
        updated_at = now()
    WHERE id = v_shipment_id
      AND client_id = v_client;

    IF v_materialized_box_count > 0 AND v_box_count > v_materialized_box_count THEN
      PERFORM public.ensure_shipment_boxes(v_shipment_id, v_box_count);
    END IF;
  END IF;

  v_ref_meta := jsonb_strip_nulls(jsonb_build_object(
    'source', 'api_gateway',
    'api_gateway_request_id', v_request.id,
    'route_id', v_route.id,
    'provider_id', v_provider_id,
    'provider_shipment_id', NULLIF(btrim(v_provider_shipment_id), ''),
    'provider_reference_id', NULLIF(btrim(v_provider_reference_id), ''),
    'provider_tracking_number', NULLIF(btrim(v_tracking_number), '')
  ));

  v_refs := jsonb_strip_nulls(jsonb_build_object(
    'client_reference_number', NULLIF(btrim(v_client_reference), ''),
    'carrier_reference_number', NULLIF(btrim(v_carrier_reference), ''),
    'logistics_reference_number', jsonb_build_array(
      NULLIF(btrim(v_tracking_number), ''),
      NULLIF(btrim(v_provider_shipment_id), ''),
      NULLIF(btrim(v_provider_reference_id), '')
    )
  ));

  PERFORM public.upsert_shipment_reference_numbers_v1(
    p_organization_id := v_org,
    p_client_id := v_client,
    p_shipment_id := v_shipment_id,
    p_reference_map := v_refs,
    p_source_type := 'provider',
    p_source_id := v_provider_id,
    p_metadata := v_ref_meta
  );

  IF v_operation = 'inserted' THEN
    v_geocode_enabled := COALESCE((v_post->'geocoding'->>'enabled')::BOOLEAN, FALSE);
    v_geocode_template_name := NULLIF(v_post->'geocoding'->>'workflow_template_name', '');
    IF v_geocode_enabled AND v_geocode_template_name IS NOT NULL THEN
      SELECT id INTO v_geocode_template_id
      FROM public.workflow_templates
      WHERE name = v_geocode_template_name
        AND status = 'active'
      ORDER BY updated_at DESC
      LIMIT 1;

      IF v_geocode_template_id IS NOT NULL AND v_destination_address_id IS NOT NULL THEN
        v_geocode_run_id := public.start_workflow_run(
          v_geocode_template_id,
          jsonb_strip_nulls(jsonb_build_object(
            'organization_id', v_org,
            'client_id', v_client,
            'sender_id', v_sender,
            'address_id', v_destination_address_id,
            'api_gateway_request_id', v_request.id,
            'shipment_id', v_shipment_id,
            'geocoding', jsonb_strip_nulls(jsonb_build_object(
              'provided_coordinates', v_destination->'provided_coordinates'
            ))
          ))
        );
      END IF;

      IF v_geocode_template_id IS NOT NULL AND v_origin_address_id IS NOT NULL THEN
        PERFORM public.start_workflow_run(
          v_geocode_template_id,
          jsonb_strip_nulls(jsonb_build_object(
            'organization_id', v_org,
            'client_id', v_client,
            'sender_id', v_sender,
            'address_id', v_origin_address_id,
            'api_gateway_request_id', v_request.id,
            'shipment_id', v_shipment_id,
            'geocoding', jsonb_strip_nulls(jsonb_build_object(
              'provided_coordinates', v_origin->'provided_coordinates'
            ))
          ))
        );
      END IF;
    END IF;

    v_label_enabled := COALESCE((v_post->'label'->>'enabled')::BOOLEAN, FALSE);
    v_label_type := COALESCE(NULLIF(v_post->'label'->>'label_type', ''), 'shipping');
    IF v_label_enabled AND v_shipment_id IS NOT NULL THEN
      v_label_job_id := public.request_label_generation(
        v_shipment_id,
        v_label_type,
        NULL,
        'api_gateway',
        NULL,
        'primary'
      );
    END IF;
  END IF;

  RETURN jsonb_strip_nulls(v_result || jsonb_build_object(
    'handled', TRUE,
    'postprocess', jsonb_strip_nulls(jsonb_build_object(
      'mode', v_mode,
      'operation', v_operation,
      'shipment_id', v_shipment_id,
      'recipient_id', v_recipient_id,
      'origin_address_id', v_origin_address_id,
      'destination_address_id', v_destination_address_id,
      'geocoding_workflow_run_id', v_geocode_run_id,
      'label_job_id', v_label_job_id
    ))
  ));
END;
$function$;

-------------------------------------------------------------------------------
-- 3) Private validators for the recipient and cod objects.
-------------------------------------------------------------------------------

CREATE FUNCTION public.shipment_create_recipient_v1(p_recipient JSONB, p_organization_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_name TEXT;
  v_phone TEXT;
  v_digits TEXT;
  v_country TEXT;
  v_email TEXT;
BEGIN
  IF p_recipient IS NULL OR jsonb_typeof(p_recipient) = 'null' THEN
    RETURN NULL;
  END IF;
  IF jsonb_typeof(p_recipient) <> 'object' THEN
    RAISE EXCEPTION 'recipient_invalid' USING ERRCODE = '22023', HINT = 'recipient must be an object.';
  END IF;

  v_name := NULLIF(regexp_replace(btrim(COALESCE(p_recipient->>'name', '')), '\s+', ' ', 'g'), '');
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'recipient_name_required' USING ERRCODE = '22023';
  END IF;
  IF length(v_name) > 120 THEN
    RAISE EXCEPTION 'recipient_name_too_long' USING ERRCODE = '22023', HINT = 'The limit is 120 characters.';
  END IF;

  v_phone := NULLIF(btrim(translate(
    COALESCE(p_recipient->>'phone', p_recipient->>'phone_number', ''),
    '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789'
  )), '');
  IF v_phone IS NULL THEN
    RAISE EXCEPTION 'recipient_phone_required' USING ERRCODE = '22023';
  END IF;
  SELECT regexp_replace(COALESCE(setting.value->>'e164_prefix', ''), '\D', '', 'g')
    INTO v_country
    FROM public.resolve_settings_row_from_policy_context_v1(
      'tenant_phone_country_code', jsonb_build_object('organization_id', p_organization_id)
    ) AS setting;
  v_country := COALESCE(v_country, '');
  v_digits := regexp_replace(v_phone, '\D', '', 'g');
  -- The shared normaliser would read a bare local number as another country's; ask for a clear form instead.
  IF v_phone !~ '^\+?[0-9 ().-]+$'
     OR NOT (left(v_phone, 1) = '+' OR left(v_digits, 1) = '0'
             OR (v_country <> '' AND left(v_digits, length(v_country)) = v_country)) THEN
    v_phone := NULL;
  ELSE
    v_phone := public.normalize_phone_number_e164_v1(v_phone, v_country);
  END IF;
  IF v_phone IS NULL THEN
    RAISE EXCEPTION 'recipient_phone_invalid'
      USING ERRCODE = '22023', HINT = 'Use a local number that starts with 0 or an international number that starts with +.';
  END IF;

  v_email := NULLIF(btrim(COALESCE(p_recipient->>'email', '')), '');
  IF v_email IS NOT NULL AND (length(v_email) > 254 OR v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$') THEN
    RAISE EXCEPTION 'recipient_email_invalid' USING ERRCODE = '22023';
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object('name', v_name, 'phone', v_phone, 'email', v_email));
END;
$function$;

CREATE FUNCTION public.shipment_create_currency_v1(p_organization_id UUID)
RETURNS TEXT
LANGUAGE sql
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT upper(btrim(setting.value->>'iso_code'))
    FROM public.resolve_settings_row_from_policy_context_v1(
      'tenant_currency', jsonb_build_object('organization_id', p_organization_id)
    ) AS setting
   WHERE upper(btrim(setting.value->>'iso_code')) ~ '^[A-Z]{3}$'
   LIMIT 1;
$function$;

CREATE FUNCTION public.shipment_create_cod_v1(p_cod JSONB, p_organization_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_amount_text TEXT;
  v_amount NUMERIC;
  v_currency TEXT;
  v_tenant_currency TEXT;
BEGIN
  IF p_cod IS NULL OR jsonb_typeof(p_cod) = 'null' THEN
    RETURN NULL;
  END IF;
  IF jsonb_typeof(p_cod) <> 'object' THEN
    RAISE EXCEPTION 'cod_invalid' USING ERRCODE = '22023', HINT = 'cod must be an object.';
  END IF;

  v_tenant_currency := public.shipment_create_currency_v1(p_organization_id);
  v_currency := COALESCE(NULLIF(upper(btrim(COALESCE(p_cod->>'currency', ''))), ''), v_tenant_currency);
  IF v_currency IS NULL OR v_currency !~ '^[A-Z]{3}$'
     OR v_currency <> COALESCE(v_tenant_currency, v_currency) THEN
    RAISE EXCEPTION 'cod_currency_invalid'
      USING ERRCODE = '22023', HINT = 'Cash on delivery uses the organization currency.';
  END IF;

  v_amount_text := btrim(COALESCE(p_cod->>'amount', ''));
  IF v_amount_text !~ '^[0-9]{1,12}(\.[0-9]{1,6})?$' THEN
    RAISE EXCEPTION 'cod_amount_invalid' USING ERRCODE = '22023';
  END IF;
  v_amount := trim_scale(v_amount_text::NUMERIC);
  IF v_amount <= 0
     OR scale(v_amount) > (CASE WHEN v_currency IN ('BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND') THEN 3 ELSE 2 END) THEN
    RAISE EXCEPTION 'cod_amount_invalid'
      USING ERRCODE = '22023', HINT = 'Enter an amount above zero in the currency''s smallest unit.';
  END IF;
  IF v_amount > 100000 THEN
    RAISE EXCEPTION 'cod_amount_too_large' USING ERRCODE = '22023', HINT = 'The limit is 100000.';
  END IF;

  RETURN jsonb_build_object('amount', v_amount, 'currency', v_currency);
END;
$function$;

REVOKE ALL ON FUNCTION public.shipment_create_recipient_v1(JSONB, UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.shipment_create_currency_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.shipment_create_cod_v1(JSONB, UUID) FROM PUBLIC, anon, authenticated, service_role;

-------------------------------------------------------------------------------
-- 4) Create handler: per-sender recipients, and no reuse when the caller may only create.
-------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION workflow_handlers.execute_shipment_create_v1(p_step workflow_run_steps, p_run workflow_runs, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS workflow_handler_response
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_ctx JSONB := COALESCE(p_run.context, '{}'::jsonb);
    v_ctx_patch JSONB := COALESCE(v_ctx->'workflow'->'context_patch', '{}'::jsonb);
    v_payload JSONB := COALESCE(v_ctx->'payload', '{}'::jsonb);
    v_transformed_payload JSONB := COALESCE(v_ctx->'transformed_payload', '{}'::jsonb);
    v_materialized_payload JSONB := CASE
      WHEN jsonb_typeof(v_transformed_payload) = 'object' AND v_transformed_payload <> '{}'::jsonb
        THEN v_transformed_payload
      ELSE v_payload
    END;
    v_resource JSONB := COALESCE(v_payload->'resource', '{}'::jsonb);
    v_payload_shipment JSONB := jsonb_strip_nulls(
      COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload->'shipment') = 'object' THEN v_materialized_payload->'shipment' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_resource->'shipment') = 'object' THEN v_resource->'shipment' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx_patch->'shipment') = 'object' THEN v_ctx_patch->'shipment' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx->'shipment') = 'object' THEN v_ctx->'shipment' END, '{}'::jsonb)
    );
    v_payload_recipient JSONB := jsonb_strip_nulls(
      COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload->'recipient') = 'object' THEN v_materialized_payload->'recipient' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload#>'{shipment,recipient}') = 'object' THEN v_materialized_payload#>'{shipment,recipient}' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_resource->'recipient') = 'object' THEN v_resource->'recipient' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_resource#>'{shipment,recipient}') = 'object' THEN v_resource#>'{shipment,recipient}' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx_patch->'recipient') = 'object' THEN v_ctx_patch->'recipient' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx_patch#>'{shipment,recipient}') = 'object' THEN v_ctx_patch#>'{shipment,recipient}' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx->'recipient') = 'object' THEN v_ctx->'recipient' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx#>'{shipment,recipient}') = 'object' THEN v_ctx#>'{shipment,recipient}' END, '{}'::jsonb)
    );
    v_payload_address JSONB := jsonb_strip_nulls(
      COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload->'address') = 'object' THEN v_materialized_payload->'address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload->'destination_address') = 'object' THEN v_materialized_payload->'destination_address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_materialized_payload#>'{shipment,recipient,address}') = 'object' THEN v_materialized_payload#>'{shipment,recipient,address}' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_resource->'address') = 'object' THEN v_resource->'address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_resource->'destination_address') = 'object' THEN v_resource->'destination_address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx_patch->'address') = 'object' THEN v_ctx_patch->'address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx_patch->'destination_address') = 'object' THEN v_ctx_patch->'destination_address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx->'address') = 'object' THEN v_ctx->'address' END, '{}'::jsonb)
      || COALESCE(CASE WHEN jsonb_typeof(v_ctx->'destination_address') = 'object' THEN v_ctx->'destination_address' END, '{}'::jsonb)
    );

    v_org UUID := COALESCE(
        NULLIF(v_ctx->>'organization_id', '')::UUID,
        NULLIF(v_ctx_patch->>'organization_id', '')::UUID
    );
    v_client UUID := COALESCE(
        NULLIF(v_ctx->>'client_id', '')::UUID,
        NULLIF(v_ctx_patch->>'client_id', '')::UUID
    );
    v_sender UUID := COALESCE(
        NULLIF(v_ctx->>'sender_id', '')::UUID,
        NULLIF(v_ctx_patch->>'sender_id', '')::UUID
    );
    v_planned_id UUID := COALESCE(
        NULLIF(v_ctx->>'planned_shipment_id', '')::UUID,
        NULLIF(v_ctx->>'planned_resource_id', '')::UUID,
        NULLIF(v_ctx_patch->>'planned_shipment_id', '')::UUID,
        NULLIF(v_ctx_patch->>'planned_resource_id', '')::UUID,
        NULLIF((v_ctx->'shipment'->>'id'), '')::UUID,
        NULLIF((v_ctx_patch->'shipment'->>'id'), '')::UUID
    );
    v_planned_tracking TEXT := COALESCE(
        NULLIF(v_ctx->>'planned_tracking_number', ''),
        NULLIF(v_ctx_patch->>'planned_tracking_number', ''),
        NULLIF((v_ctx->'shipment'->>'tracking_number'), ''),
        NULLIF((v_ctx_patch->'shipment'->>'tracking_number'), '')
    );
    v_service_type TEXT := COALESCE(
        NULLIF(v_ctx->>'service_type', ''),
        NULLIF(v_ctx_patch->>'service_type', ''),
        NULLIF(v_payload_shipment->>'service_type', ''),
        'delivery'
    );
    v_service_level TEXT := COALESCE(
        NULLIF(v_ctx->>'service_level', ''),
        NULLIF(v_ctx_patch->>'service_level', ''),
        NULLIF(v_payload_shipment->>'service_level', '')
    );
    v_provider_service_type TEXT;
    v_provider_service_level TEXT;
    v_status TEXT := COALESCE(NULLIF(v_ctx->>'initial_status', ''), 'pending');
    v_metadata_source UUID := COALESCE(
        NULLIF(v_ctx->>'webhook_id', '')::UUID,
        NULLIF(v_ctx_patch->>'webhook_id', '')::UUID
    );
    v_requested_by UUID := COALESCE(
        NULLIF(v_ctx->>'requested_by', '')::UUID,
        NULLIF(v_ctx_patch->>'requested_by', '')::UUID
    );

    v_client_reference TEXT := COALESCE(
        NULLIF(v_ctx->>'client_reference_number', ''),
        NULLIF(v_ctx_patch->>'client_reference_number', ''),
        NULLIF(v_ctx#>>'{shipment,client_reference_number}', ''),
        NULLIF(v_ctx_patch#>>'{shipment,client_reference_number}', ''),
        NULLIF(v_payload_shipment->>'client_reference_number', ''),
        NULLIF(v_payload_shipment->>'reference_number', ''),
        NULLIF(v_payload_shipment->>'external_id', ''),
        NULLIF(v_resource->>'client_reference_number', ''),
        NULLIF(v_resource#>>'{shipment,client_reference_number}', '')
    );
    v_carrier_reference TEXT := COALESCE(
        NULLIF(v_ctx->>'carrier_reference_number', ''),
        NULLIF(v_ctx_patch->>'carrier_reference_number', ''),
        NULLIF(v_ctx#>>'{shipment,carrier_reference_number}', ''),
        NULLIF(v_ctx_patch#>>'{shipment,carrier_reference_number}', ''),
        NULLIF(v_payload_shipment->>'carrier_reference_number', ''),
        NULLIF(v_payload_shipment->>'carrier_reference', ''),
        NULLIF(v_resource->>'carrier_reference_number', ''),
        NULLIF(v_resource#>>'{shipment,carrier_reference_number}', '')
    );

    -- Set by ui_create_shipment_v1 and the shipment import, never from a provider payload.
    v_reject_existing BOOLEAN := COALESCE(v_ctx#>>'{create_rules,reject_existing}', '') = 'true';
    v_owner_sender UUID := CASE
      WHEN v_ctx#>>'{create_rules,recipient_owner}' = 'sender' THEN v_sender
    END;
    v_recipient_id UUID := COALESCE(
        NULLIF(v_ctx->>'recipient_id', '')::UUID,
        NULLIF(v_ctx_patch->>'recipient_id', '')::UUID,
        NULLIF(v_payload_recipient->>'id', '')::UUID
    );
    v_recipient_external_id TEXT := NULLIF(btrim(COALESCE(v_payload_recipient->>'external_id', '')), '');
    v_recipient_name TEXT := NULLIF(btrim(COALESCE(v_payload_recipient->>'name', '')), '');
    v_recipient_phone TEXT := COALESCE(
        NULLIF(btrim(COALESCE(v_payload_recipient->>'phone_number', '')), ''),
        NULLIF(btrim(COALESCE(v_payload_recipient->>'phone', '')), '')
    );
    v_recipient_phone_normalized TEXT;
    v_recipient_email TEXT := NULLIF(btrim(COALESCE(v_payload_recipient->>'email', '')), '');

    v_address_line1 TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'line1', v_payload_address->>'normalized_line1', '')), '');
    v_address_line2 TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'line2', v_payload_address->>'normalized_line2', '')), '');
    v_address_district TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'district', '')), '');
    v_address_city TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'city', '')), '');
    v_address_province TEXT := COALESCE(
        NULLIF(btrim(v_payload_address->>'province'), ''),
        NULLIF(btrim(v_payload_address->>'region'), ''),
        v_address_city
    );
    v_address_postal_code TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'postal_code', '')), '');
    v_address_country TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'country_code', v_payload_address->>'country', '')), '');
    v_address_directions TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'additional_directions', v_payload_address->>'directions', '')), '');
    v_address_lat_text TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'lat', v_payload_address->>'latitude', '')), '');
    v_address_lng_text TEXT := NULLIF(btrim(COALESCE(v_payload_address->>'lng', v_payload_address->>'longitude', '')), '');
    v_address_lat NUMERIC;
    v_address_lng NUMERIC;
    v_address_sa_short_code TEXT;
    v_address_geocoding_policy JSONB;
    v_address_short_plugin JSONB;
    v_address_coordinates geography;
    v_destination_address_id UUID;

    v_cod_amount_text TEXT := NULLIF(btrim(COALESCE(v_payload_shipment->>'cod_amount', v_payload_shipment->>'cash_on_delivery_amount', '')), '');
    v_cod_amount NUMERIC;
    v_cod_currency TEXT := COALESCE(
      NULLIF(btrim(COALESCE(v_payload_shipment->>'cod_currency', '')), ''),
      NULLIF(btrim(COALESCE(v_payload_shipment->>'currency', '')), '')
    );

    v_logistics_refs JSONB;
    v_reference_map JSONB := '{}'::jsonb;
    v_refs JSONB := '{}'::jsonb;
    v_ref_meta JSONB;
    v_input_metadata JSONB := '{}'::jsonb;

    v_correlation_id UUID;
    v_row_id UUID;
    v_tracking_number TEXT;
    v_operation TEXT := 'inserted';
    v_result public.workflow_handler_response;
BEGIN
    BEGIN
      v_correlation_id := NULLIF(v_ctx->>'correlation_id', '')::UUID;
    EXCEPTION
      WHEN others THEN
        v_correlation_id := NULL;
    END;
    IF v_correlation_id IS NULL THEN
      BEGIN
        v_correlation_id := NULLIF(v_ctx_patch->>'correlation_id', '')::UUID;
      EXCEPTION
        WHEN others THEN
          v_correlation_id := NULL;
      END;
    END IF;

    IF v_recipient_phone IS NOT NULL THEN
      v_recipient_phone_normalized := public.normalize_phone_number(v_recipient_phone);
    END IF;

    IF v_cod_amount_text IS NOT NULL THEN
      IF v_cod_amount_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        v_cod_amount := v_cod_amount_text::NUMERIC;
      ELSE
        RAISE EXCEPTION 'execute_shipment_create_v1 cod_amount must be numeric';
      END IF;
    END IF;

    IF v_address_lat_text IS NOT NULL THEN
      IF v_address_lat_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        v_address_lat := v_address_lat_text::NUMERIC;
      ELSE
        RAISE EXCEPTION 'execute_shipment_create_v1 address.lat must be numeric';
      END IF;
    END IF;
    IF v_address_lng_text IS NOT NULL THEN
      IF v_address_lng_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        v_address_lng := v_address_lng_text::NUMERIC;
      ELSE
        RAISE EXCEPTION 'execute_shipment_create_v1 address.lng must be numeric';
      END IF;
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM public.lookup_values lv
        JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
       WHERE ld.category = 'service_type'
         AND lv.value = v_service_type
         AND COALESCE(lv.status, 'active') = 'active'
    ) THEN
      v_provider_service_type := v_service_type;
      v_service_type := 'delivery';
    END IF;

    IF v_service_level IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
           FROM public.lookup_values lv
           JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
          WHERE ld.category = 'service_level'
            AND lv.value = v_service_level
            AND COALESCE(lv.status, 'active') = 'active'
       ) THEN
      v_provider_service_level := v_service_level;
      IF v_provider_service_type IS NOT NULL
         AND EXISTS (
           SELECT 1
             FROM public.lookup_values lv
             JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
            WHERE ld.category = 'service_level'
              AND lv.value = v_provider_service_type
              AND COALESCE(lv.status, 'active') = 'active'
         ) THEN
        v_service_level := v_provider_service_type;
      ELSE
        v_service_level := NULL;
      END IF;
    END IF;

    IF v_provider_service_type IS NOT NULL OR v_provider_service_level IS NOT NULL THEN
      v_input_metadata := v_input_metadata || jsonb_strip_nulls(jsonb_build_object(
        'provider_service_type', v_provider_service_type,
        'provider_service_level', v_provider_service_level
      ));
    END IF;

    IF v_org IS NULL OR v_client IS NULL OR v_planned_tracking IS NULL THEN
        v_result.status := 'failed';
        v_result.last_error := format(
          'execute_shipment_create_v1: missing required context (org %s, client %s, tracking %s)',
          COALESCE(v_org::TEXT, '<NULL>'),
          COALESCE(v_client::TEXT, '<NULL>'),
          COALESCE(v_planned_tracking, '<NULL>')
        );
        v_result.operation_result := jsonb_build_object(
          'reason', 'missing_required_context_failed_webhook_inbox',
          'error', v_result.last_error,
          'webhook_id', v_metadata_source,
          'organization_id', v_org,
          'client_id', v_client,
          'planned_tracking_number', v_planned_tracking
        );
        v_result.context_patch := jsonb_build_object(
          'shipment_create_error', v_result.operation_result
        );

        IF v_metadata_source IS NOT NULL THEN
          UPDATE public.webhook_inbox wi
             SET processing_status = 'failed',
                 processed_at = COALESCE(wi.processed_at, now()),
                 error_message = v_result.last_error,
                 updated_at = now()
           WHERE wi.id = v_metadata_source
             AND wi.processing_status IS DISTINCT FROM 'succeeded';

          IF v_org IS NOT NULL THEN
            PERFORM public.log_decision(
              p_organization_id := v_org,
              p_decision_category := 'webhook_processing',
              p_resource_type := 'webhook_inbox',
              p_resource_id := v_metadata_source,
              p_decision_point := 'shipment_create_context',
              p_decision_outcome := 'failed',
              p_performed_by_system := 'workflow_handlers.execute_shipment_create_v1',
              p_correlation_id := v_correlation_id,
              p_decision_inputs := v_result.operation_result,
              p_decision_reason := v_result.last_error
            );
          END IF;
        END IF;

        RETURN v_result;
    END IF;

    IF v_planned_id IS NULL THEN
        v_planned_id := gen_random_uuid();
    END IF;

    v_address_sa_short_code := public.address_sa_short_code_from_payload_v1(v_payload_address);
    v_address_coordinates := public.address_coordinates_from_payload_v1(v_payload_address);
    IF v_address_sa_short_code IS NOT NULL THEN
      v_address_geocoding_policy := COALESCE(
        public.resolve_settings('geocoding_policy', 'client', v_client),
        public.resolve_settings('geocoding_policy', 'tenant', v_org),
        public.resolve_settings('geocoding_policy', 'global', NULL),
        '{}'::jsonb
      );
      v_address_short_plugin := workflow_handlers.geocoding_get_plugin(v_address_geocoding_policy, 'short_code');
      v_address_sa_short_code := public.geocoding_normalize_candidate_code(
        v_address_sa_short_code,
        NULLIF(v_address_short_plugin->'params'->>'code_regex', '')
      );
    END IF;

    IF v_recipient_id IS NOT NULL THEN
      PERFORM 1
        FROM public.recipients r
       WHERE r.id = v_recipient_id
         AND r.client_id = v_client
         AND r.organization_id = v_org;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'execute_shipment_create_v1 recipient % is outside shipment client scope', v_recipient_id;
      END IF;
    END IF;

    IF v_recipient_id IS NULL AND v_recipient_external_id IS NOT NULL THEN
      SELECT r.id
        INTO v_recipient_id
        FROM public.recipients r
       WHERE r.client_id = v_client
         AND r.external_id = v_recipient_external_id
       ORDER BY r.created_at ASC, r.id ASC
       LIMIT 1;
    END IF;

    IF v_recipient_id IS NULL AND v_recipient_phone_normalized IS NOT NULL THEN
      -- A sender's own entry is reused only when it says the same thing.
      SELECT r.id
        INTO v_recipient_id
        FROM public.recipients r
       WHERE r.client_id = v_client
         AND public.normalize_phone_number(r.phone_number) = v_recipient_phone_normalized
         AND r.owner_sender_id IS NOT DISTINCT FROM v_owner_sender
         AND (v_owner_sender IS NULL OR (
           r.name = v_recipient_name AND r.email IS NOT DISTINCT FROM v_recipient_email
         ))
       ORDER BY r.created_at ASC, r.id ASC
       LIMIT 1;
    END IF;

    IF v_recipient_id IS NULL AND v_recipient_name IS NOT NULL AND v_recipient_phone IS NOT NULL THEN
      INSERT INTO public.recipients (
        organization_id,
        client_id,
        external_id,
        name,
        phone_number,
        phone_validation_status,
        email,
        owner_sender_id
      )
      VALUES (
        v_org,
        v_client,
        v_recipient_external_id,
        v_recipient_name,
        v_recipient_phone,
        'pending',
        v_recipient_email,
        v_owner_sender
      )
      ON CONFLICT DO NOTHING
      RETURNING id INTO v_recipient_id;

      IF v_recipient_id IS NULL AND v_recipient_phone_normalized IS NOT NULL THEN
        SELECT r.id
          INTO v_recipient_id
          FROM public.recipients r
         WHERE r.client_id = v_client
           AND r.phone_number_normalized = v_recipient_phone_normalized
         ORDER BY r.created_at ASC, r.id ASC
         LIMIT 1;
      END IF;
    END IF;

    IF v_address_line1 IS NOT NULL
       OR v_address_city IS NOT NULL
       OR v_address_district IS NOT NULL
       OR v_address_postal_code IS NOT NULL THEN
      INSERT INTO public.addresses (
        organization_id,
        client_id,
        raw_input,
        sa_short_code,
        normalized_line1,
        normalized_line2,
        line1,
        line2,
        district,
        city,
        province,
        postal_code,
        country,
        additional_directions,
        validation_status,
        is_pii,
        coordinates
      )
      VALUES (
        v_org,
        v_client,
        NULLIF(btrim(concat_ws(', ', v_address_line1, v_address_line2, v_address_district, v_address_city, v_address_province, v_address_country)), ''),
        v_address_sa_short_code,
        v_address_line1,
        v_address_line2,
        v_address_line1,
        v_address_line2,
        v_address_district,
        v_address_city,
        v_address_province,
        v_address_postal_code,
        COALESCE(v_address_country, 'SA'),
        v_address_directions,
        'pending',
        TRUE,
        COALESCE(
          v_address_coordinates,
          CASE
            WHEN v_address_lat IS NOT NULL AND v_address_lng IS NOT NULL
              THEN ST_SetSRID(ST_MakePoint(v_address_lng, v_address_lat), 4326)::geography
            ELSE NULL
          END
        )
      )
      RETURNING id INTO v_destination_address_id;
    END IF;

    IF v_metadata_source IS NOT NULL
       AND (v_recipient_id IS NULL OR v_destination_address_id IS NULL) THEN
      v_result.status := 'failed';
      v_result.last_error := 'execute_shipment_create_v1: missing required webhook shipment recipient/address';
      v_result.operation_result := jsonb_build_object(
        'reason', 'missing_required_webhook_party_address_failed_webhook_inbox',
        'error', v_result.last_error,
        'webhook_id', v_metadata_source
      );
      RETURN v_result;
    END IF;

    IF jsonb_typeof(v_resource->'references') = 'object' THEN
      v_reference_map := v_reference_map || v_resource->'references';
    END IF;
    IF jsonb_typeof(v_ctx->'references') = 'object' THEN
      v_reference_map := v_reference_map || v_ctx->'references';
    END IF;
    IF jsonb_typeof(v_ctx_patch->'references') = 'object' THEN
      v_reference_map := v_reference_map || v_ctx_patch->'references';
    END IF;
    IF jsonb_typeof(v_payload_shipment->'references') = 'object' THEN
      v_reference_map := v_reference_map || v_payload_shipment->'references';
    END IF;
    IF jsonb_typeof(v_resource->'metadata') = 'object' THEN
      v_input_metadata := v_input_metadata || v_resource->'metadata';
    END IF;
    IF jsonb_typeof(v_ctx->'metadata') = 'object' THEN
      v_input_metadata := v_input_metadata || v_ctx->'metadata';
    END IF;
    IF jsonb_typeof(v_ctx_patch->'metadata') = 'object' THEN
      v_input_metadata := v_input_metadata || v_ctx_patch->'metadata';
    END IF;

    v_logistics_refs := NULL;
    IF jsonb_typeof(v_resource->'logistics_reference_numbers') = 'array' THEN
      v_logistics_refs := v_resource->'logistics_reference_numbers';
    ELSIF jsonb_typeof(v_resource->'logistics_reference_number') IN ('array', 'string') THEN
      v_logistics_refs := v_resource->'logistics_reference_number';
    ELSIF jsonb_typeof(v_ctx->'logistics_reference_numbers') = 'array' THEN
      v_logistics_refs := v_ctx->'logistics_reference_numbers';
    ELSIF jsonb_typeof(v_ctx->'logistics_reference_number') IN ('array', 'string') THEN
      v_logistics_refs := v_ctx->'logistics_reference_number';
    ELSIF jsonb_typeof(v_ctx_patch->'logistics_reference_numbers') = 'array' THEN
      v_logistics_refs := v_ctx_patch->'logistics_reference_numbers';
    ELSIF jsonb_typeof(v_ctx_patch->'logistics_reference_number') IN ('array', 'string') THEN
      v_logistics_refs := v_ctx_patch->'logistics_reference_number';
    END IF;

    v_refs := jsonb_strip_nulls(
      v_reference_map || jsonb_build_object(
        'client_reference_number', NULLIF(btrim(v_client_reference), ''),
        'carrier_reference_number', NULLIF(btrim(v_carrier_reference), '')
      )
    );
    IF v_logistics_refs IS NOT NULL THEN
      v_refs := jsonb_strip_nulls(v_refs || jsonb_build_object('logistics_reference_number', v_logistics_refs));
    END IF;

    SELECT resolved.shipment_id, resolved.tracking_number, resolved.operation
      INTO v_row_id, v_tracking_number, v_operation
      FROM public.resolve_shipment_create_duplicate_v1(
        v_client,
        v_planned_tracking,
        v_client_reference
      ) AS resolved
     LIMIT 1;

    IF v_row_id IS NULL THEN
      BEGIN
        INSERT INTO public.shipments (
            id,
            organization_id,
            client_id,
            sender_id,
            service_type,
            service_level,
            tracking_number,
            carrier_reference_number,
            client_reference_number,
            recipient_id,
            destination_address_id,
            cod_amount,
            cod_currency,
            status,
            box_count,
            metadata
        )
        VALUES (
            v_planned_id,
            v_org,
            v_client,
            v_sender,
            v_service_type,
            v_service_level,
            v_planned_tracking,
            NULLIF(btrim(v_carrier_reference), ''),
            NULLIF(btrim(v_client_reference), ''),
            v_recipient_id,
            v_destination_address_id,
            v_cod_amount,
            COALESCE(v_cod_currency, public.default_shipment_cod_currency_v1()),
            v_status,
            1,
            jsonb_strip_nulls(
              v_input_metadata ||
              jsonb_build_object(
                'created_by', 'workflow',
                'workflow_run_id', p_run.id,
                'source_webhook_id', v_metadata_source,
                'requested_by', v_requested_by,
                'correlation_id', v_correlation_id,
                'provider_payload', jsonb_strip_nulls(jsonb_build_object(
                  'shipment', NULLIF(v_payload_shipment, '{}'::jsonb),
                  'recipient_external_id', v_recipient_external_id,
                  'destination_address_id', v_destination_address_id
                ))
              )
            )
        );
      EXCEPTION
        WHEN unique_violation THEN
          SELECT resolved.shipment_id, resolved.tracking_number, resolved.operation
            INTO v_row_id, v_tracking_number, v_operation
            FROM public.resolve_shipment_create_duplicate_v1(
              v_client,
              v_planned_tracking,
              v_client_reference
            ) AS resolved
           LIMIT 1;

          IF v_row_id IS NULL THEN
            RAISE;
          END IF;
      END;

      IF v_row_id IS NULL THEN
        v_row_id := v_planned_id;
        v_tracking_number := v_planned_tracking;
      END IF;
    END IF;

    IF v_reject_existing AND v_operation IN ('reused', 'reused_client_reference') THEN
      RAISE EXCEPTION 'client_reference_in_use' USING ERRCODE = '23505';
    END IF;

    UPDATE public.shipments
       SET recipient_id = COALESCE(public.shipments.recipient_id, v_recipient_id),
           destination_address_id = COALESCE(public.shipments.destination_address_id, v_destination_address_id),
           cod_amount = COALESCE(public.shipments.cod_amount, v_cod_amount),
           cod_currency = COALESCE(NULLIF(public.shipments.cod_currency, ''), v_cod_currency),
           service_level = COALESCE(NULLIF(public.shipments.service_level, ''), v_service_level),
           metadata = jsonb_strip_nulls(
             COALESCE(public.shipments.metadata, '{}'::jsonb)
             || v_input_metadata
             || jsonb_build_object(
               'provider_payload', jsonb_strip_nulls(jsonb_build_object(
                 'shipment', NULLIF(v_payload_shipment, '{}'::jsonb),
                 'recipient_external_id', v_recipient_external_id,
                 'recipient_id', v_recipient_id,
                 'destination_address_id', v_destination_address_id,
                 'workflow_run_id', p_run.id,
                 'webhook_id', v_metadata_source,
                 'correlation_id', v_correlation_id
               ))
             )
           ),
           updated_at = now()
     WHERE id = v_row_id
       AND client_id = v_client;

    IF v_operation = 'reused' THEN
      PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'shipment_create',
        p_resource_type := 'shipment',
        p_resource_id := v_row_id,
        p_decision_point := 'tracking_unique',
        p_decision_outcome := 'reused_existing_shipment',
        p_performed_by_system := 'workflow_handlers.execute_shipment_create_v1',
        p_correlation_id := v_correlation_id,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'planned_shipment_id', v_planned_id,
          'planned_tracking_number', v_planned_tracking,
          'client_reference_number', NULLIF(btrim(v_client_reference), '')
        )),
        p_decision_reason := 'tracking_number already exists for this client',
        p_settings_resolution_id := NULL
      );
    ELSIF v_operation = 'reused_client_reference' THEN
      PERFORM public.log_decision(
        p_organization_id := v_org,
        p_decision_category := 'shipment_create',
        p_resource_type := 'shipment',
        p_resource_id := v_row_id,
        p_decision_point := 'client_reference_unique',
        p_decision_outcome := 'reused_existing_shipment',
        p_performed_by_system := 'workflow_handlers.execute_shipment_create_v1',
        p_correlation_id := v_correlation_id,
        p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
          'planned_shipment_id', v_planned_id,
          'planned_tracking_number', v_planned_tracking,
          'client_reference_number', NULLIF(btrim(v_client_reference), ''),
          'existing_tracking_number', v_tracking_number
        )),
        p_decision_reason := 'client_reference_number already exists for this client',
        p_settings_resolution_id := NULL
      );
    END IF;

    UPDATE public.shipments
       SET client_reference_number = COALESCE(NULLIF(btrim(public.shipments.client_reference_number), ''), NULLIF(btrim(v_client_reference), ''), public.shipments.client_reference_number),
           carrier_reference_number = COALESCE(NULLIF(btrim(public.shipments.carrier_reference_number), ''), NULLIF(btrim(v_carrier_reference), ''), public.shipments.carrier_reference_number),
           updated_at = now()
     WHERE id = v_row_id
       AND client_id = v_client
       AND (
         ((public.shipments.client_reference_number IS NULL OR btrim(public.shipments.client_reference_number) = '') AND NULLIF(btrim(v_client_reference), '') IS NOT NULL)
         OR ((public.shipments.carrier_reference_number IS NULL OR btrim(public.shipments.carrier_reference_number) = '') AND NULLIF(btrim(v_carrier_reference), '') IS NOT NULL)
       );

    IF v_row_id IS NOT NULL AND v_refs IS NOT NULL AND v_refs <> '{}'::jsonb THEN
      v_ref_meta := jsonb_strip_nulls(jsonb_build_object(
        'source', 'workflow',
        'workflow_run_id', p_run.id,
        'workflow_run_step_id', p_step.id,
        'webhook_id', v_metadata_source,
        'requested_by', v_requested_by,
        'correlation_id', v_correlation_id
      ));

      PERFORM public.upsert_shipment_reference_numbers_v1(
        p_organization_id := v_org,
        p_client_id := v_client,
        p_shipment_id := v_row_id,
        p_reference_map := v_refs,
        p_source_type := 'workflow',
        p_source_id := NULL,
        p_metadata := v_ref_meta
      );
    END IF;

    IF v_metadata_source IS NOT NULL THEN
      UPDATE public.webhook_inbox wi
         SET processing_status = 'succeeded',
             processed_at = COALESCE(wi.processed_at, now()),
             error_message = NULL
       WHERE wi.id = v_metadata_source
         AND wi.processing_status IS DISTINCT FROM 'failed';
    END IF;

    v_result.status := 'completed';
    v_result.workflow_status := CASE
      WHEN v_operation IN ('reused', 'reused_client_reference')
           AND v_planned_id IS NOT NULL
           AND v_row_id <> v_planned_id THEN 'completed'
      ELSE NULL
    END;
    v_result.next_run_at := NULL;
    v_result.operation_result := jsonb_strip_nulls(jsonb_build_object(
        'shipment_id', v_row_id,
        'tracking_number', v_tracking_number,
        'operation', v_operation,
        'recipient_id', v_recipient_id,
        'destination_address_id', v_destination_address_id,
        'cod_amount', v_cod_amount,
        'cod_currency', v_cod_currency
    ));
    v_result.context_patch := jsonb_build_object(
        'shipment', jsonb_strip_nulls(jsonb_build_object(
            'id', v_row_id,
            'tracking_number', v_tracking_number,
            'client_reference_number', NULLIF(btrim(v_client_reference), '')
        )),
        'recipient_id', v_recipient_id,
        'destination_address_id', v_destination_address_id
    );
    v_result.last_error := NULL;
    v_result.retry_attempt := 1;
    v_result.max_retries := 1;

    RETURN v_result;
END;
$function$;

-------------------------------------------------------------------------------
-- 5) Create RPC: either capability, recipient and cod objects.
-------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.ui_create_shipment_v1(p_client_id uuid DEFAULT NULL::uuid, p_sender_id uuid DEFAULT NULL::uuid, p_service_type text DEFAULT NULL::text, p_tracking_number text DEFAULT NULL::text, p_client_reference_number text DEFAULT NULL::text, p_carrier_reference_number text DEFAULT NULL::text, p_status text DEFAULT NULL::text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_org_id UUID := public.current_user_org_id();
  v_template_id UUID;
  v_client_id UUID := p_client_id;
  v_sender_id UUID := p_sender_id;
  v_sender_client_id UUID;
  v_sender_status TEXT;
  v_sender_org_id UUID;
  v_service_type TEXT := COALESCE(NULLIF(btrim(COALESCE(p_service_type, '')), ''), 'delivery');
  v_status TEXT := COALESCE(NULLIF(btrim(COALESCE(p_status, '')), ''), 'pending');
  v_tracking_number TEXT := NULLIF(btrim(COALESCE(p_tracking_number, '')), '');
  v_client_reference_number TEXT := NULLIF(btrim(COALESCE(p_client_reference_number, '')), '');
  v_carrier_reference_number TEXT := NULLIF(btrim(COALESCE(p_carrier_reference_number, '')), '');
  v_metadata JSONB := CASE
    WHEN jsonb_typeof(COALESCE(p_metadata, '{}'::jsonb)) = 'object' THEN COALESCE(p_metadata, '{}'::jsonb)
    ELSE '{}'::jsonb
  END;
  v_correlation_id UUID := gen_random_uuid();
  v_run_id UUID;
  v_context JSONB;
  v_run_context JSONB := '{}'::jsonb;
  v_progress JSONB;
  v_create_result JSONB := '{}'::jsonb;
  v_shipment_id UUID;
  v_attempt INT;
  v_workflow_status TEXT;
  v_operation TEXT;
  v_destination_address JSONB := v_metadata->'destination_address';
  v_create_only BOOLEAN := FALSE;
  v_client_status TEXT;
  v_recipient JSONB := v_metadata->'recipient';
  v_cod JSONB := v_metadata->'cod';
  v_existing_id UUID;
  v_existing_tracking TEXT;
  v_existing_sender_id UUID;
  v_offering_id UUID;
  v_recipient_id UUID;
  v_dry_run BOOLEAN := lower(COALESCE(v_metadata#>>'{ui,dry_run}', 'false')) IN ('true', 't', '1', 'yes', 'on');
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'ui_create_shipment_v1 requires authenticated user';
  END IF;

  -- shipments.create is the narrow permission: own scope, new shipments only. Without either key
  -- the original shipments.write denial is raised.
  v_create_only := NOT public.request_role_is_service_v1()
    AND NOT public.user_has_capability_v1('shipments.write', v_scope_type, v_scope_id)
    AND public.user_has_capability_v1('shipments.create', v_scope_type, v_scope_id);
  IF NOT v_create_only THEN
    PERFORM public.assert_capability_v1('shipments.write', v_scope_type, v_scope_id);
  END IF;

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'ui_create_shipment_v1 requires organization context';
  END IF;

  IF v_create_only THEN
    IF COALESCE(v_scope_type, '') NOT IN ('client', 'sender') OR v_scope_id IS NULL THEN
      RAISE EXCEPTION 'shipment_create_scope_required'
        USING ERRCODE = '42501', HINT = 'Creating shipments with this permission needs a client or sender account.';
    END IF;
    IF v_tracking_number IS NOT NULL OR v_carrier_reference_number IS NOT NULL THEN
      RAISE EXCEPTION 'shipment_create_identifier_not_allowed'
        USING ERRCODE = '22023', HINT = 'Tracking and carrier numbers are assigned by the system.';
    END IF;
    IF v_metadata ?| ARRAY['recipient_id', 'cod_amount', 'cod_currency'] THEN
      RAISE EXCEPTION 'shipment_create_field_not_allowed'
        USING ERRCODE = '22023', HINT = 'Send recipient and cod objects instead.';
    END IF;
    IF length(v_client_reference_number) > 120 OR length(v_metadata::TEXT) > 16384 THEN
      RAISE EXCEPTION 'shipment_create_input_too_long' USING ERRCODE = '22023';
    END IF;
    IF v_destination_address IS NULL OR jsonb_typeof(v_destination_address) = 'null' THEN
      RAISE EXCEPTION 'destination_address_required' USING ERRCODE = '22023';
    END IF;
    IF v_recipient IS NULL OR jsonb_typeof(v_recipient) = 'null' THEN
      RAISE EXCEPTION 'recipient_required' USING ERRCODE = '22023';
    END IF;
    v_status := 'pending';
    -- Only the fields this path understands are stored on the shipment.
    v_metadata := jsonb_strip_nulls(jsonb_build_object(
      'service_offering_id', v_metadata->'service_offering_id',
      'destination_address', v_destination_address,
      'ui', CASE WHEN v_metadata#>'{ui,dry_run}' IS NOT NULL
        THEN jsonb_build_object('dry_run', v_metadata#>'{ui,dry_run}') END
    ));
    v_dry_run := lower(COALESCE(v_metadata#>>'{ui,dry_run}', 'false')) IN ('true', 't', '1', 'yes', 'on');
  END IF;

  -- Contact and payment inputs go to the workflow, never into stored shipment metadata.
  v_metadata := v_metadata - 'recipient' - 'cod';

  IF v_scope_type = 'client' AND v_scope_id IS NOT NULL THEN
    IF v_client_id IS NOT NULL AND v_client_id <> v_scope_id THEN
      RAISE EXCEPTION 'ui_create_shipment_v1 client scope cannot create for another client';
    END IF;
    v_client_id := v_scope_id;
  END IF;

  IF v_scope_type = 'sender' AND v_scope_id IS NOT NULL THEN
    IF v_sender_id IS NOT NULL AND v_sender_id <> v_scope_id THEN
      RAISE EXCEPTION 'ui_create_shipment_v1 sender scope cannot create for another sender';
    END IF;
    v_sender_id := v_scope_id;
  END IF;

  IF v_sender_id IS NOT NULL THEN
    SELECT s.client_id, c.organization_id, s.status
      INTO v_sender_client_id, v_sender_org_id, v_sender_status
      FROM public.senders s
      JOIN public.clients c ON c.id = s.client_id
     WHERE s.id = v_sender_id
     LIMIT 1;

    IF v_sender_client_id IS NULL THEN
      RAISE EXCEPTION 'ui_create_shipment_v1 sender not found';
    END IF;
    IF v_sender_org_id IS DISTINCT FROM v_org_id THEN
      RAISE EXCEPTION 'ui_create_shipment_v1 sender is outside the current organization';
    END IF;
    IF v_sender_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'ui_create_shipment_v1 sender is inactive'
        USING ERRCODE = '42501';
    END IF;
    IF v_client_id IS NULL THEN
      v_client_id := v_sender_client_id;
    ELSIF v_client_id <> v_sender_client_id THEN
      RAISE EXCEPTION 'ui_create_shipment_v1 sender must belong to the selected client';
    END IF;
  END IF;

  IF v_client_id IS NULL THEN
    RAISE EXCEPTION 'ui_create_shipment_v1 requires client_id';
  END IF;

  SELECT c.status
    INTO v_client_status
    FROM public.clients c
   WHERE c.id = v_client_id
     AND c.organization_id = v_org_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ui_create_shipment_v1 client is outside the current organization';
  END IF;
  IF v_create_only AND v_client_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'ui_create_shipment_v1 client is inactive' USING ERRCODE = '42501';
  END IF;

  v_recipient := public.shipment_create_recipient_v1(v_recipient, v_org_id);
  v_cod := public.shipment_create_cod_v1(v_cod, v_org_id);

  SELECT id
    INTO v_template_id
    FROM public.workflow_templates
   WHERE name = 'shipment_manual_create_v1'
   LIMIT 1;

  IF v_template_id IS NULL THEN
    RAISE EXCEPTION 'ui_create_shipment_v1 workflow template shipment_manual_create_v1 not found';
  END IF;

  PERFORM set_config('request.correlation_id', v_correlation_id::text, true);

  v_context := jsonb_strip_nulls(
    jsonb_build_object(
      'trigger_source', 'manual',
      'correlation_id', v_correlation_id,
      'organization_id', v_org_id,
      'client_id', v_client_id,
      'sender_id', v_sender_id,
      'requested_by', auth.uid(),
      'service_type', v_service_type,
      'initial_status', v_status,
      'planned_tracking_number', v_tracking_number,
      'client_reference_number', v_client_reference_number,
      'carrier_reference_number', v_carrier_reference_number,
      'payload', jsonb_build_object(
        'resource', jsonb_strip_nulls(
          jsonb_build_object(
            'type', 'shipment',
            'service_type', v_service_type,
            'tracking_number', v_tracking_number,
            'client_reference_number', v_client_reference_number,
            'carrier_reference_number', v_carrier_reference_number,
            'status', v_status,
            'metadata', jsonb_strip_nulls(
              v_metadata
              || jsonb_build_object(
                'source', 'ui.manual_create',
                'requested_by', auth.uid(),
                'correlation_id', v_correlation_id
              )
            )
          )
        )
      ),
      'ui', jsonb_build_object(
        'source', 'shipment_manual_create',
        'workflow_template_id', v_template_id
      )
    )
  );

  IF v_destination_address IS NOT NULL THEN
    IF jsonb_typeof(v_destination_address) IS DISTINCT FROM 'object'
       OR v_destination_address = '{}'::jsonb THEN
      RAISE EXCEPTION 'destination_address must be a nonempty object' USING ERRCODE = '22023';
    END IF;
    IF NULLIF(btrim(v_destination_address->>'line1'), '') IS NULL
       OR NULLIF(btrim(v_destination_address->>'city'), '') IS NULL THEN
      RAISE EXCEPTION 'destination_address requires line1 and city' USING ERRCODE = '22023';
    END IF;
    PERFORM public.address_coordinates_from_payload_v1(v_destination_address);
    PERFORM public.address_sa_short_code_from_payload_v1(v_destination_address);
    v_context := v_context || jsonb_build_object('destination_address', v_destination_address);
  END IF;

  v_offering_id := NULLIF(btrim(v_metadata->>'service_offering_id'), '')::UUID;
  v_recipient_id := NULLIF(btrim(v_metadata->>'recipient_id'), '')::UUID;

  IF v_offering_id IS NOT NULL THEN
    PERFORM public.resolve_service_offering_context_v1(v_org_id, v_offering_id);
  END IF;

  IF v_recipient_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.recipients r
    WHERE r.id = v_recipient_id AND r.organization_id = v_org_id AND r.client_id = v_client_id
  ) THEN
    RAISE EXCEPTION 'ui_create_shipment_v1 recipient is outside the selected client' USING ERRCODE = '42501';
  END IF;

  IF v_recipient_id IS NOT NULL AND v_recipient IS NOT NULL THEN
    RAISE EXCEPTION 'recipient_ambiguous'
      USING ERRCODE = '22023', HINT = 'Send either recipient or recipient_id.';
  END IF;

  -- A create-only caller never touches an existing shipment. The lock makes a double submit see the first one.
  IF v_create_only AND v_client_reference_number IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'shipment_create_reference:' || v_client_id::TEXT || ':' || upper(v_client_reference_number), 0));
    SELECT found.shipment_id, s.tracking_number, s.sender_id
      INTO v_existing_id, v_existing_tracking, v_existing_sender_id
      FROM public.find_shipment_by_client_reference_v1(v_client_id, v_client_reference_number) AS found
      JOIN public.shipments s ON s.id = found.shipment_id AND s.client_id = v_client_id
     LIMIT 1;
    IF v_existing_id IS NOT NULL THEN
      IF v_existing_sender_id IS DISTINCT FROM v_sender_id THEN
        RAISE EXCEPTION 'client_reference_in_use'
          USING ERRCODE = '23505', HINT = 'Use a different reference number.';
      END IF;
      RETURN jsonb_build_object(
        'status', 'shipment_exists',
        'operation', 'reused_client_reference',
        'shipment_id', v_existing_id,
        'tracking_number', v_existing_tracking,
        'client_reference_number', v_client_reference_number
      );
    END IF;
  END IF;

  IF v_dry_run THEN
    RETURN jsonb_strip_nulls(jsonb_build_object(
      'status', 'shipment_create_preview',
      'dry_run', TRUE,
      'workflow_template_id', v_template_id,
      'correlation_id', v_correlation_id,
      'organization_id', v_org_id,
      'client_id', v_client_id,
      'sender_id', v_sender_id,
      'recipient_id', v_recipient_id,
      'service_type', v_service_type,
      'service_offering_id', v_offering_id,
      'client_reference_number', v_client_reference_number,
      'carrier_reference_number', v_carrier_reference_number,
      'tracking_number', v_tracking_number,
      'tracking_will_be_reserved', v_tracking_number IS NULL,
      'recipient', v_recipient,
      'cod', v_cod,
      'metadata', v_metadata
    ));
  END IF;

  v_context := jsonb_strip_nulls(v_context || jsonb_build_object(
    'recipient_id', v_recipient_id,
    'shipment', NULLIF(jsonb_strip_nulls(jsonb_build_object(
      'cod_amount', COALESCE(v_cod->'amount', v_metadata->'cod_amount'),
      'cod_currency', COALESCE(v_cod->'currency', v_metadata->'cod_currency')
    )), '{}'::jsonb),
    'recipient', v_recipient,
    'create_rules', NULLIF(jsonb_strip_nulls(jsonb_build_object(
      'reject_existing', CASE WHEN v_create_only THEN TRUE END,
      'recipient_owner', CASE WHEN v_recipient IS NOT NULL AND v_sender_id IS NOT NULL THEN 'sender' END
    )), '{}'::jsonb)
  ));

  v_run_id := public.start_workflow_run(v_template_id, v_context);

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
    WHEN others THEN
      v_shipment_id := NULL;
  END;

  IF v_shipment_id IS NULL AND v_client_id IS NOT NULL AND NOT v_create_only THEN
    SELECT resolved.shipment_id, resolved.operation
      INTO v_shipment_id, v_operation
      FROM public.resolve_shipment_create_duplicate_v1(
        v_client_id,
        COALESCE(NULLIF(v_run_context#>>'{shipment,tracking_number}', ''), v_tracking_number),
        v_client_reference_number
      ) AS resolved
     LIMIT 1;
  END IF;

  -- Workflow runs are readable across the organization, so the contact details leave the run once used.
  IF v_recipient IS NOT NULL AND v_create_result->>'shipment_id' IS NOT NULL THEN
    UPDATE public.workflow_runs SET context = context - 'recipient' WHERE id = v_run_id;
  END IF;

  v_operation := COALESCE(
    v_create_result->>'operation',
    v_operation,
    CASE WHEN v_shipment_id IS NOT NULL THEN 'inserted' ELSE NULL END
  );

  RETURN jsonb_strip_nulls(
    jsonb_build_object(
      'status', CASE
        WHEN v_workflow_status = 'completed' AND v_shipment_id IS NOT NULL THEN 'shipment_created'
        ELSE COALESCE(v_workflow_status, 'workflow_started')
      END,
      'workflow_template_id', v_template_id,
      'workflow_run_id', v_run_id,
      'workflow_status', v_workflow_status,
      'correlation_id', v_correlation_id,
      'shipment_id', v_shipment_id,
      'tracking_number', COALESCE(
        NULLIF(v_run_context#>>'{shipment,tracking_number}', ''),
        NULLIF(v_create_result->>'tracking_number', ''),
        v_tracking_number
      ),
      'operation', v_operation,
      'destination_address_capture', CASE
        WHEN v_destination_address IS NULL OR v_workflow_status IN ('failed', 'blocked', 'cancelled') THEN NULL
        ELSE public.shipment_destination_capture_result_v1(v_shipment_id, v_destination_address, v_workflow_status = 'completed')
      END
    )
  );
END;
$function$;

-------------------------------------------------------------------------------
-- 6) What the create page needs: available services and the organization's money and phone defaults.
--    The service directory itself needs agreements.read, which would also show prices and branches.
-------------------------------------------------------------------------------

CREATE FUNCTION public.shipment_create_options_v1()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
SET row_security = on
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_org_id UUID := public.current_user_org_id();
BEGIN
  IF NOT public.user_has_capability_v1('shipments.write', v_scope_type, v_scope_id) THEN
    PERFORM public.assert_capability_v1('shipments.create', v_scope_type, v_scope_id);
  END IF;
  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'shipment_create_options_v1 requires organization context' USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object(
    'service_offerings', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'id', offering.id,
               'display_name', offering.display_name,
               'service_level_key', offering.service_level_key,
               'service_level_name', offering.service_level_name
             ) ORDER BY offering.priority DESC, offering.display_name, offering.id), '[]'::jsonb)
        FROM (
          SELECT directory.id, directory.display_name, directory.service_level_key,
                 directory.service_level_name, directory.priority
            FROM public.service_offering_directory directory
           WHERE directory.organization_id = v_org_id
             AND directory.is_available IS TRUE
           ORDER BY directory.priority DESC, directory.display_name, directory.id
           LIMIT 200
        ) AS offering
    ),
    'cod', jsonb_build_object('currency', public.shipment_create_currency_v1(v_org_id), 'max_amount', 100000),
    'phone_prefix', (
      SELECT setting.value->>'e164_prefix'
        FROM public.resolve_settings_row_from_policy_context_v1(
          'tenant_phone_country_code', jsonb_build_object('organization_id', v_org_id)
        ) AS setting
       LIMIT 1
    )
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.shipment_create_options_v1() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.shipment_create_options_v1() TO authenticated;

CREATE FUNCTION api.shipment_create_options_v1()
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.shipment_create_options_v1();
$function$;

REVOKE ALL ON FUNCTION api.shipment_create_options_v1() FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.shipment_create_options_v1() TO authenticated;

COMMENT ON FUNCTION public.shipment_create_options_v1()
  IS 'Create-page options for a caller holding shipments.create or shipments.write: available service offerings of the caller''s organization (id and names only), cod currency and limit, and phone prefix.';
COMMENT ON FUNCTION api.shipment_create_options_v1()
  IS 'API entry point for public.shipment_create_options_v1.';

-- Audit rows carry the partition name (shipments_p0), so the create readback never saw them.
CREATE OR REPLACE FUNCTION public.ui_shipment_create_readback_v1(p_shipment_id uuid, p_workflow_run_id uuid DEFAULT NULL::uuid, p_correlation_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_shipment JSONB;
  v_organization_id UUID;
  v_run_visible BOOLEAN;
  v_decision_visible BOOLEAN;
  v_audit_visible BOOLEAN;
BEGIN
  IF p_shipment_id IS NULL THEN
    RAISE EXCEPTION 'shipment_id is required' USING ERRCODE = '23514';
  END IF;
  -- This existing read seam enforces the current registry capability and tenant/client/sender scope.
  v_shipment := public.ui_get_resource_v1('shipments', p_shipment_id);
  IF v_shipment IS NULL THEN
    RAISE EXCEPTION 'shipment is not visible' USING ERRCODE = '42501';
  END IF;
  v_organization_id := (v_shipment->>'organization_id')::UUID;

  -- Caller-supplied workflow/correlation ids must belong to this persisted shipment.
  SELECT EXISTS (
    SELECT 1 FROM public.workflow_runs w
    WHERE w.id = p_workflow_run_id AND w.context->>'organization_id' = v_organization_id::TEXT
      AND (w.context#>>'{shipment,id}' = p_shipment_id::TEXT
        OR w.context#>>'{workflow,context_patch,shipment,id}' = p_shipment_id::TEXT
        OR EXISTS (SELECT 1 FROM public.workflow_run_steps s WHERE s.workflow_run_id = w.id
          AND s.operation_result->>'shipment_id' = p_shipment_id::TEXT))
      AND (p_correlation_id IS NULL OR p_correlation_id IN (w.id, w.triggered_by_request_id))
  ) INTO v_run_visible;

  SELECT EXISTS (
    SELECT 1 FROM public.decision_log d
    WHERE d.organization_id = v_organization_id
      AND ((d.resource_type = 'shipment' AND d.resource_id = p_shipment_id)
        OR (v_run_visible AND d.resource_type = 'workflow_run' AND d.resource_id = p_workflow_run_id)
        OR (v_run_visible AND p_correlation_id IS NOT NULL AND d.correlation_id = p_correlation_id))
  ) INTO v_decision_visible;
  SELECT EXISTS (
    SELECT 1 FROM public.audit_table_changes a
    WHERE a.organization_id = v_organization_id
      AND a.table_name ~ '^shipments(_p[0-9]+)?$' AND a.pk @> jsonb_build_object('id', p_shipment_id)
  ) OR EXISTS (
    SELECT 1 FROM public.shipment_actions a
    WHERE a.organization_id = v_organization_id AND a.shipment_id = p_shipment_id
  ) INTO v_audit_visible;

  RETURN jsonb_build_object('visible', v_decision_visible AND v_audit_visible);
END;
$function$;

COMMIT;
