-- The answer of a provider is stored whatever it leads to, and a call without a stored answer does not repeat without end.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- A service signs in with a name instead of a user id. It can write audited records, and the audit names it.
-- The name of a signed-in service, or NULL for a person and for a sign-in without a name. The database role of the service
-- says which one it is; a service with the general role has only its name.
CREATE FUNCTION public.signed_in_service_v1()
RETURNS TEXT LANGUAGE sql STABLE SET search_path TO 'public', 'pg_temp' AS $$
  SELECT CASE WHEN public.signed_in_person_v1() IS NULL AND c.name IS NOT NULL AND c.role IS NOT NULL AND c.role NOT IN ('authenticated', 'anon')
              THEN CASE WHEN c.role LIKE 'edge\_%' THEN c.role ELSE left(c.name, 60) END END
    FROM (SELECT NULLIF(btrim(COALESCE(NULLIF(current_setting('request.jwt.claim.sub', TRUE), ''), j.claims->>'sub')), '') AS name,
                 NULLIF(btrim(COALESCE(NULLIF(current_setting('request.jwt.claim.role', TRUE), ''), j.claims->>'role')), '') AS role
            FROM (SELECT NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb AS claims) j) c;
$$;

CREATE OR REPLACE FUNCTION public.audit_append_v1(p_organization_id uuid, p_action text, p_outcome text, p_resource_type text, p_resource_id text, p_resource_label text, p_changes jsonb, p_metadata jsonb, p_reason text, p_service_actor uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_id UUID;
  v_user UUID := public.signed_in_person_v1();
  v_service TEXT := CASE WHEN v_user IS NULL THEN public.signed_in_service_v1() END;
  v_actor_type TEXT;
  v_app TEXT;
BEGIN
  IF v_user IS NULL AND (v_service IS NOT NULL OR public.request_role_is_service_v1()) THEN
    v_user := p_service_actor;
    v_actor_type := 'service';
  END IF;
  IF v_user IS NOT NULL THEN
    SELECT CASE WHEN u.access_scope_type = 'platform' THEN 'platform' ELSE 'user' END
      INTO v_actor_type FROM public.users u WHERE u.id = v_user;
    v_actor_type := COALESCE(v_actor_type, 'user');
  END IF;

  -- The app names itself in this header, so it is a hint and not proof.
  BEGIN
    v_app := lower(left(NULLIF(btrim(current_setting('request.headers', true)::jsonb->>'x-client-info'), ''), 60));
  EXCEPTION WHEN invalid_text_representation THEN
    v_app := NULL;
  END;

  INSERT INTO public.audit_events (organization_id, category, action, outcome, actor_type, actor_user_id, source_app,
    resource_type, resource_id, resource_label, reason, changes, metadata, correlation_id)
  VALUES (COALESCE(p_organization_id, '00000000-0000-0000-0000-000000000000'), split_part(p_action, '.', 1), p_action,
    p_outcome, COALESCE(v_actor_type, 'system'), v_user, v_app, p_resource_type, p_resource_id,
    left(p_resource_label, 200), left(p_reason, 1000), public.audit_scrub_v1(p_changes),
    COALESCE(public.audit_scrub_v1(p_metadata), '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object('service', v_service)), public.current_correlation_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.project_address_from_primary_geocode_v1(p_address_id uuid, p_client_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_address RECORD;
  v_geocode RECORD;
  v_policy JSONB := '{}'::jsonb;
  v_min_confidence NUMERIC := NULL;
  v_validation_status TEXT := 'needs_review';
  v_raw_input JSONB := NULL;
  v_provided_coordinates GEOGRAPHY(POINT, 4326) := NULL;
  v_projected_coordinates GEOGRAPHY(POINT, 4326) := NULL;
  v_coordinate_source TEXT := 'primary_geocode';
  v_use_provided_coordinates BOOLEAN := FALSE;
  v_previous_skip TEXT := COALESCE(current_setting('app.address_versioning_skip',true),'');
BEGIN
  SELECT * INTO v_address FROM public.addresses
    WHERE id=p_address_id AND client_id=p_client_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('projected',FALSE,'reason','address_missing','address_id',p_address_id);
  END IF;
  -- Match the carrier addresses_update policy instead of elevating a scoped geocode writer.
  IF public.signed_in_person_v1() IS NOT NULL AND NOT COALESCE(public.request_is_service_role_v1(),FALSE)
    AND NOT COALESCE(public.user_has_resource_capability_v1('addresses','write')
      AND (public.is_platform_user() OR (public.current_user_scope_type()='tenant'
        AND v_address.organization_id=public.current_user_org_id())),FALSE) THEN
    RETURN jsonb_build_object('projected',FALSE,'reason','address_write_scope_denied','address_id',p_address_id);
  END IF;
  IF v_address.last_corrected_at IS NOT NULL OR v_address.correction_count>0 THEN
    RETURN jsonb_build_object('projected',FALSE,'reason','manual_correction_preserved','address_id',p_address_id);
  END IF;

  SELECT
      g.id,
      g.coordinates,
      g.confidence_score,
      g.provider_name,
      g.geocoded_at
    INTO v_geocode
    FROM public.geocodes g
   WHERE g.address_id = v_address.id
     AND g.client_id = v_address.client_id
     AND g.is_primary IS TRUE
     AND (g.expires_at IS NULL OR g.expires_at > now())
   ORDER BY g.geocoded_at DESC
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'projected', FALSE,
      'reason', 'primary_geocode_missing',
      'address_id', v_address.id
    );
  END IF;

  v_policy := COALESCE(
    public.resolve_settings('geocoding_policy', 'client', v_address.client_id),
    public.resolve_settings('geocoding_policy', 'tenant', v_address.organization_id),
    public.resolve_settings('geocoding_policy', 'global', NULL),
    '{}'::jsonb
  );

  v_min_confidence := COALESCE(
    NULLIF(v_policy #>> '{local_lookup,min_confidence}', '')::NUMERIC,
    NULLIF(v_policy #>> '{provider_agreement_rules,primary_threshold}', '')::NUMERIC,
    NULLIF(v_policy ->> 'primary_threshold', '')::NUMERIC
  );

  v_use_provided_coordinates := COALESCE(
    NULLIF(v_policy #>> '{coordinate_handling,use_provided_coordinates}', '')::BOOLEAN,
    NULLIF(v_policy ->> 'use_provided_coordinates', '')::BOOLEAN,
    FALSE
  );

  IF v_use_provided_coordinates THEN
    BEGIN
      v_raw_input := v_address.raw_input::jsonb;
    EXCEPTION
      WHEN OTHERS THEN
        v_raw_input := NULL;
    END;

    IF v_raw_input IS NOT NULL THEN
      v_provided_coordinates := public.address_coordinates_from_payload_v1(v_raw_input);
    END IF;
  END IF;

  IF v_provided_coordinates IS NOT NULL THEN
    v_projected_coordinates := v_provided_coordinates;
    v_coordinate_source := 'provided_coordinates';
  ELSE
    v_projected_coordinates := v_geocode.coordinates;
  END IF;

  -- Carrier addresses.validation_status is TEXT: pending/valid/invalid/needs_review, not a lookup contract.

  IF v_min_confidence IS NOT NULL
     AND COALESCE(v_geocode.confidence_score, 0) >= v_min_confidence THEN
    v_validation_status := 'valid';
  END IF;

  PERFORM set_config('app.address_versioning_skip', '1', true);
  BEGIN
    UPDATE public.addresses
       SET coordinates = v_projected_coordinates,
           validation_status = v_validation_status
     WHERE id = v_address.id
       AND client_id = v_address.client_id
       AND (coordinates IS DISTINCT FROM v_projected_coordinates
         OR validation_status IS DISTINCT FROM v_validation_status);
  EXCEPTION
    WHEN OTHERS THEN
      PERFORM set_config('app.address_versioning_skip', v_previous_skip, true);
      RAISE;
  END;
  PERFORM set_config('app.address_versioning_skip', v_previous_skip, true);

  RETURN jsonb_build_object(
    'projected', TRUE,
    'address_id', v_address.id,
    'geocode_id', v_geocode.id,
    'provider_name', v_geocode.provider_name,
    'confidence_score', v_geocode.confidence_score,
    'min_confidence', v_min_confidence,
    'validation_status', v_validation_status,
    'geocoded_at', v_geocode.geocoded_at,
    'coordinate_source', v_coordinate_source,
    'provided_coordinates_preserved', v_provided_coordinates IS NOT NULL
  );
END;
$function$;

-- Avoid parsing a service subject such as edge-function as a UUID while checking paused work.
CREATE OR REPLACE FUNCTION public.workflow_run_paused_v1(p_workflow_run_id uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_paused text[] := public.paused_organization_ids_v1();
  v_organization text;
BEGIN
  IF v_paused IS NULL THEN
    RETURN FALSE;
  END IF;
  SELECT public.workflow_run_organization_v1(r.context, r.workflow_template_id) INTO v_organization
  FROM public.workflow_runs r WHERE r.id = p_workflow_run_id;
  RETURN COALESCE(v_organization = ANY (v_paused)
    AND (public.signed_in_person_v1() IS NULL OR public.is_platform_user() OR v_organization = public.current_user_org_id()::text), FALSE);
END;
$function$;

-- The organization of the call whose answer is being stored, or NULL outside the three answer-time settings.
CREATE FUNCTION public.provider_answer_setting_organization_v1(p_category TEXT)
RETURNS UUID LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
  SELECT CASE WHEN p_category IN ('client_webhook_policy', 'label_design', 'geocoding_policy') THEN
    (SELECT COALESCE(
      public.outbound_call_organization_v1(o.workflow_run_step_id, o.shipment_id)::uuid,
      public.mapping_studio_try_uuid_v1(o.context->>'organization_id'))
       FROM public.outbound_calls o
      WHERE o.id = public.mapping_studio_try_uuid_v1(current_setting('app.answered_call_id', TRUE)))
  END;
$$;

-- Storing the answer of a provider needs three settings: where the client wants a cancellation reported, the label design for a
-- new shipment, and how sure a geocode must be. The api-caller reads these three, only while it stores an answer, and only
-- for the organization of that call.
CREATE FUNCTION public.provider_answer_setting_allowed_v1(p_category TEXT, p_context JSONB, p_scope_path JSONB)
RETURNS BOOLEAN LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
DECLARE
  v_call UUID := public.mapping_studio_try_uuid_v1(current_setting('app.answered_call_id', TRUE));
  v_organization UUID;
BEGIN
  IF v_call IS NULL OR p_category NOT IN ('client_webhook_policy', 'label_design', 'geocoding_policy') THEN
    RETURN FALSE;
  END IF;
  SELECT COALESCE(public.outbound_call_organization_v1(o.workflow_run_step_id, o.shipment_id)::uuid, public.mapping_studio_try_uuid_v1(o.context->>'organization_id'))
    INTO v_organization FROM public.outbound_calls o WHERE o.id = v_call;
  RETURN v_organization IS NOT NULL
    AND COALESCE(public.mapping_studio_try_uuid_v1(p_context->>'organization_id'),
          (SELECT c.organization_id FROM public.clients c WHERE c.id = public.mapping_studio_try_uuid_v1(p_context->>'client_id')),
          (SELECT public.resolve_organization_id_for_scope_v1(x->>'scope_type', public.mapping_studio_try_uuid_v1(x->>'scope_id')) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_scope_path) = 'array' THEN p_scope_path ELSE '[]' END) x WHERE x->>'scope_type' <> 'global' LIMIT 1)) = v_organization
    AND NOT EXISTS (SELECT 1 FROM public.clients c WHERE c.id = public.mapping_studio_try_uuid_v1(p_context->>'client_id') AND c.organization_id <> v_organization);
END;
$$;

CREATE OR REPLACE FUNCTION public.settings_policy_assert_context_scope_v1(p_category text, p_context jsonb, p_scope_path jsonb DEFAULT NULL::jsonb, p_bound_org uuid DEFAULT NULL::uuid)
 RETURNS void
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_context JSONB := COALESCE(p_context, '{}'::jsonb);
  v_map_context BOOLEAN := p_category = 'map_policy' AND p_scope_path IS NULL;
  v_claims JSONB := COALESCE(auth.jwt(), '{}'::jsonb);
  v_subject TEXT := COALESCE(NULLIF(current_setting('request.jwt.claim.sub', TRUE), ''),
                             NULLIF(v_claims ->> 'sub', ''));
  v_claim_role TEXT := COALESCE(NULLIF(v_claims ->> 'role', ''),
                                NULLIF(current_setting('request.jwt.claim.role', TRUE), ''));
  v_sql_role TEXT := COALESCE(NULLIF(current_setting('role', TRUE), 'none'), session_user);
  v_has_jwt BOOLEAN := v_claim_role IS NOT NULL OR v_subject IS NOT NULL OR v_claims <> '{}'::jsonb;
  v_role TEXT := CASE WHEN v_has_jwt THEN v_claim_role ELSE v_sql_role END;
  v_has_uuid_subject BOOLEAN := public.mapping_studio_try_uuid_v1(v_subject) IS NOT NULL
    AND (v_claims ->> 'sub' IS NULL OR public.mapping_studio_try_uuid_v1(v_claims ->> 'sub') IS NOT NULL);
  v_has_privileged_scope BOOLEAN := FALSE;
  v_target_org UUID;
  v_scope_org UUID;
  v_allowed_org UUID;
  v_resource_rel REGCLASS;
  v_scope RECORD;
  v_caller_scope_type TEXT;
  v_caller_scope_id UUID;
  v_caller_client_id UUID;
  v_check_caller BOOLEAN := FALSE;
BEGIN
  IF jsonb_typeof(v_context) IS DISTINCT FROM 'object' THEN
    IF v_map_context THEN
      RAISE EXCEPTION 'map_policy context must be a JSON object' USING ERRCODE = '22023';
    END IF;
    v_context := '{}'::jsonb;
  END IF;

  -- A request retains its SQL role inside a definer. Edge lookups are limited to their workflow categories.
  v_has_privileged_scope := COALESCE(v_role = 'service_role', FALSE);
  IF v_role = v_sql_role THEN
    IF p_bound_org IS NULL AND NOT v_has_privileged_scope AND v_role = 'edge_api_caller_role' THEN
      p_bound_org := public.provider_answer_setting_organization_v1(p_category);
    END IF;
    IF p_scope_path IS NOT NULL THEN
      v_has_privileged_scope := v_has_privileged_scope OR COALESCE(
        (v_role IN ('edge_api_gateway_role', 'edge_webhook_role', 'edge_api_caller_role', 'edge_label_renderer_role')
          AND p_category IN ('workflow_defaults', 'worker_cadence', 'outbound_retry_policy',
                             'provider_failover_policy', 'provider_usage_policy'))
        OR (v_role = 'edge_label_renderer_role'
          AND p_category IN ('label_design', 'label_print_policy', 'shipment_reference_policy'))
        OR (v_role = 'edge_api_caller_role' AND p_category = 'outbound_egress_policy')
        OR (v_role IN ('edge_api_gateway_role', 'edge_webhook_role') AND p_category = 'shipment_operation_policy'),
        FALSE
      );
      IF p_bound_org IS NULL AND NOT v_has_privileged_scope AND v_role = 'edge_api_gateway_role'
          AND v_context ? 'webhook_source_id' THEN
        -- Bind configured account lookups to the source's organization.
        SELECT s.organization_id INTO p_bound_org
        FROM public.webhook_sources s
        WHERE s.id = public.mapping_studio_try_uuid_v1(v_context ->> 'webhook_source_id')
          AND s.enabled
          AND EXISTS (
            SELECT 1 FROM public.api_routes r
            JOIN public.api_route_packs p ON p.id = r.pack_id
            WHERE r.enabled AND p.enabled
              AND COALESCE(NULLIF(r.policy #>> '{provider_account,category}', ''),
                           NULLIF(r.policy #>> '{auth,binding_category}', '')) = p_category
          );
      END IF;
    ELSIF v_role = 'edge_api_gateway_role' THEN
      v_has_privileged_scope := COALESCE(p_category IN ('public_tracking_policy', 'shipment_promise_policy'), FALSE);
    END IF;
  END IF;
  IF NOT v_has_privileged_scope AND v_has_uuid_subject THEN
    v_has_privileged_scope := COALESCE(public.is_platform_user(), FALSE);
  END IF;

  IF p_bound_org IS NULL AND NOT v_map_context AND (v_has_privileged_scope
      OR (NOT v_has_jwt AND session_user IN ('postgres', 'supabase_admin') AND v_sql_role = session_user)) THEN
    RETURN;
  END IF;

  -- A signed-in user names only clients, senders and sources it may see, also inside a definer. Edge roles keep the
  -- organization rule below.
  IF v_has_uuid_subject AND NOT v_has_privileged_scope
     AND COALESCE(v_role, '') NOT LIKE 'edge\_%' THEN
    v_check_caller := TRUE;
    SELECT u.access_scope_type, u.access_scope_id,
           CASE u.access_scope_type WHEN 'client' THEN u.access_scope_id WHEN 'sender' THEN s.client_id END
      INTO v_caller_scope_type, v_caller_scope_id, v_caller_client_id
      FROM public.users u
      LEFT JOIN public.senders s ON u.access_scope_type = 'sender' AND s.id = u.access_scope_id
     WHERE u.id = public.mapping_studio_try_uuid_v1(v_subject);
  END IF;

  FOR v_scope IN
    SELECT selector.scope_type,
           CASE WHEN v_map_context THEN public.map_policy_context_uuid_v1(v_context, selector.context_key)
                ELSE public.mapping_studio_try_uuid_v1(v_context ->> selector.context_key)
           END AS scope_id
      FROM (VALUES ('tenant', 'organization_id'), ('client', 'client_id'), ('sender', 'sender_id'),
                   ('source', 'webhook_source_id'), ('resource', 'resource_id')) selector(scope_type, context_key)
     WHERE p_scope_path IS NULL AND v_context ? selector.context_key
    UNION
    SELECT r.scope_type, public.mapping_studio_try_uuid_v1(v_context ->> k.context_key)
      FROM public.scope_type_registry r
      CROSS JOIN LATERAL jsonb_array_elements_text(r.context_keys) k(context_key)
     WHERE p_scope_path IS NOT NULL AND r.is_enabled AND r.entity_table IS NOT NULL
       AND v_context ? k.context_key
    UNION
    SELECT entry ->> 'scope_type', public.mapping_studio_try_uuid_v1(entry ->> 'scope_id')
      FROM jsonb_array_elements(p_scope_path) AS path(entry)
  LOOP
    CONTINUE WHEN v_scope.scope_id IS NULL;

    IF v_scope.scope_type = 'tenant' THEN
      SELECT id INTO v_scope_org FROM public.organizations WHERE id = v_scope.scope_id;
    ELSIF p_scope_path IS NOT NULL THEN
      v_scope_org := public.resolve_organization_id_for_scope_v1(v_scope.scope_type, v_scope.scope_id);
    ELSIF v_scope.scope_type = 'client' THEN
      SELECT organization_id INTO v_scope_org FROM public.clients WHERE id = v_scope.scope_id;
    ELSIF v_scope.scope_type = 'sender' THEN
      SELECT c.organization_id INTO v_scope_org
        FROM public.senders s JOIN public.clients c ON c.id = s.client_id
       WHERE s.id = v_scope.scope_id;
    ELSIF v_scope.scope_type = 'source' THEN
      SELECT ws.organization_id INTO v_scope_org
        FROM public.webhook_sources ws
        LEFT JOIN public.senders s ON s.id = ws.sender_id
        LEFT JOIN public.clients c ON c.id = s.client_id
       WHERE ws.id = v_scope.scope_id
         AND (ws.sender_id IS NULL OR c.organization_id = ws.organization_id);
    ELSE
      SELECT resource_scope_rel INTO v_resource_rel
        FROM public.settings_category_registry WHERE category = p_category;
      v_scope_org := NULL;
      IF v_resource_rel IS NOT NULL THEN
        BEGIN
          EXECUTE format('SELECT organization_id FROM %s WHERE id = $1', v_resource_rel)
            INTO v_scope_org USING v_scope.scope_id;
        EXCEPTION WHEN undefined_column OR undefined_table THEN
          v_scope_org := NULL;
        END;
      END IF;
    END IF;

    IF v_scope_org IS NULL OR (v_target_org IS NOT NULL AND v_target_org <> v_scope_org) THEN
      RAISE EXCEPTION 'Policy context is outside the permitted organization scope' USING ERRCODE = '42501';
    END IF;
    v_target_org := v_scope_org;

    -- A client reaches itself and its senders. A sender reaches itself and its parent client. A source without a
    -- sender belongs to the organization.
    IF v_check_caller AND v_caller_scope_type IS DISTINCT FROM 'tenant'
       AND (CASE v_scope.scope_type
         WHEN 'client' THEN v_scope.scope_id IS DISTINCT FROM v_caller_client_id
         WHEN 'sender' THEN NOT EXISTS (
           SELECT 1 FROM public.senders s
            WHERE s.id = v_scope.scope_id AND s.client_id = v_caller_client_id
              AND (v_caller_scope_type = 'client' OR s.id = v_caller_scope_id))
         WHEN 'source' THEN EXISTS (
           SELECT 1 FROM public.webhook_sources ws
             JOIN public.senders s ON s.id = ws.sender_id
            WHERE ws.id = v_scope.scope_id
              AND (s.client_id IS DISTINCT FROM v_caller_client_id
                OR (v_caller_scope_type IS DISTINCT FROM 'client' AND s.id IS DISTINCT FROM v_caller_scope_id)))
         ELSE FALSE
       END) THEN
      RAISE EXCEPTION 'Policy context is outside the permitted organization scope' USING ERRCODE = '42501';
    END IF;
  END LOOP;

  IF v_target_org IS NULL OR (p_bound_org IS NULL AND v_has_privileged_scope) THEN
    RETURN;
  END IF;

  IF p_bound_org IS NOT NULL THEN
    v_allowed_org := p_bound_org;
  ELSIF v_has_uuid_subject THEN
    v_allowed_org := public.current_user_org_id();
  END IF;
  IF v_allowed_org IS DISTINCT FROM v_target_org THEN
    RAISE EXCEPTION 'Policy context is outside the permitted organization scope' USING ERRCODE = '42501';
  END IF;
END;
$function$;

-- An answer that cannot be processed at once stays with its call.
CREATE OR REPLACE FUNCTION public.mark_claimed_edge_job_success_v1(p_job_id uuid, p_lease_token uuid, p_status_code integer, p_headers jsonb, p_body jsonb, p_latency_ms integer)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  PERFORM 1
  FROM public.outbound_calls oc
  WHERE oc.id = p_job_id
    AND oc.status = 'in_progress_edge'
    AND oc.edge_lease_token = p_lease_token
    AND oc.lease_expires_at > now()
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'mark_claimed_edge_job_success_v1: active lease for job % not found', p_job_id;
  END IF;

  UPDATE public.outbound_calls
     SET status = 'completed',
         response_status_code = p_status_code,
         response_headers = public.redact_sensitive_headers(COALESCE(p_headers, '{}'::jsonb)),
         response_body = p_body,
         latency_ms = p_latency_ms,
         completed_at = now(),
         lease_expires_at = NULL,
         edge_lease_token = NULL
   WHERE id = p_job_id AND renderer_credential_ref IS NOT NULL;
  IF FOUND THEN
    RETURN;
  END IF;

  BEGIN
    PERFORM public.log_api_call_event(p_job_id, '{}'::jsonb,
      jsonb_build_object('headers', p_headers, 'body', p_body), p_status_code, p_latency_ms);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'outbound_api_audit_failed';
  END;

  -- The answer of the provider must not get lost when processing it fails. It is stored, and requeue_expired_edge_jobs()
  -- processes it again, without a new call.
  PERFORM set_config('app.answered_call_id', p_job_id::text, TRUE);
  BEGIN
    PERFORM public.mark_outbound_call_success(
      p_job_id,
      p_status_code,
      p_headers,
      p_body,
      p_latency_ms
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'outbound_answer_not_processed';
    UPDATE public.outbound_calls
       SET response_status_code = p_status_code,
           response_headers = COALESCE(p_headers, '{}'::jsonb),
           response_body = COALESCE(p_body, '{}'::jsonb),
           latency_ms = p_latency_ms,
           context = COALESCE(context, '{}'::jsonb) || jsonb_build_object('answer_not_processed', jsonb_build_object('at', now(), 'error', SQLSTATE)),
           edge_lease_token = NULL,
           lease_expires_at = now()
     WHERE id = p_job_id;
  END;
  PERFORM set_config('app.answered_call_id', '', TRUE);
END;
$function$;

-- Does this call create a shipment at a provider? Sending such a call twice can create it twice.
CREATE FUNCTION public.outbound_call_creates_shipment_v1(p_call UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
  SELECT EXISTS (SELECT 1 FROM public.outbound_calls o
      JOIN public.api_gateway_requests g ON g.outbound_call_id = o.id OR g.id = public.mapping_studio_try_uuid_v1(o.context->>'api_gateway_request_id')
      JOIN public.api_routes r ON r.id = g.route_id
    WHERE o.id = p_call AND r.policy#>>'{postprocess,mode}' = 'shipment_create_v1');
$$;

CREATE FUNCTION public.shipment_creation_unknown_v1()
RETURNS TEXT LANGUAGE sql IMMUTABLE SET search_path TO 'pg_catalog', 'pg_temp' AS $$
  SELECT 'shipment_creation_unknown: the provider may have created this shipment; check with the provider before sending it again';
$$;

CREATE OR REPLACE FUNCTION public.mark_outbound_call_failure_v2(p_job_id uuid, p_status_code integer, p_headers jsonb, p_body jsonb, p_error text, p_performed_by_system text, p_correlation_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_job public.outbound_calls%ROWTYPE;
  v_org UUID;
  v_next_retry_count INT;
  v_new_status TEXT;
  v_headers_norm JSONB := public.normalize_headers(COALESCE(p_headers, '{}'::jsonb));

  v_provider_id UUID := NULL;
  v_attempt_number INT := NULL;

  v_policy_row RECORD;
  v_policy JSONB := '{}'::jsonb;
  v_policy_scope_type TEXT;
  v_policy_scope_id UUID;
  v_policy_settings_id UUID;
  v_policy_settings_version_id UUID;
  v_policy_version INT;
  v_scope_path JSONB := '[]'::jsonb;
  v_settings_resolution_id UUID;

  v_retryable_codes JSONB := NULL;
  v_retryable_ranges JSONB := NULL;
  v_permanent_ranges JSONB := NULL;
  v_retry_after_header TEXT;
  v_respect_retry_after BOOLEAN := NULL;
  v_backoff JSONB := NULL;
  v_max_delay_seconds INT := NULL;

  v_is_permanent BOOLEAN := FALSE;
  v_is_retryable BOOLEAN := FALSE;
  v_should_retry BOOLEAN := FALSE;
  v_backoff_seconds INT := 0;
  v_retry_after_seconds INT := NULL;
  v_delay_seconds INT := 0;
  v_retry_reason TEXT := NULL;

  v_executor TEXT := NULLIF(btrim(COALESCE(p_performed_by_system, '')), '');
  v_failover_candidate JSONB := NULL;
  v_unknown BOOLEAN := FALSE;
BEGIN
  IF to_regclass('public.outbound_calls') IS NULL THEN
    RETURN;
  END IF;

  IF v_executor IS NULL THEN
    v_executor := 'unknown_executor';
  END IF;

  SELECT *
  INTO v_job
  FROM public.outbound_calls
  WHERE id = p_job_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Outbound call % not found', p_job_id;
  END IF;

  v_org := public.resolve_organization_id_strict('outbound_call', p_job_id);

  IF v_job.target_type = 'provider' THEN
    v_provider_id := v_job.target_id;
  END IF;

  SELECT *
  INTO v_policy_row
  FROM public.resolve_settings_row_from_context(
    'outbound_retry_policy',
    jsonb_strip_nulls(COALESCE(v_job.context, '{}'::jsonb) || jsonb_build_object('organization_id', v_org))
  )
  LIMIT 1;

  IF NOT FOUND OR v_policy_row.value IS NULL THEN
    RAISE EXCEPTION 'outbound_retry_policy_missing';
  END IF;

  v_policy := v_policy_row.value;
  v_policy_scope_type := v_policy_row.scope_type;
  v_policy_scope_id := v_policy_row.scope_id;
  v_policy_settings_id := v_policy_row.settings_id;
  v_policy_settings_version_id := v_policy_row.settings_version_id;
  v_policy_version := v_policy_row.version;
  v_scope_path := COALESCE(v_policy_row.scope_path, '[]'::jsonb);

  IF v_policy ? 'call_type_overrides' AND jsonb_typeof(v_policy->'call_type_overrides') = 'object' THEN
    v_policy := public.jsonb_deep_merge(
      v_policy,
      COALESCE(v_policy->'call_type_overrides'->v_job.call_type, '{}'::jsonb)
    );
  END IF;

  v_settings_resolution_id := public.log_settings_resolution(
    p_organization_id := v_org,
    p_category := 'outbound_retry_policy',
    p_winning_scope_type := v_policy_scope_type,
    p_winning_scope_id := v_policy_scope_id,
    p_winning_settings_id := v_policy_settings_id,
    p_winning_settings_version_id := v_policy_settings_version_id,
    p_winning_version := v_policy_version,
    p_scope_path := v_scope_path,
    p_inputs := jsonb_strip_nulls(jsonb_build_object(
      'job_id', p_job_id,
      'call_type', v_job.call_type,
      'target_type', v_job.target_type,
      'target_id', v_job.target_id,
      'status_code', p_status_code,
      'executor', v_executor
    )),
    p_merge_notes := NULL
  );

  v_retryable_codes := v_policy#>'{http,retryable_status_codes}';
  v_retryable_ranges := v_policy#>'{http,retryable_status_ranges}';
  v_permanent_ranges := v_policy#>'{http,permanent_status_ranges}';
  v_retry_after_header := lower(NULLIF(v_policy#>>'{http,retry_after_header}', ''));
  v_respect_retry_after := NULLIF(v_policy->>'respect_retry_after', '')::BOOLEAN;
  v_backoff := v_policy->'backoff_seconds';
  v_max_delay_seconds := NULLIF(v_policy->>'max_retry_delay_seconds', '')::INT;

  IF v_retry_after_header IS NULL THEN
    RAISE EXCEPTION 'outbound_retry_policy_missing_retry_after_header';
  END IF;
  IF v_retryable_codes IS NULL OR jsonb_typeof(v_retryable_codes) <> 'array' THEN
    RAISE EXCEPTION 'outbound_retry_policy_missing_retryable_status_codes';
  END IF;
  IF v_retryable_ranges IS NULL OR jsonb_typeof(v_retryable_ranges) <> 'array' THEN
    RAISE EXCEPTION 'outbound_retry_policy_missing_retryable_status_ranges';
  END IF;
  IF v_permanent_ranges IS NULL OR jsonb_typeof(v_permanent_ranges) <> 'array' THEN
    RAISE EXCEPTION 'outbound_retry_policy_missing_permanent_status_ranges';
  END IF;
  IF v_respect_retry_after IS NULL THEN
    RAISE EXCEPTION 'outbound_retry_policy_missing_respect_retry_after';
  END IF;
  IF jsonb_typeof(v_backoff) <> 'array' OR jsonb_array_length(v_backoff) = 0 THEN
    RAISE EXCEPTION 'outbound_retry_policy_missing_backoff_seconds';
  END IF;
  IF v_max_delay_seconds IS NULL OR v_max_delay_seconds < 0 THEN
    RAISE EXCEPTION 'outbound_retry_policy_missing_max_retry_delay_seconds';
  END IF;

  v_next_retry_count := v_job.retry_count + 1;
  v_attempt_number := v_next_retry_count;

  v_is_retryable := EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(v_retryable_codes) AS c(val)
    WHERE (c.val)::INT = p_status_code
  ) OR EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_retryable_ranges) AS r(elem)
    WHERE jsonb_typeof(r.elem) = 'array'
      AND jsonb_array_length(r.elem) = 2
      AND p_status_code BETWEEN (r.elem->>0)::INT AND (r.elem->>1)::INT
  );

  v_is_permanent := (NOT v_is_retryable) AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_permanent_ranges) AS r(elem)
    WHERE jsonb_typeof(r.elem) = 'array'
      AND jsonb_array_length(r.elem) = 2
      AND p_status_code BETWEEN (r.elem->>0)::INT AND (r.elem->>1)::INT
  );

  -- A new shipment goes out again only when the provider cannot have created it: the api-caller proves that nothing was sent,
  -- or the provider itself refused it. No answer, or the answer of a gateway in front of the provider (502, 504, 520, 524),
  -- proves neither.
  v_unknown := ((COALESCE(p_status_code, 0) = 0 AND p_body->>'code' IS DISTINCT FROM 'request_not_sent') OR p_status_code IN (502, 504, 520, 524))
    AND public.outbound_call_creates_shipment_v1(p_job_id);
  v_should_retry := v_is_retryable AND NOT v_unknown AND (v_next_retry_count < v_job.max_retries);

  SELECT COALESCE(NULLIF(value, '')::INT, 0)
  INTO v_backoff_seconds
  FROM jsonb_array_elements_text(v_backoff) WITH ORDINALITY AS arr(value, idx)
  WHERE idx = LEAST(jsonb_array_length(v_backoff), GREATEST(1, v_next_retry_count))
  LIMIT 1;

  v_delay_seconds := GREATEST(COALESCE(v_backoff_seconds, 0), 0);

  IF v_respect_retry_after THEN
    BEGIN
      v_retry_after_seconds := NULLIF(v_headers_norm->>v_retry_after_header, '')::INT;
    EXCEPTION
      WHEN others THEN
        v_retry_after_seconds := NULL;
    END;
    IF v_retry_after_seconds IS NOT NULL AND v_retry_after_seconds > v_delay_seconds THEN
      v_delay_seconds := v_retry_after_seconds;
    END IF;
  END IF;

  IF v_max_delay_seconds IS NOT NULL AND v_max_delay_seconds > 0 THEN
    v_delay_seconds := LEAST(v_delay_seconds, v_max_delay_seconds);
  END IF;

  IF v_should_retry THEN
    v_failover_candidate := public.resolve_outbound_failover_candidate_v1(
      p_job_id,
      'http_failure',
      p_status_code,
      p_error
    );
  END IF;

  IF v_should_retry THEN
    v_new_status := 'failed';
    v_retry_reason := CASE
      WHEN COALESCE((v_failover_candidate->>'applied')::BOOLEAN, FALSE) THEN 'provider_failover_scheduled'
      ELSE 'retry_scheduled'
    END;
  ELSE
    v_new_status := 'permanently_failed';
    v_retry_reason := CASE
      WHEN v_unknown THEN 'shipment_creation_unknown'
      WHEN v_is_permanent THEN 'permanent_status_code'
      WHEN NOT v_is_retryable THEN 'not_retryable_by_policy'
      WHEN v_next_retry_count >= v_job.max_retries THEN 'max_retries_exhausted'
      ELSE 'retry_disallowed'
    END;
  END IF;

  UPDATE public.outbound_calls
  SET
    status = v_new_status,
    retry_count = v_next_retry_count,
    response_status_code = p_status_code,
    response_headers = COALESCE(p_headers, '{}'::jsonb),
    response_body = COALESCE(p_body, '{}'::jsonb),
    error_message = CASE WHEN v_unknown THEN public.shipment_creation_unknown_v1() ELSE p_error END,
    scheduled_at = CASE
      WHEN v_new_status = 'failed' THEN now() + make_interval(secs => COALESCE(NULLIF(v_failover_candidate->>'delay_seconds', '')::INT, v_delay_seconds))
      ELSE public.outbound_calls.scheduled_at
    END,
    completed_at = CASE WHEN v_new_status = 'permanently_failed' THEN now() ELSE NULL END,
    lease_expires_at = NULL,
    context = CASE
      WHEN context IS NULL THEN NULL
      ELSE (context - 'edge_dispatch' - 'async_request_id')
    END
  WHERE id = p_job_id;

  PERFORM public.record_outbound_call_provider_failure_v1(
    p_job_id,
    p_status_code,
    p_error,
    v_executor,
    p_correlation_id
  );

  IF COALESCE((v_failover_candidate->>'applied')::BOOLEAN, FALSE) THEN
    PERFORM public.apply_outbound_call_failover_v1(
      p_job_id,
      v_failover_candidate,
      v_executor,
      p_correlation_id
    );
  END IF;

  IF v_job.call_type IN ('comms_whatsapp', 'comms_sms', 'comms_email', 'comms_voice')
     AND v_provider_id IS NOT NULL
     AND v_attempt_number IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.comms_attempts ca
      WHERE ca.outbound_call_id = p_job_id
        AND ca.attempt_number = v_attempt_number
    ) THEN
      INSERT INTO public.comms_attempts (
        outbound_call_id,
        provider_id,
        attempt_number,
        status,
        provider_message_id,
        error_code,
        error_message,
        cost,
        timestamp
      )
      VALUES (
        p_job_id,
        v_provider_id,
        v_attempt_number,
        'failed',
        NULL,
        v_retry_reason,
        p_error,
        v_job.cost,
        now()
      );
    END IF;
  END IF;

  PERFORM public.log_decision(
    p_organization_id := v_org,
    p_decision_category := 'outbound_call',
    p_resource_type := 'outbound_call',
    p_resource_id := p_job_id,
    p_decision_point := 'http_execution',
    p_decision_outcome := v_new_status,
    p_performed_by_system := v_executor,
    p_correlation_id := p_correlation_id,
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'status', p_status_code,
      'error', p_error,
      'next_retry_count', v_next_retry_count,
      'max_retries', v_job.max_retries,
      'retryable', v_is_retryable,
      'permanent', v_is_permanent,
      'retry_after_seconds', v_retry_after_seconds,
      'delay_seconds', COALESCE(NULLIF(v_failover_candidate->>'delay_seconds', '')::INT, v_delay_seconds),
      'retry_reason', v_retry_reason,
      'failover_applied', COALESCE((v_failover_candidate->>'applied')::BOOLEAN, FALSE),
      'failover_to_provider_id', v_failover_candidate->>'to_provider_id'
    )),
    p_decision_reason := format('Outbound HTTP request failed (executor=%s).', v_executor),
    p_settings_resolution_id := v_settings_resolution_id
  );

  IF v_new_status = 'permanently_failed' THEN
    BEGIN
      PERFORM public.finalize_outbound_workflow_step_v1(p_job_id, v_executor);
    EXCEPTION
      WHEN others THEN
        NULL;
    END;
  END IF;
END;
$function$;

-- A call without a result in time counts as an attempt and ends when none is left.
CREATE OR REPLACE FUNCTION public.requeue_expired_edge_jobs(p_limit integer DEFAULT 100)
 RETURNS TABLE(job_id uuid, previous_status text, lease_expires_at timestamp with time zone, retry_count integer)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_record RECORD;
    v_org_id UUID;
    v_attempts INT;
    v_policy JSONB;
    v_wait INT;
    v_final BOOLEAN;
    v_answered BOOLEAN;
    v_creates BOOLEAN;
BEGIN
    IF to_regclass('public.outbound_calls') IS NULL THEN
        RETURN;
    END IF;

    FOR v_record IN
        SELECT oc.*
        FROM public.outbound_calls oc
        WHERE oc.status = 'in_progress_edge'
          AND oc.lease_expires_at IS NOT NULL
          AND oc.lease_expires_at < now()
        ORDER BY oc.lease_expires_at
        LIMIT GREATEST(COALESCE(p_limit, 100), 1)
        FOR UPDATE SKIP LOCKED
    LOOP
        v_org_id := public.resolve_organization_id_strict('outbound_call', v_record.id);

        -- The provider has answered, only the processing failed. It is repeated from the stored answer; the call does not go
        -- out again.
        v_answered := v_record.context ? 'answer_not_processed';
        IF v_answered THEN
            BEGIN
                PERFORM public.mark_outbound_call_success(v_record.id, v_record.response_status_code, v_record.response_headers, v_record.response_body, v_record.latency_ms);
                UPDATE public.outbound_calls SET context = context - 'answer_not_processed', edge_lease_token = NULL WHERE id = v_record.id;
                CONTINUE;
            EXCEPTION WHEN OTHERS THEN
                RAISE WARNING 'requeue_expired_edge_jobs_answer_not_processed';
            END;
        END IF;

        -- Nobody reported a result in time, so nobody knows what the provider did. A new shipment is not sent again: the provider
        -- can have created it. Any other call counts as an attempt and waits like one. It gets at least one more, because the
        -- worker can have stopped before it sent anything.
        v_creates := NOT v_answered AND public.outbound_call_creates_shipment_v1(v_record.id);
        v_attempts := v_record.retry_count + 1;
        v_final := v_creates OR v_attempts >= GREATEST(v_record.max_retries, 2);
        SELECT p.value INTO v_policy FROM public.resolve_settings_row_from_context('outbound_retry_policy',
          jsonb_strip_nulls(COALESCE(v_record.context, '{}'::jsonb) || jsonb_build_object('organization_id', v_org_id))) p LIMIT 1;
        v_policy := public.jsonb_deep_merge(COALESCE(v_policy, '{}'::jsonb), COALESCE(v_policy->'call_type_overrides'->v_record.call_type, '{}'::jsonb));
        SELECT GREATEST(COALESCE(NULLIF(w.seconds, '')::INT, 0), 0) INTO v_wait
          FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(v_policy->'backoff_seconds') = 'array' THEN v_policy->'backoff_seconds' ELSE '[]'::jsonb END) WITH ORDINALITY AS w(seconds, place)
         WHERE w.place <= v_attempts ORDER BY w.place DESC LIMIT 1;

        UPDATE public.outbound_calls
        SET status = CASE WHEN v_final THEN 'permanently_failed' WHEN v_answered THEN 'in_progress_edge' ELSE 'pending_edge' END,
            retry_count = v_attempts,
            lease_expires_at = CASE WHEN v_answered AND NOT v_final THEN now() + make_interval(secs => COALESCE(v_wait, 0)) END,
            edge_lease_token = NULL,
            error_message = CASE WHEN v_creates THEN public.shipment_creation_unknown_v1()
                WHEN v_final AND v_answered THEN format('answer_not_processed: the provider answered, but the answer could not be processed in %s attempts', v_attempts)
                WHEN v_final THEN format('no_result_reported: no result was stored for this call after %s attempts', v_attempts) ELSE error_message END,
            completed_at = CASE WHEN v_final THEN now() ELSE completed_at END,
            scheduled_at = CASE WHEN v_final OR v_answered THEN scheduled_at ELSE now() + make_interval(secs => COALESCE(v_wait, 0)) END
        WHERE id = v_record.id;

        PERFORM public.log_decision(
            p_organization_id := v_org_id,
            p_decision_category := 'edge_dispatch',
            p_resource_type := 'outbound_call',
            p_resource_id := v_record.id,
            p_decision_point := 'requeue_expired_edge_jobs',
            p_decision_outcome := CASE WHEN v_final THEN 'permanently_failed' WHEN v_answered THEN 'processing_postponed' ELSE 'requeued' END,
            p_performed_by_system := 'requeue_expired_edge_jobs',
            p_correlation_id := NULL,
            p_decision_inputs := jsonb_build_object(
                'previous_status', v_record.status,
                'retry_count', v_attempts,
                'max_retries', v_record.max_retries,
                'lease_expires_at', v_record.lease_expires_at
            ),
            p_decision_reason := CASE WHEN v_creates THEN 'Edge lease expired and the provider may have created the shipment; the call failed and is not sent again.' WHEN v_final THEN 'Edge lease expired and no attempt is left; the call failed.' WHEN v_answered THEN 'The stored answer could not be processed; it is tried again without a new call.' ELSE 'Edge lease expired; job returned to pending_edge queue.' END
        );

        IF v_final THEN
            -- The workflow step of the call ends too, as for every other call that failed for good.
            BEGIN
                PERFORM public.finalize_outbound_workflow_step_v1(v_record.id, 'requeue_expired_edge_jobs');
            EXCEPTION WHEN OTHERS THEN
                RAISE WARNING 'requeue_expired_edge_jobs_step_not_finalized';
            END;
        END IF;

        job_id := v_record.id;
        previous_status := v_record.status;
        lease_expires_at := v_record.lease_expires_at;
        retry_count := v_attempts;
        RETURN NEXT;
    END LOOP;

    RETURN;
END;
$function$;

-- Service-role Edge calls do not have a UUID auth.uid() subject.
CREATE OR REPLACE FUNCTION public.record_audit_event_v1(
  p_action TEXT,
  p_resource_type TEXT,
  p_resource_id TEXT DEFAULT NULL,
  p_organization_id UUID DEFAULT NULL,
  p_changes JSONB DEFAULT NULL,
  p_metadata JSONB DEFAULT '{}'::jsonb,
  p_outcome TEXT DEFAULT 'success',
  p_reason TEXT DEFAULT NULL,
  p_actor_user_id UUID DEFAULT NULL
)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := p_organization_id;
BEGIN
  IF p_action IS NULL OR p_action !~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$' THEN
    RAISE EXCEPTION 'Audit action must look like billing.invoice_refunded' USING ERRCODE = '22023';
  END IF;
  IF p_resource_type IS NULL OR p_resource_type !~ '^[a-z][a-z0-9_]*$' THEN
    RAISE EXCEPTION 'Audit resource type must be a lower-case name' USING ERRCODE = '22023';
  END IF;
  IF p_outcome IS NULL OR p_outcome NOT IN ('success', 'failure', 'denied') THEN
    RAISE EXCEPTION 'Audit outcome must be success, failure or denied' USING ERRCODE = '22023';
  END IF;
  -- A signed-in user acts in their own organization; only platform staff may name another.
  IF public.signed_in_person_v1() IS NOT NULL AND NOT COALESCE(public.is_platform_user(), FALSE) THEN
    IF v_org IS NOT NULL AND v_org IS DISTINCT FROM public.current_user_org_id() THEN
      RAISE EXCEPTION 'Audit event belongs to another organization' USING ERRCODE = '42501';
    END IF;
    v_org := public.current_user_org_id();
  END IF;
  RETURN public.audit_append_v1(v_org, p_action, p_outcome, p_resource_type, p_resource_id,
    NULL, p_changes, p_metadata, p_reason, p_actor_user_id);
END;
$function$;

REVOKE ALL ON FUNCTION public.signed_in_service_v1(), public.provider_answer_setting_organization_v1(TEXT), public.provider_answer_setting_allowed_v1(TEXT, JSONB, JSONB), public.outbound_call_creates_shipment_v1(UUID), public.shipment_creation_unknown_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.signed_in_service_v1(), public.provider_answer_setting_organization_v1(TEXT), public.provider_answer_setting_allowed_v1(TEXT, JSONB, JSONB), public.outbound_call_creates_shipment_v1(UUID), public.shipment_creation_unknown_v1() TO service_role;

COMMIT;
