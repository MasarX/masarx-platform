SET search_path TO public, pgtap, extensions, pg_temp;
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(17);

CREATE FUNCTION pg_temp.sign_in(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', p_user::text, true),
    set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
$$;

CREATE FUNCTION pg_temp.run_checks()
RETURNS SETOF text
LANGUAGE plpgsql
AS $$
DECLARE
  v_org UUID := gen_random_uuid();
  v_driver UUID := gen_random_uuid();
  v_target_driver UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_branch UUID := gen_random_uuid();
  v_source_run UUID := gen_random_uuid();
  v_target_run UUID := gen_random_uuid();
  v_stop UUID := gen_random_uuid();
  v_ship UUID := gen_random_uuid();
  v_key UUID := gen_random_uuid();
  v_resp JSONB;
  v_resp2 JSONB;
  v_task_id UUID;
  v_event_id UUID := gen_random_uuid();
  v_ops UUID := gen_random_uuid();
  v_client_user UUID := gen_random_uuid();
  v_other_org UUID := gen_random_uuid();
  v_other_ops UUID := gen_random_uuid();
  v_list JSONB;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'pgTAP mobile reassign bridge', 'pgt-mv2-reassign-' || substr(v_org::text, 1, 8))
  ON CONFLICT DO NOTHING;

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status)
  VALUES
    (v_driver, v_org, 'pgt-mv2-driver-' || substr(v_driver::text, 1, 8) || '@e.test', 'Mobile Driver', 'driver', 'active'),
    (v_target_driver, v_org, 'pgt-mv2-target-' || substr(v_target_driver::text, 1, 8) || '@e.test', 'Target Driver', 'driver', 'active')
  ON CONFLICT DO NOTHING;

  INSERT INTO public.driver_profiles (organization_id, user_id, status)
  VALUES
    (v_org, v_driver, 'active'),
    (v_org, v_target_driver, 'active')
  ON CONFLICT (organization_id, user_id) DO NOTHING;

  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['driver'], v_driver);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT v_org, v_driver, r.id, v_driver
    FROM public.rbac_roles r
   WHERE r.organization_id = v_org
     AND r.key = 'driver'
  ON CONFLICT DO NOTHING;

  INSERT INTO public.clients (id, organization_id, name, slug)
  VALUES (v_client, v_org, 'Client', 'pgt-mv2-reassign-c-' || substr(v_client::text, 1, 8))
  ON CONFLICT DO NOTHING;

  INSERT INTO public.branches (id, organization_id, name, code, branch_type, timezone, is_active)
  VALUES (v_branch, v_org, 'Branch', 'pgt-mv2-rb-' || substr(v_branch::text, 1, 8), 'primary', 'Asia/Riyadh', TRUE)
  ON CONFLICT DO NOTHING;

  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date, planned_start_at)
  VALUES
    (v_source_run, v_org, v_branch, v_driver, 'in_progress', CURRENT_DATE, now()),
    (v_target_run, v_org, v_branch, v_target_driver, 'in_progress', CURRENT_DATE, now())
  ON CONFLICT DO NOTHING;

  INSERT INTO public.route_run_assignments (
    organization_id, route_run_id, driver_user_id, assignment_mode, assignment_status, assigned_at
  )
  VALUES
    (v_org, v_source_run, v_driver, 'internal_driver', 'assigned', now()),
    (v_org, v_target_run, v_target_driver, 'internal_driver', 'assigned', now())
  ON CONFLICT DO NOTHING;

  INSERT INTO public.shipments (
    id, organization_id, client_id, service_type, tracking_number, box_count, priority_score, status, status_updated_at
  )
  VALUES (v_ship, v_org, v_client, 'delivery', 'MV2-RSG-' || substr(v_ship::text, 1, 8), 1, 50, 'pending', now())
  ON CONFLICT DO NOTHING;

  INSERT INTO public.route_stops (
    id, organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order, planned_window_start_at, metadata
  )
  VALUES (v_stop, v_org, v_source_run, v_client, v_ship, 'delivery', 1, now(), jsonb_build_object('status', 'pending'))
  ON CONFLICT DO NOTHING;

  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_other_org, 'pgTAP other tenant', 'pgt-mv2-other-' || substr(v_other_org::text, 1, 8));
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id, status)
  VALUES
    (v_ops, v_org, 'pgt-mv2-ops-' || substr(v_ops::text, 1, 8) || '@e.test', 'Dispatcher', 'ops_admin', 'tenant', NULL, 'active'),
    (v_client_user, v_org, 'pgt-mv2-client-' || substr(v_client_user::text, 1, 8) || '@e.test', 'Client Admin', 'client_admin', 'client', v_client, 'active'),
    (v_other_ops, v_other_org, 'pgt-mv2-other-' || substr(v_other_ops::text, 1, 8) || '@e.test', 'Other Dispatcher', 'ops_admin', 'tenant', NULL, 'active');

  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', v_driver::text, 'role', 'authenticated')::text,
    true
  );

  v_resp := public.submit_fieldops_reassign_v1(
    v_stop,
    v_target_driver,
    'Flat tire; dispatch handoff needed',
    v_key
  );
  v_task_id := NULLIF(v_resp->>'dispatch_task_id', '')::uuid;

  RETURN NEXT ok((v_resp->>'state') = 'requested' AND (v_resp->>'ok')::boolean, 'Mobile V2 reassign returns requested state');
  RETURN NEXT ok(v_task_id IS NOT NULL, 'Mobile V2 reassign returns Dispatch task id');
  RETURN NEXT ok(
    EXISTS (
      SELECT 1
        FROM public.tasks t
        JOIN public.task_types tt ON tt.id = t.task_type_id
       WHERE t.id = v_task_id
         AND tt.key = 'dispatch_exception_review'
         AND t.resource_type = 'route_stop'
         AND t.resource_id = v_stop
         AND t.status NOT IN ('completed', 'canceled')
         AND (t.metadata->>'mobile_v2_reassign_request')::boolean IS TRUE
         AND t.metadata->>'target_driver_user_id' = v_target_driver::text
    ),
    'Mobile V2 reassign creates pending Dispatch recovery task with target driver context'
  );
  RETURN NEXT ok(
    EXISTS (
      SELECT 1
        FROM public.decision_log dl
       WHERE dl.id = (v_resp->>'decision_log_id')::uuid
         AND dl.decision_category = 'fieldops_reassign'
         AND dl.resource_type = 'route_stop'
         AND dl.resource_id = v_stop
    ),
    'Mobile V2 reassign writes canonical decision log'
  );

  v_resp2 := public.submit_fieldops_reassign_v1(
    v_stop,
    v_target_driver,
    'Flat tire; dispatch handoff needed',
    v_key
  );
  RETURN NEXT is(v_resp2->>'dispatch_task_id', v_task_id::text, 'Mobile V2 reassign replay returns same Dispatch task');

  RETURN NEXT throws_ok(format('SELECT api.ui_route_stop_handover_requests_v1(%L)', v_source_run), '42501', NULL,
    'A driver cannot list handover requests');
  PERFORM pg_temp.sign_in(v_client_user);
  RETURN NEXT throws_ok(format('SELECT api.ui_route_stop_handover_requests_v1(%L)', v_source_run), '42501', NULL,
    'A client admin cannot list handover requests');
  PERFORM pg_temp.sign_in(v_other_ops);
  RETURN NEXT throws_ok(format('SELECT api.ui_route_stop_handover_requests_v1(%L)', v_source_run), '42501',
    'route_stop_handover_requests_forbidden', 'Another tenant cannot list handover requests');
  PERFORM pg_temp.sign_in(v_ops);
  RETURN NEXT throws_ok(format('SELECT api.ui_route_stop_handover_requests_v1(%L)', gen_random_uuid()), '42501',
    'route_stop_handover_requests_forbidden', 'A run that does not exist answers the same');
  v_list := api.ui_route_stop_handover_requests_v1(v_source_run);
  RETURN NEXT is(jsonb_array_length(v_list), 1, 'A dispatcher sees the open request of the run');
  RETURN NEXT is(
    (v_list->0) - 'created_at'::text - 'tracking_number'::text,
    jsonb_build_object('id', v_task_id, 'route_stop_id', v_stop, 'shipment_id', v_ship, 'requested_by_user_id', v_driver,
      'target_driver_user_id', v_target_driver, 'target_driver_name', 'Target Driver',
      'reason', 'Flat tire; dispatch handoff needed'),
    'The request names the stop, the target driver and the reason, and nothing else of the task');
  RETURN NEXT is(api.ui_route_stop_handover_requests_v1(v_target_run), '[]'::jsonb, 'Another run lists none');

  INSERT INTO public.route_stop_reassignment_events (
    id,
    organization_id,
    route_stop_id,
    client_id,
    shipment_id,
    source_route_run_id,
    target_route_run_id,
    event_type,
    actor_system,
    payload
  )
  VALUES (
    v_event_id,
    v_org,
    v_stop,
    v_client,
    v_ship,
    v_source_run,
    v_target_run,
    'reassigned',
    'pgtap',
    jsonb_build_object('target_assignment', jsonb_build_object('driver_user_id', v_target_driver))
  );

  RETURN NEXT is(
    (SELECT t.status FROM public.tasks t WHERE t.id = v_task_id),
    'completed',
    'Canonical reassignment event completes pending Mobile V2 Dispatch task'
  );
  RETURN NEXT is(api.ui_route_stop_handover_requests_v1(v_source_run), '[]'::jsonb, 'Once the stop has moved the request leaves the list');
  RETURN NEXT ok(
    EXISTS (
      SELECT 1
        FROM public.task_events te
       WHERE te.task_id = v_task_id
         AND te.to_status = 'completed'
         AND te.payload->>'route_stop_reassignment_event_id' = v_event_id::text
    ),
    'Task completion event links back to route_stop_reassignment_events'
  );

  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
END;
$$;

SELECT * FROM pg_temp.run_checks();

SELECT has_trigger(
  'public',
  'route_stop_reassignment_events',
  'trg_route_stop_reassign_complete_fieldops_request',
  'route_stop_reassignment_events completes Mobile V2 reassignment request tasks'
);

SELECT ok(
  has_function_privilege('authenticated', 'api.ui_route_stop_handover_requests_v1(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'api.ui_route_stop_handover_requests_v1(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.ui_route_stop_handover_requests_v1(uuid)', 'EXECUTE'),
  'Only signed-in people can ask for the handover requests'
);

SELECT * FROM finish();
ROLLBACK;
