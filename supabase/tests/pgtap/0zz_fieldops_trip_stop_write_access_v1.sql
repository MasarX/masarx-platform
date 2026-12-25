-- Access follows 20261225020000 (reschedule, damage hold, incident) and
-- 20261225082500 (trip stages): anyone may report an incident at a stop of their
-- own tenant, hold.write places a hold without a branch membership, and only a
-- trip's own driver or routes.write moves it. The checks on evidence ownership
-- and on reusing a request key are this file's own.
BEGIN;
SET search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(41);

CREATE FUNCTION pg_temp.run_checks()
RETURNS SETOF TEXT LANGUAGE plpgsql AS $$
DECLARE
  tenant UUID := gen_random_uuid();
  foreign_tenant UUID := gen_random_uuid();
  owner_id UUID := gen_random_uuid();
  read_only_id UUID := gen_random_uuid();
  peer_id UUID := gen_random_uuid();
  foreign_id UUID := gen_random_uuid();
  loader_id UUID := gen_random_uuid();
  client UUID := gen_random_uuid();
  branch UUID := gen_random_uuid();
  other_branch UUID := gen_random_uuid();
  route UUID := gen_random_uuid();
  reader_route UUID := gen_random_uuid();
  stop UUID := gen_random_uuid();
  reader_stop UUID := gen_random_uuid();
  parcel UUID := gen_random_uuid();
  reader_parcel UUID := gen_random_uuid();
  photo TEXT := tenant || '/proof/' || stop || '/photo/' || gen_random_uuid() || '.jpg';
  loader_photo TEXT := tenant || '/proof/' || stop || '/photo/' || gen_random_uuid() || '.jpg';
  trip_key UUID := gen_random_uuid();
  incident_key UUID := gen_random_uuid();
  reschedule_key UUID := gen_random_uuid();
  hold_key UUID := gen_random_uuid();
  denied_key UUID := gen_random_uuid();
  window_start TIMESTAMPTZ := now() + interval '1 hour';
  window_end TIMESTAMPTZ := now() + interval '2 hours';
  actor RECORD;
  actor_photo TEXT;
  reply JSONB;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES
    (tenant, 'FieldOps access fixture', 'pgt-fops-' || tenant),
    (foreign_tenant, 'FieldOps other tenant', 'pgt-fops-' || foreign_tenant);
  PERFORM set_config('app.organization_onboarding_source', '', true);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  -- The reader must not get driver capabilities from the access policy.
  SELECT id, org, id || '@example.test', 'FieldOps fixture user',
    CASE WHEN id = read_only_id THEN 'billing_viewer' ELSE 'driver' END, 'active', 'tenant'
  FROM (VALUES (owner_id, tenant), (read_only_id, tenant), (peer_id, tenant),
               (loader_id, tenant), (foreign_id, foreign_tenant)) AS fixture(id, org);

  INSERT INTO public.rbac_roles (organization_id, key, name)
  VALUES (tenant, 'test_route_reader', 'Test route reader');
  INSERT INTO public.rbac_role_permissions (organization_id, role_id, permission_id)
  SELECT tenant, r.id, p.id
  FROM public.rbac_roles r
  JOIN public.lookup_definitions d ON d.category = 'rbac_permission'
  JOIN public.lookup_values p ON p.lookup_definition_id = d.id
    AND p.organization_id IS NULL AND p.value IN ('routes.read', 'tasks.read')
  WHERE r.organization_id = tenant AND r.key = 'test_route_reader';
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT tenant, read_only_id, id FROM public.rbac_roles
  WHERE organization_id = tenant AND key = 'test_route_reader';
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT fixture.org, fixture.id, role_grant.role_id
  FROM (VALUES (owner_id, tenant, 'driver'), (peer_id, tenant, 'driver'),
               (foreign_id, foreign_tenant, 'driver'), (loader_id, tenant, 'warehouse_operator')) AS fixture(id, org, template)
  CROSS JOIN LATERAL public.provision_rbac_roles_from_templates_v1(fixture.org, ARRAY[fixture.template], NULL) role_grant
  ON CONFLICT DO NOTHING;

  INSERT INTO public.clients (id, organization_id, name, slug)
  VALUES (client, tenant, 'Fixture client', 'pgt-fops-' || client);
  INSERT INTO public.branches (id, organization_id, code, name, timezone) VALUES
    (branch, tenant, 'pgt-' || left(branch::text, 8), 'Fixture branch', 'UTC'),
    (other_branch, tenant, 'pgt-' || left(other_branch::text, 8), 'Other fixture branch', 'UTC');
  INSERT INTO public.branch_memberships (branch_id, user_id, role_key)
  VALUES (other_branch, loader_id, 'warehouse_operator');
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date, planned_start_at) VALUES
    (route, tenant, branch, owner_id, 'planned', CURRENT_DATE, now()),
    (reader_route, tenant, branch, read_only_id, 'planned', CURRENT_DATE, now());
  INSERT INTO public.shipments (id, organization_id, client_id, service_type, tracking_number, box_count, status)
  SELECT id, tenant, client, 'delivery', 'PK-' || id, 1, 'pending'
  FROM unnest(ARRAY[parcel, reader_parcel]) AS fixture(id);
  INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, sequence_order) VALUES
    (stop, tenant, route, client, parcel, 1),
    (reader_stop, tenant, reader_route, client, reader_parcel, 1);
  INSERT INTO public.artifacts (organization_id, storage_bucket, storage_key, created_by_user_id, source_system, metadata)
  SELECT tenant, 'fieldops-evidence', path, id, 'fieldops_mobile_v2',
    jsonb_build_object('surface', 'mobile_v2_damage_hold', 'artifact_kind', 'photo', 'parcel_id', parcel, 'route_stop_id', stop)
  FROM (VALUES (photo, owner_id), (loader_photo, loader_id)) AS fixture(path, id);
  INSERT INTO storage.objects (bucket_id, name, owner)
  VALUES ('fieldops-evidence', photo, owner_id), ('fieldops-evidence', loader_photo, loader_id);

  FOR actor IN SELECT * FROM (VALUES
    ('wrong role on own route', read_only_id, tenant, reader_route, reader_stop, reader_parcel),
    ('same-tenant peer', peer_id, tenant, route, stop, parcel),
    ('another tenant', foreign_id, foreign_tenant, route, stop, parcel),
    ('anon', NULL::uuid, tenant, route, stop, parcel)
  ) AS fixture(label, id, org, route_id, stop_id, parcel_id)
  LOOP
    actor_photo := actor.org || '/proof/' || actor.stop_id || '/photo/' || gen_random_uuid() || '.jpg';
    IF actor.id IS NOT NULL THEN
      INSERT INTO public.artifacts (organization_id, storage_bucket, storage_key, created_by_user_id, source_system, metadata)
      VALUES (actor.org, 'fieldops-evidence', actor_photo, actor.id, 'fieldops_mobile_v2',
        jsonb_build_object('surface', 'mobile_v2_damage_hold', 'artifact_kind', 'photo',
          'parcel_id', actor.parcel_id, 'route_stop_id', actor.stop_id));
      INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('fieldops-evidence', actor_photo, actor.id);
    END IF;
    PERFORM set_config('request.jwt.claim.sub', COALESCE(actor.id::text, ''), true);
    PERFORM set_config('request.jwt.claim.role', CASE WHEN actor.id IS NULL THEN 'anon' ELSE 'authenticated' END, true);
    PERFORM set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object(
      'sub', actor.id, 'role', CASE WHEN actor.id IS NULL THEN 'anon' ELSE 'authenticated' END
    ))::text, true);
    IF actor.id IS NULL THEN
      SET LOCAL ROLE anon;
    ELSE
      SET LOCAL ROLE authenticated;
    END IF;
    RETURN NEXT throws_ok(format('SELECT api.advance_fieldops_trip_stage_v1(%L, %L, NULL, %L)',
      actor.route_id, 'gate-in', denied_key), '42501', NULL, 'Trip stage denies ' || actor.label);
    IF actor.org = tenant AND actor.id IS NOT NULL THEN
      RETURN NEXT is(api.submit_fieldops_incident_v1('collision', actor.stop_id, 'low', NULL, NULL, gen_random_uuid())->>'state',
        'low', 'Incident at a stop of the same tenant is accepted from ' || actor.label);
    ELSE
      RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_incident_v1(%L, %L, %L, NULL, NULL, %L)',
        'collision', actor.stop_id, 'low', denied_key), '42501', NULL, 'Incident denies ' || actor.label);
    END IF;
    RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_reschedule_v1(%L, %L, %L, NULL, %L)',
      actor.stop_id, window_start, window_end, denied_key), '42501', NULL, 'Reschedule denies ' || actor.label);
    RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_damage_hold_v1(%L, %L, %L, %L, %L)',
      actor.parcel_id, 'crushed', 'Fixture note', actor_photo, denied_key), '42501', NULL, 'Damage hold denies ' || actor.label);
    RESET ROLE;
  END LOOP;
  RETURN NEXT is((SELECT count(*) FROM public.decision_log WHERE correlation_id = denied_key), 0::bigint,
    'Denied calls persist no receipts');
  RETURN NEXT is((SELECT count(*) FROM public.route_runs
    WHERE id IN (route, reader_route) AND metadata->>'stage' IS NOT NULL), 0::bigint, 'Denied calls leave trip stages unchanged');
  RETURN NEXT is((SELECT count(*) FROM public.route_stops
    WHERE id IN (stop, reader_stop) AND planned_window_start_at IS NOT NULL), 0::bigint, 'Denied calls leave stop windows unchanged');
  RETURN NEXT is((SELECT count(*) FROM public.fieldops_v2_incidents WHERE stop_id IN (stop, reader_stop)
    AND reported_by_user_id NOT IN (read_only_id, peer_id)), 0::bigint,
    'Denied calls persist no incidents');
  RETURN NEXT is((SELECT count(*) FROM public.shipment_holds WHERE parcel_id IN (parcel, reader_parcel)), 0::bigint,
    'Denied calls persist no holds');

  PERFORM set_config('request.jwt.claim.sub', owner_id::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', owner_id, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(api.advance_fieldops_trip_stage_v1(route, 'gate-in', NULL, trip_key)->>'state', 'gate-in',
    'Assigned driver can advance their trip');
  RETURN NEXT is(api.advance_fieldops_trip_stage_v1(route, 'gate-in', NULL, trip_key)->>'state', 'replayed',
    'Trip replay accepts the same actor, trip and transition');
  RETURN NEXT throws_ok(format('SELECT api.advance_fieldops_trip_stage_v1(%L, %L, NULL, %L)',
    route, 'loading', trip_key), '23505', NULL, 'Trip replay requires the original transition');
  RETURN NEXT is(api.submit_fieldops_incident_v1('collision', stop, 'low', NULL, NULL, incident_key)->>'state', 'low',
    'Assigned driver can file an incident for their stop');
  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_incident_v1(%L, NULL, %L, NULL, NULL, %L)',
    'collision', 'low', incident_key), '42501', NULL, 'Incident replay requires the original stop');
  RETURN NEXT is(api.submit_fieldops_incident_v1('collision', NULL, 'low', NULL, NULL, gen_random_uuid())->>'state', 'low',
    'Driver can file a general incident without a stop');
  RETURN NEXT is(api.submit_fieldops_reschedule_v1(stop, window_start, window_end, NULL, reschedule_key)->>'state', 'rescheduled',
    'Assigned driver can reschedule their stop');
  RETURN NEXT is(api.submit_fieldops_reschedule_v1(stop, window_start, window_end, NULL, reschedule_key)->>'state', 'replayed',
    'Reschedule replay accepts the same actor, stop and window');
  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_reschedule_v1(%L, %L, %L, NULL, %L)',
    stop, window_start, window_end + interval '1 hour', reschedule_key), '42501', NULL, 'Reschedule replay requires the original window');
  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_reschedule_v1(%L, %L, %L, NULL, %L)',
    gen_random_uuid(), window_start, window_end, denied_key), '42501', NULL, 'Reschedule cannot issue a receipt for an unknown stop');
  RETURN NEXT is(public.user_has_permission_v1('hold.write', tenant), FALSE, 'Standard driver has no hold queue write permission');
  reply := api.submit_fieldops_damage_hold_v1(parcel, 'crushed', 'Fixture note', photo, hold_key);
  RETURN NEXT is(reply->>'state', 'open', 'Assigned driver can hold their parcel with registered evidence');
  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_damage_hold_v1(%L, %L, %L, %L, %L)',
    parcel, 'crushed', 'Fixture note', loader_photo, denied_key), '42501', NULL, 'Damage hold requires evidence owned by the actor');
  RESET ROLE;

  PERFORM set_config('request.jwt.claim.sub', loader_id::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', loader_id, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.advance_fieldops_trip_stage_v1(%L, %L, NULL, %L)',
    route, 'loading', denied_key), '42501', NULL, 'Loader without routes.write cannot advance a trip');
  RETURN NEXT is(api.submit_fieldops_damage_hold_v1(parcel, 'crushed', 'Fixture note', loader_photo, gen_random_uuid())->>'state', 'open',
    'hold.write can hold a parcel without membership at its branch');
  RESET ROLE;
  INSERT INTO public.branch_memberships (branch_id, user_id, role_key)
  VALUES (branch, loader_id, 'warehouse_operator');
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.advance_fieldops_trip_stage_v1(%L, %L, NULL, %L)',
    route, 'loading', denied_key), '42501', NULL, 'Branch membership does not let a loader advance a trip');
  RETURN NEXT is(api.submit_fieldops_damage_hold_v1(parcel, 'crushed', 'Fixture note', loader_photo, gen_random_uuid())->>'state', 'open',
    'Warehouse member can hold a parcel at their branch');
  RETURN NEXT throws_ok(format('SELECT api.submit_fieldops_damage_hold_v1(%L, %L, %L, %L, %L)',
    parcel, 'crushed', 'Fixture note', loader_photo, hold_key), '42501', NULL, 'Damage hold replay requires the original actor');
  RESET ROLE;
  RETURN NEXT is((SELECT count(*) FROM public.decision_log WHERE correlation_id = denied_key), 0::bigint,
    'Warehouse and invalid-stop refusals persist no receipts');

  RETURN NEXT ok(
    EXISTS (SELECT FROM public.route_runs WHERE id = route AND metadata->>'stage' = 'gate-in')
    AND EXISTS (SELECT FROM public.route_stops WHERE id = stop AND planned_window_start_at = window_start)
    AND EXISTS (SELECT FROM public.fieldops_v2_incidents WHERE stop_id = stop AND reported_by_user_id = owner_id)
    AND EXISTS (SELECT FROM public.shipment_holds WHERE parcel_id = parcel AND id = (reply->>'hold_id')::uuid
      AND reported_by_user_id = owner_id), 'Authorized writes persist the expected route, window, incident and hold'
  );
END;
$$;

SELECT * FROM pg_temp.run_checks();
SELECT * FROM finish();
ROLLBACK;
