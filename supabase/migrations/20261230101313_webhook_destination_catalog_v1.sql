-- Track 3 PR 3F: tenant/client webhook destinations, event catalog and circuit state.
-- Append-only. Secrets stay in provider_auth_configs -> Supabase Vault.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE TABLE IF NOT EXISTS public.webhook_event_schema_catalog (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  title_en TEXT NOT NULL,
  title_ar TEXT NOT NULL,
  description_en TEXT NOT NULL DEFAULT '',
  description_ar TEXT NOT NULL DEFAULT '',
  schema JSONB NOT NULL CHECK (jsonb_typeof(schema) = 'object'),
  sample_payload JSONB NOT NULL CHECK (jsonb_typeof(sample_payload) = 'object'),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (event_key, version)
);
CREATE INDEX IF NOT EXISTS webhook_event_schema_catalog_search_idx
  ON public.webhook_event_schema_catalog
  USING GIN (to_tsvector('simple', COALESCE(event_key, '') || ' ' || COALESCE(title_en, '') || ' ' || COALESCE(title_ar, '') || ' ' || COALESCE(description_en, '') || ' ' || COALESCE(description_ar, '')));
CREATE INDEX IF NOT EXISTS webhook_event_schema_catalog_active_idx
  ON public.webhook_event_schema_catalog (event_key, version DESC) WHERE is_active;

CREATE TABLE IF NOT EXISTS public.webhook_destinations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id),
  client_id UUID NOT NULL REFERENCES public.clients(id),
  name TEXT NOT NULL CHECK (btrim(name) <> ''),
  endpoint_url TEXT NOT NULL CHECK (btrim(endpoint_url) <> ''),
  method TEXT NOT NULL DEFAULT 'POST' CHECK (method IN ('POST', 'PUT', 'PATCH')),
  headers JSONB NOT NULL DEFAULT '{"content-type":"application/json"}'::jsonb,
  auth_config_id UUID REFERENCES public.provider_auth_configs(id),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  failure_threshold INTEGER NOT NULL DEFAULT 5 CHECK (failure_threshold BETWEEN 1 AND 100),
  recovery_probe_after_seconds INTEGER NOT NULL DEFAULT 300 CHECK (recovery_probe_after_seconds BETWEEN 30 AND 86400),
  circuit_state TEXT NOT NULL DEFAULT 'closed' CHECK (circuit_state IN ('closed', 'disabled', 'half_open')),
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  last_failure_at TIMESTAMPTZ,
  circuit_opened_at TIMESTAMPTZ,
  next_probe_at TIMESTAMPTZ,
  probe_in_flight_at TIMESTAMPTZ,
  disabled_at TIMESTAMPTZ,
  recovered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, client_id, name)
);
CREATE INDEX IF NOT EXISTS webhook_destinations_org_client_idx
  ON public.webhook_destinations (organization_id, client_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS webhook_destinations_probe_idx
  ON public.webhook_destinations (next_probe_at) WHERE circuit_state = 'disabled';

CREATE TABLE IF NOT EXISTS public.webhook_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id),
  client_id UUID NOT NULL REFERENCES public.clients(id),
  destination_id UUID NOT NULL REFERENCES public.webhook_destinations(id) ON DELETE CASCADE,
  event_key TEXT NOT NULL,
  schema_version INTEGER NOT NULL CHECK (schema_version > 0),
  filter JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(filter) = 'object'),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (destination_id, event_key)
);
CREATE INDEX IF NOT EXISTS webhook_subscriptions_event_idx
  ON public.webhook_subscriptions (organization_id, client_id, event_key) WHERE enabled;

CREATE TABLE IF NOT EXISTS public.webhook_destination_state_transitions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id),
  client_id UUID NOT NULL REFERENCES public.clients(id),
  destination_id UUID NOT NULL REFERENCES public.webhook_destinations(id),
  from_state TEXT NOT NULL CHECK (from_state IN ('closed', 'disabled', 'half_open')),
  to_state TEXT NOT NULL CHECK (to_state IN ('closed', 'disabled', 'half_open')),
  failure_count INTEGER NOT NULL CHECK (failure_count >= 0),
  reason TEXT NOT NULL,
  idempotency_key TEXT NOT NULL CHECK (btrim(idempotency_key) <> ''),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (destination_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS webhook_destination_state_transitions_read_idx
  ON public.webhook_destination_state_transitions (organization_id, destination_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS public.webhook_test_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id),
  client_id UUID NOT NULL REFERENCES public.clients(id),
  destination_id UUID NOT NULL REFERENCES public.webhook_destinations(id),
  event_key TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  outbound_call_id UUID REFERENCES public.outbound_calls(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (destination_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS webhook_test_events_destination_idx
  ON public.webhook_test_events (destination_id, created_at DESC);

COMMENT ON TABLE public.webhook_destinations IS 'Tenant/client-scoped outbound webhook endpoints. Authentication remains Vault-backed through provider_auth_configs.';
COMMENT ON TABLE public.webhook_event_schema_catalog IS 'Versioned, searchable webhook event contracts with safe sample payloads in English and Arabic.';
COMMENT ON TABLE public.webhook_destination_state_transitions IS 'Append-only circuit-breaker audit and idempotency ledger.';

-- This Track 3 extension keeps the append-only ingress registry closed while
-- registering the new durable destination URL/header projections in this
-- migration. Endpoint URLs and headers are validated before persistence and
-- dispatchers must resolve any protected values through their existing Vault seam.
CREATE OR REPLACE FUNCTION public.webhook_destination_ingress_surface_registry_v1()
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $registry_extension$
SELECT $registry_json$[
  {"surface_id":"webhook.destination_endpoint_url","schema":"public","table":"webhook_destinations","column":"endpoint_url","nested_path":[],"representation":"text_url","classification":"both","sanitizer":"redact_sensitive_url","policy_source":"protocol.query-sensitive.v1","writer":"upsert_webhook_destination_v1+validate_trigger","backfill":"none_new_table","malformed_semantics":"REJECT","null_semantics":"reject_not_null","mode":"text","version":2},
  {"surface_id":"webhook.destination_headers","schema":"public","table":"webhook_destinations","column":"headers","nested_path":[],"representation":"jsonb_object","classification":"header","sanitizer":"rebuild_ingress_headers_v1","policy_source":"protocol.header-policy.v1","writer":"upsert_webhook_destination_v1+validate_trigger","backfill":"none_new_table","malformed_semantics":"REJECT","null_semantics":"preserve_json_null","mode":"headers","version":2}
]
$registry_json$::jsonb;
$registry_extension$;

DO $registry_extension_install$
DECLARE
  v_registry JSONB := public.webhook_destination_ingress_surface_registry_v1();
BEGIN
  IF jsonb_typeof(v_registry) <> 'array' OR jsonb_array_length(v_registry) <> 2 THEN
    RAISE EXCEPTION 'webhook destination ingress registry cardinality is invalid';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM jsonb_array_elements(v_registry) AS entry
     WHERE entry->>'table' <> 'webhook_destinations'
        OR entry->>'schema' <> 'public'
        OR entry->>'version' <> '2'
        OR entry->>'column' NOT IN ('endpoint_url', 'headers')
  ) THEN
    RAISE EXCEPTION 'webhook destination ingress registry entry is invalid';
  END IF;
END;
$registry_extension_install$;

-- Do not install a persistence redaction trigger here. Destination URLs and
-- operator headers are validated as submitted so safe query parameters remain
-- byte-for-byte intact, while credential-bearing values fail closed below.
DROP TRIGGER IF EXISTS a00_webhook_destinations_ingress_redaction ON public.webhook_destinations;

-- Destination headers are operator metadata only. Authentication is resolved from
-- the Vault-backed provider_auth_configs reference at dispatch time.
CREATE OR REPLACE FUNCTION public.webhook_destination_safe_headers_v1(p_headers JSONB)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT COALESCE(jsonb_object_agg(header.name, header.value), '{}'::jsonb)
    FROM jsonb_each(CASE WHEN jsonb_typeof(p_headers) = 'object' THEN p_headers ELSE '{}'::jsonb END)
      AS header(name, value)
   WHERE lower(header.name COLLATE "C") = ANY (ARRAY[
     'accept', 'accept-language', 'content-type', 'idempotency-key',
     'user-agent', 'x-correlation-id', 'x-idempotency-key', 'x-request-id',
     'company-id', 'traceparent', 'tracestate', 'x-client-id'
   ])
     AND jsonb_typeof(header.value) = 'string'
     AND (header.value #>> '{}') !~ '[[:cntrl:]]';
$function$;
REVOKE ALL ON FUNCTION public.webhook_destination_safe_headers_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;

-- Seed one generic contract. Additional contracts are rows, so tenants can add versions without code changes.
INSERT INTO public.webhook_event_schema_catalog (
  event_key, version, title_en, title_ar, description_en, description_ar, schema, sample_payload
) VALUES (
  'shipment.status_changed', 1,
  'Shipment status changed', 'تغيّرت حالة الشحنة',
  'Emitted when the canonical shipment status changes.', 'يُرسل عند تغيّر الحالة الأساسية للشحنة.',
  '{"type":"object","required":["event_id","event_key","occurred_at","shipment"],"properties":{"event_id":{"type":"string"},"event_key":{"const":"shipment.status_changed"},"occurred_at":{"type":"string","format":"date-time"},"shipment":{"type":"object","required":["id","status"],"properties":{"id":{"type":"string"},"status":{"type":"string"}}}}}'::jsonb,
  '{"event_id":"evt_sample","event_key":"shipment.status_changed","occurred_at":"2026-01-01T00:00:00Z","shipment":{"id":"shp_sample","status":"out_for_delivery"}}'::jsonb
) ON CONFLICT (event_key, version) DO NOTHING;

CREATE OR REPLACE FUNCTION public.webhook_destination_scope_allowed_v1(p_org UUID, p_client UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, pg_temp AS $function$
  SELECT public.request_role_is_service_v1()
      OR public.is_platform_user()
      OR (public.current_user_scope_type() = 'tenant' AND p_org = public.current_user_org_id())
      OR (public.current_user_scope_type() = 'client'
          AND p_org = public.current_user_org_id()
          AND p_client = public.current_user_client_id());
$function$;

CREATE OR REPLACE FUNCTION public.validate_webhook_destination_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_client_org UUID; v_auth_type TEXT; v_auth_vault_id UUID; v_auth_owner_org UUID; v_provider_org UUID;
BEGIN
  SELECT organization_id INTO v_client_org FROM public.clients WHERE id = NEW.client_id;
  IF v_client_org IS NULL OR v_client_org IS DISTINCT FROM NEW.organization_id THEN
    RAISE EXCEPTION 'webhook_destination_scope_invalid' USING ERRCODE = '23514';
  END IF;
  IF NEW.auth_config_id IS NOT NULL THEN
    SELECT pac.auth_type, pac.credentials_vault_id, pac.owner_organization_id, p.organization_id
      INTO v_auth_type, v_auth_vault_id, v_auth_owner_org, v_provider_org
      FROM public.provider_auth_configs pac
      JOIN public.providers p ON p.id = pac.provider_id
     WHERE pac.id = NEW.auth_config_id;
    IF v_auth_type IS NULL
       OR COALESCE(v_auth_owner_org, v_provider_org) IS DISTINCT FROM NEW.organization_id
       OR v_auth_vault_id IS NULL
       OR lower(v_auth_type) NOT IN ('api_key', 'bearer_token', 'oauth2', 'basic_auth') THEN
      RAISE EXCEPTION 'webhook_destination_auth_scope_invalid' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NEW.endpoint_url !~* '^https://' THEN
    RAISE EXCEPTION 'webhook_destination_https_required' USING ERRCODE = '22023';
  END IF;
  IF NOT public.outbound_url_allowed_v1(NEW.endpoint_url, public.outbound_http_allowed_hosts_v1(NEW.organization_id)) THEN
    RAISE EXCEPTION 'webhook_destination_url_invalid' USING ERRCODE = '22023';
  END IF;
  IF NEW.endpoint_url IS DISTINCT FROM public.redact_sensitive_url(NEW.endpoint_url) THEN
    RAISE EXCEPTION 'webhook_destination_url_contains_secret' USING ERRCODE = '22023';
  END IF;
  IF NEW.headers IS DISTINCT FROM public.webhook_destination_safe_headers_v1(NEW.headers)
     OR jsonb_typeof(NEW.headers) <> 'object' THEN
    RAISE EXCEPTION 'webhook_destination_headers_invalid' USING ERRCODE = '22023';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$function$;
DROP TRIGGER IF EXISTS webhook_destinations_validate ON public.webhook_destinations;
CREATE TRIGGER webhook_destinations_validate BEFORE INSERT OR UPDATE ON public.webhook_destinations
  FOR EACH ROW EXECUTE FUNCTION public.validate_webhook_destination_v1();

CREATE OR REPLACE FUNCTION public.webhook_destination_transition_guard_v1()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path TO public, pg_temp AS $function$
BEGIN
  RAISE EXCEPTION 'webhook_destination_state_transitions_append_only' USING ERRCODE = '42501';
END;
$function$;
DROP TRIGGER IF EXISTS webhook_destination_state_transitions_guard ON public.webhook_destination_state_transitions;
CREATE TRIGGER webhook_destination_state_transitions_guard
  BEFORE UPDATE OR DELETE OR TRUNCATE ON public.webhook_destination_state_transitions
  FOR EACH STATEMENT EXECUTE FUNCTION public.webhook_destination_transition_guard_v1();

CREATE OR REPLACE FUNCTION public.upsert_webhook_destination_v1(p_args JSONB)
RETURNS public.webhook_destinations
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_row public.webhook_destinations; v_org UUID; v_client UUID; v_id UUID; v_existing_auth_config_id UUID; v_existing_endpoint_url TEXT;
BEGIN
  PERFORM public.assert_capability_v1('webhooks.write');
  v_org := CASE
    WHEN public.current_user_scope_type() = 'client' THEN public.current_user_org_id()
    ELSE COALESCE(NULLIF(p_args->>'organization_id', '')::uuid, public.current_user_org_id())
  END;
  v_client := NULLIF(p_args->>'client_id', '')::uuid;
  v_id := NULLIF(p_args->>'id', '')::uuid;
  IF v_org IS NULL OR v_client IS NULL OR NOT public.webhook_destination_scope_allowed_v1(v_org, v_client) THEN
    RAISE EXCEPTION 'webhook_destination_scope_denied' USING ERRCODE = '42501';
  END IF;
  IF public.current_user_scope_type() = 'client'
     AND NULLIF(p_args->>'auth_config_id', '') IS NOT NULL THEN
    RAISE EXCEPTION 'webhook_destination_client_auth_scope_denied' USING ERRCODE = '42501';
  END IF;
  IF v_id IS NULL THEN
    INSERT INTO public.webhook_destinations (organization_id, client_id, name, endpoint_url, method, headers, auth_config_id, failure_threshold, recovery_probe_after_seconds)
    VALUES (v_org, v_client, p_args->>'name', p_args->>'endpoint_url', COALESCE(p_args->>'method','POST'), COALESCE(p_args->'headers','{"content-type":"application/json"}'::jsonb), NULLIF(p_args->>'auth_config_id','')::uuid, COALESCE((p_args->>'failure_threshold')::integer,5), COALESCE((p_args->>'recovery_probe_after_seconds')::integer,300))
    RETURNING * INTO v_row;
  ELSE
    IF public.current_user_scope_type() = 'client' THEN
      SELECT auth_config_id, endpoint_url
        INTO v_existing_auth_config_id, v_existing_endpoint_url
        FROM public.webhook_destinations
       WHERE id = v_id AND organization_id = v_org AND client_id = v_client
       FOR SHARE;
      IF NULLIF(p_args->>'endpoint_url', '') IS NOT NULL
         AND NULLIF(p_args->>'endpoint_url', '') IS DISTINCT FROM v_existing_endpoint_url
         AND v_existing_auth_config_id IS NOT NULL
         AND NOT (p_args ? 'auth_config_id' AND NULLIF(p_args->>'auth_config_id', '') IS NULL) THEN
        RAISE EXCEPTION 'webhook_destination_client_endpoint_auth_scope_denied' USING ERRCODE = '42501';
      END IF;
    END IF;
    UPDATE public.webhook_destinations SET name = COALESCE(NULLIF(p_args->>'name',''), name), endpoint_url = COALESCE(NULLIF(p_args->>'endpoint_url',''), endpoint_url), method = COALESCE(NULLIF(p_args->>'method',''), method), headers = COALESCE(p_args->'headers', headers), auth_config_id = CASE WHEN p_args ? 'auth_config_id' THEN NULLIF(p_args->>'auth_config_id','')::uuid ELSE auth_config_id END, enabled = COALESCE((p_args->>'enabled')::boolean, enabled), failure_threshold = COALESCE((p_args->>'failure_threshold')::integer, failure_threshold), recovery_probe_after_seconds = COALESCE((p_args->>'recovery_probe_after_seconds')::integer, recovery_probe_after_seconds)
     WHERE id = v_id AND organization_id = v_org AND client_id = v_client
     RETURNING * INTO v_row;
    IF NOT FOUND THEN RAISE EXCEPTION 'webhook_destination_not_found' USING ERRCODE = '22023'; END IF;
  END IF;
  RETURN v_row;
END;
$function$;

CREATE OR REPLACE FUNCTION public.upsert_webhook_subscription_v1(p_args JSONB)
RETURNS public.webhook_subscriptions
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_row public.webhook_subscriptions; v_dest public.webhook_destinations; v_key TEXT;
BEGIN
  PERFORM public.assert_capability_v1('webhooks.write');
  SELECT * INTO v_dest FROM public.webhook_destinations WHERE id = NULLIF(p_args->>'destination_id','')::uuid FOR SHARE;
  IF v_dest.id IS NULL OR NOT public.webhook_destination_scope_allowed_v1(v_dest.organization_id, v_dest.client_id) THEN
    RAISE EXCEPTION 'webhook_destination_scope_denied' USING ERRCODE = '42501';
  END IF;
  v_key := lower(btrim(p_args->>'event_key'));
  IF NOT EXISTS (SELECT 1 FROM public.webhook_event_schema_catalog WHERE event_key = v_key AND version = COALESCE((p_args->>'schema_version')::integer,1) AND is_active) THEN
    RAISE EXCEPTION 'webhook_event_schema_not_found' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.webhook_subscriptions (organization_id, client_id, destination_id, event_key, schema_version, filter, enabled)
  VALUES (v_dest.organization_id, v_dest.client_id, v_dest.id, v_key, COALESCE((p_args->>'schema_version')::integer,1), COALESCE(p_args->'filter','{}'::jsonb), COALESCE((p_args->>'enabled')::boolean, true))
  ON CONFLICT (destination_id, event_key) DO UPDATE SET schema_version = EXCLUDED.schema_version, filter = EXCLUDED.filter, enabled = EXCLUDED.enabled, updated_at = now()
  RETURNING * INTO v_row;
  RETURN v_row;
END;
$function$;

CREATE OR REPLACE FUNCTION public.resolve_webhook_destinations_v1(p_organization_id UUID, p_client_id UUID, p_event_key TEXT DEFAULT NULL)
RETURNS SETOF public.webhook_destinations
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  IF NOT public.request_role_is_service_v1() THEN
    PERFORM public.assert_capability_v1('webhooks.read');
  END IF;
  RETURN QUERY SELECT d.*
    FROM public.webhook_destinations d
    JOIN public.webhook_subscriptions s ON s.destination_id = d.id
   WHERE d.organization_id = p_organization_id
     AND d.client_id = p_client_id
     AND public.webhook_destination_scope_allowed_v1(p_organization_id, p_client_id)
     AND d.enabled
     AND d.circuit_state <> 'disabled'
     AND s.enabled
     AND (NULLIF(btrim(p_event_key), '') IS NULL OR s.event_key = lower(btrim(p_event_key)))
   ORDER BY d.created_at, d.id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.search_webhook_event_schemas_v1(p_query TEXT DEFAULT NULL, p_limit INTEGER DEFAULT 50)
RETURNS SETOF public.webhook_event_schema_catalog
LANGUAGE plpgsql SECURITY INVOKER SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  IF auth.uid() IS NOT NULL THEN PERFORM public.assert_capability_v1('webhooks.read'); END IF;
  RETURN QUERY SELECT c.* FROM public.webhook_event_schema_catalog c
   WHERE c.is_active AND (NULLIF(btrim(p_query),'') IS NULL OR to_tsvector('simple', concat_ws(' ', c.event_key,c.title_en,c.title_ar,c.description_en,c.description_ar)) @@ plainto_tsquery('simple', p_query))
   ORDER BY c.event_key, c.version DESC LIMIT LEAST(GREATEST(COALESCE(p_limit,50),1),200);
END;
$function$;

CREATE OR REPLACE FUNCTION public.send_webhook_test_event_v1(p_destination_id UUID, p_event_key TEXT, p_payload JSONB, p_idempotency_key TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_dest public.webhook_destinations; v_sub public.webhook_subscriptions; v_existing public.webhook_test_events; v_hash TEXT; v_call UUID; v_test_id UUID; v_auth_type TEXT; v_auth_context JSONB;
BEGIN
  PERFORM public.assert_capability_v1('webhooks.write');
  IF NULLIF(btrim(p_idempotency_key),'') IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN RAISE EXCEPTION 'webhook_test_event_input_invalid' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_dest FROM public.webhook_destinations WHERE id = p_destination_id FOR UPDATE;
  IF v_dest.id IS NULL OR NOT public.webhook_destination_scope_allowed_v1(v_dest.organization_id, v_dest.client_id) THEN RAISE EXCEPTION 'webhook_destination_scope_denied' USING ERRCODE = '42501'; END IF;
  IF NOT v_dest.enabled OR v_dest.circuit_state = 'disabled' THEN RAISE EXCEPTION 'webhook_destination_circuit_open' USING ERRCODE = '55000'; END IF;
  SELECT * INTO v_sub FROM public.webhook_subscriptions WHERE destination_id = v_dest.id AND event_key = lower(btrim(p_event_key)) AND enabled;
  IF v_sub.id IS NULL THEN RAISE EXCEPTION 'webhook_event_not_subscribed' USING ERRCODE = '22023'; END IF;
  v_hash := encode(extensions.digest(p_payload::text, 'sha256'), 'hex');
  SELECT * INTO v_existing FROM public.webhook_test_events WHERE destination_id = v_dest.id AND idempotency_key = p_idempotency_key;
  IF v_existing.id IS NOT NULL THEN
    IF v_existing.payload_hash IS DISTINCT FROM v_hash
       OR v_existing.event_key IS DISTINCT FROM v_sub.event_key THEN
      RAISE EXCEPTION 'webhook_test_event_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_build_object('id', v_existing.id, 'outbound_call_id', v_existing.outbound_call_id, 'deduplicated', true);
  END IF;
  IF v_dest.auth_config_id IS NOT NULL THEN
    SELECT pac.auth_type INTO v_auth_type
      FROM public.provider_auth_configs pac
     WHERE pac.id = v_dest.auth_config_id;
    IF v_auth_type IS NULL THEN
      RAISE EXCEPTION 'webhook_destination_auth_config_missing' USING ERRCODE = '42501';
    END IF;
    v_auth_context := jsonb_build_object('auth_config_id', v_dest.auth_config_id, 'auth_type', lower(v_auth_type))
      || CASE lower(v_auth_type)
        WHEN 'api_key' THEN jsonb_build_object(
          'mode', 'api_key_header', 'header', 'x-api-key', 'credential_key', 'api_key'
        )
        WHEN 'bearer_token' THEN jsonb_build_object(
          'mode', 'bearer_token_header', 'header', 'authorization', 'scheme', 'Bearer', 'credential_key', 'token'
        )
        WHEN 'oauth2' THEN jsonb_build_object(
          'mode', 'bearer_token_header', 'header', 'authorization', 'scheme', 'Bearer', 'credential_key', 'access_token'
        )
        WHEN 'basic_auth' THEN jsonb_build_object(
          'mode', 'basic_auth_header', 'header', 'authorization', 'scheme', 'Basic',
          'username_key', 'username', 'password_key', 'password'
        )
        ELSE NULL::jsonb
      END;
    IF v_auth_context->>'mode' IS NULL THEN
      RAISE EXCEPTION 'webhook_destination_auth_type_unsupported' USING ERRCODE = '22023';
    END IF;
  END IF;
  v_call := public.enqueue_detached_outbound_call_v1(jsonb_build_object(
    'call_type', 'client_webhook',
    'target_type', 'client',
    'target_id', v_dest.client_id,
    'method', v_dest.method,
    'url', v_dest.endpoint_url,
    'headers', v_dest.headers,
    'body', p_payload,
    'context', jsonb_strip_nulls(jsonb_build_object(
      'webhook_destination_id', v_dest.id,
      'event_key', lower(btrim(p_event_key)),
      'test_event', true,
      'idempotency_key', p_idempotency_key,
      'organization_id', v_dest.organization_id,
      'client_id', v_dest.client_id,
      'auth', v_auth_context
    ))
  ));
  INSERT INTO public.webhook_test_events (organization_id, client_id, destination_id, event_key, schema_version, idempotency_key, payload_hash, payload, outbound_call_id)
  VALUES (v_dest.organization_id,v_dest.client_id,v_dest.id,v_sub.event_key,v_sub.schema_version,p_idempotency_key,v_hash,p_payload,v_call)
  RETURNING id INTO v_test_id;
  RETURN jsonb_build_object('id', v_test_id, 'outbound_call_id', v_call, 'deduplicated', false);
END;
$function$;

CREATE OR REPLACE FUNCTION public.claim_webhook_destination_probe_v1(p_destination_id UUID)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_dest public.webhook_destinations; v_key TEXT := format('probe:%s:%s', p_destination_id, extract(epoch from clock_timestamp())::bigint);
BEGIN
  IF NOT public.request_role_is_service_v1() THEN PERFORM public.assert_capability_v1('webhooks.write'); END IF;
  SELECT * INTO v_dest FROM public.webhook_destinations WHERE id = p_destination_id FOR UPDATE;
  IF v_dest.id IS NULL OR NOT public.webhook_destination_scope_allowed_v1(v_dest.organization_id, v_dest.client_id) THEN RAISE EXCEPTION 'webhook_destination_scope_denied' USING ERRCODE = '42501'; END IF;
  IF v_dest.circuit_state <> 'disabled' OR v_dest.next_probe_at IS NULL OR v_dest.next_probe_at > now() THEN RETURN NULL; END IF;
  UPDATE public.webhook_destinations SET circuit_state='half_open', probe_in_flight_at=now(), updated_at=now() WHERE id=v_dest.id;
  INSERT INTO public.webhook_destination_state_transitions (organization_id,client_id,destination_id,from_state,to_state,failure_count,reason,idempotency_key)
  VALUES (v_dest.organization_id,v_dest.client_id,v_dest.id,'disabled','half_open',v_dest.failure_count,'recovery_probe',v_key);
  RETURN jsonb_build_object('destination_id',v_dest.id,'endpoint_url',v_dest.endpoint_url,'method',v_dest.method,'headers',public.webhook_destination_safe_headers_v1(v_dest.headers),'event','recovery_probe');
END;
$function$;

CREATE OR REPLACE FUNCTION public.record_webhook_delivery_result_v1(p_destination_id UUID, p_succeeded BOOLEAN, p_reason TEXT, p_idempotency_key TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_dest public.webhook_destinations; v_new_state TEXT; v_new_count INTEGER; v_reason TEXT := COALESCE(NULLIF(btrim(p_reason),''), CASE WHEN p_succeeded THEN 'delivery_succeeded' ELSE 'delivery_failed' END); v_probe_success BOOLEAN;
BEGIN
  IF NOT public.request_role_is_service_v1() THEN PERFORM public.assert_capability_v1('webhooks.write'); END IF;
  IF NULLIF(btrim(p_idempotency_key),'') IS NULL THEN RAISE EXCEPTION 'webhook_delivery_idempotency_required' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_dest FROM public.webhook_destinations WHERE id=p_destination_id FOR UPDATE;
  IF v_dest.id IS NULL THEN RAISE EXCEPTION 'webhook_destination_not_found' USING ERRCODE = '22023'; END IF;
  IF NOT public.webhook_destination_scope_allowed_v1(v_dest.organization_id, v_dest.client_id) THEN RAISE EXCEPTION 'webhook_destination_scope_denied' USING ERRCODE = '42501'; END IF;
  IF EXISTS (SELECT 1 FROM public.webhook_destination_state_transitions WHERE destination_id=p_destination_id AND idempotency_key=p_idempotency_key) THEN RETURN jsonb_build_object('state',v_dest.circuit_state,'deduplicated',true); END IF;
  v_probe_success := p_succeeded
    AND v_dest.circuit_state = 'half_open'
    AND v_dest.probe_in_flight_at IS NOT NULL
    AND v_dest.probe_in_flight_at >= now() - make_interval(secs => v_dest.recovery_probe_after_seconds);
  v_new_count := CASE
    WHEN p_succeeded AND (v_dest.circuit_state = 'closed' OR v_probe_success) THEN 0
    WHEN p_succeeded THEN v_dest.failure_count
    ELSE v_dest.failure_count + 1
  END;
  v_new_state := CASE
    WHEN p_succeeded AND (v_dest.circuit_state = 'closed' OR v_probe_success) THEN 'closed'
    WHEN p_succeeded THEN 'disabled'
    WHEN v_dest.circuit_state='half_open' OR v_new_count >= v_dest.failure_threshold THEN 'disabled'
    ELSE 'closed'
  END;
  UPDATE public.webhook_destinations SET circuit_state=v_new_state, failure_count=v_new_count, last_failure_at=CASE WHEN p_succeeded THEN last_failure_at ELSE now() END, circuit_opened_at=CASE WHEN v_new_state='disabled' AND v_dest.circuit_state <> 'disabled' THEN now() ELSE circuit_opened_at END, disabled_at=CASE WHEN v_new_state='disabled' AND v_dest.circuit_state <> 'disabled' THEN now() ELSE disabled_at END, next_probe_at=CASE WHEN v_new_state='disabled' THEN now() + make_interval(secs => recovery_probe_after_seconds) ELSE NULL END, probe_in_flight_at=NULL, recovered_at=CASE WHEN v_probe_success THEN now() ELSE recovered_at END, updated_at=now() WHERE id=p_destination_id;
  INSERT INTO public.webhook_destination_state_transitions (organization_id,client_id,destination_id,from_state,to_state,failure_count,reason,idempotency_key)
  VALUES (v_dest.organization_id,v_dest.client_id,v_dest.id,v_dest.circuit_state,v_new_state,v_new_count,v_reason,p_idempotency_key);
  RETURN jsonb_build_object('state',v_new_state,'failure_count',v_new_count,'deduplicated',false);
END;
$function$;

-- No table writes are exposed directly. RPCs are the audited write seams.
REVOKE ALL ON FUNCTION
  public.webhook_destination_ingress_surface_registry_v1(),
  public.webhook_destination_safe_headers_v1(JSONB),
  public.webhook_destination_scope_allowed_v1(UUID,UUID),
  public.validate_webhook_destination_v1(),
  public.webhook_destination_transition_guard_v1(),
  public.upsert_webhook_destination_v1(JSONB),
  public.upsert_webhook_subscription_v1(JSONB),
  public.resolve_webhook_destinations_v1(UUID,UUID,TEXT),
  public.search_webhook_event_schemas_v1(TEXT,INTEGER),
  public.send_webhook_test_event_v1(UUID,TEXT,JSONB,TEXT),
  public.claim_webhook_destination_probe_v1(UUID),
  public.record_webhook_delivery_result_v1(UUID,BOOLEAN,TEXT,TEXT)
FROM PUBLIC, anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION
  public.webhook_destination_ingress_surface_registry_v1(),
  public.validate_webhook_destination_v1(),
  public.webhook_destination_transition_guard_v1()
FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.webhook_destinations, public.webhook_subscriptions, public.webhook_destination_state_transitions, public.webhook_test_events, public.webhook_event_schema_catalog FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.webhook_destinations, public.webhook_subscriptions, public.webhook_destination_state_transitions, public.webhook_test_events TO authenticated;
GRANT SELECT ON public.webhook_event_schema_catalog TO authenticated;
GRANT ALL ON public.webhook_destinations, public.webhook_subscriptions, public.webhook_destination_state_transitions, public.webhook_test_events, public.webhook_event_schema_catalog TO service_role;

ALTER TABLE public.webhook_destinations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_destination_state_transitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_test_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_event_schema_catalog ENABLE ROW LEVEL SECURITY;
CREATE POLICY webhook_destinations_read ON public.webhook_destinations FOR SELECT TO authenticated, ui_rpc_executor USING (
  public.user_has_capability_v1('webhooks.read')
  AND (
    public.request_role_is_service_v1()
    OR public.is_platform_user()
    OR (public.current_user_scope_type() = 'tenant' AND organization_id = public.current_user_org_id())
    OR (public.current_user_scope_type() = 'client' AND organization_id = public.current_user_org_id() AND client_id = public.current_user_client_id())
  )
);
CREATE POLICY webhook_subscriptions_read ON public.webhook_subscriptions FOR SELECT TO authenticated, ui_rpc_executor USING (
  public.user_has_capability_v1('webhooks.read')
  AND (
    public.request_role_is_service_v1()
    OR public.is_platform_user()
    OR (public.current_user_scope_type() = 'tenant' AND organization_id = public.current_user_org_id())
    OR (public.current_user_scope_type() = 'client' AND organization_id = public.current_user_org_id() AND client_id = public.current_user_client_id())
  )
);
CREATE POLICY webhook_destination_transitions_read ON public.webhook_destination_state_transitions FOR SELECT TO authenticated, ui_rpc_executor USING (
  public.user_has_capability_v1('webhooks.read')
  AND (
    public.request_role_is_service_v1()
    OR public.is_platform_user()
    OR (public.current_user_scope_type() = 'tenant' AND organization_id = public.current_user_org_id())
    OR (public.current_user_scope_type() = 'client' AND organization_id = public.current_user_org_id() AND client_id = public.current_user_client_id())
  )
);
CREATE POLICY webhook_test_events_read ON public.webhook_test_events FOR SELECT TO authenticated, ui_rpc_executor USING (
  public.user_has_capability_v1('webhooks.read')
  AND (
    public.request_role_is_service_v1()
    OR public.is_platform_user()
    OR (public.current_user_scope_type() = 'tenant' AND organization_id = public.current_user_org_id())
    OR (public.current_user_scope_type() = 'client' AND organization_id = public.current_user_org_id() AND client_id = public.current_user_client_id())
  )
);
CREATE POLICY webhook_event_schema_catalog_read ON public.webhook_event_schema_catalog FOR SELECT TO authenticated, ui_rpc_executor USING (public.user_has_capability_v1('webhooks.read'));
CREATE POLICY webhook_destinations_service ON public.webhook_destinations FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY webhook_subscriptions_service ON public.webhook_subscriptions FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY webhook_destination_transitions_service ON public.webhook_destination_state_transitions FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY webhook_test_events_service ON public.webhook_test_events FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY webhook_event_schema_catalog_service ON public.webhook_event_schema_catalog FOR ALL TO service_role USING (true) WITH CHECK (true);

GRANT EXECUTE ON FUNCTION public.upsert_webhook_destination_v1(JSONB), public.upsert_webhook_subscription_v1(JSONB), public.search_webhook_event_schemas_v1(TEXT,INTEGER), public.resolve_webhook_destinations_v1(UUID,UUID,TEXT), public.send_webhook_test_event_v1(UUID,TEXT,JSONB,TEXT), public.claim_webhook_destination_probe_v1(UUID), public.record_webhook_delivery_result_v1(UUID,BOOLEAN,TEXT,TEXT) TO authenticated, service_role;
REVOKE EXECUTE ON FUNCTION public.upsert_webhook_destination_v1(JSONB), public.upsert_webhook_subscription_v1(JSONB), public.search_webhook_event_schemas_v1(TEXT,INTEGER), public.resolve_webhook_destinations_v1(UUID,UUID,TEXT), public.send_webhook_test_event_v1(UUID,TEXT,JSONB,TEXT), public.claim_webhook_destination_probe_v1(UUID), public.record_webhook_delivery_result_v1(UUID,BOOLEAN,TEXT,TEXT) FROM PUBLIC, anon;

-- API-schema wrappers keep the public contract versioned and discoverable.
CREATE OR REPLACE FUNCTION api.search_webhook_event_schemas_v1(p_query TEXT DEFAULT NULL, p_limit INTEGER DEFAULT 50)
RETURNS SETOF public.webhook_event_schema_catalog LANGUAGE sql SECURITY INVOKER SET search_path TO api, public, extensions, pg_temp AS $$ SELECT * FROM public.search_webhook_event_schemas_v1(p_query,p_limit) $$;
CREATE OR REPLACE FUNCTION api.send_webhook_test_event_v1(p_destination_id UUID,p_event_key TEXT,p_payload JSONB,p_idempotency_key TEXT)
RETURNS JSONB LANGUAGE sql SECURITY INVOKER SET search_path TO api, public, extensions, pg_temp AS $$ SELECT public.send_webhook_test_event_v1(p_destination_id,p_event_key,p_payload,p_idempotency_key) $$;
CREATE OR REPLACE FUNCTION api.resolve_webhook_destinations_v1(p_organization_id UUID,p_client_id UUID,p_event_key TEXT DEFAULT NULL)
RETURNS SETOF public.webhook_destinations LANGUAGE sql SECURITY INVOKER SET search_path TO api, public, extensions, pg_temp AS $$ SELECT * FROM public.resolve_webhook_destinations_v1(p_organization_id,p_client_id,p_event_key) $$;
REVOKE ALL ON FUNCTION api.search_webhook_event_schemas_v1(TEXT,INTEGER), api.send_webhook_test_event_v1(UUID,TEXT,JSONB,TEXT), api.resolve_webhook_destinations_v1(UUID,UUID,TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api.search_webhook_event_schemas_v1(TEXT,INTEGER), api.send_webhook_test_event_v1(UUID,TEXT,JSONB,TEXT), api.resolve_webhook_destinations_v1(UUID,UUID,TEXT) TO authenticated, service_role;

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES
 ('public','webhook_event_schema_catalog',true,false,false,'Versioned webhook contract catalog with sample payloads.'),
 ('public','webhook_destinations',true,true,true,'Tenant/client-scoped outbound webhook destinations.'),
 ('public','webhook_subscriptions',true,true,true,'Event subscriptions per destination.'),
 ('public','webhook_destination_state_transitions',true,false,true,'Append-only circuit breaker state transition ledger.'),
 ('public','webhook_test_events',true,false,true,'Idempotent test-event send ledger.')
ON CONFLICT (table_schema, table_name) DO NOTHING;

-- Reconcile timestamp and audit trigger contracts immediately so this migration
-- is valid before the next contract-refresh migration runs.
SELECT * FROM public.apply_table_contracts('public');
SELECT * FROM public.ensure_audit_triggers();

COMMIT;
