BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(67);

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
SELECT ok((SELECT count(*)=3 AND bool_and(
    NOT has_function_privilege('ui_rpc_executor',p.oid,'EXECUTE')
    AND NOT has_function_privilege('anon',p.oid,'EXECUTE')
    AND has_function_privilege('authenticated',p.oid,'EXECUTE')
    AND has_function_privilege('service_role',p.oid,'EXECUTE')
    AND NOT has_function_privilege('authenticated',p.oid,'EXECUTE WITH GRANT OPTION')
    AND NOT has_function_privilege('service_role',p.oid,'EXECUTE WITH GRANT OPTION')
    AND p.prosecdef=(p.proname='shipment_list_plan_v1'))
  FROM pg_proc p WHERE p.oid IN (
    'feedback_private.shipment_list_plan_v1(jsonb,jsonb)'::regprocedure,
    'feedback_private.shipment_list_page_v1(jsonb,integer,integer)'::regprocedure,
    'api.ui_list_resource_v1(text,jsonb,integer,integer,jsonb)'::regprocedure)),
  'only the configuration lookup runs as definer and neither anonymous nor executor callers can use the list path');
SELECT ok(NOT EXISTS (
  SELECT FROM pg_proc WHERE pronamespace IN ('public'::regnamespace,'api'::regnamespace)
    AND proname IN ('shipment_feedback_list_v1','shipment_list_plan_v1','shipment_list_page_v1')
  ) AND (SELECT count(*)=2 FROM pg_proc WHERE pronamespace='feedback_private'::regnamespace
    AND proname LIKE 'shipment_list_%'),
  'no separate shipment list RPC or exposed helper exists');
SELECT ok((SELECT p.prosqlbody IS NOT NULL AND p.provolatile='v'
    AND p.proconfig @> ARRAY['search_path=public, extensions, pg_temp']
    AND (SELECT count(DISTINCT d.refobjid)=3 FROM pg_depend d
      WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.refclassid='pg_proc'::regclass
        AND d.deptype='n' AND d.refobjid IN (
          'public.ui_list_resource_v1(text,jsonb,integer,integer,jsonb)'::regprocedure,
          'feedback_private.shipment_list_plan_v1(jsonb,jsonb)'::regprocedure,
          'feedback_private.shipment_list_page_v1(jsonb,integer,integer)'::regprocedure))
  FROM pg_proc p WHERE p.oid='api.ui_list_resource_v1(text,jsonb,integer,integer,jsonb)'::regprocedure),
  'the API binds both private functions and the original five-argument delegate at definition time');
SELECT throws_ok($sql$SET LOCAL ROLE anon; SELECT api.ui_list_resource_v1('feedback_events')$sql$,
  '42501',NULL,'anonymous callers cannot list shipment feedback');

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
  v_sender uuid := gen_random_uuid();
  v_customer uuid := gen_random_uuid();
  v_platform uuid := gen_random_uuid();
  v_run uuid := gen_random_uuid();
  v_shipment uuid := gen_random_uuid();
  v_pending uuid := gen_random_uuid();
  v_early uuid := gen_random_uuid();
  v_late uuid := gen_random_uuid();
  v_email uuid := gen_random_uuid();
  v_foreign uuid := gen_random_uuid();
  v_token text := gen_random_uuid()::text;
  v_pending_token text := gen_random_uuid()::text;
  v_now timestamptz := date_trunc('day', statement_timestamp(), 'UTC');
  v_input jsonb;
  v_result jsonb;
  v_row public.feedback_events%ROWTYPE;
  v_listed jsonb;
  v_driver_row jsonb;
  v_registry jsonb;
  v_strategy text;
  v_version integer;
  v_policy jsonb;
  v_shipment_keys constant jsonb := '["id","organization_id","client_id","shipment_id","channel",
    "rating","comment","submitted_at","created_at","driver_user_id"]'::jsonb;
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
  PERFORM set_config('request.jwt.claim.sub','',true);
  PERFORM set_config('request.jwt.claims','{"role":"service_role"}',true);
  PERFORM set_config('request.jwt.claim.role','service_role',true);
  SET LOCAL ROLE service_role;
  RETURN NEXT throws_ok($sql$SELECT api.ui_list_resource_v1('feedback_events')$sql$,
    '42501','Shipment feedback requires an operator session','a service session without an operator has no shipment scope');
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

  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_reader)::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_reader::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;
  v_listed := api.ui_list_resource_v1('feedback_events', jsonb_build_object('shipment_id', v_shipment), 20, 0, NULL);
  RETURN NEXT is(jsonb_build_array(v_listed #> '{items,0,id}', v_listed #> '{items,0,rating}', v_listed #> '{items,0,driver_user_id}'),
    jsonb_build_array(v_row.id, 4, v_driver), 'the tenant operator reads shipment feedback through the API');
  RETURN NEXT ok(v_listed #>> '{items,0,comment}'='On time' AND v_listed #>> '{items,0,channel}'='web'
    AND v_listed #> '{items,0,created_at}'=to_jsonb(v_row.created_at)
    AND (v_listed->'keys') ?& ARRAY['channel','comment','created_at'],
    'the invoker API preserves shipment details and list keys for the authorized operator');
  RETURN NEXT is(api.ui_get_resource_v1('feedback_events',v_row.id),v_listed #> '{items,0}',
    'the authorized shipment detail matches the item returned by the list');
  RETURN NEXT is(v_listed->'keys',v_shipment_keys,
    'the shipment list retains the previous ledger projection and key order');
  RETURN NEXT is(api.ui_list_resource_v1('feedback_events',jsonb_build_object('shipment_id',v_shipment),
      1,0,'{"key":"submitted_at","direction":"desc"}')->'items',
    jsonb_build_array(jsonb_build_object('id',v_row.id,'organization_id',v_org,'client_id',v_client,
      'shipment_id',v_shipment,'channel','web','rating',4,'comment','On time',
      'submitted_at',v_row.submitted_at,'created_at',v_row.created_at,'driver_user_id',v_driver)),
    'the shipment drawer request returns exactly the previous ten fields, including the operator comment');
  RETURN NEXT is(api.ui_list_resource_v1('feedback_events',jsonb_build_object('driver_user_id',v_driver,
    'rating',4),1,0,NULL)->'items',v_listed->'items',
    'the existing driver and rating filters still select the same submission');
  v_listed := public.ui_list_resource_v1('feedback_events',jsonb_build_object('shipment_id',v_shipment),20,0,NULL);
  RETURN NEXT ok(v_listed #>> '{items,0,id}'=v_row.id::text
    AND NOT ((v_listed #> '{items,0}') ?| ARRAY['comment','channel','created_at','metadata','recipient_id'])
    AND NOT ((v_listed->'keys') ?| ARRAY['comment','channel','created_at']),
    'the underlying executor list cannot project shipment-only details');
  RETURN NEXT is(public.ui_get_resource_v1('feedback_events',v_row.id),v_listed #> '{items,0}',
    'the underlying executor detail has the same restricted fields as its list');
  v_listed := api.ui_list_resource_v1('driver_directory', '{}'::jsonb, 20, 0, NULL);
  SELECT value INTO v_driver_row FROM jsonb_array_elements(v_listed->'items') WHERE value->>'user_id' = v_driver::text;
  RETURN NEXT is(v_driver_row->'customer_rating', '3.5'::jsonb, 'the fleet list projects the customer rating through the executor');
  RETURN NEXT is(api.ui_list_resource_v1('driver_directory',jsonb_build_object('user_id',v_driver),
      1,0,'{"key":"driver_code","direction":"asc"}'),
    public.ui_list_resource_v1('driver_directory',jsonb_build_object('user_id',v_driver),
      1,0,'{"key":"driver_code","direction":"asc"}'),
    'the API preserves the complete executor result for a filtered and sorted Fleet request');
  RETURN NEXT is(api.ui_get_resource_v1('driver_directory',(v_driver_row->>'id')::uuid),
    public.ui_get_resource_v1('driver_directory',(v_driver_row->>'id')::uuid),
    'the API preserves unrelated executor detail reads');
  RETURN NEXT is((SELECT count(*) FROM public.feedback_events WHERE organization_id = v_org), 2::bigint,
    'the tenant operator reads its own feedback');
  RESET ROLE;

  -- Deliberately disagree with the default submitted_at DESC order. A
  -- matching foreign row would change both the first page and the count.
  INSERT INTO public.feedback_events (id, organization_id, channel, comment, submitted_at, created_at)
  VALUES (v_early, v_org, 'sms', 'Alpha', v_now - interval '4 days', v_now - interval '3 days'),
         (v_late, v_org, 'sms', 'Bravo', v_now - interval '3 days', v_now - interval '1 day'),
         (v_email, v_org, 'email', 'Bravo', v_now - interval '5 days', v_now - interval '2 days'),
         (v_foreign, v_other_org, 'sms', 'Aardvark', v_now - interval '6 days', v_now - interval '5 days');
  SET LOCAL ROLE authenticated;
  v_listed := api.ui_list_resource_v1('feedback_events','{"channel":"sms"}',1,0,
    '{"key":"comment","direction":"asc"}');
  RETURN NEXT is(v_listed - 'items',jsonb_build_object('resource','feedback_events','keys',v_shipment_keys,
    'limit',1,'offset',0,'total',2,'total_strategy','exact','total_is_estimate',false),
    'a flat channel filter counts only matching visible rows before the first page');
  RETURN NEXT is(v_listed->'items',jsonb_build_array(api.ui_get_resource_v1('feedback_events',v_early)),
    'comment order selects the first matching submission before applying the page size');
  v_listed := api.ui_list_resource_v1('feedback_events','{"channel":"sms"}',1,1,
    '{"key":"comment","direction":"asc"}');
  RETURN NEXT is(jsonb_build_array(v_listed->'offset',v_listed->'total',v_listed->'items'),
    jsonb_build_array(1,2,jsonb_build_array(api.ui_get_resource_v1('feedback_events',v_late))),
    'the next page retains the filtered count and returns the second comment');
  v_listed := api.ui_list_resource_v1('feedback_events','{"comment":"Bravo"}',1,0,
    '{"key":"channel","direction":"asc"}');
  RETURN NEXT is(jsonb_build_array(v_listed->'total',v_listed #> '{items,0,id}'),jsonb_build_array(2,v_email),
    'a flat comment filter and channel sort apply before pagination');
  v_listed := api.ui_list_resource_v1('feedback_events','{"channel":["sms","email"]}',1,1,
    '{"key":"created_at","direction":"asc"}');
  RETURN NEXT is(jsonb_build_array(v_listed->'total',v_listed #> '{items,0,id}'),jsonb_build_array(3,v_email),
    'a channel array and creation time sort select the middle of three visible submissions');
  v_listed := api.ui_list_resource_v1('feedback_events',
    jsonb_build_object('created_at',v_now - interval '1 day','comment','Bravo'),1,0,NULL);
  RETURN NEXT is(jsonb_build_array(v_listed->'total',v_listed #> '{items,0,id}'),jsonb_build_array(1,v_late),
    'a typed timestamp filter intersects the matching comments');
  v_listed := api.ui_list_resource_v1('feedback_events','{"channel":"sms","rating":4}',1,0,NULL);
  RETURN NEXT is(jsonb_build_array(v_listed->'total',v_listed->'items'),'[0,[]]'::jsonb,
    'a declared rating filter and flat channel filter cannot silently broaden a no-match request');
  RETURN NEXT is(api.ui_list_resource_v1('feedback_events',
    '{"driver_user_id":"$current_user","channel":"web"}',1,0,NULL)->'total','0'::jsonb,
    'the declared driver filter binds the operator identity without granting the executor claim reader');
  RETURN NEXT is(api.ui_list_resource_v1('feedback_events',
    jsonb_build_object('rules',jsonb_build_array(jsonb_build_object('key','driver_user_id','value','$current_user'),
      jsonb_build_object('key','shipment_id','value',v_shipment)),'op','or'),1,0,
    '{"key":"comment","direction":"asc"}')->'items',jsonb_build_array(api.ui_get_resource_v1('feedback_events',v_row.id)),
    'tree filters retain claim resolution and ordinary predicates with a comment sort');
  RETURN NEXT throws_ok($sql$SELECT feedback_private.shipment_list_page_v1('{}',1,0)$sql$,
    '42501',NULL,'an operator cannot submit a query plan directly');
  RETURN NEXT throws_ok($sql$SELECT feedback_private.shipment_list_plan_v1('{}',NULL)$sql$,
    '42501',NULL,'an operator cannot inspect the compiled predicate');
  RETURN NEXT is(api.ui_list_resource_v1('feedback_events',
    '{"channel":"sms","predicate":"FALSE","keys":["metadata"],"max_size":50}',1,0,
    '{"key":"comment","direction":"asc","ascending":false}'),
    api.ui_list_resource_v1('feedback_events','{"channel":"sms"}',1,0,'{"key":"comment","direction":"asc"}'),
    'request fields cannot override the authorized predicate, projection or order');
  RESET ROLE;

  PERFORM set_config('request.jwt.claims', jsonb_build_object('role','service_role','sub',v_reader)::text,true);
  PERFORM set_config('request.jwt.claim.role','service_role',true);
  SET LOCAL ROLE service_role;
  RETURN NEXT throws_ok($sql$SELECT feedback_private.shipment_list_page_v1('{}',1,0)$sql$,
    '42501',NULL,'the service role cannot supply a plan directly either');
  v_listed := api.ui_list_resource_v1('feedback_events','{"channel":"sms"}',1,0,
    '{"key":"comment","direction":"asc"}');
  RETURN NEXT is(jsonb_build_array(v_listed->'total',v_listed #> '{items,0,id}'),jsonb_build_array(2,v_early),
    'even a service request with a tenant identity retains its organization predicate');
  RESET ROLE;
  PERFORM set_config('request.jwt.claims',jsonb_build_object('role','authenticated','sub',v_reader)::text,true);
  PERFORM set_config('request.jwt.claim.role','authenticated',true);
  CREATE POLICY fixture_hide_early_comment ON public.feedback_events
    AS RESTRICTIVE FOR SELECT TO authenticated USING (comment IS DISTINCT FROM 'Alpha');
  SET LOCAL ROLE authenticated;
  v_listed := api.ui_list_resource_v1('feedback_events','{"channel":"sms"}',1,0,
    '{"key":"comment","direction":"asc"}');
  RETURN NEXT is(jsonb_build_array(v_listed->'total',v_listed #> '{items,0,id}'),jsonb_build_array(1,v_late),
    'caller-only row security applies before counting and selecting the first page');
  RESET ROLE;

  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated', 'sub', v_other_reader)::text, true);
  PERFORM set_config('request.jwt.claim.sub', v_other_reader::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is((SELECT count(*) FROM public.feedback_events WHERE organization_id = v_org), 0::bigint,
    'another tenant operator cannot read the feedback');
  v_listed := api.ui_list_resource_v1('feedback_events', jsonb_build_object('shipment_id', v_shipment), 20, 0, NULL);
  RETURN NEXT is(v_listed->'items', '[]'::jsonb,
    'another tenant operator cannot list the feedback through the API');
  RETURN NEXT is(v_listed->'keys',v_shipment_keys,
    'an empty shipment page keeps the same keys without disclosing row data');
  RETURN NEXT is(api.ui_get_resource_v1('feedback_events',v_row.id),NULL::jsonb,
    'another tenant cannot recover comments by looking up a known feedback ID');
  v_listed := api.ui_list_resource_v1('feedback_events','{"channel":"sms"}',1,1,
    '{"key":"comment","direction":"asc"}');
  RETURN NEXT is(jsonb_build_array(v_listed->'total',v_listed->'items',v_listed->'keys'),
    jsonb_build_array(1,'[]'::jsonb,v_shipment_keys),
    'an offset beyond the other tenant’s only matching row preserves its own total and empty page');
  RETURN NEXT throws_ok('INSERT INTO public.feedback_events (organization_id, channel, rating) VALUES (gen_random_uuid(), ''web'', 5)',
    '42501', NULL, 'an operator cannot insert feedback directly');
  RESET ROLE;

  SELECT sv.value,sv.schema_version INTO STRICT v_registry,v_version
  FROM public.settings s JOIN public.settings_versions sv ON sv.id=s.settings_version_id
  WHERE s.category='ui_read_registry' AND s.scope_type=public.get_root_scope_type_key_v1() AND s.scope_id IS NULL;
  FOREACH v_strategy IN ARRAY ARRAY['estimate','capped'] LOOP
    SELECT jsonb_set(v_registry,'{resources}',jsonb_agg(CASE WHEN r->>'key'='feedback_events'
      THEN r || jsonb_build_object('total_strategy',v_strategy) ELSE r END ORDER BY n))
    INTO v_registry FROM jsonb_array_elements(v_registry->'resources') WITH ORDINALITY resources(r,n);
    PERFORM public.upsert_settings_value_v1('ui_read_registry','tenant',v_other_org,v_registry,v_version,
      'Rollback-only shipment total strategy fixture');
    DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
    SET LOCAL ROLE authenticated;
    RETURN NEXT throws_ok($sql$SELECT api.ui_list_resource_v1('feedback_events')$sql$,
      'P0001','Unsupported shipment feedback list configuration','shipment feedback rejects ' || v_strategy || ' totals');
    RESET ROLE;
  END LOOP;

  SELECT sv.value,sv.schema_version INTO STRICT v_policy,v_version
  FROM public.settings s JOIN public.settings_versions sv ON sv.id=s.settings_version_id
  WHERE s.category='access_control_policy' AND s.scope_type=public.get_root_scope_type_key_v1() AND s.scope_id IS NULL;
  PERFORM public.upsert_settings_value_v1('access_control_policy','tenant',v_org,
    jsonb_set(v_policy,'{denies}','[{"capability_key":"shipments.read"}]'),v_version,
    'Rollback-only shipment permission denial');
  PERFORM set_config('request.jwt.claims',jsonb_build_object('role','authenticated','sub',v_reader)::text,true);
  PERFORM set_config('request.jwt.claim.sub',v_reader::text,true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok($sql$SELECT api.ui_list_resource_v1('feedback_events')$sql$,
    '42501','Capability denied: shipments.read','a tenant operator without shipment permission cannot list feedback');
  RESET ROLE;

  INSERT INTO public.senders (id,client_id,name,status) VALUES (v_sender,v_client,'Synthetic feedback sender','active');
  INSERT INTO public.feedback_events (organization_id,client_id,sender_id,channel)
  VALUES (v_org,v_client,v_sender,'sms');
  INSERT INTO public.users (id,organization_id,email,full_name,user_type,status,access_scope_type,access_scope_id)
  VALUES (v_customer,v_org,v_customer || '@example.test','Synthetic customer','ops_admin','active','client',v_client);
  PERFORM set_config('request.jwt.claims',jsonb_build_object('role','authenticated','sub',v_customer)::text,true);
  PERFORM set_config('request.jwt.claim.sub',v_customer::text,true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is((SELECT count(*) FROM public.feedback_events WHERE organization_id IN (v_org,v_other_org)),
    3::bigint,'client ledger access is limited to its two rated events and one sender event');
  RETURN NEXT throws_ok($sql$SELECT api.ui_list_resource_v1('feedback_events')$sql$,
    '42501','Shipment feedback requires an operator session','a client identity cannot list operator feedback');
  RESET ROLE;
  UPDATE public.users SET access_scope_type='sender',access_scope_id=v_sender WHERE id=v_customer;
  SET LOCAL ROLE authenticated;
  RETURN NEXT is((SELECT array_agg(sender_id) FROM public.feedback_events WHERE organization_id IN (v_org,v_other_org)),
    ARRAY[v_sender],'sender ledger access is limited to its own event');
  RETURN NEXT throws_ok($sql$SELECT api.ui_list_resource_v1('feedback_events')$sql$,
    '42501','Shipment feedback requires an operator session','a sender identity cannot list operator feedback');
  RESET ROLE;

  INSERT INTO public.users (id,organization_id,email,full_name,user_type,status,access_scope_type)
  VALUES (v_platform,v_org,v_platform || '@example.test','Synthetic platform reader','ops_admin','active','platform');
  v_policy := jsonb_set(v_policy,'{roles}',v_policy->'roles' ||
    '[{"key":"fixture_feedback_reader","capability_keys":["shipments.read"]}]'::jsonb);
  v_policy := jsonb_set(v_policy,'{assignments}',COALESCE(v_policy->'assignments','{}') ||
    jsonb_build_object('user_id',COALESCE(v_policy#>'{assignments,user_id}','{}') ||
      jsonb_build_object(v_platform::text,jsonb_build_array('fixture_feedback_reader'))));
  PERFORM public.upsert_settings_value_v1('access_control_policy',public.get_root_scope_type_key_v1(),NULL,
    v_policy,v_version,'Rollback-only platform feedback reader');
  PERFORM set_config('request.jwt.claims',jsonb_build_object('role','authenticated','sub',v_platform)::text,true);
  PERFORM set_config('request.jwt.claim.sub',v_platform::text,true);
  SET LOCAL ROLE authenticated;
  v_listed := api.ui_list_resource_v1('feedback_events',jsonb_build_object('id',jsonb_build_array(v_early,v_late,v_foreign)),
    3,0,'{"key":"comment","direction":"asc"}');
  RETURN NEXT is(jsonb_build_array(v_listed->'total',v_listed#>'{items,0,id}',v_listed#>'{items,1,id}'),
    jsonb_build_array(2,v_foreign,v_late),'platform access spans both tenants but still obeys the restrictive caller policy');
  RESET ROLE;
END;
$test$;

SELECT * FROM pg_temp.check_delivery_feedback();
RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
