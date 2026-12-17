-- Migration: support case create scope and resource binding
--
-- Purpose:
--   create_support_case_v1 applies the caller's scope to two more inputs:
--   - Idempotency: a key already used by a case outside the caller's write
--     scope fails with 42501 support_case_scope_denied instead of returning
--     that case's id. Retries within the caller's scope still return
--     already_processed.
--   - Resource binding: an empty resource_id means no link (the type is not
--     kept). A shipment or recipient must exist in the case's organization and
--     be readable by the caller under shipments_select / recipients_select
--     (user_has_resource_capability_v1 read plus the same scope branches).
--     Client and sender callers may link no other resource kind. Every refusal,
--     including an unknown id, raises 42501 support_case_resource_denied.
--   - The idempotency refusal returns no case id, but still shows that the key
--     is taken in the organization: keys are unique per organization
--     (idx_support_cases_org_idempotency), so any create with a taken key
--     fails. Hiding that needs keys unique per caller scope, which is a
--     separate index change.
--
-- Compatibility (AGENTS.md rule 3):
--   Requires the support_write_scope_by_caller_v1 migration from #2157.
--   Retain its caller check through public.support_case_write_scope_v1 and
--   add the two checks above. Signature, return shape and grants are unchanged.
--   Console V2, the only caller, sends subject, priority, channel, client_id
--   and sla_minutes, and no idempotency key or resource. Operators keep linking
--   resource kinds other than shipment and recipient as before. Operators who
--   name a shipment or recipient must now give an id that exists in the
--   organization and that they can read; before, any id was stored.
--
-- Grants: public.create_support_case_v1(JSONB): REVOKE ALL from PUBLIC and
--   anon; GRANT EXECUTE to authenticated, service_role (as before).
-- Policy: none changed.

BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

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
  v_existing_scope TEXT;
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

COMMIT;
