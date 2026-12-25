-- A submitted form may have been opened before a planner froze the route.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT is(public.resolve_shipment_operation_policy_v1('{}')->>'amend_lock_after',
          'route_freeze', 'the root policy locks shipment changes at route freeze');

SELECT ok(NOT has_function_privilege('authenticated',
  'public.shipment_operation_guard_state_v1(jsonb,uuid,uuid,text,timestamptz)', 'EXECUTE'),
  'the shipment-aware guard is internal to the access-checked RPCs');

CREATE FUNCTION pg_temp.check_shipment_freeze()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_other_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid();
  v_ops UUID := gen_random_uuid();
  v_target UUID := gen_random_uuid();
  v_cancel UUID := gen_random_uuid();
  v_removed UUID := gen_random_uuid();
  v_plan UUID := gen_random_uuid();
  v_run UUID;
  v_task UUID;
  v_claims TEXT;
  v_before JSONB;
  v_after JSONB;
  v_request JSONB;
  v_result JSONB;
  v_amend JSONB;
  v_action TEXT;
  v_cancel_action TEXT;
  v_operation TEXT;
  v_status TEXT;
  v_runs BIGINT;
  v_actions BIGINT;
  v_key BIGINT;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Freeze test', 'freeze-' || left(v_org::text, 8)),
         (v_other_org, 'Other route', 'other-' || left(v_other_org::text, 8));
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, v_org, 'Freeze client', 'freeze-' || left(v_client::text, 8), 'active');
  INSERT INTO public.senders (id, client_id, name, brand_name, status)
  VALUES (v_sender, v_client, 'Freeze sender', 'Freeze sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (v_ops, v_org, 'freeze-' || left(v_ops::text, 8) || '@example.test', 'Freeze operator',
          'ops_admin', 'active', 'tenant');

  -- Scoped rows written before amend_lock_after existed inherit the root rule.
  -- Onboarding copies the root policy to the sender, so write the row that wins there.
  PERFORM public.upsert_settings_value_v1('shipment_operation_policy', 'sender', v_sender, '{
    "version":1,
    "modify":{"allowed_statuses":["pending"],"allowed_fields":["special_instructions"],
              "workflow_template_name":"shipment_modify_v1"},
    "delete":{"allowed_statuses":["pending"],"mode":"soft_cancel","target_status":"cancelled",
              "window_hours":24,"workflow_template_name":"shipment_delete_v1"},
    "address":{"allowed_statuses":["pending"]},
    "reschedule":{"allowed_statuses":["pending"]},
    "return":{"allowed_statuses":["pending"]}
  }'::jsonb, 1, 'Shipment freeze fixture');

  INSERT INTO public.shipments (id, organization_id, client_id, sender_id, tracking_number,
                                service_type, service_level, status, created_at)
  SELECT id, v_org, v_client, v_sender, 'FREEZE-' || left(id::text, 12), 'delivery', 'standard', 'pending', now()
    FROM unnest(ARRAY[v_target, v_cancel, v_removed]) AS ids(id);

  -- Only the solved stops count. A foreign plan with the same UUID cannot block a shipment.
  INSERT INTO public.route_plans (id, organization_id, status, inputs, solution)
  VALUES (v_plan, v_org, 'solved',
          jsonb_build_object('stops', jsonb_build_array(jsonb_build_object('shipment_id', v_removed))),
          jsonb_build_object('stops', jsonb_build_array(
            jsonb_build_object('shipment_id', upper(v_target::text)),
            jsonb_build_object('shipment_id', v_cancel)))),
         (gen_random_uuid(), v_other_org, 'frozen',
          jsonb_build_object('stops', jsonb_build_array(jsonb_build_object('shipment_id', v_target))), '{}');

  PERFORM set_config('request.jwt.claim.sub', v_ops::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'role', 'authenticated', 'sub', v_ops, 'organization_id', v_org, 'access_scope_type', 'tenant'
  )::text, TRUE);
  EXECUTE 'SET LOCAL ROLE authenticated';

  v_before := api.shipment_amend_cancel_options_v1(v_target);
  FOREACH v_operation IN ARRAY ARRAY['modify', 'address', 'reschedule', 'cancel'] LOOP
    RETURN NEXT is(v_before#>>ARRAY['operations', v_operation, 'allowed'], 'true',
                   v_operation || ' offered on the solved route');
  END LOOP;
  v_amend := jsonb_build_object('shipment_id', v_target, 'operation', 'modify', 'surface', 'console',
    'changes', jsonb_build_object('special_instructions', 'Before freeze'), 'idempotency_key', gen_random_uuid());
  v_result := api.shipment_amend_cancel_v1(v_amend);
  v_action := v_result->>'shipment_action_id';
  RETURN NEXT ok(v_result->>'ok' = 'true' AND v_action IS NOT NULL, 'amend writes an action before freeze');

  v_request := jsonb_build_object('shipment_id', v_cancel, 'operation', 'cancel', 'surface', 'portal',
                                 'reason', 'Before freeze', 'idempotency_key', gen_random_uuid());
  v_result := api.shipment_amend_cancel_v1(v_request);
  v_cancel_action := v_result->>'shipment_action_id';
  RETURN NEXT ok(v_result->>'ok' = 'true' AND v_cancel_action IS NOT NULL, 'cancel writes an action before freeze');

  v_result := api.shipment_amend_cancel_v1(v_request || jsonb_build_object('shipment_id', v_target, 'dry_run', TRUE));
  RETURN NEXT is(v_result->>'dry_run', 'true', 'a cancellation preview is available before freeze');
  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT is((SELECT status FROM public.shipments WHERE id = v_cancel), 'cancelled', 'cancel changed the shipment');
  SELECT count(*) INTO v_runs FROM public.workflow_runs WHERE context->>'shipment_id' IN (v_target::text, v_cancel::text);
  SELECT count(*) INTO v_actions FROM public.shipment_actions WHERE shipment_id IN (v_target, v_cancel);

  -- Check both sides of the transaction lock on the same bigint key without timing a race.
  v_key := public.shipment_route_lock_key_v1(v_org, v_target);
  RETURN NEXT ok(EXISTS (SELECT 1 FROM pg_locks
    WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND mode = 'ShareLock' AND granted
      AND objsubid = 1 AND classid::bigint = ((v_key >> 32) & 4294967295) AND objid::bigint = (v_key & 4294967295)),
    'the guard retains a shared shipment lock through the transaction');
  PERFORM public.freeze_route_plan_v1(jsonb_build_object('route_plan_id', v_plan));
  RETURN NEXT ok(EXISTS (SELECT 1 FROM pg_locks
    WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND mode = 'ExclusiveLock' AND granted
      AND objsubid = 1 AND classid::bigint = ((v_key >> 32) & 4294967295) AND objid::bigint = (v_key & 4294967295)),
    'freezing the plan takes the conflicting lock on the same shipment');

  EXECUTE 'SET LOCAL ROLE authenticated';
  v_after := api.shipment_amend_cancel_options_v1(v_target);
  RETURN NEXT is(v_after#>>'{operations,return,allowed}', 'true', 'the separate return policy still applies');
  RETURN NEXT is(api.shipment_amend_cancel_options_v1(v_removed)#>>'{operations,modify,allowed}', 'true',
                 'a shipment removed by the solver is still editable');
  FOREACH v_operation IN ARRAY ARRAY['modify', 'address', 'reschedule', 'cancel'] LOOP
    RETURN NEXT ok(v_after#>>ARRAY['operations', v_operation, 'allowed'] = 'false'
      AND v_after#>>ARRAY['operations', v_operation, 'reason'] = 'shipment_route_frozen',
      v_operation || ' disabled after freeze before any execution stops exist');
    v_result := api.shipment_amend_cancel_v1(jsonb_build_object(
      'shipment_id', v_target, 'operation', v_operation, 'surface', 'console', 'idempotency_key', gen_random_uuid(),
      'changes', jsonb_build_object('special_instructions', 'Too late'), 'reason', 'Too late',
      'address', jsonb_build_object('line1', 'Synthetic street', 'city', 'Riyadh', 'country', 'SA'),
      'slot_date', current_date + 1
    ));
    RETURN NEXT ok(v_result->>'ok' = 'false' AND v_result#>>'{error,code}' = 'shipment_route_frozen'
      AND v_result->'lock_state' = v_after#>ARRAY['operations', v_operation] AND NOT (v_result ? 'workflow_run_id'),
      v_operation || ' refused on submit even though the original options allowed it');
  END LOOP;
  v_result := api.shipment_amend_cancel_v1(v_request || jsonb_build_object('shipment_id', v_target, 'dry_run', TRUE));
  RETURN NEXT is(v_result#>>'{error,code}', 'shipment_route_frozen', 'the same preview is refused after freeze');
  v_result := api.shipment_amend_cancel_v1(v_amend);
  RETURN NEXT ok(v_result->>'already_processed' = 'true' AND v_result->>'shipment_action_id' = v_action,
                 'amend replay returns the original action after freeze');
  v_result := api.shipment_amend_cancel_v1(v_request);
  RETURN NEXT ok(v_result->>'already_processed' = 'true' AND v_result->>'shipment_action_id' = v_cancel_action,
                 'cancel replay returns the original action after freeze');

  EXECUTE 'SET LOCAL ROLE postgres';
  RETURN NEXT is((SELECT count(*) FROM public.workflow_runs WHERE context->>'shipment_id' IN (v_target::text, v_cancel::text)),
                 v_runs, 'denials and replays start no workflows');
  RETURN NEXT is((SELECT count(*) FROM public.shipment_actions WHERE shipment_id IN (v_target, v_cancel)),
                 v_actions, 'denials and replays add no actions');
  RETURN NEXT ok((SELECT status = 'pending' AND special_instructions = 'Before freeze'
                  FROM public.shipments WHERE id = v_target), 'the frozen shipment retains its original amendment');

  FOREACH v_status IN ARRAY ARRAY['published', 'applied', 'executing'] LOOP
    UPDATE public.route_plans SET status = v_status WHERE id = v_plan;
    RETURN NEXT is(api.shipment_amend_cancel_options_v1(v_target)#>>'{operations,cancel,reason}',
                   'shipment_route_frozen', v_status || ' keeps the route locked');
  END LOOP;

  -- The plan keeps its status after execution, so the stop decides when the hold ends.
  UPDATE public.route_plans SET status = 'applied' WHERE id = v_plan;
  SELECT r.route_run_id INTO STRICT v_run FROM public.create_route_run_v1(jsonb_build_object(
    'organization_id', v_org, 'stops', jsonb_build_array(jsonb_build_object(
      'client_id', v_client, 'shipment_id', v_target, 'stop_kind', 'delivery', 'sequence_order', 1)))) r;
  UPDATE public.route_runs SET route_plan_id = v_plan WHERE id = v_run;
  RETURN NEXT is(api.shipment_amend_cancel_options_v1(v_target)#>>'{operations,reschedule,reason}',
                 'shipment_route_frozen', 'an open stop on the applied route keeps the shipment locked');
  v_claims := current_setting('request.jwt.claims');
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', TRUE);
  SELECT made.task_id INTO STRICT v_task FROM public.create_task_system_v1(jsonb_build_object(
    'task_type_key', 'dispatch_reschedule_delivery', 'resource_type', 'shipment', 'resource_id', v_target,
    'idempotency_key', 'freeze-proposal-' || v_target, 'actor_system', 'pgtap',
    'context', jsonb_build_object('organization_id', v_org, 'client_id', v_client, 'shipment_id', v_target),
    'metadata', jsonb_build_object('proposal_kind', 'route_stop_reschedule_v1'))) made;
  PERFORM set_config('request.jwt.claims', v_claims, TRUE);
  v_after := api.shipment_amend_cancel_options_v1(v_target);
  RETURN NEXT is(v_after#>>'{operations,reschedule,allowed}', 'true',
                 'a dispatcher can accept the reschedule that the driver proposed');
  RETURN NEXT is(v_after#>>'{operations,cancel,reason}', 'shipment_route_frozen',
                 'a driver reschedule proposal does not release cancellation');
  UPDATE public.tasks SET status = 'canceled', canceled_at = now() WHERE id = v_task;
  RETURN NEXT is(api.shipment_amend_cancel_options_v1(v_target)#>>'{operations,reschedule,reason}',
                 'shipment_route_frozen', 'a closed proposal no longer releases reschedule');
  UPDATE public.route_stops SET metadata = metadata || '{"status":"failed"}' WHERE route_run_id = v_run;
  RETURN NEXT is(api.shipment_amend_cancel_options_v1(v_target)#>>'{operations,reschedule,allowed}',
                 'true', 'a failed delivery can be rescheduled while its old route stays applied');
  UPDATE public.route_stops SET metadata = metadata - 'status' WHERE route_run_id = v_run;
  UPDATE public.route_runs SET status = 'completed' WHERE id = v_run;
  RETURN NEXT is(api.shipment_amend_cancel_options_v1(v_target)#>>'{operations,reschedule,allowed}',
                 'true', 'a stop left over from a completed route no longer locks the shipment');
  UPDATE public.route_plans SET status = 'canceled' WHERE id = v_plan;
  INSERT INTO public.route_plans (organization_id, status, inputs)
  VALUES (v_org, 'frozen', jsonb_build_object('stops', jsonb_build_array(jsonb_build_object('shipment_id', v_removed))));
  RETURN NEXT is(api.shipment_amend_cancel_options_v1(v_removed)#>>'{operations,cancel,reason}',
                 'shipment_route_frozen', 'input stops count when there is no solution');
  RETURN NEXT is(api.shipment_amend_cancel_options_v1(v_target)#>>'{operations,cancel,allowed}',
                 'true', 'neither a retired route nor a different shipment locks this one');
END;
$test$;

SELECT * FROM pg_temp.check_shipment_freeze();
SELECT * FROM finish();
ROLLBACK;
