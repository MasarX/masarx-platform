-- Joining the marketplace never changes a decision, a waiting request survives a reload, and the
-- price hint reads the prices screens write.
--
-- marketplace_provider_opt_in_v1     creates a profile only when the organization has none. A suspended,
--                                    rejected or undecided profile is refused; an approved one is left alone.
--                                    A request that still waits is returned instead of asked again.
-- marketplace_provider_workboard_v1  adds join_request: the caller's own latest request (id, status, dates).
-- marketplace_request_for_reader_v1  a request as one reader may see it. Only the requester and platform staff
--                                    get its notes, its decision notes and the winning offer: those carry the
--                                    price another partner was paid.
-- marketplace_pricing_suggestion_v1  reads pricing.amount, then the older pricing.total_amount, and averages
--                                    one currency and one unit only. Prices the caller does not know yet count
--                                    only when they come from at least three suppliers and five offers by
--                                    themselves: the prices it knows could be taken out of the average again.
--
-- Grants: unchanged for the three rewritten ones (anon, authenticated, service_role). The new
-- marketplace_request_for_reader_v1 is for service_role; the reads above call it as their owner.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.marketplace_provider_opt_in_v1(p_display_name text DEFAULT NULL::text, p_profile jsonb DEFAULT '{}'::jsonb, p_capabilities jsonb DEFAULT '[]'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_user_id UUID := auth.uid();
  v_policy JSONB;
  v_review_required BOOLEAN := FALSE;
  v_profile_id UUID := NULL;
  v_profile public.marketplace_participant_profiles%ROWTYPE;
  v_display_name TEXT;
  v_request_id UUID := NULL;
  v_user RECORD;
  v_org RECORD;
  v_capability TEXT;
BEGIN
  IF v_org_id IS NULL OR v_user_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_tenant_user_required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_participants.write', 'tenant', v_org_id);

  -- Two tries at the same moment wait for each other, so the second one finds the first.
  PERFORM pg_advisory_xact_lock(hashtextextended('marketplace_provider_opt_in_v1:' || v_org_id, 0));

  -- Joining only ever creates a profile. One that exists was decided on, and stays as it was decided.
  SELECT *
    INTO v_profile
    FROM public.marketplace_participant_profiles p
   WHERE p.organization_id = v_org_id
   FOR UPDATE;

  IF v_profile.id IS NOT NULL THEN
    IF v_profile.status = 'suspended' OR v_profile.suspended_at IS NOT NULL OR v_profile.compliance_state = 'suspended' THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'participant_suspended'));
    ELSIF v_profile.status = 'rejected' OR v_profile.compliance_state = 'rejected' THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'participant_rejected'));
    ELSIF v_profile.status IS DISTINCT FROM 'approved' OR v_profile.compliance_state IS DISTINCT FROM 'approved' THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'participant_not_approved'));
    END IF;
    RETURN jsonb_build_object(
      'ok', TRUE,
      'status', 'approved',
      'participant_profile_id', v_profile.id,
      'already_processed', TRUE
    );
  END IF;

  SELECT *
    INTO v_user
    FROM public.users u
   WHERE u.id = v_user_id
   LIMIT 1;

  SELECT *
    INTO v_org
    FROM public.organizations o
   WHERE o.id = v_org_id
   LIMIT 1;

  v_policy := public.marketplace_policy_v1(jsonb_build_object('organization_id', v_org_id));
  v_review_required := public.tenant_signup_policy_bool_v1(v_policy, ARRAY['provider_tenant_opt_in_requires_review'], FALSE);
  v_display_name := COALESCE(NULLIF(btrim(COALESCE(p_display_name, '')), ''), NULLIF(btrim(COALESCE(v_org.name, '')), ''), 'Provider tenant');

  IF v_review_required THEN
    SELECT r.id
      INTO v_request_id
      FROM public.marketplace_participant_requests r
     WHERE r.requested_organization_id = v_org_id
       AND r.requested_participant_type_key = 'provider_tenant'
       AND r.status = 'pending'
     ORDER BY r.created_at DESC
     LIMIT 1;

    IF v_request_id IS NOT NULL THEN
      RETURN jsonb_build_object('ok', TRUE, 'status', 'pending', 'request_id', v_request_id, 'already_processed', TRUE);
    END IF;

    SELECT (public.marketplace_participant_request_create_v1(
      p_requested_participant_type_key := 'provider_tenant',
      p_email := COALESCE(v_user.email, ''),
      p_full_name := COALESCE(v_user.full_name, v_display_name),
      p_organization_name := COALESCE(v_org.name, v_display_name),
      p_organization_slug := v_org.slug,
      p_phone := NULL,
      p_website_url := NULL,
      p_locale := NULL,
      p_page_url := NULL,
      p_referrer := NULL,
      p_origin := NULL,
      p_experience_summary := NULL,
      p_capabilities_requested := COALESCE(p_capabilities, '[]'::jsonb),
      p_verification_documents := '[]'::jsonb,
      p_marketing := '{}'::jsonb,
      p_metadata := jsonb_build_object('source', 'marketplace_provider_opt_in_v1'),
      p_requested_organization_id := v_org_id,
      p_requested_by_user_id := v_user_id,
      p_ip_hash := NULL,
      p_turnstile_verified := TRUE
    )->>'id')::uuid INTO v_request_id;

    RETURN jsonb_build_object(
      'ok', TRUE,
      'status', 'pending',
      'request_id', v_request_id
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
    network_metadata,
    profile,
    last_verified_at
  )
  VALUES (
    v_org_id,
    'provider_tenant',
    'approved',
    'private',
    'approved',
    v_display_name,
    COALESCE(v_org.name, v_display_name),
    COALESCE(v_user.email, NULL),
    jsonb_build_object('source', 'marketplace_provider_opt_in_v1'),
    COALESCE(p_profile, '{}'::jsonb),
    now()
  )
  RETURNING id INTO v_profile_id;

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
    jsonb_build_object('source', 'marketplace_provider_opt_in_v1')
  )
  ON CONFLICT (participant_profile_id, user_id) DO UPDATE
  SET
    membership_role = 'owner',
    status = 'active',
    is_primary = TRUE,
    metadata = COALESCE(public.marketplace_participant_memberships.metadata, '{}'::jsonb)
      || EXCLUDED.metadata,
    updated_at = now();

  FOR v_capability IN
    SELECT value
      FROM jsonb_array_elements_text(
        CASE
          WHEN jsonb_typeof(p_capabilities) = 'array' THEN p_capabilities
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
      evidence,
      metadata
    )
    VALUES (
      v_profile_id,
      lower(btrim(v_capability)),
      'active',
      '{}'::jsonb,
      jsonb_build_object('source', 'marketplace_provider_opt_in_v1')
    )
    ON CONFLICT (participant_profile_id, capability_key) DO UPDATE
    SET
      status = 'active',
      metadata = COALESCE(public.marketplace_participant_capabilities.metadata, '{}'::jsonb)
        || EXCLUDED.metadata,
      updated_at = now();
  END LOOP;

  PERFORM public.marketplace_append_event_v1(
    v_org_id,
    'marketplace_participant_profile',
    v_profile_id,
    'participant_profile.approved',
    jsonb_build_object('participant_type_key', 'provider_tenant')
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'status', 'approved',
    'participant_profile_id', v_profile_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_provider_opt_in_v1(text, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketplace_provider_opt_in_v1(text, jsonb, jsonb) TO anon, authenticated, service_role;

CREATE FUNCTION public.marketplace_request_for_reader_v1(p_request public.marketplace_requests)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT (to_jsonb(p_request) || jsonb_build_object(
           'private_pool', public.marketplace_visible_private_pool_v1(p_request.requester_organization_id, p_request.private_pool)
         )) - CASE
           WHEN public.marketplace_org_match_v1(p_request.requester_organization_id) THEN '{}'::text[]
           ELSE ARRAY['metadata', 'decision_metadata', 'awarded_offer_id']
         END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_request_for_reader_v1(public.marketplace_requests) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marketplace_request_for_reader_v1(public.marketplace_requests) TO service_role;

CREATE OR REPLACE FUNCTION public.marketplace_provider_workboard_v1(p_include_closed boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_profile public.marketplace_participant_profiles%ROWTYPE;
  v_join_request JSONB;
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_participant_required' USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_resource_capability_v1('marketplace_offers', 'read') THEN
    RAISE EXCEPTION 'marketplace_offers.read capability required' USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO v_profile
    FROM public.marketplace_participant_profiles p
   WHERE p.organization_id = v_org_id
   ORDER BY p.created_at ASC
   LIMIT 1;

  -- The caller's own latest request to join, so a waiting one is still known after a reload.
  SELECT jsonb_build_object(
           'id', r.id,
           'status', r.status,
           'created_at', r.created_at,
           'reviewed_at', r.reviewed_at
         )
    INTO v_join_request
    FROM public.marketplace_participant_requests r
   WHERE r.requested_organization_id = v_org_id
     AND r.requested_participant_type_key = 'provider_tenant'
   ORDER BY r.created_at DESC
   LIMIT 1;

  IF v_profile.id IS NULL THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'participant_profile', NULL,
      'join_request', v_join_request,
      'visible_requests', '[]'::jsonb,
      'offers', '[]'::jsonb,
      'awards', '[]'::jsonb,
      'contracts', '[]'::jsonb,
      'work_packages', '[]'::jsonb,
      'availability_windows', '[]'::jsonb
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'participant_profile', to_jsonb(v_profile),
    'join_request', v_join_request,
    'visible_requests', COALESCE((
      SELECT jsonb_agg(public.marketplace_request_for_reader_v1(r) ORDER BY r.published_at DESC NULLS LAST, r.created_at DESC)
        FROM public.marketplace_requests r
       WHERE public.marketplace_can_read_request_v1(r.id)
         AND (
           p_include_closed
           OR r.status NOT IN ('cancelled', 'expired', 'completed', 'settled')
         )
    ), '[]'::jsonb),
    'offers', COALESCE((
      SELECT jsonb_agg(to_jsonb(o) ORDER BY o.submitted_at DESC, o.created_at DESC)
        FROM public.marketplace_offers o
       WHERE o.supplier_organization_id = v_org_id
    ), '[]'::jsonb),
    'awards', COALESCE((
      SELECT jsonb_agg(to_jsonb(a) ORDER BY a.created_at DESC)
        FROM public.marketplace_awards a
       WHERE a.supplier_organization_id = v_org_id
    ), '[]'::jsonb),
    'contracts', COALESCE((
      SELECT jsonb_agg(to_jsonb(c) ORDER BY c.created_at DESC)
        FROM public.marketplace_contracts c
       WHERE c.supplier_organization_id = v_org_id
    ), '[]'::jsonb),
    'work_packages', COALESCE((
      SELECT jsonb_agg(to_jsonb(wp) ORDER BY wp.created_at DESC)
        FROM public.marketplace_work_packages wp
       WHERE wp.supplier_organization_id = v_org_id
    ), '[]'::jsonb),
    'availability_windows', COALESCE((
      SELECT jsonb_agg(to_jsonb(aw) ORDER BY aw.starts_at DESC)
        FROM public.marketplace_availability_windows aw
       WHERE aw.participant_profile_id = v_profile.id
    ), '[]'::jsonb)
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_provider_workboard_v1(boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketplace_provider_workboard_v1(boolean) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_pricing_suggestion_v1(p_request_kind_key text, p_request_details jsonb DEFAULT '{}'::jsonb, p_terms jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_kind_key TEXT := lower(btrim(COALESCE(p_request_kind_key, '')));
  v_org_id UUID := public.current_user_org_id();
  v_is_platform BOOLEAN := public.is_platform_user();
  -- The currency asked for; without one, the currency and unit most offers use.
  v_currency TEXT := upper(NULLIF(btrim(COALESCE(p_terms->>'currency', p_request_details->>'currency', '')), ''));
  v_rate_basis TEXT := NULL;
  v_avg_total NUMERIC(18,2) := NULL;
  v_offer_count INTEGER := 0;
BEGIN
  IF NOT public.request_role_is_service_v1()
     AND NOT public.user_has_resource_capability_v1('marketplace_offers', 'read') THEN
    RAISE EXCEPTION 'marketplace_pricing_suggestion_v1 requires marketplace_offers.read'
      USING ERRCODE = '42501';
  END IF;

  WITH priced AS (
    SELECT
      o.supplier_organization_id,
      v_is_platform OR o.supplier_organization_id = v_org_id OR r.requester_organization_id = v_org_id AS own,
      COALESCE(NULLIF(btrim(o.pricing->>'amount'), ''), NULLIF(btrim(o.pricing->>'total_amount'), '')) AS amount,
      -- The currency settlement would use for this offer.
      upper(btrim(COALESCE(
        NULLIF(o.pricing->>'currency', ''),
        NULLIF(a.award_terms->>'currency', ''),
        NULLIF(c.terms->>'currency', ''),
        NULLIF(r.request_details->>'currency', ''),
        public.organization_currency_v1(r.requester_organization_id)
      ))) AS currency,
      NULLIF(btrim(o.pricing->>'rate_basis'), '') AS rate_basis
      FROM public.marketplace_offers o
      JOIN public.marketplace_requests r
        ON r.id = o.request_id
      LEFT JOIN public.marketplace_awards a
        ON a.offer_id = o.id
      LEFT JOIN public.marketplace_contracts c
        ON c.award_id = a.id
     WHERE r.request_kind_key = v_kind_key
       AND o.status IN ('accepted', 'submitted', 'countered')
       AND o.created_at >= (now() - interval '90 days')
  ), comparable AS (
    SELECT
      p.*,
      (SELECT count(DISTINCT q.supplier_organization_id) >= 3 AND count(*) >= 5
         FROM priced q
        WHERE NOT q.own
          AND q.currency = p.currency
          AND q.rate_basis IS NOT DISTINCT FROM p.rate_basis
          AND q.amount ~ '^[0-9]{1,12}([.][0-9]+)?$') AS enough
      FROM priced p
     WHERE p.amount ~ '^[0-9]{1,12}([.][0-9]+)?$'
       AND (v_currency IS NULL OR p.currency = v_currency)
  )
  SELECT c.currency, c.rate_basis, avg(c.amount::numeric), count(*)
    INTO v_currency, v_rate_basis, v_avg_total, v_offer_count
    FROM comparable c
   -- Fewer than five unknown offers or three unknown suppliers would tell one company another one's price.
   WHERE c.own OR c.enough
   GROUP BY c.currency, c.rate_basis
   ORDER BY count(*) DESC, c.currency, c.rate_basis NULLS LAST
   LIMIT 1;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'advisory_only', TRUE,
    'request_kind_key', v_kind_key,
    'observations', jsonb_build_object(
      'offer_count', COALESCE(v_offer_count, 0),
      'average_total_amount', v_avg_total,
      'currency', v_currency,
      'rate_basis', v_rate_basis
    ),
    'request_details', COALESCE(p_request_details, '{}'::jsonb),
    'terms', COALESCE(p_terms, '{}'::jsonb)
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_pricing_suggestion_v1(text, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketplace_pricing_suggestion_v1(text, jsonb, jsonb) TO anon, authenticated, service_role;

COMMIT;
