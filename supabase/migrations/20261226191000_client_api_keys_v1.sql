-- API keys that a client manages itself, on the gateway's existing credential.
--
-- A key is a webhook_sources row, like every other gateway token: the same hash, digest, hourly limit and block. The new
-- table adds what a client key needs: who it belongs to, what it may do and when it ends. The secret is returned once
-- and never stored; the hash and the first 12 characters are.
--
-- A client key never reaches a provider route. The mirror routes under /api use the operator's shared provider account,
-- which knows nothing about clients, so they cannot be limited to one. The key gets two addresses of its own, answered
-- in this database: POST /api/v1/shipments and GET /api/v1/shipments/{reference}. The first runs the function behind
-- the Portal's New shipment page as the key's owner; the second reads only the key's client, and sender when it has one.
-- Every request checks again that the organization, client, sender and owner are active, that the owner still holds
-- client_api_keys.manage and the right in use, and that the operator has the feature on. It is off until turned on.
--
-- Who may: client_admin gains client_api_keys.manage, for its own client. Staff see keys with api_gateway.read; they stop
-- a key and turn the feature on or off with api_gateway.write. No staff role gains a capability.
--
-- Rollback: the previous gateway release answers 500 to these two addresses and treats every other token as before.
--
-- Effective grants: client_api_keys is closed to PUBLIC, anon, authenticated and service_role. EXECUTE on the five page
-- functions, in public and api, to authenticated. The helpers and the gateway function are owner-only. The four
-- replaced functions keep their grants.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-------------------------------------------------------------------------------
-- 1) Words, capability and the switch.
-------------------------------------------------------------------------------
INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order, status, metadata)
SELECT ld.id, v.value, v.label, v.description, v.sort_order, 'active', v.metadata
  FROM public.lookup_definitions ld
  JOIN (VALUES
    ('rbac_permission', 'client_api_keys.manage', 'Client API Keys Manage',
      'Make, replace and stop API keys of the caller''s own client.', NULL::integer,
      '{"resource":"client_api_keys","action":"manage"}'::jsonb),
    ('integration_managed_by', 'client_api_key', 'Client API key', 'A gateway token that a client manages itself.', 30, '{}'),
    ('decision_category', 'client_api_keys', 'Client API keys', 'A client API key was made, replaced, stopped or used to create a shipment, or the feature was switched.', NULL, '{}')
  ) AS v(category, value, label, description, sort_order, metadata) ON v.category = ld.category
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.rbac_role_template_permissions (role_template_id, permission_id, metadata)
SELECT template.id, permission.id, jsonb_build_object('seed', TRUE, 'source', 'client_api_keys_v1')
  FROM public.rbac_role_templates template
  JOIN public.lookup_definitions definition ON definition.category = 'rbac_permission'
  JOIN public.lookup_values permission ON permission.lookup_definition_id = definition.id
   AND permission.organization_id IS NULL AND permission.value = 'client_api_keys.manage'
 WHERE template.key = 'super_admin'
ON CONFLICT (role_template_id, permission_id) DO NOTHING;

DO $grant_client_api_keys$
DECLARE
  v_key CONSTANT TEXT := 'client_api_keys.manage';
  v_row RECORD;
  v_value JSONB;
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.value, COALESCE(sv.schema_version, 1) AS schema_version
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE s.category = 'access_control_policy'
       AND jsonb_typeof(sv.value->'roles') = 'array'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(sv.value->'roles') r WHERE r->>'key' = 'client_admin')
     ORDER BY s.scope_type, s.scope_id
  LOOP
    SELECT jsonb_set(v_row.value, '{roles}', jsonb_agg(
             CASE WHEN r->>'key' = 'client_admin' AND NOT COALESCE(r->'capability_keys', '[]'::jsonb) ? v_key
               THEN jsonb_set(r, '{capability_keys}', COALESCE(r->'capability_keys', '[]'::jsonb) || to_jsonb(v_key), TRUE)
               ELSE r END ORDER BY ord))
      INTO v_value
      FROM jsonb_array_elements(v_row.value->'roles') WITH ORDINALITY AS item(r, ord);
    IF jsonb_typeof(v_value->'capabilities') = 'array' AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_value->'capabilities') c WHERE c->>'key' = v_key) THEN
      v_value := jsonb_set(v_value, '{capabilities}', (v_value->'capabilities')
        || jsonb_build_array(jsonb_build_object('key', v_key, 'label', 'Client API keys manage')));
    END IF;
    IF v_value IS DISTINCT FROM v_row.value THEN
      PERFORM public.upsert_settings_value_v1('access_control_policy', v_row.scope_type, v_row.scope_id, v_value,
        'migration:20261226191000_client_api_keys_v1.sql', v_row.schema_version, 'Let client administrators manage API keys of their own client');
    END IF;
  END LOOP;
END;
$grant_client_api_keys$;

-- request_capability keeps the general settings form to the people who may block a gateway token.
INSERT INTO public.settings_category_registry (
  category, description, requires_schema, requires_global_default, side_effecting, safe_missing_behavior, allowed_scopes, request_capability
) VALUES ('client_api_keys_policy', 'Whether clients may make their own API keys, and how many can work at once.',
  TRUE, TRUE, FALSE, 'return_null', '["global","tenant","client"]', 'api_gateway.write');
INSERT INTO public.schema_registry (category, version, schema, description, is_active)
VALUES ('client_api_keys_policy', 1, '{
  "type":"object", "additionalProperties":false, "required":["version","enabled","max_active_keys"],
  "properties":{
    "version":{"type":"integer","const":1},
    "enabled":{"type":"boolean"},
    "max_active_keys":{"type":"integer","minimum":1,"maximum":50}
  }
}', 'Switch and number of keys for client API keys.', TRUE);
SELECT public.upsert_settings_value_v1('client_api_keys_policy', 'global', NULL,
  '{"version":1,"enabled":false,"max_active_keys":5}'::jsonb,
  'migration:20261226191000_client_api_keys_v1.sql', 1, 'Client API keys start turned off');

-------------------------------------------------------------------------------
-- 2) What a client key adds to its gateway token.
-------------------------------------------------------------------------------
CREATE TABLE public.client_api_keys (
  source_id UUID PRIMARY KEY REFERENCES public.webhook_sources(id) ON DELETE CASCADE,
  organization_id UUID NOT NULL,
  client_id UUID NOT NULL,
  owner_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  rights TEXT[] NOT NULL CHECK (cardinality(rights) > 0 AND rights <@ ARRAY['shipments.create', 'shipments.read']),
  key_prefix TEXT NOT NULL CHECK (char_length(key_prefix) = 12),
  expires_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  replaced_by UUID REFERENCES public.client_api_keys(source_id) ON DELETE SET NULL,
  stopped_at TIMESTAMPTZ,
  stopped_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (client_id, organization_id) REFERENCES public.clients(id, organization_id) ON DELETE CASCADE
);
CREATE INDEX idx_client_api_keys_client ON public.client_api_keys (client_id, organization_id, created_at DESC);
CREATE INDEX idx_client_api_keys_organization ON public.client_api_keys (organization_id, created_at DESC);
CREATE INDEX idx_client_api_keys__owner_user_id__fk ON public.client_api_keys (owner_user_id);
CREATE INDEX idx_client_api_keys__replaced_by__fk ON public.client_api_keys (replaced_by);
CREATE INDEX idx_client_api_keys__stopped_by__fk ON public.client_api_keys (stopped_by);
CREATE TRIGGER trg_client_api_keys_set_updated_at BEFORE UPDATE ON public.client_api_keys
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'client_api_keys', TRUE, TRUE, FALSE,
  'Owner, rights and end date of client API keys. Changes are in decision_log; the time of last use is not worth an audit row.');

ALTER TABLE public.client_api_keys ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.client_api_keys FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY client_api_keys_internal ON public.client_api_keys
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

-------------------------------------------------------------------------------
-- 3) Owner-only helpers.
-------------------------------------------------------------------------------

-- The narrowest value wins: the client's, then the organization's, then the platform's. It is read here because the shared
-- resolver does not answer the gateway's role for this category; both identifiers come from stored rows.
CREATE FUNCTION public.client_api_keys_policy_v1(p_organization_id UUID, p_client_id UUID)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT COALESCE((SELECT s.cached_value FROM public.settings s
   WHERE s.category = 'client_api_keys_policy' AND ((s.scope_type = 'client' AND s.scope_id = p_client_id)
      OR (s.scope_type = 'tenant' AND s.scope_id = p_organization_id) OR s.scope_type = 'global')
   ORDER BY array_position(ARRAY['client', 'tenant', 'global'], s.scope_type) LIMIT 1), '{}'::jsonb);
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_policy_v1(UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;

-- Whether a person is an active administrator of the client who holds a right there. It works for any person, because
-- the gateway asks about the key's owner, who is not the caller.
CREATE FUNCTION public.client_api_keys_person_may_v1(p_user_id UUID, p_client_id UUID, p_capability TEXT)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT COALESCE((
    SELECT e.allowed FROM public.users u
      JOIN public.clients c ON c.id = p_client_id AND c.organization_id = u.organization_id
      CROSS JOIN LATERAL public.access_eval_capability_v1(
        public.access_decision_policy_v1('client', p_client_id), p_capability, 'client', p_client_id, u.id, u.user_type) e
     WHERE u.id = p_user_id AND lower(u.status) = 'active' AND u.access_scope_type = 'client' AND u.access_scope_id = p_client_id), FALSE);
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_person_may_v1(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;

-- Why a key does not work now, or NULL when it works. The gateway and the lists use this one answer.
CREATE FUNCTION public.client_api_keys_problem_v1(p_key public.client_api_keys)
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT CASE
    WHEN p_key.stopped_at IS NOT NULL OR ws.enabled IS NOT TRUE THEN 'stopped'
    WHEN p_key.expires_at <= clock_timestamp() THEN 'ended'
    WHEN NOT public.organization_access_open_v1(p_key.organization_id) THEN 'organization'
    WHEN public.client_api_keys_policy_v1(p_key.organization_id, p_key.client_id)->'enabled' IS DISTINCT FROM 'true'::jsonb THEN 'off'
    WHEN c.status IS DISTINCT FROM 'active' THEN 'client'
    WHEN ws.sender_id IS NOT NULL AND (s.status IS DISTINCT FROM 'active' OR s.client_id IS DISTINCT FROM p_key.client_id) THEN 'sender'
    WHEN NOT public.client_api_keys_person_may_v1(p_key.owner_user_id, p_key.client_id, 'client_api_keys.manage') THEN 'owner'
  END
  FROM (SELECT 1) one
  LEFT JOIN public.webhook_sources ws ON ws.id = p_key.source_id AND ws.organization_id = p_key.organization_id
  LEFT JOIN public.clients c ON c.id = p_key.client_id AND c.organization_id = p_key.organization_id
  LEFT JOIN public.senders s ON s.id = ws.sender_id;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_problem_v1(public.client_api_keys) FROM PUBLIC, anon, authenticated, service_role;

-- The client this caller may work on. A client administrator always gets the own client; staff name one of theirs, and
-- only where p_staff_capability says staff may.
CREATE FUNCTION public.client_api_keys_client_v1(p_client_id UUID, p_staff_capability TEXT)
RETURNS public.clients LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients;
  v_scope TEXT := public.current_user_scope_type();
BEGIN
  IF v_scope = 'client' AND (p_client_id IS NULL OR p_client_id = public.current_user_client_id())
     AND public.user_has_capability_v1('client_api_keys.manage', 'client', public.current_user_client_id()) THEN
    SELECT * INTO v_client FROM public.clients WHERE id = public.current_user_client_id() AND organization_id = public.current_user_org_id();
  ELSIF p_staff_capability IS NOT NULL AND v_scope IN ('tenant', 'platform') THEN
    SELECT * INTO v_client FROM public.clients
     WHERE id = p_client_id AND (public.is_platform_user() OR organization_id = public.current_user_org_id());
    IF NOT public.user_has_capability_v1(p_staff_capability, 'tenant', v_client.organization_id) THEN
      v_client := NULL;
    END IF;
  END IF;
  IF v_client.id IS NULL THEN
    RAISE EXCEPTION 'client_api_keys:not_allowed' USING ERRCODE = '42501';
  END IF;
  RETURN v_client;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_client_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.client_api_keys_log_v1(p_organization_id UUID, p_type TEXT, p_id UUID, p_point TEXT, p_outcome TEXT, p_inputs JSONB, p_reason TEXT DEFAULT NULL)
RETURNS VOID LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT public.log_decision(p_organization_id := p_organization_id, p_decision_category := 'client_api_keys',
    p_resource_type := p_type, p_resource_id := p_id, p_decision_point := p_point, p_decision_outcome := p_outcome,
    p_performed_by_system := p_point, p_correlation_id := COALESCE(public.current_correlation_id(), gen_random_uuid()),
    p_decision_inputs := jsonb_strip_nulls(p_inputs || jsonb_build_object('actor_user_id', auth.uid())), p_decision_reason := p_reason);
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_log_v1(UUID, TEXT, UUID, TEXT, TEXT, JSONB, TEXT) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.client_api_keys_json_v1(p_key public.client_api_keys)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT jsonb_build_object('id', p_key.source_id, 'name', ws.name, 'prefix', p_key.key_prefix, 'rights', to_jsonb(p_key.rights),
    'client_id', p_key.client_id, 'client_name', (SELECT c.name FROM public.clients c WHERE c.id = p_key.client_id),
    'sender_id', ws.sender_id, 'sender_name', (SELECT s.name FROM public.senders s WHERE s.id = ws.sender_id),
    'owner_name', (SELECT u.full_name FROM public.users u WHERE u.id = p_key.owner_user_id),
    'created_at', p_key.created_at, 'last_used_at', p_key.last_used_at, 'expires_at', p_key.expires_at,
    'stopped_at', p_key.stopped_at, 'replaced', p_key.replaced_by IS NOT NULL, 'rate_limit_per_hour', ws.rate_limit_per_hour,
    'problem', public.client_api_keys_problem_v1(p_key))
    FROM public.webhook_sources ws WHERE ws.id = p_key.source_id;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_json_v1(public.client_api_keys) FROM PUBLIC, anon, authenticated, service_role;

-- Makes the token and its key row. The callers have checked every value.
CREATE FUNCTION public.client_api_keys_make_v1(p_client public.clients, p_name TEXT, p_sender_id UUID, p_rights TEXT[], p_expires_at TIMESTAMPTZ,
  OUT o_id UUID, OUT o_secret TEXT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_limit INTEGER;
BEGIN
  -- Replacing or making keys again and again would restart the hourly limit each time.
  IF (SELECT count(*) FROM public.client_api_keys k WHERE k.client_id = p_client.id AND k.created_at > now() - interval '1 day') >= 20 THEN
    RAISE EXCEPTION 'client_api_keys:too_many_today' USING ERRCODE = '54000';
  END IF;
  SELECT NULLIF(r.value->>'default_rate_limit_per_hour', '')::INTEGER INTO v_limit
    FROM public.resolve_settings_row_from_context('webhook_source_default_policy',
      jsonb_strip_nulls(jsonb_build_object('organization_id', p_client.organization_id, 'client_id', p_client.id, 'sender_id', p_sender_id))) r LIMIT 1;
  -- A limit of zero means no limit to the gateway, so a missing default stops here.
  IF COALESCE(v_limit, 0) < 1 THEN
    RAISE EXCEPTION 'client_api_keys:no_rate_limit' USING ERRCODE = '55000';
  END IF;
  o_id := gen_random_uuid();
  o_secret := 'mxk_' || encode(extensions.gen_random_bytes(32), 'hex');
  -- mapping_config_id is required of every token. It is never used here: events do not accept a client key.
  INSERT INTO public.webhook_sources (id, organization_id, source_identifier, name, provider_type, auth_token, mapping_config_id,
    sender_id, rate_limit_per_hour, enabled, managed_by)
  SELECT o_id, p_client.organization_id, 'client-key-' || o_id, p_name, 'client', o_secret, mc.id, p_sender_id, v_limit, TRUE, 'client_api_key'
    FROM public.mapping_configs mc
   WHERE mc.organization_id IS NULL AND mc.mapping_type = 'webhook_response' AND mc.mapping_key = 'global::ack_success_v1';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'client_api_keys:mapping_missing' USING ERRCODE = '55000';
  END IF;
  INSERT INTO public.client_api_keys (source_id, organization_id, client_id, owner_user_id, rights, key_prefix, expires_at)
  VALUES (o_id, p_client.organization_id, p_client.id, auth.uid(), p_rights, left(o_secret, 12), p_expires_at);
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_make_v1(public.clients, TEXT, UUID, TEXT[], TIMESTAMPTZ) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.client_api_keys_end_v1(p_id UUID)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  UPDATE public.webhook_sources SET enabled = FALSE WHERE id = p_id AND enabled;
  UPDATE public.client_api_keys SET stopped_at = clock_timestamp(), stopped_by = auth.uid() WHERE source_id = p_id AND stopped_at IS NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_end_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;

-- The last moment of a day in the organization's time zone.
CREATE FUNCTION public.client_api_keys_end_date_v1(p_organization_id UUID, p_date TEXT)
RETURNS TIMESTAMPTZ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_zone TEXT := COALESCE(public.organization_timezone_v1(p_organization_id), 'UTC');
  v_today DATE := (now() AT TIME ZONE v_zone)::date;
  v_date DATE;
BEGIN
  IF NULLIF(btrim(p_date), '') IS NULL THEN
    RETURN NULL;
  END IF;
  IF p_date ~ '^\d{4}-\d{2}-\d{2}$' AND pg_input_is_valid(p_date, 'date') THEN
    v_date := p_date::date;
  END IF;
  IF v_date IS NULL OR v_date < v_today OR v_date > v_today + 1830 THEN
    RAISE EXCEPTION 'client_api_keys:end_date_invalid' USING ERRCODE = '22023';
  END IF;
  RETURN (v_date + 1)::timestamp AT TIME ZONE v_zone;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_end_date_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;

-------------------------------------------------------------------------------
-- 4) The pages.
-------------------------------------------------------------------------------

-- p_args: client_id (staff; without it, every client of the organization), organization_id (platform accounts only),
-- state (working, not_working), limit, offset. Newest first.
CREATE FUNCTION public.client_api_keys_list_v1(p_args JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients;
  v_org UUID := public.current_user_org_id();
  v_own BOOLEAN := public.current_user_scope_type() = 'client';
  v_client_id UUID := NULLIF(p_args->>'client_id', '')::uuid;
  v_state TEXT := NULLIF(p_args->>'state', '');
  v_limit INTEGER := LEAST(GREATEST(COALESCE((p_args->>'limit')::int, 50), 1), 200);
  v_offset INTEGER := GREATEST(COALESCE((p_args->>'offset')::int, 0), 0);
  v_policy JSONB;
  v_result JSONB;
BEGIN
  IF v_own OR v_client_id IS NOT NULL THEN
    v_client := public.client_api_keys_client_v1(v_client_id, 'api_gateway.read');
    v_org := v_client.organization_id;
  ELSE
    IF public.is_platform_user() THEN
      v_org := NULLIF(p_args->>'organization_id', '')::uuid;
    END IF;
    IF v_org IS NULL OR COALESCE(public.current_user_scope_type(), '') NOT IN ('tenant', 'platform')
       OR NOT public.user_has_capability_v1('api_gateway.read', 'tenant', v_org) THEN
      RAISE EXCEPTION 'client_api_keys:not_allowed' USING ERRCODE = '42501';
    END IF;
  END IF;
  v_policy := public.client_api_keys_policy_v1(v_org, v_client.id);

  WITH found AS (
    SELECT k.created_at, public.client_api_keys_json_v1(k) AS item FROM public.client_api_keys k
     WHERE k.organization_id = v_org AND (v_client.id IS NULL OR k.client_id = v_client.id)
  ), matching AS (
    SELECT * FROM found WHERE v_state IS NULL OR (v_state = 'working') = (item->>'problem' IS NULL)
  ), page AS (
    SELECT * FROM matching ORDER BY created_at DESC, item->>'id' LIMIT v_limit OFFSET v_offset
  )
  SELECT jsonb_build_object(
    'enabled', v_policy->'enabled' IS NOT DISTINCT FROM 'true'::jsonb,
    'max_active_keys', COALESCE((v_policy->>'max_active_keys')::int, 0),
    'total', (SELECT count(*) FROM matching),
    'items', COALESCE((SELECT jsonb_agg(item ORDER BY created_at DESC, item->>'id') FROM page), '[]'::jsonb)) INTO v_result;

  IF v_own THEN
    -- What the form may offer: only rights this person holds.
    RETURN v_result || jsonb_build_object(
      'rights', (SELECT COALESCE(jsonb_agg(r ORDER BY r), '[]'::jsonb) FROM unnest(ARRAY['shipments.create', 'shipments.read']) r
        WHERE public.client_api_keys_person_may_v1(auth.uid(), v_client.id, r)),
      'senders', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name) ORDER BY s.name, s.id), '[]'::jsonb)
        FROM public.senders s WHERE s.client_id = v_client.id AND s.status = 'active'));
  END IF;
  -- Staff also see where the switch gets its value, and which clients have their own.
  RETURN v_result || jsonb_build_object(
    'own_setting', EXISTS (SELECT 1 FROM public.settings s WHERE s.category = 'client_api_keys_policy'
      AND ((v_client.id IS NOT NULL AND s.scope_type = 'client' AND s.scope_id = v_client.id)
        OR (v_client.id IS NULL AND s.scope_type = 'tenant' AND s.scope_id = v_org))),
    'clients_with_own_setting', (SELECT count(*) FROM public.settings s JOIN public.clients c ON c.id = s.scope_id
      WHERE s.category = 'client_api_keys_policy' AND s.scope_type = 'client' AND c.organization_id = v_org));
END;
$function$;

-- p_args: name, rights, sender_id and end_date (both optional). The answer is the only time the secret is shown.
CREATE FUNCTION public.client_api_keys_create_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients := public.client_api_keys_client_v1(NULLIF(p_args->>'client_id', '')::uuid, NULL);
  v_policy JSONB := public.client_api_keys_policy_v1(v_client.organization_id, v_client.id);
  v_name TEXT := NULLIF(btrim(p_args->>'name'), '');
  v_sender UUID := NULLIF(p_args->>'sender_id', '')::uuid;
  v_rights TEXT[];
  v_expires TIMESTAMPTZ;
  v_new RECORD;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('client_api_keys:' || v_client.id, 0));
  IF v_policy->'enabled' IS DISTINCT FROM 'true'::jsonb THEN
    RAISE EXCEPTION 'client_api_keys:off' USING ERRCODE = '42501';
  END IF;
  IF v_client.status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'client_api_keys:client_inactive' USING ERRCODE = '42501';
  END IF;
  IF v_name IS NULL OR char_length(v_name) > 80 OR v_name ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'client_api_keys:name_invalid' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_args->'rights') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'client_api_keys:rights_invalid' USING ERRCODE = '22023';
  END IF;
  SELECT array_agg(DISTINCT r ORDER BY r) INTO v_rights FROM jsonb_array_elements_text(p_args->'rights') r;
  IF v_rights IS NULL OR NOT COALESCE(v_rights <@ ARRAY['shipments.create', 'shipments.read'], FALSE) THEN
    RAISE EXCEPTION 'client_api_keys:rights_invalid' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_rights) r WHERE NOT public.client_api_keys_person_may_v1(auth.uid(), v_client.id, r)) THEN
    RAISE EXCEPTION 'client_api_keys:right_not_held' USING ERRCODE = '42501';
  END IF;
  IF v_sender IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.senders s WHERE s.id = v_sender AND s.client_id = v_client.id AND s.status = 'active') THEN
    RAISE EXCEPTION 'client_api_keys:sender_not_found' USING ERRCODE = '42501';
  END IF;
  v_expires := public.client_api_keys_end_date_v1(v_client.organization_id, p_args->>'end_date');
  -- A key that was not stopped and has not ended counts, whatever keeps it from working now. Replaced keys end by themselves.
  IF (SELECT count(*) FROM public.client_api_keys k JOIN public.webhook_sources ws ON ws.id = k.source_id AND ws.enabled
       WHERE k.client_id = v_client.id AND k.stopped_at IS NULL AND k.replaced_by IS NULL AND (k.expires_at IS NULL OR k.expires_at > now()))
     >= COALESCE((v_policy->>'max_active_keys')::int, 0) THEN
    RAISE EXCEPTION 'client_api_keys:too_many' USING ERRCODE = '54000';
  END IF;
  IF EXISTS (SELECT 1 FROM public.client_api_keys k JOIN public.webhook_sources ws ON ws.id = k.source_id AND ws.enabled
       WHERE k.client_id = v_client.id AND k.stopped_at IS NULL AND k.replaced_by IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())
         AND lower(ws.name) = lower(v_name)) THEN
    RAISE EXCEPTION 'client_api_keys:name_taken' USING ERRCODE = '23505';
  END IF;

  SELECT * INTO v_new FROM public.client_api_keys_make_v1(v_client, v_name, v_sender, v_rights, v_expires);
  PERFORM public.client_api_keys_log_v1(v_client.organization_id, 'client_api_key', v_new.o_id, 'client_api_keys_create_v1', 'created',
    jsonb_build_object('client_id', v_client.id, 'sender_id', v_sender, 'rights', v_rights, 'expires_at', v_expires));
  RETURN jsonb_build_object('ok', TRUE, 'secret', v_new.o_secret,
    'key', (SELECT public.client_api_keys_json_v1(k) FROM public.client_api_keys k WHERE k.source_id = v_new.o_id));
END;
$function$;

-- p_args: key_id, overlap_hours (0 to 168; 0 stops the old key now), end_date (optional; without it the old end date stays).
CREATE FUNCTION public.client_api_keys_replace_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients := public.client_api_keys_client_v1(NULLIF(p_args->>'client_id', '')::uuid, NULL);
  v_overlap TEXT := COALESCE(p_args->>'overlap_hours', '');
  v_key public.client_api_keys;
  v_source public.webhook_sources;
  v_earlier UUID;
  v_expires TIMESTAMPTZ;
  v_new RECORD;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('client_api_keys:' || v_client.id, 0));
  SELECT * INTO v_key FROM public.client_api_keys k
   WHERE k.source_id = NULLIF(p_args->>'key_id', '')::uuid AND k.client_id = v_client.id AND k.organization_id = v_client.organization_id FOR UPDATE;
  IF v_key.source_id IS NULL THEN
    RAISE EXCEPTION 'client_api_keys:not_found' USING ERRCODE = '42501';
  END IF;
  IF v_overlap !~ '^\d{1,3}$' OR v_overlap::int > 168 THEN
    RAISE EXCEPTION 'client_api_keys:overlap_invalid' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_source FROM public.webhook_sources ws WHERE ws.id = v_key.source_id FOR UPDATE;
  -- The owner may have left: that is a reason to replace the key, so 'owner' passes. The new key belongs to the caller.
  IF v_key.replaced_by IS NOT NULL OR COALESCE(public.client_api_keys_problem_v1(v_key), 'owner') <> 'owner' THEN
    RAISE EXCEPTION 'client_api_keys:not_replaceable' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_key.rights) r WHERE NOT public.client_api_keys_person_may_v1(auth.uid(), v_client.id, r)) THEN
    RAISE EXCEPTION 'client_api_keys:right_not_held' USING ERRCODE = '42501';
  END IF;
  v_expires := COALESCE(public.client_api_keys_end_date_v1(v_client.organization_id, p_args->>'end_date'), v_key.expires_at);

  -- At most one old key stays in use: the one before this ends now.
  FOR v_earlier IN SELECT k.source_id FROM public.client_api_keys k WHERE k.replaced_by = v_key.source_id AND k.stopped_at IS NULL LOOP
    PERFORM public.client_api_keys_end_v1(v_earlier);
  END LOOP;
  SELECT * INTO v_new FROM public.client_api_keys_make_v1(v_client, v_source.name, v_source.sender_id, v_key.rights, v_expires);
  UPDATE public.client_api_keys
     SET replaced_by = v_new.o_id, expires_at = LEAST(expires_at, clock_timestamp() + make_interval(hours => v_overlap::int))
   WHERE source_id = v_key.source_id;
  IF v_overlap::int = 0 THEN
    PERFORM public.client_api_keys_end_v1(v_key.source_id);
  END IF;
  PERFORM public.client_api_keys_log_v1(v_client.organization_id, 'client_api_key', v_new.o_id, 'client_api_keys_replace_v1', 'replaced',
    jsonb_build_object('client_id', v_client.id, 'old_key_id', v_key.source_id, 'overlap_hours', v_overlap::int, 'expires_at', v_expires));
  RETURN jsonb_build_object('ok', TRUE, 'secret', v_new.o_secret,
    'key', (SELECT public.client_api_keys_json_v1(k) FROM public.client_api_keys k WHERE k.source_id = v_new.o_id));
END;
$function$;

-- p_args: key_id, reason (optional). For the client administrator and for staff with api_gateway.write.
CREATE FUNCTION public.client_api_keys_stop_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_id UUID := NULLIF(p_args->>'key_id', '')::uuid;
  v_reason TEXT := NULLIF(btrim(p_args->>'reason'), '');
  v_client public.clients;
  v_key public.client_api_keys;
  v_done BOOLEAN;
BEGIN
  -- A key of someone else reads the same as one that does not exist.
  SELECT * INTO v_client FROM public.client_api_keys_client_v1(
    COALESCE((SELECT k.client_id FROM public.client_api_keys k WHERE k.source_id = v_id), '00000000-0000-0000-0000-000000000000'), 'api_gateway.write');
  IF char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'client_api_keys:reason_too_long' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('client_api_keys:' || v_client.id, 0));
  SELECT * INTO v_key FROM public.client_api_keys k WHERE k.source_id = v_id FOR UPDATE;
  v_done := v_key.stopped_at IS NOT NULL;
  IF NOT v_done THEN
    PERFORM public.client_api_keys_end_v1(v_id);
    PERFORM public.client_api_keys_log_v1(v_client.organization_id, 'client_api_key', v_id, 'client_api_keys_stop_v1', 'stopped',
      jsonb_build_object('client_id', v_client.id), v_reason);
  END IF;
  RETURN jsonb_build_object('ok', TRUE, 'idempotent_no_op', v_done,
    'key', (SELECT public.client_api_keys_json_v1(k) FROM public.client_api_keys k WHERE k.source_id = v_id));
END;
$function$;

-- p_args: enabled (true, false, or null for a client to follow the organization), client_id (without it, the organization),
-- organization_id (platform accounts only). Turning it off stops every key that follows it from the next request.
CREATE FUNCTION public.client_api_keys_switch_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_client_id UUID := NULLIF(p_args->>'client_id', '')::uuid;
  v_enabled JSONB := COALESCE(p_args->'enabled', '"missing"'::jsonb);
  v_before JSONB;
BEGIN
  IF COALESCE(public.current_user_scope_type(), '') NOT IN ('tenant', 'platform') THEN
    RAISE EXCEPTION 'client_api_keys:not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_client_id IS NOT NULL THEN
    v_org := (public.client_api_keys_client_v1(v_client_id, 'api_gateway.write')).organization_id;
  ELSE
    IF public.is_platform_user() THEN
      v_org := NULLIF(p_args->>'organization_id', '')::uuid;
    END IF;
    IF v_org IS NULL OR NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = v_org)
       OR NOT public.user_has_capability_v1('api_gateway.write', 'tenant', v_org) THEN
      RAISE EXCEPTION 'client_api_keys:not_allowed' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF jsonb_typeof(v_enabled) NOT IN ('boolean', 'null') OR (jsonb_typeof(v_enabled) = 'null' AND v_client_id IS NULL) THEN
    RAISE EXCEPTION 'client_api_keys:switch_invalid' USING ERRCODE = '22023';
  END IF;

  v_before := public.client_api_keys_policy_v1(v_org, v_client_id);
  IF jsonb_typeof(v_enabled) = 'null' THEN
    PERFORM public.remove_settings_override_v1(jsonb_build_object('category', 'client_api_keys_policy', 'scope_type', 'client',
      'scope_id', v_client_id, 'reason', 'Follow the organization'));
  ELSE
    PERFORM public.upsert_settings_value_v1('client_api_keys_policy', CASE WHEN v_client_id IS NULL THEN 'tenant' ELSE 'client' END,
      COALESCE(v_client_id, v_org), '{"version":1,"max_active_keys":5}'::jsonb || v_before || jsonb_build_object('enabled', v_enabled),
      'user:' || auth.uid()::text, 1, 'Client API keys switched in Console');
  END IF;
  PERFORM public.client_api_keys_log_v1(v_org, CASE WHEN v_client_id IS NULL THEN 'organization' ELSE 'client' END, COALESCE(v_client_id, v_org),
    'client_api_keys_switch_v1', CASE v_enabled WHEN 'true'::jsonb THEN 'on' WHEN 'false'::jsonb THEN 'off' ELSE 'follows_organization' END,
    jsonb_build_object('client_id', v_client_id, 'previous_enabled', v_before->'enabled'));
  RETURN jsonb_build_object('ok', TRUE, 'enabled', public.client_api_keys_policy_v1(v_org, v_client_id)->'enabled' IS NOT DISTINCT FROM 'true'::jsonb);
END;
$function$;

-------------------------------------------------------------------------------
-- 5) The gateway.
-------------------------------------------------------------------------------

-- NULL when the token is not a client key. Every unusable key gets the same 401, whatever the reason.
CREATE FUNCTION public.client_api_gateway_intake_v1(p_token TEXT, p_method TEXT, p_path TEXT, p_headers JSONB, p_body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_key public.client_api_keys;
  v_source public.webhook_sources;
  v_corr UUID := COALESCE(public.mapping_studio_try_uuid_v1(COALESCE(NULLIF(p_headers->>'x-correlation-id', ''), NULLIF(p_headers->>'x-request-id', ''))),
    public.current_correlation_id(), gen_random_uuid());
  v_method TEXT := upper(COALESCE(p_method, ''));
  v_path TEXT := public.normalize_api_path(p_path);
  v_right TEXT;
  v_reference TEXT;
  v_status INTEGER;
  v_error TEXT;
  v_answer JSONB;
  v_created JSONB;
  v_shipment public.shipments;
  v_body JSONB := COALESCE(p_body, '{}'::jsonb);
  v_sender TEXT;
  v_claims TEXT := COALESCE(current_setting('request.jwt.claims', TRUE), '');
  v_claim_sub TEXT := COALESCE(current_setting('request.jwt.claim.sub', TRUE), '');
  v_claim_role TEXT := COALESCE(current_setting('request.jwt.claim.role', TRUE), '');
BEGIN
  IF p_token IS NULL OR p_token !~ '^mxk_[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;
  SELECT ws.* INTO v_source FROM public.webhook_sources ws
   WHERE ws.auth_token_digest = encode(extensions.digest(p_token, 'sha256'), 'hex') AND ws.managed_by = 'client_api_key';
  SELECT k.* INTO v_key FROM public.client_api_keys k WHERE k.source_id = v_source.id;
  IF v_key.source_id IS NULL OR public.client_api_keys_problem_v1(v_key) IS NOT NULL
     -- An address ends up in logs and history, so a key is accepted only from a header.
     OR p_headers->>'x-masarx-auth-source' IN ('path', 'query') THEN
    RETURN jsonb_build_object('action', 'error', 'status', 401, 'body', jsonb_build_object('error', 'invalid_token'), 'correlation_id', v_corr);
  END IF;

  v_answer := public.consume_webhook_source_rate_limit_v1(v_source.id, 'api_gateway_intake', 'api_gateway', v_corr,
    jsonb_build_object('method', left(v_method, 10), 'client_api_key', TRUE));
  IF v_answer IS NOT NULL THEN
    RETURN v_answer || jsonb_build_object('action', 'error', 'correlation_id', v_corr);
  END IF;
  UPDATE public.client_api_keys k SET last_used_at = clock_timestamp()
   WHERE k.source_id = v_source.id AND (k.last_used_at IS NULL OR k.last_used_at < clock_timestamp() - interval '1 minute');

  IF v_path = '/api/v1/shipments' AND v_method = 'POST' THEN
    v_right := 'shipments.create';
  ELSIF v_path ~ '^/api/v1/shipments/[^/]+$' AND v_method = 'GET' THEN
    v_right := 'shipments.read';
  ELSE
    RETURN jsonb_build_object('action', 'error', 'status', 404, 'body', jsonb_build_object('error', 'route_not_found'), 'correlation_id', v_corr);
  END IF;
  IF NOT v_right = ANY (v_key.rights) OR NOT public.client_api_keys_person_may_v1(v_key.owner_user_id, v_key.client_id, v_right) THEN
    RETURN jsonb_build_object('action', 'error', 'status', 403, 'body', jsonb_build_object('error', 'right_not_held', 'right', v_right), 'correlation_id', v_corr);
  END IF;

  IF v_right = 'shipments.read' THEN
    BEGIN
      SELECT NULLIF(btrim(convert_from(decode(string_agg(COALESCE(m[1], encode(convert_to(m[2], 'UTF8'), 'hex')), '' ORDER BY ord), 'hex'), 'UTF8')), '')
        INTO v_reference
        FROM regexp_matches(split_part(v_path, '/', 5), '%([0-9A-Fa-f]{2})|(.)', 'gs') WITH ORDINALITY AS part(m, ord);
    EXCEPTION WHEN character_not_in_repertoire OR untranslatable_character THEN
      v_reference := NULL;
    END;
    SELECT s.* INTO v_shipment FROM public.shipments s
     WHERE s.organization_id = v_key.organization_id AND s.client_id = v_key.client_id
       AND (v_source.sender_id IS NULL OR s.sender_id = v_source.sender_id)
       AND (s.tracking_upper = upper(v_reference) OR s.client_reference_upper = upper(v_reference))
     ORDER BY (s.tracking_upper = upper(v_reference)) DESC, s.created_at DESC LIMIT 1;
    IF v_shipment.id IS NULL THEN
      RETURN jsonb_build_object('action', 'error', 'status', 404, 'body', jsonb_build_object('error', 'shipment_not_found'), 'correlation_id', v_corr);
    END IF;
    v_status := 200;
  ELSE
    -- Only the fields named here are read, so a caller learns about a misspelt or unsupported one.
    IF jsonb_typeof(v_body) <> 'object' THEN
      v_error := 'body_invalid';
    ELSE
      SELECT f INTO v_error FROM jsonb_object_keys(v_body) f
       WHERE f NOT IN ('client_reference_number', 'recipient', 'destination_address', 'cod', 'service_type', 'service_offering_id', 'sender_id') LIMIT 1;
      v_error := CASE WHEN v_error IS NOT NULL THEN 'field_not_supported'
        -- The reference makes a repeated request safe.
        WHEN jsonb_typeof(v_body->'client_reference_number') IS DISTINCT FROM 'string' OR btrim(v_body->>'client_reference_number') = '' THEN 'client_reference_number_required'
        WHEN length(v_body->>'client_reference_number') > 120 OR length(v_body::text) > 16384 THEN 'shipment_create_input_too_long'
        WHEN COALESCE(jsonb_typeof(v_body->'recipient'), 'null') = 'null' THEN 'recipient_required'
        WHEN COALESCE(jsonb_typeof(v_body->'destination_address'), 'null') = 'null' THEN 'destination_address_required'
        WHEN NULLIF(v_body->>'sender_id', '') IS NOT NULL AND public.mapping_studio_try_uuid_v1(v_body->>'sender_id') IS NULL THEN 'sender_not_found' END;
    END IF;
    IF v_error IS NOT NULL THEN
      RETURN jsonb_build_object('action', 'error', 'status', 422, 'body', jsonb_build_object('error', v_error), 'correlation_id', v_corr);
    END IF;
    v_reference := btrim(v_body->>'client_reference_number');
    v_sender := COALESCE(NULLIF(v_body->>'sender_id', ''), v_source.sender_id::text);
    IF (v_source.sender_id IS NOT NULL AND v_sender::uuid <> v_source.sender_id)
       OR (v_sender IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM public.senders s WHERE s.id = v_sender::uuid AND s.client_id = v_key.client_id AND s.status = 'active')) THEN
      RETURN jsonb_build_object('action', 'error', 'status', 403, 'body', jsonb_build_object('error', 'sender_not_allowed'), 'correlation_id', v_corr);
    END IF;

    -- The same lock and lookup as the create function. They are repeated because that function skips them for a caller
    -- it takes for a server job, which the gateway is on some deployments.
    PERFORM pg_advisory_xact_lock(hashtextextended('shipment_create_reference:' || v_key.client_id::text || ':' || upper(v_reference), 0));
    SELECT s.* INTO v_shipment FROM public.find_shipment_by_client_reference_v1(v_key.client_id, v_reference) f
      JOIN public.shipments s ON s.id = f.shipment_id AND s.client_id = v_key.client_id;
    IF v_shipment.id IS NOT NULL THEN
      IF v_shipment.sender_id IS DISTINCT FROM v_sender::uuid THEN
        RETURN jsonb_build_object('action', 'error', 'status', 409, 'body', jsonb_build_object('error', 'client_reference_in_use'), 'correlation_id', v_corr);
      END IF;
      v_status := 200;
    ELSE
      BEGIN
        -- Runs as the key's owner, so every check on that person applies here too.
        PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_key.owner_user_id, 'role', 'authenticated')::text, TRUE),
          set_config('request.jwt.claim.sub', v_key.owner_user_id::text, TRUE), set_config('request.jwt.claim.role', 'authenticated', TRUE);
        v_created := public.ui_create_shipment_v1(
          p_client_id := v_key.client_id, p_sender_id := v_sender::uuid, p_service_type := v_body->>'service_type',
          p_client_reference_number := v_reference,
          p_metadata := jsonb_strip_nulls(jsonb_build_object('recipient', v_body->'recipient', 'destination_address', v_body->'destination_address',
            'cod', v_body->'cod', 'service_offering_id', v_body->'service_offering_id')));
        SELECT s.* INTO v_shipment FROM public.shipments s
         WHERE s.id = (v_created->>'shipment_id')::uuid AND s.client_id = v_key.client_id AND s.organization_id = v_key.organization_id;
        IF v_shipment.id IS NULL THEN
          RAISE EXCEPTION 'shipment_not_created' USING ERRCODE = '22023';
        END IF;
        PERFORM public.client_api_keys_log_v1(v_key.organization_id, 'shipment', v_shipment.id, 'client_api_gateway_intake_v1', 'shipment_created',
          jsonb_build_object('client_id', v_key.client_id, 'client_api_key_id', v_source.id));
      EXCEPTION WHEN insufficient_privilege OR unique_violation OR data_exception OR integrity_constraint_violation OR raise_exception THEN
        -- Rolled back to before the attempt, the borrowed identity included. Only short codes leave the server.
        RETURN jsonb_build_object('action', 'error',
          'status', CASE WHEN SQLSTATE = '42501' THEN 403 WHEN SQLSTATE = '23505' THEN 409 ELSE 422 END,
          'body', jsonb_build_object('error', CASE WHEN SQLERRM ~ '^[a-z][a-z0-9_]{2,60}$' THEN SQLERRM ELSE 'shipment_refused' END), 'correlation_id', v_corr);
      END;
      PERFORM set_config('request.jwt.claims', v_claims, TRUE), set_config('request.jwt.claim.sub', v_claim_sub, TRUE),
        set_config('request.jwt.claim.role', v_claim_role, TRUE);
      v_status := 201;
    END IF;
  END IF;

  RETURN jsonb_build_object('action', 'respond', 'status', v_status, 'correlation_id', v_corr, 'body', jsonb_build_object('shipment', jsonb_build_object(
    'id', v_shipment.id, 'tracking_number', v_shipment.tracking_number, 'client_reference_number', v_shipment.client_reference_number,
    'status', v_shipment.status, 'status_updated_at', v_shipment.status_updated_at, 'created_at', v_shipment.created_at)));
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_gateway_intake_v1(TEXT, TEXT, TEXT, JSONB, JSONB) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.workflow_intake_api_gateway_v1(p_token text, p_method text, p_path text, p_query_string text DEFAULT NULL::text, p_headers jsonb DEFAULT '{}'::jsonb, p_body jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_source RECORD;
  v_route_resolution JSONB;
  v_route public.api_routes%ROWTYPE;
  v_route_intent TEXT;
  v_source_binding_ok BOOLEAN;
  v_mapping JSONB;
  v_mapped_body JSONB;
  v_original_safe_body JSONB;
  v_result JSONB;
  v_request_id UUID;
  v_outbound_id UUID;
  v_workflow_run_id UUID;
  v_mapping_lineage JSONB;
  v_settings_resolution_id UUID;
  v_auth_fields JSONB;
  v_correlation_id UUID;
  v_rate_limited JSONB;
BEGIN
  IF p_token IS NULL OR btrim(p_token) = '' THEN
    RETURN jsonb_build_object('action', 'error', 'status', 401, 'body', jsonb_build_object('error', 'missing_token'));
  END IF;

  -- A client's own key is answered here and never reaches a provider route.
  v_result := public.client_api_gateway_intake_v1(p_token, p_method, p_path, p_headers, p_body);
  IF v_result IS NOT NULL THEN
    RETURN v_result;
  END IF;

  SELECT token_source.*
  INTO v_source
  FROM public.get_webhook_source_by_token(p_token) token_source
  LIMIT 1;

  IF v_source.id IS NULL OR COALESCE(v_source.enabled, FALSE) IS FALSE THEN
    RETURN jsonb_build_object('action', 'error', 'status', 401, 'body', jsonb_build_object('error', 'invalid_token'));
  END IF;

  -- Limit before any other write, so a rejected request leaves no log rows.
  v_correlation_id := COALESCE(
    public.mapping_studio_try_uuid_v1(
      COALESCE(NULLIF(p_headers->>'x-correlation-id', ''), NULLIF(p_headers->>'x-request-id', ''))
    ),
    public.current_correlation_id(),
    gen_random_uuid()
  );
  v_rate_limited := public.consume_webhook_source_rate_limit_v1(
    v_source.id,
    'api_gateway_intake',
    'api_gateway',
    v_correlation_id,
    jsonb_build_object('method', upper(COALESCE(p_method, '')), 'path', public.normalize_api_path(p_path))
  );
  IF v_rate_limited IS NOT NULL THEN
    RETURN v_rate_limited || jsonb_build_object('action', 'error', 'correlation_id', v_correlation_id);
  END IF;

  v_route_resolution := public.resolve_api_route_v1(
    upper(COALESCE(p_method, '')),
    public.normalize_api_path(p_path),
    v_source.organization_id,
    v_source.client_id,
    v_source.sender_id,
    v_source.id
  );
  IF COALESCE((v_route_resolution->>'found')::BOOLEAN, FALSE) IS FALSE THEN
    RETURN public.workflow_intake_api_gateway_base_v1(
      p_token, p_method, p_path, p_query_string, p_headers, p_body
    );
  END IF;

  v_settings_resolution_id := public.mapping_studio_try_uuid_v1(
    v_route_resolution->>'settings_resolution_id'
  );
  SELECT * INTO v_route
  FROM public.api_routes
  WHERE id = public.mapping_studio_try_uuid_v1(v_route_resolution->>'route_id');

  IF v_route.id IS NULL THEN
    RETURN public.workflow_intake_api_gateway_base_v1(
      p_token, p_method, p_path, p_query_string, p_headers, p_body
    );
  END IF;

  v_route_intent := public.api_gateway_route_canonical_intent_v1(COALESCE(v_route.policy, '{}'::jsonb));
  IF v_route_intent IN ('shipment.create', 'shipment.update', 'shipment.delete', 'shipment.reschedule')
     OR v_route_intent LIKE 'update.%' THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.senders s
      JOIN public.clients c ON c.id = s.client_id
      WHERE s.id = v_source.sender_id
        AND c.id = v_source.client_id
        AND c.organization_id = v_source.organization_id
        AND COALESCE(s.status, 'active') = 'active'
        AND COALESCE(c.status, 'active') = 'active'
    ) INTO v_source_binding_ok;

    IF COALESCE(v_source_binding_ok, FALSE) IS FALSE THEN
      RETURN public.api_gateway_reject_before_dispatch_v1(
        v_source.organization_id,
        v_source.client_id,
        v_source.sender_id,
        v_source.id,
        0, -- already counted above
        v_route,
        v_settings_resolution_id,
        p_method,
        public.normalize_api_path(p_path),
        p_query_string,
        p_headers,
        p_body,
        400,
        'api_gateway_source_missing_sender_client',
        'api_gateway_source_sender_client_checked',
        jsonb_strip_nulls(jsonb_build_object(
          'method', upper(COALESCE(p_method, '')),
          'path', public.normalize_api_path(p_path),
          'route_id', v_route.id,
          'route_name', v_route.route_name,
          'canonical_intent', v_route_intent,
          'source_id', v_source.id,
          'sender_id', v_source.sender_id,
          'client_id', v_source.client_id
        )),
        'API Gateway shipment mutation source must be bound to an active sender/client before dispatch.'
      );
    END IF;
  END IF;

  v_mapping := public.api_gateway_apply_request_mapping_v1(
    v_route,
    v_source.organization_id,
    v_source.client_id,
    v_source.sender_id,
    v_source.id,
    p_body
  );
  IF COALESCE((v_mapping->>'ok')::BOOLEAN, FALSE) IS FALSE THEN
    RETURN public.api_gateway_reject_before_dispatch_v1(
      v_source.organization_id,
      v_source.client_id,
      v_source.sender_id,
      v_source.id,
      0, -- already counted above
      v_route,
      v_settings_resolution_id,
      p_method,
      public.normalize_api_path(p_path),
      p_query_string,
      p_headers,
      p_body,
      422,
      COALESCE(v_mapping->>'error', 'api_gateway_request_mapping_failed'),
      'api_gateway_request_mapping',
      jsonb_strip_nulls(jsonb_build_object(
        'route_id', v_route.id,
        'route_name', v_route.route_name,
        'mapping', COALESCE(v_mapping->'mapping', '{}'::jsonb),
        'error', v_mapping->>'error'
      )),
      'API Gateway request mapping failed closed before provider dispatch.'
    );
  END IF;

  IF COALESCE((v_mapping->>'mapped')::BOOLEAN, FALSE) IS FALSE THEN
    RETURN public.workflow_intake_api_gateway_base_v1(
      p_token, p_method, p_path, p_query_string, p_headers, p_body
    );
  END IF;

  v_mapped_body := COALESCE(v_mapping->'payload', '{}'::jsonb);
  v_result := public.workflow_intake_api_gateway_base_v1(
    p_token, p_method, p_path, p_query_string, p_headers, v_mapped_body
  );

  v_request_id := public.mapping_studio_try_uuid_v1(v_result->>'api_gateway_request_id');
  IF v_request_id IS NULL THEN
    RETURN v_result;
  END IF;

  v_original_safe_body := COALESCE(p_body, '{}'::jsonb);
  v_auth_fields := COALESCE(v_route.policy #> '{auth,fields}', '{}'::jsonb);
  IF COALESCE(v_route.policy #>> '{auth,mode}', '') = 'body_fields'
     AND jsonb_typeof(v_original_safe_body) = 'object'
     AND jsonb_typeof(v_auth_fields) = 'object' THEN
    SELECT COALESCE(jsonb_object_agg(entry.key, entry.value), '{}'::jsonb)
    INTO v_original_safe_body
    FROM jsonb_each(v_original_safe_body) entry
    WHERE entry.key NOT IN (SELECT key FROM jsonb_each_text(v_auth_fields));
  END IF;
  v_original_safe_body := public.redact_sensitive_json(v_original_safe_body);
  v_mapping_lineage := COALESCE(v_mapping->'mapping', '{}'::jsonb);
  UPDATE public.api_gateway_requests
  SET request_body = v_original_safe_body,
      updated_at = now()
  WHERE id = v_request_id;

  PERFORM public.log_decision(
    p_organization_id := v_source.organization_id,
    p_decision_category := 'transformation',
    p_resource_type := 'api_gateway_request',
    p_resource_id := v_request_id,
    p_decision_point := 'api_gateway_request_mapping',
    p_decision_outcome := 'applied',
    p_performed_by_system := 'api_gateway',
    p_correlation_id := public.mapping_studio_try_uuid_v1(v_result->>'correlation_id'),
    p_decision_inputs := jsonb_build_object(
      'route_id', v_route.id,
      'route_name', v_route.route_name,
      'mapping', v_mapping_lineage
    ),
    p_decision_reason := 'API Gateway request mapping applied before workflow/provider dispatch.',
    p_settings_resolution_id := v_settings_resolution_id
  );

  v_outbound_id := public.mapping_studio_try_uuid_v1(v_result->>'outbound_call_id');
  IF v_outbound_id IS NOT NULL THEN
    UPDATE public.outbound_calls
    SET context = public.deep_merge_jsonb(
          COALESCE(context, '{}'::jsonb),
          jsonb_build_object(
            'api_gateway_request_mapping', v_mapping_lineage,
            'api_gateway_request_mapping_applied', TRUE
          )
        )
    WHERE id = v_outbound_id;
  END IF;

  v_workflow_run_id := public.mapping_studio_try_uuid_v1(v_result->>'workflow_run_id');
  IF v_workflow_run_id IS NOT NULL THEN
    UPDATE public.workflow_runs
    SET context = public.deep_merge_jsonb(
          COALESCE(context, '{}'::jsonb),
          jsonb_build_object(
            'payload', public.redact_sensitive_json(v_mapped_body),
            'transformed_payload', public.redact_sensitive_json(v_mapped_body),
            'api_gateway', jsonb_build_object(
              'api_gateway_request_mapping', v_mapping_lineage,
              'api_gateway_request_mapping_applied', TRUE
            )
          )
        ),
        updated_at = now()
    WHERE id = v_workflow_run_id;
  END IF;

  RETURN v_result;
END;
$function$
;
REVOKE ALL ON FUNCTION public.workflow_intake_api_gateway_v1(TEXT, TEXT, TEXT, TEXT, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_intake_api_gateway_v1(TEXT, TEXT, TEXT, TEXT, JSONB, JSONB) TO service_role, edge_api_gateway_role;

CREATE OR REPLACE FUNCTION public.get_webhook_source_by_token(p_token text)
 RETURNS TABLE(id uuid, source_identifier text, provider_type text, organization_id uuid, sender_id uuid, client_id uuid, enabled boolean, mapping_config_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
#variable_conflict use_column
DECLARE
  v_digest TEXT;
  v_source_id UUID;
BEGIN
  IF p_token IS NOT NULL THEN
    v_digest := encode(extensions.digest(p_token, 'sha256'), 'hex');

    SELECT ws.id
      INTO v_source_id
      FROM public.webhook_sources ws
     WHERE ws.auth_token_digest = v_digest
     ORDER BY ws.created_at DESC, ws.id DESC
     LIMIT 1;

    IF v_source_id IS NULL THEN
      -- Only rows issued before digests existed still need bcrypt.
      SELECT ws.id
        INTO v_source_id
        FROM public.webhook_sources ws
       WHERE ws.auth_token_digest IS NULL
         AND extensions.crypt(p_token, ws.auth_token_hash) = ws.auth_token_hash
       ORDER BY ws.created_at DESC, ws.id DESC
       LIMIT 1;

      IF v_source_id IS NULL THEN
        RETURN;
      END IF;

      -- Skip rows that another request holds, archived rows (immutable) and rows
      -- that the deferred mapping check would reject: storing the digest must
      -- never fail or delay an authenticated request.
      IF current_setting('transaction_read_only') = 'off' THEN
        UPDATE public.webhook_sources target
           SET auth_token_digest = v_digest
         WHERE target.id = (
           SELECT ws.id
             FROM public.webhook_sources ws
             JOIN public.mapping_configs mc ON mc.id = ws.mapping_config_id
            WHERE ws.id = v_source_id
              AND ws.auth_token_digest IS NULL
              AND NOT public.webhook_source_metadata_is_archived_v1(ws.managed_metadata)
              AND (mc.organization_id IS NULL OR mc.organization_id = ws.organization_id)
              FOR UPDATE OF ws SKIP LOCKED
         );
      END IF;
    END IF;
  END IF;

  RETURN QUERY
  SELECT
      ws.id,
      ws.source_identifier,
      ws.provider_type,
      ws.organization_id,
      ws.sender_id,
      s.client_id,
      -- A client key works only through client_api_gateway_intake_v1, which checks its owner, rights and end date.
      ws.enabled AND ws.managed_by <> 'client_api_key' AND public.organization_access_open_v1(ws.organization_id),
      ws.mapping_config_id
  FROM public.webhook_sources ws
  LEFT JOIN public.senders s ON s.id = ws.sender_id
  WHERE p_token IS NULL OR ws.id = v_source_id
  ORDER BY ws.created_at DESC, ws.id DESC
  LIMIT CASE WHEN p_token IS NULL THEN 10 ELSE 1 END;
END;
$function$
;
REVOKE ALL ON FUNCTION public.get_webhook_source_by_token(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_webhook_source_by_token(TEXT) TO service_role, edge_webhook_role;

CREATE OR REPLACE FUNCTION public.prevent_archived_webhook_source_mutation_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_bypass BOOLEAN := COALESCE(current_setting('app.webhook_source_archive_bypass', true), '') = 'on';
BEGIN
  -- The secret, client and sender of a client key never change, and a stopped key stays stopped.
  IF 'client_api_key' IN (OLD.managed_by, NEW.managed_by) AND (
    (NEW.managed_by, NEW.auth_token_hash, NEW.auth_token_digest, NEW.organization_id, NEW.sender_id, NEW.name, NEW.source_identifier)
      IS DISTINCT FROM
    (OLD.managed_by, OLD.auth_token_hash, OLD.auth_token_digest, OLD.organization_id, OLD.sender_id, OLD.name, OLD.source_identifier)
    OR NEW.auth_token IS NOT NULL OR (NEW.enabled AND NOT OLD.enabled)
  ) THEN
    RAISE EXCEPTION 'client_api_keys:managed_by_client' USING ERRCODE = '42501',
      HINT = 'Stop this key, or let the client replace it.';
  END IF;

  IF v_bypass THEN
    RETURN NEW;
  END IF;

  IF public.webhook_source_metadata_is_archived_v1(COALESCE(OLD.managed_metadata, '{}'::jsonb)) THEN
    RAISE EXCEPTION 'archived webhook source % cannot be mutated; use an explicit restore lifecycle', OLD.id
      USING ERRCODE = '23514';
  END IF;

  IF public.webhook_source_metadata_is_archived_v1(COALESCE(NEW.managed_metadata, '{}'::jsonb)) THEN
    RAISE EXCEPTION 'webhook source archive lifecycle must use ui_archive_webhook_source_v1'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$function$
;
-- A trigger function: the grants it already had, as nobody can call it directly.
GRANT EXECUTE ON FUNCTION public.prevent_archived_webhook_source_mutation_v1() TO anon, authenticated, service_role;

-- Client keys have their own list, so the list of webhook sources leaves them out.
CREATE OR REPLACE VIEW public.v_webhook_source_directory WITH (security_invoker = true) AS
SELECT ws.id,
    ws.organization_id,
    ws.source_identifier,
    ws.name,
    ws.provider_type,
    ws.mapping_config_id,
    ws.rate_limit_per_hour,
    ws.enabled,
    ws.created_at,
    ws.updated_at,
    COALESCE(NULLIF(mc.mapping_config ->> 'label'::text, ''::text), mc.mapping_key) AS mapping_label,
    inbox_agg.last_event_at,
    inbox_agg.last_event_status,
    COALESCE(inbox_agg.event_count_24h, 0::bigint) AS event_count_24h,
    COALESCE(inbox_agg.error_count_24h, 0::bigint) AS error_count_24h,
    ws.enabled = true AND COALESCE(inbox_agg.error_count_24h, 0::bigint) = 0 AS is_healthy,
    COALESCE(inbox_agg.error_count_24h, 0::bigint) > 0 AS has_recent_errors,
        CASE
            WHEN ws.auth_token IS NOT NULL THEN 'stored'::text
            WHEN ws.auth_token_hash IS NOT NULL THEN 'stored'::text
            ELSE NULL::text
        END AS auth_token_masked,
    ws.sender_id,
    snd.client_id,
    snd.name AS sender_label,
    c.name AS client_label,
    COALESCE(source_policy.hmac_enabled, false) AS hmac_enabled,
    source_policy.hmac_header,
    source_policy.hmac_algorithm,
    source_policy.hmac_signature_encoding,
    source_policy.hmac_auth_config_id,
    NULLIF(ws.managed_metadata ->> 'lifecycle'::text, ''::text) AS lifecycle_state,
    NULLIF(ws.managed_metadata ->> 'archived_at'::text, ''::text) AS archived_at,
    NULLIF(ws.managed_metadata ->> 'archived_by'::text, ''::text) AS archived_by,
    NULLIF(ws.managed_metadata ->> 'archive_reason'::text, ''::text) AS archive_reason,
    ws.managed_metadata,
    timestamp_policy.hmac_timestamp_header,
    timestamp_policy.hmac_tolerance_seconds
   FROM webhook_sources ws
     LEFT JOIN mapping_configs mc ON mc.id = ws.mapping_config_id
     LEFT JOIN senders snd ON snd.id = ws.sender_id
     LEFT JOIN clients c ON c.id = snd.client_id
     LEFT JOIN LATERAL webhook_source_directory_policy_summary_v1(ws.id) source_policy(hmac_enabled, hmac_header, hmac_algorithm, hmac_signature_encoding, hmac_auth_config_id) ON true
     LEFT JOIN LATERAL webhook_source_hmac_timestamp_policy_v1(ws.id) timestamp_policy(hmac_timestamp_header, hmac_tolerance_seconds) ON true
     LEFT JOIN LATERAL ( SELECT max(wi.created_at) AS last_event_at,
            ( SELECT wi2.processing_status
                   FROM webhook_inbox wi2
                  WHERE wi2.webhook_source_id = ws.id
                  ORDER BY wi2.created_at DESC
                 LIMIT 1) AS last_event_status,
            count(*) FILTER (WHERE wi.created_at > (now() - '24:00:00'::interval)) AS event_count_24h,
            count(*) FILTER (WHERE wi.created_at > (now() - '24:00:00'::interval) AND (wi.processing_status = ANY (ARRAY['failed'::text, 'dead_letter'::text]))) AS error_count_24h
           FROM webhook_inbox wi
          WHERE wi.webhook_source_id = ws.id) inbox_agg ON true
  WHERE ws.managed_by <> 'client_api_key';

-- Staff may still invite a client administrator, who now also manages the client's keys. Only that right is added.
CREATE OR REPLACE FUNCTION public.tenant_user_invite_assert_role_subset_v1(p_actor users, p_organization_id uuid, p_user_type text, p_role_key text, p_role_id uuid, p_template_id uuid, p_scope_type text, p_scope_id uuid, p_target_user_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope_type TEXT := CASE WHEN p_scope_type = 'platform' THEN 'global' ELSE p_scope_type END;
  v_scope_id UUID := CASE WHEN p_scope_type = 'tenant' THEN p_organization_id ELSE p_scope_id END;
  v_target_org_id UUID := p_organization_id;
  v_target_client_id UUID;
  v_policy JSONB;
  v_own_policy JSONB;
  v_role_keys TEXT[];
  v_actor_caps TEXT[];
  v_pattern TEXT;
  v_expanded TEXT[];
  v_cap TEXT;
BEGIN
  IF p_actor.access_scope_type IS DISTINCT FROM 'platform' AND (
    p_scope_type = 'platform'
    OR EXISTS (SELECT 1 FROM public.rbac_roles r WHERE r.id = p_role_id
      AND r.metadata->>'scope_type' IN ('platform', 'global'))
    OR EXISTS (SELECT 1 FROM public.rbac_role_templates t WHERE t.id = p_template_id
      AND t.metadata->>'scope_type' IN ('platform', 'global'))
    OR EXISTS (SELECT 1 FROM public.lookup_values lv
      JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
      WHERE ld.category = 'user_type' AND lv.value = p_user_type AND lv.status = 'active'
        AND lv.metadata->>'default_scope_type' = 'platform')
  ) THEN
    RAISE EXCEPTION 'tenant_user_invite:role_outside_tenant' USING ERRCODE = '42501';
  END IF;

  IF p_scope_type = 'client' THEN
    SELECT c.organization_id, c.id INTO v_target_org_id, v_target_client_id
    FROM public.clients c WHERE c.id = p_scope_id;
  ELSIF p_scope_type = 'sender' THEN
    SELECT c.organization_id, c.id INTO v_target_org_id, v_target_client_id
    FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE s.id = p_scope_id;
  ELSIF p_scope_type IS NULL OR p_scope_type NOT IN ('tenant', 'platform') OR p_scope_id IS NOT NULL THEN
    RAISE EXCEPTION 'tenant_user_invite:scope_outside_tenant' USING ERRCODE = '42501';
  END IF;

  IF v_target_org_id IS NULL OR v_target_org_id IS DISTINCT FROM p_organization_id
    OR NOT COALESCE(CASE p_actor.access_scope_type
      WHEN 'platform' THEN TRUE
      WHEN 'tenant' THEN v_target_org_id = p_actor.organization_id
      WHEN 'client' THEN v_target_org_id = p_actor.organization_id AND v_target_client_id = p_actor.access_scope_id
      WHEN 'sender' THEN v_target_org_id = p_actor.organization_id
        AND p_scope_type = 'sender' AND p_scope_id = p_actor.access_scope_id
      ELSE FALSE END, FALSE) THEN
    RAISE EXCEPTION 'tenant_user_invite:scope_outside_tenant' USING ERRCODE = '42501';
  END IF;

  SELECT policy INTO v_policy FROM public.resolve_access_control_policy_v1(v_scope_type, v_scope_id, FALSE) LIMIT 1;
  v_role_keys := public.resolve_role_keys_v1(v_policy,
    COALESCE(p_target_user_id, '00000000-0000-0000-0000-000000000000'::uuid), p_user_type);
  IF v_policy IS NULL OR COALESCE(cardinality(v_role_keys), 0) = 0 OR EXISTS (
    SELECT 1 FROM unnest(v_role_keys) k WHERE NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_policy->'roles') r WHERE r->>'key' = k)) THEN
    RAISE EXCEPTION 'tenant_user_invite:unknown_capability_role' USING ERRCODE = '42501';
  END IF;
  -- What an operator took away from a client also counts when the new person works for one of its senders.
  IF p_actor.access_scope_type IN ('client', 'sender') THEN
    SELECT policy INTO v_own_policy
      FROM public.resolve_access_control_policy_v1(p_actor.access_scope_type, p_actor.access_scope_id, FALSE) LIMIT 1;
  END IF;
  v_actor_caps := public.resolve_capabilities_v1(v_policy,
    public.resolve_role_keys_v1(v_policy, p_actor.id, p_actor.user_type));
  -- User types and RBAC roles can each contribute capabilities.
  FOR v_pattern IN SELECT unnest(public.resolve_capabilities_v1(v_policy, v_role_keys || ARRAY[p_role_key])) LOOP
    IF v_pattern IS NULL OR v_pattern = '' OR v_pattern = '*' THEN
      RAISE EXCEPTION 'tenant_user_invite:capability_escalation' USING ERRCODE = '42501';
    END IF;
    IF position('*' IN v_pattern) > 0 THEN
      -- A tenant wildcard needs a covering actor rule AND effective checks over its registered domain.
      IF right(v_pattern, 2) <> '.*' OR NOT EXISTS (
        SELECT 1 FROM unnest(v_actor_caps) rule WHERE public.capability_key_match(v_pattern, rule)) THEN
        RAISE EXCEPTION 'tenant_user_invite:capability_escalation' USING ERRCODE = '42501';
      END IF;
      SELECT array_agg(DISTINCT key) INTO v_expanded FROM (
        SELECT c->>'key' AS key FROM jsonb_array_elements(v_policy->'capabilities') c
        UNION SELECT d->>'capability_key' FROM jsonb_array_elements(COALESCE(v_policy->'denies', '[]')) d
      ) known WHERE key IS NOT NULL AND position('*' IN key) = 0 AND public.capability_key_match(key, v_pattern);
      IF COALESCE(cardinality(v_expanded), 0) = 0 THEN
        RAISE EXCEPTION 'tenant_user_invite:unknown_capability_domain' USING ERRCODE = '42501';
      END IF;
    ELSE
      -- The runtime evaluator resolves individual grants without a registry entry.
      v_expanded := ARRAY[v_pattern];
    END IF;
    FOREACH v_cap IN ARRAY v_expanded LOOP
      -- Self-service rights that work only for a client or sender account are not held by the staff who invite
      -- that account. The scope check above has already confined the account to a client the inviter may reach.
      -- A client or sender account can hold them, so such an inviter needs each one like any other right.
      CONTINUE WHEN p_actor.access_scope_type IN ('platform', 'tenant') AND (
        (p_scope_type IN ('client', 'sender') AND v_cap IN ('shipments.create', 'customer_shipment_changes.request',
          'pickups.request', 'client_statements.read', 'client_invoices.read'))
        OR (p_scope_type = 'client' AND v_cap IN ('client_team.manage', 'client_updates.manage', 'client_api_keys.manage')));
      IF NOT COALESCE((SELECT allowed FROM public.access_eval_capability_v1(
        v_policy, v_cap, v_scope_type, v_scope_id, p_actor.id, p_actor.user_type)), FALSE)
        OR (p_actor.access_scope_type IN ('client', 'sender') AND NOT COALESCE((SELECT allowed
          FROM public.access_eval_capability_v1(v_own_policy, v_cap, p_actor.access_scope_type, p_actor.access_scope_id,
            p_actor.id, p_actor.user_type)), FALSE)) THEN
        RAISE EXCEPTION 'tenant_user_invite:capability_escalation' USING ERRCODE = '42501';
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (
    WITH requested_permissions AS (
      SELECT rp.organization_id, rp.permission_id
      FROM public.rbac_role_permissions rp
      WHERE rp.role_id = p_role_id OR rp.role_id IN (
        SELECT ura.role_id FROM public.rbac_user_role_assignments ura
        JOIN public.rbac_roles r ON r.id = ura.role_id AND r.is_active
        WHERE ura.user_id = p_target_user_id AND ura.revoked_at IS NULL
          AND ura.organization_id = p_organization_id AND r.organization_id = p_organization_id)
      UNION
      SELECT p_organization_id, tp.permission_id
      FROM public.rbac_role_template_permissions tp
      WHERE tp.role_template_id = p_template_id
    )
    SELECT 1 FROM requested_permissions rp
    JOIN public.lookup_values lv ON lv.id = rp.permission_id
    JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
    WHERE rp.organization_id IS DISTINCT FROM p_organization_id
       OR ld.category IS DISTINCT FROM 'rbac_permission'
       OR lv.status IS DISTINCT FROM 'active'
       OR (p_actor.access_scope_type IS DISTINCT FROM 'platform' AND NOT EXISTS (
         SELECT 1 FROM public.rbac_user_role_assignments ura
         JOIN public.rbac_roles r
           ON r.id = ura.role_id AND r.organization_id = ura.organization_id AND r.is_active
         JOIN public.rbac_role_permissions held
           ON held.role_id = r.id AND held.organization_id = ura.organization_id
         WHERE ura.user_id = p_actor.id AND ura.organization_id = p_organization_id
           AND ura.revoked_at IS NULL AND held.permission_id = rp.permission_id))
  ) THEN
    RAISE EXCEPTION 'tenant_user_invite:permission_escalation' USING ERRCODE = '42501';
  END IF;
END;
$function$
;
REVOKE ALL ON FUNCTION public.tenant_user_invite_assert_role_subset_v1(public.users, UUID, TEXT, TEXT, UUID, UUID, TEXT, UUID, UUID)
  FROM PUBLIC, anon, authenticated, service_role;

-------------------------------------------------------------------------------
-- 6) API wrappers and grants.
-------------------------------------------------------------------------------
CREATE FUNCTION api.client_api_keys_list_v1(p_args JSONB DEFAULT '{}'::jsonb) RETURNS JSONB LANGUAGE sql STABLE SET search_path TO public, pg_temp
AS $function$ SELECT public.client_api_keys_list_v1(p_args) $function$;
CREATE FUNCTION api.client_api_keys_create_v1(p_args JSONB) RETURNS JSONB LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.client_api_keys_create_v1(p_args) $function$;
CREATE FUNCTION api.client_api_keys_replace_v1(p_args JSONB) RETURNS JSONB LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.client_api_keys_replace_v1(p_args) $function$;
CREATE FUNCTION api.client_api_keys_stop_v1(p_args JSONB) RETURNS JSONB LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.client_api_keys_stop_v1(p_args) $function$;
CREATE FUNCTION api.client_api_keys_switch_v1(p_args JSONB) RETURNS JSONB LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.client_api_keys_switch_v1(p_args) $function$;
REVOKE ALL ON FUNCTION public.client_api_keys_list_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_api_keys_list_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION public.client_api_keys_create_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_api_keys_create_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION public.client_api_keys_replace_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_api_keys_replace_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION public.client_api_keys_stop_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_api_keys_stop_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION public.client_api_keys_switch_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_api_keys_switch_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION api.client_api_keys_list_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.client_api_keys_list_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION api.client_api_keys_create_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.client_api_keys_create_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION api.client_api_keys_replace_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.client_api_keys_replace_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION api.client_api_keys_stop_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.client_api_keys_stop_v1(JSONB) TO authenticated;
REVOKE ALL ON FUNCTION api.client_api_keys_switch_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.client_api_keys_switch_v1(JSONB) TO authenticated;

COMMIT;
