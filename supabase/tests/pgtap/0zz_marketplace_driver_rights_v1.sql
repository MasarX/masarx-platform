-- A company's driver cannot act for the company in the marketplace. An independent driver still can for their own.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(19);

CREATE TEMP TABLE fx AS SELECT gen_random_uuid() AS requester, gen_random_uuid() AS company, gen_random_uuid() AS solo,
  gen_random_uuid() AS company_driver, gen_random_uuid() AS company_admin, gen_random_uuid() AS solo_driver,
  gen_random_uuid() AS moved_driver;
GRANT SELECT ON fx TO authenticated;

INSERT INTO public.organizations (id, name, slug)
  SELECT v.id, 'Rights fixture', 'pgt-rights-' || v.id FROM fx, LATERAL (VALUES (requester), (company), (solo)) v(id);
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT v.id, v.org, v.id || '@example.test', 'Fixture Person', v.kind, 'active', 'tenant'
    FROM fx, LATERAL (VALUES (company_driver, company, 'driver'), (company_admin, company, 'ops_admin'),
      (solo_driver, solo, 'driver'), (moved_driver, company, 'driver')) v(id, org, kind);
INSERT INTO public.marketplace_participant_profiles (organization_id, participant_type_key, status, listing_status, compliance_state, display_name)
  SELECT v.org, v.kind, 'approved', 'curated_network', 'approved', 'Fixture'
    FROM fx, LATERAL (VALUES (company, 'provider_tenant'), (solo, 'freelancer_driver')) v(org, kind);
-- moved_driver was approved as an independent driver and works for the company now.
INSERT INTO public.marketplace_participant_requests (requested_participant_type_key, email, full_name, organization_name, status,
    approved_organization_id, approved_user_id)
  SELECT 'freelancer_driver', v.id || '@example.test', 'Fixture Person', 'Fixture', 'approved', v.org, v.id
    FROM fx, LATERAL (VALUES (solo_driver, solo), (moved_driver, company)) v(id, org);

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;
-- A pending award for the organization.
CREATE FUNCTION pg_temp.award_for(p_org uuid) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_request uuid; v_offer uuid; v_award uuid; v_profile uuid;
BEGIN
  SELECT id INTO v_profile FROM public.marketplace_participant_profiles WHERE organization_id = p_org;
  INSERT INTO public.marketplace_requests (requester_organization_id, request_kind_key, title, status)
    SELECT requester, (SELECT kind_key FROM public.marketplace_request_kinds ORDER BY kind_key LIMIT 1), 'Fixture', 'awarded' FROM fx
    RETURNING id INTO v_request;
  INSERT INTO public.marketplace_offers (request_id, supplier_participant_profile_id, supplier_organization_id, status)
    VALUES (v_request, v_profile, p_org, 'awarded') RETURNING id INTO v_offer;
  INSERT INTO public.marketplace_awards (request_id, offer_id, requester_organization_id, supplier_organization_id, supplier_participant_profile_id)
    SELECT v_request, v_offer, requester, p_org, v_profile FROM fx RETURNING id INTO v_award;
  INSERT INTO public.marketplace_contracts (award_id, request_id, requester_organization_id, supplier_organization_id, supplier_participant_profile_id)
    SELECT v_award, v_request, requester, p_org, v_profile FROM fx;
  RETURN v_award;
END;
$$;
CREATE TEMP TABLE awards AS SELECT pg_temp.award_for(company) AS company_award, pg_temp.award_for(solo) AS solo_award FROM fx;
GRANT SELECT ON awards TO authenticated;

SELECT pg_temp.act_as(company_driver) FROM fx;
SET LOCAL ROLE authenticated;
SELECT throws_ok(format('SELECT api.marketplace_award_respond_v1(%L, ''accepted'')', company_award), '42501', NULL,
  'a company driver cannot accept an award for the company') FROM awards;
SELECT throws_ok(format('SELECT api.marketplace_offer_submit_v1(%L)', gen_random_uuid()), '42501', NULL, 'nor bid for it');
SELECT throws_ok('SELECT api.marketplace_provider_opt_in_v1()', '42501', NULL, 'nor join the marketplace for it');
RESET ROLE;
SELECT is((SELECT status FROM public.marketplace_awards, awards WHERE id = company_award), 'pending_acceptance', 'the award is unchanged');
SELECT ok(NOT public.user_has_capability_v1('marketplace_work_packages.write', 'tenant', company), 'nor create work packages') FROM fx;
SELECT ok(public.user_has_capability_v1('marketplace_requests.read', 'tenant', company), 'read rights stay') FROM fx;
SELECT ok(public.user_has_capability_v1('tasks.complete', 'tenant', company), 'and so does the driver''s own work') FROM fx;

SELECT pg_temp.act_as(moved_driver) FROM fx;
SELECT ok(NOT public.user_has_capability_v1('marketplace_awards.write', 'tenant', company),
  'an independent driver who joined a company cannot act for the company') FROM fx;
SELECT is(public.resolve_role_keys_v1('{"assignments":{"user_type":{"driver":["driver"]}}}', moved_driver, 'driver'), ARRAY['driver'],
  'a driver approved into a shared organization never receives the independent role') FROM fx;

SELECT pg_temp.act_as(company_admin) FROM fx;
SET LOCAL ROLE authenticated;
SELECT is(api.marketplace_award_respond_v1(company_award, 'rejected') ->> 'ok', 'true', 'the company''s admin still answers awards') FROM awards;
RESET ROLE;

SELECT pg_temp.act_as(solo_driver) FROM fx;
SET LOCAL ROLE authenticated;
SELECT is(api.marketplace_award_respond_v1(solo_award, 'accepted') ->> 'ok', 'true', 'an independent driver answers their own award') FROM awards;
SELECT is(api.marketplace_offer_submit_v1(gen_random_uuid()) #>> '{error,code}', 'request_not_found', 'and may bid');
RESET ROLE;
SELECT ok(public.user_has_capability_v1('marketplace_participants.write', 'tenant', solo)
  AND public.user_has_capability_v1('marketplace_work_packages.write', 'tenant', solo), 'and keeps the other provider rights') FROM fx;
SELECT ok('independent_driver' = ANY(public.resolve_role_keys_v1('{"assignments":{"user_type":{"driver":["driver"]}}}', solo_driver, 'driver')),
  'a sole-user approved application receives the independent role') FROM fx;
SELECT ok(public.user_has_capability_v1('tasks.complete', 'tenant', solo), 'and the driver rights') FROM fx;

UPDATE public.marketplace_participant_requests SET status = 'rejected' WHERE approved_user_id = (SELECT solo_driver FROM fx);
SELECT ok(NOT public.user_has_capability_v1('marketplace_awards.write', 'tenant', solo), 'without an approved application there are no such rights') FROM fx;

SELECT is(public.resolve_role_keys_v1('{"assignments":{"user_type":{"driver":["driver"]}}}', company_driver, 'driver'), ARRAY['driver'],
  'a company driver has the driver role alone') FROM fx;
SELECT is(public.resolve_role_keys_v1(jsonb_build_object('assignments', jsonb_build_object('user_id', jsonb_build_object(company_driver, '["ops_admin"]'::jsonb))),
  company_driver, 'driver'), ARRAY['ops_admin'], 'a role given to one person still wins') FROM fx;
SELECT ok(NOT EXISTS (
  SELECT 1 FROM public.settings s, jsonb_array_elements(s.cached_value->'roles') role
   WHERE s.category = 'access_control_policy' AND role->>'key' = 'driver'
     AND role->'capability_keys' ?| ARRAY['marketplace_awards.write', 'marketplace_offers.write']),
  'no stored policy gives them to drivers');

SELECT * FROM finish();
ROLLBACK;
