-- Marketplace partner access: private pools, names, award answers, cancelling, pool versions, dispute keys.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

SELECT ok(NOT has_function_privilege('anon', signature, 'EXECUTE') AND has_function_privilege('authenticated', signature, 'EXECUTE'),
  signature || ' is for signed-in callers only')
FROM unnest(ARRAY[
  'public.marketplace_visible_private_pool_v1(uuid,jsonb)',
  'public.marketplace_organization_names_v1(uuid[])',
  'api.marketplace_organization_names_v1(uuid[])',
  'public.marketplace_private_pool_upsert_v1(uuid,jsonb,jsonb,timestamptz)',
  'api.marketplace_private_pool_upsert_v1(uuid,jsonb,jsonb,timestamptz)',
  'public.marketplace_dispute_open_v1(uuid,uuid,text,text,text,jsonb,text)',
  'api.marketplace_dispute_open_v1(uuid,uuid,text,text,text,jsonb,text)'
]) AS signature;

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', p_user::text, true),
         set_config('request.jwt.claim.role', 'authenticated', true),
         set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;

CREATE FUNCTION pg_temp.test_partner_access() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  buyer uuid := gen_random_uuid();
  partner uuid := gen_random_uuid();
  rival uuid := gen_random_uuid();
  outsider uuid := gen_random_uuid();
  buyer_user uuid := gen_random_uuid();
  partner_user uuid := gen_random_uuid();
  rival_user uuid := gen_random_uuid();
  outsider_user uuid := gen_random_uuid();
  pool jsonb;
  shared uuid := gen_random_uuid();
  alone uuid := gen_random_uuid();
  offer uuid;
  award uuid;
  contract uuid;
  dispute uuid;
  version timestamptz;
  state text;
  result jsonb;
BEGIN
  pool := jsonb_build_array(partner, rival);
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, label, 'market-access-' || id
    FROM (VALUES (buyer, 'Buyer Org'), (partner, 'Partner Org'), (rival, 'Rival Org'), (outsider, 'Outsider Org')) AS o(id, label);
  INSERT INTO auth.users (id, email)
  SELECT id, id || '@example.test' FROM unnest(ARRAY[buyer_user, partner_user, rival_user, outsider_user]) AS id
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, org, id || '@example.test', 'Marketplace user', 'ops_admin', 'active', 'tenant'
    FROM (VALUES (buyer_user, buyer), (partner_user, partner), (rival_user, rival), (outsider_user, outsider)) AS u(id, org)
  ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_type = EXCLUDED.user_type,
    status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;
  -- The buyer keeps a private listing.
  INSERT INTO public.marketplace_participant_profiles (organization_id, participant_type_key, display_name, status, compliance_state, listing_status)
  SELECT org, 'provider_tenant', label, 'approved', 'approved', 'private'
    FROM (VALUES (buyer, 'Buyer Co'), (partner, 'Partner Co'), (rival, 'Rival Co'), (outsider, 'Outsider Co')) AS p(org, label);
  INSERT INTO public.marketplace_requests (id, requester_organization_id, request_kind_key, status, release_state, title, private_pool)
  VALUES (shared, buyer, 'capacity_block', 'published', 'private_pool', 'Shared request', pool),
         (alone, buyer, 'capacity_block', 'published', 'private_pool', 'Rival only', jsonb_build_array(rival));
  INSERT INTO public.marketplace_offers (request_id, supplier_participant_profile_id, supplier_organization_id, status, pricing)
  SELECT shared, p.id, partner, 'submitted', '{"amount":100,"currency":"SAR"}'
    FROM public.marketplace_participant_profiles p WHERE p.organization_id = partner
  RETURNING id INTO offer;

  SET LOCAL ROLE authenticated;

  -- What a partner reads.
  PERFORM pg_temp.act_as(partner_user);
  result := api.marketplace_request_workspace_v1(shared);
  RETURN NEXT is(result->>'ok', 'true', 'an invited partner opens the request');
  RETURN NEXT is(result#>'{request,private_pool}', jsonb_build_array(partner), 'the request names only the partner itself');
  RETURN NEXT is(jsonb_path_query_array(result, '$.private_pool_memberships[*].supplier_organization_id'),
    jsonb_build_array(partner), 'the invitation list holds only the partner itself');
  RETURN NEXT is(result#>>ARRAY['organization_names', buyer::text], 'Buyer Co', 'the partner reads the name of a requester with a private listing');
  RETURN NEXT ok(position(rival::text IN result::text) = 0, 'nothing in the workspace names the rival');
  result := api.marketplace_private_pools_workspace_v1(NULL);
  RETURN NEXT is(jsonb_path_query_array(result, '$.private_pools[*].supplier_organization_id'),
    jsonb_build_array(partner), 'the private pool list holds only the partner''s invitation');
  RETURN NEXT is(result->'summary', '{"request_count":1,"membership_count":1}'::jsonb, 'the totals do not count rivals');
  RETURN NEXT is((SELECT jsonb_agg(DISTINCT invited) FROM jsonb_path_query(api.marketplace_provider_workboard_v1(false),
      '$.visible_requests[*].private_pool[*]') invited),
    jsonb_build_array(partner), 'the workboard names only the partner itself');
  RETURN NEXT is((SELECT jsonb_object_agg(r.id, r.private_pool) FROM api.marketplace_requests r WHERE r.requester_organization_id = buyer),
    jsonb_build_object(shared, jsonb_build_array(partner)), 'the view hides rivals and requests the partner was not invited to');
  RETURN NEXT is((api.ui_list_resource_v1('marketplace_requests', jsonb_build_object('requester_organization_id', buyer), 10, 0)->>'total')::int, 1,
    'the request list hides private requests the partner was not invited to');
  RETURN NEXT is(api.marketplace_organization_names_v1(ARRAY[buyer, partner, rival, outsider]),
    jsonb_build_object(buyer, 'Buyer Co', partner, 'Partner Co'), 'names cover the caller and those it works with, never a rival');

  PERFORM pg_temp.act_as(outsider_user);
  RETURN NEXT is(api.marketplace_organization_names_v1(ARRAY[buyer]), '{}'::jsonb, 'a stranger does not read the name');
  RETURN NEXT is((SELECT count(*)::int FROM api.marketplace_requests r WHERE r.requester_organization_id = buyer), 0,
    'an approved partner outside the pool reads no private request');

  PERFORM pg_temp.act_as(buyer_user);
  RETURN NEXT is(api.marketplace_request_workspace_v1(shared)#>'{request,private_pool}', pool, 'the requester still reads the whole pool');
  RETURN NEXT is(jsonb_array_length(api.marketplace_private_pools_workspace_v1(buyer)->'private_pools'), 3, 'the requester lists every invitation');
  RETURN NEXT is(api.marketplace_request_workspace_v1(shared)#>>ARRAY['organization_names', rival::text], 'Rival Co', 'the requester reads the names of those it invited');

  -- Pool versions.
  SELECT r.updated_at INTO version FROM api.marketplace_requests r WHERE r.id = alone;
  result := api.marketplace_private_pool_upsert_v1(alone, jsonb_build_array(rival, outsider), '{}', version - interval '1 second');
  RETURN NEXT is(result#>>'{error,code}', 'request_changed', 'a save from an older version is refused');
  RETURN NEXT is((SELECT r.private_pool FROM api.marketplace_requests r WHERE r.id = alone), jsonb_build_array(rival), 'the refused save changes nothing');
  result := api.marketplace_private_pool_upsert_v1(p_request_id := alone, p_private_pool := jsonb_build_array(outsider),
    p_metadata := '{}', p_expected_updated_at := version);
  RETURN NEXT is(result->'private_pool', jsonb_build_array(outsider), 'a save from the current version is kept');
  RETURN NEXT is(api.marketplace_private_pool_upsert_v1(alone, jsonb_build_array(rival), '{}', NULL)->>'ok', 'true', 'the version is optional');
  RETURN NEXT is(api.marketplace_private_pool_upsert_v1(alone, jsonb_build_array(rival))->>'ok', 'true', 'the older call keeps working');

  -- Award answers.
  award := (api.marketplace_award_offer_v1(offer)->>'id')::uuid;
  RETURN NEXT ok(award IS NOT NULL, 'the requester awards the offer');
  RETURN NEXT is(api.marketplace_request_cancel_v1(shared, 'late')#>>'{error,code}', 'request_not_cancellable', 'an awarded request cannot be cancelled');
  PERFORM pg_temp.act_as(partner_user);
  result := api.marketplace_award_respond_v1(award, 'accept');
  RETURN NEXT is(result#>>'{error,code}', 'invalid_decision', 'an unknown answer is refused');
  result := api.marketplace_award_respond_v1(award, 'approve');
  RETURN NEXT is(result->>'status', 'accepted', 'the partner accepts the award');
  contract := (result->>'contract_id')::uuid;
  result := api.marketplace_award_respond_v1(award, 'approve');
  RETURN NEXT ok((result->>'already_processed')::boolean AND result->>'contract_id' = contract::text AND result->>'work_package_id' IS NOT NULL,
    'the same answer again returns the first result');
  RETURN NEXT is(api.marketplace_award_respond_v1(award, 'reject')#>>'{error,code}', 'award_not_pending', 'an accepted award cannot be rejected later');
  RETURN NEXT isnt((SELECT c.status FROM api.marketplace_contracts c WHERE c.id = contract), 'rejected', 'the late answer leaves the contract alone');
  RETURN NEXT is(api.marketplace_contract_room_v1(contract)#>'{request,private_pool}', jsonb_build_array(partner), 'the contract room names only the partner itself');
  RETURN NEXT is(api.marketplace_contract_room_v1(contract)->'organization_names',
    jsonb_build_object(buyer, 'Buyer Co', partner, 'Partner Co'), 'the contract room names both sides');

  RESET ROLE;
  FOREACH state IN ARRAY ARRAY['rejected', 'expired', 'cancelled'] LOOP
    UPDATE public.marketplace_awards SET status = state WHERE id = award;
    SET LOCAL ROLE authenticated;
    RETURN NEXT is(api.marketplace_award_respond_v1(award, 'approve')#>>'{error,code}', 'award_not_pending', 'an old award cannot be accepted: ' || state);
    RESET ROLE;
  END LOOP;

  -- Dispute keys.
  SET LOCAL ROLE authenticated;
  result := api.marketplace_dispute_open_v1(contract, NULL, 'Late', NULL, 'general', '{}', 'key-1');
  dispute := (result->>'id')::uuid;
  RETURN NEXT is(result->>'status', 'open', 'a dispute with a key opens');
  result := api.marketplace_dispute_open_v1(contract, NULL, 'Late', NULL, 'general', '{}', 'key-1');
  RETURN NEXT ok((result->>'id')::uuid = dispute AND (result->>'already_processed')::boolean, 'the same key returns the same dispute');
  RETURN NEXT is(api.marketplace_dispute_open_v1(contract, gen_random_uuid(), 'Other', NULL, 'general', '{}', 'key-1')#>>'{error,code}',
    'idempotency_key_reused', 'a key belongs to one dispute');
  RETURN NEXT is(api.marketplace_dispute_open_v1(contract, NULL, 'Other', NULL, 'general', '{}', 'key-2')->>'status', 'open', 'another key opens another dispute');
  RETURN NEXT is((SELECT count(*)::int FROM api.marketplace_disputes d WHERE d.contract_id = contract), 2, 'one dispute for each key');
  RETURN NEXT is(api.marketplace_dispute_workspace_v1(dispute)#>'{request,private_pool}', jsonb_build_array(partner), 'the dispute names only the partner itself');
  RESET ROLE;

  -- Cancelling follows the request's status.
  PERFORM pg_temp.act_as(buyer_user);
  FOR state IN SELECT DISTINCT unnest(ARRAY['award_pending_acceptance', 'provider_accepted', 'in_execution', 'completed', 'settled', 'expired']) LOOP
    UPDATE public.marketplace_requests SET status = state WHERE id = shared;
    SET LOCAL ROLE authenticated;
    RETURN NEXT is(api.marketplace_request_cancel_v1(shared, NULL)#>>'{error,code}', 'request_not_cancellable', 'cancelling is refused when ' || state);
    RESET ROLE;
  END LOOP;
  FOREACH state IN ARRAY ARRAY['draft', 'published', 'negotiation'] LOOP
    UPDATE public.marketplace_requests SET status = state WHERE id = shared;
    SET LOCAL ROLE authenticated;
    RETURN NEXT is(api.marketplace_request_cancel_v1(shared, NULL)->>'status', 'cancelled', 'cancelling works when ' || state);
    RESET ROLE;
  END LOOP;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(api.marketplace_request_cancel_v1(shared, NULL)->>'already_processed', 'true', 'cancelling twice changes nothing');
  RESET ROLE;
END;
$test$;

SELECT * FROM pg_temp.test_partner_access();
SELECT * FROM finish();
ROLLBACK;
