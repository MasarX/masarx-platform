BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL TIME ZONE 'UTC';
SELECT no_plan();

CREATE FUNCTION pg_temp.fieldops_held_parcel_readback_1767() RETURNS SETOF TEXT
LANGUAGE plpgsql AS $test$
DECLARE
  org UUID := gen_random_uuid();
  other_org UUID := gen_random_uuid();
  client UUID := gen_random_uuid();
  branch UUID := gen_random_uuid();
  driver UUID := gen_random_uuid();
  other_driver UUID := gen_random_uuid();
  foreign_driver UUID := gen_random_uuid();
  dispatcher UUID := gen_random_uuid();
  denied_role_user UUID := gen_random_uuid();
  inactive_dispatcher UUID := gen_random_uuid();
  run UUID := gen_random_uuid();
  shipment UUID := gen_random_uuid();
  stop UUID := gen_random_uuid();
  first_box UUID := gen_random_uuid();
  second_box UUID := gen_random_uuid();
  failed_shipment UUID := gen_random_uuid();
  failed_stop UUID := gen_random_uuid();
  failed_box UUID := gen_random_uuid();
  tracking TEXT := 'PGT1767' || upper(left(shipment::text, 8));
  failed_tracking TEXT := 'PGT1767F' || upper(left(failed_shipment::text, 7));
  recorded_at CONSTANT TIMESTAMPTZ := '2026-12-06 10:30:00+00';
  policy JSONB;
  policy_schema INT;
  hold_write JSONB;
  hold_id UUID;
  detail JSONB;
  console_row JSONB;
  held_parcel JSONB;
  unheld_parcel JSONB;
  console_held JSONB;
  console_unheld JSONB;
  denied RECORD;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'Held parcel fixture', 'pgt-1767-' || id FROM unnest(ARRAY[org, other_org]) AS o(id);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, tenant, id || '@example.test', 'Held parcel user', user_type, 'active', 'tenant'
  FROM (VALUES
    (driver, org, 'fieldops_money_driver'),
    (other_driver, org, 'driver'),
    (foreign_driver, other_org, 'driver'),
    (dispatcher, org, 'ops_admin'),
    (denied_role_user, org, 'driver'),
    (inactive_dispatcher, org, 'driver')
  ) a(id, tenant, user_type);

  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (client, org, 'Fixture client', 'pgt-1767-' || client, 'active');

  INSERT INTO public.branches (id, organization_id, name, code, timezone)
  VALUES (branch, org, 'Fixture branch', 'pgt-' || left(branch::text, 8), 'UTC');

  PERFORM public.provision_rbac_roles_from_templates_v1(org, ARRAY['driver', 'supervisor'], driver);
  INSERT INTO public.rbac_roles (organization_id, key, name) VALUES
    (org, 'dispatcher', 'Dispatcher'),
    (org, 'cashier', 'Cashier');

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT org, a.id, r.id
  FROM (VALUES
    (driver, 'driver'),
    (other_driver, 'driver'),
    (dispatcher, 'dispatcher'),
    (denied_role_user, 'cashier'),
    (inactive_dispatcher, 'dispatcher')
  ) a(id, role_key)
  JOIN public.rbac_roles r ON r.organization_id = org AND r.key = a.role_key;

  INSERT INTO public.mobile_v2_active_role (user_id, organization_id, role_key) VALUES
    (dispatcher, org, 'dispatcher'),
    (denied_role_user, org, 'cashier');

  policy := public.resolve_settings_merged('access_control_policy', 'tenant', org);
  SELECT version INTO STRICT policy_schema FROM public.schema_registry
  WHERE category = 'access_control_policy' AND is_active ORDER BY version DESC LIMIT 1;
  SELECT jsonb_set(jsonb_set(policy, '{roles}', policy->'roles' || jsonb_build_array(
    jsonb_build_object(
      'key', 'held_parcel_dispatcher',
      'label', 'held_parcel_dispatcher',
      'capability_keys', '["routes.read","routes.write","shipments.read","tasks.complete"]'::jsonb
    )
  )),
    '{assignments,user_id}', COALESCE(policy #> '{assignments,user_id}', '{}') ||
      jsonb_build_object(dispatcher::text, '["held_parcel_dispatcher"]'::jsonb))
  INTO policy;
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'tenant', org, policy, policy_schema, 'Held parcel 1767 fixture');

  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date)
  VALUES (run, org, branch, driver, 'in_progress', CURRENT_DATE),
    (gen_random_uuid(), org, branch, other_driver, 'in_progress', CURRENT_DATE);

  -- Open 2-parcel stop where both boxes remain status='pending' in shipment_boxes.
  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status, box_count, cod_amount)
  VALUES (shipment, org, client, tracking, 'delivery', 'out_for_delivery', 2, 0);
  INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, sequence_order, metadata)
  VALUES (stop, org, run, client, shipment, 1, jsonb_build_object('parcels', 2));
  INSERT INTO public.shipment_boxes (id, shipment_id, organization_id, client_id, box_number, barcode, status)
  VALUES
    (first_box, shipment, org, client, 1, tracking || ':1', 'pending'),
    (second_box, shipment, org, client, 2, tracking || ':2', 'pending');

  -- Failed stop with a held parcel carrying an invalid raw severity_id to verify no leak or fallback.
  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status, box_count, cod_amount)
  VALUES (failed_shipment, org, client, failed_tracking, 'delivery', 'delivery_failed', 1, 0);
  INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, sequence_order, metadata)
  VALUES (failed_stop, org, run, client, failed_shipment, 2, jsonb_build_object(
    'status', 'failed', 'parcels', 1,
    'last_proof', jsonb_build_object(
      'outcome', 'failed', 'submitted_at', recorded_at,
      'evidence', jsonb_build_object('reason_code', 'recipient_unavailable')
    )
  ));
  INSERT INTO public.shipment_boxes (id, shipment_id, organization_id, client_id, box_number, barcode, status)
  VALUES (failed_box, failed_shipment, org, client, 1, failed_tracking || ':1', 'pending');
  INSERT INTO public.shipment_holds (organization_id, parcel_id, reported_by_user_id, severity_id, status, created_at)
  VALUES (org, failed_box, driver, 'Invalid Raw Reason!', 'open', recorded_at);

  -- Insert a cross-tenant open hold for first_box to prove tenant isolation.
  INSERT INTO public.shipment_holds (organization_id, parcel_id, reported_by_user_id, severity_id, status, created_at)
  VALUES (other_org, first_box, foreign_driver, 'wet', 'open', now() + INTERVAL '5 seconds');

  INSERT INTO public.artifacts (organization_id, storage_bucket, storage_key, created_by_user_id, source_system, metadata)
  VALUES (org, 'fieldops-evidence', org || '/damage-hold/1767.jpg', driver, 'fieldops_mobile_v2',
    jsonb_build_object('surface', 'mobile_v2_damage_hold', 'artifact_kind', 'photo', 'parcel_id', second_box, 'route_stop_id', stop));
  INSERT INTO storage.objects (bucket_id, name, owner)
  VALUES ('fieldops-evidence', org || '/damage-hold/1767.jpg', driver);

  -- Submit a real damage hold on second_box as the assigned driver (with mixed case + padding).
  PERFORM set_config('request.jwt.claim.sub', driver::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'sub', driver, 'role', 'authenticated', 'organization_id', org, 'access_scope_type', 'tenant'
  )::text, true);

  SET LOCAL ROLE authenticated;
  hold_write := api.submit_fieldops_damage_hold_v1(
    second_box, ' Crushed ', 'Crushed corner', org || '/damage-hold/1767.jpg', gen_random_uuid()
  );
  hold_id := (hold_write->>'hold_id')::uuid;

  detail := api.resolve_fieldops_stop_detail_v1(stop, 'driver');
  SELECT p INTO held_parcel FROM jsonb_array_elements(detail->'parcels') p WHERE p->>'id' = second_box::text;
  SELECT p INTO unheld_parcel FROM jsonb_array_elements(detail->'parcels') p WHERE p->>'id' = first_box::text;

  RETURN NEXT ok(
    held_parcel @> jsonb_build_object(
      'id', second_box, 'state', 'held', 'status', 'damaged',
      'reason_code', 'crushed', 'hold_id', hold_id, 'hold_status', 'open'
    ) AND NULLIF(held_parcel->>'closed_at', '') IS NOT NULL,
    'FieldOps stop readback reports held parcel with held state, normalized reason_code, hold_id and hold_status'
  );
  RETURN NEXT ok(
    unheld_parcel @> jsonb_build_object('id', first_box, 'state', 'pending', 'status', 'pending')
    AND unheld_parcel->>'reason_code' IS NULL
    AND NOT (unheld_parcel ? 'hold_id')
    AND NOT (unheld_parcel ? 'hold_status'),
    'Unheld sibling parcel on the same stop stays pending and ignores cross-tenant holds'
  );
  RETURN NEXT is(
    detail #>> '{closeout,state}', 'open',
    'Holding one parcel leaves the parent stop open'
  );

  -- Verify held parcel with invalid severity_id on a failed stop never leaks raw text or stop failure reason_code.
  detail := api.resolve_fieldops_stop_detail_v1(failed_stop, 'driver');
  SELECT p INTO held_parcel FROM jsonb_array_elements(detail->'parcels') p WHERE p->>'id' = failed_box::text;
  RETURN NEXT ok(
    held_parcel->>'state' = 'held' AND held_parcel->>'reason_code' IS NULL,
    'Held parcel with invalid severity_id never leaks raw code or inherits parent stop failure reason_code'
  );
  RESET ROLE;

  -- Dispatcher reads the same stop through the Console manifest (route_stops_visible_v1).
  PERFORM set_config('request.jwt.claim.sub', dispatcher::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'sub', dispatcher, 'role', 'authenticated', 'organization_id', org, 'access_scope_type', 'tenant'
  )::text, true);

  SET LOCAL ROLE authenticated;
  console_row := api.ui_get_resource_v1('route_stops', stop);
  SELECT p INTO console_held FROM jsonb_array_elements(console_row #> '{metadata,parcel_states}') p WHERE p->>'id' = second_box::text;
  SELECT p INTO console_unheld FROM jsonb_array_elements(console_row #> '{metadata,parcel_states}') p WHERE p->>'id' = first_box::text;

  RETURN NEXT ok(
    console_held @> jsonb_build_object(
      'id', second_box, 'state', 'held', 'reason_code', 'crushed', 'hold_id', hold_id, 'hold_status', 'open'
    ),
    'Console route manifest shares the exact held parcel state, reason_code, hold_id and hold_status'
  );
  RETURN NEXT ok(
    console_unheld @> jsonb_build_object('id', first_box, 'state', 'pending')
    AND console_unheld->>'reason_code' IS NULL
    AND NOT (console_unheld ? 'hold_id'),
    'Console route manifest keeps the unheld sibling parcel pending'
  );
  RESET ROLE;

  -- Escalated hold remains held with hold_status='escalated'; resolved hold clears back to pending.
  UPDATE public.shipment_holds SET status = 'escalated' WHERE id = hold_id;
  PERFORM set_config('request.jwt.claim.sub', driver::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'sub', driver, 'role', 'authenticated', 'organization_id', org, 'access_scope_type', 'tenant'
  )::text, true);
  SET LOCAL ROLE authenticated;
  detail := api.resolve_fieldops_stop_detail_v1(stop, 'driver');
  SELECT p INTO held_parcel FROM jsonb_array_elements(detail->'parcels') p WHERE p->>'id' = second_box::text;
  RETURN NEXT ok(
    held_parcel @> jsonb_build_object('state', 'held', 'status', 'damaged', 'reason_code', 'crushed', 'hold_status', 'escalated'),
    'Escalated hold stays held with hold_status=escalated'
  );
  RESET ROLE;

  UPDATE public.shipment_holds SET status = 'resolved', resolved_at = now() WHERE id = hold_id;
  SET LOCAL ROLE authenticated;
  detail := api.resolve_fieldops_stop_detail_v1(stop, 'driver');
  SELECT p INTO held_parcel FROM jsonb_array_elements(detail->'parcels') p WHERE p->>'id' = second_box::text;
  RETURN NEXT ok(
    held_parcel @> jsonb_build_object('state', 'pending', 'status', 'pending')
    AND held_parcel->>'reason_code' IS NULL
    AND NOT (held_parcel ? 'hold_id'),
    'Resolved hold returns parcel to pending without stale hold fields'
  );
  RESET ROLE;

  -- Re-open the hold and verify denied roles fail closed on both the shared helper and FieldOps RPC.
  UPDATE public.shipment_holds SET status = 'open', resolved_at = NULL WHERE id = hold_id;

  FOR denied IN SELECT * FROM (VALUES
    (denied_role_user, 'denied cashier role', 'authenticated', 'cashier', org),
    (inactive_dispatcher, 'dispatcher without active role', 'authenticated', 'dispatcher', org),
    (other_driver, 'unassigned same-tenant driver', 'authenticated', 'driver', org),
    (foreign_driver, 'other-tenant driver', 'authenticated', 'driver', other_org),
    (NULL::uuid, 'anonymous caller', 'anon', 'driver', NULL::uuid)
  ) d(id, label, db_role, active_role, tenant) LOOP
    PERFORM set_config('request.jwt.claim.sub', COALESCE(denied.id::text, ''), true);
    PERFORM set_config('request.jwt.claim.role', denied.db_role, true);
    PERFORM set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object(
      'sub', denied.id, 'role', denied.db_role,
      'organization_id', denied.tenant,
      'access_scope_type', CASE WHEN denied.id IS NOT NULL THEN 'tenant' END
    ))::text, true);

    RETURN NEXT is(
      workflow_handlers.route_stop_state_readback_v1(stop, TRUE, denied.active_role),
      NULL::jsonb,
      denied.label || ' is denied by shared parcel hold readback'
    );

    EXECUTE format('SET LOCAL ROLE %I', denied.db_role);
    RETURN NEXT throws_ok(
      format('SELECT api.resolve_fieldops_stop_detail_v1(%L, %L)', stop, denied.active_role),
      '42501',
      NULL,
      denied.label || ' cannot read stop detail or held parcels'
    );
    RESET ROLE;
  END LOOP;
END;
$test$;

SELECT has_index(
  'public', 'shipment_holds', 'idx_shipment_holds_org_parcel_active_v1',
  'Active shipment_holds partial index exists for parcel hold readback'
);
SELECT ok(
  NOT has_function_privilege('anon', 'workflow_handlers.route_stop_state_readback_v1(uuid,boolean,text)', 'EXECUTE')
  AND has_function_privilege('authenticated', 'workflow_handlers.route_stop_state_readback_v1(uuid,boolean,text)', 'EXECUTE')
  AND has_function_privilege('ui_rpc_executor', 'workflow_handlers.route_stop_state_readback_v1(uuid,boolean,text)', 'EXECUTE'),
  'route_stop_state_readback_v1 grants match authenticated and ui_rpc_executor while revoking anon'
);
SELECT * FROM pg_temp.fieldops_held_parcel_readback_1767();
SELECT * FROM finish();
ROLLBACK;
