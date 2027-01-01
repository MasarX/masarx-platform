BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

SELECT ok(NOT has_function_privilege(role_name, signature, 'EXECUTE'), role_name || ' cannot run ' || signature)
  FROM unnest(ARRAY['authenticated','anon','edge_api_caller_role']) role_name,
    unnest(ARRAY['public.claim_webhook_destination_probe_v1(uuid)',
      'public.record_webhook_delivery_result_v1(uuid,boolean,text,text)',
      'public.queue_due_webhook_probes_v1(integer)',
      'public.enqueue_webhook_delivery_v1(public.webhook_destinations,jsonb,uuid)']) signature;

SELECT ok(NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema = 'api'
  AND table_name = 'webhook_destinations' AND column_name = 'probe_event_id'),
  'the active probe nonce is absent from the API view');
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
DECLARE
  token uuid;
  spec jsonb;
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
END;
$$;

CREATE FUNCTION pg_temp.delivery_checks() RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  org uuid := gen_random_uuid(); other_org uuid := gen_random_uuid();
  client uuid := gen_random_uuid(); peer uuid := gen_random_uuid(); other_client uuid := gen_random_uuid();
  shipment uuid := gen_random_uuid(); sender uuid := gen_random_uuid();
  a uuid := gen_random_uuid(); b uuid := gen_random_uuid();
  job uuid; late uuid; probe uuid; stale uuid; token uuid; spec jsonb; dest public.webhook_destinations;
  provider uuid := gen_random_uuid(); credential uuid := gen_random_uuid();
  synthetic text := encode(gen_random_bytes(20),'hex');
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
    (gen_random_uuid(),other_org,other_client,'other','https://hooks.example.test/other',2,'{}'),
    (gen_random_uuid(),org,client,'filtered','https://hooks.example.test/filtered',2,'{}'),
    (gen_random_uuid(),org,client,'off','https://hooks.example.test/off',2,'{}');
  INSERT INTO public.providers(id,organization_id,name,provider_type,enabled,metadata)
    VALUES (provider,org,'Webhook provider','http',true,'{}');
  INSERT INTO public.provider_auth_configs(id,provider_id,auth_type,credentials)
    VALUES (credential,provider,'api_key',jsonb_build_object('api_key',synthetic));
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
  UPDATE public.webhook_destinations SET next_probe_at = now() WHERE id = a;
  PERFORM public.claim_pending_jobs(10);
  SELECT oc.id INTO STRICT probe FROM public.outbound_calls oc
    JOIN public.webhook_destinations d ON d.probe_event_id::text = oc.context->>'event_id'
    WHERE d.id = a AND oc.context->>'webhook_destination_id' = a::text;
  RETURN NEXT ok(probe IS NOT NULL AND public.claim_webhook_destination_probe_v1(a) IS NULL,'worker claims one due probe');
  RETURN NEXT is(pg_temp.deliver(late,200),NULL::jsonb,'ordinary queued send blocked during probe');
  UPDATE public.shipments SET status = 'in_transit' WHERE id = shipment;
  RETURN NEXT is((SELECT count(*)::int FROM public.outbound_calls WHERE shipment_id = shipment AND context->>'webhook_destination_id' = a::text),
    3,'no new ordinary sends while half open');
  spec := pg_temp.deliver(probe,503);
  RETURN NEXT is(spec#>>'{body,event_key}','recovery_probe','the worker receives a probe without shipment data');
  SELECT * INTO dest FROM public.webhook_destinations WHERE id = a;
  RETURN NEXT ok(dest.circuit_state = 'disabled' AND dest.next_probe_at > now(),'failed probe returns to cooldown');
  UPDATE public.webhook_destinations SET next_probe_at = now() WHERE id = a;
  SELECT (public.claim_webhook_destination_probe_v1(a)->>'outbound_call_id')::uuid INTO stale;
  PERFORM public.handoff_outbound_call_to_edge_v1(id,method,headers,NULL) FROM public.outbound_calls WHERE id = stale;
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
  SELECT id INTO STRICT job FROM public.outbound_calls WHERE shipment_id = shipment
    AND context->>'webhook_destination_id' = b::text AND body#>>'{shipment,status}' = 'delivered';
  UPDATE public.webhook_destinations SET endpoint_url = 'https://hooks.example.test/changed' WHERE id = b;
  RETURN NEXT is(pg_temp.deliver(job,200),NULL::jsonb,'endpoint changes invalidate a queued credential-bearing send');
END;
$$;
SELECT * FROM pg_temp.delivery_checks();
SELECT * FROM finish();
ROLLBACK;
