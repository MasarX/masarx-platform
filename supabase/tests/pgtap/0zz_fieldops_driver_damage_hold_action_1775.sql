BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL TIME ZONE 'UTC';
SELECT no_plan();

CREATE FUNCTION pg_temp.fieldops_driver_damage_hold_action_1775() RETURNS SETOF TEXT
LANGUAGE plpgsql AS $test$
DECLARE
  org UUID := gen_random_uuid();
  other_org UUID := gen_random_uuid();
  client UUID := gen_random_uuid();
  branch UUID := gen_random_uuid();
  std_driver UUID := gen_random_uuid();
  no_complete_driver UUID := gen_random_uuid();
  supervisor UUID := gen_random_uuid();
  loader UUID := gen_random_uuid();
  other_driver UUID := gen_random_uuid();
  foreign_driver UUID := gen_random_uuid();
  run UUID := gen_random_uuid();
  skipped_run UUID := gen_random_uuid();
  no_complete_run UUID := gen_random_uuid();
  open_stop UUID;
  no_complete_stop UUID := gen_random_uuid();
  no_complete_shipment UUID := gen_random_uuid();
  shipment UUID;
  stop UUID;
  box UUID;
  tracking TEXT;
  recorded_at CONSTANT TIMESTAMPTZ := '2026-12-06 11:00:00+00';
  seq INT := 0;
  policy JSONB;
  policy_schema INT;
  fixture RECORD;
  denied RECORD;
  detail JSONB;
  cases JSONB := '[]'::jsonb;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'Driver damage hold fixture', 'pgt-1775-' || id
  FROM unnest(ARRAY[org, other_org]) AS o(id);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, tenant, id || '@example.test', 'Driver damage hold user', user_type, 'active', 'tenant'
  FROM (VALUES
    (std_driver, org, 'driver'),
    (no_complete_driver, org, 'driver'),
    (supervisor, org, 'driver'),
    (loader, org, 'driver'),
    (other_driver, org, 'driver'),
    (foreign_driver, other_org, 'driver')
  ) a(id, tenant, user_type);

  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (client, org, 'Fixture client', 'pgt-1775-' || client, 'active');

  INSERT INTO public.branches (id, organization_id, name, code, timezone)
  VALUES (branch, org, 'Fixture branch', 'pgt-' || left(branch::text, 8), 'UTC');

  PERFORM public.provision_rbac_roles_from_templates_v1(org, ARRAY['driver', 'supervisor'], std_driver);
  INSERT INTO public.rbac_roles (organization_id, key, name)
  VALUES (org, 'loader', 'Loader');

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT org, a.id, r.id
  FROM (VALUES
    (std_driver, 'driver'),
    (no_complete_driver, 'driver'),
    (supervisor, 'supervisor'),
    (loader, 'loader'),
    (other_driver, 'driver')
  ) a(id, role_key)
  JOIN public.rbac_roles r ON r.organization_id = org AND r.key = a.role_key;

  INSERT INTO public.mobile_v2_active_role (user_id, organization_id, role_key) VALUES
    (supervisor, org, 'supervisor'),
    (loader, org, 'loader');

  -- Keep std_driver on the default standard driver role (no user_id override, no hold.write).
  policy := public.resolve_settings_merged('access_control_policy', 'tenant', org);
  SELECT version INTO STRICT policy_schema
  FROM public.schema_registry
  WHERE category = 'access_control_policy' AND is_active
  ORDER BY version DESC
  LIMIT 1;
  SELECT jsonb_set(
    jsonb_set(policy, '{roles}', policy->'roles' || jsonb_agg(DISTINCT jsonb_build_object(
      'key', role_key,
      'label', role_key,
      'capability_keys', caps::jsonb
    ))),
    '{assignments,user_id}',
    COALESCE(policy #> '{assignments,user_id}', '{}'::jsonb) ||
      jsonb_object_agg(id::text, jsonb_build_array(role_key))
  )
  INTO policy
  FROM (VALUES
    (no_complete_driver, 'dmg_action_driver_no_complete', '["routes.read","tasks.read"]'),
    (supervisor, 'dmg_action_supervisor', '["routes.read","routes.write","shipments.read","tasks.read","tasks.complete"]'),
    (loader, 'dmg_action_loader', '["routes.read","routes.write","shipments.read","tasks.read","hold.write"]')
  ) a(id, role_key, caps);
  PERFORM public.upsert_settings_value_v1(
    'access_control_policy', 'tenant', org, policy, policy_schema, 'Driver damage hold action 1775 fixture'
  );

  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date, ended_at) VALUES
    (run, org, branch, std_driver, 'in_progress', CURRENT_DATE, NULL),
    (skipped_run, org, branch, std_driver, 'completed', recorded_at::date, recorded_at),
    (no_complete_run, org, branch, no_complete_driver, 'in_progress', CURRENT_DATE, NULL),
    (gen_random_uuid(), org, branch, other_driver, 'in_progress', CURRENT_DATE, NULL);

  FOR fixture IN SELECT * FROM (VALUES
    ('pending', 'open', TRUE),
    ('held', 'held', TRUE),
    ('failed', 'failed', TRUE),
    ('partial', 'partial', TRUE),
    ('pending', 'skipped', TRUE),
    ('done', 'delivered', FALSE),
    ('rto', 'returned', FALSE),
    ('cancelled', 'cancelled', FALSE)
  ) f(raw_state, state, allows_damage_hold) LOOP
    shipment := gen_random_uuid();
    stop := gen_random_uuid();
    box := gen_random_uuid();
    tracking := 'PGT1775' || upper(left(shipment::text, 8));
    seq := seq + 1;

    IF fixture.state = 'open' THEN
      open_stop := stop;
    END IF;

    INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status, box_count, cod_amount)
    VALUES (shipment, org, client, tracking, 'delivery', 'out_for_delivery', 1, 0);

    INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, sequence_order, metadata)
    VALUES (
      stop,
      org,
      CASE WHEN fixture.state = 'skipped' THEN skipped_run ELSE run END,
      client,
      shipment,
      seq,
      jsonb_build_object('status', fixture.raw_state, 'parcels', 1)
    );

    INSERT INTO public.shipment_boxes (id, shipment_id, organization_id, client_id, box_number, barcode, status)
    VALUES (box, shipment, org, client, 1, tracking || ':1', 'pending');

    IF fixture.state = 'skipped' THEN
      UPDATE public.route_runs
      SET metadata = jsonb_build_object(
        'route_closeout', jsonb_build_object('remaining_stop_ids', jsonb_build_array(stop))
      )
      WHERE id = skipped_run;
    END IF;

    cases := cases || jsonb_build_array(jsonb_build_object(
      'id', stop,
      'state', fixture.state,
      'allows_damage_hold', fixture.allows_damage_hold
    ));
  END LOOP;

  -- Open stop assigned to no_complete_driver (assigned driver lacking tasks.complete and hold.write).
  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status, box_count, cod_amount)
  VALUES (no_complete_shipment, org, client, 'PGT1775NC01', 'delivery', 'out_for_delivery', 1, 0);
  INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, sequence_order, metadata)
  VALUES (no_complete_stop, org, no_complete_run, client, no_complete_shipment, 1, jsonb_build_object('status', 'pending', 'parcels', 1));
  INSERT INTO public.shipment_boxes (id, shipment_id, organization_id, client_id, box_number, barcode, status)
  VALUES (gen_random_uuid(), no_complete_shipment, org, client, 1, 'PGT1775NC01:1', 'pending');

  -- 1. Standard assigned driver (user_type='driver', tasks.read + tasks.complete, NO hold.read/hold.write).
  PERFORM set_config('request.jwt.claim.sub', std_driver::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'sub', std_driver, 'role', 'authenticated', 'organization_id', org, 'access_scope_type', 'tenant'
  )::text, true);

  RETURN NEXT ok(
    public.user_has_capability_v1('tasks.read', 'tenant', org)
    AND public.user_has_capability_v1('tasks.complete', 'tenant', org)
    AND NOT public.user_has_capability_v1('hold.read', 'tenant', org)
    AND NOT public.user_has_capability_v1('hold.write', 'tenant', org),
    'Standard driver has tasks.read + tasks.complete and does not gain hold.read/hold.write'
  );

  SET LOCAL ROLE authenticated;
  FOR fixture IN SELECT * FROM jsonb_to_recordset(cases) f(id UUID, state TEXT, allows_damage_hold BOOLEAN) LOOP
    detail := api.resolve_fieldops_stop_detail_v1(fixture.id, 'driver');
    RETURN NEXT is(
      (detail #> '{closeout,allowed_actions}') ? 'flag_damage_hold',
      fixture.allows_damage_hold,
      'Assigned standard driver flag_damage_hold on ' || fixture.state || ' stop is ' || fixture.allows_damage_hold
    );
  END LOOP;
  RESET ROLE;

  -- 2. Assigned driver WITHOUT tasks.complete does not receive flag_damage_hold even on an open stop.
  PERFORM set_config('request.jwt.claim.sub', no_complete_driver::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'sub', no_complete_driver, 'role', 'authenticated', 'organization_id', org, 'access_scope_type', 'tenant'
  )::text, true);

  RETURN NEXT ok(
    NOT public.user_has_capability_v1('tasks.complete', 'tenant', org)
    AND NOT public.user_has_capability_v1('hold.write', 'tenant', org),
    'Assigned driver without tasks.complete lacks both tasks.complete and hold.write'
  );

  SET LOCAL ROLE authenticated;
  detail := api.resolve_fieldops_stop_detail_v1(no_complete_stop, 'driver');
  RETURN NEXT is(
    (detail #> '{closeout,allowed_actions}') ? 'flag_damage_hold',
    FALSE,
    'Assigned driver without tasks.complete does not get flag_damage_hold on open stop'
  );
  RESET ROLE;

  -- 3. Unassigned supervisor (tasks.read + tasks.complete, NO hold.write) still does NOT get flag_damage_hold.
  PERFORM set_config('request.jwt.claim.sub', supervisor::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'sub', supervisor, 'role', 'authenticated', 'organization_id', org, 'access_scope_type', 'tenant'
  )::text, true);

  SET LOCAL ROLE authenticated;
  FOR fixture IN SELECT * FROM jsonb_to_recordset(cases) f(id UUID, state TEXT, allows_damage_hold BOOLEAN) LOOP
    detail := api.resolve_fieldops_stop_detail_v1(fixture.id, 'supervisor');
    RETURN NEXT is(
      (detail #> '{closeout,allowed_actions}') ? 'flag_damage_hold',
      FALSE,
      'Unassigned supervisor without hold.write does not get flag_damage_hold on ' || fixture.state || ' stop'
    );
    RETURN NEXT is(
      (detail #> '{closeout,allowed_actions}') ? 'reschedule_stop',
      fixture.allows_damage_hold,
      'Unassigned supervisor keeps reschedule_stop on ' || fixture.state || ' stop'
    );
  END LOOP;
  RESET ROLE;

  -- 4. Unassigned loader (hold.write) still gets flag_damage_hold on eligible states only.
  PERFORM set_config('request.jwt.claim.sub', loader::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'sub', loader, 'role', 'authenticated', 'organization_id', org, 'access_scope_type', 'tenant'
  )::text, true);

  SET LOCAL ROLE authenticated;
  FOR fixture IN SELECT * FROM jsonb_to_recordset(cases) f(id UUID, state TEXT, allows_damage_hold BOOLEAN) LOOP
    detail := api.resolve_fieldops_stop_detail_v1(fixture.id, 'loader');
    RETURN NEXT is(
      (detail #> '{closeout,allowed_actions}') ? 'flag_damage_hold',
      fixture.allows_damage_hold,
      'Unassigned loader with hold.write flag_damage_hold on ' || fixture.state || ' stop is ' || fixture.allows_damage_hold
    );
  END LOOP;
  RESET ROLE;

  -- 5. Other driver, other tenant, and anon remain denied (NULL / 42501).
  FOR denied IN SELECT * FROM (VALUES
    (other_driver, 'unassigned same-tenant driver', 'authenticated', org),
    (foreign_driver, 'other-tenant driver', 'authenticated', other_org),
    (NULL::uuid, 'anonymous caller', 'anon', NULL::uuid)
  ) d(id, label, db_role, tenant) LOOP
    PERFORM set_config('request.jwt.claim.sub', COALESCE(denied.id::text, ''), true);
    PERFORM set_config('request.jwt.claim.role', denied.db_role, true);
    PERFORM set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object(
      'sub', denied.id, 'role', denied.db_role,
      'organization_id', denied.tenant,
      'access_scope_type', CASE WHEN denied.id IS NOT NULL THEN 'tenant' END
    ))::text, true);

    RETURN NEXT is(
      workflow_handlers.route_stop_state_readback_v1(open_stop, FALSE, 'driver'),
      NULL::jsonb,
      denied.label || ' is denied by route_stop_state_readback_v1'
    );

    EXECUTE format('SET LOCAL ROLE %I', denied.db_role);
    RETURN NEXT throws_ok(
      format('SELECT api.resolve_fieldops_stop_detail_v1(%L, %L)', open_stop, 'driver'),
      '42501',
      NULL,
      denied.label || ' cannot read stop detail'
    );
    RESET ROLE;
  END LOOP;
END;
$test$;

SELECT ok(
  NOT has_function_privilege('anon', 'workflow_handlers.route_stop_state_readback_v1(uuid,boolean,text)', 'EXECUTE')
  AND has_function_privilege('authenticated', 'workflow_handlers.route_stop_state_readback_v1(uuid,boolean,text)', 'EXECUTE')
  AND has_function_privilege('ui_rpc_executor', 'workflow_handlers.route_stop_state_readback_v1(uuid,boolean,text)', 'EXECUTE'),
  'route_stop_state_readback_v1 grants match authenticated and ui_rpc_executor while revoking anon'
);
SELECT * FROM pg_temp.fieldops_driver_damage_hold_action_1775();
SELECT * FROM finish();
ROLLBACK;
