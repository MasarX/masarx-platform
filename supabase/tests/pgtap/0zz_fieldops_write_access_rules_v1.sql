-- FieldOps writes are refused unless the caller may act on that stop, parcel or hold.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT no_plan();

CREATE TEMP TABLE ids AS
SELECT key, gen_random_uuid() AS id
FROM unnest(ARRAY[
  'org', 'foreign_org', 'client', 'branch', 'run', 'stop', 'shipment', 'box', 'unplanned_shipment',
  'hold', 'driver', 'other_driver', 'dispatcher', 'supervisor', 'loader', 'no_role_loader',
  'client_user', 'foreign_driver', 'driver_key'
]) AS key;
GRANT SELECT ON ids TO authenticated;

CREATE FUNCTION pg_temp.i(p_key TEXT) RETURNS UUID LANGUAGE sql AS $$ SELECT id FROM ids WHERE key = p_key $$;

CREATE FUNCTION pg_temp.act_as(p_key TEXT) RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', pg_temp.i(p_key)::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', pg_temp.i(p_key), 'role', 'authenticated')::text, true);
END $$;

CREATE FUNCTION pg_temp.reschedule(p_key UUID DEFAULT gen_random_uuid(), p_stop UUID DEFAULT pg_temp.i('stop'))
RETURNS TEXT LANGUAGE sql AS $$
  SELECT format('SELECT api.submit_fieldops_reschedule_v1(%L, %L, %L, %L, %L)', p_stop,
    '2027-01-10 09:00+03', '2027-01-10 11:00+03', 'Customer asked', p_key)
$$;
CREATE FUNCTION pg_temp.damage(p_parcel UUID) RETURNS TEXT LANGUAGE sql AS $$
  SELECT format('SELECT api.submit_fieldops_damage_hold_v1(%L, %L, %L, %L, gen_random_uuid())',
    p_parcel, 'crushed', 'Crushed corner', 'damage-hold/test.jpg')
$$;
CREATE FUNCTION pg_temp.decide() RETURNS TEXT LANGUAGE sql AS $$
  SELECT format('SELECT api.submit_fieldops_hold_decision_v1(%L, %L, NULL, gen_random_uuid())', pg_temp.i('hold'), 'reinduct')
$$;
CREATE FUNCTION pg_temp.incident(p_stop UUID) RETURNS TEXT LANGUAGE sql AS $$
  SELECT format('SELECT api.submit_fieldops_incident_v1(%L, %L, %L, %L, NULL, gen_random_uuid())',
    'collision', p_stop, 'low', 'Scratched bumper')
$$;
CREATE FUNCTION pg_temp.induct() RETURNS TEXT LANGUAGE sql AS $$
  SELECT format('SELECT api.induct_fieldops_parcel_v1(%L, %L, gen_random_uuid())', 'B-01',
    'PGTWA' || upper(left(pg_temp.i('shipment')::text, 8)))
$$;

DO $fixture$
DECLARE
  org UUID := pg_temp.i('org');
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  SELECT id, 'Write access fixture', 'pgt-wa-' || id FROM ids WHERE key IN ('org', 'foreign_org');
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (pg_temp.i('client'), org, 'Fixture client', 'pgt-wa-' || pg_temp.i('client'), 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  SELECT id, CASE key WHEN 'foreign_driver' THEN pg_temp.i('foreign_org') ELSE org END,
    id || '@example.test', key,
    CASE key WHEN 'dispatcher' THEN 'ops_admin' WHEN 'client_user' THEN 'client_admin' ELSE 'driver' END,
    'active', CASE key WHEN 'client_user' THEN 'client' ELSE 'tenant' END,
    CASE key WHEN 'client_user' THEN pg_temp.i('client') END
  FROM ids
  WHERE key IN ('driver', 'other_driver', 'dispatcher', 'supervisor', 'loader', 'no_role_loader', 'client_user', 'foreign_driver');
  INSERT INTO public.branches (id, organization_id, name, code, timezone)
  VALUES (pg_temp.i('branch'), org, 'Fixture branch', 'pgt-' || left(pg_temp.i('branch')::text, 8), 'UTC');

  PERFORM public.provision_rbac_roles_from_templates_v1(
    org, ARRAY['driver', 'supervisor', 'warehouse_operator'], pg_temp.i('driver'));
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT org, pg_temp.i(a.user_key), r.id
  FROM (VALUES ('supervisor', 'supervisor'), ('loader', 'warehouse_operator')) a(user_key, role_key)
  JOIN public.rbac_roles r ON r.organization_id = org AND r.key = a.role_key;
  INSERT INTO public.mobile_v2_active_role (user_id, organization_id, role_key) VALUES
    (pg_temp.i('supervisor'), org, 'supervisor'),
    (pg_temp.i('loader'), org, 'loader');

  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status, box_count, cod_amount)
  SELECT id, org, pg_temp.i('client'), 'PGTWA' || upper(left(id::text, 8)), 'delivery', 'out_for_delivery', 1, 0
  FROM ids WHERE key IN ('shipment', 'unplanned_shipment');
  INSERT INTO public.shipment_boxes (id, shipment_id, organization_id, client_id, box_number, barcode, status)
  VALUES (pg_temp.i('box'), pg_temp.i('shipment'), org, pg_temp.i('client'), 1, 'PGTWA:1', 'pending');
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date)
  VALUES (pg_temp.i('run'), org, pg_temp.i('branch'), pg_temp.i('driver'), 'in_progress', CURRENT_DATE);
  INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, sequence_order,
    planned_window_start_at, planned_window_end_at, metadata)
  VALUES (pg_temp.i('stop'), org, pg_temp.i('run'), pg_temp.i('client'), pg_temp.i('shipment'), 1,
    '2027-01-05 09:00+03', '2027-01-05 11:00+03', '{"parcels":1}');
  INSERT INTO public.shipment_holds (id, organization_id, parcel_id, reported_by_user_id, severity_id, status)
  VALUES (pg_temp.i('hold'), org, pg_temp.i('unplanned_shipment'), pg_temp.i('loader'), 'crushed', 'open');
END $fixture$;

-- Reschedule
SELECT pg_temp.act_as('other_driver');
SELECT throws_ok(pg_temp.reschedule(), '42501', NULL, 'A driver cannot reschedule a stop on another driver''s run');
SELECT pg_temp.act_as('loader');
SELECT throws_ok(pg_temp.reschedule(), '42501', NULL, 'A loader cannot reschedule a stop');
SELECT pg_temp.act_as('client_user');
SELECT throws_ok(pg_temp.reschedule(), '42501', NULL, 'A client user cannot reschedule a stop');
SELECT pg_temp.act_as('foreign_driver');
SELECT throws_ok(pg_temp.reschedule(), '42501', NULL, 'Another tenant cannot reschedule a stop');
SELECT is((SELECT planned_window_start_at FROM public.route_stops WHERE id = pg_temp.i('stop')),
  '2027-01-05 09:00+03'::timestamptz, 'Refused requests leave the planned window as it was');
SELECT pg_temp.act_as('driver');
SELECT throws_ok(pg_temp.reschedule(p_stop := gen_random_uuid()), '42501', NULL, 'An unknown stop is refused');
SELECT lives_ok(pg_temp.reschedule(pg_temp.i('driver_key')), 'The assigned driver can reschedule');
SELECT is((SELECT planned_window_start_at FROM public.route_stops WHERE id = pg_temp.i('stop')),
  '2027-01-10 09:00+03'::timestamptz, 'The new window is saved');
SELECT pg_temp.act_as('dispatcher');
SELECT lives_ok(pg_temp.reschedule(), 'A dispatcher with route write access can reschedule');
SELECT pg_temp.act_as('supervisor');
SELECT throws_ok(pg_temp.reschedule(), '42501', NULL, 'A supervisor without route write access cannot reschedule');

-- Damage hold
SELECT pg_temp.act_as('other_driver');
SELECT throws_ok(pg_temp.damage(pg_temp.i('box')), '42501', NULL, 'A driver cannot hold a parcel on another driver''s run');
SELECT pg_temp.act_as('client_user');
SELECT throws_ok(pg_temp.damage(pg_temp.i('box')), '42501', NULL, 'A client user cannot hold a parcel');
SELECT pg_temp.act_as('driver');
SELECT throws_ok(pg_temp.damage(pg_temp.i('unplanned_shipment')), '42501', NULL, 'A driver cannot hold a parcel that is not on their run');
SELECT lives_ok(pg_temp.damage(pg_temp.i('box')), 'The assigned driver can hold a box on their run');
SELECT lives_ok(pg_temp.damage(pg_temp.i('shipment')), 'The assigned driver can hold by shipment id');
SELECT pg_temp.act_as('loader');
SELECT lives_ok(pg_temp.damage(pg_temp.i('unplanned_shipment')), 'A loader with hold.write can hold a parcel before it is planned');
SELECT throws_ok(pg_temp.damage(gen_random_uuid()), '42501', NULL, 'A parcel that is not in the tenant is refused');

-- Hold decision
SELECT pg_temp.act_as('driver');
SELECT throws_ok(pg_temp.decide(), '42501', NULL, 'A driver without hold.write cannot decide a hold');
SELECT pg_temp.act_as('client_user');
SELECT throws_ok(pg_temp.decide(), '42501', NULL, 'A client user cannot decide a hold');
SELECT is((SELECT status FROM public.shipment_holds WHERE id = pg_temp.i('hold')), 'open', 'The hold is still open');
SELECT pg_temp.act_as('loader');
SELECT lives_ok(pg_temp.decide(), 'A loader with hold.write can decide a hold');

-- Incident
SELECT pg_temp.act_as('foreign_driver');
SELECT throws_ok(pg_temp.incident(pg_temp.i('stop')), '42501', NULL, 'An incident cannot name another tenant''s stop');
SELECT lives_ok(pg_temp.incident(NULL), 'An incident without a stop is accepted');
SELECT pg_temp.act_as('client_user');
SELECT throws_ok(pg_temp.incident(NULL), '42501', NULL, 'A client user cannot file a driver incident');
SELECT pg_temp.act_as('driver');
SELECT lives_ok(pg_temp.incident(pg_temp.i('stop')), 'A driver can report an incident on their stop');

-- Induction
SELECT pg_temp.act_as('driver');
SELECT throws_ok(pg_temp.induct(), '42501', NULL, 'A driver cannot induct a parcel');
SELECT pg_temp.act_as('no_role_loader');
SELECT throws_ok(pg_temp.induct(), '42501', NULL, 'Induction needs an active loader role');
SELECT pg_temp.act_as('loader');
SELECT lives_ok(pg_temp.induct(), 'An active loader can induct a parcel');

-- A queued write that already succeeded settles after the run is reassigned; a new one is refused.
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true), set_config('request.jwt.claim.role', 'service_role', true),
  set_config('request.jwt.claims', '{"role":"service_role"}', true);
UPDATE public.route_runs SET driver_user_id = pg_temp.i('other_driver') WHERE id = pg_temp.i('run');
SELECT pg_temp.act_as('driver');
SELECT is(api.submit_fieldops_reschedule_v1(pg_temp.i('stop'), '2027-01-10 09:00+03', '2027-01-10 11:00+03',
  'Customer asked', pg_temp.i('driver_key'))->>'state', 'replayed', 'A replayed key returns its stored result');
SELECT throws_ok(pg_temp.reschedule(), '42501', NULL, 'The former driver cannot reschedule after reassignment');

SELECT ok(
  NOT has_function_privilege('authenticated', 'public.fieldops_stop_action_allowed_v1(uuid,text)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.fieldops_can_write_holds_v1(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.fieldops_parcel_hold_allowed_v1(uuid,uuid)', 'EXECUTE'),
  'The access helpers are not callable by clients');

SELECT * FROM finish();
ROLLBACK;
