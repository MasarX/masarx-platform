-- One canonical status change can yield several independent, leased HTTP jobs.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- The event nonce is generated here, independent of queue retention. It is not
-- a reference to a job row and is cleared before a destination is routable again.
ALTER TABLE public.webhook_destinations ADD COLUMN probe_event_id UUID;
CREATE INDEX webhook_destination_probe_timeout_idx ON public.webhook_destinations (probe_in_flight_at)
  WHERE circuit_state = 'half_open';
CREATE UNIQUE INDEX outbound_webhook_event_destination_idx ON public.outbound_calls
  ((context->>'webhook_destination_id'), (context->>'event_id'))
  WHERE call_type = 'client_webhook' AND context->>'source' = 'webhook_catalog';

-- The worker can run with no user, or inside a shipment writer's transaction. Share
-- the selector with the read RPC, keeping the RPC's caller checks at its boundary.
CREATE FUNCTION public.webhook_routes_v1(p_org uuid, p_client uuid, p_event text)
RETURNS SETOF public.webhook_destinations LANGUAGE sql STABLE
SET search_path TO pg_catalog, pg_temp AS $$
  SELECT d.* FROM public.webhook_destinations d
  JOIN public.clients c ON (c.id,c.organization_id) = (d.client_id,d.organization_id)
  WHERE d.organization_id = p_org AND d.client_id = p_client AND d.enabled AND d.circuit_state = 'closed'
    AND EXISTS (
      SELECT FROM public.webhook_subscriptions s
      WHERE (s.destination_id,s.organization_id,s.client_id) = (d.id,d.organization_id,d.client_id)
        AND s.enabled AND NOT s.test_only AND public.webhook_live_schema_supported_v1(s.event_key,s.schema_version)
        AND (p_event IS NULL OR s.event_key = p_event))
  ORDER BY d.created_at,d.id;
$$;
REVOKE ALL ON FUNCTION public.webhook_routes_v1(uuid,uuid,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.resolve_webhook_destinations_v1(p_organization_id UUID, p_client_id UUID, p_event_key TEXT DEFAULT NULL)
RETURNS SETOF public.webhook_destinations
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$
BEGIN
  IF public.request_role_is_service_v1() IS NOT TRUE THEN PERFORM public.assert_capability_v1('webhooks.read'); END IF;
  IF public.webhook_destination_scope_allowed_v1(p_organization_id,p_client_id) IS TRUE THEN
    RETURN QUERY SELECT * FROM public.webhook_routes_v1(p_organization_id,p_client_id,lower(NULLIF(btrim(p_event_key),'')));
  END IF;
END;
$$;

-- A subscription owns its URL even while paused, filtered or disabled. A different
-- legacy URL retains the existing payload, policy, filters and workflow linkage.
-- Compare the effective HTTP target. Host case, default port and fragments
-- cannot distinguish receivers, while the path and query are case sensitive.
CREATE FUNCTION public.webhook_http_target_v1(p_url text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path TO pg_catalog, pg_temp AS $$
  SELECT public.outbound_url_origin_v1(p_url) ||
    CASE WHEN left(suffix,1) = '/' THEN suffix ELSE '/' || suffix END
  FROM (SELECT regexp_replace(split_part(p_url,'#',1),'^[^:]+://[^/?]+','') AS suffix) t;
$$;
REVOKE ALL ON FUNCTION public.webhook_http_target_v1(text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.webhook_owns_status_url_v1(p_org uuid, p_client uuid, p_url text)
RETURNS boolean LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT FROM public.webhook_destinations d JOIN public.webhook_subscriptions s
    ON (s.destination_id,s.organization_id,s.client_id) = (d.id,d.organization_id,d.client_id)
    WHERE d.organization_id = p_org AND d.client_id = p_client
      AND s.event_key = 'shipment.status_changed' AND NOT s.test_only
      AND public.webhook_live_schema_supported_v1(s.event_key,s.schema_version)
      AND (d.endpoint_url = p_url
        OR public.webhook_http_target_v1(d.endpoint_url) = public.webhook_http_target_v1(p_url)));
$$;
REVOKE ALL ON FUNCTION public.webhook_owns_status_url_v1(uuid,uuid,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.webhook_status_matches_v1(p_filter jsonb, p_status text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT CASE
    WHEN p_filter = '{}'::jsonb THEN true
    WHEN p_filter - 'mode' - 'statuses' <> '{}'::jsonb THEN false
    WHEN p_filter = '{"mode":"all"}'::jsonb THEN true
    WHEN jsonb_typeof(p_filter->'statuses') IS DISTINCT FROM 'array' THEN false
    WHEN EXISTS (SELECT FROM jsonb_array_elements(p_filter->'statuses') e WHERE jsonb_typeof(e) <> 'string') THEN false
    WHEN p_filter->>'mode' = 'all' THEN true
    WHEN p_filter->>'mode' IN ('allowlist','blocklist') THEN (p_filter->>'mode' = 'allowlist') = EXISTS (
        SELECT FROM jsonb_array_elements_text(p_filter->'statuses') s(status) WHERE lower(s.status) = lower(p_status))
    ELSE false END;
$$;
REVOKE ALL ON FUNCTION public.webhook_status_matches_v1(jsonb,text) FROM PUBLIC, anon, authenticated, service_role;

-- Only metadata travels through the queue. The leased Edge resolver checks
-- ownership again and retrieves the actual credentials from Vault.
CREATE FUNCTION public.webhook_auth_reference_v1(p_dest public.webhook_destinations)
RETURNS jsonb LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object('auth_config_id',a.id,'auth_type',lower(a.auth_type)) ||
    CASE lower(a.auth_type)
      WHEN 'api_key' THEN '{"mode":"api_key_header","header":"x-api-key","credential_key":"api_key"}'::jsonb
      WHEN 'basic_auth' THEN '{"mode":"basic_auth_header","header":"authorization","scheme":"Basic","username_key":"username","password_key":"password"}'::jsonb
      WHEN 'bearer_token' THEN '{"mode":"bearer_token_header","header":"authorization","scheme":"Bearer","credential_key":"token"}'::jsonb
      WHEN 'oauth2' THEN '{"mode":"bearer_token_header","header":"authorization","scheme":"Bearer","credential_key":"access_token"}'::jsonb
    END
  FROM public.provider_auth_configs a JOIN public.providers p ON p.id = a.provider_id
  WHERE a.id = p_dest.auth_config_id AND a.credentials_vault_id IS NOT NULL
    AND lower(COALESCE(a.credentials->>'revoked','false')) IN ('false','f','no','n','0','off')
    AND COALESCE(a.owner_organization_id,p.organization_id) = p_dest.organization_id;
$$;
REVOKE ALL ON FUNCTION public.webhook_auth_reference_v1(public.webhook_destinations) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.webhook_delivery_headers_v1(p_headers jsonb, p_key text)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT '{"content-type":"application/json"}'::jsonb || COALESCE(jsonb_object_agg(lower(h.key),h.value),'{}'::jsonb)
    || jsonb_build_object('idempotency-key',p_key)
    FROM jsonb_each(public.webhook_destination_safe_headers_v1(p_headers)) h
   WHERE lower(h.key) NOT IN ('idempotency-key','x-idempotency-key');
$$;
REVOKE ALL ON FUNCTION public.webhook_delivery_headers_v1(jsonb,text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.enqueue_webhook_delivery_v1(d public.webhook_destinations, payload jsonb, shipment uuid)
RETURNS uuid LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  v_auth jsonb := public.webhook_auth_reference_v1(d);
  v_key text := d.id::text || ':' || (payload->>'event_id');
  v_id uuid;
BEGIN
  IF d.auth_config_id IS NOT NULL AND v_auth IS NULL THEN
    RAISE EXCEPTION 'webhook_destination_auth_scope_invalid' USING ERRCODE = '42501';
  END IF;
  v_id := public.enqueue_detached_outbound_call_v1(jsonb_build_object(
    'call_type','client_webhook','target_type','client','target_id',d.client_id,
    'url',d.endpoint_url,'method',d.method,'shipment_id',shipment,
    'headers',public.webhook_delivery_headers_v1(d.headers,v_key),
    'body',payload,'context',jsonb_strip_nulls(jsonb_build_object(
      'source','webhook_catalog','organization_id',d.organization_id,'client_id',d.client_id,
      'webhook_destination_id',d.id,'event_key',payload->>'event_key','event_id',payload->>'event_id',
      'recovered_at',d.recovered_at,'schema_version',1,'canonical_status',payload#>>'{shipment,status}','idempotency_key',v_key,'auth',v_auth))));
  -- A probe has one attempt. Its next opportunity is the destination's cooldown.
  IF shipment IS NULL THEN UPDATE public.outbound_calls SET max_retries = 1 WHERE id = v_id; END IF;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.enqueue_webhook_delivery_v1(public.webhook_destinations,jsonb,uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.webhook_status_changed_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  d public.webhook_destinations;
  v_event constant text := 'shipment.status_changed';
  v_payload jsonb;
BEGIN
  IF NOT EXISTS (SELECT FROM public.webhook_subscriptions s WHERE s.organization_id = NEW.organization_id
      AND s.client_id = NEW.client_id AND s.event_key = v_event AND s.enabled AND NOT s.test_only) THEN RETURN NULL; END IF;
  v_payload := jsonb_build_object('event_id',gen_random_uuid(),'event_key',v_event,
    'occurred_at',COALESCE(NEW.status_updated_at,now()),'shipment',jsonb_build_object('id',NEW.id,'status',NEW.status));
  FOR d IN
    SELECT r.* FROM public.webhook_routes_v1(NEW.organization_id,NEW.client_id,v_event) r
    JOIN public.webhook_subscriptions s ON s.destination_id = r.id AND s.event_key = v_event
    WHERE public.webhook_status_matches_v1(s.filter,NEW.status)
  LOOP
    BEGIN
      PERFORM public.enqueue_webhook_delivery_v1(d,v_payload,NEW.id);
    EXCEPTION WHEN OTHERS THEN
      -- A broken destination must not abort the shipment or another subscription.
      RAISE WARNING 'webhook_enqueue_failed destination=% code=%', d.id, SQLSTATE;
    END;
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.webhook_status_changed_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_webhook_status_changed_v1 AFTER UPDATE OF status ON public.shipments
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION public.webhook_status_changed_v1();

-- Only the job owner may feed the circuit. The Edge role already has fenced
-- success/failure RPCs. A caller with webhooks.write cannot manufacture results.
CREATE OR REPLACE FUNCTION public.record_webhook_delivery_result_v1(
  p_destination_id uuid, p_succeeded boolean, p_reason text, p_idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  d public.webhook_destinations;
  v_state text;
  v_count integer;
  v_success boolean;
BEGIN
  SELECT * INTO STRICT d FROM public.webhook_destinations WHERE id = p_destination_id FOR UPDATE;
  IF EXISTS (SELECT FROM public.webhook_destination_state_transitions
      WHERE destination_id = d.id AND idempotency_key = p_idempotency_key) THEN
    RETURN jsonb_build_object('state',d.circuit_state,'deduplicated',true);
  END IF;
  IF d.circuit_state = 'disabled' OR (d.circuit_state = 'half_open'
      AND p_idempotency_key IS DISTINCT FROM 'probe_result:' || COALESCE(d.probe_event_id::text,'legacy')) THEN
    RETURN jsonb_build_object('state',d.circuit_state,'ignored',true);
  END IF;
  v_success := p_succeeded IS TRUE AND (d.circuit_state = 'closed'
    OR COALESCE(d.probe_in_flight_at >= now() - make_interval(secs => d.recovery_probe_after_seconds),false));
  v_count := CASE WHEN v_success THEN 0 WHEN p_succeeded THEN d.failure_count ELSE d.failure_count + 1 END;
  v_state := CASE WHEN v_success THEN 'closed'
    WHEN d.circuit_state = 'half_open' OR v_count >= d.failure_threshold THEN 'disabled' ELSE 'closed' END;
  UPDATE public.webhook_destinations SET circuit_state = v_state, failure_count = v_count,
    last_failure_at = CASE WHEN NOT v_success THEN now() ELSE last_failure_at END,
    disabled_at = CASE WHEN v_state = 'disabled' THEN now() ELSE disabled_at END,
    circuit_opened_at = CASE WHEN v_state = 'disabled' THEN now() ELSE circuit_opened_at END,
    next_probe_at = CASE WHEN v_state = 'disabled' THEN now() + make_interval(secs => recovery_probe_after_seconds) END,
    probe_event_id = NULL, probe_in_flight_at = NULL,
    recovered_at = CASE WHEN d.circuit_state = 'half_open' AND v_success THEN now() ELSE recovered_at END
  WHERE id = d.id;
  INSERT INTO public.webhook_destination_state_transitions
    (organization_id,client_id,destination_id,from_state,to_state,failure_count,reason,idempotency_key)
  VALUES (d.organization_id,d.client_id,d.id,d.circuit_state,v_state,v_count,
    CASE WHEN p_succeeded AND NOT v_success THEN 'probe_expired' ELSE p_reason END,p_idempotency_key);
  RETURN jsonb_build_object('state',v_state,'failure_count',v_count,'deduplicated',false);
END;
$$;
REVOKE ALL ON FUNCTION public.record_webhook_delivery_result_v1(uuid,boolean,text,text)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;

-- A cancelled subscription must also stop automated probe traffic.
CREATE FUNCTION public.webhook_probe_subscribed_v1(d public.webhook_destinations)
RETURNS boolean LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT FROM public.webhook_subscriptions s
    WHERE (s.destination_id,s.organization_id,s.client_id) = (d.id,d.organization_id,d.client_id)
      AND s.enabled AND NOT s.test_only AND public.webhook_live_schema_supported_v1(s.event_key,s.schema_version));
$$;
REVOKE ALL ON FUNCTION public.webhook_probe_subscribed_v1(public.webhook_destinations)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.claim_webhook_destination_probe_v1(p_destination_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  d public.webhook_destinations;
  v_event uuid := gen_random_uuid();
  v_call uuid;
BEGIN
  SELECT * INTO d FROM public.webhook_destinations WHERE id = p_destination_id AND enabled
    AND circuit_state = 'disabled' AND next_probe_at <= now() FOR UPDATE;
  IF NOT FOUND OR public.organization_access_open_v1(d.organization_id) IS NOT TRUE
      OR NOT public.webhook_probe_subscribed_v1(d) THEN RETURN NULL; END IF;
  v_call := public.enqueue_webhook_delivery_v1(d,jsonb_build_object(
    'event_key','recovery_probe','event_id',v_event,'occurred_at',now()),NULL);
  UPDATE public.webhook_destinations SET circuit_state = 'half_open', probe_in_flight_at = now(),
    probe_event_id = v_event, next_probe_at = NULL WHERE id = d.id;
  INSERT INTO public.webhook_destination_state_transitions
    (organization_id,client_id,destination_id,from_state,to_state,failure_count,reason,idempotency_key)
  VALUES (d.organization_id,d.client_id,d.id,'disabled','half_open',d.failure_count,'recovery_probe','probe:' || v_event);
  RETURN jsonb_build_object('destination_id',d.id,'event','recovery_probe','outbound_call_id',v_call,
    'endpoint_url',d.endpoint_url,'method',d.method,'headers',public.webhook_destination_safe_headers_v1(d.headers));
END;
$$;
REVOKE ALL ON FUNCTION public.claim_webhook_destination_probe_v1(uuid) FROM PUBLIC, anon, authenticated, ui_rpc_executor;

CREATE FUNCTION public.queue_due_webhook_probes_v1(p_limit integer)
RETURNS void LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  d public.webhook_destinations;
BEGIN
  FOR d IN SELECT * FROM public.webhook_destinations candidate
    WHERE enabled AND ((circuit_state = 'disabled' AND next_probe_at <= now() AND public.webhook_probe_subscribed_v1(candidate))
      OR (circuit_state = 'half_open' AND (probe_event_id IS NULL OR probe_in_flight_at IS NULL
         OR probe_in_flight_at < now() - make_interval(secs => recovery_probe_after_seconds))))
      AND public.organization_access_open_v1(organization_id)
      -- Revocation can invalidate even a cooldown UPDATE. Exclude before taking a slot.
      AND (auth_config_id IS NULL OR public.webhook_auth_reference_v1(candidate) IS NOT NULL)
    ORDER BY COALESCE(next_probe_at,probe_in_flight_at),id LIMIT p_limit FOR UPDATE SKIP LOCKED
  LOOP
    BEGIN
      IF d.circuit_state = 'half_open' THEN
        PERFORM public.record_webhook_delivery_result_v1(d.id,false,'probe_expired','probe_result:' || COALESCE(d.probe_event_id::text,'legacy'));
      ELSE
        PERFORM public.claim_webhook_destination_probe_v1(d.id);
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'webhook_probe_failed destination=% code=%',d.id,SQLSTATE;
    END;
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION public.queue_due_webhook_probes_v1(integer) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.webhook_delivery_finished_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  d public.webhook_destinations;
  v_probe boolean := NEW.context->>'event_key' = 'recovery_probe';
  v_success boolean := NEW.status = 'completed' AND COALESCE(NEW.response_status_code BETWEEN 200 AND 299,false);
BEGIN
  SELECT * INTO d FROM public.webhook_destinations
   WHERE id = public.mapping_studio_try_uuid_v1(NEW.context->>'webhook_destination_id') AND client_id = NEW.target_id
     AND organization_id::text = NEW.context->>'organization_id' AND endpoint_url = NEW.url AND method = NEW.method
     AND auth_config_id::text IS NOT DISTINCT FROM NEW.context#>>'{auth,auth_config_id}' FOR UPDATE;
  IF NOT FOUND OR NOT d.enabled OR (d.auth_config_id IS NOT NULL
      AND public.webhook_auth_reference_v1(d) IS DISTINCT FROM NEW.context->'auth') OR (v_probe AND (d.circuit_state <> 'half_open'
      OR d.probe_event_id::text IS DISTINCT FROM NEW.context->>'event_id')) OR
      (NOT v_probe AND (NEW.context->>'recovered_at')::timestamptz IS DISTINCT FROM d.recovered_at) THEN
    RETURN NULL;
  END IF;
  PERFORM public.record_webhook_delivery_result_v1(d.id,v_success,
    CASE WHEN v_success THEN 'delivery_succeeded' ELSE 'delivery_failed' END,
    CASE WHEN v_probe THEN 'probe_result:' || d.probe_event_id ELSE 'delivery:' || NEW.id
      || COALESCE(':retry:' || (NEW.context->>'manual_retry_count'),'') END);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.webhook_delivery_finished_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_webhook_delivery_finished_v1 AFTER UPDATE OF status ON public.outbound_calls
  FOR EACH ROW WHEN (NEW.call_type = 'client_webhook' AND NEW.target_type = 'client'
    AND NEW.context->>'source' = 'webhook_catalog' AND NEW.status IS DISTINCT FROM OLD.status
    AND NEW.status IN ('completed','permanently_failed'))
  EXECUTE FUNCTION public.webhook_delivery_finished_v1();

-- Recheck subscription, endpoint, Vault reference and breaker under the lease,
-- before constructing any credential-bearing request. Never redirect a queued
-- event to a changed destination. A stale probe cannot take the next probe's place.
CREATE FUNCTION public.webhook_delivery_current_v1(j public.outbound_calls)
RETURNS boolean LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.webhook_destinations d
    JOIN public.clients c ON (c.id,c.organization_id) = (d.client_id,d.organization_id)
    WHERE d.id = (j.context->>'webhook_destination_id')::uuid AND d.enabled
      AND d.organization_id::text = j.context->>'organization_id' AND d.client_id = j.target_id
      AND d.client_id::text = j.context->>'client_id' AND public.organization_access_open_v1(d.organization_id)
      AND j.target_type = 'client' AND d.endpoint_url = j.url AND d.method = j.method
      AND d.auth_config_id::text IS NOT DISTINCT FROM j.context#>>'{auth,auth_config_id}'
      AND public.webhook_auth_reference_v1(d) IS NOT DISTINCT FROM j.context->'auth'
      AND CASE WHEN j.context->>'test_event' = 'true' THEN
        d.circuit_state = 'closed' AND EXISTS (SELECT FROM public.webhook_test_events t
          JOIN public.webhook_subscriptions s ON s.destination_id = t.destination_id AND s.event_key = t.event_key
          WHERE (t.organization_id,t.client_id,t.destination_id,t.outbound_call_id) = (d.organization_id,d.client_id,d.id,j.id)
            AND s.enabled AND (s.organization_id,s.client_id,s.schema_version) = (d.organization_id,d.client_id,t.schema_version))
      WHEN j.context->>'source' IS DISTINCT FROM 'webhook_catalog'
        OR j.context->>'event_id' IS NULL OR j.body->>'event_id' IS DISTINCT FROM j.context->>'event_id'
        OR j.body->>'event_key' IS DISTINCT FROM j.context->>'event_key'
        OR j.headers IS DISTINCT FROM public.webhook_delivery_headers_v1(d.headers,d.id::text || ':' || (j.context->>'event_id'))
        THEN false
      WHEN j.context->>'event_key' = 'recovery_probe' THEN
        d.circuit_state = 'half_open' AND d.probe_event_id::text = j.context->>'event_id' AND j.shipment_id IS NULL
          AND public.webhook_probe_subscribed_v1(d)
          AND d.probe_in_flight_at >= now() - make_interval(secs => d.recovery_probe_after_seconds)
      ELSE d.circuit_state = 'closed' AND d.recovered_at IS NOT DISTINCT FROM (j.context->>'recovered_at')::timestamptz
        AND j.body#>>'{shipment,id}' = j.shipment_id::text AND j.body#>>'{shipment,status}' = j.context->>'canonical_status'
        AND EXISTS (SELECT FROM public.webhook_subscriptions s
          WHERE (s.destination_id,s.organization_id,s.client_id) = (d.id,d.organization_id,d.client_id)
            AND s.enabled AND NOT s.test_only AND s.event_key = j.context->>'event_key'
            AND public.webhook_live_schema_supported_v1(s.event_key,s.schema_version)
            AND s.schema_version::text = j.context->>'schema_version'
            AND public.webhook_status_matches_v1(s.filter,j.context->>'canonical_status'))
        AND EXISTS (SELECT FROM public.shipments sh WHERE (sh.id,sh.organization_id,sh.client_id) =
          (j.shipment_id,d.organization_id,d.client_id)) END);
$$;
REVOKE ALL ON FUNCTION public.webhook_delivery_current_v1(public.outbound_calls) FROM PUBLIC, anon, authenticated, service_role;

-- Both the inspector and system-work replay the original job through the staff
-- RPC. Never rebuild a catalog delivery from a possibly unrelated legacy URL.
CREATE FUNCTION public.webhook_retry_block_v1(p_id uuid)
RETURNS text LANGUAGE plpgsql STABLE SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  j public.outbound_calls;
BEGIN
  SELECT * INTO STRICT j FROM public.outbound_calls WHERE id = p_id;
  IF NOT (COALESCE(j.context,'{}') ? 'webhook_destination_id')
      AND j.context->>'source' IS DISTINCT FROM 'webhook_catalog' THEN RETURN NULL; END IF;
  IF public.user_has_capability_v1('webhooks.write') IS NOT TRUE THEN RETURN 'webhook_write_required'; END IF;
  IF COALESCE((j.context->>'manual_retry_count')::integer,0) >= 3 THEN RETURN 'retry_limit_reached'; END IF;
  IF j.context->>'test_event' = 'true' THEN RETURN 'webhook_test_not_retryable'; END IF;
  IF j.context->>'event_key' = 'recovery_probe' THEN RETURN 'webhook_probe_not_retryable'; END IF;
  IF j.context->>'event_key' IS DISTINCT FROM 'shipment.status_changed'
      OR j.execution_url_vault_id IS NOT NULL OR j.context ? 'operation_template_id'
      OR j.context->>'idempotency_key' IS DISTINCT FROM j.headers->>'idempotency-key'
      OR j.body IS DISTINCT FROM jsonb_build_object('event_id',j.context->>'event_id',
        'event_key',j.context->>'event_key','occurred_at',j.body->>'occurred_at',
        'shipment',jsonb_build_object('id',j.shipment_id,'status',j.context->>'canonical_status'))
      OR j.body->>'occurred_at' IS NULL THEN RETURN 'delivery_details_erased'; END IF;
  IF NOT EXISTS (SELECT FROM public.webhook_destinations d WHERE d.id = public.mapping_studio_try_uuid_v1(
        j.context->>'webhook_destination_id') AND d.client_id = j.target_id
        AND d.organization_id::text = j.context->>'organization_id' AND d.enabled AND d.circuit_state = 'closed') THEN
    RETURN 'webhook_destination_inactive';
  END IF;
  IF NOT public.webhook_delivery_current_v1(j) THEN RETURN 'webhook_delivery_changed'; END IF;
  -- Automatic dispatch waits for refresh. A manual retry must not spend a try on an expired key.
  IF EXISTS (SELECT FROM public.provider_auth_configs WHERE id = (j.context#>>'{auth,auth_config_id}')::uuid
      AND expires_at <= now()) THEN RETURN 'credential_expired'; END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.webhook_retry_block_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Keep the landed handlers and their privilege/lease checks intact. Assert each
-- insertion point exactly once rather than copying thousands of unrelated lines.
DO $patch$
DECLARE
  r record;
  v_def text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('workflow_handlers.execute_shipment_status_update_v1(public.workflow_run_steps,public.workflow_runs,jsonb)',
      'IF v_forward_allowed AND v_url IS NULL THEN',
      $add$IF v_forward_allowed AND public.webhook_owns_status_url_v1(v_org_id,v_client_id,v_url) THEN
        v_forward_allowed := false;
        v_forward_reason := 'catalog_subscription';
      END IF;
      $add$),
    ('workflow_handlers.process_api_gateway_outbound_response_v1_base_202608161860(public.outbound_calls,jsonb)',
      'IF v_forward_allowed AND v_url IS NULL THEN',
      $add$IF v_forward_allowed AND public.webhook_owns_status_url_v1(v_org,v_client,v_url) THEN
        v_forward_allowed := false;
        v_forward_reason := 'catalog_subscription';
      END IF;
      $add$),
    ('public.client_updates_on_status_v1()', 'IF NOT public.client_updates_on_v1(v_policy)',
      $add$IF public.webhook_owns_status_url_v1(NEW.organization_id,NEW.client_id,v_policy->>'url') THEN
        RETURN NULL;
      END IF;
      $add$),
    ('public.send_webhook_test_event_v1(uuid,text,jsonb,text)', 'IF NOT v_dest.enabled OR v_dest.circuit_state',
      $add$IF v_dest.circuit_state = 'half_open' THEN
        RAISE EXCEPTION 'webhook_destination_circuit_open' USING ERRCODE = '55000';
      END IF;
      $add$),
    -- Enqueue only. The installed SQL claimant still owns admission, accounting
    -- and lease creation. Edge transfers its reservation without a second sweep.
    ('public.claim_pending_jobs(integer)',
      CASE WHEN to_regprocedure('public.claim_fair_tenant_queue_v1(text,integer,text)') IS NULL
        THEN 'PERFORM public.resolve_edge_dispatch_enabled_v1();'
        ELSE 'FOR v_row IN SELECT * FROM public.claim_fair_tenant_queue_v1(' END,
      $add$IF p_batch_size > 0 AND (current_setting('role',true) IN ('postgres','service_role')
          OR (current_setting('role',true) = 'none' AND session_user = current_user AND auth.uid() IS NULL)) THEN
        PERFORM public.queue_due_webhook_probes_v1(LEAST(p_batch_size,c.batch_size))
          FROM public.cron_config c WHERE c.worker_name = 'outbound_worker' AND c.enabled AND c.batch_size > 0;
      END IF;
      $add$),
    -- The general reaper grants a second attempt even with max_retries=1.
    ('public.requeue_expired_edge_jobs(integer)', 'v_creates OR v_attempts >= GREATEST(v_record.max_retries, 2)',
      $add$COALESCE(v_record.call_type = 'client_webhook' AND v_record.context @>
        '{"source":"webhook_catalog","event_key":"recovery_probe"}'::jsonb,false) OR $add$),
    -- The outer SELECT snapshot predates a probe inserted by the claimant.
    -- Keep the lease and read the auto-attached step in a fresh statement.
    ('public.run_outbound_worker()', 'JOIN public.outbound_calls oc ON oc.id = cpj.job_id', 'LEFT '),
    ('public.run_outbound_worker()', 'IF v_job.workflow_run_step_id IS NOT NULL THEN',
      $add$IF v_job.workflow_run_step_id IS NULL THEN
        SELECT oc.workflow_run_step_id INTO STRICT v_job.workflow_run_step_id
          FROM public.outbound_calls oc WHERE oc.id = v_job.job_id;
      END IF;
      $add$),
    ('public.get_claimed_edge_job_call_spec_v1(uuid,uuid)', 'v_signing := public.client_updates_signing_secrets_v1(p_job_id);',
      $add$IF EXISTS (
          SELECT FROM public.outbound_calls candidate WHERE candidate.id = p_job_id AND
            CASE WHEN v_job.context ? 'webhook_destination_id' OR v_job.context->>'source' = 'webhook_catalog'
              THEN NOT public.webhook_delivery_current_v1(candidate)
              -- Include legacy jobs queued before a subscription took ownership.
              WHEN candidate.target_type = 'client' AND candidate.shipment_id IS NOT NULL
                AND v_job.context ? 'canonical_status'
                AND NOT (v_job.context ? 'operation_template_id') THEN
                public.webhook_owns_status_url_v1((SELECT c.organization_id FROM public.clients c WHERE c.id = candidate.target_id),
                  candidate.target_id,candidate.url)
              ELSE false END) THEN
        UPDATE public.outbound_calls SET status = 'skipped', completed_at = now(), lease_expires_at = NULL,
          edge_lease_token = NULL, error_message = 'webhook_destination_inactive' WHERE id = p_job_id;
        PERFORM public.finalize_outbound_workflow_step_v1(p_job_id,'api_caller_edge');
        RETURN NULL;
      END IF;
      $add$),
    ('public.client_updates_retry_v1(jsonb)', 'IF v_call.id IS NULL THEN',
      $add$IF v_call.context ? 'webhook_destination_id' OR v_call.context->>'source' = 'webhook_catalog' THEN
        IF public.user_has_capability_v1('webhooks.write') IS NOT TRUE THEN
          RAISE EXCEPTION 'client_updates:webhook_write_required' USING ERRCODE = '42501';
        END IF;
        DECLARE v_result jsonb := public.ui_retry_webhook_delivery_v1(jsonb_build_object('delivery_id',v_call.id));
        BEGIN
          IF v_result->>'ok' IS DISTINCT FROM 'true' THEN
            RAISE EXCEPTION 'client_updates:%',v_result#>>'{error,code}' USING ERRCODE = '23514';
          END IF;
          RETURN v_result;
        END;
      END IF;
      $add$),
    ('public.ui_retry_webhook_delivery_v1(jsonb)', 'IF v_is_update THEN',
      $add$IF v_call.context ? 'webhook_destination_id' OR v_call.context->>'source' = 'webhook_catalog' THEN
        DECLARE v_block text := public.webhook_retry_block_v1(v_id);
        BEGIN
          IF v_block IS NOT NULL THEN RETURN jsonb_build_object('ok',false,'error',jsonb_build_object('code',v_block)); END IF;
          v_is_update := false;
        END;
      END IF;
      $add$),
    ('public.ui_list_webhook_deliveries_v1(jsonb)', $anchor$'can_retry', state = 'failed'$anchor$,
      $add$'retry_block_reason', CASE WHEN state = 'failed' THEN public.webhook_retry_block_v1(id) END,
      $add$),
    ('public.ui_list_webhook_deliveries_v1(jsonb)', 'AND manual_retries < 3',
      'AND public.webhook_retry_block_v1(id) IS NULL '),
    ('public.client_updates_deliveries_v1(jsonb)', $anchor$'retry_of', p.context->>'retry_of'$anchor$,
      $add$'can_retry', p.state = 'failed' AND public.webhook_retry_block_v1(p.id) IS NULL
          AND NOT public.outbound_call_delivered_elsewhere_v1(p.id)
          AND (p.execution_url_vault_id IS NOT NULL OR p.url !~* 'redacted'),
        'retry_block_reason', CASE WHEN p.state = 'failed' THEN public.webhook_retry_block_v1(p.id) END,
        $add$)
  ) AS changes(signature,anchor,addition)
  LOOP
    v_def := pg_get_functiondef(r.signature::regprocedure);
    IF cardinality(string_to_array(v_def,r.anchor)) <> 2 THEN
      RAISE EXCEPTION 'webhook integration anchor mismatch for %',r.signature;
    END IF;
    EXECUTE replace(v_def,r.anchor,r.addition || r.anchor);
  END LOOP;
  v_def := pg_get_functiondef('public.client_updates_on_status_v1()'::regprocedure);
  IF cardinality(string_to_array(v_def,$a$COALESCE(oc.context->>'source', '') <> 'client_updates'$a$)) <> 2 THEN
    RAISE EXCEPTION 'client update deduplication anchor mismatch';
  END IF;
  EXECUTE replace(v_def,$a$COALESCE(oc.context->>'source', '') <> 'client_updates'$a$,
    $b$COALESCE(oc.context->>'source', '') NOT IN ('client_updates','webhook_catalog')$b$);
END;
$patch$;

-- The executor plan follows mutation triggers. Extend the current receipt by
-- only the trigger EXECUTEs reachable in this installation, keeping its original
-- before/after delta and the earlier webhook inbox epoch intact.
DO $receipt$
DECLARE
  v_live jsonb;
  v_added jsonb;
  v_digest text;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid = 'public.marketplace_review_readback_state_v1'::regclass)
      IS DISTINCT FROM current_user::regrole::oid THEN RAISE EXCEPTION 'Executor receipt owner mismatch'; END IF;
  SELECT encode(sha256(convert_to(jsonb_object_agg(key,value ORDER BY key)::text,'UTF8')),'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_digest IS NULL OR obj_description('public.marketplace_review_readback_state_v1'::regclass,'pg_class')
      IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Executor receipt integrity mismatch';
  END IF;
  SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind,object_id,privilege,column_name),
    COALESCE(jsonb_agg(to_jsonb(p)) FILTER (WHERE object_kind = 'function' AND privilege = 'EXECUTE'
      AND object_id IN ('public.webhook_status_changed_v1()'::regprocedure::oid,
                        'public.webhook_delivery_finished_v1()'::regprocedure::oid)), '[]'::jsonb)
    INTO v_live,v_added FROM public.ui_rpc_executor_privilege_plan_v1() p;
  IF v_added @> jsonb_build_array(jsonb_build_object('object_id','public.webhook_status_changed_v1()'::regprocedure::oid)) THEN
    GRANT EXECUTE ON FUNCTION public.webhook_status_changed_v1() TO ui_rpc_executor;
  END IF;
  IF v_added @> jsonb_build_array(jsonb_build_object('object_id','public.webhook_delivery_finished_v1()'::regprocedure::oid)) THEN
    GRANT EXECUTE ON FUNCTION public.webhook_delivery_finished_v1() TO ui_rpc_executor;
  END IF;
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(e ORDER BY e->>'object_kind',(e->>'object_id')::oid,e->>'privilege',e->>'column_name')
    FROM jsonb_array_elements(value || v_added) e
  ) WHERE key IN ('plan_before','plan_after');
  IF (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') IS DISTINCT FROM v_live THEN
    RAISE EXCEPTION 'Unexpected executor privilege delta for webhook delivery';
  END IF;
  SELECT encode(sha256(convert_to(jsonb_object_agg(key,value ORDER BY key)::text,'UTF8')),'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;
COMMIT;
