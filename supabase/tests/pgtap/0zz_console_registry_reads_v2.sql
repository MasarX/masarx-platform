-- What 20261225170020_console_registry_reads_v2.sql opened, to whom, and what stays closed.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT ok(NOT has_table_privilege(role, 'public.console_mis_sort_exceptions_read_v1', privilege), format('%s has no %s on the view', role, privilege))
  FROM unnest(ARRAY['anon', 'authenticated']) role CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) privilege;
SELECT ok(NOT has_table_privilege('ui_rpc_executor', 'public.console_mis_sort_exceptions_read_v1', 'INSERT, UPDATE, DELETE'),
  'the registry reader only reads the view');
SELECT ok((SELECT reloptions @> ARRAY['security_invoker=true'] FROM pg_class WHERE oid = 'public.console_mis_sort_exceptions_read_v1'::regclass),
  'the view runs with the rights of the caller');

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', p_user::text, true), set_config('request.jwt.claim.role', 'authenticated', true),
    set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true)
$$;

CREATE FUNCTION pg_temp.test_reads() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  -- index 1 is the organization under test, 2 is another one
  v_org uuid[] := ARRAY[gen_random_uuid(), gen_random_uuid()];
  v_client uuid[] := ARRAY[gen_random_uuid(), gen_random_uuid()];
  v_recipient uuid[] := ARRAY[gen_random_uuid(), gen_random_uuid()];
  v_shipment uuid[] := ARRAY[gen_random_uuid(), gen_random_uuid()];
  v_basket uuid[] := ARRAY[gen_random_uuid(), gen_random_uuid()];
  v_user uuid[] := ARRAY[gen_random_uuid(), gen_random_uuid()];
  v_track text[];
  v_sender uuid := gen_random_uuid();
  v_item uuid;
  v_key text;
  v_role text;
  v_result jsonb;
  i int;
BEGIN
  v_track := ARRAY['READS-MINE-' || left(v_org[1]::text, 8), 'READS-OTHER-' || left(v_org[2]::text, 8)];
  FOR i IN 1..2 LOOP
    INSERT INTO public.organizations(id, name, slug) VALUES (v_org[i], 'Reads', 'reads-' || v_org[i]);
    INSERT INTO public.clients(id, organization_id, name, slug, status) VALUES (v_client[i], v_org[i], 'Reads', 'reads-' || v_client[i], 'active');
    INSERT INTO public.recipients(id, organization_id, client_id, name, phone_number)
      VALUES (v_recipient[i], v_org[i], v_client[i], 'Recipient', '+96650000000' || i);
    INSERT INTO public.shipments(id, organization_id, client_id, recipient_id, tracking_number, status, service_type)
      VALUES (v_shipment[i], v_org[i], v_client[i], v_recipient[i], v_track[i], 'created', 'delivery');
    INSERT INTO public.baskets(id, organization_id, basket_type, state, sort_route_key, current_count)
      VALUES (v_basket[i], v_org[i], 'zone_based', 'forming', 'route-a', 0);
    INSERT INTO public.basket_items(basket_id, shipment_id, shipment_client_id) VALUES (v_basket[i], v_shipment[i], v_client[i])
      RETURNING id INTO v_item;
    DELETE FROM public.mis_sort_exceptions WHERE shipment_id = v_shipment[i];
    INSERT INTO public.mis_sort_exceptions(organization_id, shipment_id, shipment_client_id, basket_item_id, basket_id, exception_reason)
      VALUES (v_org[i], v_shipment[i], v_client[i], v_item, v_basket[i], 'wrong_zone');
    INSERT INTO public.domain_events(organization_id, event_type, resource_type, resource_id, payload) VALUES
      (v_org[i], 'webhook_source.token_rotated', 'webhook_source', gen_random_uuid(), '{}'),
      (v_org[i], 'shipment.updated', 'shipment', v_shipment[i], '{}');
    INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
      VALUES (v_user[i], v_org[i], v_user[i] || '@example.test', 'Reads', 'ops_admin', 'active', 'tenant');
  END LOOP;

  FOR i IN 1..2 LOOP
    PERFORM pg_temp.act_as(v_user[i]);
    SET LOCAL ROLE authenticated;
    FOREACH v_key IN ARRAY ARRAY['mis_sort_exceptions', 'wrong_zone_exceptions'] LOOP
      v_result := public.ui_list_resource_v1(v_key);
      RETURN NEXT is((SELECT jsonb_agg(item->>'tracking_number') FROM jsonb_array_elements(v_result->'items') item),
        jsonb_build_array(v_track[i]), format('%s: organization %s sees the tracking number of its own parcel only', v_key, i));
      RETURN NEXT is(jsonb_array_length(public.ui_list_resource_v1(v_key, jsonb_build_object('tracking_number', v_track[3 - i]))->'items'), 0,
        format('%s: organization %s finds nothing under the other tracking number', v_key, i));
    END LOOP;
    RETURN NEXT is(jsonb_array_length(public.ui_list_resource_v1('mis_sort_exceptions', jsonb_build_object('tracking_number', v_track[i]))->'items'), 1,
      'a parcel is found by its tracking number');

    v_result := public.ui_list_resource_v1('token_rotation_requests');
    RETURN NEXT is((SELECT jsonb_agg(DISTINCT item->>'event_type') FROM jsonb_array_elements(v_result->'items') item),
      '["webhook_source.token_rotated"]'::jsonb, 'token changes hold no other kind of event');
    RETURN NEXT is(jsonb_array_length(public.ui_list_resource_v1('token_rotation_requests', '{"event_type": "shipment.updated"}')->'items'), 0,
      'a filter cannot bring the other events back');

    RETURN NEXT throws_ok('SELECT 1 FROM public.console_mis_sort_exceptions_read_v1', '42501', NULL::text, 'the view cannot be read directly');
    SET LOCAL ROLE postgres;
  END LOOP;

  INSERT INTO public.senders(id, client_id, name) VALUES (v_sender, v_client[1], 'Sender');
  FOREACH v_role IN ARRAY ARRAY['finance_viewer', 'driver', 'client', 'sender'] LOOP
    UPDATE public.users SET user_type = CASE WHEN v_role IN ('client', 'sender') THEN 'client_admin' ELSE v_role END,
      access_scope_type = CASE WHEN v_role IN ('client', 'sender') THEN v_role ELSE 'tenant' END,
      access_scope_id = CASE v_role WHEN 'client' THEN v_client[1] WHEN 'sender' THEN v_sender END
     WHERE id = v_user[1];
    PERFORM pg_temp.act_as(v_user[1]);
    SET LOCAL ROLE authenticated;
    FOREACH v_key IN ARRAY ARRAY['mis_sort_exceptions', 'token_rotation_requests'] LOOP
      RETURN NEXT throws_ok(format('SELECT public.ui_list_resource_v1(%L)', v_key), '42501', NULL::text, v_role || ' cannot read ' || v_key);
    END LOOP;
    SET LOCAL ROLE postgres;
  END LOOP;

  PERFORM set_config('request.jwt.claim.sub', '', true), set_config('request.jwt.claim.role', 'anon', true),
    set_config('request.jwt.claims', '{"role":"anon"}', true);
  SET LOCAL ROLE anon;
  FOREACH v_key IN ARRAY ARRAY['mis_sort_exceptions', 'token_rotation_requests'] LOOP
    RETURN NEXT throws_ok(format('SELECT api.ui_list_resource_v1(%L)', v_key), '42501', NULL::text, 'anon cannot read ' || v_key);
  END LOOP;
  SET LOCAL ROLE postgres;
END;
$test$;

SELECT * FROM pg_temp.test_reads();
SELECT * FROM finish();
ROLLBACK;
