-- Status updates to a client: signed requests, a delivery list, a test, a retry, changes made inside MasarX,
-- and the same page for the client administrator. The destination passes the outbound address check here and
-- again in the sender. A client administrator never sees or uses a sign-in that the operator stored.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-------------------------------------------------------------------------------
-- 1) Signing keys. The table holds Vault references; the key itself is shown once, when it is made.
-------------------------------------------------------------------------------
CREATE TABLE public.client_update_signing_keys (
  client_id UUID PRIMARY KEY REFERENCES public.clients(id) ON DELETE CASCADE,
  secret_id UUID NOT NULL,
  previous_secret_id UUID,
  previous_expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((previous_secret_id IS NULL) = (previous_expires_at IS NULL))
);
ALTER TABLE public.client_update_signing_keys ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.client_update_signing_keys FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY client_update_signing_keys_internal ON public.client_update_signing_keys
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE TRIGGER trg_client_update_signing_keys_set_updated_at BEFORE UPDATE ON public.client_update_signing_keys
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'client_update_signing_keys', TRUE, TRUE, FALSE,
  'Vault references of the keys that sign status updates to a client. Reached only through client_updates functions.');

-------------------------------------------------------------------------------
-- 2) Owner-only helpers.
-------------------------------------------------------------------------------

-- The client this caller may work on. A client administrator always gets the own client; operators name one of theirs.
CREATE FUNCTION public.client_updates_client_v1(p_client_id UUID, p_write BOOLEAN)
RETURNS public.clients LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients;
  v_scope TEXT := public.current_user_scope_type();
BEGIN
  IF auth.uid() IS NOT NULL AND v_scope = 'client' AND (p_client_id IS NULL OR p_client_id = public.current_user_client_id())
     AND public.user_has_capability_v1('client_updates.manage', 'client', public.current_user_client_id()) THEN
    SELECT * INTO v_client FROM public.clients WHERE id = public.current_user_client_id();
  ELSIF auth.uid() IS NOT NULL AND (v_scope = 'tenant' OR public.is_platform_user())
     AND public.user_has_capability_v1(CASE WHEN p_write THEN 'clients.write' ELSE 'clients.read' END) THEN
    SELECT * INTO v_client FROM public.clients
     WHERE id = p_client_id AND (public.is_platform_user() OR organization_id = public.current_user_org_id());
  END IF;
  IF v_client.id IS NULL THEN
    RAISE EXCEPTION 'client_updates:not_allowed' USING ERRCODE = '42501';
  END IF;
  RETURN v_client;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_updates_client_v1(UUID, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.client_updates_log_v1(p_client public.clients, p_category TEXT, p_point TEXT, p_outcome TEXT, p_inputs JSONB)
RETURNS VOID LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT public.log_decision(p_organization_id := p_client.organization_id, p_decision_category := p_category,
    p_resource_type := 'client', p_resource_id := p_client.id, p_decision_point := p_point, p_decision_outcome := p_outcome,
    p_performed_by_system := p_point, p_correlation_id := gen_random_uuid(),
    p_decision_inputs := p_inputs || jsonb_build_object('actor_user_id', auth.uid()));
$function$;
REVOKE ALL ON FUNCTION public.client_updates_log_v1(public.clients, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated, service_role;

-- Queue one update with the client's current address and sign-in.
CREATE FUNCTION public.client_updates_enqueue_v1(p_client public.clients, p_policy JSONB, p_body JSONB, p_shipment_id UUID, p_context JSONB)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  IF NOT COALESCE(public.outbound_url_allowed_v1(p_policy->>'url'), FALSE) THEN
    RAISE EXCEPTION 'client_updates:invalid_url' USING ERRCODE = '22023';
  END IF;
  RETURN public.enqueue_detached_outbound_call_v1(jsonb_build_object(
    'call_type', 'client_webhook', 'target_type', 'client', 'target_id', p_client.id,
    'method', upper(COALESCE(NULLIF(p_policy->>'method', ''), 'POST')), 'url', p_policy->>'url',
    'headers', '{"content-type":"application/json"}'::jsonb
      || CASE WHEN jsonb_typeof(p_policy->'headers') = 'object' THEN p_policy->'headers' ELSE '{}'::jsonb END,
    'body', p_body, 'shipment_id', p_shipment_id,
    'context', jsonb_strip_nulls(p_context || jsonb_build_object('organization_id', p_client.organization_id,
      'client_id', p_client.id, 'auth', CASE WHEN jsonb_typeof(p_policy->'auth') = 'object' THEN p_policy->'auth' END))));
END;
$function$;
REVOKE ALL ON FUNCTION public.client_updates_enqueue_v1(public.clients, JSONB, JSONB, UUID, JSONB) FROM PUBLIC, anon, authenticated, service_role;

-- The settings one update of this client uses, looked up from the same sender and source as when it was first sent.
-- A sender or source that no longer exists is left out, so the client's own settings apply.
CREATE FUNCTION public.client_updates_policy_v1(p_client public.clients, p_sender_id UUID DEFAULT NULL, p_source_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT COALESCE((SELECT r.value FROM public.resolve_settings_row_from_context('client_webhook_policy',
    jsonb_strip_nulls(jsonb_build_object('organization_id', p_client.organization_id, 'client_id', p_client.id,
      'sender_id', (SELECT s.id FROM public.senders s WHERE s.id = p_sender_id AND s.client_id = p_client.id),
      'webhook_source_id', (SELECT ws.id FROM public.webhook_sources ws
        WHERE ws.id = p_source_id AND ws.organization_id = p_client.organization_id)))) r LIMIT 1), '{}'::jsonb);
$function$;
REVOKE ALL ON FUNCTION public.client_updates_policy_v1(public.clients, UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.client_updates_on_v1(p_policy JSONB)
RETURNS BOOLEAN LANGUAGE sql IMMUTABLE SET search_path TO public, pg_temp AS $function$
  SELECT p_policy->'enabled' IS NOT DISTINCT FROM 'true'::jsonb AND COALESCE(p_policy#>>'{filter,mode}', '') <> 'none';
$function$;
REVOKE ALL ON FUNCTION public.client_updates_on_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;

-- Recognizes an address without storing it twice. The mark stops matching as soon as anybody else changes the address.
CREATE FUNCTION public.client_updates_address_mark_v1(p_client_id UUID, p_url TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, pg_temp AS $function$
  SELECT encode(sha256(convert_to(p_client_id || ' ' || p_url, 'UTF8')), 'hex');
$function$;
REVOKE ALL ON FUNCTION public.client_updates_address_mark_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;

-- What an update holds when the client turned it on: named fields of the client's own shipment. A partner's raw message
-- can also hold driver details, internal addresses and keys, so only an operator can choose to pass that on.
CREATE FUNCTION public.client_updates_payload_v1(p_client_id UUID, p_shipment_id UUID, p_status TEXT, p_previous TEXT, p_occurred_at TIMESTAMPTZ)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT jsonb_build_object('event', 'shipment.status_changed', 'event_id', gen_random_uuid(), 'occurred_at', COALESCE(p_occurred_at, now()),
    'shipment', jsonb_build_object('id', s.id, 'tracking_number', s.tracking_number,
      'client_reference_number', s.client_reference_number, 'status', p_status, 'previous_status', p_previous))
    FROM public.shipments s WHERE s.id = p_shipment_id AND s.client_id = p_client_id;
$function$;
REVOKE ALL ON FUNCTION public.client_updates_payload_v1(UUID, UUID, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;

-- The keys the sender signs one call with: the current key, and for one day the key it replaced.
CREATE FUNCTION public.client_updates_signing_secrets_v1(p_job_id UUID)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT COALESCE(jsonb_agg(d.decrypted_secret ORDER BY d.id = k.secret_id DESC), '[]'::jsonb)
    FROM public.outbound_calls oc
    JOIN public.client_update_signing_keys k ON k.client_id = oc.target_id
    JOIN vault.decrypted_secrets d ON d.id = k.secret_id OR (d.id = k.previous_secret_id AND k.previous_expires_at > now())
   WHERE oc.id = p_job_id AND oc.call_type = 'client_webhook' AND oc.target_type = 'client';
$function$;
REVOKE ALL ON FUNCTION public.client_updates_signing_secrets_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;

-------------------------------------------------------------------------------
-- 3) Changes made inside MasarX. Opt-in per policy, because partner updates keep the partner's own format.
-------------------------------------------------------------------------------
CREATE FUNCTION public.client_updates_on_status_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients;
  v_policy JSONB;
  v_listed BOOLEAN;
BEGIN
  SELECT * INTO v_client FROM public.clients WHERE id = NEW.client_id;
  v_policy := public.client_updates_policy_v1(v_client, NEW.sender_id);
  IF NOT public.client_updates_on_v1(v_policy) OR v_policy->'internal_changes' IS DISTINCT FROM 'true'::jsonb THEN
    RETURN NULL;
  END IF;
  v_listed := EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(v_policy#>'{filter,statuses}', '[]'::jsonb)) s(v)
    WHERE lower(s.v) = lower(NEW.status));
  IF NOT (CASE COALESCE(NULLIF(v_policy#>>'{filter,mode}', ''), 'all')
    WHEN 'all' THEN TRUE WHEN 'allowlist' THEN v_listed WHEN 'blocklist' THEN NOT v_listed ELSE FALSE END) THEN
    RETURN NULL;
  END IF;
  -- A partner update forwards itself in the same transaction, so this trigger waits for the end and stays silent then.
  IF EXISTS (SELECT 1 FROM public.outbound_calls oc WHERE oc.shipment_id = NEW.id AND oc.call_type = 'client_webhook'
      AND oc.created_at = now() AND COALESCE(oc.context->>'source', '') <> 'client_updates') THEN
    RETURN NULL;
  END IF;
  PERFORM public.client_updates_enqueue_v1(v_client, v_policy,
    public.client_updates_payload_v1(NEW.client_id, NEW.id, NEW.status, OLD.status, NEW.status_updated_at),
    NEW.id, jsonb_build_object('source', 'client_updates', 'canonical_status', NEW.status, 'sender_id', NEW.sender_id));
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- A client address that cannot be used never stops the shipment.
  RAISE WARNING 'client_update_failed: %', SQLSTATE;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_updates_on_status_v1() FROM PUBLIC, anon, authenticated, service_role;
-- Every write trigger is in the executor privilege plan; it cannot be called directly.
GRANT EXECUTE ON FUNCTION public.client_updates_on_status_v1() TO ui_rpc_executor;
CREATE CONSTRAINT TRIGGER trg_shipments_client_update_v1 AFTER UPDATE OF status ON public.shipments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION public.client_updates_on_status_v1();

-------------------------------------------------------------------------------
-- 4) The page: settings, deliveries, test, retry and signing.
-------------------------------------------------------------------------------
CREATE FUNCTION public.client_updates_read_v1(p_args JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients := public.client_updates_client_v1(NULLIF(p_args->>'client_id', '')::uuid, FALSE);
  v_policy JSONB := public.client_updates_policy_v1(v_client);
  v_key public.client_update_signing_keys;
  v_url TEXT := v_policy->>'url';
  -- An address the operator set can carry a key in its path or query. The client sees the server name only.
  v_hidden BOOLEAN := v_url IS NOT NULL AND public.current_user_scope_type() = 'client'
    AND v_policy->'self_service' IS DISTINCT FROM
      jsonb_build_object('by', 'client', 'address', public.client_updates_address_mark_v1(v_client.id, v_url));
BEGIN
  SELECT * INTO v_key FROM public.client_update_signing_keys WHERE client_id = v_client.id;
  RETURN jsonb_build_object(
    'client_id', v_client.id,
    'enabled', public.client_updates_on_v1(v_policy),
    'url', CASE WHEN NOT v_hidden THEN v_url END,
    'url_host', lower(substring(v_url FROM '^[A-Za-z]+://(?:[^/?#@]*@)?([^/?#:@]+)')),
    'url_hidden', v_hidden,
    'status_mode', COALESCE(NULLIF(v_policy#>>'{filter,mode}', ''), 'all'),
    'statuses', COALESCE(v_policy#>'{filter,statuses}', '[]'::jsonb),
    'status_options', (SELECT COALESCE(jsonb_agg(lv.value ORDER BY lv.sort_order, lv.value), '[]'::jsonb)
      FROM public.lookup_values lv JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
     WHERE ld.category = 'shipment_status' AND lv.status = 'active' AND lv.organization_id IS NULL),
    'internal_changes', v_policy->'internal_changes' IS NOT DISTINCT FROM 'true'::jsonb,
    -- Whether the operator added a sign-in, never which one.
    'operator_sign_in', jsonb_typeof(v_policy->'auth') IS NOT DISTINCT FROM 'object',
    'signing', v_key.client_id IS NOT NULL, 'signing_since', v_key.updated_at,
    'previous_key_until', CASE WHEN v_key.previous_expires_at > now() THEN v_key.previous_expires_at END);
END;
$function$;

-- Saved by the client administrator. Operators keep the existing settings form with its own approval rules.
CREATE FUNCTION public.client_updates_save_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients;
  v_policy JSONB;
  v_stored TEXT;
  v_url TEXT := btrim(p_args->>'url');
  v_mark TEXT;
  v_mode TEXT := COALESCE(p_args->>'status_mode', 'all');
  v_statuses JSONB := COALESCE(p_args->'statuses', '[]'::jsonb);
  v_enabled BOOLEAN := COALESCE((p_args->>'enabled')::boolean, FALSE);
BEGIN
  IF public.current_user_scope_type() IS DISTINCT FROM 'client' THEN
    RAISE EXCEPTION 'client_updates:not_allowed' USING ERRCODE = '42501';
  END IF;
  v_client := public.client_updates_client_v1(NULLIF(p_args->>'client_id', '')::uuid, TRUE);
  v_policy := public.client_updates_policy_v1(v_client);
  v_stored := v_policy->>'url';
  -- Without an address in the request the stored one stays, which the page may not have been shown in full.
  v_url := CASE WHEN v_url IS NULL THEN v_stored ELSE NULLIF(v_url, '') END;
  IF (v_enabled AND v_url IS NULL) OR (v_url IS NOT NULL AND (v_enabled OR v_url IS DISTINCT FROM v_stored)
     AND (length(v_url) > 2000 OR v_url !~* '^https://' OR NOT public.outbound_url_allowed_v1(v_url))) THEN
    RAISE EXCEPTION 'client_updates:invalid_url' USING ERRCODE = '22023';
  END IF;
  IF v_mode NOT IN ('all', 'allowlist', 'blocklist') OR jsonb_typeof(v_statuses) <> 'array' OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_statuses) s
     WHERE jsonb_typeof(s) <> 'string' OR NOT public.is_active_lookup_value_v1('shipment_status', s #>> '{}', TRUE))
     OR (v_mode <> 'all' AND jsonb_array_length(v_statuses) = 0) THEN
    RAISE EXCEPTION 'client_updates:invalid_statuses' USING ERRCODE = '22023';
  END IF;

  -- The operator's sign-in and headers were given to one address. A new address starts without them,
  -- so nobody can collect them by changing where updates go.
  v_mark := public.client_updates_address_mark_v1(v_client.id, v_url);
  IF v_url IS DISTINCT FROM v_stored THEN
    v_policy := v_policy - 'auth' - 'self_service' || '{"headers":{"content-type":"application/json"},"payload":{"mode":"shipment_fields"}}'::jsonb
      || CASE WHEN v_url IS NULL THEN '{}'::jsonb
           ELSE jsonb_build_object('self_service', jsonb_build_object('by', 'client', 'address', v_mark)) END;
  ELSIF v_policy#>>'{self_service,address}' IS DISTINCT FROM v_mark THEN
    -- The operator's address. If the operator already sent updates there, they keep the operator's format, also after
    -- a pause. If the client is the one who turns them on, they hold the named shipment fields.
    v_policy := v_policy - 'self_service' || CASE
      WHEN public.client_updates_on_v1(v_policy) THEN jsonb_build_object('self_service', jsonb_build_object('by', 'operator', 'address', v_mark))
      WHEN v_enabled THEN '{"payload":{"mode":"shipment_fields"}}'::jsonb ELSE '{}'::jsonb END;
  ELSIF v_policy#>>'{self_service,by}' = 'client' THEN
    v_policy := v_policy || '{"payload":{"mode":"shipment_fields"}}'::jsonb;
  END IF;
  v_policy := '{"version":1,"method":"POST"}'::jsonb || (v_policy - 'url')
    || jsonb_strip_nulls(jsonb_build_object('url', v_url)) || jsonb_build_object('enabled', v_enabled,
      'internal_changes', COALESCE((p_args->>'internal_changes')::boolean, FALSE),
      'filter', jsonb_build_object('mode', v_mode, 'statuses', CASE WHEN v_mode = 'all' THEN '[]'::jsonb ELSE v_statuses END));
  IF v_policy IS DISTINCT FROM public.client_updates_policy_v1(v_client) THEN
    PERFORM public.upsert_settings_value_v1('client_webhook_policy', 'client', v_client.id, v_policy,
      'user:' || auth.uid()::text, 1, 'Saved by the client administrator in the Portal');
    PERFORM public.client_updates_log_v1(v_client, 'settings', 'client_updates_save_v1', 'saved',
      jsonb_build_object('enabled', v_enabled, 'status_mode', v_mode, 'host', substring(v_url FROM '^https://([^/?#]+)')));
  END IF;
  RETURN public.client_updates_read_v1('{}'::jsonb);
END;
$function$;

CREATE FUNCTION public.client_updates_deliveries_v1(p_args JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients := public.client_updates_client_v1(NULLIF(p_args->>'client_id', '')::uuid, FALSE);
  v_limit INTEGER := LEAST(GREATEST(COALESCE((p_args->>'limit')::int, 50), 1), 200);
  v_offset INTEGER := GREATEST(COALESCE((p_args->>'offset')::int, 0), 0);
  v_state TEXT := NULLIF(p_args->>'state', '');
BEGIN
  RETURN (
    WITH calls AS (
      SELECT oc.*, CASE WHEN oc.status = 'completed' THEN 'delivered' WHEN oc.status = 'permanently_failed' THEN 'failed'
                        WHEN oc.status = 'skipped' THEN 'skipped' WHEN oc.status = 'failed' AND oc.retry_count >= oc.max_retries THEN 'failed'
                        ELSE 'sending' END AS state
        FROM public.outbound_calls oc
       WHERE oc.target_type = 'client' AND oc.target_id = v_client.id AND oc.call_type = 'client_webhook'
    ), found AS (SELECT * FROM calls WHERE v_state IS NULL OR state = v_state),
    page AS (SELECT * FROM found ORDER BY created_at DESC, id LIMIT v_limit OFFSET v_offset)
    SELECT jsonb_build_object('total', (SELECT count(*) FROM found), 'items', COALESCE(jsonb_agg(jsonb_build_object(
        'id', p.id, 'created_at', p.created_at, 'completed_at', p.completed_at, 'state', p.state,
        'response_code', p.response_status_code, 'latency_ms', p.latency_ms, 'attempts', p.retry_count,
        -- A reason the reader can act on. Addresses, headers, bodies and raw errors stay on the server.
        'problem', CASE WHEN p.state <> 'failed' AND p.status <> 'failed' THEN NULL
          WHEN p.response_status_code >= 300 THEN 'refused'
          WHEN p.error_message ~* 'url_invalid|egress policy|private|dns' THEN 'address'
          WHEN p.error_message ~* 'timed? ?out|abort' THEN 'timeout'
          WHEN p.error_message ~* 'credential|spec_resolution' THEN 'sign_in' ELSE 'no_answer' END,
        'kind', CASE WHEN p.context->>'is_test' = 'true' THEN 'test' WHEN p.context->>'source' = 'client_updates' THEN 'internal' ELSE 'partner' END,
        'retry_of', p.context->>'retry_of', 'shipment_status', p.context->>'canonical_status',
        'tracking_number', s.tracking_number) ORDER BY p.created_at DESC, p.id), '[]'::jsonb))
      FROM page p LEFT JOIN public.shipments s ON s.id = p.shipment_id AND s.client_id = v_client.id);
END;
$function$;

CREATE FUNCTION public.client_updates_test_v1(p_args JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients := public.client_updates_client_v1(NULLIF(p_args->>'client_id', '')::uuid, TRUE);
  v_id UUID;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('client_updates_test:' || v_client.id, 0));
  IF (SELECT count(*) FROM public.outbound_calls oc WHERE oc.target_type = 'client' AND oc.target_id = v_client.id
      AND oc.call_type = 'client_webhook' AND oc.context->>'is_test' = 'true' AND oc.created_at > now() - interval '1 hour') >= 10 THEN
    RAISE EXCEPTION 'client_updates:too_many_tests' USING ERRCODE = '54000';
  END IF;
  v_id := public.client_updates_enqueue_v1(v_client, public.client_updates_policy_v1(v_client),
    jsonb_build_object('event', 'test', 'event_id', gen_random_uuid(), 'occurred_at', now()), NULL,
    '{"source":"client_updates","is_test":true}'::jsonb);
  PERFORM public.client_updates_log_v1(v_client, 'webhook_routing', 'client_updates_test_v1', 'enqueued', jsonb_build_object('delivery_id', v_id));
  RETURN jsonb_build_object('ok', TRUE, 'delivery_id', v_id);
END;
$function$;

-- A retry is a new delivery of the same update to the current address, so the failed one stays on record. It goes where
-- updates of the same sender and source go now, and never twice.
CREATE FUNCTION public.client_updates_retry_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients := public.client_updates_client_v1(NULLIF(p_args->>'client_id', '')::uuid, TRUE);
  v_delivery UUID := NULLIF(p_args->>'delivery_id', '')::uuid;
  v_first UUID;
  v_call public.outbound_calls;
  v_policy JSONB;
  v_body JSONB;
  v_id UUID;
BEGIN
  -- The first delivery and its copies share one lock, so two of them cannot be sent again at the same time.
  SELECT COALESCE(NULLIF(oc.context->>'retry_of', '')::uuid, oc.id) INTO v_first FROM public.outbound_calls oc
   WHERE oc.id = v_delivery AND oc.target_type = 'client' AND oc.target_id = v_client.id AND oc.call_type = 'client_webhook';
  PERFORM 1 FROM public.outbound_calls oc WHERE oc.id = v_first AND oc.target_type = 'client' AND oc.target_id = v_client.id FOR UPDATE;
  SELECT * INTO v_call FROM public.outbound_calls oc
   WHERE oc.id = v_delivery AND oc.target_type = 'client' AND oc.target_id = v_client.id AND oc.call_type = 'client_webhook' FOR UPDATE;
  IF v_call.id IS NULL THEN
    RAISE EXCEPTION 'client_updates:delivery_not_found' USING ERRCODE = '42501';
  END IF;
  IF NOT (v_call.status = 'permanently_failed' OR (v_call.status = 'failed' AND v_call.retry_count >= v_call.max_retries)) THEN
    RAISE EXCEPTION 'client_updates:not_failed' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM public.outbound_calls oc
     WHERE oc.target_type = 'client' AND oc.target_id = v_client.id AND oc.id <> v_call.id
       AND (oc.id = v_first OR oc.context->>'retry_of' IN (v_first::text, v_call.id::text))
       AND oc.status NOT IN ('permanently_failed', 'skipped') AND NOT (oc.status = 'failed' AND oc.retry_count >= oc.max_retries)) THEN
    RAISE EXCEPTION 'client_updates:already_sent' USING ERRCODE = '23514';
  END IF;

  v_policy := public.client_updates_policy_v1(v_client,
    COALESCE(NULLIF(v_call.context->>'sender_id', '')::uuid, (SELECT s.sender_id FROM public.shipments s WHERE s.id = v_call.shipment_id)),
    NULLIF(v_call.context->>'webhook_source_id', '')::uuid);
  IF NOT public.client_updates_on_v1(v_policy) THEN
    RAISE EXCEPTION 'client_updates:turned_off' USING ERRCODE = '23514';
  END IF;
  -- A partner message that failed at the operator's address is not passed on to an address the client chose since.
  v_body := v_call.body;
  IF v_policy#>>'{payload,mode}' = 'shipment_fields' AND v_call.context->>'source' IS DISTINCT FROM 'client_updates'
     AND v_call.context->'shipment_fields' IS DISTINCT FROM 'true'::jsonb THEN
    v_body := public.client_updates_payload_v1(v_client.id, v_call.shipment_id, v_call.context->>'canonical_status', NULL, v_call.created_at);
    IF v_body IS NULL THEN
      RAISE EXCEPTION 'client_updates:delivery_not_found' USING ERRCODE = '42501';
    END IF;
  END IF;
  v_id := public.client_updates_enqueue_v1(v_client, v_policy, v_body, v_call.shipment_id,
    jsonb_strip_nulls(jsonb_build_object('retry_of', v_first, 'source', v_call.context->'source', 'is_test', v_call.context->'is_test',
      'canonical_status', v_call.context->'canonical_status', 'sender_id', v_call.context->'sender_id',
      'webhook_source_id', v_call.context->'webhook_source_id',
      'shipment_fields', CASE WHEN v_body IS DISTINCT FROM v_call.body THEN 'true'::jsonb ELSE v_call.context->'shipment_fields' END)));
  PERFORM public.client_updates_log_v1(v_client, 'webhook_routing', 'client_updates_retry_v1', 'enqueued',
    jsonb_build_object('delivery_id', v_id, 'retry_of', v_call.id));
  RETURN jsonb_build_object('ok', TRUE, 'delivery_id', v_id);
END;
$function$;

-- Make or replace the key. The answer is the only time it is shown; the replaced key keeps signing for one day.
CREATE FUNCTION public.client_updates_rotate_key_v1(p_args JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients := public.client_updates_client_v1(NULLIF(p_args->>'client_id', '')::uuid, TRUE);
  v_key public.client_update_signing_keys;
  v_secret TEXT := 'whsec_' || encode(extensions.gen_random_bytes(32), 'hex');
  v_id UUID;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('client_updates_key:' || v_client.id, 0));
  SELECT * INTO v_key FROM public.client_update_signing_keys WHERE client_id = v_client.id FOR UPDATE;
  v_id := vault.create_secret(v_secret, 'client_updates/' || v_client.id || '/' || gen_random_uuid(),
    'Signs status updates to a client', NULL);
  INSERT INTO public.client_update_signing_keys (client_id, secret_id) VALUES (v_client.id, v_id)
  ON CONFLICT (client_id) DO UPDATE SET secret_id = v_id, previous_secret_id = v_key.secret_id,
    previous_expires_at = now() + interval '24 hours';
  DELETE FROM vault.secrets WHERE id = v_key.previous_secret_id;
  PERFORM public.client_updates_log_v1(v_client, 'security', 'client_updates_rotate_key_v1',
    CASE WHEN v_key.client_id IS NULL THEN 'created' ELSE 'rotated' END, '{}'::jsonb);
  RETURN jsonb_build_object('ok', TRUE, 'secret', v_secret);
END;
$function$;

CREATE FUNCTION public.client_updates_remove_key_v1(p_args JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients := public.client_updates_client_v1(NULLIF(p_args->>'client_id', '')::uuid, TRUE);
  v_key public.client_update_signing_keys;
BEGIN
  DELETE FROM public.client_update_signing_keys WHERE client_id = v_client.id RETURNING * INTO v_key;
  IF v_key.client_id IS NOT NULL THEN
    DELETE FROM vault.secrets WHERE id IN (v_key.secret_id, v_key.previous_secret_id);
    PERFORM public.client_updates_log_v1(v_client, 'security', 'client_updates_remove_key_v1', 'removed', '{}'::jsonb);
  END IF;
  RETURN jsonb_build_object('ok', TRUE, 'idempotent_no_op', v_key.client_id IS NULL);
END;
$function$;

-------------------------------------------------------------------------------
-- 5) The sender receives the signing keys with the rest of a claimed call.
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_claimed_edge_job_call_spec_v1(p_job_id uuid, p_lease_token uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_job RECORD;
  v_spec JSONB;
  v_dispatch JSONB;
  v_error TEXT;
  v_credential_expired BOOLEAN;
  v_org_text TEXT;
  v_signing JSONB := '[]'::jsonb;
BEGIN
  SELECT oc.call_type, oc.url, oc.headers, oc.body, oc.renderer_credential_ref,
    COALESCE(oc.context, '{}'::jsonb) AS context
  INTO v_job
  FROM public.outbound_calls oc
  WHERE oc.id = p_job_id
    AND oc.status = 'in_progress_edge'
    AND oc.edge_lease_token = p_lease_token
    AND oc.lease_expires_at > now()
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'get_claimed_edge_job_call_spec_v1: active lease for job % not found', p_job_id;
  END IF;

  BEGIN
    IF public.outbound_placeholder_url_v1(v_job.url) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'outbound_url_invalid';
    END IF;

    IF v_job.renderer_credential_ref IS NOT NULL THEN
      -- Only HTTP workers need to declare their transport version. SQL callers retain their contract.
      IF current_setting('request.method', true) = 'POST'
         AND (NULLIF(current_setting('request.headers', true), '')::jsonb->>'x-masarx-renderer-transport')
               IS DISTINCT FROM '1' THEN
        UPDATE public.outbound_calls
        SET status = 'pending_edge',
            scheduled_at = lease_expires_at,
            lease_expires_at = NULL,
            edge_lease_token = NULL
        WHERE id = p_job_id;
        RETURN NULL;
      END IF;

      v_spec := public.resolve_label_renderer_edge_config_v1(NULLIF(v_job.context->>'organization_id', '')::uuid);
      IF v_spec->>'state' <> 'ready'
         OR v_spec->>'url' IS DISTINCT FROM v_job.url
         OR (v_spec->>'renderer_credential_ref')::uuid IS DISTINCT FROM v_job.renderer_credential_ref THEN
        RAISE EXCEPTION 'label_renderer_configuration_changed';
      END IF;
      RETURN jsonb_build_object(
        'url', v_job.url, 'method', 'POST', 'body', v_job.body, 'headers', '{}'::jsonb,
        'timeout_seconds', v_spec->'timeout_seconds',
        'renderer_credential_ref', v_job.renderer_credential_ref
      );
    END IF;
    -- An older worker would keep a provider answer that repeats a one-time code.
    IF v_job.context->>'source' IN ('fieldops_hub_pickup', 'user_phone_code')
      AND (NULLIF(current_setting('request.headers', true), '')::jsonb->>'x-masarx-hub-pickup-transport') IS DISTINCT FROM '1' THEN
      UPDATE public.outbound_calls SET status = 'pending_edge', scheduled_at = lease_expires_at,
        lease_expires_at = NULL, edge_lease_token = NULL WHERE id = p_job_id;
      RETURN NULL;
    END IF;
    IF v_job.call_type = 'client_webhook' THEN
      v_signing := public.client_updates_signing_secrets_v1(p_job_id);
      -- An older worker cannot sign. Leave the job for one that can instead of sending it unsigned.
      IF v_signing <> '[]'::jsonb
        AND (NULLIF(current_setting('request.headers', true), '')::jsonb->>'x-masarx-client-signing') IS DISTINCT FROM '1' THEN
        UPDATE public.outbound_calls SET status = 'pending_edge', scheduled_at = lease_expires_at,
          lease_expires_at = NULL, edge_lease_token = NULL WHERE id = p_job_id;
        RETURN NULL;
      END IF;
    END IF;
    v_spec := public.get_job_call_spec(p_job_id);
    v_dispatch := COALESCE(v_job.context->'edge_dispatch', '{}'::jsonb);
    -- Keep a credential-enriched spec together, including its vetted destination.
    IF (v_spec->>'url') IS DISTINCT FROM v_job.url
       OR (v_spec->'headers') IS DISTINCT FROM COALESCE(v_job.headers, '{}'::jsonb)
       OR (v_spec->'body') IS DISTINCT FROM COALESCE(v_job.body, '{}'::jsonb) THEN
      v_dispatch := jsonb_build_object('timeout_seconds', v_dispatch->'timeout_seconds');
    END IF;
    v_spec := v_spec || jsonb_build_object(
      'url', COALESCE(v_dispatch->>'url', v_spec->>'url'),
      'headers', public.outbound_dispatch_headers_v1(
        COALESCE(v_dispatch->>'url', v_spec->>'url'),
        COALESCE(v_dispatch->'headers', v_spec->'headers'),
        p_job_id
      )
    );
    IF v_job.context->>'source' = 'fieldops_hub_pickup' THEN
      v_dispatch := jsonb_set(v_dispatch, '{body}', public.fieldops_hub_pickup_dispatch_body_v1(
        p_job_id, COALESCE(v_dispatch->'body', v_spec->'body', '{}'::jsonb)));
      IF v_dispatch IS NULL THEN RAISE EXCEPTION 'hub_pickup_message_unavailable'; END IF;
    ELSIF v_job.context->>'source' = 'user_phone_code' THEN
      v_dispatch := jsonb_set(v_dispatch, '{body}', public.user_phone_code_dispatch_body_v1(
        p_job_id, COALESCE(v_dispatch->'body', v_spec->'body', '{}'::jsonb)));
      IF v_dispatch IS NULL THEN RAISE EXCEPTION 'phone_code_unavailable'; END IF;
    END IF;
  EXCEPTION
    WHEN others THEN
      GET STACKED DIAGNOSTICS v_error = PG_EXCEPTION_DETAIL;
      v_credential_expired := SQLSTATE = 'P0001' AND v_error = 'credential_expired';
      -- Resolver errors can contain request data. Persist only stable category codes.
      v_error := CASE
        WHEN v_credential_expired THEN 'credential_expired'
        WHEN SQLERRM IN (
          'outbound_url_invalid', 'label_renderer_configuration_changed',
          'outbound_provider_outside_organization', 'outbound_credential_not_allowed',
          'outbound_credential_origin_mismatch'
        ) THEN SQLERRM
        ELSE 'outbound_spec_resolution_failed'
      END;
      UPDATE public.outbound_calls oc
      SET
        status = CASE WHEN v_credential_expired THEN 'pending_edge' ELSE 'permanently_failed' END,
        scheduled_at = CASE WHEN v_credential_expired THEN now() + interval '1 minute' ELSE oc.scheduled_at END,
        error_message = v_error,
        completed_at = CASE WHEN NOT v_credential_expired THEN now() END,
        lease_expires_at = NULL,
        edge_lease_token = NULL
      WHERE oc.id = p_job_id
        AND oc.status = 'in_progress_edge'
        AND oc.edge_lease_token = p_lease_token
        AND oc.lease_expires_at > now();

      IF NOT FOUND THEN
        RAISE EXCEPTION 'get_claimed_edge_job_call_spec_v1: lease for job % changed during spec resolution', p_job_id;
      END IF;

      IF v_credential_expired THEN
        RETURN NULL;
      END IF;

      v_org_text := COALESCE(v_job.context->>'organization_id', '');
      IF v_org_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        BEGIN
          PERFORM public.log_decision(
            p_organization_id := v_org_text::UUID,
            p_decision_category := 'outbound_call',
            p_resource_type := 'outbound_call',
            p_resource_id := p_job_id,
            p_decision_point := 'edge_claim_spec',
            p_decision_outcome := 'permanently_failed',
            p_performed_by_system := 'get_claimed_edge_job_call_spec_v1',
            p_correlation_id := NULL,
            p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
              'call_type', v_job.call_type,
              'reason', 'spec_resolution_failed',
              'error', v_error
            )),
            p_decision_reason := 'Claimed Edge job has an invalid call specification.'
          );
        EXCEPTION WHEN OTHERS THEN
          IF v_error <> 'outbound_url_invalid' THEN
            RAISE;
          END IF;
          -- Preserve the terminal URL rejection if its audit insert fails.
          RAISE WARNING 'outbound_edge_claim_spec_audit_failed';
        END;
      END IF;
      RETURN NULL;
  END;

  RETURN jsonb_build_object(
    'url', v_spec->>'url',
    'method', COALESCE(upper(v_dispatch->>'method'), upper(v_spec->>'method'), 'POST'),
    'headers', v_spec->'headers',
    'body', COALESCE(v_dispatch->'body', v_spec->'body', '{}'::jsonb),
    'timeout_seconds', COALESCE(
      NULLIF(v_dispatch->>'timeout_seconds', '')::INT,
      NULLIF(v_spec->>'timeout_seconds', '')::INT,
      30
    )
  ) || CASE WHEN v_spec->>'url' COLLATE "C" ~* '^http://' THEN
    jsonb_build_object('http_allowed_host',
      substring(lower((v_spec->>'url') COLLATE "C") FROM '^http://([a-z0-9.-]+)'))
  ELSE '{}'::jsonb END
  || CASE WHEN v_job.context->>'source' IN ('fieldops_hub_pickup', 'user_phone_code') THEN
    jsonb_build_object('sensitive_recipient_message', true)
  ELSE '{}'::jsonb END
  || CASE WHEN v_signing <> '[]'::jsonb THEN jsonb_build_object('signing_secrets', v_signing)
  ELSE '{}'::jsonb END;
END;
$function$;

REVOKE ALL ON FUNCTION public.get_claimed_edge_job_call_spec_v1(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_claimed_edge_job_call_spec_v1(UUID, UUID) TO service_role, edge_api_caller_role;

-------------------------------------------------------------------------------
-- 6) API wrappers and grants.
-------------------------------------------------------------------------------
CREATE FUNCTION api.client_updates_read_v1(p_args JSONB DEFAULT '{}'::jsonb) RETURNS JSONB LANGUAGE sql STABLE SET search_path TO public, pg_temp
AS $function$ SELECT public.client_updates_read_v1(p_args) $function$;
CREATE FUNCTION api.client_updates_save_v1(p_args JSONB) RETURNS JSONB LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.client_updates_save_v1(p_args) $function$;
CREATE FUNCTION api.client_updates_deliveries_v1(p_args JSONB DEFAULT '{}'::jsonb) RETURNS JSONB LANGUAGE sql STABLE SET search_path TO public, pg_temp
AS $function$ SELECT public.client_updates_deliveries_v1(p_args) $function$;
CREATE FUNCTION api.client_updates_test_v1(p_args JSONB DEFAULT '{}'::jsonb) RETURNS JSONB LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.client_updates_test_v1(p_args) $function$;
CREATE FUNCTION api.client_updates_retry_v1(p_args JSONB) RETURNS JSONB LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.client_updates_retry_v1(p_args) $function$;
CREATE FUNCTION api.client_updates_rotate_key_v1(p_args JSONB DEFAULT '{}'::jsonb) RETURNS JSONB LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.client_updates_rotate_key_v1(p_args) $function$;
CREATE FUNCTION api.client_updates_remove_key_v1(p_args JSONB DEFAULT '{}'::jsonb) RETURNS JSONB LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.client_updates_remove_key_v1(p_args) $function$;
REVOKE ALL ON FUNCTION public.client_updates_read_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_updates_read_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION public.client_updates_save_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_updates_save_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION public.client_updates_deliveries_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_updates_deliveries_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION public.client_updates_test_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_updates_test_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION public.client_updates_retry_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_updates_retry_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION public.client_updates_rotate_key_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_updates_rotate_key_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION public.client_updates_remove_key_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_updates_remove_key_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION api.client_updates_read_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.client_updates_read_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION api.client_updates_save_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.client_updates_save_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION api.client_updates_deliveries_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.client_updates_deliveries_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION api.client_updates_test_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.client_updates_test_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION api.client_updates_retry_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.client_updates_retry_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION api.client_updates_rotate_key_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.client_updates_rotate_key_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION api.client_updates_remove_key_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.client_updates_remove_key_v1(JSONB) TO authenticated;

-- The two new trigger functions run for whoever writes the table, the read executor included. The sealed list of what
-- that role may do names them.
DO $receipt$
DECLARE
  v_seal text := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  v_digest text;
  v_before jsonb;
  v_after jsonb;
  v_added jsonb;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_digest IS NULL OR v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Privilege receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT v_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT v_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT jsonb_agg(jsonb_build_object('object_kind', 'function', 'object_id', signature::regprocedure::oid,
      'privilege', 'EXECUTE', 'column_name', NULL) ORDER BY signature::regprocedure::oid)
    INTO v_added
    FROM unnest(ARRAY['public.user_notice_on_change_v1()', 'public.client_updates_on_status_v1()']) signature;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('client_notices_and_updates_v1', jsonb_build_object('predecessor_seal', v_seal,
    'plan_before', v_before, 'plan_after', v_after, 'added', v_added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');

  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for the notice triggers';
  END IF;

  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

COMMIT;
