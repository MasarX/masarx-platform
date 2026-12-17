BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(28);

SELECT ok(NOT has_function_privilege('anon', 'api.public_tracking_submit_feedback_v1(jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'api.public_tracking_submit_feedback_v1(jsonb)', 'EXECUTE')
  AND has_function_privilege('service_role', 'api.public_tracking_submit_feedback_v1(jsonb)', 'EXECUTE'),
  'only the tracking service can submit feedback');
SELECT ok(NOT has_table_privilege('anon', 'public.feedback_events', 'SELECT,INSERT,UPDATE,DELETE')
  AND NOT has_table_privilege('authenticated', 'public.feedback_events', 'INSERT,UPDATE,DELETE')
  AND NOT has_table_privilege('ui_rpc_executor', 'public.feedback_events', 'INSERT,UPDATE,DELETE'),
  'customers and operators cannot write feedback directly');
SELECT ok(EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.feedback_events'::regclass
    AND polname = 'feedback_events_select' AND polcmd = 'r'
    AND polroles @> ARRAY['authenticated'::regrole::oid, 'ui_rpc_executor'::regrole::oid]),
  'the scoped feedback read policy covers browser and executor reads');

CREATE FUNCTION pg_temp.check_delivery_feedback()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_other_org uuid := gen_random_uuid();
  v_reader uuid := gen_random_uuid();
  v_other_reader uuid := gen_random_uuid();
  v_driver uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_run uuid := gen_random_uuid();
  v_shipment uuid := gen_random_uuid();
  v_pending uuid := gen_random_uuid();
  v_token text := gen_random_uuid()::text;
  v_pending_token text := gen_random_uuid()::text;
  v_now timestamptz := date_trunc('day', statement_timestamp(), 'UTC');
  v_input jsonb;
  v_result jsonb;
  v_row public.feedback_events%ROWTYPE;
  v_listed jsonb;
  v_driver_row jsonb;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Feedback tenant', 'feedback-' || v_org), (v_other_org, 'Other feedback tenant', 'feedback-' || v_other_org);
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, v_org, 'Feedback client', 'feedback-client-' || v_client, 'active');
  PERFORM set_config('app.organization_onboarding_source', '', true);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (v_reader, v_org, v_reader || '@example.test', 'Synthetic reader', 'ops_admin', 'active', 'tenant'),
         (v_other_reader, v_other_org, v_other_reader || '@example.test', 'Synthetic other reader', 'ops_admin', 'active', 'tenant'),
         (v_driver, v_org, v_driver || '@example.test', 'Synthetic driver', 'driver', 'active', 'tenant');
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['ops_admin'], v_reader);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_other_org, ARRAY['ops_admin'], v_other_reader);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT r.organization_id, u.id, r.id, u.id
  FROM public.rbac_roles r
  JOIN public.users u ON u.organization_id = r.organization_id AND u.id IN (v_reader, v_other_reader)
  WHERE r.key = 'ops_admin'
  ON CONFLICT DO NOTHING;
  INSERT INTO public.driver_profiles (organization_id, user_id, driver_code, status)
  VALUES (v_org, v_driver, v_driver::text, 'active');

  INSERT INTO public.shipments (id, organization_id, client_id, tracking_number, service_type, status, box_count, delivered_at)
  VALUES (v_shipment, v_org, v_client, 'FB-' || left(v_shipment::text, 8), 'delivery', 'delivered', 1, v_now),
         (v_pending, v_org, v_client, 'FBP-' || left(v_pending::text, 8), 'delivery', 'pending', 1, NULL);
  INSERT INTO public.route_runs (id, organization_id, driver_user_id) VALUES (v_run, v_org, v_driver);
  INSERT INTO public.route_run_assignments
    (organization_id, route_run_id, driver_user_id, assignment_mode, assignment_status, assigned_at,
     responded_by_user_id, acknowledged_at, accepted_at)
  VALUES (v_org, v_run, v_driver, 'internal_driver', 'accepted', v_now - interval '1 day',
          v_driver, v_now - interval '2 hours', v_now - interval '1 hour');
  INSERT INTO public.route_stops
    (organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order, planned_window_end_at, created_at)
  VALUES (v_org, v_run, v_client, v_shipment, 'delivery', 1, v_now + interval '1 hour', v_now - interval '1 hour');
  INSERT INTO public.tracking_sessions (organization_id, client_id, shipment_id, token, expires_at)
  VALUES (v_org, v_client, v_shipment, v_token, v_now + interval '2 days'),
         (v_org, v_client, v_pending, v_pending_token, v_now + interval '2 days');

  v_input := jsonb_build_object('session_token', v_token, 'ip_hash', gen_random_uuid(),
    'organization_id', v_other_org, 'shipment_id', v_pending, 'driver_user_id', v_reader);
  SET LOCAL ROLE service_role;
  RETURN NEXT is(public.public_tracking_session_v1(v_input) #> '{tracking,feedback}',
    '{"can_submit":true,"submitted":null}'::jsonb, 'a delivered shipment offers feedback');
  RETURN NEXT is(public.public_tracking_session_v1(v_input || jsonb_build_object('session_token', v_pending_token))
    #> '{tracking,feedback}', '{"can_submit":false,"submitted":null}'::jsonb, 'an undelivered shipment does not offer feedback');
  RETURN NEXT is(api.public_tracking_submit_feedback_v1(v_input || jsonb_build_object('rating', 5, 'session_token', gen_random_uuid()))
    #>> '{error,code}', 'invalid_session', 'an unverified session cannot submit feedback');
  RETURN NEXT is(api.public_tracking_submit_feedback_v1(v_input || jsonb_build_object('rating', 5, 'session_token', v_pending_token))
    #>> '{error,code}', 'not_delivered', 'an undelivered shipment rejects feedback');
  RETURN NEXT is(api.public_tracking_submit_feedback_v1(v_input || '{"rating":0}') #>> '{error,code}', 'invalid_request',
    'a rating below one star is rejected');
  RETURN NEXT is(api.public_tracking_submit_feedback_v1(v_input || '{"rating":6}') #>> '{error,code}', 'invalid_request',
    'a rating above five stars is rejected');
  RETURN NEXT is(api.public_tracking_submit_feedback_v1(v_input || '{"rating":4.5}') #>> '{error,code}', 'invalid_request',
    'a fractional rating is rejected');
  RETURN NEXT is(api.public_tracking_submit_feedback_v1(v_input || jsonb_build_object('rating', 4, 'comment', repeat('x', 1001)))
    #>> '{error,code}', 'invalid_request', 'a comment over 1,000 characters is rejected');
  RETURN NEXT is(api.public_tracking_submit_feedback_v1(v_input || '{"rating":4,"comment":7}') #>> '{error,code}',
    'invalid_request', 'a non-text comment is rejected');

  v_result := api.public_tracking_submit_feedback_v1(v_input || jsonb_build_object('rating', 4, 'comment', '  On time  '));
  RETURN NEXT is(v_result - 'feedback_id' - 'created_at', '{"ok":true,"rating":4}'::jsonb, 'a valid rating returns its receipt');
  RESET ROLE;
  SELECT * INTO v_row FROM public.feedback_events WHERE id = (v_result->>'feedback_id')::uuid;
  RETURN NEXT is(jsonb_build_array(v_row.organization_id, v_row.shipment_id, v_row.driver_user_id, v_row.comment, v_row.channel),
    jsonb_build_array(v_org, v_shipment, v_driver, 'On time', 'web'),
    'the session decides the tenant and shipment, the delivery decides the driver and the comment is trimmed');

  SET LOCAL ROLE service_role;
  RETURN NEXT is(api.public_tracking_submit_feedback_v1(v_input || '{"rating":1}') #>> '{error,code}', 'already_submitted',
    'a shipment accepts one rating');
  PERFORM public.public_tracking_log_event_v1('feedback', 'fixture-busy-ip', NULL, 'accepted')
  FROM generate_series(1, 20);
  RETURN NEXT is(api.public_tracking_submit_feedback_v1(v_input || '{"rating":1,"ip_hash":"fixture-busy-ip"}')
    #>> '{error,code}', 'rate_limited', 'feedback submissions share the default tracking rate limit per IP hash');
  RETURN NEXT is(public.public_tracking_session_v1(v_input) #> '{tracking,feedback}',
    jsonb_build_object('can_submit', false, 'submitted',
      jsonb_build_object('rating', 4, 'comment', 'On time', 'submitted_at', v_row.submitted_at)),
    'the verified tracking payload shows the submitted feedback');
  RETURN NEXT is((SELECT customer_rating FROM public.v_driver_directory WHERE user_id = v_driver), 4.0::numeric,
    'the driver directory averages customer ratings');
  RETURN NEXT is((SELECT customer_rating FROM public.driver_profile_summary_v1 WHERE user_id = v_driver), 4.0::numeric,
    'the driver profile summary projects the customer rating');
  RESET ROLE;

  INSERT INTO public.feedback_events (organization_id, client_id, shipment_id, driver_user_id, channel, rating)
  VALUES (v_org, v_client, gen_random_uuid(), v_driver, 'web', 3);
  RETURN NEXT is((SELECT customer_rating FROM public.v_driver_directory WHERE user_id = v_driver), 3.5::numeric,
    'the customer rating is the one-decimal average');
  RETURN NEXT throws_ok(format($sql$INSERT INTO public.feedback_events (organization_id, shipment_id, channel, rating)
    VALUES (%L, %L, 'web', 2)$sql$, v_org, v_shipment), '23505', NULL, 'the ledger stores one rating per shipment');
  RETURN NEXT throws_ok(format($sql$INSERT INTO public.feedback_events (organization_id, channel, rating, comment)
    VALUES (%L, 'web', 2, repeat('x', 1001))$sql$, v_org), '23514', NULL, 'the ledger bounds comment length');

  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_reader)::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_reader::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;
  v_listed := api.ui_list_resource_v1('feedback_events', jsonb_build_object('shipment_id', v_shipment), 20, 0, NULL);
  RETURN NEXT is(jsonb_build_array(v_listed #> '{items,0,id}', v_listed #> '{items,0,rating}', v_listed #> '{items,0,driver_user_id}'),
    jsonb_build_array(v_row.id, 4, v_driver), 'the tenant operator reads shipment feedback through the executor');
  v_listed := api.ui_list_resource_v1('driver_directory', '{}'::jsonb, 20, 0, NULL);
  SELECT value INTO v_driver_row FROM jsonb_array_elements(v_listed->'items') WHERE value->>'user_id' = v_driver::text;
  RETURN NEXT is(v_driver_row->'customer_rating', '3.5'::jsonb, 'the fleet list projects the customer rating through the executor');
  RETURN NEXT is((SELECT count(*) FROM public.feedback_events WHERE organization_id = v_org), 2::bigint,
    'the tenant operator reads its own feedback');
  RESET ROLE;

  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_other_reader)::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_other_reader::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is((SELECT count(*) FROM public.feedback_events WHERE organization_id = v_org), 0::bigint,
    'another tenant operator cannot read the feedback');
  v_listed := api.ui_list_resource_v1('feedback_events', jsonb_build_object('shipment_id', v_shipment), 20, 0, NULL);
  RETURN NEXT is(v_listed->'items', '[]'::jsonb,
    'another tenant operator cannot list the feedback through the executor');
  RETURN NEXT throws_ok('INSERT INTO public.feedback_events (organization_id, channel, rating) VALUES (gen_random_uuid(), ''web'', 5)',
    '42501', NULL, 'an operator cannot insert feedback directly');
  RESET ROLE;
END;
$test$;

SELECT * FROM pg_temp.check_delivery_feedback();
RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
