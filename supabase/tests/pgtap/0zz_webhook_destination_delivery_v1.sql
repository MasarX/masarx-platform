BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();
SELECT ok(NOT has_function_privilege(role_name, signature, 'EXECUTE'), role_name || ' cannot run ' || signature)
  FROM unnest(ARRAY['authenticated','anon','edge_api_caller_role']) role_name,
    unnest(ARRAY['public.claim_webhook_destination_probe_v1(uuid)',
      'public.record_webhook_delivery_result_v1(uuid,boolean,text,text)',
      'public.queue_due_webhook_probes_v1(integer)',
      'public.webhook_retry_block_v1(uuid)',
      'public.enqueue_webhook_delivery_v1(public.webhook_destinations,jsonb,uuid)']) signature;
SELECT is(cardinality(string_to_array(pg_get_functiondef('public.claim_pending_jobs(integer)'::regprocedure),
  'public.queue_due_webhook_probes_v1(')),2,'one probe sweep in the installed SQL scheduler');
SELECT unalike(pg_get_functiondef('public.claim_edge_job_by_id_v1(uuid)'::regprocedure) ||
  pg_get_functiondef('public.claim_pending_edge_job_ids_v1(integer)'::regprocedure),
  '%queue_due_webhook_probes_v1%', 'Edge never sweeps for more probes');
SELECT hasnt_column('api','webhook_destinations','probe_event_id','the active probe nonce is absent from the API view');
SELECT ok(NOT EXISTS (SELECT FROM public.audit_redaction_rules WHERE table_schema = 'public'
  AND table_name = 'webhook_destinations' AND mode = 'allowlist' AND 'probe_event_id' = ANY(columns)),
  'the probe nonce is absent from the audit allowlist');
SELECT ok(public.webhook_status_matches_v1('{"mode":"allowlist","statuses":["Delivered"]}','delivered')
  AND NOT public.webhook_status_matches_v1('{"mode":"blocklist","statuses":["Delivered"]}','delivered')
  AND NOT public.webhook_status_matches_v1('{"mode":"all","unknown":true}','delivered')
  AND NOT public.webhook_status_matches_v1('{"mode":"blocklist","statuses":{}}','delivered'),
  'status filters are case insensitive and invalid filters fail closed');
SELECT ok(public.webhook_http_target_v1('https://RECEIVER.example.test:443/Status#section')
  = public.webhook_http_target_v1('https://receiver.example.test/Status')
  AND public.webhook_http_target_v1('https://receiver.example.test/Status')
  <> public.webhook_http_target_v1('https://receiver.example.test/status'),
  'overlap compares HTTP origins without folding path case');

-- Exercise the same lease, call spec and completion RPCs used by api-caller.
CREATE FUNCTION pg_temp.deliver(j uuid, code integer) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE token uuid; spec jsonb;
BEGIN
  PERFORM public.handoff_outbound_call_to_edge_v1(id,method,headers,NULL)
    FROM public.outbound_calls WHERE id = j AND status = 'pending';
  SELECT lease_token INTO token FROM public.claim_edge_job_by_id_v1(j);
  spec := public.get_claimed_edge_job_call_spec_v1(j,token);
  IF spec IS NULL THEN RETURN NULL; END IF;
  IF code BETWEEN 200 AND 299 THEN
    PERFORM public.mark_claimed_edge_job_success_v1(j,token,code,'{}','{}',1);
  ELSE
    PERFORM public.mark_claimed_edge_job_failure_v1(j,token,code,'{}','{}','http_failure',1);
  END IF;
  RETURN spec;
END; $$;

-- Use the real entry points when the delivery inspector and system work are installed.
CREATE FUNCTION pg_temp.replay(v_path text, v_job uuid, v_org uuid, v_client uuid) RETURNS text LANGUAGE plpgsql AS $$
DECLARE result jsonb; batch uuid;
BEGIN
  CASE v_path
    WHEN 'inspector' THEN
      batch := (public.client_delivery_replay_enqueue_v1(jsonb_build_object('idempotency_key',gen_random_uuid(),
        'items',jsonb_build_array(jsonb_build_object('delivery_id',v_job,'direction','outbound'))))->>'job_id')::uuid;
      PERFORM public.client_delivery_replay_process_v1(batch,1);
      RETURN (SELECT outcome_code FROM public.client_delivery_replay_job_items WHERE job_id = batch AND delivery_id = v_job);
    WHEN 'system' THEN
      result := public.system_work_apply_source_action_v1('outbound_call',v_job,v_org,'retry','Synthetic replay');
    WHEN 'portal' THEN
      BEGIN
        result := public.client_updates_retry_v1(jsonb_build_object('client_id',v_client,'delivery_id',v_job));
      EXCEPTION WHEN check_violation THEN RETURN split_part(SQLERRM,':',2);
      END;
    ELSE result := public.ui_retry_webhook_delivery_v1(jsonb_build_object('delivery_id',v_job));
  END CASE;
  RETURN CASE WHEN result @> '{"ok":true,"status":"waiting"}' THEN 'requeued'
    ELSE COALESCE(result#>>'{error,code}',result->>'status') END;
END; $$;

CREATE FUNCTION pg_temp.delivery_checks() RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  org uuid := gen_random_uuid(); other_org uuid := gen_random_uuid();
  client uuid := gen_random_uuid(); peer uuid := gen_random_uuid(); other_client uuid := gen_random_uuid();
  shipment uuid := gen_random_uuid(); sender uuid := gen_random_uuid();
  a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); other_dest uuid := gen_random_uuid();
  job uuid; late uuid; probe uuid; stale uuid; token uuid; spec jsonb; dest public.webhook_destinations;
  provider uuid := gen_random_uuid(); credential uuid := gen_random_uuid();
  synthetic text := encode(gen_random_bytes(20),'hex');
  claimed uuid[]; failed_probe uuid; debit record; prior_units bigint;
  fair boolean := to_regprocedure('public.lease_outbound_edge_turn_v1(uuid,uuid,timestamptz,boolean)') IS NOT NULL;
  actor uuid := gen_random_uuid(); replay_path text; original public.outbound_calls; queued uuid; details jsonb;
  caller uuid := gen_random_uuid(); control uuid;
BEGIN
  PERFORM set_config('app.organization_onboarding_source','provision_demo_accounts_v1',true);
  INSERT INTO public.organizations(id,name,slug) SELECT id,'Fixture','org-'||id FROM unnest(ARRAY[org,other_org]) id;
  PERFORM set_config('app.organization_onboarding_source','',true);
  INSERT INTO public.clients(id,organization_id,name,slug,status) VALUES
    (client,org,'Client','client-'||client,'active'),(peer,org,'Peer','peer-'||peer,'active'),
    (other_client,other_org,'Other','other-'||other_client,'active');
  INSERT INTO public.senders(id,client_id,name,status) VALUES (sender,client,'Sender','active');
  INSERT INTO public.shipments(id,organization_id,client_id,sender_id,service_type,box_count,tracking_number,status)
    VALUES (shipment,org,client,sender,'delivery',1,'HOOK-'||shipment,'pending');
  INSERT INTO public.webhook_destinations(id,organization_id,client_id,name,endpoint_url,failure_threshold,headers) VALUES
    (a,org,client,'a','https://hooks.example.test/a',2,'{"Idempotency-Key":"operator","x-idempotency-key":"operator"}'),
    (b,org,client,'b','https://hooks.example.test/b',2,'{}'),
    (gen_random_uuid(),org,peer,'peer','https://hooks.example.test/peer',2,'{}'),
    (other_dest,other_org,other_client,'other','https://hooks.example.test/other',2,'{}'),
    (gen_random_uuid(),org,client,'filtered','https://hooks.example.test/filtered',2,'{}'),
    (gen_random_uuid(),org,client,'off','https://hooks.example.test/off',2,'{}');
  INSERT INTO public.providers(id,organization_id,name,provider_type,enabled,metadata)
    VALUES (provider,org,'Webhook provider','http',true,'{}');
  INSERT INTO public.provider_auth_configs(id,provider_id,auth_type,credentials,credentials_vault_id)
    VALUES (credential,provider,'api_key',NULL,vault.create_secret(jsonb_build_object('api_key',synthetic)::text,
      'provider_auth_configs/'||credential,'Rollback-only webhook fixture',NULL));
  UPDATE public.webhook_destinations SET auth_config_id = credential WHERE id = b;
  RETURN NEXT throws_ok(format('UPDATE public.webhook_destinations SET auth_config_id=%L WHERE client_id=%L',credential,other_client),
    '42501','webhook_destination_auth_scope_invalid','a different tenant cannot bind this credential');
  INSERT INTO public.webhook_subscriptions(organization_id,client_id,destination_id,event_key,schema_version,enabled,filter)
    SELECT organization_id,client_id,id,'shipment.status_changed',1,name <> 'off',
      CASE WHEN name = 'filtered' THEN '{"mode":"allowlist","statuses":["cancelled"]}' ELSE '{}' END::jsonb
    FROM public.webhook_destinations WHERE organization_id IN (org,other_org);
  UPDATE public.shipments SET status = 'in_transit' WHERE id = shipment;
  UPDATE public.shipments SET status = 'in_transit' WHERE id = shipment;
  RETURN NEXT is((SELECT array_agg(url ORDER BY url) FROM public.outbound_calls WHERE shipment_id = shipment),
    ARRAY['https://hooks.example.test/a','https://hooks.example.test/b'], 'only active matching destinations, once per status change');
  SELECT id INTO job FROM public.outbound_calls WHERE shipment_id = shipment AND context->>'webhook_destination_id' = a::text;
  spec := pg_temp.deliver(job,503);
  RETURN NEXT is(spec->'headers',jsonb_build_object('content-type','application/json','idempotency-key',a||':'||(spec#>>'{body,event_id}')),
    'the worker receives a destination-specific key without operator overrides');
  RETURN NEXT is((SELECT status FROM public.outbound_calls WHERE id = job),'failed','transient failure uses bounded retry policy');
  RETURN NEXT is((SELECT failure_count FROM public.webhook_destinations WHERE id = a),0,'retry is not a terminal result');
  UPDATE public.outbound_calls SET scheduled_at = now() WHERE id = job;
  RETURN NEXT is(pg_temp.deliver(job,400)->'headers',spec->'headers','retry preserves idempotency key');
  RETURN NEXT is((SELECT failure_count FROM public.webhook_destinations WHERE id = a),1,'permanent failure counted once');
  RETURN NEXT is(public.record_webhook_delivery_result_v1(a,false,'duplicate','delivery:'||job)->>'deduplicated','true','result replay ignored');
  SELECT id INTO job FROM public.outbound_calls WHERE shipment_id = shipment AND context->>'webhook_destination_id' = b::text;
  RETURN NEXT ok((SELECT context#>>'{auth,auth_config_id}' = credential::text
    AND position(synthetic IN (headers || body || context)::text) = 0 FROM public.outbound_calls WHERE id = job),
    'queue stores only an auth reference');
  UPDATE public.provider_auth_configs SET expires_at = now() WHERE id = credential;
  RETURN NEXT is(pg_temp.deliver(job,204),NULL::jsonb,'automatic dispatch defers expired credentials');
  RETURN NEXT ok((SELECT status = 'pending_edge' AND scheduled_at > now() AND error_message = 'credential_expired'
    FROM public.outbound_calls WHERE id = job),'automatic repair waits for refresh');
  UPDATE public.provider_auth_configs SET expires_at = NULL WHERE id = credential;
  UPDATE public.outbound_calls SET scheduled_at = now() WHERE id = job;
  spec := pg_temp.deliver(job,204);
  RETURN NEXT ok(spec#>>'{headers,x-api-key}' = synthetic,'only the leased call resolves the Vault value');
  RETURN NEXT is((SELECT status FROM public.outbound_calls WHERE id = job),'completed','healthy sibling delivered normally');
  UPDATE public.shipments SET status = 'out_for_delivery' WHERE id = shipment;
  SELECT id INTO job FROM public.outbound_calls WHERE shipment_id = shipment AND context->>'webhook_destination_id' = a::text
    AND body#>>'{shipment,status}' = 'out_for_delivery';
  UPDATE public.shipments SET status = 'delivered' WHERE id = shipment;
  SELECT id INTO late FROM public.outbound_calls WHERE shipment_id = shipment AND context->>'webhook_destination_id' = a::text
    AND body#>>'{shipment,status}' = 'delivered';
  PERFORM pg_temp.deliver(job,400);
  RETURN NEXT is((SELECT circuit_state FROM public.webhook_destinations WHERE id = a),'disabled','threshold disables only failed destination');
  RETURN NEXT is(public.claim_webhook_destination_probe_v1(a),NULL::jsonb,'cooldown enforced');
  UPDATE public.outbound_calls SET scheduled_at = now() + interval '1 day' WHERE status = 'pending' AND scheduled_at <= now();
  UPDATE public.cron_config SET enabled = true WHERE worker_name = 'outbound_worker';
  PERFORM set_config('app.force_worker','outbound_worker',true);
  UPDATE public.webhook_destinations SET next_probe_at = now() WHERE id = a;
  IF fair THEN
    SELECT COALESCE(sum(units),0) INTO prior_units FROM public.system_work_charges
      WHERE queue_key = 'messages_and_calls' AND organization_id = org;
  END IF;
  INSERT INTO public.users(id,organization_id,email,full_name,user_type,status,access_scope_type)
    SELECT id,tenant,id||'@example.test','Operator','super_admin','active','tenant' FROM (VALUES (actor,org),(caller,other_org)) u(id,tenant);
  control := public.enqueue_detached_outbound_call_v1(jsonb_build_object(
    'call_type','client_webhook','target_type','client','target_id',other_client,'method','POST',
    'url','https://hooks.example.test/control','context',jsonb_build_object('organization_id',other_org,'client_id',other_client)));
  PERFORM set_config('request.jwt.claim.sub',caller::text,true), set_config('request.jwt.claim.role','authenticated',true),
    set_config('request.jwt.claims',jsonb_build_object('sub',caller,'role','authenticated')::text,true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(public.current_user_org_id(),other_org,'inline worker caller belongs to the other tenant');
  details := public.run_outbound_worker()::jsonb;
  RESET ROLE;
  RESET request.jwt.claim.sub;
  RESET request.jwt.claim.role;
  RESET request.jwt.claims;
  RETURN NEXT ok(details @> '{"status":"completed","items_processed":1,"error_occurred":false}'
    AND (SELECT status = 'pending_edge' FROM public.outbound_calls WHERE id = control),'authenticated worker dispatched its own tenant job');
  RETURN NEXT ok((SELECT circuit_state = 'disabled' AND next_probe_at = now() AND probe_event_id IS NULL AND probe_in_flight_at IS NULL
    FROM public.webhook_destinations WHERE id = a) AND NOT EXISTS (SELECT FROM public.outbound_calls
    WHERE context->>'webhook_destination_id' = a::text AND context->>'event_key' = 'recovery_probe'),'foreign due probe untouched');
  IF fair THEN
    RETURN NEXT is((SELECT sum(units) FROM public.system_work_charges WHERE queue_key = 'messages_and_calls' AND organization_id = org),
      prior_units,'authenticated worker spent no foreign budget');
  END IF;
  SELECT array_agg(job_id) INTO claimed FROM public.claim_pending_jobs(10);
  SELECT oc.id INTO STRICT probe FROM public.outbound_calls oc JOIN public.webhook_destinations d
    ON d.probe_event_id::text = oc.context->>'event_id' WHERE d.id = a AND oc.context->>'webhook_destination_id' = a::text;
  RETURN NEXT ok(probe = ANY(claimed) AND (SELECT lease_expires_at > now() FROM public.outbound_calls WHERE id = probe),
    'scheduler returns a leased probe on its first pass');
  RETURN NEXT ok(NOT EXISTS (SELECT FROM public.claim_pending_jobs(10) WHERE job_id = probe)
    AND public.claim_webhook_destination_probe_v1(a) IS NULL,'the lease prevents duplicate claims');
  RETURN NEXT is((SELECT count(*)::int FROM public.outbound_calls WHERE context->>'webhook_destination_id' = a::text
    AND context->>'event_key' = 'recovery_probe'),1,'only one probe was enqueued');
  UPDATE public.shipments SET status = 'in_transit' WHERE id = shipment;
  RETURN NEXT is((SELECT count(*)::int FROM public.outbound_calls WHERE shipment_id = shipment AND context->>'webhook_destination_id' = a::text),
    3,'no new ordinary sends while half open');
  IF fair THEN
    RETURN NEXT is((SELECT sum(units) FROM public.system_work_charges
      WHERE queue_key = 'messages_and_calls' AND organization_id = org),prior_units+1,'one charge for both claim passes');
    SELECT s.tokens_used,s.virtual_finish INTO STRICT debit FROM public.async_queue_fairness_state s
      JOIN public.outbound_calls oc ON oc.organization_id = s.organization_id AND oc.queue_budget_window_started_at = s.window_started_at
      WHERE s.organization_id = org AND s.queue_name = 'outbound_calls' AND oc.id = probe AND oc.queue_lease_token IS NOT NULL;
    RETURN NEXT ok(debit.tokens_used > 0,'probe holds a paid SQL reservation for its tenant');
  END IF;
  failed_probe := probe;
  spec := pg_temp.deliver(probe,503);
  IF fair THEN
    RETURN NEXT ok((SELECT queue_lease_token IS NULL AND queue_budget_window_started_at IS NULL
      FROM public.outbound_calls WHERE id = probe),'Edge consumes the SQL reservation');
    RETURN NEXT ok((SELECT tokens_used = debit.tokens_used AND virtual_finish = debit.virtual_finish
      FROM public.async_queue_fairness_state WHERE organization_id = org AND queue_name = 'outbound_calls'),
      'Edge transfer spends no second token or scheduling weight');
    RETURN NEXT is((SELECT sum(units) FROM public.system_work_charges
      WHERE queue_key = 'messages_and_calls' AND organization_id = org),prior_units+1,'no second system debit at handoff');
  END IF;
  RETURN NEXT is(spec#>>'{body,event_key}','recovery_probe','the worker receives a probe without shipment data');
  SELECT * INTO dest FROM public.webhook_destinations WHERE id = a;
  RETURN NEXT ok(dest.circuit_state = 'disabled' AND dest.next_probe_at > now(),'failed probe returns to cooldown');
  UPDATE public.webhook_destinations SET next_probe_at = now() WHERE id = a;
  UPDATE public.outbound_calls SET scheduled_at = now() + interval '1 day' WHERE target_id = client AND status = 'pending';
  PERFORM public.run_outbound_worker();
  SELECT oc.id INTO STRICT stale FROM public.outbound_calls oc JOIN public.webhook_destinations d
    ON d.probe_event_id::text = oc.context->>'event_id' WHERE d.id = a;
  RETURN NEXT is((SELECT status FROM public.outbound_calls WHERE id = stale),'pending_edge',
    'worker hands off a probe created in its own claim statement');
  RETURN NEXT is(pg_temp.deliver(late,200),NULL::jsonb,'ordinary queued send blocked during probe');
  SELECT lease_token INTO token FROM public.claim_edge_job_by_id_v1(stale);
  RETURN NEXT ok(public.get_claimed_edge_job_call_spec_v1(stale,token) IS NOT NULL,'next probe receives a lease');
  UPDATE public.webhook_destinations SET probe_in_flight_at = now() - make_interval(secs => recovery_probe_after_seconds + 1) WHERE id = a;
  PERFORM public.queue_due_webhook_probes_v1(1);
  RETURN NEXT is((SELECT circuit_state FROM public.webhook_destinations WHERE id = a),'disabled','abandoned probe times out');
  UPDATE public.webhook_destinations SET next_probe_at = now() WHERE id = a;
  SELECT (public.claim_webhook_destination_probe_v1(a)->>'outbound_call_id')::uuid INTO probe;
  PERFORM public.mark_claimed_edge_job_success_v1(stale,token,200,'{}','{}',1);
  RETURN NEXT is((SELECT circuit_state FROM public.webhook_destinations WHERE id = a),'half_open','late success cannot replace the current probe');
  PERFORM pg_temp.deliver(probe,200);
  SELECT * INTO dest FROM public.webhook_destinations WHERE id = a;
  RETURN NEXT ok(dest.circuit_state = 'closed' AND dest.failure_count = 0 AND dest.recovered_at IS NOT NULL,
    'current successful probe restores delivery');
  UPDATE public.shipments SET status = 'out_for_delivery' WHERE id = shipment;
  RETURN NEXT is((SELECT count(*)::int FROM public.outbound_calls WHERE shipment_id = shipment AND context->>'webhook_destination_id' = a::text),
    4,'normal delivery resumes');
  SELECT id INTO STRICT job FROM public.outbound_calls WHERE shipment_id = shipment
    AND context->>'webhook_destination_id' = a::text AND status = 'pending';
  UPDATE public.webhook_subscriptions SET enabled = false WHERE destination_id = a;
  RETURN NEXT is(pg_temp.deliver(job,200),NULL::jsonb,'subscription removal blocks a queued event');
  RETURN NEXT is((SELECT status FROM public.outbound_calls WHERE id = job),'skipped','inactive job finishes without a send');
  UPDATE public.webhook_destinations SET circuit_state = 'disabled', next_probe_at = now() WHERE id = a;
  RETURN NEXT is(public.claim_webhook_destination_probe_v1(a),NULL::jsonb,'no probes after the last subscription is cancelled');
  SELECT id INTO STRICT queued FROM public.outbound_calls WHERE shipment_id = shipment
    AND context->>'webhook_destination_id' = b::text AND body#>>'{shipment,status}' = 'delivered';
  PERFORM set_config('request.jwt.claim.sub',actor::text,true), set_config('request.jwt.claim.role','authenticated',true),
    set_config('request.jwt.claims',jsonb_build_object('sub',actor,'role','authenticated')::text,true);
  FOREACH replay_path IN ARRAY ARRAY['staff','portal','inspector','system'] LOOP
    CONTINUE WHEN replay_path = 'inspector' AND to_regprocedure('public.client_delivery_replay_enqueue_v1(jsonb)') IS NULL;
    CONTINUE WHEN replay_path = 'system' AND to_regprocedure('public.system_work_apply_source_action_v1(text,uuid,uuid,text,text)') IS NULL;
    RETURN NEXT is(pg_temp.replay(replay_path,failed_probe,org,client),'webhook_probe_not_retryable',
      replay_path || ' cannot manually replay a recovery probe');
    UPDATE public.outbound_calls SET scheduled_at = now() + interval '1 day' WHERE target_id = client AND status = 'pending';
    UPDATE public.shipments SET status = CASE WHEN status = 'in_transit' THEN 'out_for_delivery' ELSE 'in_transit' END
      WHERE id = shipment;
    SELECT id INTO STRICT job FROM public.outbound_calls WHERE shipment_id = shipment AND status = 'pending'
      AND context->>'webhook_destination_id' = b::text AND scheduled_at <= now();
    PERFORM pg_temp.deliver(job,400);
    SELECT * INTO STRICT original FROM public.outbound_calls WHERE id = job;
    UPDATE public.webhook_destinations SET endpoint_url = 'https://hooks.example.test/replaced' WHERE id = b;
    SELECT x INTO STRICT details FROM jsonb_array_elements(public.ui_list_webhook_deliveries_v1('{"direction":"sent"}')->'rows') x
      WHERE x->>'id' = job::text;
    RETURN NEXT ok(details @> '{"can_retry":false,"retry_block_reason":"webhook_delivery_changed"}',
      replay_path || ' shows a changed receiver as ineligible');
    RETURN NEXT is(pg_temp.replay(replay_path,job,org,client),'webhook_delivery_changed',replay_path || ' refuses retargeting');
    UPDATE public.webhook_destinations SET endpoint_url = original.url, auth_config_id = NULL WHERE id = b;
    RETURN NEXT is(pg_temp.replay(replay_path,job,org,client),'webhook_delivery_changed',replay_path || ' refuses a changed auth reference');
    UPDATE public.webhook_destinations SET auth_config_id = credential, enabled = false WHERE id = b;
    RETURN NEXT is(pg_temp.replay(replay_path,job,org,client),'webhook_destination_inactive',replay_path || ' respects disabled destinations');
    UPDATE public.webhook_destinations SET enabled = true WHERE id = b;
    UPDATE public.webhook_subscriptions SET test_only = true WHERE destination_id = b;
    RETURN NEXT is(pg_temp.replay(replay_path,job,org,client),'webhook_delivery_changed',replay_path || ' refuses a test-only v1 binding');
    UPDATE public.webhook_subscriptions SET test_only = false WHERE destination_id = b;
    UPDATE public.provider_auth_configs SET expires_at = now() WHERE id = credential;
    RETURN NEXT is(pg_temp.replay(replay_path,job,org,client),'credential_expired',replay_path || ' refuses expired credentials');
    RETURN NEXT ok((SELECT status = original.status AND context = original.context AND retry_count = original.retry_count
      FROM public.outbound_calls WHERE id = job),replay_path || ' refusals spend no retry');
    RETURN NEXT ok((public.ui_list_webhook_deliveries_v1('{"direction":"sent"}')->'rows') @>
      jsonb_build_array(jsonb_build_object('id',job,'can_retry',false,'retry_block_reason','credential_expired'))
      AND (public.client_updates_deliveries_v1(jsonb_build_object('client_id',client))->'items') @>
      jsonb_build_array(jsonb_build_object('id',job,'can_retry',false,'retry_block_reason','credential_expired')),
      'staff and Portal agree on expiry');
    UPDATE public.provider_auth_configs SET expires_at = NULL WHERE id = credential;
    SELECT x INTO STRICT details FROM jsonb_array_elements(public.client_updates_deliveries_v1(
      jsonb_build_object('client_id',client))->'items') x WHERE x->>'id' = job::text;
    RETURN NEXT ok(details @> '{"can_retry":true,"retry_block_reason":null}',replay_path || ' exposes an eligible retry');
    RETURN NEXT is(pg_temp.replay(replay_path,job,org,client),'requeued',replay_path || ' requeues the original job');
    RETURN NEXT is(pg_temp.replay('staff',job,org,client),'already_waiting',replay_path || ' repeat is idempotent');
    RETURN NEXT ok((SELECT status = 'pending' AND context->>'manual_retry_count' = '1' AND context->'auth' = original.context->'auth'
      AND url = original.url AND headers = original.headers AND body = original.body FROM public.outbound_calls WHERE id = job),
      replay_path || ' keeps the receiver, auth reference, idempotency and payload');
    spec := pg_temp.deliver(job,200);
    RETURN NEXT ok(spec#>>'{headers,x-api-key}' = synthetic AND spec#>>'{headers,idempotency-key}' = original.headers->>'idempotency-key'
      AND (SELECT failure_count = 0 FROM public.webhook_destinations WHERE id = b),replay_path || ' success resets the circuit');
  END LOOP;
  UPDATE public.webhook_destinations SET endpoint_url = 'https://hooks.example.test/changed' WHERE id = b;
  RETURN NEXT is(pg_temp.deliver(queued,200),NULL::jsonb,'endpoint changes invalidate a queued credential-bearing send');
  INSERT INTO public.webhook_event_schema_catalog(event_key,version,title_en,title_ar,schema,sample_payload)
    SELECT event_key,2,title_en,title_ar,schema,sample_payload FROM public.webhook_event_schema_catalog
    WHERE event_key = 'shipment.status_changed' AND version = 1 ON CONFLICT (event_key,version) DO UPDATE SET is_active = true;
  UPDATE public.webhook_subscriptions SET schema_version = 2, test_only = true WHERE destination_id = b;
  IF to_regprocedure('api.send_webhook_test_event_v1(uuid,text,jsonb,text,integer)') IS NOT NULL THEN
    job := (api.send_webhook_test_event_v1(b,'shipment.status_changed','{"test":true}',gen_random_uuid()::text,2)->>'outbound_call_id')::uuid;
    RETURN NEXT is(pg_temp.deliver(job,200)->'body','{"test":true}'::jsonb,'versioned v2 test sends still work');
  END IF;
  UPDATE public.webhook_destinations SET circuit_state = 'disabled', next_probe_at = now() - interval '1 day' WHERE id = b;
  RETURN NEXT is(public.claim_webhook_destination_probe_v1(b),NULL::jsonb,'test-only subscriptions do not trigger probes');
  UPDATE public.webhook_subscriptions SET schema_version = 1, test_only = false WHERE destination_id = b;
  UPDATE public.provider_auth_configs SET credentials_vault_id = NULL, credentials = '{"revoked":true}', expires_at = now()
    WHERE id = credential;
  UPDATE public.webhook_destinations SET circuit_state = 'disabled', next_probe_at = now(), recovery_probe_after_seconds = 86400
    WHERE id = other_dest;
  PERFORM public.queue_due_webhook_probes_v1(1);
  SELECT oc.id INTO STRICT probe FROM public.outbound_calls oc JOIN public.webhook_destinations d
    ON d.probe_event_id::text = oc.context->>'event_id' WHERE d.id = other_dest;
  RETURN NEXT ok((SELECT target_id = other_client FROM public.outbound_calls WHERE id = probe),
    'oldest revoked credential cannot starve another tenant with batch size one');
  PERFORM public.handoff_outbound_call_to_edge_v1(id,method,headers,NULL) FROM public.outbound_calls WHERE id = probe;
  SELECT lease_token INTO token FROM public.claim_edge_job_by_id_v1(probe);
  RETURN NEXT ok(public.get_claimed_edge_job_call_spec_v1(probe,token) IS NOT NULL,'long-window probe starts');
  UPDATE public.outbound_calls SET lease_expires_at = now() - interval '1 minute' WHERE id = probe;
  PERFORM public.requeue_expired_edge_jobs();
  RETURN NEXT ok((SELECT status = 'permanently_failed' AND retry_count = 1 AND edge_lease_token IS NULL
    FROM public.outbound_calls WHERE id = probe) AND (SELECT circuit_state = 'disabled' AND next_probe_at > now()
    FROM public.webhook_destinations WHERE id = other_dest),'lease expiry ends the probe even inside the recovery window');
  UPDATE public.outbound_calls SET scheduled_at = now() WHERE id = probe;
  RETURN NEXT throws_ok(format('SELECT * FROM public.claim_edge_job_by_id_v1(%L)',probe),'P0001',
    format('claim_edge_job_by_id_v1: outbound call %s is not claimable',probe),'expired probe cannot be dispatched twice');
END; $$;
SELECT * FROM pg_temp.delivery_checks();
SELECT * FROM finish();
ROLLBACK;
