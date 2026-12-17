-- Migration: support write scope by caller
-- Date: 2026-12-08
--
-- Purpose:
--   Support write RPCs enforce the caller's scope on the server, matching the
--   support_messages read rule from 20261208085205. support.write comes from
--   access-control configuration, so the RPCs no longer rely on which roles a
--   tenant grants it to.
--
--   public.support_case_write_scope_v1 returns the caller's write scope for a
--   case: 'operator' (platform user, or tenant-scoped user of the case's
--   organization), 'client' (client-scoped user owning the case's client),
--   'sender' (sender-scoped user owning the case's sender), or NULL (deny).
--
--   - send_support_message_v1: denies callers with no scope on the case,
--     validates direction and channel against their lookups, and lets client
--     and sender callers write only inbound or outbound messages on a
--     non-internal channel. Any direction added later stays operator-only.
--   - create_support_case_v1: client and sender callers create cases only for
--     their own client, and a sender caller only as itself.
--   - update, assign, escalate, resolve, reopen and add_support_tag: operator
--     scope only. The bulk assign and resolve RPCs call these per case, so each
--     case is checked there.
--
--   Fixed error codes (SQLSTATE, message suffix):
--     42501 support_case_scope_denied, support_message_type_denied,
--           support_case_operator_scope_required
--     23514 support_message_direction_invalid, support_message_channel_invalid
--
-- Compatibility:
--   Signatures, return shapes and grants are unchanged. Each body is the
--   latest definition (202605221105, 202604271220..202604271228,
--   202605312345) plus the guard; no migration patched these bodies in place.
--   Console V2, the only caller, runs as tenant or platform operators, which
--   keep the same behavior. Invalid lookup values already failed with 23514 in
--   the lookup contract trigger.
--
-- Grants:
--   public.support_case_write_scope_v1(UUID, UUID, UUID): REVOKE ALL from
--     PUBLIC, anon, authenticated, service_role; owner only (called from the
--     SECURITY DEFINER RPCs below).
--   Replaced RPCs: REVOKE ALL from PUBLIC and anon; GRANT EXECUTE to
--     authenticated, service_role (as before).
-- Policy: none changed.

BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE OR REPLACE FUNCTION public.support_case_write_scope_v1(
  p_organization_id UUID,
  p_client_id UUID,
  p_sender_id UUID
)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT CASE
    WHEN public.is_platform_user() THEN 'operator'
    WHEN p_organization_id IS NULL
      OR p_organization_id IS DISTINCT FROM public.current_user_org_id() THEN NULL
    WHEN public.current_user_scope_type() = 'tenant' THEN 'operator'
    WHEN public.current_user_scope_type() = 'client'
      AND p_client_id IS NOT NULL
      AND p_client_id = public.current_user_client_id() THEN 'client'
    WHEN public.current_user_scope_type() = 'sender'
      AND p_sender_id IS NOT NULL
      AND p_sender_id = public.current_user_sender_id() THEN 'sender'
    ELSE NULL
  END;
$function$;

COMMENT ON FUNCTION public.support_case_write_scope_v1(UUID, UUID, UUID) IS
  'Caller write scope on a support case: operator, client, sender, or NULL (deny). Used by the support write RPCs.';

REVOKE ALL ON FUNCTION public.support_case_write_scope_v1(UUID, UUID, UUID)
  FROM PUBLIC, anon, authenticated, service_role;


-- public.send_support_message_v1(JSONB): signature, return shape and grants unchanged.
CREATE OR REPLACE FUNCTION public.send_support_message_v1(p_args JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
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

  -- Client and sender callers write only customer-facing messages: inbound or
  -- outbound on a non-internal channel. Any other direction stays operator-only.
  IF v_scope <> 'operator'
     AND (v_direction NOT IN ('inbound', 'outbound') OR v_channel = 'internal') THEN
    RAISE EXCEPTION 'send_support_message_v1: support_message_type_denied' USING ERRCODE = '42501';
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

REVOKE ALL ON FUNCTION public.send_support_message_v1(JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.send_support_message_v1(JSONB) FROM anon;
GRANT EXECUTE ON FUNCTION public.send_support_message_v1(JSONB) TO authenticated, service_role;

-- public.create_support_case_v1(JSONB): signature, return shape and grants unchanged.
CREATE OR REPLACE FUNCTION public.create_support_case_v1(p_args JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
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

  -- 5) Idempotency: short-circuit if same key already used in this org.
  IF v_idempotency_key IS NOT NULL THEN
    SELECT id INTO v_existing_id
      FROM public.support_cases
     WHERE organization_id = v_org_id
       AND idempotency_key = v_idempotency_key
     LIMIT 1;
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
    ),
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

REVOKE ALL ON FUNCTION public.create_support_case_v1(JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_support_case_v1(JSONB) FROM anon;
GRANT EXECUTE ON FUNCTION public.create_support_case_v1(JSONB) TO authenticated, service_role;

-- public.update_support_case_v1(JSONB): signature, return shape and grants unchanged.
CREATE OR REPLACE FUNCTION public.update_support_case_v1(p_args JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_args JSONB := COALESCE(p_args, '{}'::jsonb);
  v_user_id UUID := auth.uid();
  v_case_id UUID;
  v_case RECORD;
  v_subject TEXT;
  v_priority TEXT;
  v_channel TEXT;
  v_status_reason TEXT;
  v_sla_minutes INT;
  v_clear_sla BOOLEAN := FALSE;
  v_sla_due_at TIMESTAMPTZ;
  v_metadata_patch JSONB;
  v_new_metadata JSONB;
  v_new_version INT;
  v_correlation_id UUID;
  v_resolution RECORD;
  v_settings_resolution_id UUID;
  v_changed_fields JSONB := '{}'::jsonb;
BEGIN
  -- 1) Capability gate.
  PERFORM public.assert_capability_v1('support.write');

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'update_support_case_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  -- 2) Resolve target case (with org-match enforcement via RLS-equivalent guard).
  BEGIN
    v_case_id := NULLIF(v_args->>'support_case_id', '')::UUID;
  EXCEPTION WHEN others THEN
    v_case_id := NULL;
  END;
  IF v_case_id IS NULL THEN
    RAISE EXCEPTION 'update_support_case_v1 requires support_case_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_case FROM public.support_cases WHERE id = v_case_id LIMIT 1;
  IF v_case.id IS NULL THEN
    RAISE EXCEPTION 'update_support_case_v1: support_case % not found', v_case_id
      USING ERRCODE = '23503';
  END IF;
  IF NOT public.is_platform_user() AND v_case.organization_id <> public.current_user_org_id() THEN
    RAISE EXCEPTION 'update_support_case_v1: cross-tenant access denied'
      USING ERRCODE = '42501';
  END IF;

  -- Case management is operator work: platform users and same-tenant operators only.
  IF public.support_case_write_scope_v1(v_case.organization_id, v_case.client_id, v_case.sender_id)
       IS DISTINCT FROM 'operator' THEN
    RAISE EXCEPTION 'update_support_case_v1: support_case_operator_scope_required' USING ERRCODE = '42501';
  END IF;

  -- 3) Parse optional updates.
  IF v_args ? 'subject' THEN
    v_subject := NULLIF(btrim(COALESCE(v_args->>'subject', '')), '');
    v_changed_fields := jsonb_set(v_changed_fields, ARRAY['subject'], to_jsonb(v_subject), TRUE);
  END IF;
  IF v_args ? 'priority' THEN
    v_priority := lower(NULLIF(btrim(COALESCE(v_args->>'priority', '')), ''));
    IF v_priority IS NULL THEN
      RAISE EXCEPTION 'update_support_case_v1: priority cannot be empty'
        USING ERRCODE = '23514';
    END IF;
    v_changed_fields := jsonb_set(v_changed_fields, ARRAY['priority'], to_jsonb(v_priority), TRUE);
  END IF;
  IF v_args ? 'channel' THEN
    v_channel := lower(NULLIF(btrim(COALESCE(v_args->>'channel', '')), ''));
    v_changed_fields := jsonb_set(v_changed_fields, ARRAY['channel'], to_jsonb(v_channel), TRUE);
  END IF;
  IF v_args ? 'status_reason' THEN
    v_status_reason := NULLIF(btrim(COALESCE(v_args->>'status_reason', '')), '');
    v_changed_fields := jsonb_set(v_changed_fields, ARRAY['status_reason'], to_jsonb(v_status_reason), TRUE);
  END IF;
  IF v_args ? 'sla_minutes' THEN
    IF v_args->>'sla_minutes' IS NULL OR btrim(v_args->>'sla_minutes') = '' THEN
      v_clear_sla := TRUE;
    ELSE
      BEGIN v_sla_minutes := NULLIF(v_args->>'sla_minutes', '')::INT;
      EXCEPTION WHEN others THEN v_sla_minutes := NULL; END;
      IF v_sla_minutes IS NOT NULL AND v_sla_minutes <= 0 THEN
        RAISE EXCEPTION 'update_support_case_v1 sla_minutes must be positive'
          USING ERRCODE = '23514';
      END IF;
      IF v_sla_minutes IS NOT NULL THEN
        v_sla_due_at := COALESCE(v_case.opened_at, v_case.created_at) + make_interval(mins => v_sla_minutes);
      END IF;
    END IF;
    v_changed_fields := jsonb_set(v_changed_fields, ARRAY['sla_minutes'], to_jsonb(v_sla_minutes), TRUE);
  END IF;
  v_metadata_patch := COALESCE(v_args->'metadata_patch', '{}'::jsonb);
  IF jsonb_typeof(v_metadata_patch) IS DISTINCT FROM 'object' THEN
    v_metadata_patch := '{}'::jsonb;
  END IF;
  v_new_metadata := COALESCE(v_case.metadata, '{}'::jsonb) || v_metadata_patch;

  BEGIN
    v_correlation_id := NULLIF(v_args->>'correlation_id', '')::UUID;
  EXCEPTION WHEN others THEN v_correlation_id := NULL; END;
  IF v_correlation_id IS NULL THEN
    v_correlation_id := gen_random_uuid();
  END IF;

  -- 4) Resolve settings ladder for evidence.
  BEGIN
    SELECT *
      INTO v_resolution
      FROM public.resolve_settings_row_from_context(
        'support_case_policy',
        jsonb_strip_nulls(jsonb_build_object(
          'organization_id', v_case.organization_id,
          'tenant_id', v_case.organization_id,
          'client_id', v_case.client_id,
          'sender_id', v_case.sender_id
        ))
      ) LIMIT 1;
  EXCEPTION WHEN others THEN
    v_resolution := NULL;
  END;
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
      p_inputs => jsonb_build_object('action', 'update_support_case')
    );
  END IF;

  -- 5) Apply update (only the fields the caller explicitly requested).
  v_new_version := v_case.version + 1;

  UPDATE public.support_cases
     SET subject       = CASE WHEN v_args ? 'subject'       THEN v_subject       ELSE subject       END,
         priority      = CASE WHEN v_args ? 'priority'      THEN v_priority      ELSE priority      END,
         channel       = CASE WHEN v_args ? 'channel'       THEN v_channel       ELSE channel       END,
         status_reason = CASE WHEN v_args ? 'status_reason' THEN v_status_reason ELSE status_reason END,
         sla_minutes   = CASE WHEN v_args ? 'sla_minutes' AND v_clear_sla THEN NULL
                              WHEN v_args ? 'sla_minutes'                THEN v_sla_minutes
                              ELSE sla_minutes END,
         sla_due_at    = CASE WHEN v_args ? 'sla_minutes' AND v_clear_sla THEN NULL
                              WHEN v_args ? 'sla_minutes'                THEN v_sla_due_at
                              ELSE sla_due_at END,
         metadata      = v_new_metadata,
         version       = v_new_version,
         updated_at    = now()
   WHERE id = v_case_id;

  -- 6) Append immutable case event.
  INSERT INTO public.support_case_events (
    support_case_id, organization_id,
    event_type, from_status, to_status,
    actor_user_id, payload, case_version, settings_resolution_id
  ) VALUES (
    v_case_id, v_case.organization_id,
    'support_case.updated', v_case.status, v_case.status,
    v_user_id,
    jsonb_build_object('changed_fields', v_changed_fields),
    v_new_version, v_settings_resolution_id
  );

  -- 7) Emit engine-first domain event.
  PERFORM public.enqueue_domain_event(
    p_organization_id => v_case.organization_id,
    p_event_type => 'support_case.updated',
    p_resource_type => 'support_case',
    p_resource_id => v_case_id,
    p_payload => jsonb_build_object(
      'support_case_id', v_case_id,
      'changed_fields', v_changed_fields
    ),
    p_correlation_id => v_correlation_id
  );

  -- 8) Decision log row.
  PERFORM public.log_decision(
    p_organization_id => v_case.organization_id,
    p_decision_category => 'support_case.update',
    p_resource_type => 'support_case',
    p_resource_id => v_case_id,
    p_decision_point => 'update',
    p_decision_outcome => 'updated',
    p_performed_by_system => 'update_support_case_v1',
    p_correlation_id => v_correlation_id,
    p_decision_inputs => jsonb_build_object('changed_fields', v_changed_fields),
    p_settings_resolution_id => v_settings_resolution_id
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'support_case_id', v_case_id,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_settings_resolution_id,
    'version', v_new_version
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.update_support_case_v1(JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.update_support_case_v1(JSONB) FROM anon;
GRANT EXECUTE ON FUNCTION public.update_support_case_v1(JSONB) TO authenticated, service_role;

-- public.assign_support_case_v1(JSONB): signature, return shape and grants unchanged.
CREATE OR REPLACE FUNCTION public.assign_support_case_v1(p_args JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_args JSONB := COALESCE(p_args, '{}'::jsonb);
  v_user_id UUID := auth.uid();
  v_case_id UUID;
  v_assignee UUID;
  v_unassign BOOLEAN := FALSE;
  v_case RECORD;
  v_assignee_org UUID;
  v_correlation_id UUID;
  v_resolution RECORD;
  v_settings_resolution_id UUID;
  v_new_version INT;
  v_already_assigned BOOLEAN := FALSE;
BEGIN
  PERFORM public.assert_capability_v1('support.write');
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'assign_support_case_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  BEGIN v_case_id := NULLIF(v_args->>'support_case_id', '')::UUID;
  EXCEPTION WHEN others THEN v_case_id := NULL; END;
  IF v_case_id IS NULL THEN
    RAISE EXCEPTION 'assign_support_case_v1 requires support_case_id' USING ERRCODE = '23502';
  END IF;

  IF NOT (v_args ? 'assigned_to') THEN
    RAISE EXCEPTION 'assign_support_case_v1 requires assigned_to (use null to unassign)'
      USING ERRCODE = '23502';
  END IF;

  IF v_args->>'assigned_to' IS NULL OR btrim(v_args->>'assigned_to') = '' THEN
    v_unassign := TRUE;
    v_assignee := NULL;
  ELSE
    BEGIN v_assignee := NULLIF(v_args->>'assigned_to', '')::UUID;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'assign_support_case_v1: invalid assigned_to uuid' USING ERRCODE = '22P02';
    END;
  END IF;

  SELECT * INTO v_case FROM public.support_cases WHERE id = v_case_id LIMIT 1;
  IF v_case.id IS NULL THEN
    RAISE EXCEPTION 'assign_support_case_v1: support_case % not found', v_case_id USING ERRCODE = '23503';
  END IF;
  IF NOT public.is_platform_user() AND v_case.organization_id <> public.current_user_org_id() THEN
    RAISE EXCEPTION 'assign_support_case_v1: cross-tenant access denied' USING ERRCODE = '42501';
  END IF;

  -- Case management is operator work: platform users and same-tenant operators only.
  IF public.support_case_write_scope_v1(v_case.organization_id, v_case.client_id, v_case.sender_id)
       IS DISTINCT FROM 'operator' THEN
    RAISE EXCEPTION 'assign_support_case_v1: support_case_operator_scope_required' USING ERRCODE = '42501';
  END IF;

  IF v_assignee IS NOT NULL THEN
    SELECT u.organization_id INTO v_assignee_org FROM public.users u WHERE u.id = v_assignee;
    IF v_assignee_org IS NULL THEN
      RAISE EXCEPTION 'assign_support_case_v1: assignee % not found', v_assignee USING ERRCODE = '23503';
    END IF;
    IF v_assignee_org <> v_case.organization_id THEN
      RAISE EXCEPTION 'assign_support_case_v1: assignee organization mismatch'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- Idempotency: same assignee already set
  IF v_case.assigned_to IS NOT DISTINCT FROM v_assignee THEN
    v_already_assigned := TRUE;
  END IF;

  BEGIN v_correlation_id := NULLIF(v_args->>'correlation_id', '')::UUID;
  EXCEPTION WHEN others THEN v_correlation_id := NULL; END;
  IF v_correlation_id IS NULL THEN v_correlation_id := gen_random_uuid(); END IF;

  -- Settings resolution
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
      p_inputs => jsonb_build_object('action', CASE WHEN v_unassign THEN 'unassign' ELSE 'assign' END)
    );
  END IF;

  IF NOT v_already_assigned THEN
    v_new_version := v_case.version + 1;
    UPDATE public.support_cases
       SET assigned_to = v_assignee,
           assigned_at = CASE WHEN v_assignee IS NOT NULL THEN now() ELSE NULL END,
           version = v_new_version,
           updated_at = now()
     WHERE id = v_case_id;

    INSERT INTO public.support_case_events (
      support_case_id, organization_id, event_type, from_status, to_status,
      actor_user_id, payload, case_version, settings_resolution_id
    ) VALUES (
      v_case_id, v_case.organization_id,
      CASE WHEN v_unassign THEN 'support_case.unassigned' ELSE 'support_case.assigned' END,
      v_case.status, v_case.status,
      v_user_id,
      jsonb_strip_nulls(jsonb_build_object(
        'previous_assignee', v_case.assigned_to,
        'assigned_to', v_assignee
      )),
      v_new_version, v_settings_resolution_id
    );

    PERFORM public.enqueue_domain_event(
      p_organization_id => v_case.organization_id,
      p_event_type => CASE WHEN v_unassign THEN 'support_case.unassigned' ELSE 'support_case.assigned' END,
      p_resource_type => 'support_case',
      p_resource_id => v_case_id,
      p_payload => jsonb_strip_nulls(jsonb_build_object(
        'support_case_id', v_case_id,
        'assigned_to', v_assignee,
        'previous_assignee', v_case.assigned_to
      )),
      p_correlation_id => v_correlation_id
    );

    PERFORM public.log_decision(
      p_organization_id => v_case.organization_id,
      p_decision_category => 'support_case.assign',
      p_resource_type => 'support_case',
      p_resource_id => v_case_id,
      p_decision_point => 'assign',
      p_decision_outcome => CASE WHEN v_unassign THEN 'unassigned' ELSE 'assigned' END,
      p_performed_by_system => 'assign_support_case_v1',
      p_correlation_id => v_correlation_id,
      p_decision_inputs => jsonb_strip_nulls(jsonb_build_object(
        'previous_assignee', v_case.assigned_to,
        'assigned_to', v_assignee
      )),
      p_settings_resolution_id => v_settings_resolution_id
    );
  ELSE
    v_new_version := v_case.version;
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', TRUE,
    'support_case_id', v_case_id,
    'assigned_to', v_assignee,
    'version', v_new_version,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_settings_resolution_id,
    'already_processed', CASE WHEN v_already_assigned THEN TRUE ELSE NULL END
  ));
END;
$function$;

REVOKE ALL ON FUNCTION public.assign_support_case_v1(JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.assign_support_case_v1(JSONB) FROM anon;
GRANT EXECUTE ON FUNCTION public.assign_support_case_v1(JSONB) TO authenticated, service_role;

-- public.escalate_support_case_v1(JSONB): signature, return shape and grants unchanged.
CREATE OR REPLACE FUNCTION public.escalate_support_case_v1(p_args JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_args JSONB := COALESCE(p_args, '{}'::jsonb);
  v_user_id UUID := auth.uid();
  v_case_id UUID;
  v_case RECORD;
  v_reason TEXT;
  v_correlation_id UUID;
  v_policy RECORD;
  v_escalation JSONB;
  v_target_priority TEXT;
  v_case_event_type TEXT;
  v_domain_event_type TEXT;
  v_decision_category TEXT;
  v_min_reason_length INT;
  v_settings_resolution_id UUID;
  v_new_version INT;
  v_current_priority_rank INT;
  v_target_priority_rank INT;
  v_next_priority TEXT;
  v_escalation_count INT;
  v_already BOOLEAN := FALSE;
BEGIN
  PERFORM public.assert_capability_v1('support.write');
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'escalate_support_case_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  BEGIN v_case_id := NULLIF(v_args->>'support_case_id', '')::UUID;
  EXCEPTION WHEN others THEN v_case_id := NULL; END;
  IF v_case_id IS NULL THEN
    RAISE EXCEPTION 'escalate_support_case_v1 requires support_case_id' USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_case FROM public.support_cases WHERE id = v_case_id LIMIT 1;
  IF v_case.id IS NULL THEN
    RAISE EXCEPTION 'escalate_support_case_v1: support_case % not found', v_case_id USING ERRCODE = '23503';
  END IF;
  IF NOT public.is_platform_user() AND v_case.organization_id <> public.current_user_org_id() THEN
    RAISE EXCEPTION 'escalate_support_case_v1: cross-tenant access denied' USING ERRCODE = '42501';
  END IF;

  -- Case management is operator work: platform users and same-tenant operators only.
  IF public.support_case_write_scope_v1(v_case.organization_id, v_case.client_id, v_case.sender_id)
       IS DISTINCT FROM 'operator' THEN
    RAISE EXCEPTION 'escalate_support_case_v1: support_case_operator_scope_required' USING ERRCODE = '42501';
  END IF;
  IF v_case.status IN ('resolved', 'closed', 'canceled') THEN
    RAISE EXCEPTION 'escalate_support_case_v1: terminal support case cannot be escalated' USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_policy
    FROM public.resolve_settings_row_from_context(
      'support_policy',
      jsonb_strip_nulls(jsonb_build_object(
        'organization_id', v_case.organization_id,
        'tenant_id', v_case.organization_id,
        'client_id', v_case.client_id,
        'sender_id', v_case.sender_id
      ))) LIMIT 1;
  IF v_policy.settings_id IS NULL THEN
    RAISE EXCEPTION 'escalate_support_case_v1 requires support_policy' USING ERRCODE = '23502';
  END IF;
  v_escalation := COALESCE(v_policy.value->'escalation', '{}'::jsonb);
  v_target_priority := NULLIF(btrim(v_escalation->>'target_priority'), '');
  v_case_event_type := NULLIF(btrim(v_escalation->>'case_event_type'), '');
  v_domain_event_type := NULLIF(btrim(v_escalation->>'domain_event_type'), '');
  v_decision_category := NULLIF(btrim(v_escalation->>'decision_category'), '');
  v_min_reason_length := COALESCE(NULLIF(v_escalation->>'min_reason_length', '')::INT, 1);

  IF v_target_priority IS NULL OR v_case_event_type IS NULL OR v_domain_event_type IS NULL OR v_decision_category IS NULL THEN
    RAISE EXCEPTION 'escalate_support_case_v1 requires complete support_policy.escalation configuration'
      USING ERRCODE = '23502';
  END IF;

  v_reason := NULLIF(btrim(COALESCE(v_args->>'reason', v_escalation->>'default_reason', '')), '');
  IF v_reason IS NULL OR length(v_reason) < v_min_reason_length THEN
    RAISE EXCEPTION 'escalate_support_case_v1 requires escalation reason with at least % characters', v_min_reason_length
      USING ERRCODE = '23502';
  END IF;

  SELECT lv.sort_order INTO v_target_priority_rank
    FROM public.lookup_definitions ld
    JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
   WHERE ld.category = 'support_case_priority'
     AND lv.value = v_target_priority
     AND lv.retired_at IS NULL
   LIMIT 1;
  IF v_target_priority_rank IS NULL THEN
    RAISE EXCEPTION 'escalate_support_case_v1 target priority % is not active', v_target_priority
      USING ERRCODE = '23514';
  END IF;

  SELECT lv.sort_order INTO v_current_priority_rank
    FROM public.lookup_definitions ld
    JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
   WHERE ld.category = 'support_case_priority'
     AND lv.value = v_case.priority
     AND lv.retired_at IS NULL
   LIMIT 1;

  v_next_priority := CASE
    WHEN v_current_priority_rank IS NULL OR v_current_priority_rank > v_target_priority_rank
      THEN v_target_priority
    ELSE v_case.priority
  END;

  v_already :=
    v_case.priority = v_next_priority
    AND COALESCE(v_case.metadata->'escalation'->>'reason', '') = v_reason
    AND COALESCE(v_case.metadata->'escalation'->>'case_event_type', '') = v_case_event_type;

  BEGIN v_correlation_id := NULLIF(v_args->>'correlation_id', '')::UUID;
  EXCEPTION WHEN others THEN v_correlation_id := NULL; END;
  IF v_correlation_id IS NULL THEN v_correlation_id := gen_random_uuid(); END IF;

  v_settings_resolution_id := public.log_settings_resolution(
    p_organization_id => v_case.organization_id,
    p_category => 'support_policy',
    p_winning_scope_type => v_policy.scope_type,
    p_winning_scope_id => v_policy.scope_id,
    p_winning_settings_id => v_policy.settings_id,
    p_winning_settings_version_id => v_policy.settings_version_id,
    p_winning_version => v_policy.version,
    p_scope_path => COALESCE(v_policy.scope_path, '[]'::jsonb),
    p_inputs => jsonb_build_object('action', 'escalate_support_case')
  );

  IF NOT v_already THEN
    v_new_version := v_case.version + 1;
    v_escalation_count := COALESCE(NULLIF(v_case.metadata->'escalation'->>'count', '')::INT, 0) + 1;
    UPDATE public.support_cases
       SET priority = v_next_priority,
           metadata = public.deep_merge_jsonb(
             COALESCE(metadata, '{}'::jsonb),
             jsonb_build_object(
               'escalation', jsonb_build_object(
                 'count', v_escalation_count,
                 'reason', v_reason,
                 'target_priority', v_target_priority,
                 'previous_priority', v_case.priority,
                 'case_event_type', v_case_event_type,
                 'escalated_at', now(),
                 'escalated_by_user_id', v_user_id
               )
             )
           ),
           version = v_new_version,
           updated_at = now()
     WHERE id = v_case_id;

    INSERT INTO public.support_case_events (
      support_case_id, organization_id, event_type, from_status, to_status,
      actor_user_id, payload, case_version, settings_resolution_id
    ) VALUES (
      v_case_id, v_case.organization_id,
      v_case_event_type,
      v_case.status, v_case.status,
      v_user_id,
      jsonb_build_object(
        'reason', v_reason,
        'previous_priority', v_case.priority,
        'target_priority', v_target_priority,
        'priority', v_next_priority,
        'escalation_count', v_escalation_count
      ),
      v_new_version, v_settings_resolution_id
    );

    PERFORM public.enqueue_domain_event(
      p_organization_id => v_case.organization_id,
      p_event_type => v_domain_event_type,
      p_resource_type => 'support_case',
      p_resource_id => v_case_id,
      p_payload => jsonb_build_object(
        'support_case_id', v_case_id,
        'reason', v_reason,
        'previous_priority', v_case.priority,
        'priority', v_next_priority,
        'escalation_count', v_escalation_count
      ),
      p_correlation_id => v_correlation_id
    );

    PERFORM public.log_decision(
      p_organization_id => v_case.organization_id,
      p_decision_category => v_decision_category,
      p_resource_type => 'support_case',
      p_resource_id => v_case_id,
      p_decision_point => 'escalate',
      p_decision_outcome => v_next_priority,
      p_performed_by_system => 'escalate_support_case_v1',
      p_correlation_id => v_correlation_id,
      p_decision_inputs => jsonb_build_object(
        'reason', v_reason,
        'previous_priority', v_case.priority,
        'priority', v_next_priority,
        'case_event_type', v_case_event_type
      ),
      p_settings_resolution_id => v_settings_resolution_id
    );
  ELSE
    v_new_version := v_case.version;
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', TRUE,
    'support_case_id', v_case_id,
    'priority', v_next_priority,
    'status', v_case.status,
    'reason', v_reason,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_settings_resolution_id,
    'version', v_new_version,
    'already_processed', CASE WHEN v_already THEN TRUE ELSE NULL END
  ));
END;
$function$;

REVOKE ALL ON FUNCTION public.escalate_support_case_v1(JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.escalate_support_case_v1(JSONB) FROM anon;
GRANT EXECUTE ON FUNCTION public.escalate_support_case_v1(JSONB) TO authenticated, service_role;

-- public.resolve_support_case_v1(JSONB): signature, return shape and grants unchanged.
CREATE OR REPLACE FUNCTION public.resolve_support_case_v1(p_args JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_args JSONB := COALESCE(p_args, '{}'::jsonb);
  v_user_id UUID := auth.uid();
  v_case_id UUID;
  v_case RECORD;
  v_resolution_text TEXT;
  v_close BOOLEAN := FALSE;
  v_to_status TEXT;
  v_correlation_id UUID;
  v_resolution RECORD;
  v_settings_resolution_id UUID;
  v_new_version INT;
  v_already BOOLEAN := FALSE;
BEGIN
  PERFORM public.assert_capability_v1('support.write');
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'resolve_support_case_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  BEGIN v_case_id := NULLIF(v_args->>'support_case_id', '')::UUID;
  EXCEPTION WHEN others THEN v_case_id := NULL; END;
  IF v_case_id IS NULL THEN
    RAISE EXCEPTION 'resolve_support_case_v1 requires support_case_id' USING ERRCODE = '23502';
  END IF;

  v_resolution_text := NULLIF(btrim(COALESCE(v_args->>'resolution', '')), '');
  v_close := COALESCE((v_args->>'close')::boolean, FALSE);

  SELECT * INTO v_case FROM public.support_cases WHERE id = v_case_id LIMIT 1;
  IF v_case.id IS NULL THEN
    RAISE EXCEPTION 'resolve_support_case_v1: support_case % not found', v_case_id USING ERRCODE = '23503';
  END IF;
  IF NOT public.is_platform_user() AND v_case.organization_id <> public.current_user_org_id() THEN
    RAISE EXCEPTION 'resolve_support_case_v1: cross-tenant access denied' USING ERRCODE = '42501';
  END IF;

  -- Case management is operator work: platform users and same-tenant operators only.
  IF public.support_case_write_scope_v1(v_case.organization_id, v_case.client_id, v_case.sender_id)
       IS DISTINCT FROM 'operator' THEN
    RAISE EXCEPTION 'resolve_support_case_v1: support_case_operator_scope_required' USING ERRCODE = '42501';
  END IF;

  v_to_status := CASE WHEN v_close THEN 'closed' ELSE 'resolved' END;

  -- Idempotency: terminal status already set
  IF v_case.status = v_to_status OR (v_case.status IN ('resolved', 'closed') AND NOT v_close) THEN
    v_already := TRUE;
  END IF;

  BEGIN v_correlation_id := NULLIF(v_args->>'correlation_id', '')::UUID;
  EXCEPTION WHEN others THEN v_correlation_id := NULL; END;
  IF v_correlation_id IS NULL THEN v_correlation_id := gen_random_uuid(); END IF;

  -- Settings resolution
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
      p_inputs => jsonb_build_object('action', 'resolve_support_case', 'close', v_close)
    );
  END IF;

  IF NOT v_already THEN
    v_new_version := v_case.version + 1;
    UPDATE public.support_cases
       SET status = v_to_status,
           status_reason = COALESCE(v_resolution_text, status_reason),
           resolved_at = COALESCE(resolved_at, now()),
           closed_at = CASE WHEN v_close THEN now() ELSE closed_at END,
           metadata = COALESCE(metadata, '{}'::jsonb)
                      || jsonb_strip_nulls(jsonb_build_object('resolution', v_resolution_text)),
           version = v_new_version,
           updated_at = now()
     WHERE id = v_case_id;

    INSERT INTO public.support_case_events (
      support_case_id, organization_id, event_type, from_status, to_status,
      actor_user_id, payload, case_version, settings_resolution_id
    ) VALUES (
      v_case_id, v_case.organization_id,
      CASE WHEN v_close THEN 'support_case.closed' ELSE 'support_case.resolved' END,
      v_case.status, v_to_status,
      v_user_id,
      jsonb_strip_nulls(jsonb_build_object('resolution', v_resolution_text, 'close', v_close)),
      v_new_version, v_settings_resolution_id
    );

    PERFORM public.enqueue_domain_event(
      p_organization_id => v_case.organization_id,
      p_event_type => CASE WHEN v_close THEN 'support_case.closed' ELSE 'support_case.resolved' END,
      p_resource_type => 'support_case',
      p_resource_id => v_case_id,
      p_payload => jsonb_strip_nulls(jsonb_build_object(
        'support_case_id', v_case_id,
        'resolution', v_resolution_text,
        'from_status', v_case.status,
        'to_status', v_to_status
      )),
      p_correlation_id => v_correlation_id
    );

    PERFORM public.log_decision(
      p_organization_id => v_case.organization_id,
      p_decision_category => 'support_case.resolve',
      p_resource_type => 'support_case',
      p_resource_id => v_case_id,
      p_decision_point => 'resolve',
      p_decision_outcome => v_to_status,
      p_performed_by_system => 'resolve_support_case_v1',
      p_correlation_id => v_correlation_id,
      p_decision_inputs => jsonb_strip_nulls(jsonb_build_object(
        'resolution', v_resolution_text,
        'from_status', v_case.status,
        'to_status', v_to_status
      )),
      p_settings_resolution_id => v_settings_resolution_id
    );
  ELSE
    v_new_version := v_case.version;
    v_to_status := v_case.status;
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', TRUE,
    'support_case_id', v_case_id,
    'status', v_to_status,
    'version', v_new_version,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_settings_resolution_id,
    'already_processed', CASE WHEN v_already THEN TRUE ELSE NULL END
  ));
END;
$function$;

REVOKE ALL ON FUNCTION public.resolve_support_case_v1(JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_support_case_v1(JSONB) FROM anon;
GRANT EXECUTE ON FUNCTION public.resolve_support_case_v1(JSONB) TO authenticated, service_role;

-- public.reopen_support_case_v1(JSONB): signature, return shape and grants unchanged.
CREATE OR REPLACE FUNCTION public.reopen_support_case_v1(p_args JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_args JSONB := COALESCE(p_args, '{}'::jsonb);
  v_user_id UUID := auth.uid();
  v_case_id UUID;
  v_case RECORD;
  v_reason TEXT;
  v_correlation_id UUID;
  v_resolution RECORD;
  v_settings_resolution_id UUID;
  v_new_version INT;
  v_already BOOLEAN := FALSE;
BEGIN
  PERFORM public.assert_capability_v1('support.write');
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'reopen_support_case_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  BEGIN v_case_id := NULLIF(v_args->>'support_case_id', '')::UUID;
  EXCEPTION WHEN others THEN v_case_id := NULL; END;
  IF v_case_id IS NULL THEN
    RAISE EXCEPTION 'reopen_support_case_v1 requires support_case_id' USING ERRCODE = '23502';
  END IF;

  v_reason := NULLIF(btrim(COALESCE(v_args->>'reason', '')), '');

  SELECT * INTO v_case FROM public.support_cases WHERE id = v_case_id LIMIT 1;
  IF v_case.id IS NULL THEN
    RAISE EXCEPTION 'reopen_support_case_v1: support_case % not found', v_case_id USING ERRCODE = '23503';
  END IF;
  IF NOT public.is_platform_user() AND v_case.organization_id <> public.current_user_org_id() THEN
    RAISE EXCEPTION 'reopen_support_case_v1: cross-tenant access denied' USING ERRCODE = '42501';
  END IF;

  -- Case management is operator work: platform users and same-tenant operators only.
  IF public.support_case_write_scope_v1(v_case.organization_id, v_case.client_id, v_case.sender_id)
       IS DISTINCT FROM 'operator' THEN
    RAISE EXCEPTION 'reopen_support_case_v1: support_case_operator_scope_required' USING ERRCODE = '42501';
  END IF;

  IF v_case.status = 'open' OR v_case.status = 'in_progress' THEN
    v_already := TRUE;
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
      p_inputs => jsonb_build_object('action', 'reopen_support_case')
    );
  END IF;

  IF NOT v_already THEN
    v_new_version := v_case.version + 1;
    UPDATE public.support_cases
       SET status = 'open',
           status_reason = COALESCE(v_reason, status_reason),
           resolved_at = NULL,
           closed_at = NULL,
           metadata = COALESCE(metadata, '{}'::jsonb)
                      || jsonb_strip_nulls(jsonb_build_object(
                           'reopen_reason', v_reason,
                           'reopened_at', now(),
                           'previous_status', v_case.status
                         )),
           version = v_new_version,
           updated_at = now()
     WHERE id = v_case_id;

    INSERT INTO public.support_case_events (
      support_case_id, organization_id, event_type, from_status, to_status,
      actor_user_id, payload, case_version, settings_resolution_id
    ) VALUES (
      v_case_id, v_case.organization_id,
      'support_case.reopened', v_case.status, 'open',
      v_user_id,
      jsonb_strip_nulls(jsonb_build_object('reason', v_reason)),
      v_new_version, v_settings_resolution_id
    );

    PERFORM public.enqueue_domain_event(
      p_organization_id => v_case.organization_id,
      p_event_type => 'support_case.reopened',
      p_resource_type => 'support_case',
      p_resource_id => v_case_id,
      p_payload => jsonb_strip_nulls(jsonb_build_object(
        'support_case_id', v_case_id,
        'reason', v_reason,
        'from_status', v_case.status,
        'to_status', 'open'
      )),
      p_correlation_id => v_correlation_id
    );

    PERFORM public.log_decision(
      p_organization_id => v_case.organization_id,
      p_decision_category => 'support_case.reopen',
      p_resource_type => 'support_case',
      p_resource_id => v_case_id,
      p_decision_point => 'reopen',
      p_decision_outcome => 'reopened',
      p_performed_by_system => 'reopen_support_case_v1',
      p_correlation_id => v_correlation_id,
      p_decision_inputs => jsonb_strip_nulls(jsonb_build_object(
        'reason', v_reason,
        'from_status', v_case.status
      )),
      p_settings_resolution_id => v_settings_resolution_id
    );
  ELSE
    v_new_version := v_case.version;
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', TRUE,
    'support_case_id', v_case_id,
    'status', 'open',
    'version', v_new_version,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_settings_resolution_id,
    'already_processed', CASE WHEN v_already THEN TRUE ELSE NULL END
  ));
END;
$function$;

REVOKE ALL ON FUNCTION public.reopen_support_case_v1(JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reopen_support_case_v1(JSONB) FROM anon;
GRANT EXECUTE ON FUNCTION public.reopen_support_case_v1(JSONB) TO authenticated, service_role;

-- public.add_support_tag_v1(JSONB): signature, return shape and grants unchanged.
CREATE OR REPLACE FUNCTION public.add_support_tag_v1(p_args JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_args JSONB := COALESCE(p_args, '{}'::jsonb);
  v_user_id UUID := auth.uid();
  v_case_id UUID;
  v_case RECORD;
  v_tag TEXT;
  v_action TEXT;
  v_correlation_id UUID;
  v_resolution RECORD;
  v_settings_resolution_id UUID;
  v_already BOOLEAN := FALSE;
  v_new_tags TEXT[];
  v_new_version INT;
BEGIN
  PERFORM public.assert_capability_v1('support.write');
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'add_support_tag_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  BEGIN v_case_id := NULLIF(v_args->>'support_case_id', '')::UUID;
  EXCEPTION WHEN others THEN v_case_id := NULL; END;
  IF v_case_id IS NULL THEN
    RAISE EXCEPTION 'add_support_tag_v1 requires support_case_id' USING ERRCODE = '23502';
  END IF;

  v_tag := lower(NULLIF(btrim(COALESCE(v_args->>'tag', '')), ''));
  IF v_tag IS NULL THEN
    RAISE EXCEPTION 'add_support_tag_v1 requires tag' USING ERRCODE = '23502';
  END IF;

  v_action := lower(NULLIF(btrim(COALESCE(v_args->>'action', '')), ''));
  IF v_action IS NULL THEN
    v_action := 'add';
  END IF;
  IF v_action NOT IN ('add', 'remove') THEN
    RAISE EXCEPTION 'add_support_tag_v1: action must be add or remove' USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_case FROM public.support_cases WHERE id = v_case_id LIMIT 1;
  IF v_case.id IS NULL THEN
    RAISE EXCEPTION 'add_support_tag_v1: support_case % not found', v_case_id USING ERRCODE = '23503';
  END IF;
  IF NOT public.is_platform_user() AND v_case.organization_id <> public.current_user_org_id() THEN
    RAISE EXCEPTION 'add_support_tag_v1: cross-tenant access denied' USING ERRCODE = '42501';
  END IF;

  -- Case management is operator work: platform users and same-tenant operators only.
  IF public.support_case_write_scope_v1(v_case.organization_id, v_case.client_id, v_case.sender_id)
       IS DISTINCT FROM 'operator' THEN
    RAISE EXCEPTION 'add_support_tag_v1: support_case_operator_scope_required' USING ERRCODE = '42501';
  END IF;

  -- Idempotency
  IF v_action = 'add' AND v_case.tags IS NOT NULL AND v_tag = ANY(v_case.tags) THEN
    v_already := TRUE;
  ELSIF v_action = 'remove' AND (v_case.tags IS NULL OR NOT v_tag = ANY(v_case.tags)) THEN
    v_already := TRUE;
  END IF;

  BEGIN v_correlation_id := NULLIF(v_args->>'correlation_id', '')::UUID;
  EXCEPTION WHEN others THEN v_correlation_id := NULL; END;
  IF v_correlation_id IS NULL THEN v_correlation_id := gen_random_uuid(); END IF;

  -- Settings resolution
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
      p_inputs => jsonb_build_object('action', v_action, 'tag', v_tag)
    );
  END IF;

  IF NOT v_already THEN
    -- Build new denormalized tags[] projection.
    IF v_action = 'add' THEN
      v_new_tags := (
        SELECT array(
          SELECT DISTINCT t
          FROM unnest(COALESCE(v_case.tags, ARRAY[]::TEXT[]) || ARRAY[v_tag]) t
          ORDER BY t
        )
      );
    ELSE
      v_new_tags := (
        SELECT array(
          SELECT t FROM unnest(COALESCE(v_case.tags, ARRAY[]::TEXT[])) t
           WHERE t <> v_tag
           ORDER BY t
        )
      );
    END IF;

    v_new_version := v_case.version + 1;

    UPDATE public.support_cases
       SET tags = COALESCE(v_new_tags, ARRAY[]::TEXT[]),
           version = v_new_version,
           updated_at = now()
     WHERE id = v_case_id;

    -- Insert immutable history row.
    INSERT INTO public.support_case_tags (
      support_case_id, organization_id, tag, action,
      actor_user_id, metadata
    ) VALUES (
      v_case_id, v_case.organization_id, v_tag, v_action,
      v_user_id,
      jsonb_strip_nulls(jsonb_build_object('correlation_id', v_correlation_id))
    );

    -- Append case event.
    INSERT INTO public.support_case_events (
      support_case_id, organization_id, event_type, from_status, to_status,
      actor_user_id, payload, case_version, settings_resolution_id
    ) VALUES (
      v_case_id, v_case.organization_id,
      CASE WHEN v_action = 'add' THEN 'support_case.tag_added' ELSE 'support_case.tag_removed' END,
      v_case.status, v_case.status,
      v_user_id,
      jsonb_strip_nulls(jsonb_build_object('tag', v_tag, 'action', v_action)),
      v_new_version, v_settings_resolution_id
    );

    PERFORM public.enqueue_domain_event(
      p_organization_id => v_case.organization_id,
      p_event_type => CASE WHEN v_action = 'add' THEN 'support_case.tag_added' ELSE 'support_case.tag_removed' END,
      p_resource_type => 'support_case',
      p_resource_id => v_case_id,
      p_payload => jsonb_strip_nulls(jsonb_build_object(
        'support_case_id', v_case_id,
        'tag', v_tag,
        'action', v_action
      )),
      p_correlation_id => v_correlation_id
    );

    PERFORM public.log_decision(
      p_organization_id => v_case.organization_id,
      p_decision_category => 'support_case.tag',
      p_resource_type => 'support_case',
      p_resource_id => v_case_id,
      p_decision_point => 'tag',
      p_decision_outcome => v_action,
      p_performed_by_system => 'add_support_tag_v1',
      p_correlation_id => v_correlation_id,
      p_decision_inputs => jsonb_build_object('tag', v_tag, 'action', v_action),
      p_settings_resolution_id => v_settings_resolution_id
    );
  ELSE
    v_new_version := v_case.version;
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', TRUE,
    'support_case_id', v_case_id,
    'tag', v_tag,
    'action', v_action,
    'version', v_new_version,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_settings_resolution_id,
    'already_processed', CASE WHEN v_already THEN TRUE ELSE NULL END
  ));
END;
$function$;

REVOKE ALL ON FUNCTION public.add_support_tag_v1(JSONB) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.add_support_tag_v1(JSONB) FROM anon;
GRANT EXECUTE ON FUNCTION public.add_support_tag_v1(JSONB) TO authenticated, service_role;

COMMIT;
