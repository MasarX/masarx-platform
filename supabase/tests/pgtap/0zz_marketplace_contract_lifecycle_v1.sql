-- Who may join, withdraw an award, change or end a contract, and what each refusal says.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT ok(NOT has_function_privilege('anon', signature, 'EXECUTE') AND has_function_privilege('authenticated', signature, 'EXECUTE'),
  signature || ' is for signed-in callers only')
FROM unnest(ARRAY['public', 'api']) AS s(name), LATERAL unnest(ARRAY[
  s.name || '.marketplace_award_withdraw_v1(uuid,text,jsonb)',
  s.name || '.marketplace_contract_terminate_v1(uuid,text,jsonb)',
  s.name || '.marketplace_contract_change_propose_v1(uuid,numeric,text,text)',
  s.name || '.marketplace_contract_change_respond_v1(uuid,uuid,text)'
]) AS signature;

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', p_user::text, true),
         set_config('request.jwt.claim.role', 'authenticated', true),
         set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;
-- The way screens award and answer: with the version they read.
CREATE FUNCTION pg_temp.award(p_offer uuid) RETURNS jsonb LANGUAGE sql AS $$
  SELECT api.marketplace_award_offer_v1(p_offer, NULL, '{}', NULL, '{}', (SELECT o.updated_at FROM api.marketplace_offers o WHERE o.id = p_offer));
$$;
CREATE FUNCTION pg_temp.answer(p_award uuid, p_decision text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT api.marketplace_award_respond_v1(a.id, p_decision, '{}', a.award_version, o.updated_at)
    FROM api.marketplace_awards a JOIN api.marketplace_offers o ON o.id = a.offer_id WHERE a.id = p_award;
$$;
CREATE FUNCTION pg_temp.code(p_result jsonb) RETURNS text LANGUAGE sql AS $$ SELECT p_result#>>'{error,code}' $$;

CREATE FUNCTION pg_temp.lifecycle() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  buyer uuid := gen_random_uuid();
  partner uuid := gen_random_uuid();
  outsider uuid := gen_random_uuid();
  buyer_user uuid := gen_random_uuid();
  partner_user uuid := gen_random_uuid();
  outsider_user uuid := gen_random_uuid();
  limited_user uuid := gen_random_uuid();
  partner_profile uuid;
  request uuid := gen_random_uuid();
  offer uuid;
  award uuid;
  contract uuid;
  work uuid;
  change uuid;
  item record;
  before jsonb;
  result jsonb;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, label, 'market-lifecycle-' || id
    FROM (VALUES (buyer, 'Lifecycle Buyer'), (partner, 'Lifecycle Partner'), (outsider, 'Lifecycle Outsider')) AS o(id, label);
  INSERT INTO auth.users (id, email)
  SELECT id, id || '@example.test' FROM unnest(ARRAY[buyer_user, partner_user, outsider_user, limited_user]) AS id
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, org, id || '@example.test', 'Lifecycle user', kind, 'active', 'tenant'
    FROM (VALUES (buyer_user, buyer, 'ops_admin'), (partner_user, partner, 'ops_admin'), (outsider_user, outsider, 'ops_admin'),
                 (limited_user, buyer, 'finance_viewer')) AS u(id, org, kind)
  ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_type = EXCLUDED.user_type,
    status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;

  -- Joining.
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(limited_user);
  RETURN NEXT throws_ok('SELECT api.marketplace_provider_opt_in_v1()', '42501', NULL, 'joining needs the capability');
  PERFORM pg_temp.act_as(partner_user);
  result := api.marketplace_provider_opt_in_v1('Partner Co', '{}', '["van"]');
  partner_profile := (result->>'participant_profile_id')::uuid;
  RETURN NEXT ok(result->>'status' = 'approved' AND NOT result ? 'already_processed', 'an organization without a profile joins');
  RESET ROLE;
  FOR item IN SELECT * FROM (VALUES
    ('suspended', 'approved', 'participant_suspended'), ('approved', 'suspended', 'participant_suspended'),
    ('rejected', 'approved', 'participant_rejected'), ('approved', 'rejected', 'participant_rejected'),
    ('pending', 'pending', 'participant_not_approved'), ('approved', 'expired', 'participant_not_approved')
  ) AS s(status, compliance, code) LOOP
    UPDATE public.marketplace_participant_profiles SET status = item.status, compliance_state = item.compliance WHERE id = partner_profile;
    SELECT to_jsonb(p) INTO before FROM public.marketplace_participant_profiles p WHERE p.id = partner_profile;
    SET LOCAL ROLE authenticated;
    RETURN NEXT is(pg_temp.code(api.marketplace_provider_opt_in_v1('Again', '{"x":1}', '["truck"]')), item.code,
      format('joining again is refused when %s and %s', item.status, item.compliance));
    RESET ROLE;
    RETURN NEXT is((SELECT to_jsonb(p) FROM public.marketplace_participant_profiles p WHERE p.id = partner_profile), before,
      format('the profile stays as it was: %s and %s', item.status, item.compliance));
  END LOOP;
  UPDATE public.marketplace_participant_profiles SET status = 'approved', compliance_state = 'approved', last_verified_at = '2026-01-01' WHERE id = partner_profile;
  SELECT to_jsonb(p) INTO before FROM public.marketplace_participant_profiles p WHERE p.id = partner_profile;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(api.marketplace_provider_opt_in_v1('Again', '{"x":1}', '["truck"]')->>'already_processed', 'true', 'an approved partner has already joined');
  RESET ROLE;
  RETURN NEXT is((SELECT to_jsonb(p) FROM public.marketplace_participant_profiles p WHERE p.id = partner_profile), before, 'joining twice changes nothing');
  RETURN NEXT is((SELECT jsonb_agg(c.capability_key) FROM public.marketplace_participant_capabilities c WHERE c.participant_profile_id = partner_profile),
    '["van"]'::jsonb, 'joining twice adds no approved capability');

  -- A request to join that still waits.
  INSERT INTO public.marketplace_participant_requests (requested_participant_type_key, requested_organization_id, email, full_name, organization_name, status, ip_hash)
  VALUES ('provider_tenant', outsider, 'join@example.test', 'Join', 'Lifecycle Outsider', 'pending', 'private-hash');
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(outsider_user);
  result := api.marketplace_provider_workboard_v1(false);
  RETURN NEXT is(result#>>'{join_request,status}', 'pending', 'a waiting request to join is still known after a reload');
  RETURN NEXT ok(position('private-hash' IN result::text) = 0, 'the board shows no review details');
  RESET ROLE;
  PERFORM public.upsert_settings_value_v1('marketplace_policy', 'tenant', outsider,
    public.marketplace_policy_v1('{}') || '{"provider_tenant_opt_in_requires_review":true}', 'test:marketplace_contract_lifecycle', 1, 'Review partners');
  SET LOCAL ROLE authenticated;
  RETURN NEXT ok(api.marketplace_provider_opt_in_v1('Outsider Co')->>'request_id' = result#>>'{join_request,id}', 'asking again returns the waiting request');
  RESET ROLE;
  RETURN NEXT is((SELECT count(*)::int FROM public.marketplace_participant_profiles p WHERE p.organization_id = outsider), 0, 'waiting for a review makes no profile');
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(partner_user);
  RETURN NEXT is(api.marketplace_provider_workboard_v1(false)->'join_request', 'null'::jsonb, 'another organization does not see it');
  RESET ROLE;

  -- An awarded request.
  INSERT INTO public.marketplace_requests (id, requester_organization_id, request_kind_key, status, release_state, title, private_pool)
  VALUES (request, buyer, 'capacity_block', 'published', 'private_pool', 'Lifecycle', jsonb_build_array(partner));
  INSERT INTO public.marketplace_offers (request_id, supplier_participant_profile_id, supplier_organization_id, status, pricing)
  VALUES (request, partner_profile, partner, 'submitted', '{"amount":100,"currency":"SAR"}') RETURNING id INTO offer;
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(buyer_user);
  award := (api.marketplace_award_offer_v1(offer)->>'id')::uuid;

  -- Withdrawing the award.
  RETURN NEXT is(pg_temp.code(api.marketplace_award_withdraw_v1(award, '  ')), 'reason_required', 'taking an award back needs a reason');
  PERFORM pg_temp.act_as(limited_user);
  RETURN NEXT throws_ok(format('SELECT api.marketplace_award_withdraw_v1(%L, %L)', award, 'x'), '42501', NULL, 'taking an award back needs the capability');
  PERFORM pg_temp.act_as(partner_user);
  RETURN NEXT is(pg_temp.code(api.marketplace_award_withdraw_v1(award, 'x')), 'award_not_found', 'the partner does not take back an award it received');
  PERFORM pg_temp.act_as(outsider_user);
  RETURN NEXT is(pg_temp.code(api.marketplace_award_withdraw_v1(award, 'x')), 'award_not_found', 'another company does not either');
  PERFORM pg_temp.act_as(buyer_user);
  RETURN NEXT is(api.marketplace_award_withdraw_v1(award, 'Plans changed')->>'status', 'revoked', 'the requester takes the award back');
  RETURN NEXT is(api.marketplace_award_withdraw_v1(award, 'Plans changed')->>'already_processed', 'true', 'doing it twice changes nothing');
  RETURN NEXT is((SELECT c.status FROM api.marketplace_contracts c WHERE c.award_id = award), 'cancelled', 'its contract is cancelled');
  RETURN NEXT is((SELECT r.status FROM api.marketplace_requests r WHERE r.id = request), 'negotiation', 'the request collects offers again');
  RESET ROLE;
  RETURN NEXT is((SELECT count(*)::int FROM public.marketplace_events e WHERE e.resource_id = award AND e.event_type = 'award.withdrawn'
    AND e.organization_id IN (buyer, partner) AND e.payload->>'reason' = 'Plans changed'), 2, 'both sides get the event with the reason');
  RETURN NEXT is((SELECT count(*)::int FROM public.decision_log d WHERE d.resource_id = award AND d.decision_point = 'award.withdraw'), 1, 'one decision is kept');

  -- Offers that ended are not awarded or answered.
  FOR item IN SELECT * FROM unnest(ARRAY['withdrawn', 'rejected', 'expired']) AS s(status) LOOP
    UPDATE public.marketplace_offers SET status = item.status WHERE id = offer;
    SET LOCAL ROLE authenticated;
    RETURN NEXT is(pg_temp.code(api.marketplace_award_offer_v1(offer)), 'offer_not_open', 'an offer is not awarded when ' || item.status);
    RETURN NEXT is(pg_temp.code(api.marketplace_offer_counter_v1(offer)), 'offer_not_open', 'an offer is not countered when ' || item.status);
    RESET ROLE;
  END LOOP;
  UPDATE public.marketplace_offers SET status = 'submitted', expires_at = now() - interval '1 minute' WHERE id = offer;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(pg_temp.code(api.marketplace_award_offer_v1(offer)), 'offer_not_open', 'an offer is not awarded after its end');
  RESET ROLE;
  UPDATE public.marketplace_offers SET expires_at = NULL WHERE id = offer;

  -- Start the contract. The same offer again needs the version on screen.
  SET LOCAL ROLE authenticated;
  award := (pg_temp.award(offer)->>'id')::uuid;
  SELECT c.id INTO contract FROM api.marketplace_contracts c WHERE c.award_id = award;
  RETURN NEXT is(pg_temp.code(api.marketplace_contract_terminate_v1(contract, 'x')), 'contract_not_active', 'a contract nobody accepted yet is not ended');
  RETURN NEXT is(pg_temp.code(api.marketplace_contract_change_propose_v1(contract, 10, NULL, 'x')), 'contract_not_active', 'nor changed');
  PERFORM pg_temp.act_as(partner_user);
  work := (pg_temp.answer(award, 'approve')->>'work_package_id')::uuid;
  RETURN NEXT is(pg_temp.code(api.marketplace_offer_withdraw_v1(offer, 'x')), 'offer_not_open', 'an accepted offer is not withdrawn');
  PERFORM pg_temp.act_as(buyer_user);
  RETURN NEXT is(pg_temp.code(api.marketplace_award_withdraw_v1(award, 'x')), 'award_not_pending', 'an accepted award is not taken back');

  -- Asking for a change.
  RETURN NEXT is(pg_temp.code(api.marketplace_contract_change_propose_v1(contract, 90, NULL, NULL)), 'reason_required', 'a change needs a reason');
  RETURN NEXT is(pg_temp.code(api.marketplace_contract_change_propose_v1(contract, NULL, ' ', 'x')), 'change_empty', 'a change needs something to change');
  FOR item IN SELECT * FROM unnest(ARRAY[0, -5, 'NaN', 'Infinity']::numeric[]) AS a(amount) LOOP
    RETURN NEXT is(pg_temp.code(api.marketplace_contract_change_propose_v1(contract, item.amount, NULL, 'x')), 'amount_invalid', 'a price is refused: ' || item.amount);
  END LOOP;
  PERFORM pg_temp.act_as(outsider_user);
  RETURN NEXT is(pg_temp.code(api.marketplace_contract_change_propose_v1(contract, 90, NULL, 'x')), 'contract_not_found', 'another company asks for nothing');
  PERFORM pg_temp.act_as(limited_user);
  RETURN NEXT throws_ok(format('SELECT api.marketplace_contract_change_propose_v1(%L, 90, NULL, %L)', contract, 'x'), '42501', NULL, 'asking needs the capability');
  PERFORM pg_temp.act_as(partner_user);
  change := (api.marketplace_contract_change_propose_v1(contract, 90, NULL, 'Fewer stops')#>>'{pending_change,id}')::uuid;
  RETURN NEXT ok(change IS NOT NULL, 'the partner asks for a change');
  RETURN NEXT is(api.marketplace_contract_change_propose_v1(contract, 90, NULL, 'Fewer stops')#>>'{pending_change,id}', change::text, 'the same ask again is the same change');
  RETURN NEXT is(pg_temp.code(api.marketplace_contract_change_propose_v1(contract, 80, NULL, 'x')), 'change_already_pending', 'one change waits at a time');

  -- Answering it.
  RETURN NEXT is(pg_temp.code(api.marketplace_contract_change_respond_v1(contract, change, 'approve')), 'change_not_yours_to_answer', 'nobody agrees with itself');
  PERFORM pg_temp.act_as(buyer_user);
  RETURN NEXT is(pg_temp.code(api.marketplace_contract_change_respond_v1(contract, change, 'withdraw')), 'change_not_yours_to_answer', 'the other side does not take it back');
  RETURN NEXT is(pg_temp.code(api.marketplace_contract_change_respond_v1(contract, gen_random_uuid(), 'approve')), 'change_not_pending', 'an answer names the change it read');
  RETURN NEXT is(pg_temp.code(api.marketplace_contract_change_respond_v1(contract, change, 'yes')), 'invalid_decision', 'an unknown answer is refused');
  PERFORM pg_temp.act_as(outsider_user);
  RETURN NEXT is(pg_temp.code(api.marketplace_contract_change_respond_v1(contract, change, 'approve')), 'contract_not_found', 'another company answers nothing');
  PERFORM pg_temp.act_as(limited_user);
  RETURN NEXT throws_ok(format('SELECT api.marketplace_contract_change_respond_v1(%L, %L, %L)', contract, change, 'approve'), '42501', NULL, 'answering needs the capability');
  PERFORM pg_temp.act_as(buyer_user);
  RETURN NEXT is(api.marketplace_contract_change_respond_v1(contract, change, 'reject')->>'status', 'rejected', 'the other side declines');
  RETURN NEXT is((SELECT (o.pricing->>'amount')::numeric FROM api.marketplace_offers o WHERE o.id = offer), 100::numeric, 'a declined change changes no price');
  change := (api.marketplace_contract_change_propose_v1(contract, 95, 'Call first', 'Less work')#>>'{pending_change,id}')::uuid;
  RETURN NEXT is(api.marketplace_contract_change_respond_v1(contract, change, 'withdraw')->>'status', 'withdrawn', 'the one that asked takes it back');
  change := (api.marketplace_contract_change_propose_v1(contract, 95, 'Call first', 'Less work')#>>'{pending_change,id}')::uuid;

  -- One company cannot write a change in the other one's name through another write.
  RESET ROLE;
  UPDATE public.marketplace_requests SET materializer_key = 'manual_bridge' WHERE id = request;
  SET LOCAL ROLE authenticated;
  PERFORM api.marketplace_work_package_materialize_v1(work, NULL, '{}', '{}', jsonb_build_object('pending_change', jsonb_build_object('amount', 1)));
  RETURN NEXT is(api.marketplace_contract_room_v1(contract)#>>'{contract,pending_change,id}', change::text, 'caller metadata never becomes a change');

  -- Ending the contract.
  RETURN NEXT is(pg_temp.code(api.marketplace_contract_terminate_v1(contract, NULL)), 'reason_required', 'ending a contract needs a reason');
  PERFORM pg_temp.act_as(outsider_user);
  RETURN NEXT is(pg_temp.code(api.marketplace_contract_terminate_v1(contract, 'x')), 'contract_not_found', 'another company does not end it');
  PERFORM pg_temp.act_as(limited_user);
  RETURN NEXT throws_ok(format('SELECT api.marketplace_contract_terminate_v1(%L, %L)', contract, 'x'), '42501', NULL, 'ending needs the capability');
  PERFORM pg_temp.act_as(partner_user);
  RETURN NEXT is(api.marketplace_contract_terminate_v1(contract, 'No vans left')->>'status', 'terminated', 'the partner ends the contract');
  RETURN NEXT is(api.marketplace_contract_terminate_v1(contract, 'No vans left')->>'already_processed', 'true', 'ending twice changes nothing');
  RETURN NEXT is(pg_temp.code(api.marketplace_work_package_complete_v1(work)), 'work_package_not_completable', 'ended work is not finished');
  RETURN NEXT is(pg_temp.code(api.marketplace_work_package_materialize_v1(work)), 'work_package_not_open', 'ended work is not started again');
  RETURN NEXT is(pg_temp.code(api.marketplace_settlement_finalize_v1(work, contract)) IS NOT NULL, true, 'ended work is not paid');
  RETURN NEXT is(pg_temp.code(api.marketplace_contract_change_respond_v1(contract, change, 'approve')), 'change_not_pending', 'the open change ends with the contract');
  PERFORM pg_temp.act_as(buyer_user);
  result := api.marketplace_contract_room_v1(contract);
  RETURN NEXT is(jsonb_build_array(result#>'{contract,status}', result#>'{award,status}', result#>'{request,status}', result#>'{work_packages,0,status}',
      result#>'{contract,metadata,termination,reason}', result#>'{contract,metadata,termination,by_organization_id}'),
    jsonb_build_array('terminated', 'cancelled', 'cancelled', 'cancelled', 'No vans left', partner), 'the other side reads who ended it and why');
  RETURN NEXT is(api.marketplace_request_reopen_v1(request)->>'status', 'published', 'the requester opens the request again');
  RETURN NEXT is(pg_temp.code(api.marketplace_award_offer_v1(offer)), 'offer_not_open', 'the old offer needs a new answer from the partner');
  PERFORM pg_temp.act_as(partner_user);
  PERFORM api.marketplace_offer_submit_v1(request, NULL, '{}', '{"amount":110,"currency":"SAR"}');
  PERFORM pg_temp.act_as(buyer_user);
  award := (pg_temp.award(offer)->>'id')::uuid;
  PERFORM pg_temp.act_as(partner_user);
  RETURN NEXT is(pg_temp.answer(award, 'approve')->>'status', 'accepted', 'a new offer can be awarded and accepted again');
  RETURN NEXT ok(NOT api.marketplace_contract_room_v1(contract)#>'{contract,metadata}' ? 'termination', 'the new contract does not carry the old ending');
  RESET ROLE;
END;
$test$;
SELECT * FROM pg_temp.lifecycle();

-- The price hint.
CREATE FUNCTION pg_temp.prices() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  buyer uuid := gen_random_uuid();
  other uuid := gen_random_uuid();
  buyer_user uuid := gen_random_uuid();
  other_user uuid := gen_random_uuid();
  request uuid := gen_random_uuid();
  seen jsonb;
  item record;
  supplier uuid;
  partner_profile uuid;
BEGIN
  INSERT INTO public.organizations (id, name, slug) VALUES (buyer, 'Price Buyer', 'price-' || buyer), (other, 'Price Other', 'price-' || other);
  INSERT INTO auth.users (id, email) SELECT id, id || '@example.test' FROM unnest(ARRAY[buyer_user, other_user]) AS id ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, org, id || '@example.test', 'Price user', 'ops_admin', 'active', 'tenant' FROM (VALUES (buyer_user, buyer), (other_user, other)) AS u(id, org)
  ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_type = EXCLUDED.user_type,
    status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;
  UPDATE public.marketplace_offers SET status = 'expired';
  INSERT INTO public.marketplace_requests (id, requester_organization_id, request_kind_key, status, title) VALUES (request, buyer, 'capacity_block', 'published', 'Prices');

  FOR item IN SELECT * FROM (VALUES
    (1, '{"amount":100,"currency":"SAR"}'::jsonb), (2, '{"total_amount":"200","currency":"sar"}'), (3, '{"amount":900,"currency":"USD"}'),
    (4, '{"amount":7,"currency":"SAR","rate_basis":"shipment"}'), (5, '{"amount":"soon","currency":"SAR"}'), (6, '{"amount":300,"total_amount":999}'),
    (7, '{"amount":150,"currency":"SAR"}'), (8, '{"amount":250,"currency":"SAR"}')
  ) AS p(n, pricing) LOOP
    supplier := gen_random_uuid();
    INSERT INTO public.organizations (id, name, slug) VALUES (supplier, 'Price ' || item.n, 'price-' || supplier);
    INSERT INTO public.marketplace_participant_profiles (organization_id, participant_type_key, display_name, status, compliance_state)
    VALUES (supplier, 'provider_tenant', 'Price ' || item.n, 'approved', 'approved') RETURNING id INTO partner_profile;
    INSERT INTO public.marketplace_offers (request_id, supplier_participant_profile_id, supplier_organization_id, status, pricing)
    VALUES (request, partner_profile, supplier, 'submitted', item.pricing);
    IF item.n = 2 THEN
      SET LOCAL ROLE authenticated;
      PERFORM pg_temp.act_as(buyer_user);
      seen := api.marketplace_pricing_suggestion_v1('capacity_block')->'observations';
      RETURN NEXT is(seen, '{"offer_count":2,"average_total_amount":150.00,"currency":"SAR","rate_basis":null}'::jsonb, 'the requester reads the average of its own offers, both price names');
      PERFORM pg_temp.act_as(other_user);
      seen := api.marketplace_pricing_suggestion_v1('capacity_block')->'observations';
      RETURN NEXT is((seen->>'offer_count')::int, 0, 'another company learns nothing from two suppliers');
      RESET ROLE;
    END IF;
  END LOOP;

  SET LOCAL ROLE authenticated;
  seen := api.marketplace_pricing_suggestion_v1('capacity_block')->'observations';
  RETURN NEXT is(seen, '{"offer_count":5,"average_total_amount":200.00,"currency":"SAR","rate_basis":null}'::jsonb,
    'five offers make an average, in one currency and for one unit');
  PERFORM pg_temp.act_as(buyer_user);
  seen := api.marketplace_pricing_suggestion_v1('capacity_block', '{}', '{"currency":"usd"}')->'observations';
  RETURN NEXT is(seen, '{"offer_count":1,"average_total_amount":900.00,"currency":"USD","rate_basis":null}'::jsonb, 'another currency is asked for by name');
  seen := api.marketplace_pricing_suggestion_v1('capacity_block', '{}', '{"currency":"EUR"}')->'observations';
  RETURN NEXT ok(seen->>'offer_count' = '0' AND seen->>'average_total_amount' IS NULL, 'a currency nobody used has no average');
  RESET ROLE;
END;
$test$;
SELECT * FROM pg_temp.prices();
SELECT * FROM finish();
ROLLBACK;
