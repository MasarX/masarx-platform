-- The agreed price stays the price both companies said yes to.
--
-- marketplace_request_publish_v1  posts a draft only. It used to put any request back to "published", also an
--                                 accepted one, so its price could be countered by the requester alone.
-- marketplace_offer_submit_v1     refuses a request somebody already accepted, and a price that is not a
--                                 positive number below a trillion.
-- marketplace_award_respond_v1    a new overload names the award version and the offer version the partner
--                                 read. A withdrawn award keeps its id when it is made again, so an old screen
--                                 could accept a price it never showed. The old signature stays for the release
--                                 before this one and answers only an award that was made once.
-- api.marketplace_awards and the marketplace_awards list show award_version.
-- api.marketplace_requests hides the notes, the decision notes and the winning offer of a request from every
-- company but the one that asked: they carry the price another partner was paid. The marketplace_requests list
-- drops the winning offer, which no screen reads there.
--
-- Grants: EXECUTE on the new marketplace_award_respond_v1 overload, in public and api, to authenticated and
-- service_role. Unchanged on the rewritten ones and on both views.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.marketplace_request_publish_v1(p_request_id uuid, p_release_state text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_req public.marketplace_requests%ROWTYPE;
  v_release_state TEXT := lower(btrim(COALESCE(p_release_state, '')));
  v_visibility RECORD;
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_tenant_user_required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_requests.write', 'tenant', v_org_id);

  SELECT *
    INTO v_req
    FROM public.marketplace_requests r
   WHERE r.id = p_request_id
     AND r.requester_organization_id = v_org_id
   FOR UPDATE;

  IF v_req.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_not_found'));
  END IF;

  IF v_req.status = 'published' THEN
    RETURN jsonb_build_object('ok', TRUE, 'id', v_req.id, 'status', 'published', 'already_processed', TRUE);
  END IF;

  -- Only a draft is posted. A closed request is reopened; an awarded or finished one stays as it was agreed.
  IF v_req.status <> 'draft' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_not_publishable'));
  END IF;

  SELECT *
    INTO v_visibility
    FROM public.marketplace_resolve_policy_row_v1(
      'marketplace_visibility_policy',
      jsonb_build_object('organization_id', v_org_id, 'request_kind_key', v_req.request_kind_key)
    )
   LIMIT 1;

  IF v_release_state = '' THEN
    v_release_state := v_req.release_state;
  END IF;
  IF v_release_state = 'curated_network'
     AND NOT public.tenant_signup_policy_bool_v1(v_visibility.value, ARRAY['allow_curated_network_release'], TRUE) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'curated_network_release_blocked'));
  END IF;
  IF v_release_state = 'public'
     AND NOT public.tenant_signup_policy_bool_v1(v_visibility.value, ARRAY['allow_public_release'], FALSE) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'public_release_blocked'));
  END IF;

  UPDATE public.marketplace_requests
     SET status = 'published',
         release_state = COALESCE(NULLIF(v_release_state, ''), release_state),
         published_at = COALESCE(published_at, now()),
         updated_at = now()
   WHERE id = v_req.id;

  PERFORM public.log_decision(
    p_organization_id := v_org_id,
    p_decision_category := 'marketplace_visibility_policy',
    p_resource_type := 'marketplace_request',
    p_resource_id := v_req.id,
    p_decision_point := 'request.publish',
    p_decision_outcome := 'published',
    p_performed_by_system := 'marketplace_request_publish_v1',
    p_decision_inputs := jsonb_build_object('release_state', COALESCE(NULLIF(v_release_state, ''), v_req.release_state)),
    p_decision_reason := 'request_published',
    p_settings_resolution_id := v_visibility.settings_resolution_id
  );

  PERFORM public.marketplace_append_event_v1(
    v_org_id,
    'marketplace_request',
    v_req.id,
    'request.published',
    jsonb_build_object('release_state', COALESCE(NULLIF(v_release_state, ''), v_req.release_state))
  );

  RETURN jsonb_build_object('ok', TRUE, 'id', v_req.id, 'status', 'published');
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_request_publish_v1(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_request_publish_v1(uuid, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_offer_submit_v1(p_request_id uuid, p_message text DEFAULT NULL::text, p_terms jsonb DEFAULT '{}'::jsonb, p_pricing jsonb DEFAULT '{}'::jsonb, p_expires_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_req public.marketplace_requests%ROWTYPE;
  v_kind public.marketplace_request_kinds%ROWTYPE;
  v_profile public.marketplace_participant_profiles%ROWTYPE;
  v_offer_id UUID := gen_random_uuid();
  v_caps JSONB := '[]'::jsonb;
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_participant_required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_offers.write', 'tenant', v_org_id);

  SELECT *
    INTO v_profile
    FROM public.marketplace_participant_profiles p
   WHERE p.organization_id = v_org_id
     AND p.status = 'approved'
     AND p.compliance_state = 'approved'
   LIMIT 1;

  IF v_profile.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'approved_participant_required'));
  END IF;

  SELECT *
    INTO v_req
    FROM public.marketplace_requests r
   WHERE r.id = p_request_id
   FOR UPDATE;

  IF v_req.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_not_found'));
  END IF;

  IF v_req.requester_organization_id = v_org_id THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'self_offer_not_allowed'));
  END IF;

  IF v_req.expires_at IS NOT NULL AND v_req.expires_at <= now() THEN
    UPDATE public.marketplace_requests
       SET status = 'expired',
           closed_at = COALESCE(closed_at, now()),
           updated_at = now()
     WHERE id = v_req.id
       AND status NOT IN ('completed', 'settled', 'cancelled', 'expired');

    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_expired'));
  END IF;

  IF v_req.release_state = 'private_pool'
     AND NOT public.marketplace_private_pool_contains_v1(v_req.private_pool, v_org_id) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_not_visible'));
  END IF;

  IF v_req.status NOT IN ('published', 'negotiation') THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_not_open'));
  END IF;

  IF public.marketplace_request_committed_v1(v_req.id) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_already_awarded'));
  END IF;

  IF NOT public.marketplace_price_valid_v1(p_pricing) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'amount_invalid'));
  END IF;

  SELECT *
    INTO v_kind
    FROM public.marketplace_request_kinds rk
   WHERE rk.kind_key = v_req.request_kind_key
   LIMIT 1;

  IF v_kind.participant_type_supply_key IS NOT NULL
     AND v_kind.participant_type_supply_key <> v_profile.participant_type_key THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'participant_type_not_eligible'));
  END IF;

  SELECT COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'capability_key', c.capability_key,
               'status', c.status
             )
             ORDER BY c.capability_key
           ),
           '[]'::jsonb
         )
    INTO v_caps
    FROM public.marketplace_participant_capabilities c
   WHERE c.participant_profile_id = v_profile.id
     AND c.status = 'active';

  INSERT INTO public.marketplace_offers (
    id,
    request_id,
    supplier_participant_profile_id,
    supplier_organization_id,
    status,
    message,
    terms,
    pricing,
    capabilities_snapshot,
    submitted_at,
    expires_at,
    metadata
  )
  VALUES (
    v_offer_id,
    v_req.id,
    v_profile.id,
    v_org_id,
    'submitted',
    NULLIF(btrim(COALESCE(p_message, '')), ''),
    COALESCE(p_terms, '{}'::jsonb),
    COALESCE(p_pricing, '{}'::jsonb),
    v_caps,
    now(),
    p_expires_at,
    COALESCE(p_metadata, '{}'::jsonb)
  )
  ON CONFLICT (request_id, supplier_participant_profile_id) DO UPDATE
  SET
    status = 'submitted',
    message = EXCLUDED.message,
    terms = EXCLUDED.terms,
    pricing = EXCLUDED.pricing,
    capabilities_snapshot = EXCLUDED.capabilities_snapshot,
    submitted_at = now(),
    responded_at = NULL,
    withdrawn_at = NULL,
    expires_at = EXCLUDED.expires_at,
    metadata = COALESCE(public.marketplace_offers.metadata, '{}'::jsonb)
      || EXCLUDED.metadata,
    updated_at = now()
  RETURNING id INTO v_offer_id;

  UPDATE public.marketplace_requests
     SET status = 'negotiation',
         updated_at = now()
   WHERE id = v_req.id
     AND status IN ('published', 'negotiation');

  PERFORM public.marketplace_append_event_v1(
    v_org_id,
    'marketplace_offer',
    v_offer_id,
    'offer.submitted',
    jsonb_build_object('request_id', v_req.id)
  );

  RETURN jsonb_build_object('ok', TRUE, 'id', v_offer_id, 'status', 'submitted');
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_offer_submit_v1(uuid, text, jsonb, jsonb, timestamp with time zone, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_offer_submit_v1(uuid, text, jsonb, jsonb, timestamp with time zone, jsonb) TO authenticated, service_role;

CREATE FUNCTION public.marketplace_award_respond_v1(p_award_id uuid, p_decision text, p_metadata jsonb, p_expected_version integer, p_expected_offer_updated_at timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_decision TEXT := lower(btrim(COALESCE(p_decision, '')));
  v_award public.marketplace_awards%ROWTYPE;
  v_req public.marketplace_requests%ROWTYPE;
  v_kind public.marketplace_request_kinds%ROWTYPE;
  v_offer public.marketplace_offers%ROWTYPE;
  v_contract public.marketplace_contracts%ROWTYPE;
  v_work_package_id UUID := NULL;
  v_materializer_config JSONB := '{}'::jsonb;
  v_auto_materialize BOOLEAN := FALSE;
  v_materialize_result JSONB := '{}'::jsonb;
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_participant_required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_awards.write', 'tenant', v_org_id);

  IF v_decision = 'approve' THEN
    v_decision := 'accepted';
  ELSIF v_decision = 'reject' THEN
    v_decision := 'rejected';
  END IF;

  IF v_decision NOT IN ('accepted', 'rejected') THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_decision'));
  END IF;

  -- The request first: every marketplace write takes its locks in this order.
  PERFORM 1
    FROM public.marketplace_requests r
   WHERE r.id = (
     SELECT a.request_id
       FROM public.marketplace_awards a
      WHERE a.id = p_award_id
        AND a.supplier_organization_id = v_org_id
   )
   FOR UPDATE;

  SELECT *
    INTO v_award
    FROM public.marketplace_awards a
   WHERE a.id = p_award_id
     AND a.supplier_organization_id = v_org_id
   FOR UPDATE;

  IF v_award.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'award_not_found'));
  END IF;

  SELECT * INTO v_req FROM public.marketplace_requests WHERE id = v_award.request_id FOR UPDATE;
  SELECT * INTO v_kind FROM public.marketplace_request_kinds WHERE kind_key = v_req.request_kind_key LIMIT 1;
  SELECT * INTO v_offer FROM public.marketplace_offers WHERE id = v_award.offer_id FOR UPDATE;
  SELECT * INTO v_contract FROM public.marketplace_contracts WHERE award_id = v_award.id FOR UPDATE;

  IF v_award.status <> 'pending_acceptance' THEN
    -- The same answer sent twice, such as after a lost connection, changes nothing.
    IF v_award.status = v_decision OR (v_decision = 'accepted' AND v_award.status = 'materialized') THEN
      RETURN jsonb_build_object(
        'ok', TRUE,
        'id', v_award.id,
        'status', v_award.status,
        'request_id', v_award.request_id,
        'contract_id', v_contract.id,
        'work_package_id', (SELECT wp.id FROM public.marketplace_work_packages wp WHERE wp.award_id = v_award.id),
        'already_processed', TRUE
      );
    END IF;
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'award_not_pending'));
  END IF;

  -- The award was taken back and made again, or the offer changed, after this screen was read.
  IF (p_expected_version IS NULL AND v_award.award_version > 1)
     OR (p_expected_version IS NOT NULL
         AND (p_expected_version <> v_award.award_version
              OR p_expected_offer_updated_at IS DISTINCT FROM v_offer.updated_at)) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'award_changed'));
  END IF;

  IF v_decision = 'rejected' THEN
    UPDATE public.marketplace_awards
       SET status = 'rejected',
           rejected_at = now(),
           metadata = COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
           updated_at = now()
     WHERE id = v_award.id;

    UPDATE public.marketplace_contracts
       SET status = 'rejected',
           cancelled_at = now(),
           metadata = COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
           updated_at = now()
     WHERE award_id = v_award.id
     RETURNING * INTO v_contract;

    UPDATE public.marketplace_requests
       SET status = CASE
             WHEN EXISTS (
               SELECT 1
                 FROM public.marketplace_offers o
                WHERE o.request_id = v_award.request_id
                  AND o.id <> v_offer.id
                  AND o.status IN ('submitted', 'countered')
             ) THEN 'negotiation'
             ELSE 'published'
           END,
           awarded_offer_id = NULL,
           updated_at = now()
     WHERE id = v_award.request_id;

    UPDATE public.marketplace_offers
       SET status = 'rejected',
           responded_at = now(),
           metadata = COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
           updated_at = now()
     WHERE id = v_award.offer_id;

    PERFORM public.marketplace_append_reputation_event_v1(
      v_award.supplier_participant_profile_id,
      'award_rejected',
      'cancellation_rate',
      -1,
      1,
      'marketplace_award',
      v_award.id,
      jsonb_build_object('status', 'rejected')
    );

    PERFORM public.marketplace_append_event_v1(
      v_org_id,
      'marketplace_award',
      v_award.id,
      'award.rejected',
      jsonb_build_object('request_id', v_award.request_id)
    );

    RETURN jsonb_build_object(
      'ok', TRUE,
      'id', v_award.id,
      'status', 'rejected',
      'contract_id', v_contract.id
    );
  END IF;

  UPDATE public.marketplace_awards
     SET status = 'accepted',
         accepted_at = now(),
         metadata = COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
         updated_at = now()
   WHERE id = v_award.id;

  UPDATE public.marketplace_contracts
     SET status = 'active',
         activated_at = now(),
         metadata = COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
         updated_at = now()
   WHERE award_id = v_award.id
   RETURNING * INTO v_contract;

  UPDATE public.marketplace_requests
     SET status = 'provider_accepted',
         updated_at = now()
   WHERE id = v_award.request_id;

  UPDATE public.marketplace_offers
     SET status = 'accepted',
         responded_at = now(),
         metadata = COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
         updated_at = now()
   WHERE id = v_award.offer_id;

  INSERT INTO public.marketplace_work_packages (
    contract_id,
    award_id,
    request_id,
    requester_organization_id,
    supplier_organization_id,
    supplier_participant_profile_id,
    materializer_key,
    status,
    materialization_state,
    summary,
    execution_ref,
    metadata
  )
  VALUES (
    v_contract.id,
    v_award.id,
    v_award.request_id,
    v_award.requester_organization_id,
    v_award.supplier_organization_id,
    v_award.supplier_participant_profile_id,
    COALESCE(v_req.materializer_key, v_req.request_kind_key, 'manual_bridge'),
    'ready',
    'pending',
    jsonb_build_object(
      'title', v_req.title,
      'summary', v_req.summary,
      'request_kind_key', v_req.request_kind_key
    ),
    '{}'::jsonb,
    COALESCE(p_metadata, '{}'::jsonb)
  )
  ON CONFLICT (award_id) DO UPDATE
  SET
    status = 'ready',
    materialization_state = 'pending',
    summary = EXCLUDED.summary,
    metadata = COALESCE(public.marketplace_work_packages.metadata, '{}'::jsonb)
      || EXCLUDED.metadata,
    cancelled_at = NULL,
    updated_at = now()
  RETURNING id INTO v_work_package_id;

  v_materializer_config := public.marketplace_materializer_config_v1(COALESCE(v_req.materializer_key, 'manual_bridge'));
  v_auto_materialize := COALESCE((v_kind.lifecycle_config->>'auto_materialize_on_provider_accept')::boolean, FALSE)
    OR COALESCE((v_materializer_config->>'auto_materialize_on_provider_accept')::boolean, FALSE)
    OR COALESCE(((SELECT value FROM public.marketplace_policy_lookup_bound_v1(
         'marketplace_execution_policy',
         jsonb_build_object('organization_id', v_req.requester_organization_id, 'request_kind_key', v_req.request_kind_key)
       ))->'work_package'->>'auto_materialize_on_provider_accept')::boolean, FALSE);

  PERFORM public.marketplace_append_reputation_event_v1(
    v_award.supplier_participant_profile_id,
    'award_accepted',
    'completion_rate',
    1,
    1,
    'marketplace_award',
    v_award.id,
    jsonb_build_object('status', 'accepted')
  );

  PERFORM public.marketplace_append_event_v1(
    v_org_id,
    'marketplace_award',
    v_award.id,
    'award.accepted',
    jsonb_build_object('work_package_id', v_work_package_id)
  );

  IF v_auto_materialize THEN
    v_materialize_result := public.marketplace_work_package_materialize_v1(
      p_work_package_id := v_work_package_id,
      p_award_id := NULL,
      p_execution_ref := jsonb_build_object('auto_materialized', TRUE),
      p_summary := jsonb_build_object('auto_materialized', TRUE),
      p_metadata := jsonb_build_object('source', 'award_respond.auto_materialize') || COALESCE(p_metadata, '{}'::jsonb)
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'id', v_award.id,
    'status', 'accepted',
    'request_id', v_award.request_id,
    'contract_id', v_contract.id,
    'work_package_id', v_work_package_id,
    'materialize', COALESCE(v_materialize_result, '{}'::jsonb)
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_award_respond_v1(uuid, text, jsonb, integer, timestamp with time zone) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_award_respond_v1(uuid, text, jsonb, integer, timestamp with time zone) TO authenticated, service_role;

CREATE FUNCTION api.marketplace_award_respond_v1(p_award_id uuid, p_decision text, p_metadata jsonb, p_expected_version integer, p_expected_offer_updated_at timestamp with time zone)
RETURNS jsonb
LANGUAGE sql
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.marketplace_award_respond_v1($1, $2, $3, $4, $5); $function$;
REVOKE ALL ON FUNCTION api.marketplace_award_respond_v1(uuid, text, jsonb, integer, timestamp with time zone) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.marketplace_award_respond_v1(uuid, text, jsonb, integer, timestamp with time zone) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_award_respond_v1(p_award_id uuid, p_decision text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_participant_required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_awards.write', 'tenant', v_org_id);

  RETURN public.marketplace_award_respond_v1(p_award_id, p_decision, p_metadata, NULL::integer, NULL::timestamp with time zone);
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_award_respond_v1(uuid, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_award_respond_v1(uuid, text, jsonb) TO authenticated, service_role;

CREATE OR REPLACE VIEW api.marketplace_awards WITH (security_invoker = true) AS
SELECT
  id,
  created_at,
  updated_at,
  request_id,
  offer_id,
  requester_organization_id,
  supplier_organization_id,
  supplier_participant_profile_id,
  status,
  awarded_by_user_id,
  award_reason,
  award_terms,
  accepted_at,
  rejected_at,
  expires_at,
  metadata,
  award_version
FROM public.marketplace_awards;

CREATE OR REPLACE VIEW api.marketplace_requests WITH (security_invoker = true) AS
SELECT
  id,
  created_at,
  updated_at,
  requester_organization_id,
  request_kind_key,
  status,
  release_state,
  title,
  summary,
  request_details,
  public.marketplace_visible_private_pool_v1(requester_organization_id, private_pool) AS private_pool,
  visibility_mode_key,
  pricing_mode_key,
  negotiation_mode_key,
  ownership_mode_key,
  settlement_mode_key,
  tracking_display_mode_key,
  materializer_key,
  published_at,
  expires_at,
  closed_at,
  CASE WHEN readable.own THEN awarded_offer_id END AS awarded_offer_id,
  CASE WHEN readable.own THEN metadata ELSE '{}'::jsonb END AS metadata,
  CASE WHEN readable.own THEN decision_metadata ELSE '{}'::jsonb END AS decision_metadata
FROM public.marketplace_requests
CROSS JOIN LATERAL (
  SELECT public.marketplace_org_match_v1(requester_organization_id) OR public.request_role_is_service_v1() AS own
) AS readable;

DO $registry$
DECLARE
  v_setting record;
  v_resources jsonb;
BEGIN
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
      AND sv.category = s.category AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'ui_read_registry'
      AND ((s.scope_type = public.get_root_scope_type_key_v1() AND s.scope_id IS NULL) OR s.scope_type = 'tenant')
    ORDER BY s.scope_id NULLS FIRST
    FOR UPDATE OF s, sv
  LOOP
    SELECT jsonb_agg(CASE
             WHEN r.value->>'key' = 'marketplace_awards' AND NOT r.value->'select' ? 'award_version'
               THEN jsonb_set(r.value, '{select}', (r.value->'select') || '["award_version"]'::jsonb)
             WHEN r.value->>'key' = 'marketplace_requests' AND r.value->'select' ? 'awarded_offer_id'
               THEN jsonb_set(r.value, '{select}', (r.value->'select') - 'awarded_offer_id')
             ELSE r.value
           END ORDER BY r.ordinality)
      INTO v_resources
      FROM jsonb_array_elements(v_setting.value->'resources') WITH ORDINALITY r;

    IF v_resources IS DISTINCT FROM v_setting.value->'resources' THEN
      PERFORM public.upsert_settings_value_v1('ui_read_registry', v_setting.scope_type, v_setting.scope_id,
        jsonb_set(v_setting.value, '{resources}', v_resources),
        'migration:20261226190530_marketplace_agreed_price_v1.sql', v_setting.schema_version,
        'Show the award version, keep the winning offer to the requester');
    END IF;
  END LOOP;
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
END;
$registry$;

COMMIT;
