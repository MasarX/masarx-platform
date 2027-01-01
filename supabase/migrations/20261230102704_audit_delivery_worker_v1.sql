BEGIN;
SET LOCAL lock_timeout = '10s';

-- A lease alone is reclaimable for free. Once confirmed, its send may have
-- reached the receiver even if the worker never commits a receipt.
ALTER TABLE public.audit_delivery_outbox ADD COLUMN dispatch_token uuid;

CREATE INDEX audit_delivery_sign_idx ON public.audit_delivery_outbox (next_attempt_at, created_at)
  WHERE status = 'awaiting_signature';

-- Include audit-only work in the existing minute wake. Preserve its reservation, kill
-- switch and ordinary outbound predicate, including the role-specific grants.
CREATE OR REPLACE FUNCTION api.try_start_outbound_wake_v1()
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  UPDATE public.cron_config c SET last_run_at = clock_timestamp()
  WHERE c.worker_name = (
    SELECT gate.worker_name FROM public.cron_config gate
    WHERE gate.worker_name = 'outbound_wake_relay' AND gate.enabled
      AND (gate.last_run_at IS NULL
        OR gate.last_run_at <= clock_timestamp() - make_interval(secs => gate.interval_seconds))
    FOR UPDATE SKIP LOCKED
  );
  IF NOT FOUND OR public.resolve_edge_dispatch_enabled_v1() IS NOT TRUE THEN RETURN FALSE; END IF;
  RETURN EXISTS (
    SELECT FROM public.outbound_calls oc
    WHERE oc.status IN ('pending_edge', 'failed') AND oc.scheduled_at <= now()
      AND (oc.lease_expires_at IS NULL OR oc.lease_expires_at < now())
      AND (oc.status <> 'failed' OR oc.retry_count < oc.max_retries)
  ) OR EXISTS (
    SELECT FROM public.audit_delivery_outbox o
    WHERE ((o.status IN ('awaiting_signature', 'pending') AND o.next_attempt_at <= statement_timestamp())
       OR (o.status = 'in_flight' AND o.leased_until <= statement_timestamp()))
      AND o.payload IS NOT NULL AND o.payload_retention_until > statement_timestamp()
  );
END;
$function$;

-- Only the definer may call this helper. An opaque reference from another
-- integration, organization or endpoint can never select a Vault key.
CREATE FUNCTION public.audit_delivery_mac_v1(o public.audit_delivery_outbox, d public.audit_delivery_destinations)
RETURNS text LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_ref text := 'audit-delivery:' || d.organization_id || ':' ||
    encode(sha256(convert_to(d.endpoint_url, 'UTF8')), 'hex');
  v_body bytea := convert_to(o.payload::text, 'UTF8');
  v_key text;
BEGIN
  IF (d.enabled AND d.id = o.destination_id AND d.organization_id = o.organization_id
      AND d.signing_secret_ref = v_ref AND public.organization_access_open_v1(o.organization_id)
      AND EXISTS (SELECT FROM public.organizations tenant WHERE tenant.id = o.organization_id)
      AND o.payload_redacted_at IS NULL AND o.payload_retention_until > clock_timestamp()
      AND o.attempt_count < d.max_attempts AND o.payload_sha256 = encode(sha256(v_body), 'hex')
      AND o.payload->>'organization_id' = o.organization_id::text
      AND o.payload->>'id' = o.audit_event_id::text
      AND o.idempotency_key = o.audit_event_id::text || ':' || d.id::text) IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  SELECT s.decrypted_secret INTO v_key FROM vault.decrypted_secrets s WHERE s.name = v_ref;
  IF v_key IS NULL OR octet_length(btrim(v_key)) NOT BETWEEN 32 AND 512 THEN RETURN NULL; END IF;
  RETURN 'sha256=' || encode(extensions.hmac(v_body, convert_to(v_key, 'UTF8'), 'sha256'), 'hex');
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_delivery_mac_v1(public.audit_delivery_outbox, public.audit_delivery_destinations)
  FROM PUBLIC, anon, authenticated, service_role, edge_api_caller_role, ui_rpc_executor;

-- Sign in a separate transaction: the upstream claim compares next_attempt_at
-- with statement_timestamp(), which precedes the signer's clock_timestamp().
CREATE FUNCTION api.prepare_audit_deliveries_v1(p_limit integer)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_row record;
  v_mac text;
  v_blocked integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10 THEN
    RAISE EXCEPTION 'invalid_audit_batch' USING ERRCODE = '22023';
  END IF;
  IF public.resolve_edge_dispatch_enabled_v1() IS NOT TRUE THEN RETURN 0; END IF;
  FOR v_row IN
    SELECT o AS job, d AS destination FROM public.audit_delivery_outbox o
    JOIN public.audit_delivery_destinations d ON d.id = o.destination_id
    WHERE o.status = 'awaiting_signature' AND o.next_attempt_at <= statement_timestamp()
      AND o.payload IS NOT NULL AND o.payload_retention_until > statement_timestamp()
    ORDER BY o.next_attempt_at, o.created_at LIMIT p_limit FOR UPDATE OF o SKIP LOCKED
  LOOP
    v_mac := public.audit_delivery_mac_v1(v_row.job, v_row.destination);
    IF v_mac IS NULL THEN
      -- No network attempt occurred. Keep the unsigned state recoverable until retention.
      UPDATE public.audit_delivery_outbox SET last_error = 'audit_signing_unavailable',
        next_attempt_at = clock_timestamp() + make_interval(secs => (v_row.destination).retry_base_seconds)
      WHERE id = (v_row.job).id;
      v_blocked := v_blocked + 1;
    ELSE
      PERFORM public.sign_audit_delivery_v1((v_row.job).id, v_mac);
    END IF;
  END LOOP;
  RETURN v_blocked;
END;
$function$;

-- Reconstruct the authorized request from live state, both on claim and after DNS.
-- Include the policy version in the fence even if its normalized values are identical.
CREATE FUNCTION public.audit_delivery_spec_v1(p_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  o public.audit_delivery_outbox;
  d public.audit_delivery_destinations;
  v_settings record;
BEGIN
  SELECT * INTO o FROM public.audit_delivery_outbox
    WHERE id = p_id AND lease_token = p_token AND status = 'in_flight' FOR UPDATE;
  IF NOT FOUND OR public.resolve_edge_dispatch_enabled_v1() IS NOT TRUE THEN RETURN NULL; END IF;
  SELECT * INTO d FROM public.audit_delivery_destinations WHERE id = o.destination_id FOR SHARE;
  IF o.signature IS NULL OR o.signature IS DISTINCT FROM public.audit_delivery_mac_v1(o, d) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_settings FROM public.resolve_settings_row_from_context('outbound_egress_policy',
    jsonb_build_object('organization_id', o.organization_id, 'call_type', 'audit_delivery')) LIMIT 1;
  -- Require exact membership after whole-list validation. Edge also checks the
  -- canonical HTTPS URL and raw exact host before performing any DNS lookup.
  IF NOT FOUND OR (public.outbound_domain_allowlist_v1(
       v_settings.value#>'{policy,domain_allowlist}', NULL) ? split_part(d.endpoint_url, '/', 3)) IS NOT TRUE
     OR o.leased_until IS NULL OR least(o.leased_until, o.payload_retention_until)
        <= clock_timestamp() + d.timeout_ms * interval '1 millisecond' THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('url', d.endpoint_url, 'body', o.payload::text, 'signature', o.signature,
    'idempotency_key', o.idempotency_key, 'timeout_ms', d.timeout_ms,
    'policy', v_settings.value->'policy', 'version_id', v_settings.settings_version_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_delivery_spec_v1(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role, edge_api_caller_role, ui_rpc_executor;

CREATE FUNCTION api.claim_signed_audit_delivery_v1()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE v_claim record; v_spec jsonb;
BEGIN
  IF public.resolve_edge_dispatch_enabled_v1() IS NOT TRUE THEN RETURN NULL; END IF;
  FOR i IN 1..10 LOOP
    SELECT * INTO v_claim FROM public.claim_audit_delivery_v1(1, 90);
    IF NOT FOUND THEN RETURN NULL; END IF;
    -- Claim rotated the expired lease under lock. Charge a lost receipt through
    -- the same recorder as a network failure before allowing any further send.
    UPDATE public.audit_delivery_outbox SET dispatch_token = NULL
      WHERE id = v_claim.id AND lease_token = v_claim.lease_token AND dispatch_token IS NOT NULL;
    IF FOUND THEN
      PERFORM public.record_audit_delivery_attempt_v1(v_claim.id, v_claim.lease_token,
        'retryable', NULL, 'audit_receipt_missing', NULL);
      CONTINUE;
    END IF;
    v_spec := public.audit_delivery_spec_v1(v_claim.id, v_claim.lease_token);
    RETURN jsonb_build_object('id', v_claim.id, 'lease_token', v_claim.lease_token, 'spec', v_spec,
      'fence', encode(sha256(convert_to(v_spec::text, 'UTF8')), 'hex'));
  END LOOP;
  RETURN NULL;
END;
$function$;

CREATE FUNCTION api.confirm_audit_delivery_v1(p_id uuid, p_token uuid, p_fence text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE v_spec jsonb;
BEGIN
  v_spec := public.audit_delivery_spec_v1(p_id, p_token);
  IF v_spec IS NULL OR encode(sha256(convert_to(v_spec::text, 'UTF8')), 'hex') IS DISTINCT FROM p_fence
    THEN RETURN false; END IF;
  UPDATE public.audit_delivery_outbox SET dispatch_token = p_token
    WHERE id = p_id AND lease_token = p_token AND dispatch_token IS NULL;
  RETURN FOUND;
END;
$function$;

-- Never persist a provider response, URL, raw exception or caller-defined error.
CREATE FUNCTION api.finish_audit_delivery_v1(p_id uuid, p_token uuid, p_code integer, p_failure text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE v_status text; v_until timestamptz; v_dispatch uuid;
BEGIN
  SELECT leased_until, dispatch_token INTO v_until, v_dispatch FROM public.audit_delivery_outbox
    WHERE id = p_id AND lease_token = p_token AND status = 'in_flight' FOR UPDATE;
  IF v_until IS NULL OR v_until <= clock_timestamp() THEN
    RAISE EXCEPTION 'stale_audit_lease' USING ERRCODE = '42501';
  END IF;
  IF p_failure IS NULL AND p_code BETWEEN 100 AND 599 AND v_dispatch = p_token THEN
    v_status := CASE WHEN p_code BETWEEN 200 AND 299 THEN 'succeeded'
      WHEN p_code IN (408, 425, 429) OR p_code >= 500 THEN 'retryable' ELSE 'dead' END;
    IF v_status <> 'succeeded' THEN p_failure := 'audit_http_error'; END IF;
  ELSIF p_code IS NULL AND p_failure IN ('audit_transport_failed', 'audit_dispatch_blocked') THEN
    v_status := CASE WHEN p_failure = 'audit_transport_failed' THEN 'retryable' ELSE 'dead' END;
  ELSE
    RAISE EXCEPTION 'invalid_audit_result' USING ERRCODE = '22023';
  END IF;
  UPDATE public.audit_delivery_outbox SET dispatch_token = NULL WHERE id = p_id AND dispatch_token = p_token;
  RETURN public.record_audit_delivery_attempt_v1(p_id, p_token, v_status, p_code, p_failure, NULL);
END;
$function$;

REVOKE ALL ON FUNCTION api.prepare_audit_deliveries_v1(integer), api.claim_signed_audit_delivery_v1(),
  api.confirm_audit_delivery_v1(uuid, uuid, text), api.finish_audit_delivery_v1(uuid, uuid, integer, text)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION api.prepare_audit_deliveries_v1(integer), api.claim_signed_audit_delivery_v1(),
  api.confirm_audit_delivery_v1(uuid, uuid, text), api.finish_audit_delivery_v1(uuid, uuid, integer, text)
  TO edge_api_caller_role;
COMMIT;
