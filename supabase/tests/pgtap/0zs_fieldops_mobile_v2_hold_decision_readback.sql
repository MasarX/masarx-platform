-- pgTAP: FieldOps Mobile V2 hold-decision same-context readback.

SET search_path TO public, pgtap, extensions, pg_temp;
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(10);

CREATE FUNCTION pg_temp.run_checks()
RETURNS SETOF text
LANGUAGE plpgsql
AS $$
DECLARE
  v_org UUID := gen_random_uuid();
  v_user UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid();
  v_hold UUID := gen_random_uuid();
  v_discard_hold UUID := gen_random_uuid();
  v_branch UUID := gen_random_uuid();
  v_route UUID := gen_random_uuid();
  v_ship UUID := gen_random_uuid();
  v_discard_ship UUID := gen_random_uuid();
  v_hold_role UUID;
  v_idem UUID := gen_random_uuid();
  v_idem_discard UUID := gen_random_uuid();
  v_idem_repeat UUID := gen_random_uuid();
  v_before JSONB;
  v_after JSONB;
  v_resp JSONB;
  v_discard_resp JSONB;
  v_decider_role UUID;
  v_decider_branch UUID := gen_random_uuid();
  v_decider_route UUID := gen_random_uuid();
BEGIN
  EXECUTE 'RESET ROLE';

  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);

  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'pgTAP mobile hold decision', 'pgt-mv2-hold-' || substr(v_org::text, 1, 8));

  PERFORM set_config('app.organization_onboarding_source', '', true);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status)
  VALUES (
    v_user,
    v_org,
    'pgt-mv2-hold-' || substr(v_user::text, 1, 8) || '@e.test',
    'Mobile Hold Driver',
    'fieldops_money_driver',
    'active'
  );

  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (
    v_client,
    v_org,
    'pgTAP mobile hold decision client',
    'pgt-mv2-hold-client-' || substr(v_client::text, 1, 8),
    'active'
  );

  INSERT INTO public.senders (id, client_id, name, brand_name, auto_provisioned, status)
  VALUES (
    v_sender,
    v_client,
    'pgTAP mobile hold decision sender',
    'pgTAP mobile hold decision sender',
    TRUE,
    'active'
  );

  PERFORM public.bootstrap_tenant_onboarding_v1(
    v_org,
    'pgtap:fieldops-mobile-hold-decision-readback-fixture-bootstrap'
  );

  -- The hold queue is scoped: the driver reads holds on parcels of routes
  -- assigned to them, with hold.read.
  INSERT INTO public.rbac_roles (organization_id, key, name, metadata)
  VALUES (v_org, 'pgt_hold_driver', 'Hold queue driver', jsonb_build_object('mobile_v2_role', 'driver'))
  RETURNING id INTO v_hold_role;
  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  SELECT v_org, v_hold_role, permission.id
  FROM public.lookup_values permission
  JOIN public.lookup_definitions definition
    ON definition.id = permission.lookup_definition_id AND definition.category = 'rbac_permission'
  WHERE permission.organization_id IS NULL AND permission.value = 'hold.read';
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  VALUES (v_org, v_user, v_hold_role);

  INSERT INTO public.branches (id, organization_id, code, name, timezone)
  VALUES (v_branch, v_org, 'pgt-' || left(v_branch::text, 8), 'Hold decision warehouse', 'UTC');
  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status) VALUES
    (v_ship, v_org, v_client, 'PGTHOLD' || upper(left(replace(v_ship::text, '-', ''), 8)), 'delivery', 'pending'),
    (v_discard_ship, v_org, v_client, 'PGTHOLD' || upper(left(replace(v_discard_ship::text, '-', ''), 8)), 'delivery', 'pending');
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date)
  VALUES (v_route, v_org, v_branch, v_user, 'planned', CURRENT_DATE);
  INSERT INTO public.route_stops (organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order) VALUES
    (v_org, v_route, v_client, v_ship, 'delivery', 1),
    (v_org, v_route, v_client, v_discard_ship, 'delivery', 2);

  INSERT INTO public.shipment_holds (
    id, organization_id, parcel_id, reported_by_user_id, severity_id, status, note, photo_storage_path
  )
  VALUES
    (v_hold, v_org, v_ship, v_user, 'crushed', 'open', 'hold decision reinduct readback', v_org || '/hold/reinduct.jpg'),
    (v_discard_hold, v_org, v_discard_ship, v_user, 'destroyed', 'open', 'hold decision discard readback', v_org || '/hold/discard.jpg');

  -- Hold decisions need hold.write and a hold on a route assigned to the
  -- caller. Parcels already on a route keep their stop.
  INSERT INTO public.rbac_roles (organization_id, key, name, metadata)
  VALUES (v_org, 'pgt_hold_decider', 'Hold decision driver', jsonb_build_object('mobile_v2_role', 'driver'))
  RETURNING id INTO v_decider_role;
  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  SELECT v_org, v_decider_role, permission.id
  FROM public.lookup_values permission
  JOIN public.lookup_definitions definition
    ON definition.id = permission.lookup_definition_id AND definition.category = 'rbac_permission'
  WHERE permission.organization_id IS NULL AND permission.value = 'hold.write';
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  VALUES (v_org, v_user, v_decider_role);
  INSERT INTO public.branches (id, organization_id, code, name, timezone)
  VALUES (v_decider_branch, v_org, 'pgt-' || left(v_decider_branch::text, 8), 'Hold decider branch', 'UTC');
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date)
  VALUES (v_decider_route, v_org, v_decider_branch, v_user, 'planned', CURRENT_DATE);
  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status)
  SELECT hold.parcel_id, v_org, v_client,
         'PGTDECIDE' || upper(left(replace(hold.parcel_id::text, '-', ''), 10)), 'delivery', 'pending'
  FROM public.shipment_holds hold
  WHERE hold.id IN (v_hold, v_discard_hold)
  ON CONFLICT (id, client_id) DO NOTHING;
  INSERT INTO public.route_stops (organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order)
  SELECT v_org, v_decider_route, v_client, hold.parcel_id, 'delivery', row_number() OVER (ORDER BY hold.id)
  FROM public.shipment_holds hold
  WHERE hold.id IN (v_hold, v_discard_hold)
    AND NOT EXISTS (
      SELECT 1 FROM public.route_stops rs
      WHERE (rs.organization_id, rs.client_id, rs.shipment_id) = (v_org, v_client, hold.parcel_id)
    );

  EXECUTE 'SET LOCAL ROLE authenticated';
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_user::text, 'role', 'authenticated')::text,
    true
  );

  v_before := api.resolve_fieldops_hold_v1('driver', '{}'::jsonb);
  RETURN NEXT ok(
    EXISTS (
      SELECT 1
        FROM jsonb_array_elements(v_before) AS item(row)
       WHERE item.row->>'id' = v_hold::text
    ),
    'resolve_fieldops_hold_v1 exposes open hold before decision'
  );

  v_resp := api.submit_fieldops_hold_decision_v1(v_hold, 'reinduct', NULL, v_idem);
  v_after := api.resolve_fieldops_hold_v1('driver', '{}'::jsonb);

  RETURN NEXT ok(
    (v_resp->>'ok')::boolean
    AND v_resp->>'state' = 'reinduct'
    AND v_resp->>'hold_status' = 'resolved'
    AND v_resp ? 'decision_log_id',
    'submit_fieldops_hold_decision_v1 returns resolved readback metadata'
  );

  RETURN NEXT ok(
    NOT EXISTS (
      SELECT 1
        FROM jsonb_array_elements(v_after) AS item(row)
       WHERE item.row->>'id' = v_hold::text
    ),
    'resolve_fieldops_hold_v1 removes decided hold after backend mutation'
  );

  EXECUTE 'RESET ROLE';

  RETURN NEXT ok(
    EXISTS (
      SELECT 1
        FROM public.shipment_holds h
       WHERE h.id = v_hold
         AND h.organization_id = v_org
         AND h.status = 'resolved'
         AND h.resolved_at IS NOT NULL
         AND h.decision_log_id = (v_resp->>'decision_log_id')::uuid
         AND h.metadata#>>'{latest_mobile_v2_hold_decision,action}' = 'reinduct'
    ),
    'shipment_holds carries canonical resolved status and decision metadata'
  );

  RETURN NEXT ok(
    EXISTS (
      SELECT 1
        FROM public.decision_log d
       WHERE d.id = (v_resp->>'decision_log_id')::uuid
         AND d.organization_id = v_org
         AND d.decision_category = 'fieldops_hold_decision'
         AND d.resource_id = v_hold
         AND d.decision_outcome = 'reinduct'
         AND d.performed_by_system = 'fieldops_mobile_v2'
    ),
    'decision_log records Mobile V2 hold-decision lineage'
  );

  EXECUTE 'SET LOCAL ROLE authenticated';

  RETURN NEXT throws_ok(
    format(
      'SELECT api.submit_fieldops_hold_decision_v1(%L::uuid, %L, NULL, %L::uuid)',
      v_hold,
      'escalate',
      v_idem_repeat
    ),
    '22023',
    NULL,
    'already decided hold rejects a second non-idempotent decision'
  );

  v_discard_resp := api.submit_fieldops_hold_decision_v1(
    v_discard_hold,
    'discard',
    'Mobile V2 discard readback pgtap note',
    v_idem_discard
  );

  EXECUTE 'RESET ROLE';

  RETURN NEXT ok(
    v_discard_resp->>'hold_status' = 'discarded'
    AND EXISTS (
      SELECT 1
        FROM public.shipment_holds h
       WHERE h.id = v_discard_hold
         AND h.status = 'discarded'
         AND h.metadata#>>'{latest_mobile_v2_hold_decision,note}' = 'Mobile V2 discard readback pgtap note'
    ),
    'discard action requires and persists the operator note'
  );

  EXECUTE 'SET LOCAL ROLE authenticated';

  RETURN NEXT throws_ok(
    format(
      'SELECT api.submit_fieldops_hold_decision_v1(%L::uuid, %L, NULL, %L::uuid)',
      gen_random_uuid(),
      'reinduct',
      gen_random_uuid()
    ),
    '42501',
    NULL,
    'unknown or cross-tenant hold is denied'
  );

  RETURN NEXT ok(
    has_function_privilege('authenticated', 'api.submit_fieldops_hold_decision_v1(uuid,text,text,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.submit_fieldops_hold_decision_v1(uuid,text,text,uuid)', 'EXECUTE'),
    'api.submit_fieldops_hold_decision_v1 grants authenticated only'
  );

  RETURN NEXT ok(
    has_function_privilege('authenticated', 'api.resolve_fieldops_hold_v1(text,jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'api.resolve_fieldops_hold_v1(text,jsonb)', 'EXECUTE'),
    'api.resolve_fieldops_hold_v1 grants authenticated only'
  );
END;
$$;

SELECT * FROM pg_temp.run_checks();

SELECT * FROM finish();
ROLLBACK;
