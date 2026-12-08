BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(4);

CREATE FUNCTION pg_temp.check_fieldops_lookup_and_cash_policy() RETURNS SETOF TEXT
LANGUAGE plpgsql AS $fixture$
DECLARE
  v_org UUID := gen_random_uuid();
  v_actor UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_recipient UUID := gen_random_uuid();
  v_address UUID := gen_random_uuid();
  v_shipment UUID := gen_random_uuid();
  v_lookup_driver UUID := gen_random_uuid();
  v_lookup_role UUID;
  v_branch UUID := gen_random_uuid();
  v_route UUID := gen_random_uuid();
  v_policy JSONB;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', TRUE);
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Synthetic FieldOps tenant', 'fieldops-policy-' || v_org);
  PERFORM set_config('app.organization_onboarding_source', '', TRUE);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status)
  VALUES (v_actor, v_org, 'fieldops-' || v_actor || '@example.test', 'Synthetic driver', 'driver', 'active');
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, v_org, 'Synthetic FieldOps client', 'fieldops-client-' || v_client, 'active');
  INSERT INTO public.recipients (id, organization_id, client_id, name, phone_number)
  VALUES (v_recipient, v_org, v_client, 'Synthetic recipient', '+12025550100');
  INSERT INTO public.addresses (id, organization_id, client_id, raw_input, city, province, validation_status)
  VALUES (v_address, v_org, v_client, 'Synthetic destination', 'Fixture city', 'Fixture province', 'pending');
  INSERT INTO public.shipments (
    id, organization_id, client_id, recipient_id, destination_address_id,
    service_type, tracking_number, client_reference_number, status
  ) VALUES (
    v_shipment, v_org, v_client, v_recipient, v_address,
    'delivery', 'TRACK-FIXTURE', 'CLIENT-FIXTURE', 'pending'
  );

  -- Lookup is scoped: a driver with shipments.read finds shipments on routes
  -- assigned to them. A second driver keeps v_actor without a route for the
  -- cash drop default below.
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status)
  VALUES (v_lookup_driver, v_org, 'fieldops-' || v_lookup_driver || '@example.test', 'Synthetic lookup driver', 'driver', 'active');
  INSERT INTO public.rbac_roles (organization_id, key, name, metadata)
  VALUES (v_org, 'pgt_lookup_driver', 'Lookup driver', jsonb_build_object('mobile_v2_role', 'driver'))
  RETURNING id INTO v_lookup_role;
  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  SELECT v_org, v_lookup_role, permission.id
  FROM public.lookup_values permission
  JOIN public.lookup_definitions definition
    ON definition.id = permission.lookup_definition_id AND definition.category = 'rbac_permission'
  WHERE permission.organization_id IS NULL AND permission.value = 'shipments.read';
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  VALUES (v_org, v_lookup_driver, v_lookup_role);
  INSERT INTO public.branches (id, organization_id, code, name, timezone)
  VALUES (v_branch, v_org, 'pgt-' || left(v_branch::text, 8), 'Lookup warehouse', 'UTC');
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date)
  VALUES (v_route, v_org, v_branch, v_lookup_driver, 'planned', CURRENT_DATE);
  INSERT INTO public.route_stops (organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order)
  VALUES (v_org, v_route, v_client, v_shipment, 'delivery', 1);

  v_policy := public.resolve_settings('mobile_cash_policy', 'global', NULL);
  PERFORM public.upsert_settings_value_v1(
    'mobile_cash_policy', 'tenant', v_org,
    v_policy || '{"safe_location":"Fixture safe","default_expected_sar":17}'::jsonb,
    1, 'Exercise tenant cash policy readback'
  );

  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_lookup_driver)::text, TRUE);
  PERFORM set_config('request.jwt.claim.sub', v_lookup_driver::text, TRUE);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  RETURN NEXT is(api.resolve_fieldops_lookup_v1('driver', '{}', 'CLIENT-FIXTURE') #>> '{records,0,id}', v_shipment::text,
    'FieldOps finds shipments on the driver route by client reference');
  RETURN NEXT is(api.resolve_fieldops_lookup_v1('driver', '{}', 'Synthetic recipient') #>> '{records,0,area}', 'Fixture city',
    'FieldOps recipient lookup returns the shipment destination city');

  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_actor)::text, TRUE);
  PERFORM set_config('request.jwt.claim.sub', v_actor::text, TRUE);
  RETURN NEXT is(api.resolve_fieldops_cash_drop_v1() ->> 'safe_location', 'Fixture safe',
    'cash drop reads the tenant safe location');
  RETURN NEXT is(api.resolve_fieldops_cash_drop_v1() ->> 'expected_sar', '17',
    'cash drop uses the tenant default when no route is assigned');
END;
$fixture$;

SELECT * FROM pg_temp.check_fieldops_lookup_and_cash_policy();
SELECT * FROM finish();
ROLLBACK;
