BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(22);

CREATE FUNCTION pg_temp.check_driver_delivery_kpis()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  tenant_id uuid := gen_random_uuid();
  other_tenant_id uuid := gen_random_uuid();
  actor_id uuid := gen_random_uuid();
  driver_id uuid := gen_random_uuid();
  empty_driver_id uuid := gen_random_uuid();
  other_driver_id uuid := gen_random_uuid();
  client_id uuid := gen_random_uuid();
  sender_id uuid := gen_random_uuid();
  route_run_id uuid := gen_random_uuid();
  first_shipment uuid := gen_random_uuid();
  second_shipment uuid := gen_random_uuid();
  completed_at timestamptz := date_trunc('day', statement_timestamp(), 'UTC');
  source_view regclass;
  sample record;
  listed jsonb;
  projected_driver jsonb;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug)
  VALUES (tenant_id, 'Synthetic fleet tenant', 'fleet-' || tenant_id),
         (other_tenant_id, 'Synthetic other fleet', 'fleet-' || other_tenant_id);
  PERFORM set_config('app.organization_onboarding_source', '', true);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (actor_id, tenant_id, actor_id || '@example.test', 'Synthetic fleet reader', 'ops_admin', 'active', 'tenant'),
         (driver_id, tenant_id, driver_id || '@example.test', 'Synthetic delivery driver', 'driver', 'active', 'tenant'),
         (empty_driver_id, tenant_id, empty_driver_id || '@example.test', 'Synthetic empty driver', 'driver', 'active', 'tenant'),
         (other_driver_id, other_tenant_id, other_driver_id || '@example.test', 'Synthetic other driver', 'driver', 'active', 'tenant');
  PERFORM public.provision_rbac_roles_from_templates_v1(tenant_id, ARRAY['ops_admin'], actor_id);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT tenant_id, actor_id, id, actor_id FROM public.rbac_roles
  WHERE organization_id = tenant_id AND key = 'ops_admin'
  ON CONFLICT DO NOTHING;

  INSERT INTO public.driver_profiles (organization_id, user_id, driver_code, status, metadata)
  VALUES (tenant_id, driver_id, driver_id::text, 'active', '{"deliveries_today":"ignored"}'),
         (tenant_id, empty_driver_id, empty_driver_id::text, 'active', '{}'),
         (other_tenant_id, other_driver_id, other_driver_id::text, 'active', '{}');
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (client_id, tenant_id, 'Synthetic fleet client', 'fleet-client-' || client_id, 'active');
  INSERT INTO public.senders (id, client_id, name, brand_name, auto_provisioned, status)
  VALUES (sender_id, client_id, 'Synthetic sender', 'Synthetic sender', true, 'active');
  INSERT INTO public.shipments
    (id, organization_id, client_id, sender_id, service_type, tracking_number, status, box_count, delivered_at)
  VALUES (first_shipment, tenant_id, client_id, sender_id, 'delivery', first_shipment::text, 'delivered', 1, completed_at),
         (second_shipment, tenant_id, client_id, sender_id, 'delivery', second_shipment::text, 'delivered', 1, completed_at);
  INSERT INTO public.route_runs (id, organization_id, driver_user_id)
  VALUES (route_run_id, tenant_id, driver_id);
  INSERT INTO public.route_run_assignments
    (organization_id, route_run_id, driver_user_id, assignment_mode, assignment_status, assigned_at,
     responded_by_user_id, acknowledged_at, accepted_at)
  VALUES (tenant_id, route_run_id, driver_id, 'internal_driver', 'accepted', completed_at - interval '1 day',
          driver_id, completed_at - interval '2 hours', completed_at - interval '1 hour');
  INSERT INTO public.route_stops
    (organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order, planned_window_end_at, created_at)
  VALUES (tenant_id, route_run_id, client_id, first_shipment, 'delivery', 1,
          completed_at + interval '1 hour', completed_at - interval '1 hour'),
         (tenant_id, route_run_id, client_id, second_shipment, 'delivery', 2,
          completed_at - interval '15 minutes', completed_at - interval '1 hour');
  SET LOCAL ROLE service_role;
  FOREACH source_view IN ARRAY ARRAY['public.v_driver_directory'::regclass, 'public.driver_profile_summary_v1'::regclass] LOOP
    EXECUTE format('SELECT deliveries_today, deliveries_week, on_time_pct, customer_rating FROM %s WHERE user_id = $1',
      source_view) INTO STRICT sample USING driver_id;
    RETURN NEXT is(sample.deliveries_today, 2, source_view || ' counts completed deliveries today');
    RETURN NEXT is(sample.deliveries_week, 2, source_view || ' counts completed deliveries this week');
    RETURN NEXT is(sample.on_time_pct, 0.5::numeric, source_view || ' derives the on-time ratio from planned windows');
    RETURN NEXT is(sample.customer_rating, NULL::numeric, source_view || ' leaves customer rating unavailable');
    EXECUTE format('SELECT deliveries_today, deliveries_week, on_time_pct, customer_rating FROM %s WHERE user_id = $1',
      source_view) INTO STRICT sample USING empty_driver_id;
    RETURN NEXT ok(sample.deliveries_today IS NULL AND sample.deliveries_week IS NULL AND sample.on_time_pct IS NULL
      AND sample.customer_rating IS NULL, source_view || ' returns NULL without delivery evidence');
  END LOOP;

  RESET ROLE;
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', actor_id)::text, true);
  PERFORM set_config('request.jwt.claim.sub', actor_id::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;
  listed := api.ui_list_resource_v1('driver_directory', '{}'::jsonb, 20, 0, NULL);
  SELECT value INTO STRICT projected_driver
  FROM jsonb_array_elements(listed->'items')
  WHERE value->>'user_id' = driver_id::text;
  RETURN NEXT is(jsonb_build_array(projected_driver->'deliveries_today',
    projected_driver->'deliveries_week', projected_driver->'on_time_pct'), '[2,2,0.5]'::jsonb,
    'the scoped fleet list projects all three derived delivery KPIs through the executor');
  RETURN NEXT is(projected_driver->'customer_rating', 'null'::jsonb,
    'the scoped fleet list projects customer rating as unavailable');
  RETURN NEXT ok(NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(listed->'items')
    WHERE value->>'user_id' = other_driver_id::text
  ), 'the authenticated fleet list excludes drivers from another tenant');
  RESET ROLE;

  -- Reuse the delivery fixtures. A foreign event deliberately collides on
  -- shipment and driver, and the unrated delivery must not dilute the mean.
  INSERT INTO public.feedback_events
    (organization_id, client_id, sender_id, shipment_id, driver_user_id, rating, comment)
  VALUES
    (tenant_id, client_id, sender_id, first_shipment, driver_id, 5, 'Private feedback marker'),
    (tenant_id, client_id, sender_id, second_shipment, driver_id, 2, NULL),
    (tenant_id, client_id, sender_id, second_shipment, driver_id, NULL, 'No rating'),
    (tenant_id, client_id, sender_id, NULL, driver_id, 1, 'No shipment'),
    (tenant_id, client_id, sender_id, gen_random_uuid(), NULL, 1, 'No recorded driver'),
    (other_tenant_id, NULL, NULL, first_shipment, driver_id, 1, 'Foreign feedback marker');
  RETURN NEXT is((SELECT customer_rating FROM public.v_driver_directory WHERE user_id=driver_id),
    3.5::numeric, 'the organization join isolates a colliding shipment even when both tenants are visible');

  -- Reassign both deliveries after submission. The live completion join now
  -- identifies the replacement, while the ledger still names the original.
  UPDATE public.route_runs SET driver_user_id=empty_driver_id WHERE id=route_run_id;
  UPDATE public.route_run_assignments a SET driver_user_id=empty_driver_id,
    responded_by_user_id=empty_driver_id, assignment_version=a.assignment_version+1
  WHERE a.organization_id=tenant_id AND a.driver_user_id=driver_id;
  RETURN NEXT is((SELECT deliveries_today FROM public.v_driver_directory WHERE user_id=empty_driver_id),
    2, 'both live delivery assignments now resolve to the replacement');

  -- Browser roles cannot read public.users, so the scoped list below is their only path to this view.
  RETURN NEXT is((SELECT customer_rating FROM public.v_driver_directory WHERE user_id=driver_id),
    3.5::numeric, 'the directory keeps recorded attribution after reassignment');
  RETURN NEXT is((SELECT customer_rating FROM public.driver_profile_summary_v1 WHERE user_id=driver_id),
    3.5::numeric, 'the existing profile summary keeps the same recorded rating');
  SET LOCAL ROLE authenticated;
  listed := api.ui_list_resource_v1('driver_directory', '{}'::jsonb, 20, 0, NULL);
  SELECT value INTO STRICT projected_driver FROM jsonb_array_elements(listed->'items')
  WHERE value->>'user_id'=driver_id::text;
  RETURN NEXT is(projected_driver->'customer_rating','3.5'::jsonb,
    'the tenant Fleet list keeps both ratings on the original driver after reassignment');
  RETURN NEXT is((SELECT value->'customer_rating' FROM jsonb_array_elements(listed->'items')
    WHERE value->>'user_id'=empty_driver_id::text),'null'::jsonb,
    'a replacement with deliveries but no recorded feedback stays unavailable');
  RETURN NEXT ok(NOT (projected_driver ?| ARRAY['comment','rating','shipment_id','feedback_events',
      'driver_user_id','channel','submitted_at','recipient_id','nps_score'])
    AND listed::text NOT LIKE '%feedback marker%',
    'the Fleet list exposes the aggregate without comments or raw feedback');
  RESET ROLE;

  -- A restriction applying only to the executor distinguishes the actual
  -- invoker read from any reproduction of the tenant checks in a helper.
  CREATE POLICY fixture_hide_five_star_feedback ON public.feedback_events
    AS RESTRICTIVE FOR SELECT TO ui_rpc_executor USING (rating IS DISTINCT FROM 5);
  SET LOCAL ROLE authenticated;
  listed := api.ui_list_resource_v1('driver_directory', '{}'::jsonb, 20, 0, NULL);
  RETURN NEXT is((SELECT value->'customer_rating' FROM jsonb_array_elements(listed->'items')
    WHERE value->>'user_id'=driver_id::text),'2.0'::jsonb,
    'the executor policy removes the five-star shipment before averaging');
  RETURN NEXT is((SELECT round(avg(rating),1) FROM public.feedback_events
    WHERE driver_user_id=driver_id AND shipment_id IN (first_shipment,second_shipment)),
    3.5::numeric, 'an authenticated operator still averages both submissions under its own policy');
END;
$test$;

SELECT * FROM pg_temp.check_driver_delivery_kpis();
RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
