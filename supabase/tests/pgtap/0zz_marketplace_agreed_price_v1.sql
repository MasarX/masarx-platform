-- The agreed price stays agreed: who may change it, pay it, take it back and read it, and what a bad number does.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();
-- A trigger stamps every change with the start of the transaction, and this test is one transaction.
ALTER TABLE public.marketplace_offers DISABLE TRIGGER USER;

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', p_user::text, true),
         set_config('request.jwt.claim.role', 'authenticated', true),
         set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;
CREATE FUNCTION pg_temp.code(p_result jsonb) RETURNS text LANGUAGE sql AS $$ SELECT p_result#>>'{error,code}' $$;
CREATE FUNCTION pg_temp.price(p_amount text, p_currency text DEFAULT 'SAR') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('amount', p_amount, 'currency', p_currency)
$$;

CREATE FUNCTION pg_temp.agreed() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  buyer uuid := gen_random_uuid();
  partner uuid := gen_random_uuid();
  rival uuid := gen_random_uuid();
  staff_org uuid := gen_random_uuid();
  buyer_user uuid := gen_random_uuid();
  partner_user uuid := gen_random_uuid();
  rival_user uuid := gen_random_uuid();
  staff uuid := gen_random_uuid();
  partner_profile uuid;
  rival_profile uuid;
  request uuid;
  offer uuid;
  rival_offer uuid;
  award uuid;
  contract uuid;
  work uuid;
  dispute uuid;
  change uuid;
  seen timestamptz;
  item record;
  result jsonb;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, label, 'market-agreed-' || id
    FROM (VALUES (buyer, 'Agreed Buyer'), (partner, 'Agreed Partner'), (rival, 'Agreed Rival'), (staff_org, 'Agreed Staff')) AS o(id, label);
  INSERT INTO auth.users (id, email) SELECT id, id || '@example.test' FROM unnest(ARRAY[buyer_user, partner_user, rival_user, staff]) AS id
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, org, id || '@example.test', 'Agreed user', kind, 'active', scope
    FROM (VALUES (buyer_user, buyer, 'ops_admin', 'tenant'), (partner_user, partner, 'ops_admin', 'tenant'),
                 (rival_user, rival, 'ops_admin', 'tenant'), (staff, staff_org, 'super_admin', 'platform')) AS u(id, org, kind, scope)
  ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_type = EXCLUDED.user_type,
    status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;
  INSERT INTO public.marketplace_participant_profiles (organization_id, participant_type_key, display_name, status, compliance_state)
  VALUES (partner, 'provider_tenant', 'Partner', 'approved', 'approved') RETURNING id INTO partner_profile;
  INSERT INTO public.marketplace_participant_profiles (organization_id, participant_type_key, display_name, status, compliance_state)
  VALUES (rival, 'provider_tenant', 'Rival', 'approved', 'approved') RETURNING id INTO rival_profile;

  -- Bad numbers never become a price.
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(buyer_user);
  request := (api.marketplace_request_create_v1('capacity_block', 'Agreed', NULL, '{}', '[]', jsonb_build_array(partner, rival), now() + interval '1 day')->>'id')::uuid;
  RETURN NEXT is(api.marketplace_request_publish_v1(request)->>'status', 'published', 'a draft is posted');
  RETURN NEXT is(api.marketplace_request_publish_v1(request)->>'already_processed', 'true', 'posting it twice changes nothing');
  PERFORM pg_temp.act_as(partner_user);
  FOR item IN SELECT * FROM unnest(ARRAY['NaN', 'Infinity', '-5', '0', '1000000000000', '1e400', 'soon']) AS a(amount) LOOP
    RETURN NEXT is(pg_temp.code(api.marketplace_offer_submit_v1(request, NULL, '{}', pg_temp.price(item.amount))), 'amount_invalid', 'an offer is refused: ' || item.amount);
  END LOOP;
  RETURN NEXT is(pg_temp.code(api.marketplace_offer_submit_v1(request, NULL, '{}', '{"total_amount":"NaN"}')), 'amount_invalid', 'the older price name is checked too');
  offer := (api.marketplace_offer_submit_v1(request, NULL, '{}', pg_temp.price('500'))->>'id')::uuid;
  PERFORM pg_temp.act_as(buyer_user);
  FOR item IN SELECT * FROM unnest(ARRAY['NaN', 'Infinity', '-5']) AS a(amount) LOOP
    RETURN NEXT is(pg_temp.code(api.marketplace_offer_counter_v1(offer, NULL, '{}', pg_temp.price(item.amount))), 'amount_invalid', 'a counter offer is refused: ' || item.amount);
  END LOOP;

  -- An offer that ran out is not brought back by the requester.
  RESET ROLE;
  UPDATE public.marketplace_offers SET expires_at = now() - interval '1 minute' WHERE id = offer;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(pg_temp.code(api.marketplace_offer_counter_v1(offer, NULL, '{}', pg_temp.price('1'))), 'offer_not_open', 'an offer past its end is not countered');
  RESET ROLE;
  UPDATE public.marketplace_offers SET expires_at = NULL WHERE id = offer;
  SET LOCAL ROLE authenticated;

  -- The award names what the requester read.
  SELECT o.updated_at INTO seen FROM api.marketplace_offers o WHERE o.id = offer;
  RESET ROLE;
  UPDATE public.marketplace_offers SET pricing = pg_temp.price('900'), updated_at = now() + interval '1 second' WHERE id = offer;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(pg_temp.code(api.marketplace_award_offer_v1(offer, NULL, '{}', NULL, '{}', seen)), 'offer_changed', 'an award for a price nobody saw is refused');
  RESET ROLE;
  UPDATE public.marketplace_offers SET pricing = pg_temp.price('500'), updated_at = now() WHERE id = offer;
  SET LOCAL ROLE authenticated;
  award := (api.marketplace_award_offer_v1(offer)->>'id')::uuid;
  RETURN NEXT ok(award IS NOT NULL, 'the release before awards an offer the first time');

  -- The award is taken back, countered lower and made again: same id, another price.
  SELECT o.updated_at INTO seen FROM api.marketplace_offers o WHERE o.id = offer;
  PERFORM api.marketplace_award_withdraw_v1(award, 'Too much');
  RESET ROLE;
  UPDATE public.marketplace_offers SET updated_at = now() + interval '2 seconds', pricing = pg_temp.price('10') WHERE id = offer;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(pg_temp.code(api.marketplace_award_offer_v1(offer)), 'offer_changed', 'awarding it again needs the version on screen');
  RETURN NEXT is(api.marketplace_award_offer_v1(offer, NULL, '{}', NULL, '{}', (SELECT o.updated_at FROM api.marketplace_offers o WHERE o.id = offer))->>'id',
    award::text, 'the award keeps its id');
  PERFORM pg_temp.act_as(partner_user);
  RETURN NEXT is(pg_temp.code(api.marketplace_award_respond_v1(award, 'approve')), 'award_changed', 'an answer without a version is refused once the award was made again');
  RETURN NEXT is(pg_temp.code(api.marketplace_award_respond_v1(award, 'approve', '{}', 1, seen)), 'award_changed', 'an answer to the first award is refused');
  RETURN NEXT is(pg_temp.code(api.marketplace_award_respond_v1(award, 'approve', '{}', 2, seen)), 'award_changed', 'so is one that read the old price');
  RETURN NEXT is(pg_temp.code(api.marketplace_award_respond_v1(award, 'approve', '{}', 2, NULL)), 'award_changed', 'or no price');
  RETURN NEXT is(pg_temp.code(api.marketplace_award_respond_v1(award, 'reject', '{}', 1, seen)), 'award_changed', 'or declines the award before');
  RETURN NEXT ok(EXISTS (SELECT 1 FROM jsonb_array_elements(api.ui_list_resource_v1('marketplace_awards', '{}', 50, 0)->'items') r
    WHERE r->>'id' = award::text AND r->>'award_version' = '2'), 'the award list shows the version');
  PERFORM pg_temp.act_as(rival_user);
  RETURN NEXT is(pg_temp.code(api.marketplace_award_respond_v1(award, 'approve', '{}', 2, seen)), 'award_not_found', 'another company answers nothing');
  PERFORM pg_temp.act_as(partner_user);
  result := api.marketplace_award_respond_v1(award, 'approve', '{}', 2, (SELECT o.updated_at FROM api.marketplace_offers o WHERE o.id = offer));
  contract := (result->>'contract_id')::uuid;
  work := (result->>'work_package_id')::uuid;
  RETURN NEXT is(result->>'status', 'accepted', 'an answer to what is on screen counts');

  -- Nobody rewrites it alone now.
  PERFORM pg_temp.act_as(buyer_user);
  RETURN NEXT is(pg_temp.code(api.marketplace_request_publish_v1(request)), 'request_not_publishable', 'an accepted request is not posted again');
  -- Even if the request were open again, such as by an older release.
  RESET ROLE;
  FOR item IN SELECT * FROM (VALUES ('active', 'accepted'), ('executing', 'materialized'), ('completed', 'materialized'), ('settled', 'materialized'), ('cancelled', 'cancelled')) AS s(contract, award) LOOP
    UPDATE public.marketplace_requests SET status = 'negotiation' WHERE id = request;
    UPDATE public.marketplace_offers SET status = 'submitted' WHERE id = offer;
    UPDATE public.marketplace_awards a SET status = item.award WHERE a.id = award;
    -- The last row is a contract that was finished once, whatever its status says now.
    UPDATE public.marketplace_contracts c SET status = item.contract, completed_at = CASE WHEN item.contract = 'cancelled' THEN now() END WHERE c.id = contract;
    SET LOCAL ROLE authenticated;
    PERFORM pg_temp.act_as(buyer_user);
    RETURN NEXT is(pg_temp.code(api.marketplace_offer_counter_v1(offer, NULL, '{}', pg_temp.price('1'))), 'request_already_awarded', 'no counter offer when the contract is ' || item.contract);
    RETURN NEXT is(pg_temp.code(api.marketplace_award_offer_v1(offer, NULL, '{}', NULL, '{}', (SELECT o.updated_at FROM api.marketplace_offers o WHERE o.id = offer))),
      'request_already_awarded', 'no award when the contract is ' || item.contract);
    PERFORM pg_temp.act_as(partner_user);
    RETURN NEXT is(pg_temp.code(api.marketplace_offer_submit_v1(request, NULL, '{}', pg_temp.price('9999'))), 'request_already_awarded', 'no new offer when the contract is ' || item.contract);
    RESET ROLE;
  END LOOP;
  UPDATE public.marketplace_requests SET status = 'negotiation' WHERE id = request;
  UPDATE public.marketplace_offers SET status = 'accepted' WHERE id = offer;
  UPDATE public.marketplace_awards a SET status = 'accepted' WHERE a.id = award;
  UPDATE public.marketplace_contracts c SET status = 'active', completed_at = NULL WHERE c.id = contract;
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(buyer_user);
  RETURN NEXT is(pg_temp.code(api.marketplace_offer_counter_v1(offer, NULL, '{}', pg_temp.price('1'))), 'request_already_awarded', 'an accepted offer is not countered');
  RESET ROLE;
  UPDATE public.marketplace_requests SET status = 'provider_accepted' WHERE id = request;
  UPDATE public.marketplace_requests SET settlement_mode_key = 'manual_recorded' WHERE id = request;
  UPDATE public.marketplace_contracts c SET settlement_mode_key = 'manual_recorded' WHERE c.id = contract;

  -- A dispute keeps the contract alive until somebody decides.
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(partner_user);
  dispute := (api.marketplace_dispute_open_v1(NULL, work, 'Not let in', NULL, 'general', '{}', 'agreed-1')->>'id')::uuid;
  FOR item IN SELECT * FROM (VALUES (buyer_user, 'open'), (partner_user, 'open'), (buyer_user, 'under_review')) AS s(id, status) LOOP
    RESET ROLE;
    UPDATE public.marketplace_disputes d SET status = item.status WHERE d.id = dispute;
    SET LOCAL ROLE authenticated;
    PERFORM pg_temp.act_as(item.id);
    RETURN NEXT is(pg_temp.code(api.marketplace_contract_terminate_v1(contract, 'Over')), 'open_dispute_exists', 'a company does not end a contract in dispute: ' || item.status);
  END LOOP;
  RESET ROLE;
  UPDATE public.marketplace_disputes d SET status = 'resolved' WHERE d.id = dispute;

  -- A change nobody answered ends with the work.
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(buyer_user);
  change := (api.marketplace_contract_change_propose_v1(contract, 8, NULL, 'Less')#>>'{pending_change,id}')::uuid;
  PERFORM pg_temp.act_as(partner_user);
  RETURN NEXT is(api.marketplace_work_package_complete_v1(work)->>'status', 'completed', 'the partner finishes the work');
  RETURN NEXT is(api.marketplace_contract_room_v1(contract)#>'{contract,pending_change}', 'null'::jsonb, 'the open change is closed');
  RESET ROLE;
  RETURN NEXT is((SELECT count(*)::int FROM public.marketplace_events e WHERE e.resource_id = contract AND e.event_type = 'contract.change_lapsed'
    AND e.organization_id IN (buyer, partner) AND e.payload#>>'{change,id}' = change::text AND NOT e.payload->'change' ? 'proposed_by_user_id'), 2, 'both companies get the event');

  -- Settling refuses a price that got in before it was checked.
  UPDATE public.marketplace_contracts c SET settlement_mode_key = 'auto_recorded_internal' WHERE c.id = contract;
  FOR item IN SELECT * FROM unnest(ARRAY['NaN', 'Infinity', '1000000000000']) AS a(amount) LOOP
    UPDATE public.marketplace_offers SET pricing = pg_temp.price(item.amount) WHERE id = offer;
    SET LOCAL ROLE authenticated;
    RETURN NEXT is(pg_temp.code(api.marketplace_settlement_finalize_v1(work, contract)), 'amount_invalid', 'nothing is paid for ' || item.amount);
    RESET ROLE;
  END LOOP;
  UPDATE public.marketplace_offers SET pricing = pg_temp.price('500', 'USD') WHERE id = offer;
  UPDATE public.marketplace_work_packages wp SET status = 'settled' WHERE wp.id = work;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(pg_temp.code(api.marketplace_settlement_reverse_v1(work, 'x')), 'settlement_entries_missing', 'nothing is reversed without both booked entries');
  RESET ROLE;
  UPDATE public.marketplace_work_packages wp SET status = 'completed' WHERE wp.id = work;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(api.marketplace_settlement_finalize_v1(work, contract)->>'status', 'settled', 'the partner settles');

  -- Reversing: the company that pays cannot, also not after closing its own dispute.
  PERFORM pg_temp.act_as(buyer_user);
  RETURN NEXT is(pg_temp.code(api.marketplace_settlement_reverse_v1(work, 'x')), 'reversal_not_yours', 'the paying company does not take its payment back');
  dispute := (api.marketplace_dispute_open_v1(contract, work, 'Late', NULL, 'general', '{}', 'agreed-2')->>'id')::uuid;
  RESET ROLE;
  UPDATE public.marketplace_disputes d SET status = 'resolved', resolved_by_user_id = buyer_user, resolved_at = now() WHERE d.id = dispute;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(pg_temp.code(api.marketplace_settlement_reverse_v1(work, 'x')), 'reversal_not_yours', 'nor with a dispute it closed itself');
  PERFORM pg_temp.act_as(rival_user);
  RETURN NEXT throws_ok(format('SELECT api.marketplace_settlement_reverse_v1(%L, %L)', work, 'x'), '42501', NULL, 'another company reverses nothing');

  -- What is taken back is what was booked, not what the offer says now.
  RESET ROLE;
  UPDATE public.marketplace_offers SET pricing = pg_temp.price('7', 'SAR') WHERE id = offer;
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT is(api.marketplace_settlement_reverse_v1(work, 'Dispute decision')->>'status', 'completed', 'platform staff reverse after deciding a dispute');
  RESET ROLE;
  RETURN NEXT is((SELECT jsonb_agg(jsonb_build_array(fe.organization_id = buyer, fe.direction, fe.amount, fe.currency) ORDER BY fe.organization_id = buyer)
      FROM public.finance_events fe WHERE fe.subject_id = contract AND fe.idempotency_key LIKE '%:settlement_reversal'),
    '[[false,"debit",500,"USD"],[true,"credit",500,"USD"]]'::jsonb, 'both ledgers take back the booked amount and currency');
  RETURN NEXT is((SELECT count(*)::int FROM public.marketplace_events e WHERE e.resource_id = work AND e.event_type = 'settlement.reversed' AND e.organization_id IN (buyer, partner)), 2,
    'both companies get the event');

  -- A contract that ended: its partner keeps the request, not what the next one is paid.
  request := gen_random_uuid();
  INSERT INTO public.marketplace_requests (id, requester_organization_id, request_kind_key, status, release_state, title, private_pool)
  VALUES (request, buyer, 'capacity_block', 'published', 'private_pool', 'Replaced', jsonb_build_array(partner, rival));
  INSERT INTO public.marketplace_offers (request_id, supplier_participant_profile_id, supplier_organization_id, status, pricing)
  VALUES (request, partner_profile, partner, 'submitted', pg_temp.price('100')) RETURNING id INTO offer;
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(buyer_user);
  award := (api.marketplace_award_offer_v1(offer)->>'id')::uuid;
  PERFORM pg_temp.act_as(partner_user);
  result := api.marketplace_award_respond_v1(award, 'approve');
  contract := (result->>'contract_id')::uuid;
  work := (result->>'work_package_id')::uuid;
  RETURN NEXT is(result->>'status', 'accepted', 'the release before accepts an award that was made once');
  dispute := (api.marketplace_dispute_open_v1(contract, NULL, 'Stuck', NULL, 'general', '{}', 'agreed-3')->>'id')::uuid;
  PERFORM pg_temp.act_as(staff);
  RETURN NEXT is(api.marketplace_contract_terminate_v1(contract, 'Decided')->>'status', 'terminated', 'platform staff may end a contract in dispute');
  RESET ROLE;
  UPDATE public.marketplace_requests SET status = 'published', awarded_offer_id = NULL WHERE id = request;
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(rival_user);
  rival_offer := (api.marketplace_offer_submit_v1(request, NULL, '{}', pg_temp.price('777.25'))->>'id')::uuid;
  PERFORM pg_temp.act_as(buyer_user);
  award := (api.marketplace_award_offer_v1(rival_offer)->>'id')::uuid;
  RETURN NEXT ok(award IS NOT NULL, 'a request whose contract ended is awarded to somebody else');
  PERFORM pg_temp.act_as(rival_user);
  work := (api.marketplace_award_respond_v1(award, 'approve')->>'work_package_id')::uuid;
  PERFORM api.marketplace_work_package_complete_v1(work, '{}', '{"note":"rival-secret"}');
  RESET ROLE;
  UPDATE public.marketplace_requests SET decision_metadata = '{"note":"rival-secret"}' WHERE id = request;
  RETURN NEXT ok((SELECT r.metadata::text LIKE '%777.25%' FROM public.marketplace_requests r WHERE r.id = request), 'the request notes hold the price of the new partner');
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(partner_user);
  FOR item IN SELECT * FROM (VALUES
    ('the request', api.marketplace_request_workspace_v1(request)),
    ('the partner board', api.marketplace_provider_workboard_v1(true)),
    ('its old contract', api.marketplace_contract_room_v1(contract)),
    ('its old dispute', api.marketplace_dispute_workspace_v1(dispute)),
    ('the api view', (SELECT jsonb_agg(to_jsonb(r)) FROM api.marketplace_requests r WHERE r.id = request)),
    ('the request list', api.ui_list_resource_v1('marketplace_requests', '{}', 200, 0))
  ) AS s(place, body) LOOP
    RETURN NEXT ok(item.body::text LIKE '%Replaced%', 'the partner of the ended contract still reads ' || item.place);
    RETURN NEXT ok(item.body::text !~ ('777\.25|rival-secret|' || rival_offer), 'and nothing about the next partner in ' || item.place);
  END LOOP;
  PERFORM pg_temp.act_as(buyer_user);
  result := api.marketplace_request_workspace_v1(request)->'request';
  RETURN NEXT is(jsonb_build_array(result->'awarded_offer_id', result#>'{metadata,settlement,amount}', result#>'{decision_metadata,note}'),
    jsonb_build_array(rival_offer, 777.25, 'rival-secret'), 'the requester reads all of it');
  RETURN NEXT is((SELECT r.awarded_offer_id FROM api.marketplace_requests r WHERE r.id = request), rival_offer, 'also in the api view');
  RESET ROLE;
END;
$test$;
SELECT * FROM pg_temp.agreed();

-- One order of locks: the request row comes first in every write, so two of them never wait for each other.
SELECT ok(
  regexp_replace(split_part(p.prosrc, 'FOR UPDATE', 1), '^.*;', '') ~ 'FROM public\.marketplace_requests r\M'
    AND p.prosrc LIKE '%FOR UPDATE%',
  signature || ' locks the request first')
FROM unnest(ARRAY[
  'marketplace_request_publish_v1(uuid,text)', 'marketplace_request_reopen_v1(uuid,jsonb)', 'marketplace_request_expire_v1(uuid,text,jsonb)',
  'marketplace_offer_submit_v1(uuid,text,jsonb,jsonb,timestamptz,jsonb)', 'marketplace_offer_counter_v1(uuid,text,jsonb,jsonb,timestamptz,jsonb)',
  'marketplace_offer_withdraw_v1(uuid,text)', 'marketplace_award_offer_v1(uuid,text,jsonb,timestamptz,jsonb,timestamptz)',
  'marketplace_award_respond_v1(uuid,text,jsonb,integer,timestamptz)', 'marketplace_award_withdraw_v1(uuid,text,jsonb)',
  'marketplace_contract_terminate_v1(uuid,text,jsonb)', 'marketplace_contract_change_respond_v1(uuid,uuid,text)',
  'marketplace_work_package_materialize_v1(uuid,uuid,jsonb,jsonb,jsonb)', 'marketplace_work_package_complete_v1(uuid,jsonb,jsonb)',
  'marketplace_post_completed_settlement_v1(uuid,jsonb)', 'marketplace_settlement_finalize_v1(uuid,uuid,jsonb)',
  'marketplace_settlement_reverse_v1(uuid,text,jsonb)', 'marketplace_dispute_open_v1(uuid,uuid,text,text,text,jsonb)'
]) AS signature
JOIN pg_proc p ON p.oid = ('public.' || signature)::regprocedure;

SELECT ok(NOT has_function_privilege(role, signature, 'EXECUTE'), signature || ' is not for ' || role)
FROM unnest(ARRAY['public.marketplace_request_committed_v1(uuid)', 'public.marketplace_price_valid_v1(jsonb)',
  'public.marketplace_request_for_reader_v1(public.marketplace_requests)']) AS signature, unnest(ARRAY['anon', 'authenticated']) AS role;
SELECT ok(NOT has_function_privilege('anon', schema || signature, 'EXECUTE') AND has_function_privilege('authenticated', schema || signature, 'EXECUTE'),
  schema || signature || ' is for signed-in callers only')
FROM unnest(ARRAY['public.', 'api.']) AS schema, unnest(ARRAY[
  'marketplace_award_offer_v1(uuid,text,jsonb,timestamptz,jsonb,timestamptz)', 'marketplace_award_respond_v1(uuid,text,jsonb,integer,timestamptz)']) AS signature;

-- The price hint: a company cannot take the prices it knows out of the average.
CREATE FUNCTION pg_temp.hint() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  buyer uuid := gen_random_uuid();
  other uuid := gen_random_uuid();
  buyer_user uuid := gen_random_uuid();
  mine uuid := gen_random_uuid();
  theirs uuid := gen_random_uuid();
  supplier uuid;
  profile uuid;
  seen jsonb;
BEGIN
  INSERT INTO public.organizations (id, name, slug) VALUES (buyer, 'Hint Buyer', 'hint-' || buyer), (other, 'Hint Other', 'hint-' || other);
  INSERT INTO auth.users (id, email) VALUES (buyer_user, buyer_user || '@example.test') ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (buyer_user, buyer, buyer_user || '@example.test', 'Hint user', 'ops_admin', 'active', 'tenant')
  ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_type = EXCLUDED.user_type;
  UPDATE public.marketplace_offers SET status = 'expired';
  INSERT INTO public.marketplace_requests (id, requester_organization_id, request_kind_key, status, title, request_details)
  VALUES (mine, buyer, 'capacity_block', 'published', 'Mine', '{}'), (theirs, other, 'capacity_block', 'published', 'Theirs', '{"currency":"aed"}');
  -- Four offers of its own, then offers to somebody else, one supplier at a time.
  FOR n IN 1..9 LOOP
    supplier := gen_random_uuid();
    INSERT INTO public.organizations (id, name, slug) VALUES (supplier, 'Hint ' || n, 'hint-' || supplier);
    INSERT INTO public.marketplace_participant_profiles (organization_id, participant_type_key, display_name, status, compliance_state)
    VALUES (supplier, 'provider_tenant', 'Hint ' || n, 'approved', 'approved') RETURNING id INTO profile;
    INSERT INTO public.marketplace_offers (request_id, supplier_participant_profile_id, supplier_organization_id, status, pricing)
    VALUES (CASE WHEN n <= 4 THEN mine ELSE theirs END, profile, supplier, 'submitted',
      CASE WHEN n <= 4 THEN '{"amount":100,"currency":"AED"}'::jsonb ELSE '{"amount":1000}' END);
    SET LOCAL ROLE authenticated;
    PERFORM pg_temp.act_as(buyer_user);
    seen := api.marketplace_pricing_suggestion_v1('capacity_block', '{}', '{"currency":"AED"}')->'observations';
    RESET ROLE;
    IF n = 5 THEN
      RETURN NEXT is(jsonb_build_array(seen->'offer_count', seen->'average_total_amount'), '[4,100.00]'::jsonb, 'five offers with one unknown price show only the four known ones');
    ELSIF n = 8 THEN
      RETURN NEXT is((seen->>'offer_count')::int, 4, 'four unknown offers are still too few');
    ELSIF n = 9 THEN
      RETURN NEXT is(jsonb_build_array(seen->'offer_count', seen->'average_total_amount'), '[9,600.00]'::jsonb,
        'five unknown ones count, in the currency of their request');
    END IF;
  END LOOP;
END;
$test$;
SELECT * FROM pg_temp.hint();
SELECT * FROM finish();
ROLLBACK;
