-- A client that retries after a timeout gets the workflow readback of the first call (#931).
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(6);

CREATE FUNCTION pg_temp.check_amend_cancel_replay()
RETURNS SETOF TEXT
LANGUAGE plpgsql
AS $test$
DECLARE
  v_org UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid();
  v_ops UUID := gen_random_uuid();
  v_shipment UUID;
  v_policy JSONB;
  v_operation TEXT;
  v_input JSONB;
  v_first JSONB;
  v_replay JSONB;
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Replay test', 'replay-' || left(v_org::text, 8));
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, v_org, 'Replay client', 'replay-' || left(v_client::text, 8), 'active');
  INSERT INTO public.senders (id, client_id, name, brand_name, status)
  VALUES (v_sender, v_client, 'Replay sender', 'Replay sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (v_ops, v_org, 'replay-' || left(v_ops::text, 8) || '@example.test', 'Replay operator',
          'ops_admin', 'active', 'tenant');
  v_policy := '{
    "version":1,
    "modify":{"allowed_statuses":["pending"],"allowed_fields":["special_instructions"],
              "workflow_template_name":"shipment_modify_v1"},
    "delete":{"allowed_statuses":["pending"],"mode":"soft_cancel","target_status":"cancelled",
              "window_hours":24,"workflow_template_name":"shipment_delete_v1"},
    "address":{"allowed_statuses":["pending"]},
    "reschedule":{"allowed_statuses":["pending"],"workflow_template_name":"shipment_reschedule_v1"}
  }';

  PERFORM set_config('request.jwt.claim.sub', v_ops::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object(
    'role', 'authenticated', 'sub', v_ops, 'organization_id', v_org, 'access_scope_type', 'tenant'
  )::text, TRUE);

  -- Onboarding copies the root policy to the sender, so policy changes must be written there.
  FOREACH v_operation IN ARRAY ARRAY['modify', 'cancel'] LOOP
    v_shipment := gen_random_uuid();
    PERFORM public.upsert_settings_value_v1(
      'shipment_operation_policy', 'sender', v_sender, v_policy, 1, 'Replay fixture');
    INSERT INTO public.shipments (id, organization_id, client_id, sender_id, tracking_number,
                                  service_type, service_level, status, created_at)
    VALUES (v_shipment, v_org, v_client, v_sender, 'REPLAY-' || left(v_shipment::text, 12),
            'delivery', 'standard', 'pending', now());
    v_input := jsonb_build_object('shipment_id', v_shipment, 'operation', v_operation, 'surface', 'console',
      'changes', jsonb_build_object('special_instructions', 'Replay'), 'reason', 'Replay',
      'idempotency_key', gen_random_uuid());

    EXECUTE 'SET LOCAL ROLE authenticated';
    v_first := api.shipment_amend_cancel_v1(v_input);
    EXECUTE 'SET LOCAL ROLE postgres';
    RETURN NEXT ok(v_first->>'ok' = 'true' AND v_first->>'workflow_run_id' IS NOT NULL
      AND v_first->>'workflow_template_name'
        = CASE v_operation WHEN 'modify' THEN 'shipment_modify_v1' ELSE 'shipment_delete_v1' END,
      v_operation || ' reports its workflow template on the first call');

    -- The retry must report the run that happened, not the template a new call would pick.
    PERFORM public.upsert_settings_value_v1('shipment_operation_policy', 'sender', v_sender,
      jsonb_set(v_policy, ARRAY[CASE v_operation WHEN 'modify' THEN 'modify' ELSE 'delete' END,
        'workflow_template_name'], '"shipment_reschedule_v1"'), 1, 'Replay changed template');
    EXECUTE 'SET LOCAL ROLE authenticated';
    v_replay := api.shipment_amend_cancel_v1(v_input);
    EXECUTE 'SET LOCAL ROLE postgres';
    RETURN NEXT ok(v_replay->>'already_processed' = 'true'
      AND v_replay->>'shipment_action_id' = v_first->>'shipment_action_id',
      v_operation || ' replay returns the recorded action');
    RETURN NEXT is(
      jsonb_build_array(v_replay->'workflow_run_id', v_replay->'workflow_template_id',
        v_replay->'workflow_template_name', v_replay->'workflow_template'),
      jsonb_build_array(v_first->'workflow_run_id', v_first->'workflow_template_id',
        v_first->'workflow_template_name', v_first->'workflow_template'),
      v_operation || ' replay returns the workflow readback of the first call');
  END LOOP;
END;
$test$;

SELECT * FROM pg_temp.check_amend_cancel_replay();
SELECT * FROM finish();
ROLLBACK;
