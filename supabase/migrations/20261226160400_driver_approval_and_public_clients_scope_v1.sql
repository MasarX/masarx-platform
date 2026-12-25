-- 1. Approving a driver application no longer moves an existing account. The approval looked the applicant up by email
--    and overwrote the organization, role, scope and status of the account it found, so an application that named a
--    user of another tenant pulled that user into the applicant's organization. An existing account is now linked as
--    it is when it belongs to the approved organization and has the applicant's email. Otherwise the approval is
--    refused with invited_auth_user_conflict, as tenant signup does since 202609041040.
-- 2. The public client list shows only clients marked is_public_reference = true. The fallback that named the most
--    recently changed clients of any tenant is gone, whatever the policy says.
-- 3. A tenant administrator who invites an address that is in use elsewhere gets one answer that does not say where.
--    Platform accounts keep the detailed message.
--
-- Signatures, return shapes and grants do not change, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.marketplace_apply_participant_request_v1(p_request_id uuid, p_decision text, p_reviewer_user_id uuid DEFAULT NULL::uuid, p_invited_auth_user_id uuid DEFAULT NULL::uuid, p_invite_email_sent boolean DEFAULT false, p_invite_redirect_to text DEFAULT NULL::text, p_approved_organization_id uuid DEFAULT NULL::uuid, p_approved_user_id uuid DEFAULT NULL::uuid, p_decision_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_claims JSONB := NULL;
  v_role TEXT := NULL;
  v_decision TEXT := lower(btrim(COALESCE(p_decision, '')));
  v_req public.marketplace_participant_requests%ROWTYPE;
  v_policy JSONB;
  v_listing_status TEXT := 'curated_network';
  v_create_lightweight_org BOOLEAN := TRUE;
  v_user_type TEXT := 'driver';
  v_role_key TEXT := 'driver';
  v_org_id UUID := NULL;
  v_user_id UUID := NULL;
  v_profile_id UUID := NULL;
  v_doc JSONB;
  v_capability TEXT;
  v_document_type TEXT;
  v_document_ref TEXT;
  v_review_resolution_id UUID := NULL;
  v_existing_user public.users%ROWTYPE;
  v_provision_error_code TEXT := 'provision_failed';
BEGIN
  BEGIN
    v_claims := current_setting('request.jwt.claims', true)::jsonb;
  EXCEPTION
    WHEN others THEN
      v_claims := NULL;
  END;

  v_role := NULLIF(btrim(COALESCE(v_claims->>'role', '')), '');
  IF session_user IS DISTINCT FROM 'postgres'
     AND session_user IS DISTINCT FROM 'supabase_admin'
     AND v_role IS DISTINCT FROM 'service_role' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'service_role_required'));
  END IF;

  IF v_decision = 'approve' THEN
    v_decision := 'approved';
  ELSIF v_decision = 'reject' THEN
    v_decision := 'rejected';
  END IF;

  IF p_request_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_id_required'));
  END IF;

  IF v_decision NOT IN ('approved', 'rejected') THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_decision'));
  END IF;

  SELECT *
    INTO v_req
    FROM public.marketplace_participant_requests
   WHERE id = p_request_id
   FOR UPDATE;

  IF v_req.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_not_found'));
  END IF;

  IF v_req.status <> 'pending' THEN
    RETURN jsonb_strip_nulls(
      jsonb_build_object(
        'ok', TRUE,
        'id', v_req.id,
        'status', v_req.status,
        'approved_organization_id', v_req.approved_organization_id,
        'approved_user_id', v_req.approved_user_id,
        'approved_participant_profile_id', v_req.approved_participant_profile_id,
        'already_processed', TRUE
      )
    );
  END IF;

  v_policy := public.marketplace_compliance_policy_v1(
    jsonb_build_object(
      'organization_id', COALESCE(v_req.requested_organization_id, p_approved_organization_id),
      'participant_type_key', v_req.requested_participant_type_key
    )
  );
  v_listing_status := COALESCE(
    NULLIF(v_policy #>> ARRAY['participant_types', v_req.requested_participant_type_key, 'default_listing_status'], ''),
    'curated_network'
  );
  v_create_lightweight_org := public.tenant_signup_policy_bool_v1(v_policy, ARRAY['onboarding', 'create_lightweight_org'], TRUE);
  v_user_type := lower(COALESCE(NULLIF(btrim(v_policy #>> ARRAY['onboarding', 'initial_user_type']), ''), 'driver'));
  v_role_key := lower(COALESCE(NULLIF(btrim(v_policy #>> ARRAY['onboarding', 'initial_role_key']), ''), v_user_type));

  SELECT settings_resolution_id
    INTO v_review_resolution_id
    FROM public.marketplace_resolve_policy_row_v1(
      'marketplace_compliance_policy',
      jsonb_build_object(
        'organization_id', COALESCE(v_req.requested_organization_id, p_approved_organization_id),
        'participant_type_key', v_req.requested_participant_type_key
      )
    )
   LIMIT 1;

  IF v_decision = 'rejected' THEN
    UPDATE public.marketplace_participant_requests
       SET status = 'rejected',
           review_decision = 'rejected',
           reviewed_at = now(),
           reviewed_by = COALESCE(p_reviewer_user_id, reviewed_by),
           review_reason = COALESCE(p_decision_metadata->>'reason', review_reason),
           decision_metadata = COALESCE(decision_metadata, '{}'::jsonb)
             || COALESCE(p_decision_metadata, '{}'::jsonb)
             || jsonb_build_object('decision', 'rejected', 'review_applied_at', now()),
           updated_at = now()
     WHERE id = v_req.id;

    PERFORM public.log_decision(
      p_organization_id := COALESCE(v_req.requested_organization_id, public.marketplace_system_org_id_v1()),
      p_decision_category := 'marketplace_compliance_policy',
      p_resource_type := 'marketplace_participant_request',
      p_resource_id := v_req.id,
      p_decision_point := 'participant_request.review',
      p_decision_outcome := 'rejected',
      p_performed_by_system := 'marketplace_apply_participant_request_v1',
      p_decision_inputs := COALESCE(p_decision_metadata, '{}'::jsonb),
      p_decision_reason := COALESCE(p_decision_metadata->>'reason', 'review_rejected'),
      p_settings_resolution_id := v_review_resolution_id
    );

    RETURN jsonb_build_object('ok', TRUE, 'id', v_req.id, 'status', 'rejected');
  END IF;

  IF v_req.requested_participant_type_key = 'freelancer_driver' AND p_invited_auth_user_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invited_auth_user_required'));
  END IF;

  BEGIN
    IF v_req.requested_participant_type_key = 'provider_tenant' THEN
      v_org_id := COALESCE(v_req.requested_organization_id, p_approved_organization_id);
      v_user_id := COALESCE(v_req.requested_by_user_id, p_approved_user_id, p_invited_auth_user_id);
      IF v_org_id IS NULL THEN
        RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'approved_organization_required'));
      END IF;
    ELSE
      v_org_id := COALESCE(v_req.approved_organization_id, p_approved_organization_id);

      IF v_org_id IS NULL AND v_create_lightweight_org THEN
        INSERT INTO public.organizations (
          name,
          slug
        )
        VALUES (
          v_req.organization_name,
          public.tenant_signup_next_org_slug_v1(v_req.organization_slug, v_req.organization_name)
        )
        RETURNING id INTO v_org_id;
      END IF;

      IF v_org_id IS NULL THEN
        RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'organization_provision_required'));
      END IF;

      INSERT INTO public.users (
        id,
        organization_id,
        email,
        full_name,
        user_type,
        status,
        access_scope_type,
        access_scope_id
      )
      VALUES (
        p_invited_auth_user_id,
        v_org_id,
        v_req.email,
        COALESCE(NULLIF(v_req.full_name, ''), v_req.email),
        v_user_type,
        'active',
        'tenant',
        NULL
      )
      ON CONFLICT (id) DO NOTHING
      RETURNING id INTO v_user_id;

      -- An account that already exists is linked as it is. It never changes organization, role or scope here.
      IF v_user_id IS NULL THEN
        SELECT *
          INTO v_existing_user
          FROM public.users
         WHERE id = p_invited_auth_user_id
         FOR UPDATE;

        IF v_existing_user.id IS NULL
           OR v_existing_user.organization_id IS DISTINCT FROM v_org_id
           OR lower(btrim(COALESCE(v_existing_user.email, '')))
              IS DISTINCT FROM lower(btrim(COALESCE(v_req.email, ''))) THEN
          v_provision_error_code := 'invited_auth_user_conflict';
          RAISE EXCEPTION 'participant request invited auth user conflicts with the approved organization or email'
            USING ERRCODE = '23505';
        END IF;

        v_user_id := v_existing_user.id;
      END IF;

      PERFORM public.provision_rbac_roles_from_templates_v1(
        v_org_id,
        ARRAY[v_role_key],
        NULL
      );
    END IF;

    INSERT INTO public.marketplace_participant_profiles (
      organization_id,
      participant_type_key,
      status,
      listing_status,
      compliance_state,
      display_name,
      legal_name,
      contact_email,
      contact_phone,
      locale,
      timezone,
      network_metadata,
      profile,
      last_verified_at
    )
    VALUES (
      v_org_id,
      v_req.requested_participant_type_key,
      'approved',
      v_listing_status,
      'approved',
      COALESCE(NULLIF(v_req.full_name, ''), v_req.organization_name),
      v_req.organization_name,
      v_req.email,
      v_req.phone,
      v_req.locale,
      NULL,
      jsonb_build_object(
        'approved_via_request_id', v_req.id,
        'invite_email_sent', COALESCE(p_invite_email_sent, FALSE)
      ),
      jsonb_build_object(
        'experience_summary', v_req.experience_summary,
        'website_url', v_req.website_url
      ),
      now()
    )
    ON CONFLICT (organization_id) DO UPDATE
    SET
      participant_type_key = EXCLUDED.participant_type_key,
      status = 'approved',
      listing_status = EXCLUDED.listing_status,
      compliance_state = 'approved',
      display_name = EXCLUDED.display_name,
      legal_name = EXCLUDED.legal_name,
      contact_email = EXCLUDED.contact_email,
      contact_phone = EXCLUDED.contact_phone,
      locale = EXCLUDED.locale,
      network_metadata = COALESCE(public.marketplace_participant_profiles.network_metadata, '{}'::jsonb)
        || EXCLUDED.network_metadata,
      profile = COALESCE(public.marketplace_participant_profiles.profile, '{}'::jsonb)
        || EXCLUDED.profile,
      last_verified_at = now(),
      suspended_at = NULL,
      updated_at = now()
    RETURNING id INTO v_profile_id;

    IF v_user_id IS NOT NULL THEN
      INSERT INTO public.marketplace_participant_memberships (
        participant_profile_id,
        user_id,
        membership_role,
        status,
        is_primary,
        metadata
      )
      VALUES (
        v_profile_id,
        v_user_id,
        'owner',
        'active',
        TRUE,
        jsonb_build_object('source_request_id', v_req.id)
      )
      ON CONFLICT (participant_profile_id, user_id) DO UPDATE
      SET
        membership_role = EXCLUDED.membership_role,
        status = 'active',
        is_primary = TRUE,
        metadata = COALESCE(public.marketplace_participant_memberships.metadata, '{}'::jsonb)
          || EXCLUDED.metadata,
        updated_at = now();
    END IF;

    FOR v_capability IN
      SELECT value
        FROM jsonb_array_elements_text(
          CASE
            WHEN jsonb_typeof(v_req.capabilities_requested) = 'array' THEN v_req.capabilities_requested
            ELSE '[]'::jsonb
          END
        ) AS capability(value)
    LOOP
      IF btrim(COALESCE(v_capability, '')) = '' THEN
        CONTINUE;
      END IF;

      INSERT INTO public.marketplace_participant_capabilities (
        participant_profile_id,
        capability_key,
        status,
        source_request_id,
        evidence,
        metadata
      )
      VALUES (
        v_profile_id,
        lower(btrim(v_capability)),
        'active',
        v_req.id,
        '{}'::jsonb,
        jsonb_build_object('approved_via_request_id', v_req.id)
      )
      ON CONFLICT (participant_profile_id, capability_key) DO UPDATE
      SET
        status = 'active',
        source_request_id = EXCLUDED.source_request_id,
        metadata = COALESCE(public.marketplace_participant_capabilities.metadata, '{}'::jsonb)
          || EXCLUDED.metadata,
        updated_at = now();
    END LOOP;

    FOR v_doc IN
      SELECT value
        FROM jsonb_array_elements(
          CASE
            WHEN jsonb_typeof(v_req.verification_documents) = 'array' THEN v_req.verification_documents
            ELSE '[]'::jsonb
          END
        ) AS doc(value)
    LOOP
      v_document_type := NULLIF(btrim(COALESCE(v_doc->>'document_type_key', '')), '');
      IF v_document_type IS NULL THEN
        CONTINUE;
      END IF;

      v_document_ref := NULLIF(btrim(COALESCE(v_doc->>'document_ref', '')), '');

      INSERT INTO public.marketplace_verification_records (
        participant_profile_id,
        document_type_key,
        status,
        document_ref,
        issued_at,
        expires_at,
        reviewed_at,
        reviewed_by,
        reviewer_notes,
        evidence,
        metadata
      )
      VALUES (
        v_profile_id,
        lower(v_document_type),
        COALESCE(NULLIF(btrim(COALESCE(v_doc->>'status', '')), ''), 'approved'),
        v_document_ref,
        NULLIF(v_doc->>'issued_at', '')::timestamptz,
        NULLIF(v_doc->>'expires_at', '')::timestamptz,
        now(),
        p_reviewer_user_id,
        NULLIF(btrim(COALESCE(v_doc->>'reviewer_notes', '')), ''),
        COALESCE(v_doc->'evidence', '{}'::jsonb),
        jsonb_build_object('approved_via_request_id', v_req.id)
      );
    END LOOP;
  EXCEPTION
    WHEN others THEN
      PERFORM public.marketplace_participant_request_record_error_v1(
        v_req.id,
        v_provision_error_code,
        SQLERRM,
        jsonb_build_object('sqlstate', SQLSTATE, 'decision', v_decision)
      );
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', jsonb_build_object('code', v_provision_error_code, 'message', SQLERRM, 'sqlstate', SQLSTATE)
      );
  END;

  UPDATE public.marketplace_participant_requests
     SET status = 'approved',
         review_decision = 'approved',
         reviewed_at = now(),
         reviewed_by = COALESCE(p_reviewer_user_id, reviewed_by),
         review_reason = COALESCE(p_decision_metadata->>'reason', review_reason),
         decision_metadata = COALESCE(decision_metadata, '{}'::jsonb)
           || COALESCE(p_decision_metadata, '{}'::jsonb)
           || jsonb_build_object(
             'decision', 'approved',
             'review_applied_at', now(),
             'invite_email_sent', COALESCE(p_invite_email_sent, FALSE)
           ),
         approved_organization_id = v_org_id,
         approved_user_id = COALESCE(v_user_id, p_approved_user_id),
         approved_auth_user_id = COALESCE(p_invited_auth_user_id, approved_auth_user_id),
         approved_participant_profile_id = v_profile_id,
         invite_email_sent_at = CASE WHEN COALESCE(p_invite_email_sent, FALSE) THEN now() ELSE invite_email_sent_at END,
         invite_redirect_to = COALESCE(NULLIF(btrim(COALESCE(p_invite_redirect_to, '')), ''), invite_redirect_to),
         updated_at = now()
   WHERE id = v_req.id;

  PERFORM public.log_decision(
    p_organization_id := COALESCE(v_org_id, public.marketplace_system_org_id_v1()),
    p_decision_category := 'marketplace_compliance_policy',
    p_resource_type := 'marketplace_participant_request',
    p_resource_id := v_req.id,
    p_decision_point := 'participant_request.review',
    p_decision_outcome := 'approved',
    p_performed_by_system := 'marketplace_apply_participant_request_v1',
    p_decision_inputs := COALESCE(p_decision_metadata, '{}'::jsonb),
    p_decision_reason := COALESCE(p_decision_metadata->>'reason', 'review_approved'),
    p_settings_resolution_id := v_review_resolution_id
  );

  PERFORM public.marketplace_append_event_v1(
    COALESCE(v_org_id, public.marketplace_system_org_id_v1()),
    'marketplace_participant_request',
    v_req.id,
    'participant_request.approved',
    jsonb_build_object(
      'participant_profile_id', v_profile_id,
      'participant_type_key', v_req.requested_participant_type_key
    )
  );

  RETURN jsonb_strip_nulls(
    jsonb_build_object(
      'ok', TRUE,
      'id', v_req.id,
      'status', 'approved',
      'approved_organization_id', v_org_id,
      'approved_user_id', v_user_id,
      'approved_participant_profile_id', v_profile_id
    )
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.marketplace_apply_participant_request_v1(uuid, text, uuid, uuid, boolean, text, uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketplace_apply_participant_request_v1(uuid, text, uuid, uuid, boolean, text, uuid, uuid, jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketing_landing_clients_list_v1(p_locale text DEFAULT NULL::text)
 RETURNS TABLE(client_id uuid, display_name text, logo_url text, sort_order integer, source text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_policy JSONB;
  v_enabled BOOLEAN;
  v_max_items INT;
BEGIN
  v_policy := public.resolve_settings_merged('marketing_landing_clients_policy', 'global', NULL::uuid);
  v_enabled := COALESCE(NULLIF(v_policy->>'enabled', '')::BOOLEAN, TRUE);
  IF NOT v_enabled THEN
    RETURN;
  END IF;

  v_max_items := GREATEST(COALESCE(NULLIF(v_policy->>'max_items', '')::INT, 6), 1);

  -- Always opt-in. The policy cannot turn this off, because the caller is not signed in.
  RETURN QUERY
  WITH configured AS (
    SELECT
      c.id AS client_id,
      COALESCE(NULLIF(BTRIM(c.settings_override->>'public_display_name'), ''), c.name) AS display_name,
      NULLIF(BTRIM(c.settings_override->>'public_logo_url'), '') AS logo_url,
      CASE
        WHEN COALESCE(c.settings_override->>'public_sort_order', '') ~ '^-?[0-9]+$'
          THEN (c.settings_override->>'public_sort_order')::INT
        ELSE 1000
      END AS sort_order
    FROM public.clients c
    WHERE c.status = 'active'
      AND LOWER(COALESCE(c.settings_override->>'is_public_reference', '')) = 'true'
    ORDER BY sort_order, c.updated_at DESC, c.name
    LIMIT v_max_items
  )
  SELECT
    configured.client_id::UUID,
    configured.display_name::TEXT,
    configured.logo_url::TEXT,
    configured.sort_order::INT,
    'configured'::TEXT AS source
  FROM configured;
END;
$function$;

REVOKE ALL ON FUNCTION public.marketing_landing_clients_list_v1(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marketing_landing_clients_list_v1(text) TO service_role, edge_api_gateway_role, edge_marketing_role;

-- Make the stored policy say what the function does. Other values stay as they are.
SELECT public.upsert_settings_value_v1(
  p_category := s.category,
  p_scope_type := s.scope_type,
  p_scope_id := s.scope_id,
  p_value := COALESCE(s.cached_value, '{}'::jsonb)
    || '{"require_public_flag": true, "fallback_when_empty": false}'::jsonb,
  p_system_actor := 'migration:20261226160400_driver_approval_and_public_clients_scope_v1.sql',
  p_schema_version := 1,
  p_change_reason := 'Show only clients that agreed to be public references'
)
FROM public.settings s
WHERE s.category = 'marketing_landing_clients_policy'
  AND s.scope_type = 'global'
  AND s.scope_id IS NULL
  AND NOT COALESCE(s.cached_value, '{}'::jsonb)
    @> '{"require_public_flag": true, "fallback_when_empty": false}'::jsonb;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_apply_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_is_service BOOLEAN := public.request_role_is_service_v1();
  v_actor_user_id UUID := COALESCE(NULLIF(p_args->>'actor_user_id', '')::uuid, auth.uid());
  v_actor public.users%ROWTYPE;
  v_actor_scope_type TEXT;
  v_actor_scope_id UUID;
  v_actor_policy JSONB;
  v_role public.rbac_roles%ROWTYPE;
  v_template public.rbac_role_templates%ROWTYPE;
  v_target_org_id UUID := NULLIF(p_args->>'organization_id', '')::uuid;
  v_email TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'email', '')), ''));
  v_full_name TEXT := NULLIF(btrim(COALESCE(p_args->>'full_name', '')), '');
  v_role_key TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'role_key', '')), ''));
  v_access_scope_type TEXT := lower(COALESCE(NULLIF(btrim(p_args->>'access_scope_type'), ''), 'tenant'));
  v_access_scope_id UUID := NULLIF(p_args->>'access_scope_id', '')::uuid;
  v_auth_user_id UUID := NULLIF(p_args->>'auth_user_id', '')::uuid;
  v_invite_email_sent BOOLEAN := COALESCE((p_args->>'invite_email_sent')::boolean, false);
  v_invite_email_requested BOOLEAN := COALESCE((p_args->>'send_invite_email_requested')::boolean, false);
  v_invite_redirect_to TEXT := NULLIF(btrim(COALESCE(p_args->>'invite_redirect_to', '')), '');
  v_preflight_only BOOLEAN := COALESCE((p_args->>'preflight_only')::boolean, false);
  v_existing public.users%ROWTYPE;
  v_target_user_id UUID;
  v_user_type TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'user_type', '')), ''));
  v_default_user_type TEXT;
  v_role_id UUID;
  v_assignment_id UUID;
  v_idempotent BOOLEAN := FALSE;
  v_status TEXT;
  v_correlation_id UUID := gen_random_uuid();
  v_decision_id UUID := gen_random_uuid();
BEGIN
  IF v_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires actor_user_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT u.* INTO v_actor FROM public.users u WHERE u.id = v_actor_user_id;
  IF v_actor.id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 actor user % not found', v_actor_user_id
      USING ERRCODE = '23503';
  END IF;

  v_target_org_id := COALESCE(v_target_org_id, v_actor.organization_id);

  IF (NOT v_is_service AND v_actor_user_id IS DISTINCT FROM auth.uid())
     OR v_actor.status IS DISTINCT FROM 'active'
     OR NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = v_actor.organization_id
       AND lower(COALESCE(o.billing_status, 'active')) <> 'suspended')
     OR (v_actor.access_scope_type IS DISTINCT FROM 'platform'
       AND v_target_org_id IS DISTINCT FROM v_actor.organization_id) THEN
    RAISE EXCEPTION 'tenant_user_invite:inviter_not_authorized' USING ERRCODE = '42501';
  END IF;

  v_actor_scope_type := CASE WHEN v_actor.access_scope_type = 'platform'
    THEN 'global' ELSE v_actor.access_scope_type END;
  v_actor_scope_id := CASE WHEN v_actor_scope_type = 'tenant'
    THEN v_actor.organization_id ELSE v_actor.access_scope_id END;
  SELECT policy INTO v_actor_policy
    FROM public.resolve_access_control_policy_v1(v_actor_scope_type, v_actor_scope_id, FALSE)
    LIMIT 1;
  IF NOT COALESCE((SELECT allowed FROM public.access_eval_capability_v1(v_actor_policy,
    'users.manage', v_actor_scope_type, v_actor_scope_id, v_actor.id, v_actor.user_type)), FALSE) THEN
    RAISE EXCEPTION 'tenant_user_invite:inviter_not_authorized' USING ERRCODE = '42501';
  END IF;

  IF v_target_org_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires organization_id'
      USING ERRCODE = '23502';
  END IF;

  IF v_email IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires email'
      USING ERRCODE = '23502';
  END IF;

  IF v_role_key IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires role_key'
      USING ERRCODE = '23502';
  END IF;

  SELECT lv.value INTO v_default_user_type
    FROM public.lookup_definitions ld
    JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
   WHERE ld.category = 'user_type'
     AND lv.status = 'active'
   ORDER BY COALESCE(lv.is_default, FALSE) DESC, COALESCE(lv.sort_order, 0), lv.value
   LIMIT 1;

  IF v_user_type IS NULL THEN
    SELECT lv.value INTO v_user_type
      FROM public.lookup_definitions ld
      JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
     WHERE ld.category = 'user_type'
       AND lv.status = 'active'
       AND lv.value = v_role_key
     LIMIT 1;

    v_user_type := COALESCE(v_user_type, v_default_user_type);
  ELSIF NOT EXISTS (
    SELECT 1
      FROM public.lookup_definitions ld
      JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
     WHERE ld.category = 'user_type'
       AND lv.status = 'active'
       AND lv.value = v_user_type
  ) THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 unsupported user_type %', v_user_type
      USING ERRCODE = '23514';
  END IF;

  IF v_user_type IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 user_type lookup has no active default'
      USING ERRCODE = '23514';
  END IF;

  IF v_access_scope_type NOT IN ('platform', 'tenant', 'client', 'sender') THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 unsupported access_scope_type %', v_access_scope_type
      USING ERRCODE = '23514';
  END IF;

  IF v_access_scope_type IN ('platform', 'tenant') THEN
    v_access_scope_id := NULL;
  ELSIF v_access_scope_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires access_scope_id for %', v_access_scope_type
      USING ERRCODE = '23502';
  END IF;

  SELECT u.* INTO v_existing
    FROM public.users u
   WHERE lower(u.email) = v_email
   LIMIT 1;

  IF v_existing.id IS NOT NULL AND v_existing.organization_id IS DISTINCT FROM v_target_org_id THEN
    -- Only a platform account learns that the address is in use elsewhere.
    IF v_actor.access_scope_type IS DISTINCT FROM 'platform' THEN
      RAISE EXCEPTION 'tenant_user_invite:email_unavailable' USING ERRCODE = '23505';
    END IF;
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 email % already belongs to another organization', v_email
      USING ERRCODE = '23505';
  END IF;

  IF v_existing.id IS NULL AND v_auth_user_id IS NOT NULL THEN
    SELECT u.* INTO v_existing
      FROM public.users u
     WHERE u.id = v_auth_user_id
     LIMIT 1;

    IF v_existing.id IS NOT NULL AND v_existing.organization_id IS DISTINCT FROM v_target_org_id THEN
      IF v_actor.access_scope_type IS DISTINCT FROM 'platform' THEN
        RAISE EXCEPTION 'tenant_user_invite:email_unavailable' USING ERRCODE = '23505';
      END IF;
      RAISE EXCEPTION 'tenant_user_invite_apply_v1 auth user % already belongs to another organization', v_auth_user_id
        USING ERRCODE = '23505';
    END IF;
  END IF;

  SELECT t.* INTO v_template FROM public.rbac_role_templates t
  WHERE t.key = v_role_key AND t.is_active FOR UPDATE;
  SELECT r.* INTO v_role FROM public.rbac_roles r
  WHERE r.organization_id = v_target_org_id AND r.key = v_role_key FOR UPDATE;

  IF (v_role.id IS NULL AND v_template.id IS NULL) OR v_role.is_active IS FALSE THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 role_key % not found or provisionable for org %', v_role_key, v_target_org_id
      USING ERRCODE = '23503';
  END IF;

  -- Preflight and apply check the rights the invitation would confer.
  PERFORM public.tenant_user_invite_assert_role_subset_v1(v_actor, v_target_org_id,
    COALESCE(v_existing.user_type, v_user_type), v_role_key, v_role.id, v_template.id,
    COALESCE(v_existing.access_scope_type, v_access_scope_type),
    CASE WHEN v_existing.id IS NULL THEN v_access_scope_id ELSE v_existing.access_scope_id END,
    COALESCE(v_existing.id, v_auth_user_id));

  IF v_preflight_only THEN
    RETURN jsonb_build_object(
      'ok', true,
      'preflight_only', true,
      'organization_id', v_target_org_id,
      'role_key', v_role_key,
      'existing_user_id', v_existing.id
    );
  END IF;

  v_target_user_id := COALESCE(v_existing.id, v_auth_user_id);

  IF v_target_user_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires auth_user_id for a new user'
      USING ERRCODE = '23502';
  END IF;

  v_status := CASE WHEN v_invite_email_sent OR v_invite_email_requested THEN 'invited' ELSE 'active' END;
  v_full_name := COALESCE(v_full_name, v_email);

  INSERT INTO public.users (
    id,
    organization_id,
    email,
    full_name,
    user_type,
    status,
    access_scope_type,
    access_scope_id
  ) VALUES (
    v_target_user_id,
    v_target_org_id,
    v_email,
    v_full_name,
    v_user_type,
    v_status,
    v_access_scope_type,
    v_access_scope_id
  )
  ON CONFLICT (id) DO UPDATE
  SET email = EXCLUDED.email,
      full_name = COALESCE(NULLIF(public.users.full_name, ''), EXCLUDED.full_name)
  RETURNING id INTO v_target_user_id;

  IF v_template.id IS NOT NULL THEN
    PERFORM public.provision_rbac_roles_from_templates_v1(v_target_org_id, ARRAY[v_role_key], NULL);
  END IF;

  SELECT r.id INTO v_role_id
    FROM public.rbac_roles r
   WHERE r.organization_id = v_target_org_id
     AND r.key = v_role_key
   LIMIT 1;

  IF v_role_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 role_key % not found in org %', v_role_key, v_target_org_id
      USING ERRCODE = '23503';
  END IF;

  SELECT a.id INTO v_assignment_id
    FROM public.rbac_user_role_assignments a
   WHERE a.organization_id = v_target_org_id
     AND a.user_id = v_target_user_id
     AND a.role_id = v_role_id
     AND a.revoked_at IS NULL
   LIMIT 1;

  IF v_assignment_id IS NULL THEN
    INSERT INTO public.rbac_user_role_assignments (
      organization_id,
      user_id,
      role_id,
      assigned_by_user_id,
      metadata
    ) VALUES (
      v_target_org_id,
      v_target_user_id,
      v_role_id,
      v_actor_user_id,
      jsonb_strip_nulls(jsonb_build_object(
        'source', 'tenant_user_invite_apply_v1',
        'invite_email_sent', v_invite_email_sent,
        'send_invite_email_requested', v_invite_email_requested,
        'invite_redirect_to', v_invite_redirect_to
      ))
    )
    RETURNING id INTO v_assignment_id;
  ELSE
    v_idempotent := TRUE;
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system,
    correlation_id, settings_resolution_id
  ) VALUES (
    v_decision_id, v_target_org_id,
    'users.invite', 'user', v_target_user_id,
    'tenant_user_invite_apply_v1',
    CASE WHEN v_idempotent THEN 'idempotent_existing_assignment' ELSE 'invited' END,
    jsonb_strip_nulls(jsonb_build_object(
      'actor_user_id', v_actor_user_id,
      'email', v_email,
      'role_key', v_role_key,
      'user_type', v_user_type,
      'access_scope_type', v_access_scope_type,
      'access_scope_id', v_access_scope_id,
      'invite_email_sent', v_invite_email_sent,
      'send_invite_email_requested', v_invite_email_requested,
      'idempotent_no_op', v_idempotent
    )) || jsonb_build_object('invite_redirect_to', v_invite_redirect_to),
    'tenant_user_invite_apply_v1', v_correlation_id, v_decision_id
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload,
    correlation_id, status
  ) VALUES (
    v_target_org_id, 'user.invited', 'user', v_target_user_id,
    jsonb_strip_nulls(jsonb_build_object(
      'actor_user_id', v_actor_user_id,
      'email', v_email,
      'role_key', v_role_key,
      'user_type', v_user_type,
      'invite_email_sent', v_invite_email_sent,
      'send_invite_email_requested', v_invite_email_requested,
      'idempotent_no_op', v_idempotent
    )) || jsonb_build_object('invite_redirect_to', v_invite_redirect_to),
    v_correlation_id, 'pending'
  );

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', true,
    'user_id', v_target_user_id,
    'organization_id', v_target_org_id,
    'email', v_email,
    'full_name', v_full_name,
    'user_type', v_user_type,
    'role_key', v_role_key,
    'status', v_status,
    'access_scope_type', v_access_scope_type,
    'access_scope_id', v_access_scope_id,
    'rbac_user_role_assignment_id', v_assignment_id,
    'invite_email_sent', v_invite_email_sent,
    'invite_redirect_to', v_invite_redirect_to,
    'idempotent_no_op', v_idempotent,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  ));
END;
$function$;

REVOKE ALL ON FUNCTION public.tenant_user_invite_apply_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_apply_v1(jsonb) TO service_role;

COMMIT;
