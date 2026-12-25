-- What both companies can do with an award and a contract.
--
-- marketplace_award_withdraw_v1          the requester takes an award back before the partner accepts it.
-- marketplace_contract_terminate_v1      either company ends a contract whose work is not finished and not in
--                                        dispute. Platform staff may end a disputed one.
-- marketplace_contract_change_propose_v1 either company asks for another price or other notes;
-- marketplace_contract_change_respond_v1 only the other one can agree or decline, and only the one that asked
--                                        can take it back. Nothing changes until both agree.
-- Each asks for a reason, checks marketplace_awards.write or marketplace_contracts.write in the caller's own
-- organization, checks that the organization is a side of the contract, and writes a decision and an event
-- for both sides.
--
-- The open change sits in its own column, not in metadata: other marketplace writes merge caller metadata
-- into the contract, and one company must not be able to write a change in the other one's name.
--
-- Also closed here, because an ended contract could be started again through them:
--   an offer that was withdrawn, declined or ran out is not awarded or countered; an accepted offer is not
--   withdrawn; finished or ended work is not started again. A partner keeps reading the request it worked on.
--
--   Once a partner accepted, the price changes only through a contract change both sides agree on: no offer is
--   sent, countered or awarded on that request, and a contract whose work was finished is never awarded again.
--
-- One award row is used again when the same offer is awarded again, so award_version counts the awards. A
-- company answers the version it read; a caller from the release before, which sends none, may answer only an
-- award that was made once. The same holds for awarding an offer: its updated_at is the version.
--
-- Lock order, for every marketplace write: the request row first. Whoever holds it may take the others in any
-- order, so two writes on one contract never wait for each other.
--
-- Grants: EXECUTE on the four new functions and on the new marketplace_award_offer_v1 overload, in public and
-- api, to authenticated and service_role. The two checks below are for service_role only. Unchanged on the
-- rewritten ones.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.marketplace_contracts ADD COLUMN pending_change jsonb;
COMMENT ON COLUMN public.marketplace_contracts.pending_change IS
  'A change one company asked for and the other has not answered. Written only by the contract change functions.';

ALTER TABLE public.marketplace_awards ADD COLUMN award_version integer NOT NULL DEFAULT 1;
COMMENT ON COLUMN public.marketplace_awards.award_version IS
  'How often this offer was awarded. A company answers the version it read.';

-- A partner accepted, or its work was finished once: this request takes no other offer, price or award.
CREATE FUNCTION public.marketplace_request_committed_v1(p_request_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public.marketplace_awards a
     WHERE a.request_id = p_request_id
       AND a.status IN ('accepted', 'materialized')
  ) OR EXISTS (
    SELECT 1
      FROM public.marketplace_contracts c
     WHERE c.request_id = p_request_id
       AND (
         c.status NOT IN ('pending_acceptance', 'cancelled', 'rejected', 'terminated')
         OR c.completed_at IS NOT NULL
       )
  );
$function$;
REVOKE ALL ON FUNCTION public.marketplace_request_committed_v1(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marketplace_request_committed_v1(uuid) TO service_role;

-- No price is fine. One that is written must be a positive number below a trillion; NaN and Infinity are not.
CREATE FUNCTION public.marketplace_price_valid_v1(p_pricing jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_text TEXT;
BEGIN
  FOREACH v_text IN ARRAY ARRAY[p_pricing->>'amount', p_pricing->>'total_amount', p_pricing->>'price'] LOOP
    IF NULLIF(btrim(v_text), '') IS NOT NULL
       AND NOT (v_text::numeric > 0 AND v_text::numeric < 1000000000000) THEN
      RETURN FALSE;
    END IF;
  END LOOP;
  RETURN TRUE;
EXCEPTION
  WHEN invalid_text_representation OR numeric_value_out_of_range THEN
    RETURN FALSE;
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_price_valid_v1(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.marketplace_price_valid_v1(jsonb) TO service_role;

CREATE FUNCTION public.marketplace_award_withdraw_v1(p_award_id uuid, p_reason text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_reason TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_award public.marketplace_awards%ROWTYPE;
  v_request_status TEXT;
  v_party UUID;
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_tenant_user_required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_awards.write', 'tenant', v_org_id);

  IF v_reason IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'reason_required'));
  END IF;

  -- The request first: every marketplace write takes its locks in this order.
  PERFORM 1
    FROM public.marketplace_requests r
   WHERE r.id = (
     SELECT a.request_id
       FROM public.marketplace_awards a
      WHERE a.id = p_award_id
        AND a.requester_organization_id = v_org_id
   )
   FOR UPDATE;

  SELECT *
    INTO v_award
    FROM public.marketplace_awards a
   WHERE a.id = p_award_id
     AND a.requester_organization_id = v_org_id
   FOR UPDATE;

  IF v_award.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'award_not_found'));
  END IF;

  IF v_award.status = 'revoked' THEN
    RETURN jsonb_build_object('ok', TRUE, 'id', v_award.id, 'status', 'revoked', 'already_processed', TRUE);
  END IF;

  -- Once the partner accepted, the contract is ended instead.
  IF v_award.status <> 'pending_acceptance' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'award_not_pending'));
  END IF;

  UPDATE public.marketplace_awards
     SET status = 'revoked',
         metadata = COALESCE(metadata, '{}'::jsonb)
           || COALESCE(p_metadata, '{}'::jsonb)
           || jsonb_build_object('withdraw_reason', v_reason, 'withdrawn_at', now()),
         updated_at = now()
   WHERE id = v_award.id;

  -- The offer keeps its status, so the request goes back to comparing offers.
  UPDATE public.marketplace_requests r
     SET status = CASE
           WHEN EXISTS (
             SELECT 1
               FROM public.marketplace_offers o
              WHERE o.request_id = r.id
                AND o.status IN ('submitted', 'countered')
           ) THEN 'negotiation'
           ELSE 'published'
         END,
         awarded_offer_id = NULL,
         updated_at = now()
   WHERE r.id = v_award.request_id
     AND r.status IN ('awarded', 'award_pending_acceptance')
  RETURNING r.status INTO v_request_status;

  UPDATE public.marketplace_contracts
     SET status = 'cancelled',
         cancelled_at = now(),
         updated_at = now()
   WHERE award_id = v_award.id
     AND status = 'pending_acceptance';

  PERFORM public.log_decision(
    p_organization_id := v_org_id,
    p_decision_category := 'marketplace_request_policy',
    p_resource_type := 'marketplace_award',
    p_resource_id := v_award.id,
    p_decision_point := 'award.withdraw',
    p_decision_outcome := 'revoked',
    p_performed_by_system := 'marketplace_award_withdraw_v1',
    p_decision_inputs := jsonb_build_object('request_id', v_award.request_id, 'offer_id', v_award.offer_id),
    p_decision_reason := v_reason
  );

  -- Each company reads only its own events, so both get one.
  FOREACH v_party IN ARRAY ARRAY[v_award.requester_organization_id, v_award.supplier_organization_id] LOOP
    PERFORM public.marketplace_append_event_v1(
      v_party,
      'marketplace_award',
      v_award.id,
      'award.withdrawn',
      jsonb_build_object('request_id', v_award.request_id, 'offer_id', v_award.offer_id, 'reason', v_reason)
    );
  END LOOP;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'id', v_award.id,
    'status', 'revoked',
    'request_id', v_award.request_id,
    'request_status', v_request_status
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_award_withdraw_v1(uuid, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_award_withdraw_v1(uuid, text, jsonb) TO authenticated, service_role;

CREATE FUNCTION api.marketplace_award_withdraw_v1(p_award_id uuid, p_reason text, p_metadata jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE sql
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.marketplace_award_withdraw_v1($1, $2, $3); $function$;
REVOKE ALL ON FUNCTION api.marketplace_award_withdraw_v1(uuid, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.marketplace_award_withdraw_v1(uuid, text, jsonb) TO authenticated, service_role;

CREATE FUNCTION public.marketplace_contract_terminate_v1(p_contract_id uuid, p_reason text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_is_platform BOOLEAN := public.is_platform_user();
  v_reason TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_contract public.marketplace_contracts%ROWTYPE;
  v_party UUID;
BEGIN
  IF auth.uid() IS NULL OR (v_org_id IS NULL AND NOT v_is_platform) THEN
    RAISE EXCEPTION 'authenticated_tenant_user_required' USING ERRCODE = '42501';
  END IF;

  IF v_is_platform THEN
    PERFORM public.assert_capability_v1('marketplace_contracts.write', 'platform');
  ELSE
    PERFORM public.assert_capability_v1('marketplace_contracts.write', 'tenant', v_org_id);
  END IF;

  IF v_reason IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'reason_required'));
  END IF;

  -- The request first: every marketplace write takes its locks in this order.
  PERFORM 1
    FROM public.marketplace_requests r
   WHERE r.id = (
     SELECT c.request_id
       FROM public.marketplace_contracts c
      WHERE c.id = p_contract_id
        AND (v_is_platform OR c.requester_organization_id = v_org_id OR c.supplier_organization_id = v_org_id)
   )
   FOR UPDATE;

  PERFORM 1
    FROM public.marketplace_work_packages wp
   WHERE wp.contract_id = p_contract_id
     AND (v_is_platform OR wp.requester_organization_id = v_org_id OR wp.supplier_organization_id = v_org_id)
   FOR UPDATE;

  SELECT *
    INTO v_contract
    FROM public.marketplace_contracts c
   WHERE c.id = p_contract_id
     AND (v_is_platform OR c.requester_organization_id = v_org_id OR c.supplier_organization_id = v_org_id)
   FOR UPDATE;

  IF v_contract.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'contract_not_found'));
  END IF;

  IF v_contract.status = 'terminated' THEN
    RETURN jsonb_build_object('ok', TRUE, 'id', v_contract.id, 'status', 'terminated', 'already_processed', TRUE);
  END IF;

  -- Before the partner accepts, the award is withdrawn or declined; after the work is done, it is settled.
  IF v_contract.status NOT IN ('active', 'materialized', 'executing')
     OR EXISTS (
       SELECT 1
         FROM public.marketplace_work_packages wp
        WHERE wp.contract_id = v_contract.id
          AND wp.status IN ('completed', 'settled')
     ) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'contract_not_active'));
  END IF;

  -- Ended work is never paid, so a company cannot end it while the other one waits for a decision.
  IF NOT v_is_platform AND EXISTS (
    SELECT 1
      FROM public.marketplace_disputes d
     WHERE (d.contract_id = v_contract.id OR d.work_package_id IN (
             SELECT wp.id FROM public.marketplace_work_packages wp WHERE wp.contract_id = v_contract.id
           ))
       AND d.status IN ('open', 'under_review')
  ) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'open_dispute_exists'));
  END IF;

  UPDATE public.marketplace_contracts
     SET status = 'terminated',
         cancelled_at = now(),
         pending_change = NULL,
         metadata = COALESCE(metadata, '{}'::jsonb)
           || COALESCE(p_metadata, '{}'::jsonb)
           || jsonb_build_object('termination', jsonb_build_object(
                'at', now(),
                'by_organization_id', v_org_id,
                'reason', v_reason
              )),
         updated_at = now()
   WHERE id = v_contract.id;

  UPDATE public.marketplace_work_packages
     SET status = 'cancelled',
         cancelled_at = now(),
         updated_at = now()
   WHERE contract_id = v_contract.id
     AND status <> 'cancelled';

  -- The requester can reopen a closed request and award it again; the old offer needs a new answer first.
  UPDATE public.marketplace_requests
     SET status = 'cancelled',
         closed_at = now(),
         awarded_offer_id = NULL,
         decision_metadata = COALESCE(decision_metadata, '{}'::jsonb) || jsonb_build_object('cancel_reason', v_reason),
         updated_at = now()
   WHERE id = v_contract.request_id;

  UPDATE public.marketplace_awards
     SET status = 'cancelled',
         updated_at = now()
   WHERE id = v_contract.award_id;

  UPDATE public.marketplace_offers o
     SET status = 'expired',
         updated_at = now()
    FROM public.marketplace_awards a
   WHERE a.id = v_contract.award_id
     AND o.id = a.offer_id;

  -- Walking away counts for the partner the way declining an award does. The requester's choice does not.
  IF v_org_id = v_contract.supplier_organization_id THEN
    PERFORM public.marketplace_append_reputation_event_v1(
      v_contract.supplier_participant_profile_id,
      'contract_terminated',
      'cancellation_rate',
      -1,
      1,
      'marketplace_contract',
      v_contract.id,
      jsonb_build_object('status', 'terminated')
    );
  END IF;

  PERFORM public.log_decision(
    p_organization_id := COALESCE(v_org_id, v_contract.requester_organization_id),
    p_decision_category := 'marketplace_request_policy',
    p_resource_type := 'marketplace_contract',
    p_resource_id := v_contract.id,
    p_decision_point := 'contract.terminate',
    p_decision_outcome := 'terminated',
    p_performed_by_system := 'marketplace_contract_terminate_v1',
    p_decision_inputs := jsonb_build_object('previous_status', v_contract.status),
    p_decision_reason := v_reason
  );

  -- Each company reads only its own events, so both get one.
  FOREACH v_party IN ARRAY ARRAY[v_contract.requester_organization_id, v_contract.supplier_organization_id] LOOP
    PERFORM public.marketplace_append_event_v1(
      v_party,
      'marketplace_contract',
      v_contract.id,
      'contract.terminated',
      jsonb_build_object('previous_status', v_contract.status, 'by_organization_id', v_org_id, 'reason', v_reason)
    );
  END LOOP;

  RETURN jsonb_build_object('ok', TRUE, 'id', v_contract.id, 'status', 'terminated');
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_contract_terminate_v1(uuid, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_contract_terminate_v1(uuid, text, jsonb) TO authenticated, service_role;

CREATE FUNCTION api.marketplace_contract_terminate_v1(p_contract_id uuid, p_reason text, p_metadata jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE sql
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.marketplace_contract_terminate_v1($1, $2, $3); $function$;
REVOKE ALL ON FUNCTION api.marketplace_contract_terminate_v1(uuid, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.marketplace_contract_terminate_v1(uuid, text, jsonb) TO authenticated, service_role;

CREATE FUNCTION public.marketplace_contract_change_propose_v1(p_contract_id uuid, p_amount numeric, p_notes text, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_reason TEXT := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_notes TEXT := NULLIF(btrim(COALESCE(p_notes, '')), '');
  v_contract public.marketplace_contracts%ROWTYPE;
  v_change JSONB;
  v_party UUID;
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_tenant_user_required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_contracts.write', 'tenant', v_org_id);

  IF v_reason IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'reason_required'));
  END IF;

  IF p_amount IS NULL AND v_notes IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'change_empty'));
  END IF;

  -- NaN and Infinity sort above every number, so the upper bound refuses them too.
  IF p_amount IS NOT NULL AND NOT (p_amount > 0 AND p_amount < 1000000000000) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'amount_invalid'));
  END IF;

  SELECT *
    INTO v_contract
    FROM public.marketplace_contracts c
   WHERE c.id = p_contract_id
     AND (c.requester_organization_id = v_org_id OR c.supplier_organization_id = v_org_id)
   FOR UPDATE;

  IF v_contract.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'contract_not_found'));
  END IF;

  IF v_contract.status NOT IN ('active', 'materialized', 'executing') THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'contract_not_active'));
  END IF;

  IF v_contract.pending_change IS NOT NULL THEN
    IF v_contract.pending_change->>'proposed_by_organization_id' = v_org_id::text
       AND (v_contract.pending_change->>'amount')::numeric IS NOT DISTINCT FROM p_amount
       AND v_contract.pending_change->>'notes' IS NOT DISTINCT FROM v_notes THEN
      RETURN jsonb_build_object('ok', TRUE, 'id', v_contract.id, 'pending_change', v_contract.pending_change, 'already_processed', TRUE);
    END IF;
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'change_already_pending'));
  END IF;

  v_change := jsonb_build_object(
    'id', gen_random_uuid(),
    'amount', p_amount,
    'notes', v_notes,
    'reason', v_reason,
    'proposed_by_organization_id', v_org_id,
    'proposed_by_user_id', auth.uid(),
    'proposed_at', now()
  );

  UPDATE public.marketplace_contracts
     SET pending_change = v_change,
         updated_at = now()
   WHERE id = v_contract.id;

  PERFORM public.log_decision(
    p_organization_id := v_org_id,
    p_decision_category := 'marketplace_request_policy',
    p_resource_type := 'marketplace_contract',
    p_resource_id := v_contract.id,
    p_decision_point := 'contract.change_propose',
    p_decision_outcome := 'proposed',
    p_performed_by_system := 'marketplace_contract_change_propose_v1',
    p_decision_inputs := v_change - 'proposed_by_user_id',
    p_decision_reason := v_reason
  );

  -- Each company reads only its own events, so both get one.
  FOREACH v_party IN ARRAY ARRAY[v_contract.requester_organization_id, v_contract.supplier_organization_id] LOOP
    PERFORM public.marketplace_append_event_v1(
      v_party,
      'marketplace_contract',
      v_contract.id,
      'contract.change_proposed',
      v_change - 'proposed_by_user_id'
    );
  END LOOP;

  RETURN jsonb_build_object('ok', TRUE, 'id', v_contract.id, 'pending_change', v_change);
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_contract_change_propose_v1(uuid, numeric, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_contract_change_propose_v1(uuid, numeric, text, text) TO authenticated, service_role;

CREATE FUNCTION api.marketplace_contract_change_propose_v1(p_contract_id uuid, p_amount numeric, p_notes text, p_reason text)
RETURNS jsonb
LANGUAGE sql
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.marketplace_contract_change_propose_v1($1, $2, $3, $4); $function$;
REVOKE ALL ON FUNCTION api.marketplace_contract_change_propose_v1(uuid, numeric, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.marketplace_contract_change_propose_v1(uuid, numeric, text, text) TO authenticated, service_role;

CREATE FUNCTION public.marketplace_contract_change_respond_v1(p_contract_id uuid, p_change_id uuid, p_decision text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_decision TEXT := lower(btrim(COALESCE(p_decision, '')));
  v_contract public.marketplace_contracts%ROWTYPE;
  v_change JSONB;
  v_previous JSONB;
  v_mine BOOLEAN;
  v_outcome TEXT;
  v_party UUID;
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_tenant_user_required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_contracts.write', 'tenant', v_org_id);

  IF v_decision NOT IN ('approve', 'reject', 'withdraw') THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_decision'));
  END IF;

  -- The request first: every marketplace write takes its locks in this order.
  PERFORM 1
    FROM public.marketplace_requests r
   WHERE r.id = (
     SELECT c.request_id
       FROM public.marketplace_contracts c
      WHERE c.id = p_contract_id
        AND (c.requester_organization_id = v_org_id OR c.supplier_organization_id = v_org_id)
   )
   FOR UPDATE;

  SELECT *
    INTO v_contract
    FROM public.marketplace_contracts c
   WHERE c.id = p_contract_id
     AND (c.requester_organization_id = v_org_id OR c.supplier_organization_id = v_org_id)
   FOR UPDATE;

  IF v_contract.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'contract_not_found'));
  END IF;

  v_change := v_contract.pending_change;
  -- The answer names the change it was read from: a newer one needs a new look.
  IF v_change IS NULL OR v_change->>'id' IS DISTINCT FROM p_change_id::text THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'change_not_pending'));
  END IF;

  IF v_contract.status NOT IN ('active', 'materialized', 'executing') THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'contract_not_active'));
  END IF;

  v_mine := v_change->>'proposed_by_organization_id' = v_org_id::text;
  -- Only the other company agrees or declines; only the one that asked takes it back.
  IF v_mine IS DISTINCT FROM (v_decision = 'withdraw') THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'change_not_yours_to_answer'));
  END IF;

  v_outcome := CASE v_decision WHEN 'approve' THEN 'accepted' WHEN 'reject' THEN 'rejected' ELSE 'withdrawn' END;

  IF v_decision = 'approve' THEN
    SELECT jsonb_build_object('pricing', o.pricing, 'notes', v_contract.terms->>'notes')
      INTO v_previous
      FROM public.marketplace_awards a
      JOIN public.marketplace_offers o ON o.id = a.offer_id
     WHERE a.id = v_contract.award_id
       FOR UPDATE OF o;

    -- Settlement and every screen read the agreed price from the offer, as after a counter offer.
    IF v_change->>'amount' IS NOT NULL THEN
      UPDATE public.marketplace_offers o
         SET pricing = (COALESCE(o.pricing, '{}'::jsonb) - 'total_amount' - 'price')
               || jsonb_build_object('amount', v_change->'amount'),
             updated_at = now()
        FROM public.marketplace_awards a
       WHERE a.id = v_contract.award_id
         AND o.id = a.offer_id;
    END IF;
  END IF;

  UPDATE public.marketplace_contracts
     SET pending_change = NULL,
         terms = CASE
           WHEN v_decision = 'approve' AND v_change->>'notes' IS NOT NULL
             THEN COALESCE(terms, '{}'::jsonb) || jsonb_build_object('notes', v_change->>'notes')
           ELSE terms
         END,
         updated_at = now()
   WHERE id = v_contract.id;

  PERFORM public.log_decision(
    p_organization_id := v_org_id,
    p_decision_category := 'marketplace_request_policy',
    p_resource_type := 'marketplace_contract',
    p_resource_id := v_contract.id,
    p_decision_point := 'contract.change_respond',
    p_decision_outcome := v_outcome,
    p_performed_by_system := 'marketplace_contract_change_respond_v1',
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object('change', v_change - 'proposed_by_user_id', 'previous', v_previous)),
    p_decision_reason := v_change->>'reason'
  );

  -- Each company reads only its own events, so both get one.
  FOREACH v_party IN ARRAY ARRAY[v_contract.requester_organization_id, v_contract.supplier_organization_id] LOOP
    PERFORM public.marketplace_append_event_v1(
      v_party,
      'marketplace_contract',
      v_contract.id,
      'contract.change_' || v_outcome,
      jsonb_strip_nulls(jsonb_build_object('change', v_change - 'proposed_by_user_id', 'previous', v_previous, 'by_organization_id', v_org_id))
    );
  END LOOP;

  RETURN jsonb_build_object('ok', TRUE, 'id', v_contract.id, 'status', v_outcome, 'change_id', p_change_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_contract_change_respond_v1(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_contract_change_respond_v1(uuid, uuid, text) TO authenticated, service_role;

CREATE FUNCTION api.marketplace_contract_change_respond_v1(p_contract_id uuid, p_change_id uuid, p_decision text)
RETURNS jsonb
LANGUAGE sql
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.marketplace_contract_change_respond_v1($1, $2, $3); $function$;
REVOKE ALL ON FUNCTION api.marketplace_contract_change_respond_v1(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.marketplace_contract_change_respond_v1(uuid, uuid, text) TO authenticated, service_role;

CREATE FUNCTION public.marketplace_award_offer_v1(p_offer_id uuid, p_award_reason text, p_award_terms jsonb, p_expires_at timestamp with time zone, p_metadata jsonb, p_expected_updated_at timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_offer public.marketplace_offers%ROWTYPE;
  v_req public.marketplace_requests%ROWTYPE;
  v_award_id UUID := gen_random_uuid();
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_tenant_user_required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_awards.write', 'tenant', v_org_id);

  SELECT *
    INTO v_req
    FROM public.marketplace_requests r
   WHERE r.id = (SELECT o.request_id FROM public.marketplace_offers o WHERE o.id = p_offer_id)
     AND r.requester_organization_id = v_org_id
   FOR UPDATE;

  IF v_req.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code',
      CASE WHEN EXISTS (SELECT 1 FROM public.marketplace_offers o WHERE o.id = p_offer_id)
        THEN 'request_not_found' ELSE 'offer_not_found' END));
  END IF;

  SELECT *
    INTO v_offer
    FROM public.marketplace_offers o
   WHERE o.id = p_offer_id
   FOR UPDATE;

  IF v_req.status NOT IN ('published', 'negotiation') THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_not_open'));
  END IF;

  IF public.marketplace_request_committed_v1(v_req.id) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_already_awarded'));
  END IF;

  IF v_offer.status NOT IN ('submitted', 'countered')
     OR (v_offer.expires_at IS NOT NULL AND v_offer.expires_at <= now()) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'offer_not_open'));
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.marketplace_awards a
     WHERE a.request_id = v_req.id
       AND a.status = 'pending_acceptance'
       AND a.offer_id <> v_offer.id
  ) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_already_awarded'));
  END IF;

  -- The partner can send another price while this screen is open. A caller that names no version is let through
  -- only the first time.
  IF p_expected_updated_at IS DISTINCT FROM v_offer.updated_at
     AND (p_expected_updated_at IS NOT NULL
          OR EXISTS (SELECT 1 FROM public.marketplace_awards a WHERE a.offer_id = v_offer.id)) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'offer_changed'));
  END IF;

  IF NOT public.marketplace_price_valid_v1(v_offer.pricing) OR NOT public.marketplace_price_valid_v1(p_award_terms) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'amount_invalid'));
  END IF;

  INSERT INTO public.marketplace_awards (
    id,
    request_id,
    offer_id,
    requester_organization_id,
    supplier_organization_id,
    supplier_participant_profile_id,
    status,
    awarded_by_user_id,
    award_reason,
    award_terms,
    expires_at,
    metadata
  )
  VALUES (
    v_award_id,
    v_req.id,
    v_offer.id,
    v_req.requester_organization_id,
    v_offer.supplier_organization_id,
    v_offer.supplier_participant_profile_id,
    'pending_acceptance',
    auth.uid(),
    NULLIF(btrim(COALESCE(p_award_reason, '')), ''),
    COALESCE(p_award_terms, '{}'::jsonb),
    p_expires_at,
    COALESCE(p_metadata, '{}'::jsonb)
  )
  ON CONFLICT (offer_id) DO UPDATE
  SET
    status = 'pending_acceptance',
    awarded_by_user_id = EXCLUDED.awarded_by_user_id,
    award_reason = EXCLUDED.award_reason,
    award_terms = EXCLUDED.award_terms,
    expires_at = EXCLUDED.expires_at,
    metadata = COALESCE(public.marketplace_awards.metadata, '{}'::jsonb)
      || EXCLUDED.metadata,
    award_version = public.marketplace_awards.award_version + 1,
    rejected_at = NULL,
    accepted_at = NULL,
    updated_at = now()
  RETURNING id INTO v_award_id;

  UPDATE public.marketplace_requests
     SET status = 'awarded',
         awarded_offer_id = v_offer.id,
         updated_at = now()
   WHERE id = v_req.id;

  INSERT INTO public.marketplace_contracts (
    award_id,
    request_id,
    requester_organization_id,
    supplier_organization_id,
    supplier_participant_profile_id,
    status,
    ownership_mode_key,
    settlement_mode_key,
    terms,
    metadata
  )
  VALUES (
    v_award_id,
    v_req.id,
    v_req.requester_organization_id,
    v_offer.supplier_organization_id,
    v_offer.supplier_participant_profile_id,
    'pending_acceptance',
    v_req.ownership_mode_key,
    v_req.settlement_mode_key,
    COALESCE(p_award_terms, '{}'::jsonb),
    jsonb_build_object('awarded_offer_id', v_offer.id)
  )
  ON CONFLICT (award_id) DO UPDATE
  SET
    status = 'pending_acceptance',
    terms = EXCLUDED.terms,
    settlement_mode_key = EXCLUDED.settlement_mode_key,
    metadata = (COALESCE(public.marketplace_contracts.metadata, '{}'::jsonb) - 'termination')
      || EXCLUDED.metadata,
    pending_change = NULL,
    activated_at = NULL,
    cancelled_at = NULL,
    updated_at = now();

  PERFORM public.marketplace_append_event_v1(
    v_org_id,
    'marketplace_award',
    v_award_id,
    'award.issued',
    jsonb_build_object('request_id', v_req.id, 'offer_id', v_offer.id)
  );

  RETURN jsonb_build_object('ok', TRUE, 'id', v_award_id, 'status', 'pending_acceptance');
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_award_offer_v1(uuid, text, jsonb, timestamp with time zone, jsonb, timestamp with time zone) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_award_offer_v1(uuid, text, jsonb, timestamp with time zone, jsonb, timestamp with time zone) TO authenticated, service_role;

CREATE FUNCTION api.marketplace_award_offer_v1(p_offer_id uuid, p_award_reason text, p_award_terms jsonb, p_expires_at timestamp with time zone, p_metadata jsonb, p_expected_updated_at timestamp with time zone)
RETURNS jsonb
LANGUAGE sql
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.marketplace_award_offer_v1($1, $2, $3, $4, $5, $6); $function$;
REVOKE ALL ON FUNCTION api.marketplace_award_offer_v1(uuid, text, jsonb, timestamp with time zone, jsonb, timestamp with time zone) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.marketplace_award_offer_v1(uuid, text, jsonb, timestamp with time zone, jsonb, timestamp with time zone) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_award_offer_v1(p_offer_id uuid, p_award_reason text DEFAULT NULL::text, p_award_terms jsonb DEFAULT '{}'::jsonb, p_expires_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_tenant_user_required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_awards.write', 'tenant', v_org_id);

  RETURN public.marketplace_award_offer_v1(
    p_offer_id, p_award_reason, p_award_terms, p_expires_at, p_metadata, NULL::timestamp with time zone
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_award_offer_v1(uuid, text, jsonb, timestamp with time zone, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_award_offer_v1(uuid, text, jsonb, timestamp with time zone, jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_offer_counter_v1(p_offer_id uuid, p_message text DEFAULT NULL::text, p_terms jsonb DEFAULT '{}'::jsonb, p_pricing jsonb DEFAULT '{}'::jsonb, p_expires_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_offer public.marketplace_offers%ROWTYPE;
  v_req public.marketplace_requests%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_tenant_user_required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_requests.write', 'tenant', v_org_id);

  SELECT *
    INTO v_req
    FROM public.marketplace_requests r
   WHERE r.id = (SELECT o.request_id FROM public.marketplace_offers o WHERE o.id = p_offer_id)
     AND r.requester_organization_id = v_org_id
   FOR UPDATE;

  IF v_req.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code',
      CASE WHEN EXISTS (SELECT 1 FROM public.marketplace_offers o WHERE o.id = p_offer_id)
        THEN 'request_not_found' ELSE 'offer_not_found' END));
  END IF;

  SELECT *
    INTO v_offer
    FROM public.marketplace_offers o
   WHERE o.id = p_offer_id
   FOR UPDATE;

  IF v_req.status NOT IN ('published', 'negotiation') THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_not_open'));
  END IF;

  IF public.marketplace_request_committed_v1(v_req.id) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'request_already_awarded'));
  END IF;

  IF v_offer.status NOT IN ('submitted', 'countered')
     OR (v_offer.expires_at IS NOT NULL AND v_offer.expires_at <= now()) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'offer_not_open'));
  END IF;

  IF NOT public.marketplace_price_valid_v1(p_pricing) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'amount_invalid'));
  END IF;

  UPDATE public.marketplace_offers
     SET status = 'countered',
         message = NULLIF(btrim(COALESCE(p_message, '')), ''),
         terms = COALESCE(p_terms, '{}'::jsonb),
         pricing = COALESCE(p_pricing, '{}'::jsonb),
         responded_at = now(),
         expires_at = p_expires_at,
         metadata = COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
         updated_at = now()
   WHERE id = v_offer.id;

  UPDATE public.marketplace_requests
     SET status = 'negotiation',
         updated_at = now()
   WHERE id = v_req.id;

  PERFORM public.marketplace_append_event_v1(
    v_org_id,
    'marketplace_offer',
    v_offer.id,
    'offer.countered',
    jsonb_build_object('request_id', v_req.id)
  );

  RETURN jsonb_build_object('ok', TRUE, 'id', v_offer.id, 'status', 'countered');
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_offer_counter_v1(uuid, text, jsonb, jsonb, timestamp with time zone, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketplace_offer_counter_v1(uuid, text, jsonb, jsonb, timestamp with time zone, jsonb) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_offer_withdraw_v1(p_offer_id uuid, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_offer public.marketplace_offers%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_participant_required' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('marketplace_offers.write', 'tenant', v_org_id);

  -- The request first: every marketplace write takes its locks in this order.
  PERFORM 1
    FROM public.marketplace_requests r
   WHERE r.id = (
     SELECT o.request_id
       FROM public.marketplace_offers o
      WHERE o.id = p_offer_id
        AND o.supplier_organization_id = v_org_id
   )
   FOR UPDATE;

  SELECT *
    INTO v_offer
    FROM public.marketplace_offers o
   WHERE o.id = p_offer_id
     AND o.supplier_organization_id = v_org_id
   FOR UPDATE;

  IF v_offer.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'offer_not_found'));
  END IF;

  IF v_offer.status = 'withdrawn' THEN
    RETURN jsonb_build_object('ok', TRUE, 'id', v_offer.id, 'status', 'withdrawn', 'already_processed', TRUE);
  END IF;

  -- An offer that became a contract ends with the contract, not here.
  IF v_offer.status = 'accepted' THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'offer_not_open'));
  END IF;

  UPDATE public.marketplace_offers
     SET status = 'withdrawn',
         withdrawn_at = now(),
         metadata = COALESCE(metadata, '{}'::jsonb)
           || jsonb_build_object('withdraw_reason', NULLIF(btrim(COALESCE(p_reason, '')), '')),
         updated_at = now()
   WHERE id = v_offer.id;

  PERFORM public.marketplace_append_event_v1(
    v_org_id,
    'marketplace_offer',
    v_offer.id,
    'offer.withdrawn',
    jsonb_build_object('reason', NULLIF(btrim(COALESCE(p_reason, '')), ''))
  );

  RETURN jsonb_build_object('ok', TRUE, 'id', v_offer.id, 'status', 'withdrawn');
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_offer_withdraw_v1(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_offer_withdraw_v1(uuid, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_work_package_materialize_v1(p_work_package_id uuid DEFAULT NULL::uuid, p_award_id uuid DEFAULT NULL::uuid, p_execution_ref jsonb DEFAULT '{}'::jsonb, p_summary jsonb DEFAULT '{}'::jsonb, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
  v_wp public.marketplace_work_packages%ROWTYPE;
  v_materializer JSONB := '{}'::jsonb;
  v_execution_target TEXT := 'manual';
  v_materialization_state TEXT := 'manual';
  v_wp_status TEXT := 'materialized';
  v_request_status TEXT := 'materialized';
BEGIN
  IF auth.uid() IS NULL OR v_org_id IS NULL THEN
    RAISE EXCEPTION 'authenticated_tenant_user_required' USING ERRCODE = '42501';
  END IF;

  IF NOT public.user_has_resource_capability_v1('marketplace_work_packages', 'write')
     AND NOT public.user_has_resource_capability_v1('marketplace_awards', 'write') THEN
    RAISE EXCEPTION 'marketplace_work_packages.write capability required' USING ERRCODE = '42501';
  END IF;

  -- The request first: every marketplace write takes its locks in this order.
  PERFORM 1
    FROM public.marketplace_requests r
   WHERE r.id = (
     SELECT wp.request_id
       FROM public.marketplace_work_packages wp
      WHERE ((p_work_package_id IS NOT NULL AND wp.id = p_work_package_id)
          OR (p_award_id IS NOT NULL AND wp.award_id = p_award_id))
        AND (wp.requester_organization_id = v_org_id OR wp.supplier_organization_id = v_org_id)
      LIMIT 1
   )
   FOR UPDATE;

  SELECT *
    INTO v_wp
    FROM public.marketplace_work_packages wp
   WHERE (
         (p_work_package_id IS NOT NULL AND wp.id = p_work_package_id)
      OR (p_award_id IS NOT NULL AND wp.award_id = p_award_id)
   )
     AND (wp.requester_organization_id = v_org_id OR wp.supplier_organization_id = v_org_id)
   FOR UPDATE;

  IF v_wp.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'work_package_not_found'));
  END IF;

  -- Finished, settled or ended work is never started again.
  IF v_wp.status NOT IN ('pending_acceptance', 'ready', 'materialized', 'executing', 'in_execution') THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'work_package_not_open'));
  END IF;

  v_materializer := public.marketplace_materializer_config_v1(v_wp.materializer_key);
  v_execution_target := COALESCE(NULLIF(v_materializer->>'execution_target', ''), 'manual');

  IF v_execution_target = 'manual' THEN
    v_materialization_state := 'manual';
    v_wp_status := 'materialized';
    v_request_status := 'materialized';
  ELSE
    v_materialization_state := 'materialized';
    v_wp_status := 'executing';
    v_request_status := 'executing';
  END IF;

  UPDATE public.marketplace_work_packages
     SET materialization_state = v_materialization_state,
         status = v_wp_status,
         summary = COALESCE(summary, '{}'::jsonb) || COALESCE(p_summary, '{}'::jsonb),
         execution_ref = COALESCE(execution_ref, '{}'::jsonb)
           || COALESCE(p_execution_ref, '{}'::jsonb)
           || jsonb_build_object('execution_target', v_execution_target),
         metadata = COALESCE(metadata, '{}'::jsonb) || COALESCE(p_metadata, '{}'::jsonb),
         materialized_at = now(),
         updated_at = now()
   WHERE id = v_wp.id;

  UPDATE public.marketplace_awards
     SET status = 'materialized',
         updated_at = now()
   WHERE id = v_wp.award_id;

  UPDATE public.marketplace_contracts
     SET status = CASE WHEN v_wp_status = 'executing' THEN 'executing' ELSE 'materialized' END,
         updated_at = now()
   WHERE id = v_wp.contract_id;

  UPDATE public.marketplace_requests
     SET status = v_request_status,
         updated_at = now()
   WHERE id = v_wp.request_id;

  PERFORM public.marketplace_append_event_v1(
    v_wp.requester_organization_id,
    'marketplace_work_package',
    v_wp.id,
    'work_package.materialized',
    jsonb_build_object('execution_target', v_execution_target)
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'id', v_wp.id,
    'status', v_wp_status,
    'materialization_state', v_materialization_state,
    'execution_target', v_execution_target
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.marketplace_work_package_materialize_v1(uuid, uuid, jsonb, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.marketplace_work_package_materialize_v1(uuid, uuid, jsonb, jsonb, jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.marketplace_can_read_request_v1(p_request_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT COALESCE((
    SELECT
      public.is_platform_user()
      OR public.marketplace_org_match_v1(r.requester_organization_id)
      -- The partner whose contract started keeps the request it worked on, whatever its status is now.
      OR EXISTS (
        SELECT 1
          FROM public.marketplace_contracts c
         WHERE c.request_id = r.id
           AND c.supplier_organization_id = public.current_user_org_id()
           AND c.activated_at IS NOT NULL
      )
      OR (
        COALESCE(r.status, '') IN (
          'published',
          'negotiation',
          'award_pending_acceptance',
          'awarded',
          'provider_accepted',
          'materialized',
          'executing',
          'in_execution',
          'completed'
        )
        AND public.marketplace_current_org_has_approved_participant_v1()
        AND (
          COALESCE(r.release_state, 'private_pool') <> 'private_pool'
          OR public.marketplace_private_pool_contains_v1(
            COALESCE(r.private_pool, '[]'::jsonb),
            public.current_user_org_id()
          )
        )
      )
    FROM public.marketplace_requests r
   WHERE r.id = p_request_id
   LIMIT 1
  ), FALSE);
$function$;
REVOKE ALL ON FUNCTION public.marketplace_can_read_request_v1(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.marketplace_can_read_request_v1(uuid) TO anon, authenticated, service_role;

COMMIT;
