-- One marketplace job from start to end, as real roles through the api schema only: a company asks, a partner
-- joins and offers, they agree on a price, the work is done, paid, disputed and paid back.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', p_user::text, true),
         set_config('request.jwt.claim.role', 'authenticated', true),
         set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;

CREATE FUNCTION pg_temp.journey() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  buyer uuid := gen_random_uuid();
  partner uuid := gen_random_uuid();
  outsider uuid := gen_random_uuid();
  buyer_user uuid := gen_random_uuid();
  partner_user uuid := gen_random_uuid();
  outsider_user uuid := gen_random_uuid();
  platform_user uuid := gen_random_uuid();
  reader_user uuid := gen_random_uuid();
  request uuid;
  offer uuid;
  award uuid;
  contract uuid;
  work uuid;
  dispute uuid;
  result jsonb;
  item record;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, label, 'market-journey-' || id
    FROM (VALUES (buyer, 'Journey Buyer'), (partner, 'Journey Partner'), (outsider, 'Journey Outsider')) AS o(id, label);
  INSERT INTO auth.users (id, email)
  SELECT id, id || '@example.test' FROM unnest(ARRAY[buyer_user, partner_user, outsider_user, platform_user, reader_user]) AS id
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, org, id || '@example.test', 'Journey user', kind, 'active', scope
    FROM (VALUES (buyer_user, buyer, 'ops_admin', 'tenant'), (partner_user, partner, 'ops_admin', 'tenant'),
                 (outsider_user, outsider, 'ops_admin', 'tenant'),
                 (reader_user, partner, 'account_manager', 'tenant'), (platform_user, outsider, 'super_admin', 'platform')) AS u(id, org, kind, scope)
  ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_type = EXCLUDED.user_type,
    status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;

  SET LOCAL ROLE authenticated;

  -- The partner joins.
  PERFORM pg_temp.act_as(partner_user);
  result := api.marketplace_provider_opt_in_v1('Journey Partner Co', '{}', '["same_day_capacity"]');
  RETURN NEXT is(result->>'status', 'approved', 'the partner joins the marketplace');

  -- Request and post.
  PERFORM pg_temp.act_as(buyer_user);
  result := api.marketplace_request_create_v1('capacity_block', 'Ten vans for Riyadh', 'Tomorrow morning',
    '{"service_date":"2027-01-05","shipment_count":40}', '[]', jsonb_build_array(partner), now() + interval '2 days');
  request := (result->>'id')::uuid;
  RETURN NEXT is(result->>'ok', 'true', 'the requester saves a request');
  RETURN NEXT is(api.marketplace_request_publish_v1(request, 'private_pool')->>'status', 'published', 'the requester posts it');

  -- Offer.
  PERFORM pg_temp.act_as(partner_user);
  RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(api.marketplace_provider_workboard_v1(false)->'visible_requests') r
    WHERE r->>'id' = request::text), 'the partner sees the request on its board');
  result := api.marketplace_offer_submit_v1(request, 'We can do it', '{"notes":"Four hour block"}',
    '{"amount":500,"currency":"SAR","rate_basis":"fixed"}');
  offer := (result->>'id')::uuid;
  RETURN NEXT is(result->>'status', 'submitted', 'the partner sends an offer');

  -- Counter.
  PERFORM pg_temp.act_as(buyer_user);
  RETURN NEXT is(api.marketplace_offer_counter_v1(offer, 'Can you do 450?', '{"notes":"Four hour block"}',
    '{"amount":450,"currency":"SAR","rate_basis":"fixed"}')->>'status', 'countered', 'the requester answers with another price');
  PERFORM pg_temp.act_as(partner_user);
  RETURN NEXT is(api.marketplace_offer_submit_v1(request, 'Agreed', '{"notes":"Four hour block"}',
    '{"amount":450,"currency":"SAR","rate_basis":"fixed"}')->>'id', offer::text, 'the partner agrees on the same offer');

  -- Award, take back, award again.
  PERFORM pg_temp.act_as(buyer_user);
  award := (api.marketplace_award_offer_v1(offer, 'Best fit', '{"notes":"Four hour block"}')->>'id')::uuid;
  RETURN NEXT ok(award IS NOT NULL, 'the requester awards the offer');
  RETURN NEXT is(api.marketplace_award_withdraw_v1(award, 'Wrong date')->>'request_status', 'negotiation',
    'taking the award back returns the request to its offers');
  PERFORM pg_temp.act_as(partner_user);
  RETURN NEXT is(api.marketplace_award_respond_v1(award, 'approve')#>>'{error,code}', 'award_not_pending',
    'the partner cannot accept an award that was taken back');
  PERFORM pg_temp.act_as(buyer_user);
  RETURN NEXT is(api.marketplace_award_offer_v1(offer, 'Right date now', '{"notes":"Four hour block"}', NULL, '{}',
      (SELECT o.updated_at FROM api.marketplace_offers o WHERE o.id = offer))->>'id', award::text,
    'the same offer can be awarded again');

  -- Accept: this makes the contract and the work.
  PERFORM pg_temp.act_as(partner_user);
  result := api.marketplace_award_respond_v1(award, 'approve', '{}', 2, (SELECT o.updated_at FROM api.marketplace_offers o WHERE o.id = offer));
  contract := (result->>'contract_id')::uuid;
  work := (result->>'work_package_id')::uuid;
  RETURN NEXT ok(contract IS NOT NULL AND work IS NOT NULL, 'accepting makes a contract and its work');
  result := api.marketplace_contract_room_v1(contract);
  RETURN NEXT ok(result#>>'{contract,status}' IN ('active', 'materialized', 'executing'), 'the contract runs');

  -- Agree on another price while the work runs.
  result := api.marketplace_contract_change_propose_v1(contract, 480, 'Two more stops', 'The route grew');
  RETURN NEXT is(result#>>'{pending_change,amount}', '480', 'the partner asks for another price');
  PERFORM pg_temp.act_as(buyer_user);
  RETURN NEXT is(api.marketplace_contract_change_respond_v1(contract,
    (api.marketplace_contract_room_v1(contract)#>>'{contract,pending_change,id}')::uuid, 'approve')->>'status', 'accepted',
    'the requester agrees');
  result := api.marketplace_contract_room_v1(contract);
  RETURN NEXT is(result#>'{offer,pricing}', '{"amount":480,"currency":"SAR","rate_basis":"fixed"}'::jsonb, 'the agreed price is on the contract');
  RETURN NEXT is(result#>>'{contract,terms,notes}', 'Two more stops', 'the agreed notes are on the contract');

  -- Finish and settle.
  PERFORM pg_temp.act_as(partner_user);
  result := api.marketplace_work_package_complete_v1(work, '{"note":"Done","proof_quality":1}');
  RETURN NEXT ok(result->>'ok' = 'true' AND result->>'status' IN ('completed', 'settled'), 'the partner finishes the work');
  RETURN NEXT is(api.marketplace_work_package_materialize_v1(work)#>>'{error,code}', 'work_package_not_open', 'finished work is not started again');
  RETURN NEXT is(api.marketplace_contract_terminate_v1(contract, 'Too late')#>>'{error,code}', 'contract_not_active', 'a finished contract is not ended');
  PERFORM pg_temp.act_as(buyer_user);
  result := api.marketplace_settlement_finalize_v1(work, contract);
  RETURN NEXT is(result->>'status', 'settled', 'the work is settled');
  result := api.marketplace_settlement_workspace_v1(contract, work);
  RETURN NEXT is((SELECT jsonb_object_agg(e->>'direction', (e->>'amount')::numeric) FROM jsonb_array_elements(result->'finance_events') e
    WHERE e->>'organization_id' IN (buyer::text, partner::text)), '{"debit":480,"credit":480}'::jsonb,
    'both ledgers hold the changed price');
  PERFORM pg_temp.act_as(partner_user);
  RETURN NEXT is(api.marketplace_request_workspace_v1(request)#>>'{request,status}', 'settled', 'the partner still opens the settled request');

  -- Dispute, decision, reversal.
  PERFORM pg_temp.act_as(buyer_user);
  dispute := (api.marketplace_dispute_open_v1(contract, work, 'Two stops were missed', 'No proof for them', 'general', '{}', 'journey')->>'id')::uuid;
  RETURN NEXT ok(dispute IS NOT NULL, 'the requester opens a dispute');
  PERFORM pg_temp.act_as(partner_user);
  RETURN NEXT is(api.marketplace_dispute_workspace_v1(dispute)#>>'{dispute,status}', 'open', 'the partner reads the dispute');
  PERFORM pg_temp.act_as(platform_user);
  RETURN NEXT is(api.marketplace_dispute_resolve_v1(dispute, 'Pay it back', 'resolved')->>'status', 'resolved', 'the platform decides it');
  PERFORM pg_temp.act_as(partner_user);
  RETURN NEXT is(api.marketplace_settlement_reverse_v1(work, 'Dispute decision')->>'status', 'completed', 'the partner pays it back');
  RETURN NEXT is(api.marketplace_settlement_finalize_v1(work, contract)#>>'{error,code}', 'settlement_already_reversed',
    'a reversed settlement is not paid again');

  -- Both sides can tell reversed from never settled, in the room and in both lists.
  FOR item IN SELECT * FROM (VALUES (buyer_user, 'requester'), (partner_user, 'partner'), (reader_user, 'reader without finance access')) AS u(id, side) LOOP
    PERFORM pg_temp.act_as(item.id);
    result := api.marketplace_contract_room_v1(contract);
    RETURN NEXT ok(result#>>'{contract,settlement_reversed_at}' IS NOT NULL AND result#>>'{work_packages,0,settlement_reversed_at}' IS NOT NULL,
      'the contract room says the settlement was reversed: ' || item.side);
    RETURN NEXT is((SELECT count(*)::int
        FROM (VALUES ('marketplace_work_packages', work), ('marketplace_contracts', contract)) AS l(resource, id),
             jsonb_array_elements(api.ui_list_resource_v1(l.resource, '{}', 50, 0)->'items') r
       WHERE r->>'id' = l.id::text AND r->>'settlement_reversed_at' IS NOT NULL), 2,
      'both lists say the settlement was reversed: ' || item.side);
    RETURN NEXT ok(EXISTS (SELECT 1 FROM api.marketplace_contracts c WHERE c.id = contract AND c.settlement_reversed_at IS NOT NULL),
      'the api view says it too: ' || item.side);
    RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(api.ui_list_resource_v1('marketplace_events', '{}', 200, 0)->'items') e
        WHERE e->>'resource_id' = contract::text AND e->>'event_type' = 'contract.change_accepted'),
      'the agreed change is in the events of the ' || item.side);
  END LOOP;

  -- What the lists had before this: a settlement batch, which this reader does not get.
  RETURN NEXT is((SELECT count(*)::int FROM public.settlement_batches b WHERE b.subject_id = contract), 0,
    'that reader has no settlement batch to tell it by');

  -- Nobody else.
  PERFORM pg_temp.act_as(outsider_user);
  RETURN NEXT is(api.marketplace_contract_room_v1(contract)#>>'{error,code}', 'contract_not_found', 'another company does not open the contract');
  RETURN NEXT is((SELECT count(*)::int FROM api.marketplace_contracts c WHERE c.id = contract), 0, 'another company does not list it');
  RESET ROLE;
END;
$test$;

SELECT * FROM pg_temp.journey();
SELECT * FROM finish();
ROLLBACK;
