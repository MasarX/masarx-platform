-- An award is answered once, a request is cancelled only while it still collects offers,
-- a private pool save can require the version it was read at, and a dispute can carry an
-- idempotency key. The two new inputs are overloads, so existing calls keep working.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.marketplace_award_respond_v1(p_award_id uuid, p_decision text, p_metadata jsonb DEFAULT '{}'::jsonb)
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

CREATE OR REPLACE FUNCTION public.marketplace_request_cancel_v1(p_request_id uuid, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_req public.marketplace_requests%ROWTYPE;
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

  IF v_req.status = 'cancelled' THEN
    RETURN jsonb_build_object('ok', TRUE, 'id', v_req.id, 'status', 'cancelled', 'already_processed', TRUE);
  END IF;

  IF v_req.status NOT IN ('draft', 'published', 'negotiation') THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_not_cancellable'));
  END IF;

  UPDATE public.marketplace_requests
     SET status = 'cancelled',
         closed_at = now(),
         updated_at = now(),
         decision_metadata = COALESCE(decision_metadata, '{}'::jsonb)
           || jsonb_build_object('cancel_reason', NULLIF(btrim(COALESCE(p_reason, '')), ''))
   WHERE id = v_req.id;

  UPDATE public.marketplace_request_items
     SET status = 'cancelled',
         updated_at = now()
   WHERE request_id = v_req.id
     AND status <> 'cancelled';

  PERFORM public.marketplace_append_event_v1(
    v_org_id,
    'marketplace_request',
    v_req.id,
    'request.cancelled',
    jsonb_build_object('reason', NULLIF(btrim(COALESCE(p_reason, '')), ''))
  );

  RETURN jsonb_build_object('ok', TRUE, 'id', v_req.id, 'status', 'cancelled');
END;
$function$;

CREATE FUNCTION public.marketplace_private_pool_upsert_v1(
  p_request_id uuid,
  p_private_pool jsonb,
  p_metadata jsonb,
  p_expected_updated_at timestamp with time zone
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_updated_at TIMESTAMPTZ;
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_tenant_user_required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_requests.write', 'tenant', v_org_id);

  -- The row stays locked until the save below commits.
  SELECT r.updated_at
    INTO v_updated_at
    FROM public.marketplace_requests r
   WHERE r.id = p_request_id
     AND r.requester_organization_id = v_org_id
   FOR UPDATE;

  IF FOUND AND p_expected_updated_at IS NOT NULL AND v_updated_at <> p_expected_updated_at THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_changed'));
  END IF;

  RETURN public.marketplace_private_pool_upsert_v1(p_request_id, p_private_pool, p_metadata);
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_private_pool_upsert_v1(uuid, jsonb, jsonb, timestamp with time zone) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_private_pool_upsert_v1(uuid, jsonb, jsonb, timestamp with time zone) TO authenticated, service_role;

CREATE FUNCTION api.marketplace_private_pool_upsert_v1(
  p_request_id uuid,
  p_private_pool jsonb,
  p_metadata jsonb,
  p_expected_updated_at timestamp with time zone
)
RETURNS jsonb
LANGUAGE sql
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.marketplace_private_pool_upsert_v1($1, $2, $3, $4); $function$;
REVOKE ALL ON FUNCTION api.marketplace_private_pool_upsert_v1(uuid, jsonb, jsonb, timestamp with time zone) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.marketplace_private_pool_upsert_v1(uuid, jsonb, jsonb, timestamp with time zone) TO authenticated, service_role;

CREATE FUNCTION public.marketplace_dispute_open_v1(
  p_contract_id uuid,
  p_work_package_id uuid,
  p_title text,
  p_description text,
  p_category text,
  p_metadata jsonb,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_key TEXT := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
  v_dispute public.marketplace_disputes%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_user_required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_disputes.write', 'tenant', v_org_id);

  IF v_key IS NOT NULL THEN
    -- Two tries at the same moment wait for each other, so the second one finds the first.
    PERFORM pg_advisory_xact_lock(hashtextextended('marketplace_dispute_open_v1:' || v_org_id || ':' || v_key, 0));

    SELECT *
      INTO v_dispute
      FROM public.marketplace_disputes d
     WHERE d.opened_by_organization_id = v_org_id
       AND d.metadata->>'idempotency_key' = v_key
     LIMIT 1;

    IF v_dispute.id IS NOT NULL THEN
      IF (p_contract_id IS NOT NULL AND v_dispute.contract_id IS DISTINCT FROM p_contract_id)
         OR v_dispute.work_package_id IS DISTINCT FROM p_work_package_id THEN
        RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'idempotency_key_reused'));
      END IF;
      RETURN jsonb_build_object('ok', TRUE, 'id', v_dispute.id, 'status', v_dispute.status, 'already_processed', TRUE);
    END IF;
  END IF;

  RETURN public.marketplace_dispute_open_v1(
    p_contract_id,
    p_work_package_id,
    p_title,
    p_description,
    p_category,
    COALESCE(p_metadata, '{}'::jsonb)
      || CASE WHEN v_key IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('idempotency_key', v_key) END
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_dispute_open_v1(uuid, uuid, text, text, text, jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_dispute_open_v1(uuid, uuid, text, text, text, jsonb, text) TO authenticated, service_role;

CREATE FUNCTION api.marketplace_dispute_open_v1(
  p_contract_id uuid,
  p_work_package_id uuid,
  p_title text,
  p_description text,
  p_category text,
  p_metadata jsonb,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE sql
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.marketplace_dispute_open_v1($1, $2, $3, $4, $5, $6, $7); $function$;
REVOKE ALL ON FUNCTION api.marketplace_dispute_open_v1(uuid, uuid, text, text, text, jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.marketplace_dispute_open_v1(uuid, uuid, text, text, text, jsonb, text) TO authenticated, service_role;

COMMIT;
