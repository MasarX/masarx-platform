-- Finishing, settling and disputing marketplace work, and what the other company reads.
--
-- marketplace_work_package_complete_v1      closes a contract change nobody answered and tells both companies.
-- marketplace_post_completed_settlement_v1  refuses NaN, Infinity and a trillion or more. (called by the two others)
-- marketplace_settlement_finalize_v1, marketplace_dispute_open_v1
--                                           lock the request first, like every other marketplace write.
-- marketplace_request_workspace_v1, marketplace_contract_room_v1, marketplace_dispute_workspace_v1
--                                           a partner no longer reads the request's notes, decision notes and
--                                           winning offer: after its contract ended they told it what the next
--                                           partner was paid.
--
-- Grants: unchanged.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.marketplace_work_package_complete_v1(p_work_package_id uuid, p_proof jsonb DEFAULT '{}'::jsonb, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_is_platform BOOLEAN := public.is_platform_user();
  v_wp public.marketplace_work_packages%ROWTYPE;
  v_contract public.marketplace_contracts%ROWTYPE;
  v_request public.marketplace_requests%ROWTYPE;
  v_status TEXT := 'completed';
  v_settlement_result JSONB := '{}'::jsonb;
  v_proof_quality NUMERIC := NULL;
  v_feedback_score NUMERIC := NULL;
  v_party UUID;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'authenticated_user_required' USING ERRCODE = '42501';
  END IF;

  IF v_org_id IS NULL AND NOT v_is_platform THEN
    RAISE EXCEPTION 'authenticated_participant_required' USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_resource_capability_v1('marketplace_work_packages', 'write')
     AND NOT public.user_has_resource_capability_v1('marketplace_contracts', 'write') THEN
    RAISE EXCEPTION 'marketplace_work_packages.write capability required' USING ERRCODE = '42501';
  END IF;

  -- The request first: every marketplace write takes its locks in this order.
  PERFORM 1
    FROM public.marketplace_requests r
   WHERE r.id = (
     SELECT wp.request_id
       FROM public.marketplace_work_packages wp
      WHERE wp.id = p_work_package_id
        AND (v_is_platform OR wp.requester_organization_id = v_org_id OR wp.supplier_organization_id = v_org_id)
   )
   FOR UPDATE;

  SELECT *
    INTO v_wp
    FROM public.marketplace_work_packages wp
   WHERE wp.id = p_work_package_id
     AND (
       v_is_platform
       OR wp.requester_organization_id = v_org_id
       OR wp.supplier_organization_id = v_org_id
     )
   FOR UPDATE;

  IF v_wp.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'work_package_not_found'));
  END IF;

  IF v_wp.status IN ('completed', 'settled') THEN
    RETURN jsonb_build_object('ok', TRUE, 'id', v_wp.id, 'status', v_wp.status, 'already_processed', TRUE);
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.marketplace_disputes d
     WHERE d.work_package_id = v_wp.id
       AND d.status IN ('open', 'under_review')
  ) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'open_dispute_exists'));
  END IF;

  IF v_wp.status NOT IN ('ready', 'materialized', 'executing', 'in_execution') THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'work_package_not_completable'));
  END IF;

  SELECT * INTO v_contract FROM public.marketplace_contracts WHERE id = v_wp.contract_id FOR UPDATE;
  SELECT * INTO v_request FROM public.marketplace_requests WHERE id = v_wp.request_id FOR UPDATE;

  UPDATE public.marketplace_work_packages
     SET status = 'completed',
         completed_at = now(),
         metadata = jsonb_set(
           COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
           '{proof}',
           COALESCE(metadata->'proof', '{}'::jsonb) || COALESCE(p_proof, '{}'::jsonb),
           TRUE
         ),
         updated_at = now()
   WHERE id = v_wp.id;

  UPDATE public.marketplace_contracts
     SET status = 'completed',
         completed_at = now(),
         pending_change = NULL,
         metadata = COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
         updated_at = now()
   WHERE id = v_contract.id;

  -- A change nobody answered ends with the work: the price stays as agreed. Each company reads only its own
  -- events, so both get one.
  IF v_contract.pending_change IS NOT NULL THEN
    FOREACH v_party IN ARRAY ARRAY[v_contract.requester_organization_id, v_contract.supplier_organization_id] LOOP
      PERFORM public.marketplace_append_event_v1(
        v_party,
        'marketplace_contract',
        v_contract.id,
        'contract.change_lapsed',
        jsonb_build_object('change', v_contract.pending_change - 'proposed_by_user_id')
      );
    END LOOP;
  END IF;

  UPDATE public.marketplace_requests
     SET status = 'completed',
         closed_at = now(),
         metadata = COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
         updated_at = now()
   WHERE id = v_request.id;

  BEGIN
    v_proof_quality := NULLIF(COALESCE(p_proof->>'proof_quality', ''), '')::numeric;
  EXCEPTION
    WHEN others THEN
      v_proof_quality := NULL;
  END;

  BEGIN
    v_feedback_score := NULLIF(COALESCE(p_proof->>'feedback_score', ''), '')::numeric;
  EXCEPTION
    WHEN others THEN
      v_feedback_score := NULL;
  END;

  PERFORM public.marketplace_append_reputation_event_v1(
    v_wp.supplier_participant_profile_id,
    'delivery_completed',
    'completion_rate',
    1,
    1,
    'marketplace_work_package',
    v_wp.id,
    jsonb_build_object('contract_id', v_contract.id)
  );

  IF v_proof_quality IS NOT NULL THEN
    PERFORM public.marketplace_append_reputation_event_v1(
      v_wp.supplier_participant_profile_id,
      'proof_submitted',
      'proof_quality',
      v_proof_quality,
      1,
      'marketplace_work_package',
      v_wp.id,
      jsonb_build_object('proof_quality', v_proof_quality)
    );
  END IF;

  IF v_feedback_score IS NOT NULL THEN
    PERFORM public.marketplace_append_reputation_event_v1(
      v_wp.supplier_participant_profile_id,
      'feedback_recorded',
      'feedback_score',
      v_feedback_score,
      1,
      'marketplace_work_package',
      v_wp.id,
      jsonb_build_object('feedback_score', v_feedback_score)
    );
  END IF;

  PERFORM public.marketplace_append_event_v1(
    COALESCE(v_org_id, v_wp.requester_organization_id),
    'marketplace_work_package',
    v_wp.id,
    'work_package.completed',
    jsonb_build_object('contract_id', v_contract.id)
  );

  IF v_contract.settlement_mode_key = 'auto_recorded_internal' THEN
    IF v_is_platform IS TRUE
       AND v_org_id IS DISTINCT FROM v_contract.requester_organization_id
       AND v_org_id IS DISTINCT FROM v_contract.supplier_organization_id THEN
      PERFORM public.assert_capability_v1('marketplace_work_packages.write', 'platform');
      PERFORM public.assert_capability_v1('marketplace_contracts.write', 'platform');
      v_settlement_result := public.marketplace_post_completed_settlement_v1(
        v_wp.id,
        jsonb_build_object('source', 'work_package_complete') || COALESCE(p_metadata, '{}'::jsonb)
      );
    ELSE
      v_settlement_result := public.marketplace_settlement_finalize_v1(
        p_work_package_id := v_wp.id,
        p_contract_id := v_contract.id,
        p_metadata := jsonb_build_object('source', 'work_package_complete') || COALESCE(p_metadata, '{}'::jsonb)
      );
    END IF;

    IF COALESCE(v_settlement_result->>'status', '') = 'settled' THEN
      v_status := 'settled';
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'id', v_wp.id,
    'status', v_status,
    'settlement', COALESCE(v_settlement_result, '{}'::jsonb)
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_work_package_complete_v1(uuid, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketplace_work_package_complete_v1(uuid, jsonb, jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_post_completed_settlement_v1(p_work_package_id uuid, p_metadata jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_wp public.marketplace_work_packages%ROWTYPE;
  v_contract public.marketplace_contracts%ROWTYPE;
  v_award public.marketplace_awards%ROWTYPE;
  v_offer public.marketplace_offers%ROWTYPE;
  v_request public.marketplace_requests%ROWTYPE;
  v_amount NUMERIC := NULL;
  v_currency TEXT;
  v_requester_finance UUID;
  v_supplier_finance UUID;
  v_requester_finance_at TIMESTAMPTZ;
  v_supplier_finance_at TIMESTAMPTZ;
  v_requester_batch UUID;
  v_supplier_batch UUID;
BEGIN
  -- The request first: every marketplace write takes its locks in this order.
  PERFORM 1
    FROM public.marketplace_requests r
   WHERE r.id = (
     SELECT wp.request_id
       FROM public.marketplace_work_packages wp
      WHERE wp.id = p_work_package_id
   )
   FOR UPDATE;

  SELECT * INTO v_wp FROM public.marketplace_work_packages WHERE id = p_work_package_id FOR UPDATE;
  SELECT * INTO v_contract FROM public.marketplace_contracts WHERE id = v_wp.contract_id FOR UPDATE;
  SELECT * INTO v_award FROM public.marketplace_awards WHERE id = v_wp.award_id FOR UPDATE;
  SELECT * INTO v_offer FROM public.marketplace_offers WHERE id = v_award.offer_id FOR UPDATE;
  SELECT * INTO v_request FROM public.marketplace_requests WHERE id = v_wp.request_id FOR UPDATE;

  IF v_contract.settlement_mode_key <> 'auto_recorded_internal' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'settlement_mode_not_supported'));
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.settlement_batches batch
     WHERE batch.scope_type = 'marketplace_contract'
       AND batch.subject_type = 'marketplace_contract'
       AND batch.subject_id = v_contract.id
       AND batch.status = 'posted'
       AND (
         (batch.organization_id = v_contract.requester_organization_id
          AND batch.idempotency_key = format('marketplace:%s:requester:settlement_reversal:billing_batch', v_wp.id))
         OR
         (batch.organization_id = v_contract.supplier_organization_id
          AND batch.idempotency_key = format('marketplace:%s:supplier:settlement_reversal:payout_batch', v_wp.id))
       )
  ) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'settlement_already_reversed'));
  END IF;

  IF v_wp.status NOT IN ('completed', 'settled') THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'work_package_not_ready_for_settlement'));
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.marketplace_disputes d
     WHERE (d.contract_id = v_contract.id OR d.work_package_id = v_wp.id)
       AND d.status IN ('open', 'under_review')
  ) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'open_dispute_exists'));
  END IF;

  IF v_wp.status = 'settled' AND v_contract.status = 'settled' AND v_request.status = 'settled' THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'id', v_wp.id,
      'status', 'settled',
      'already_settled', TRUE
    );
  END IF;

  BEGIN
    v_amount := COALESCE(
      NULLIF(v_offer.pricing->>'amount', '')::numeric,
      NULLIF(v_award.award_terms->>'amount', '')::numeric,
      NULLIF(v_contract.terms->>'amount', '')::numeric,
      NULLIF(v_request.request_details->>'amount', '')::numeric,
      NULLIF(v_request.request_details->>'budget_amount', '')::numeric
    );
  EXCEPTION
    WHEN others THEN
      v_amount := NULL;
  END;

  v_currency := COALESCE(
    NULLIF(v_offer.pricing->>'currency', ''),
    NULLIF(v_award.award_terms->>'currency', ''),
    NULLIF(v_contract.terms->>'currency', ''),
    NULLIF(v_request.request_details->>'currency', ''),
    public.organization_currency_v1(v_contract.requester_organization_id)
  );

  IF v_amount IS NULL OR v_amount <= 0 THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'settlement_amount_missing'));
  END IF;

  -- NaN and Infinity sort above every number, so the upper bound refuses them too.
  IF NOT v_amount < 1000000000000 THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'amount_invalid'));
  END IF;

  SELECT finance_event_id, occurred_at
    INTO v_requester_finance, v_requester_finance_at
    FROM public.marketplace_record_finance_event_v1(
      p_organization_id := v_contract.requester_organization_id,
      p_event_type := 'marketplace_payable_recorded',
      p_direction := 'debit',
      p_amount := v_amount,
      p_currency := v_currency,
      p_subject_type := 'marketplace_contract',
      p_subject_id := v_contract.id,
      p_metadata := jsonb_build_object(
        'marketplace_contract_id', v_contract.id,
        'marketplace_work_package_id', v_wp.id,
        'counterparty_organization_id', v_contract.supplier_organization_id,
        'role', 'requester'
      ) || COALESCE(p_metadata, '{}'::jsonb),
      p_idempotency_key := format('marketplace:%s:requester:settlement', v_wp.id)
    );

  SELECT finance_event_id, occurred_at
    INTO v_supplier_finance, v_supplier_finance_at
    FROM public.marketplace_record_finance_event_v1(
      p_organization_id := v_contract.supplier_organization_id,
      p_event_type := 'marketplace_receivable_recorded',
      p_direction := 'credit',
      p_amount := v_amount,
      p_currency := v_currency,
      p_subject_type := 'marketplace_contract',
      p_subject_id := v_contract.id,
      p_metadata := jsonb_build_object(
        'marketplace_contract_id', v_contract.id,
        'marketplace_work_package_id', v_wp.id,
        'counterparty_organization_id', v_contract.requester_organization_id,
        'role', 'supplier'
      ) || COALESCE(p_metadata, '{}'::jsonb),
      p_idempotency_key := format('marketplace:%s:supplier:settlement', v_wp.id)
    );

  v_requester_batch := public.marketplace_create_posted_settlement_batch_v1(
    p_organization_id := v_contract.requester_organization_id,
    p_kind := 'billing',
    p_subject_id := v_contract.id,
    p_finance_event_id := v_requester_finance,
    p_finance_occurred_at := v_requester_finance_at,
    p_metadata := jsonb_build_object(
      'marketplace_contract_id', v_contract.id,
      'marketplace_work_package_id', v_wp.id,
      'direction', 'debit'
    ) || COALESCE(p_metadata, '{}'::jsonb),
    p_idempotency_key := format('marketplace:%s:requester:settlement:billing_batch', v_wp.id)
  );

  v_supplier_batch := public.marketplace_create_posted_settlement_batch_v1(
    p_organization_id := v_contract.supplier_organization_id,
    p_kind := 'payout',
    p_subject_id := v_contract.id,
    p_finance_event_id := v_supplier_finance,
    p_finance_occurred_at := v_supplier_finance_at,
    p_metadata := jsonb_build_object(
      'marketplace_contract_id', v_contract.id,
      'marketplace_work_package_id', v_wp.id,
      'direction', 'credit'
    ) || COALESCE(p_metadata, '{}'::jsonb),
    p_idempotency_key := format('marketplace:%s:supplier:settlement:payout_batch', v_wp.id)
  );

  UPDATE public.marketplace_work_packages
     SET status = 'settled',
         metadata = jsonb_set(
           COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
           '{settlement}',
           COALESCE(metadata->'settlement', '{}'::jsonb) || jsonb_build_object(
             'settled_at', now(),
             'requester_finance_event_id', v_requester_finance,
             'supplier_finance_event_id', v_supplier_finance,
             'requester_settlement_batch_id', v_requester_batch,
             'supplier_settlement_batch_id', v_supplier_batch,
             'amount', v_amount,
             'currency', v_currency
           ),
           TRUE
         ),
         updated_at = now()
   WHERE id = v_wp.id;

  UPDATE public.marketplace_contracts
     SET status = 'settled',
         completed_at = COALESCE(completed_at, now()),
         metadata = jsonb_set(
           COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
           '{settlement}',
           COALESCE(metadata->'settlement', '{}'::jsonb) || jsonb_build_object(
             'settled_at', now(),
             'amount', v_amount,
             'currency', v_currency
           ),
           TRUE
         ),
         updated_at = now()
   WHERE id = v_contract.id;

  UPDATE public.marketplace_requests
     SET status = 'settled',
         closed_at = COALESCE(closed_at, now()),
         metadata = jsonb_set(
           COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
           '{settlement}',
           COALESCE(metadata->'settlement', '{}'::jsonb) || jsonb_build_object(
             'settled_at', now(),
             'amount', v_amount,
             'currency', v_currency
           ),
           TRUE
         ),
         updated_at = now()
   WHERE id = v_request.id;

  PERFORM public.marketplace_append_event_v1(
    COALESCE(v_org_id, v_contract.requester_organization_id),
    'marketplace_work_package',
    v_wp.id,
    'settlement.finalized',
    jsonb_build_object(
      'requester_finance_event_id', v_requester_finance,
      'supplier_finance_event_id', v_supplier_finance
    )
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'id', v_wp.id,
    'status', 'settled',
    'requester_finance_event_id', v_requester_finance,
    'supplier_finance_event_id', v_supplier_finance,
    'requester_settlement_batch_id', v_requester_batch,
    'supplier_settlement_batch_id', v_supplier_batch
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_post_completed_settlement_v1(uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_settlement_finalize_v1(p_work_package_id uuid DEFAULT NULL::uuid, p_contract_id uuid DEFAULT NULL::uuid, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_wp public.marketplace_work_packages%ROWTYPE;
  v_contract public.marketplace_contracts%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'authenticated_user_required' USING ERRCODE = '42501';
  END IF;

  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_tenant_user_required' USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_resource_capability_v1('marketplace_contracts', 'write') THEN
    RAISE EXCEPTION 'marketplace_contracts.write capability required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_contracts.write', 'tenant', v_org_id);

  IF p_work_package_id IS NULL AND p_contract_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'work_package_or_contract_required'));
  END IF;

  -- The request first: every marketplace write takes its locks in this order.
  PERFORM 1
    FROM public.marketplace_requests r
   WHERE r.id = (
     SELECT c.request_id
       FROM public.marketplace_contracts c
      WHERE c.id = COALESCE(
              (SELECT wp.contract_id FROM public.marketplace_work_packages wp WHERE wp.id = p_work_package_id),
              p_contract_id
            )
        AND (c.requester_organization_id = v_org_id OR c.supplier_organization_id = v_org_id)
   )
   FOR UPDATE;

  IF p_work_package_id IS NOT NULL THEN
    SELECT *
      INTO v_wp
      FROM public.marketplace_work_packages wp
     WHERE wp.id = p_work_package_id
       AND (
         wp.requester_organization_id = v_org_id
         OR wp.supplier_organization_id = v_org_id
       )
     FOR UPDATE;
  ELSE
    SELECT *
      INTO v_contract
      FROM public.marketplace_contracts c
     WHERE c.id = p_contract_id
       AND (
         c.requester_organization_id = v_org_id
         OR c.supplier_organization_id = v_org_id
       )
     FOR UPDATE;

    IF v_contract.id IS NOT NULL THEN
      SELECT *
        INTO v_wp
        FROM public.marketplace_work_packages wp
       WHERE wp.contract_id = v_contract.id
       LIMIT 1
       FOR UPDATE;
    END IF;
  END IF;

  IF v_wp.id IS NULL THEN
    IF v_contract.id IS NOT NULL THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'work_package_not_found'));
    END IF;
    RAISE EXCEPTION 'settlement contract access denied' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_contract FROM public.marketplace_contracts WHERE id = v_wp.contract_id FOR UPDATE;
  IF v_contract.id IS NULL OR (
    v_org_id IS DISTINCT FROM v_contract.requester_organization_id
    AND v_org_id IS DISTINCT FROM v_contract.supplier_organization_id
  ) THEN
    RAISE EXCEPTION 'settlement contract access denied' USING ERRCODE = '42501';
  END IF;
  RETURN public.marketplace_post_completed_settlement_v1(v_wp.id, p_metadata);
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_settlement_finalize_v1(uuid, uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_settlement_finalize_v1(uuid, uuid, jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_dispute_open_v1(p_contract_id uuid DEFAULT NULL::uuid, p_work_package_id uuid DEFAULT NULL::uuid, p_title text DEFAULT NULL::text, p_description text DEFAULT NULL::text, p_category text DEFAULT 'general'::text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_contract public.marketplace_contracts%ROWTYPE;
  v_work_package public.marketplace_work_packages%ROWTYPE;
  v_dispute_id UUID := gen_random_uuid();
  v_counterparty_org_id UUID := NULL;
  v_request_id UUID := NULL;
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_user_required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_disputes.write', 'tenant', v_org_id);

  -- The request first: every marketplace write takes its locks in this order. Ending, finishing and settling
  -- wait here, so they always see this dispute.
  PERFORM 1
    FROM public.marketplace_requests r
   WHERE r.id = COALESCE(
     (SELECT wp.request_id
        FROM public.marketplace_work_packages wp
       WHERE wp.id = p_work_package_id
         AND (wp.requester_organization_id = v_org_id OR wp.supplier_organization_id = v_org_id)),
     (SELECT c.request_id
        FROM public.marketplace_contracts c
       WHERE c.id = p_contract_id
         AND (c.requester_organization_id = v_org_id OR c.supplier_organization_id = v_org_id))
   )
   FOR UPDATE;

  IF p_contract_id IS NOT NULL THEN
    SELECT *
      INTO v_contract
      FROM public.marketplace_contracts c
     WHERE c.id = p_contract_id
       AND (c.requester_organization_id = v_org_id OR c.supplier_organization_id = v_org_id)
     LIMIT 1;
  END IF;

  IF p_work_package_id IS NOT NULL THEN
    SELECT *
      INTO v_work_package
      FROM public.marketplace_work_packages wp
     WHERE wp.id = p_work_package_id
       AND (wp.requester_organization_id = v_org_id OR wp.supplier_organization_id = v_org_id)
     LIMIT 1;
  END IF;

  IF v_contract.id IS NULL AND v_work_package.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'contract_or_work_package_required'));
  END IF;

  IF v_work_package.id IS NOT NULL THEN
    v_counterparty_org_id := CASE
      WHEN v_work_package.requester_organization_id = v_org_id THEN v_work_package.supplier_organization_id
      ELSE v_work_package.requester_organization_id
    END;
    v_request_id := v_work_package.request_id;
    IF v_contract.id IS NULL AND v_work_package.contract_id IS NOT NULL THEN
      SELECT * INTO v_contract FROM public.marketplace_contracts WHERE id = v_work_package.contract_id LIMIT 1;
    END IF;
  ELSE
    v_counterparty_org_id := CASE
      WHEN v_contract.requester_organization_id = v_org_id THEN v_contract.supplier_organization_id
      ELSE v_contract.requester_organization_id
    END;
    v_request_id := v_contract.request_id;
  END IF;

  INSERT INTO public.marketplace_disputes (
    id,
    request_id,
    contract_id,
    work_package_id,
    opened_by_organization_id,
    counterparty_organization_id,
    opened_by_user_id,
    status,
    category,
    title,
    description,
    metadata
  )
  VALUES (
    v_dispute_id,
    v_request_id,
    v_contract.id,
    v_work_package.id,
    v_org_id,
    v_counterparty_org_id,
    auth.uid(),
    'open',
    COALESCE(NULLIF(btrim(COALESCE(p_category, '')), ''), 'general'),
    COALESCE(NULLIF(btrim(COALESCE(p_title, '')), ''), 'Marketplace dispute'),
    NULLIF(btrim(COALESCE(p_description, '')), ''),
    COALESCE(p_metadata, '{}'::jsonb)
  );

  PERFORM public.marketplace_append_event_v1(
    v_org_id,
    'marketplace_dispute',
    v_dispute_id,
    'dispute.opened',
    jsonb_build_object('counterparty_organization_id', v_counterparty_org_id)
  );

  RETURN jsonb_build_object('ok', TRUE, 'id', v_dispute_id, 'status', 'open');
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_dispute_open_v1(uuid, uuid, text, text, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_dispute_open_v1(uuid, uuid, text, text, text, jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_request_workspace_v1(p_request_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_is_platform BOOLEAN := public.is_platform_user();
  v_request public.marketplace_requests%ROWTYPE;
  v_offers JSONB;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'authenticated_user_required' USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_resource_capability_v1('marketplace_requests', 'read') THEN
    RAISE EXCEPTION 'marketplace_requests.read capability required' USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO v_request
    FROM public.marketplace_requests r
   WHERE r.id = p_request_id
     AND (
       v_is_platform
       OR public.marketplace_can_read_request_v1(r.id)
     )
   LIMIT 1;

  IF v_request.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_not_found'));
  END IF;

  v_request.private_pool := public.marketplace_visible_private_pool_v1(
    v_request.requester_organization_id, v_request.private_pool
  );

  SELECT COALESCE(jsonb_agg(to_jsonb(o) ORDER BY o.submitted_at DESC, o.created_at DESC), '[]'::jsonb)
    INTO v_offers
    FROM public.marketplace_offers o
   WHERE o.request_id = v_request.id
     AND (
       v_is_platform
       OR v_request.requester_organization_id = v_org_id
       OR o.supplier_organization_id = v_org_id
     );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'organization_names', public.marketplace_organization_names_v1(ARRAY(
      SELECT v_request.requester_organization_id
      UNION SELECT (offer->>'supplier_organization_id')::uuid FROM jsonb_array_elements(v_offers) AS offer
      UNION SELECT pool.value::uuid FROM jsonb_array_elements_text(v_request.private_pool) AS pool(value)
    )),
    'request', public.marketplace_request_for_reader_v1(v_request),
    'request_kind', (
      SELECT to_jsonb(rk)
        FROM public.marketplace_request_kinds rk
       WHERE rk.kind_key = v_request.request_kind_key
       LIMIT 1
    ),
    'offers', v_offers,
    'awards', COALESCE((
      SELECT jsonb_agg(to_jsonb(a) ORDER BY a.created_at DESC)
        FROM public.marketplace_awards a
       WHERE a.request_id = v_request.id
         AND (
           v_is_platform
           OR a.requester_organization_id = v_org_id
           OR a.supplier_organization_id = v_org_id
         )
    ), '[]'::jsonb),
    'contracts', COALESCE((
      SELECT jsonb_agg(to_jsonb(c) ORDER BY c.created_at DESC)
        FROM public.marketplace_contracts c
       WHERE c.request_id = v_request.id
         AND (
           v_is_platform
           OR c.requester_organization_id = v_org_id
           OR c.supplier_organization_id = v_org_id
         )
    ), '[]'::jsonb),
    'work_packages', COALESCE((
      SELECT jsonb_agg(to_jsonb(wp) ORDER BY wp.created_at DESC)
        FROM public.marketplace_work_packages wp
       WHERE wp.request_id = v_request.id
         AND (
           v_is_platform
           OR wp.requester_organization_id = v_org_id
           OR wp.supplier_organization_id = v_org_id
         )
    ), '[]'::jsonb),
    'disputes', COALESCE((
      SELECT jsonb_agg(to_jsonb(d) ORDER BY d.created_at DESC)
        FROM public.marketplace_disputes d
       WHERE d.request_id = v_request.id
         AND (
           v_is_platform
           OR d.opened_by_organization_id = v_org_id
           OR d.counterparty_organization_id = v_org_id
         )
    ), '[]'::jsonb),
    'private_pool_memberships', COALESCE((
      SELECT jsonb_agg(
               jsonb_build_object(
                 'request_id', v_request.id,
                 'supplier_organization_id', pool.value,
                 'requester_organization_id', v_request.requester_organization_id
               )
               ORDER BY pool.value
             )
        FROM jsonb_array_elements_text(v_request.private_pool) AS pool(value)
    ), '[]'::jsonb)
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_request_workspace_v1(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketplace_request_workspace_v1(uuid) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_contract_room_v1(p_contract_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_is_platform BOOLEAN := public.is_platform_user();
  v_contract public.marketplace_contracts%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'authenticated_user_required' USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_resource_capability_v1('marketplace_contracts', 'read') THEN
    RAISE EXCEPTION 'marketplace_contracts.read capability required' USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO v_contract
    FROM public.marketplace_contracts c
   WHERE c.id = p_contract_id
     AND (
       v_is_platform
       OR c.requester_organization_id = v_org_id
       OR c.supplier_organization_id = v_org_id
     )
   LIMIT 1;

  IF v_contract.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'contract_not_found'));
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'organization_names', public.marketplace_organization_names_v1(
      ARRAY[v_contract.requester_organization_id, v_contract.supplier_organization_id]
    ),
    'contract', to_jsonb(v_contract),
    'request', (
      SELECT public.marketplace_request_for_reader_v1(r)
        FROM public.marketplace_requests r
       WHERE r.id = v_contract.request_id
       LIMIT 1
    ),
    'award', (
      SELECT to_jsonb(a)
        FROM public.marketplace_awards a
       WHERE a.id = v_contract.award_id
       LIMIT 1
    ),
    'offer', (
      SELECT to_jsonb(o)
        FROM public.marketplace_offers o
       WHERE o.id = (
         SELECT a.offer_id
           FROM public.marketplace_awards a
          WHERE a.id = v_contract.award_id
          LIMIT 1
       )
       LIMIT 1
    ),
    'work_packages', COALESCE((
      SELECT jsonb_agg(to_jsonb(wp) ORDER BY wp.created_at DESC)
        FROM public.marketplace_work_packages wp
       WHERE wp.contract_id = v_contract.id
    ), '[]'::jsonb),
    'disputes', COALESCE((
      SELECT jsonb_agg(to_jsonb(d) ORDER BY d.created_at DESC)
        FROM public.marketplace_disputes d
       WHERE d.contract_id = v_contract.id
          OR d.work_package_id IN (
            SELECT wp.id
              FROM public.marketplace_work_packages wp
             WHERE wp.contract_id = v_contract.id
          )
    ), '[]'::jsonb),
    'settlements', COALESCE((
      SELECT jsonb_agg(to_jsonb(sb) ORDER BY sb.created_at DESC)
        FROM public.settlement_batches sb
       WHERE sb.scope_type = 'marketplace_contract'
         AND (
           sb.subject_id = v_contract.id
           OR sb.metadata->>'marketplace_contract_id' = v_contract.id::text
         )
         AND (
           v_is_platform
           OR sb.organization_id IN (v_contract.requester_organization_id, v_contract.supplier_organization_id)
         )
    ), '[]'::jsonb),
    'finance_events', COALESCE((
      SELECT jsonb_agg(to_jsonb(fe) ORDER BY fe.occurred_at DESC)
        FROM public.finance_events fe
       WHERE fe.subject_type = 'marketplace_contract'
         AND fe.subject_id = v_contract.id
         AND (
           v_is_platform
           OR fe.organization_id IN (v_contract.requester_organization_id, v_contract.supplier_organization_id)
         )
    ), '[]'::jsonb)
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_contract_room_v1(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketplace_contract_room_v1(uuid) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_dispute_workspace_v1(p_dispute_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_is_platform BOOLEAN := public.is_platform_user();
  v_dispute public.marketplace_disputes%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'authenticated_user_required' USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_resource_capability_v1('marketplace_disputes', 'read') THEN
    RAISE EXCEPTION 'marketplace_disputes.read capability required' USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO v_dispute
    FROM public.marketplace_disputes d
   WHERE d.id = p_dispute_id
     AND (
       v_is_platform
       OR d.opened_by_organization_id = v_org_id
       OR d.counterparty_organization_id = v_org_id
     )
   LIMIT 1;

  IF v_dispute.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'dispute_not_found'));
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'dispute', to_jsonb(v_dispute),
    'contract', (
      SELECT to_jsonb(c)
        FROM public.marketplace_contracts c
       WHERE c.id = v_dispute.contract_id
       LIMIT 1
    ),
    'work_package', (
      SELECT to_jsonb(wp)
        FROM public.marketplace_work_packages wp
       WHERE wp.id = v_dispute.work_package_id
       LIMIT 1
    ),
    'request', (
      SELECT public.marketplace_request_for_reader_v1(r)
        FROM public.marketplace_requests r
       WHERE r.id = v_dispute.request_id
       LIMIT 1
    )
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_dispute_workspace_v1(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketplace_dispute_workspace_v1(uuid) TO anon, authenticated, service_role;

COMMIT;
