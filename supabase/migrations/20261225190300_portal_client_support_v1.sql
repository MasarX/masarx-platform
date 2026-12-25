-- Client and sender callers of the support writes, made safe before their roles receive support.write.
-- Each function is the current definition with one change. Operators and service callers are unaffected.
-- The prior release keeps working: signatures, grants and results are unchanged.
BEGIN;
SET LOCAL search_path TO public, workflow_handlers, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- 1) A client or sender role is never an operator. A user with one of these roles and a tenant-wide scope is a
-- wrong setup, and support.write must not turn it into staff.
CREATE OR REPLACE FUNCTION public.support_case_write_scope_v1(p_organization_id uuid, p_client_id uuid, p_sender_id uuid)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT CASE
    WHEN public.is_platform_user() THEN 'operator'
    WHEN p_organization_id IS NULL
      OR p_organization_id IS DISTINCT FROM public.current_user_org_id() THEN NULL
    WHEN public.current_user_scope_type() = 'tenant'
      AND lower(COALESCE(public.current_user_role_key(), '')) NOT IN ('client_admin', 'sender_user') THEN 'operator'
    WHEN public.current_user_scope_type() = 'client'
      AND p_client_id IS NOT NULL
      AND p_client_id = public.current_user_client_id() THEN 'client'
    WHEN public.current_user_scope_type() = 'sender'
      AND p_sender_id IS NOT NULL
      AND p_sender_id = public.current_user_sender_id() THEN 'sender'
    ELSE NULL
  END;
$function$;
REVOKE ALL ON FUNCTION public.support_case_write_scope_v1(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- 2) A client or sender case carries no caller-supplied metadata, priority or deadline.
CREATE OR REPLACE FUNCTION public.create_support_case_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_args JSONB := COALESCE(p_args, '{}'::jsonb);
  v_user_id UUID := auth.uid();
  v_org_id UUID;
  v_client_id UUID;
  v_sender_id UUID;
  v_subject TEXT;
  v_priority TEXT;
  v_channel TEXT;
  v_resource_type TEXT;
  v_resource_id UUID;
  v_sla_minutes INT;
  v_sla_due_at TIMESTAMPTZ;
  v_metadata JSONB;
  v_idempotency_key TEXT;
  v_existing_id UUID;
  v_existing_scope TEXT;
  v_request_hash TEXT;
  v_case_id UUID;
  v_correlation_id UUID := gen_random_uuid();
  v_resolution RECORD;
  v_settings_resolution_id UUID;
  v_scope TEXT;
BEGIN
  -- 1) Capability gate (raises 42501 / capability_denied if missing).
  PERFORM public.assert_capability_v1('support.write');

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'create_support_case_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  -- 2) Resolve organization (default to current user's org; never widen).
  BEGIN
    v_org_id := NULLIF(v_args->>'organization_id', '')::UUID;
  EXCEPTION WHEN others THEN
    v_org_id := NULL;
  END;
  IF v_org_id IS NULL THEN
    v_org_id := public.current_user_org_id();
  END IF;
  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'create_support_case_v1 could not resolve organization_id'
      USING ERRCODE = '23514';
  END IF;
  IF NOT public.is_platform_user() AND v_org_id <> public.current_user_org_id() THEN
    RAISE EXCEPTION 'create_support_case_v1 cannot target another organization'
      USING ERRCODE = '42501';
  END IF;

  -- 3) Optional scope context.
  BEGIN v_client_id := NULLIF(v_args->>'client_id', '')::UUID;
  EXCEPTION WHEN others THEN v_client_id := NULL; END;
  BEGIN v_sender_id := NULLIF(v_args->>'sender_id', '')::UUID;
  EXCEPTION WHEN others THEN v_sender_id := NULL; END;

  -- Caller scope: operators create cases for their tenant. Client and sender callers
  -- create cases only for their own client, and a sender only as itself.
  v_scope := public.support_case_write_scope_v1(v_org_id, v_client_id, v_sender_id);
  IF v_scope IS NULL
     OR (v_scope <> 'operator' AND (
          v_client_id IS DISTINCT FROM public.current_user_client_id()
          OR (v_sender_id IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM public.senders s
                 WHERE s.id = v_sender_id AND s.client_id = v_client_id))
        )) THEN
    RAISE EXCEPTION 'create_support_case_v1: support_case_scope_denied' USING ERRCODE = '42501';
  END IF;
  BEGIN v_resource_id := NULLIF(v_args->>'resource_id', '')::UUID;
  EXCEPTION WHEN others THEN v_resource_id := NULL; END;

  v_subject := NULLIF(btrim(COALESCE(v_args->>'subject', '')), '');
  v_priority := lower(NULLIF(btrim(COALESCE(v_args->>'priority', '')), ''));
  IF v_priority IS NULL THEN
    v_priority := 'medium';
  END IF;
  v_channel := lower(NULLIF(btrim(COALESCE(v_args->>'channel', '')), ''));
  v_resource_type := lower(NULLIF(btrim(COALESCE(v_args->>'resource_type', '')), ''));

  -- Resource binding. An empty resource_id means no link, so the type is not kept;
  -- a non-empty id that is not a UUID is refused.
  -- A shipment or recipient must be in the case's organization and readable by
  -- the caller under shipments_select / recipients_select (the same read
  -- capability helper and scope branches). Client and sender callers may link
  -- no other resource kind. Every refusal raises the same error, so it does not
  -- tell a missing record from one outside the caller's scope.
  IF v_resource_id IS NULL
     AND NULLIF(btrim(COALESCE(v_args->>'resource_id', '')), '') IS NOT NULL THEN
    RAISE EXCEPTION 'create_support_case_v1: support_case_resource_denied' USING ERRCODE = '42501';
  END IF;
  IF v_resource_id IS NULL THEN
    v_resource_type := NULL;
  END IF;
  IF v_resource_type IN ('shipment', 'recipient') OR (v_scope <> 'operator' AND (
       v_resource_type IS NOT NULL OR v_resource_id IS NOT NULL)) THEN
    -- A missing type makes the comparisons NULL. Require a positive match.
    IF (
      (v_resource_type = 'shipment'
       AND public.user_has_resource_capability_v1('shipments', 'read')
       AND EXISTS (
        SELECT 1 FROM public.shipments sh
         WHERE sh.id = v_resource_id
           AND sh.organization_id = v_org_id
           AND (v_scope = 'operator'
             OR (v_scope = 'client' AND sh.client_id = v_client_id
                 AND (v_sender_id IS NULL OR sh.sender_id = v_sender_id))
             OR (v_scope = 'sender' AND sh.sender_id = v_sender_id))))
      OR (v_resource_type = 'recipient'
       AND public.user_has_resource_capability_v1('recipients', 'read')
       AND EXISTS (
        SELECT 1 FROM public.recipients r
         WHERE r.id = v_resource_id
           AND r.organization_id = v_org_id
           AND (v_scope = 'operator'
             OR (v_scope = 'client' AND r.client_id = v_client_id)
             OR (v_scope = 'sender' AND EXISTS (
                   SELECT 1 FROM public.shipments sh
                    WHERE sh.recipient_id = r.id
                      AND sh.client_id = r.client_id
                      AND sh.sender_id = v_sender_id)))))
    ) IS NOT TRUE THEN
      RAISE EXCEPTION 'create_support_case_v1: support_case_resource_denied' USING ERRCODE = '42501';
    END IF;
  END IF;

  BEGIN v_sla_minutes := NULLIF(v_args->>'sla_minutes', '')::INT;
  EXCEPTION WHEN others THEN v_sla_minutes := NULL; END;
  IF v_sla_minutes IS NOT NULL AND v_sla_minutes <= 0 THEN
    RAISE EXCEPTION 'create_support_case_v1 sla_minutes must be positive'
      USING ERRCODE = '23514';
  END IF;
  IF v_sla_minutes IS NOT NULL THEN
    v_sla_due_at := now() + make_interval(mins => v_sla_minutes);
  END IF;

  v_metadata := COALESCE(v_args->'metadata', '{}'::jsonb);
  IF jsonb_typeof(v_metadata) IS DISTINCT FROM 'object' THEN
    v_metadata := '{}'::jsonb;
  END IF;
  v_idempotency_key := NULLIF(btrim(COALESCE(v_args->>'idempotency_key', '')), '');

  -- What was asked, before the operator-only fields of a client or sender are dropped below.
  v_request_hash := encode(digest(jsonb_build_array(
    v_client_id, v_sender_id, v_resource_type, v_resource_id, v_subject, v_channel, v_priority, v_sla_minutes, v_metadata
  )::text, 'sha256'), 'hex');

  -- Metadata drives workflow fields (request source and type, review task, requester channel), and
  -- the deadline and priority are the operator's. A client or sender sets none of them: the case
  -- keeps only the tracking number of the shipment that was authorised above.
  IF v_scope <> 'operator' THEN
    v_priority := 'medium';
    v_sla_minutes := NULL;
    v_sla_due_at := NULL;
    v_metadata := '{}'::jsonb;
    IF v_resource_type = 'shipment' THEN
      SELECT jsonb_strip_nulls(jsonb_build_object('tracking_number', NULLIF(btrim(sh.tracking_number), '')))
        INTO v_metadata
        FROM public.shipments sh
       WHERE sh.id = v_resource_id AND sh.organization_id = v_org_id;
    END IF;
  END IF;

  -- 4) Resolve settings ladder (override-ladder evidence).
  --    support_case_policy is the configured category; if absent, ladder still resolves to NULL row.
  BEGIN
    SELECT *
      INTO v_resolution
      FROM public.resolve_settings_row_from_context(
        'support_case_policy',
        jsonb_strip_nulls(jsonb_build_object(
          'organization_id', v_org_id,
          'tenant_id', v_org_id,
          'client_id', v_client_id,
          'sender_id', v_sender_id
        ))
      )
     LIMIT 1;
  EXCEPTION WHEN others THEN
    v_resolution := NULL;
  END;

  IF v_resolution.settings_id IS NOT NULL THEN
    v_settings_resolution_id := public.log_settings_resolution(
      p_organization_id => v_org_id,
      p_category => 'support_case_policy',
      p_winning_scope_type => v_resolution.scope_type,
      p_winning_scope_id => v_resolution.scope_id,
      p_winning_settings_id => v_resolution.settings_id,
      p_winning_settings_version_id => v_resolution.settings_version_id,
      p_winning_version => v_resolution.version,
      p_scope_path => COALESCE(v_resolution.scope_path, '[]'::jsonb),
      p_inputs => jsonb_build_object('action', 'create_support_case')
    );
  END IF;

  -- 5) Idempotency: short-circuit if same key already used in this org. The key is
  --    unique per organization (idx_support_cases_org_idempotency), so a match
  --    outside the caller's scope is denied without returning that case. The
  --    refusal still shows that the key is taken; an insert would fail on the
  --    unique index for the same reason. Hiding that needs keys unique per
  --    caller scope, which is an index change for a separate two-step migration.
  IF v_idempotency_key IS NOT NULL THEN
    SELECT sc.id, public.support_case_write_scope_v1(sc.organization_id, sc.client_id, sc.sender_id)
      INTO v_existing_id, v_existing_scope
      FROM public.support_cases sc
     WHERE sc.organization_id = v_org_id
       AND sc.idempotency_key = v_idempotency_key
     LIMIT 1;
    IF v_existing_id IS NOT NULL AND v_existing_scope IS NULL THEN
      RAISE EXCEPTION 'create_support_case_v1: support_case_scope_denied' USING ERRCODE = '42501';
    END IF;
    -- The same key with other content is a different request. Cases saved before the hash was kept have none.
    IF v_existing_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.support_case_events e
       WHERE e.support_case_id = v_existing_id
         AND e.event_type = 'support_case.created'
         AND e.payload->>'request_hash' <> v_request_hash
    ) THEN
      RAISE EXCEPTION 'create_support_case_v1: idempotency_key_conflict' USING ERRCODE = '23505';
    END IF;
    IF v_existing_id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'ok', TRUE,
        'support_case_id', v_existing_id,
        'correlation_id', v_correlation_id,
        'settings_resolution_id', v_settings_resolution_id,
        'already_processed', TRUE
      );
    END IF;
  END IF;

  -- 6) Insert canonical row (org-match enforced by trigger on support_cases).
  INSERT INTO public.support_cases (
    organization_id, client_id, sender_id, resource_type, resource_id,
    status, priority, subject, channel,
    sla_minutes, sla_due_at, opened_at,
    idempotency_key, metadata
  ) VALUES (
    v_org_id, v_client_id, v_sender_id, v_resource_type, v_resource_id,
    'open', v_priority, v_subject, v_channel,
    v_sla_minutes, v_sla_due_at, now(),
    v_idempotency_key, v_metadata
  )
  RETURNING id INTO v_case_id;

  -- 7) Append immutable case event (SSOT ledger).
  INSERT INTO public.support_case_events (
    support_case_id, organization_id,
    event_type, from_status, to_status,
    actor_user_id, payload, idempotency_key, case_version,
    settings_resolution_id
  ) VALUES (
    v_case_id, v_org_id,
    'support_case.created', NULL, 'open',
    v_user_id,
    jsonb_build_object(
      'subject', v_subject,
      'priority', v_priority,
      'channel', v_channel,
      'sla_minutes', v_sla_minutes
    ) || CASE WHEN v_idempotency_key IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('request_hash', v_request_hash) END,
    v_idempotency_key, 1,
    v_settings_resolution_id
  );

  -- 8) Emit engine-first domain event.
  PERFORM public.enqueue_domain_event(
    p_organization_id => v_org_id,
    p_event_type => 'support_case.created',
    p_resource_type => 'support_case',
    p_resource_id => v_case_id,
    p_payload => jsonb_build_object(
      'support_case_id', v_case_id,
      'priority', v_priority,
      'channel', v_channel,
      'subject', v_subject
    ),
    p_correlation_id => v_correlation_id
  );

  -- 9) Decision log row tied to settings resolution (override-ladder evidence).
  PERFORM public.log_decision(
    p_organization_id => v_org_id,
    p_decision_category => 'support_case.create',
    p_resource_type => 'support_case',
    p_resource_id => v_case_id,
    p_decision_point => 'create',
    p_decision_outcome => 'created',
    p_performed_by_system => 'create_support_case_v1',
    p_correlation_id => v_correlation_id,
    p_decision_inputs => jsonb_build_object(
      'priority', v_priority,
      'channel', v_channel,
      'sla_minutes', v_sla_minutes,
      'has_subject', v_subject IS NOT NULL,
      'client_id', v_client_id,
      'sender_id', v_sender_id
    ),
    p_settings_resolution_id => v_settings_resolution_id
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'support_case_id', v_case_id,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_settings_resolution_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.create_support_case_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_support_case_v1(jsonb) TO authenticated, service_role;

-- 3) A client or sender message is always inbound, without a file or metadata.
CREATE OR REPLACE FUNCTION public.send_support_message_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_args JSONB := COALESCE(p_args, '{}'::jsonb);
  v_user_id UUID := auth.uid();
  v_case_id UUID;
  v_case RECORD;
  v_direction TEXT;
  v_channel TEXT;
  v_body TEXT;
  v_artifact_id UUID;
  v_metadata JSONB;
  v_correlation_id UUID;
  v_msg_id UUID := gen_random_uuid();
  v_resolution RECORD;
  v_settings_resolution_id UUID;
  v_scope TEXT;
BEGIN
  PERFORM public.assert_capability_v1('support.write');
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'send_support_message_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  BEGIN v_case_id := NULLIF(v_args->>'support_case_id', '')::UUID;
  EXCEPTION WHEN others THEN v_case_id := NULL; END;
  IF v_case_id IS NULL THEN
    RAISE EXCEPTION 'send_support_message_v1 requires support_case_id' USING ERRCODE = '23502';
  END IF;

  v_direction := lower(NULLIF(btrim(COALESCE(v_args->>'direction', '')), ''));
  v_channel := lower(NULLIF(btrim(COALESCE(v_args->>'channel', '')), ''));
  IF v_direction IS NULL THEN
    RAISE EXCEPTION 'send_support_message_v1 requires direction' USING ERRCODE = '23502';
  END IF;
  IF v_channel IS NULL THEN
    RAISE EXCEPTION 'send_support_message_v1 requires channel' USING ERRCODE = '23502';
  END IF;

  v_body := NULLIF(btrim(COALESCE(v_args->>'body', '')), '');
  BEGIN v_artifact_id := NULLIF(v_args->>'artifact_id', '')::UUID;
  EXCEPTION WHEN others THEN v_artifact_id := NULL; END;

  IF v_body IS NULL AND v_artifact_id IS NULL THEN
    RAISE EXCEPTION 'send_support_message_v1 requires body or artifact_id'
      USING ERRCODE = '23514';
  END IF;

  v_metadata := COALESCE(v_args->'metadata', '{}'::jsonb);
  IF jsonb_typeof(v_metadata) IS DISTINCT FROM 'object' THEN
    v_metadata := '{}'::jsonb;
  END IF;

  SELECT * INTO v_case
    FROM public.support_cases
   WHERE id = v_case_id
   FOR UPDATE;
  IF v_case.id IS NULL THEN
    RAISE EXCEPTION 'send_support_message_v1: support_case % not found', v_case_id USING ERRCODE = '23503';
  END IF;
  IF NOT public.is_platform_user() AND v_case.organization_id <> public.current_user_org_id() THEN
    RAISE EXCEPTION 'send_support_message_v1: cross-tenant access denied' USING ERRCODE = '42501';
  END IF;

  -- Caller scope on this case: operator, or the owning client or sender. Deny otherwise.
  v_scope := public.support_case_write_scope_v1(v_case.organization_id, v_case.client_id, v_case.sender_id);
  IF v_scope IS NULL THEN
    RAISE EXCEPTION 'send_support_message_v1: support_case_scope_denied' USING ERRCODE = '42501';
  END IF;

  -- Direction and channel must be active values of their lookups (global or this tenant).
  IF NOT EXISTS (
    SELECT 1
      FROM public.lookup_values lv
      JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
     WHERE ld.category = 'support_message_direction'
       AND lv.value = v_direction
       AND (lv.organization_id IS NULL OR lv.organization_id = v_case.organization_id)
       AND lv.status = 'active'
       AND lv.retired_at IS NULL
       AND (lv.effective_from IS NULL OR lv.effective_from <= now())
       AND (lv.effective_until IS NULL OR lv.effective_until > now())
  ) THEN
    RAISE EXCEPTION 'send_support_message_v1: support_message_direction_invalid' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1
      FROM public.lookup_values lv
      JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
     WHERE ld.category = 'support_message_channel'
       AND lv.value = v_channel
       AND (lv.organization_id IS NULL OR lv.organization_id = v_case.organization_id)
       AND lv.status = 'active'
       AND lv.retired_at IS NULL
       AND (lv.effective_from IS NULL OR lv.effective_from <= now())
       AND (lv.effective_until IS NULL OR lv.effective_until > now())
  ) THEN
    RAISE EXCEPTION 'send_support_message_v1: support_message_channel_invalid' USING ERRCODE = '23514';
  END IF;

  -- Client and sender callers write to the operator, so their message is inbound on a
  -- non-internal channel. An outbound message reads as a reply from staff and stays operator-only.
  -- Files are refused because an artifact is not bound to one client or sender, and metadata is dropped.
  IF v_scope <> 'operator' THEN
    IF v_direction <> 'inbound' OR v_channel = 'internal' OR v_artifact_id IS NOT NULL THEN
      RAISE EXCEPTION 'send_support_message_v1: support_message_type_denied' USING ERRCODE = '42501';
    END IF;
    v_metadata := '{}'::jsonb;
  END IF;

  BEGIN v_correlation_id := NULLIF(v_args->>'correlation_id', '')::UUID;
  EXCEPTION WHEN others THEN v_correlation_id := NULL; END;
  IF v_correlation_id IS NULL THEN v_correlation_id := gen_random_uuid(); END IF;

  BEGIN
    SELECT * INTO v_resolution
      FROM public.resolve_settings_row_from_context(
        'support_case_policy',
        jsonb_strip_nulls(jsonb_build_object(
          'organization_id', v_case.organization_id,
          'tenant_id', v_case.organization_id,
          'client_id', v_case.client_id,
          'sender_id', v_case.sender_id
        ))) LIMIT 1;
  EXCEPTION WHEN others THEN v_resolution := NULL; END;
  IF v_resolution.settings_id IS NOT NULL THEN
    v_settings_resolution_id := public.log_settings_resolution(
      p_organization_id => v_case.organization_id,
      p_category => 'support_case_policy',
      p_winning_scope_type => v_resolution.scope_type,
      p_winning_scope_id => v_resolution.scope_id,
      p_winning_settings_id => v_resolution.settings_id,
      p_winning_settings_version_id => v_resolution.settings_version_id,
      p_winning_version => v_resolution.version,
      p_scope_path => COALESCE(v_resolution.scope_path, '[]'::jsonb),
      p_inputs => jsonb_build_object('action', 'send_support_message', 'direction', v_direction, 'channel', v_channel)
    );
  END IF;

  INSERT INTO public.support_messages (
    id, support_case_id, organization_id,
    direction, channel,
    actor_user_id, body, artifact_id, metadata
  ) VALUES (
    v_msg_id, v_case_id, v_case.organization_id,
    v_direction, v_channel,
    v_user_id, v_body, v_artifact_id, v_metadata
  );

  UPDATE public.support_cases
     SET version = version + 1,
         updated_at = now()
   WHERE id = v_case_id
   RETURNING * INTO v_case;

  INSERT INTO public.support_case_events (
    support_case_id, organization_id, event_type, from_status, to_status,
    actor_user_id, payload, case_version, settings_resolution_id
  ) VALUES (
    v_case_id, v_case.organization_id,
    'support_case.message_sent', v_case.status, v_case.status,
    v_user_id,
    jsonb_strip_nulls(jsonb_build_object(
      'support_message_id', v_msg_id,
      'direction', v_direction,
      'channel', v_channel,
      'has_body', v_body IS NOT NULL,
      'artifact_id', v_artifact_id
    )),
    v_case.version, v_settings_resolution_id
  );

  PERFORM public.enqueue_domain_event(
    p_organization_id => v_case.organization_id,
    p_event_type => 'support_case.message_sent',
    p_resource_type => 'support_case',
    p_resource_id => v_case_id,
    p_payload => jsonb_strip_nulls(jsonb_build_object(
      'support_case_id', v_case_id,
      'support_message_id', v_msg_id,
      'direction', v_direction,
      'channel', v_channel
    )),
    p_correlation_id => v_correlation_id
  );

  PERFORM public.log_decision(
    p_organization_id => v_case.organization_id,
    p_decision_category => 'support_case.message',
    p_resource_type => 'support_case',
    p_resource_id => v_case_id,
    p_decision_point => 'send_message',
    p_decision_outcome => 'sent',
    p_performed_by_system => 'send_support_message_v1',
    p_correlation_id => v_correlation_id,
    p_decision_inputs => jsonb_strip_nulls(jsonb_build_object(
      'support_message_id', v_msg_id,
      'direction', v_direction,
      'channel', v_channel
    )),
    p_settings_resolution_id => v_settings_resolution_id
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'support_case_id', v_case_id,
    'support_message_id', v_msg_id,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_settings_resolution_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.send_support_message_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.send_support_message_v1(jsonb) TO authenticated, service_role;

-- 4) File imports write cases and messages as the service, with any column. support.write opened them to staff only
-- while clients and senders lacked it, so they are refused here. Their own shipment import is unchanged.
CREATE OR REPLACE FUNCTION public.tabular_import_permission_v1(p_resource_key text, p_capability text, p_organization_id uuid)
 RETURNS TABLE(capability text, scope_type text, scope_id uuid)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_create_only BOOLEAN := public.shipment_import_create_only_v1(p_resource_key);
BEGIN
  IF p_capability LIKE 'support.%'
     AND NOT public.request_role_is_service_v1()
     AND public.current_user_scope_type() IN ('client', 'sender') THEN
    RAISE EXCEPTION 'tabular import: support imports are for staff' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT
    CASE WHEN v_create_only AND p_capability = 'shipments.write' THEN 'shipments.create' ELSE p_capability END,
    CASE WHEN v_create_only THEN public.current_user_scope_type() ELSE 'tenant' END,
    CASE WHEN v_create_only THEN public.current_user_scope_id() ELSE p_organization_id END;
END;
$function$;
REVOKE ALL ON FUNCTION public.tabular_import_permission_v1(text, text, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- 5) The bulk actions belong to staff, so a client or sender is refused before any case is looked at.
CREATE OR REPLACE FUNCTION public.bulk_resolve_support_cases_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_args JSONB := COALESCE(p_args, '{}'::jsonb);
  v_user_id UUID := auth.uid();
  v_ids JSONB;
  v_id_text TEXT;
  v_case_id UUID;
  v_resolution TEXT;
  v_close BOOLEAN;
  v_correlation_id UUID;
  v_result JSONB;
  v_items JSONB := '[]'::jsonb;
  v_count INT := 0;
  v_success INT := 0;
  v_failure INT := 0;
  v_already INT := 0;
  v_item_status TEXT;
  v_item_error JSONB;
BEGIN
  PERFORM public.assert_capability_v1('support.write');
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'bulk_resolve_support_cases_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  IF public.support_case_write_scope_v1(public.current_user_org_id(), NULL, NULL) IS DISTINCT FROM 'operator' THEN
    RAISE EXCEPTION 'bulk_resolve_support_cases_v1: support_case_scope_denied' USING ERRCODE = '42501';
  END IF;

  v_ids := COALESCE(v_args->'support_case_ids', '[]'::jsonb);
  IF jsonb_typeof(v_ids) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'bulk_resolve_support_cases_v1 requires support_case_ids array'
      USING ERRCODE = '23502';
  END IF;
  IF jsonb_array_length(v_ids) = 0 THEN
    RAISE EXCEPTION 'bulk_resolve_support_cases_v1: support_case_ids must be non-empty'
      USING ERRCODE = '23514';
  END IF;

  v_resolution := NULLIF(btrim(COALESCE(v_args->>'resolution', '')), '');
  v_close := COALESCE((v_args->>'close')::boolean, FALSE);

  BEGIN v_correlation_id := NULLIF(v_args->>'correlation_id', '')::UUID;
  EXCEPTION WHEN others THEN v_correlation_id := NULL; END;
  IF v_correlation_id IS NULL THEN v_correlation_id := gen_random_uuid(); END IF;

  FOR v_id_text IN SELECT jsonb_array_elements_text(v_ids) LOOP
    v_count := v_count + 1;
    v_item_status := NULL;
    v_item_error := NULL;
    BEGIN
      v_case_id := NULLIF(btrim(v_id_text), '')::UUID;
    EXCEPTION WHEN others THEN
      v_failure := v_failure + 1;
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'ok', FALSE,
        'support_case_id', NULL,
        'status', 'invalid_id',
        'error', jsonb_build_object('code', 'invalid_support_case_id', 'value', v_id_text)
      ));
      CONTINUE;
    END;

    BEGIN
      v_result := public.resolve_support_case_v1(jsonb_strip_nulls(jsonb_build_object(
        'support_case_id', v_case_id,
        'resolution', v_resolution,
        'close', v_close,
        'correlation_id', v_correlation_id
      )));

      IF COALESCE((v_result->>'already_processed')::boolean, FALSE) THEN
        v_already := v_already + 1;
        v_item_status := 'already_processed';
      ELSIF COALESCE((v_result->>'ok')::boolean, FALSE) THEN
        v_success := v_success + 1;
        v_item_status := COALESCE(v_result->>'status', CASE WHEN v_close THEN 'closed' ELSE 'resolved' END);
      ELSE
        v_failure := v_failure + 1;
        v_item_status := 'failed';
        v_item_error := jsonb_build_object('code', 'resolve_failed');
      END IF;
    EXCEPTION WHEN others THEN
      v_failure := v_failure + 1;
      v_item_status := 'failed';
      v_item_error := jsonb_build_object('code', 'resolve_failed', 'message', SQLERRM, 'sqlstate', SQLSTATE);
    END;

    v_items := v_items || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
      'support_case_id', v_case_id,
      'ok', v_item_status IN ('resolved', 'closed', 'already_processed'),
      'status', v_item_status,
      'version', v_result->>'version',
      'error', v_item_error
    )));
  END LOOP;

  RETURN jsonb_build_object(
    'ok', v_failure = 0,
    'count', v_count,
    'success_count', v_success,
    'failure_count', v_failure,
    'already_processed_count', v_already,
    'correlation_id', v_correlation_id,
    'items', v_items
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.bulk_resolve_support_cases_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_resolve_support_cases_v1(jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.bulk_assign_support_cases_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_args JSONB := COALESCE(p_args, '{}'::jsonb);
  v_user_id UUID := auth.uid();
  v_assignee UUID;
  v_unassign BOOLEAN := FALSE;
  v_ids JSONB;
  v_id_text TEXT;
  v_case_id UUID;
  v_correlation_id UUID;
  v_per_args JSONB;
  v_result JSONB;
  v_items JSONB := '[]'::jsonb;
  v_count INT := 0;
  v_success INT := 0;
  v_failure INT := 0;
  v_already INT := 0;
  v_item_status TEXT;
  v_item_error JSONB;
BEGIN
  -- 1) Capability gate (single check; per-case calls reuse same gate result via SECURITY DEFINER chain).
  PERFORM public.assert_capability_v1('support.write');
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'bulk_assign_support_cases_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  -- 2) Parse args.
  IF public.support_case_write_scope_v1(public.current_user_org_id(), NULL, NULL) IS DISTINCT FROM 'operator' THEN
    RAISE EXCEPTION 'bulk_assign_support_cases_v1: support_case_scope_denied' USING ERRCODE = '42501';
  END IF;

  v_ids := COALESCE(v_args->'support_case_ids', '[]'::jsonb);
  IF jsonb_typeof(v_ids) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'bulk_assign_support_cases_v1 requires support_case_ids array'
      USING ERRCODE = '23502';
  END IF;
  IF jsonb_array_length(v_ids) = 0 THEN
    RAISE EXCEPTION 'bulk_assign_support_cases_v1: support_case_ids must be non-empty'
      USING ERRCODE = '23514';
  END IF;

  IF NOT (v_args ? 'assigned_to') THEN
    RAISE EXCEPTION 'bulk_assign_support_cases_v1 requires assigned_to (null to unassign)'
      USING ERRCODE = '23502';
  END IF;
  IF v_args->>'assigned_to' IS NULL OR btrim(v_args->>'assigned_to') = '' THEN
    v_unassign := TRUE;
    v_assignee := NULL;
  ELSE
    BEGIN v_assignee := NULLIF(v_args->>'assigned_to', '')::UUID;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'bulk_assign_support_cases_v1: invalid assigned_to uuid' USING ERRCODE = '22P02';
    END;
  END IF;

  BEGIN v_correlation_id := NULLIF(v_args->>'correlation_id', '')::UUID;
  EXCEPTION WHEN others THEN v_correlation_id := NULL; END;
  IF v_correlation_id IS NULL THEN v_correlation_id := gen_random_uuid(); END IF;

  -- 3) Iterate per-case (per-case isolation via savepoint pattern).
  FOR v_id_text IN SELECT jsonb_array_elements_text(v_ids) LOOP
    v_count := v_count + 1;
    v_item_status := NULL;
    v_item_error := NULL;
    BEGIN
      v_case_id := NULLIF(btrim(v_id_text), '')::UUID;
    EXCEPTION WHEN others THEN
      v_item_error := jsonb_build_object('code', 'invalid_support_case_id', 'value', v_id_text);
      v_item_status := 'invalid_id';
      v_failure := v_failure + 1;
      v_items := v_items || jsonb_build_array(jsonb_build_object(
        'ok', FALSE,
        'support_case_id', NULL,
        'status', v_item_status,
        'error', v_item_error
      ));
      CONTINUE;
    END;

    BEGIN
      v_per_args := jsonb_strip_nulls(jsonb_build_object(
        'support_case_id', v_case_id,
        'assigned_to', CASE WHEN v_unassign THEN NULL ELSE v_assignee END,
        'correlation_id', v_correlation_id
      ));
      -- Force null preservation for unassign:
      IF v_unassign THEN
        v_per_args := v_per_args || jsonb_build_object('assigned_to', NULL::JSONB);
      END IF;

      v_result := public.assign_support_case_v1(v_per_args);

      IF COALESCE((v_result->>'already_processed')::boolean, FALSE) THEN
        v_already := v_already + 1;
        v_item_status := 'already_processed';
      ELSIF COALESCE((v_result->>'ok')::boolean, FALSE) THEN
        v_success := v_success + 1;
        v_item_status := CASE WHEN v_unassign THEN 'unassigned' ELSE 'assigned' END;
      ELSE
        v_failure := v_failure + 1;
        v_item_status := 'failed';
        v_item_error := jsonb_build_object('code', 'assign_failed');
      END IF;
    EXCEPTION WHEN others THEN
      v_failure := v_failure + 1;
      v_item_status := 'failed';
      v_item_error := jsonb_build_object('code', 'assign_failed', 'message', SQLERRM, 'sqlstate', SQLSTATE);
    END;

    v_items := v_items || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
      'support_case_id', v_case_id,
      'ok', v_item_status IN ('assigned', 'unassigned', 'already_processed'),
      'status', v_item_status,
      'version', v_result->>'version',
      'error', v_item_error
    )));
  END LOOP;

  RETURN jsonb_build_object(
    'ok', v_failure = 0,
    'count', v_count,
    'success_count', v_success,
    'failure_count', v_failure,
    'already_processed_count', v_already,
    'correlation_id', v_correlation_id,
    'items', v_items
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.bulk_assign_support_cases_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bulk_assign_support_cases_v1(jsonb) TO authenticated, service_role;

COMMIT;
