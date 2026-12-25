-- settlements.read shows the organization's settlements to tenant users, and to nobody else.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT no_plan();

CREATE FUNCTION pg_temp.test_settlement_read() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  own_org uuid := gen_random_uuid();
  other_org uuid := gen_random_uuid();
  own_client uuid := gen_random_uuid();
  viewer uuid := gen_random_uuid();
  driver uuid := gen_random_uuid();
  client_viewer uuid := gen_random_uuid();
  policy jsonb;
  policy_version int;
  person record;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (own_org, 'Settlement Own', 'settle-read-' || own_org), (other_org, 'Settlement Other', 'settle-read-' || other_org);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES (own_client, own_org, 'Settlement Client', 'settle-read-' || own_client, 'active');
  INSERT INTO auth.users (id, email) SELECT id, id || '@example.test' FROM unnest(ARRAY[viewer, driver, client_viewer]) AS id ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  VALUES (viewer, own_org, viewer || '@example.test', 'Finance viewer', 'finance_viewer', 'active', 'tenant', NULL),
         (driver, own_org, driver || '@example.test', 'Driver', 'driver', 'active', 'tenant', NULL),
         (client_viewer, own_org, client_viewer || '@example.test', 'Client finance viewer', 'finance_viewer', 'active', 'client', own_client)
  ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, user_type = EXCLUDED.user_type, status = EXCLUDED.status,
    access_scope_type = EXCLUDED.access_scope_type, access_scope_id = EXCLUDED.access_scope_id;
  INSERT INTO public.settlement_batches (organization_id, kind, scope_type, status, client_id)
  VALUES (own_org, 'billing', 'client', 'open', own_client), (other_org, 'billing', 'client', 'open', NULL);

  FOR person IN SELECT * FROM (VALUES (viewer, 1, 'a finance viewer reads its own organization''s settlement'),
      (driver, 0, 'a driver does not gain settlements'), (client_viewer, 0, 'a client user does not read through the organization rule')) AS p(id, expected, label) LOOP
    PERFORM set_config('request.jwt.claim.sub', person.id::text, true), set_config('request.jwt.claim.role', 'authenticated', true),
      set_config('request.jwt.claims', jsonb_build_object('sub', person.id, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    RETURN NEXT is((SELECT count(*)::int FROM public.settlement_batches), person.expected, person.label);
    IF person.id = viewer THEN
      RETURN NEXT is((api.ui_list_resource_v1('settlement_batches', '{}', 10, 0)->>'total')::int, 1, 'the settlement list agrees with the policy');
    END IF;
    RESET ROLE;
  END LOOP;
END;
$test$;

SELECT * FROM pg_temp.test_settlement_read();
SELECT * FROM finish();
ROLLBACK;
