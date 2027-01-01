-- Track 3 PR 3E. Client API key environments, scopes, network policy and usage projections.
-- Forward-only. Existing keys remain live-bound and keep their hashed secrets.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE TABLE public.client_api_environments (
  environment TEXT PRIMARY KEY CHECK (environment ~ '^[a-z][a-z0-9_]{1,31}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.client_api_environments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.client_api_environments FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY client_api_environments_internal ON public.client_api_environments
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
INSERT INTO public.client_api_environments(environment) VALUES ('sandbox'), ('live');

CREATE TABLE IF NOT EXISTS public.client_api_key_scopes (
  scope_key TEXT PRIMARY KEY CHECK (scope_key ~ '^[a-z][a-z0-9_.-]{2,80}$'),
  label_en TEXT NOT NULL,
  label_ar TEXT NOT NULL,
  http_method TEXT NOT NULL,
  path_pattern TEXT NOT NULL,
  required_capability TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (http_method, path_pattern)
);
ALTER TABLE public.client_api_key_scopes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.client_api_key_scopes FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY client_api_key_scopes_internal ON public.client_api_key_scopes
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
INSERT INTO public.lookup_column_contracts(table_schema, table_name, column_name, lookup_category)
VALUES ('public', 'client_api_key_scopes', 'http_method', 'http_method');
-- Match apply_lookup_column_contracts without taking locks on unrelated tables.
CREATE TRIGGER trg_lookup_contract_0471e8394d7c BEFORE INSERT OR UPDATE OF http_method ON public.client_api_key_scopes
  FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();
INSERT INTO public.client_api_key_scopes(scope_key, label_en, label_ar, http_method, path_pattern, required_capability)
VALUES
  ('shipments.create', 'Create shipments', 'إنشاء الشحنات', 'POST', '^/api/v1/shipments$', 'shipments.create'),
  ('shipments.read', 'Read shipment status', 'قراءة حالة الشحنات', 'GET', '^/api/v1/shipments/[^/]+$', 'shipments.read')
ON CONFLICT (scope_key) DO UPDATE SET label_en = EXCLUDED.label_en, label_ar = EXCLUDED.label_ar,
  http_method = EXCLUDED.http_method, path_pattern = EXCLUDED.path_pattern,
  required_capability = EXCLUDED.required_capability, enabled = TRUE, updated_at = now();

-- Keep the base rights check in place. The registry-backed trigger below adds
-- active-scope validation without weakening the existing constraint.
ALTER TABLE public.client_api_keys
  ADD COLUMN IF NOT EXISTS environment TEXT NOT NULL DEFAULT 'live' REFERENCES public.client_api_environments(environment),
  ADD COLUMN IF NOT EXISTS allowed_cidrs CIDR[] NOT NULL DEFAULT '{}'::cidr[] CHECK (cardinality(allowed_cidrs) IS NULL OR cardinality(allowed_cidrs) <= 100),
  ADD COLUMN IF NOT EXISTS quota_per_hour INTEGER CHECK (quota_per_hour IS NULL OR quota_per_hour > 0),
  ADD COLUMN IF NOT EXISTS quota_per_day INTEGER CHECK (quota_per_day IS NULL OR quota_per_day > 0);

-- Shipment records carry the same environment boundary as client API keys. Existing
-- rows are live records. Gateway-created sandbox rows receive their value through
-- the transaction-local setting below, never from request JSON or a client field.
ALTER TABLE public.shipments
  ADD COLUMN IF NOT EXISTS environment TEXT NOT NULL DEFAULT 'live'
    REFERENCES public.client_api_environments(environment);
CREATE INDEX idx_client_api_keys_environment ON public.client_api_keys (environment);
CREATE INDEX idx_shipments_environment_client_reference
  ON public.shipments (environment, client_id, client_reference_upper);

CREATE OR REPLACE FUNCTION public.shipments_apply_client_api_environment_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_environment TEXT := NULLIF(current_setting('request.client_api_key_environment', TRUE), '');
BEGIN
  IF v_environment IS NULL THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.client_api_environments e WHERE e.environment = v_environment) THEN
    RAISE EXCEPTION 'shipments:environment_invalid' USING ERRCODE = '22023';
  END IF;
  NEW.environment := v_environment;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.shipments_apply_client_api_environment_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_shipments_apply_client_api_environment
  BEFORE INSERT ON public.shipments
  FOR EACH ROW EXECUTE FUNCTION public.shipments_apply_client_api_environment_v1();

-- The shared helpers retain their existing API while honoring the gateway's
-- transaction-local environment when it is present.
CREATE OR REPLACE FUNCTION public.find_shipment_by_tracking_v1(p_client_id UUID, p_tracking_number TEXT)
RETURNS TABLE (shipment_id UUID, tracking_number TEXT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT s.id, s.tracking_number
    FROM public.shipments s
   WHERE s.client_id = p_client_id
     AND s.tracking_upper = upper(NULLIF(btrim(p_tracking_number), ''))
     AND (NULLIF(current_setting('request.client_api_key_environment', TRUE), '') IS NULL
       OR s.environment = current_setting('request.client_api_key_environment', TRUE))
   ORDER BY s.created_at DESC LIMIT 1
$function$;

CREATE OR REPLACE FUNCTION public.find_shipment_by_client_reference_v1(p_client_id UUID, p_client_reference_number TEXT)
RETURNS TABLE (shipment_id UUID, tracking_number TEXT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT s.id, s.tracking_number
    FROM public.shipments s
   WHERE s.client_id = p_client_id
     AND s.client_reference_upper = upper(NULLIF(btrim(p_client_reference_number), ''))
     AND (NULLIF(current_setting('request.client_api_key_environment', TRUE), '') IS NULL
       OR s.environment = current_setting('request.client_api_key_environment', TRUE))
   ORDER BY s.created_at DESC LIMIT 1
$function$;

CREATE OR REPLACE FUNCTION public.client_api_keys_validate_scopes_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
BEGIN
  IF cardinality(NEW.rights) IS NULL OR cardinality(NEW.rights) = 0 OR EXISTS (
    SELECT 1 FROM unnest(NEW.rights) r
    WHERE r IS NULL OR NOT EXISTS (
      SELECT 1 FROM public.client_api_key_scopes s WHERE s.scope_key = r AND s.enabled)) THEN
    RAISE EXCEPTION 'client_api_keys:rights_invalid' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_validate_scopes_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_client_api_keys_validate_scopes BEFORE INSERT OR UPDATE OF rights ON public.client_api_keys
  FOR EACH ROW EXECUTE FUNCTION public.client_api_keys_validate_scopes_v1();

CREATE OR REPLACE FUNCTION public.client_api_keys_inherit_binding_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_previous public.client_api_keys;
BEGIN
  SELECT k.* INTO v_previous FROM public.client_api_keys k
    JOIN public.webhook_sources old_ws ON old_ws.id = k.source_id
   WHERE k.client_id = NEW.client_id AND old_ws.name = (SELECT ws.name FROM public.webhook_sources ws WHERE ws.id = NEW.source_id)
     AND old_ws.enabled IS TRUE AND k.replaced_by IS NULL AND k.source_id <> NEW.source_id
   ORDER BY k.created_at DESC LIMIT 1;
  IF v_previous.source_id IS NOT NULL THEN
    NEW.environment := v_previous.environment;
    NEW.allowed_cidrs := v_previous.allowed_cidrs;
    NEW.quota_per_hour := v_previous.quota_per_hour;
    NEW.quota_per_day := v_previous.quota_per_day;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_inherit_binding_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER trg_client_api_keys_inherit_binding BEFORE INSERT ON public.client_api_keys
  FOR EACH ROW EXECUTE FUNCTION public.client_api_keys_inherit_binding_v1();

CREATE TABLE IF NOT EXISTS public.client_api_key_usage_aggregates (
  key_id UUID NOT NULL REFERENCES public.client_api_keys(source_id) ON DELETE CASCADE,
  organization_id UUID NOT NULL,
  bucket_start TIMESTAMPTZ NOT NULL,
  environment TEXT NOT NULL REFERENCES public.client_api_environments(environment),
  scope_key TEXT NOT NULL DEFAULT '*',
  request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  allowed_count INTEGER NOT NULL DEFAULT 0 CHECK (allowed_count >= 0),
  denied_count INTEGER NOT NULL DEFAULT 0 CHECK (denied_count >= 0),
  status_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (key_id, bucket_start, environment, scope_key),
  FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE
);
CREATE INDEX idx_client_api_key_usage_environment ON public.client_api_key_usage_aggregates (environment);
CREATE INDEX IF NOT EXISTS idx_client_api_key_usage_aggregates_org_time
  ON public.client_api_key_usage_aggregates (organization_id, bucket_start DESC, key_id);
ALTER TABLE public.client_api_key_usage_aggregates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.client_api_key_usage_aggregates FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY client_api_key_usage_aggregates_internal ON public.client_api_key_usage_aggregates
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
INSERT INTO public.table_contracts(table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES
  ('public', 'client_api_environments', TRUE, TRUE, TRUE, 'Environments shared by keys, shipments and usage.'),
  ('public', 'client_api_key_scopes', TRUE, TRUE, TRUE, 'Validated route scope registry for client API keys.'),
  ('public', 'client_api_key_usage_aggregates', TRUE, TRUE, FALSE, 'Hourly counters, not an audit event per request.');
CREATE TRIGGER trg_client_api_environments_set_updated_at BEFORE UPDATE ON public.client_api_environments
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER trg_client_api_key_scopes_set_updated_at BEFORE UPDATE ON public.client_api_key_scopes
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER trg_client_api_key_usage_aggregates_set_updated_at BEFORE UPDATE ON public.client_api_key_usage_aggregates
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER audit_row_change BEFORE INSERT OR UPDATE OR DELETE ON public.client_api_environments
  FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
CREATE TRIGGER audit_truncate_change AFTER TRUNCATE ON public.client_api_environments
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_capture_row_change();
CREATE TRIGGER audit_row_change BEFORE INSERT OR UPDATE OR DELETE ON public.client_api_key_scopes
  FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
CREATE TRIGGER audit_truncate_change AFTER TRUNCATE ON public.client_api_key_scopes
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_capture_row_change();

CREATE OR REPLACE FUNCTION public.client_api_keys_scope_v1(p_method TEXT, p_path TEXT)
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT s.scope_key FROM public.client_api_key_scopes s
   WHERE s.enabled AND s.http_method = upper(COALESCE(p_method, ''))
     AND public.normalize_api_path(p_path) ~ s.path_pattern
   ORDER BY length(s.path_pattern) DESC, s.scope_key LIMIT 1
$function$;
CREATE OR REPLACE FUNCTION public.client_api_keys_scope_capability_v1(p_scope TEXT)
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT required_capability FROM public.client_api_key_scopes WHERE scope_key = p_scope AND enabled
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_scope_v1(TEXT,TEXT), public.client_api_keys_scope_capability_v1(TEXT)
  FROM PUBLIC, anon, authenticated, service_role;

-- The edge gateway overwrites this field from its server-side connection metadata.
-- Proxy headers remain available for ordinary upstream forwarding, but are never an
-- authorization input because callers can supply them directly.
CREATE OR REPLACE FUNCTION public.client_api_keys_request_ip_v1(p_headers JSONB)
RETURNS INET LANGUAGE plpgsql IMMUTABLE SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_value TEXT;
BEGIN
  v_value := NULLIF(btrim(p_headers->>'x-masarx-server-client-ip'), '');
  IF v_value IS NULL OR v_value LIKE '%/%' OR NOT pg_input_is_valid(v_value, 'inet') THEN RETURN NULL; END IF;
  RETURN v_value::inet;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_request_ip_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.client_api_keys_quota_problem_v1(p_key public.client_api_keys)
RETURNS TEXT LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_hour_used BIGINT; v_day_used BIGINT; v_now TIMESTAMPTZ := statement_timestamp();
BEGIN
  SELECT COALESCE(sum(a.request_count) FILTER (WHERE a.bucket_start = date_trunc('hour', v_now, 'UTC')), 0),
         COALESCE(sum(a.request_count) FILTER (WHERE a.bucket_start >= date_trunc('day', v_now, 'UTC')), 0)
    INTO v_hour_used, v_day_used
    FROM public.client_api_key_usage_aggregates a
   WHERE a.key_id = p_key.source_id AND a.bucket_start >= date_trunc('day', v_now, 'UTC');
  -- When both windows are exhausted, an hourly reset alone cannot admit the next request.
  IF p_key.quota_per_day IS NOT NULL AND v_day_used >= p_key.quota_per_day THEN RETURN 'day'; END IF;
  IF p_key.quota_per_hour IS NOT NULL AND v_hour_used >= p_key.quota_per_hour THEN RETURN 'hour'; END IF;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_quota_problem_v1(public.client_api_keys) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.client_api_keys_usage_record_v1(
  p_key public.client_api_keys, p_environment TEXT, p_scope TEXT, p_ip INET, p_allowed BOOLEAN, p_status INTEGER DEFAULT NULL)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_bucket TIMESTAMPTZ := date_trunc('hour', statement_timestamp(), 'UTC'); v_scope TEXT := COALESCE(NULLIF(p_scope, ''), '*');
BEGIN
  INSERT INTO public.client_api_key_usage_aggregates(
    key_id, organization_id, bucket_start, environment, scope_key, request_count, allowed_count, denied_count, status_counts, last_used_at)
  VALUES (p_key.source_id, p_key.organization_id, v_bucket, p_environment, v_scope, 1,
    CASE WHEN p_allowed THEN 1 ELSE 0 END, CASE WHEN p_allowed THEN 0 ELSE 1 END,
    jsonb_build_object(COALESCE(p_status::text, 'unknown'), 1), clock_timestamp())
  ON CONFLICT (key_id, bucket_start, environment, scope_key) DO UPDATE SET
    request_count = client_api_key_usage_aggregates.request_count + 1,
    allowed_count = client_api_key_usage_aggregates.allowed_count + EXCLUDED.allowed_count,
    denied_count = client_api_key_usage_aggregates.denied_count + EXCLUDED.denied_count,
    status_counts = client_api_key_usage_aggregates.status_counts || jsonb_build_object(
      COALESCE(p_status::text, 'unknown'), COALESCE((client_api_key_usage_aggregates.status_counts->>COALESCE(p_status::text, 'unknown'))::int, 0) + 1),
    last_used_at = EXCLUDED.last_used_at,
    updated_at = EXCLUDED.updated_at;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_usage_record_v1(public.client_api_keys,TEXT,TEXT,INET,BOOLEAN,INTEGER)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.client_api_keys_usage_projection_v1(p_key_id UUID)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT jsonb_build_object(
    'hour_used', COALESCE(sum(a.request_count) FILTER (WHERE a.bucket_start >= date_trunc('hour', statement_timestamp(), 'UTC')), 0),
    'day_used', COALESCE(sum(a.request_count) FILTER (WHERE a.bucket_start >= date_trunc('day', statement_timestamp(), 'UTC')), 0),
    'last_24h', COALESCE(sum(a.request_count) FILTER (WHERE a.bucket_start >= clock_timestamp() - interval '24 hours'), 0),
    'projected_hourly', COALESCE(round(sum(a.request_count) FILTER (WHERE a.bucket_start >= clock_timestamp() - interval '24 hours') / 24.0), 0),
    'as_of', clock_timestamp())
  FROM public.client_api_key_usage_aggregates a WHERE a.key_id = p_key_id
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_usage_projection_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;

-- Staff and clients use one read path. It is tenant-scoped before any aggregate is returned.
CREATE FUNCTION public.client_api_keys_usage_v1(p_args JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_key public.client_api_keys; v_id UUID := NULLIF(p_args->>'key_id','')::uuid;
BEGIN
  SELECT k.* INTO v_key FROM public.client_api_keys k WHERE k.source_id = v_id;
  IF v_key.source_id IS NULL OR (public.is_platform_user() AND v_key.organization_id IS DISTINCT FROM NULLIF(p_args->>'organization_id','')::uuid) THEN
    RAISE EXCEPTION 'client_api_keys:not_allowed' USING ERRCODE = '42501';
  END IF;
  PERFORM public.client_api_keys_client_v1(v_key.client_id, 'api_gateway.read');
  IF public.current_user_scope_type() = 'client' AND EXISTS (SELECT 1 FROM unnest(v_key.rights) r
      WHERE public.client_api_keys_person_may_v1(auth.uid(), v_key.client_id, public.client_api_keys_scope_capability_v1(r)) IS NOT TRUE) THEN
    RAISE EXCEPTION 'client_api_keys:not_allowed' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object('key_id', v_key.source_id, 'environment', v_key.environment,
    'quota_per_hour', v_key.quota_per_hour, 'quota_per_day', v_key.quota_per_day,
    'projection', public.client_api_keys_usage_projection_v1(v_key.source_id),
    'items', COALESCE((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.bucket_start DESC, a.scope_key) FROM (
      SELECT * FROM public.client_api_key_usage_aggregates
      WHERE key_id = v_key.source_id AND organization_id = v_key.organization_id
      ORDER BY bucket_start DESC, scope_key LIMIT LEAST(GREATEST(COALESCE((p_args->>'limit')::int,50),1),200)
      OFFSET GREATEST(COALESCE((p_args->>'offset')::int,0),0)) a), '[]'::jsonb));
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_usage_v1(JSONB) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.client_api_keys_usage_v1(JSONB) TO authenticated;

CREATE OR REPLACE FUNCTION public.client_api_keys_json_v1(p_key public.client_api_keys)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
  SELECT jsonb_build_object('id', p_key.source_id, 'name', ws.name, 'prefix', p_key.key_prefix, 'rights', to_jsonb(p_key.rights),
    'client_id', p_key.client_id, 'client_name', (SELECT c.name FROM public.clients c WHERE c.id = p_key.client_id),
    'sender_id', ws.sender_id, 'sender_name', (SELECT s.name FROM public.senders s WHERE s.id = ws.sender_id),
    'owner_name', (SELECT u.full_name FROM public.users u WHERE u.id = p_key.owner_user_id), 'environment', p_key.environment,
    'allowed_cidrs', to_jsonb(p_key.allowed_cidrs), 'allowlist_count', cardinality(p_key.allowed_cidrs),
    'quota_per_hour', p_key.quota_per_hour, 'quota_per_day', p_key.quota_per_day,
    'quota_projection', public.client_api_keys_usage_projection_v1(p_key.source_id),
    'created_at', p_key.created_at, 'last_used_at', p_key.last_used_at, 'expires_at', p_key.expires_at,
    'stopped_at', p_key.stopped_at, 'replaced', p_key.replaced_by IS NOT NULL, 'rate_limit_per_hour', ws.rate_limit_per_hour,
    'problem', COALESCE(public.client_api_keys_problem_v1(p_key), CASE public.client_api_keys_quota_problem_v1(p_key)
      WHEN 'hour' THEN 'quota_hour' WHEN 'day' THEN 'quota_day' END))
    FROM public.webhook_sources ws WHERE ws.id = p_key.source_id;
$function$;
REVOKE ALL ON FUNCTION public.client_api_keys_json_v1(public.client_api_keys) FROM PUBLIC, anon, authenticated, service_role;

-- Scope choices are registry-driven. This replaces the historical two-item form projection.
CREATE OR REPLACE FUNCTION public.client_api_keys_list_v1(p_args JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients; v_org UUID := public.current_user_org_id(); v_own BOOLEAN := public.current_user_scope_type() = 'client';
  v_client_id UUID := NULLIF(p_args->>'client_id','')::uuid; v_state TEXT := NULLIF(p_args->>'state','');
  v_limit INTEGER := LEAST(GREATEST(COALESCE((p_args->>'limit')::int,50),1),200); v_offset INTEGER := GREATEST(COALESCE((p_args->>'offset')::int,0),0);
  v_policy JSONB; v_result JSONB;
BEGIN
  IF v_own OR v_client_id IS NOT NULL THEN v_client := public.client_api_keys_client_v1(v_client_id,'api_gateway.read'); v_org := v_client.organization_id;
  ELSE
    IF public.is_platform_user() THEN v_org := NULLIF(p_args->>'organization_id','')::uuid; END IF;
    IF v_org IS NULL OR COALESCE(public.current_user_scope_type(),'') NOT IN ('tenant','platform') OR NOT public.user_has_capability_v1('api_gateway.read','tenant',v_org)
      THEN RAISE EXCEPTION 'client_api_keys:not_allowed' USING ERRCODE='42501'; END IF;
  END IF;
  v_policy := public.client_api_keys_policy_v1(v_org,v_client.id);
  WITH found AS (SELECT k.created_at, public.client_api_keys_json_v1(k) item FROM public.client_api_keys k WHERE k.organization_id=v_org AND (v_client.id IS NULL OR k.client_id=v_client.id)),
  matching AS (SELECT * FROM found WHERE v_state IS NULL OR (v_state='working')=(item->>'problem' IS NULL)),
  page AS (SELECT * FROM matching ORDER BY created_at DESC,item->>'id' LIMIT v_limit OFFSET v_offset)
  SELECT jsonb_build_object('enabled',v_policy->'enabled' IS NOT DISTINCT FROM 'true'::jsonb,'max_active_keys',COALESCE((v_policy->>'max_active_keys')::int,0),
    'total',(SELECT count(*) FROM matching),'items',COALESCE((SELECT jsonb_agg(item ORDER BY created_at DESC,item->>'id') FROM page),'[]'::jsonb)) INTO v_result;
  IF v_own THEN
    RETURN v_result || jsonb_build_object(
      'rights',(SELECT COALESCE(jsonb_agg(s.scope_key ORDER BY s.scope_key),'[]'::jsonb) FROM public.client_api_key_scopes s WHERE s.enabled AND public.client_api_keys_person_may_v1(auth.uid(),v_client.id,s.required_capability)),
      'scopes',(SELECT COALESCE(jsonb_agg(jsonb_build_object('key',s.scope_key,'label_en',s.label_en,'label_ar',s.label_ar) ORDER BY s.scope_key),'[]'::jsonb) FROM public.client_api_key_scopes s WHERE s.enabled AND public.client_api_keys_person_may_v1(auth.uid(),v_client.id,s.required_capability)),
      'senders',(SELECT COALESCE(jsonb_agg(jsonb_build_object('id',s.id,'name',s.name) ORDER BY s.name,s.id),'[]'::jsonb) FROM public.senders s WHERE s.client_id=v_client.id AND s.status='active'));
  END IF;
  RETURN v_result || jsonb_build_object('own_setting',EXISTS(SELECT 1 FROM public.settings s WHERE s.category='client_api_keys_policy' AND ((v_client.id IS NOT NULL AND s.scope_type='client' AND s.scope_id=v_client.id) OR (v_client.id IS NULL AND s.scope_type='tenant' AND s.scope_id=v_org))),
    'clients_with_own_setting',(SELECT count(*) FROM public.settings s JOIN public.clients c ON c.id=s.scope_id WHERE s.category='client_api_keys_policy' AND s.scope_type='client' AND c.organization_id=v_org));
END;
$function$;

-- Replace create so environment, quota and CIDRs are validated at the API boundary. The old make helper still hashes the secret.
CREATE OR REPLACE FUNCTION public.client_api_keys_create_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client public.clients := public.client_api_keys_client_v1(NULLIF(p_args->>'client_id', '')::uuid, NULL);
  v_policy JSONB := public.client_api_keys_policy_v1(v_client.organization_id, v_client.id);
  v_name TEXT := NULLIF(btrim(p_args->>'name'), ''); v_sender UUID := NULLIF(p_args->>'sender_id', '')::uuid;
  v_environment TEXT := lower(COALESCE(NULLIF(btrim(p_args->>'environment'), ''), 'live'));
  v_rights TEXT[]; v_cidrs CIDR[]; v_expires TIMESTAMPTZ; v_hour INTEGER; v_day INTEGER; v_new RECORD;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('client_api_keys:' || v_client.id, 0));
  IF v_policy->'enabled' IS DISTINCT FROM 'true'::jsonb THEN RAISE EXCEPTION 'client_api_keys:off' USING ERRCODE='42501'; END IF;
  IF v_client.status IS DISTINCT FROM 'active' THEN RAISE EXCEPTION 'client_api_keys:client_inactive' USING ERRCODE='42501'; END IF;
  IF v_name IS NULL OR char_length(v_name) > 80 OR v_name ~ '[[:cntrl:]]' THEN RAISE EXCEPTION 'client_api_keys:name_invalid' USING ERRCODE='22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.client_api_environments e WHERE e.environment = v_environment) THEN RAISE EXCEPTION 'client_api_keys:environment_invalid' USING ERRCODE='22023'; END IF;
  IF jsonb_typeof(p_args->'rights') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'client_api_keys:rights_invalid' USING ERRCODE='22023'; END IF;
  SELECT array_agg(DISTINCT r ORDER BY r) INTO v_rights FROM jsonb_array_elements_text(p_args->'rights') r;
  IF v_rights IS NULL OR EXISTS (SELECT 1 FROM unnest(v_rights) r WHERE NOT EXISTS
    (SELECT 1 FROM public.client_api_key_scopes s WHERE s.scope_key = r AND s.enabled)) THEN
    RAISE EXCEPTION 'client_api_keys:rights_invalid' USING ERRCODE='22023';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_rights) r WHERE public.client_api_keys_person_may_v1(
    auth.uid(), v_client.id, public.client_api_keys_scope_capability_v1(r)) IS NOT TRUE) THEN
    RAISE EXCEPTION 'client_api_keys:right_not_held' USING ERRCODE='42501'; END IF;
  IF v_sender IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.senders s WHERE s.id = v_sender AND s.client_id = v_client.id AND s.status = 'active') THEN
    RAISE EXCEPTION 'client_api_keys:sender_not_found' USING ERRCODE='42501'; END IF;
  IF jsonb_typeof(p_args->'allowed_cidrs') IS NOT NULL AND jsonb_typeof(p_args->'allowed_cidrs') <> 'array' THEN
    RAISE EXCEPTION 'client_api_keys:cidr_invalid' USING ERRCODE='22023'; END IF;
  BEGIN
    SELECT array_agg(x::cidr ORDER BY x::cidr) INTO v_cidrs FROM jsonb_array_elements_text(COALESCE(p_args->'allowed_cidrs','[]'::jsonb)) x;
  EXCEPTION WHEN invalid_text_representation THEN RAISE EXCEPTION 'client_api_keys:cidr_invalid' USING ERRCODE='22023'; END;
  IF array_position(v_cidrs, NULL) IS NOT NULL THEN RAISE EXCEPTION 'client_api_keys:cidr_invalid' USING ERRCODE='22023'; END IF;
  IF cardinality(v_cidrs) > 100 THEN RAISE EXCEPTION 'client_api_keys:cidr_too_many' USING ERRCODE='22023'; END IF;
  v_hour := NULLIF(p_args->>'quota_per_hour','')::integer; v_day := NULLIF(p_args->>'quota_per_day','')::integer;
  IF v_hour IS NOT NULL AND v_hour < 1 OR v_day IS NOT NULL AND v_day < 1 THEN RAISE EXCEPTION 'client_api_keys:quota_invalid' USING ERRCODE='22023'; END IF;
  v_expires := public.client_api_keys_end_date_v1(v_client.organization_id, p_args->>'end_date');
  IF (SELECT count(*) FROM public.client_api_keys k JOIN public.webhook_sources ws ON ws.id=k.source_id AND ws.enabled
    WHERE k.client_id=v_client.id AND k.stopped_at IS NULL AND k.replaced_by IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())) >= COALESCE((v_policy->>'max_active_keys')::int,0)
    THEN RAISE EXCEPTION 'client_api_keys:too_many' USING ERRCODE='54000'; END IF;
  IF EXISTS (SELECT 1 FROM public.client_api_keys k JOIN public.webhook_sources ws ON ws.id=k.source_id AND ws.enabled
    WHERE k.client_id=v_client.id AND k.stopped_at IS NULL AND k.replaced_by IS NULL AND (k.expires_at IS NULL OR k.expires_at > now()) AND lower(ws.name)=lower(v_name))
    THEN RAISE EXCEPTION 'client_api_keys:name_taken' USING ERRCODE='23505'; END IF;
  SELECT * INTO v_new FROM public.client_api_keys_make_v1(v_client,v_name,v_sender,v_rights,v_expires);
  UPDATE public.client_api_keys SET environment=v_environment, allowed_cidrs=COALESCE(v_cidrs,'{}'::cidr[]),
    quota_per_hour=COALESCE(v_hour,(SELECT ws.rate_limit_per_hour FROM public.webhook_sources ws WHERE ws.id=v_new.o_id)),
    quota_per_day=COALESCE(v_day,COALESCE((SELECT ws.rate_limit_per_hour FROM public.webhook_sources ws WHERE ws.id=v_new.o_id),0)*24)
    WHERE source_id=v_new.o_id;
  PERFORM public.client_api_keys_log_v1(v_client.organization_id,'client_api_key',v_new.o_id,'client_api_keys_create_v1','created',
    jsonb_build_object('client_id',v_client.id,'sender_id',v_sender,'rights',v_rights,'expires_at',v_expires,
      'environment',v_environment,'quota_per_hour',v_hour,'quota_per_day',v_day,'allowlist_count',COALESCE(cardinality(v_cidrs),0)));
  RETURN jsonb_build_object('ok',TRUE,'secret',v_new.o_secret,'key',(SELECT public.client_api_keys_json_v1(k) FROM public.client_api_keys k WHERE k.source_id=v_new.o_id));
END;
$function$;

-- When DEV-04 has landed, keep its exact fingerprint, conflict and replay
-- implementation. Run it inside the policy boundary so even a cached response
-- needs a valid key, sender, scope, environment, network and quota reservation.
DO $compose$
BEGIN
  IF to_regclass('public.client_api_idempotency_ledger') IS NOT NULL THEN
    IF to_regprocedure('public.client_api_gateway_intake_without_idempotency_v1(text,text,text,jsonb,jsonb)') IS NULL THEN
      RAISE EXCEPTION 'client_api_keys:incomplete_idempotency_installation';
    END IF;
    ALTER FUNCTION public.client_api_gateway_intake_v1(TEXT,TEXT,TEXT,JSONB,JSONB)
      RENAME TO client_api_gateway_idempotent_v1;
    REVOKE ALL ON FUNCTION public.client_api_gateway_idempotent_v1(TEXT,TEXT,TEXT,JSONB,JSONB)
      FROM PUBLIC, anon, authenticated, service_role;
  END IF;
END;
$compose$;

-- reconcile-function: 20261230102013_api_gateway_idempotency_ledger_v1.sql
CREATE OR REPLACE FUNCTION public.client_api_gateway_intake_v1(p_token TEXT, p_method TEXT, p_path TEXT, p_headers JSONB, p_body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_key public.client_api_keys; v_source public.webhook_sources;
  v_corr UUID := COALESCE(public.mapping_studio_try_uuid_v1(COALESCE(NULLIF(p_headers->>'x-correlation-id',''),NULLIF(p_headers->>'x-request-id',''))),public.current_correlation_id(),gen_random_uuid());
  v_method TEXT := upper(COALESCE(p_method,'')); v_path TEXT := public.normalize_api_path(p_path); v_scope TEXT; v_capability TEXT;
  v_environment TEXT := lower(COALESCE(NULLIF(btrim(p_headers->>'x-masarx-environment'),''),'live')); v_ip INET; v_quota TEXT; v_answer JSONB;
  v_reset_seconds INTEGER; v_limit INTEGER;
BEGIN
  IF p_token IS NULL OR p_token !~ '^mxk_[0-9a-f]{64}$' THEN RETURN NULL; END IF;
  SELECT ws.* INTO v_source FROM public.webhook_sources ws WHERE ws.auth_token_digest=encode(extensions.digest(p_token,'sha256'),'hex') AND ws.managed_by='client_api_key';
  -- Serialize before checking revocation or quotas. The lock covers the ledger,
  -- the mutation and usage accounting, including the first request in a bucket.
  SELECT k.* INTO v_key FROM public.client_api_keys k WHERE k.source_id=v_source.id FOR NO KEY UPDATE;
  IF v_key.source_id IS NULL OR public.client_api_keys_problem_v1(v_key) IS NOT NULL OR p_headers->>'x-masarx-auth-source' IN ('path','query') THEN
    RETURN jsonb_build_object('action','error','status',401,'body',jsonb_build_object('error','invalid_token'),'correlation_id',v_corr);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.client_api_environments e WHERE e.environment = v_environment) THEN RETURN jsonb_build_object('action','error','status',400,'body',jsonb_build_object('error','invalid_environment'),'correlation_id',v_corr); END IF;
  IF v_key.environment <> v_environment THEN RETURN jsonb_build_object('action','error','status',403,'body',jsonb_build_object('error','environment_not_allowed'),'correlation_id',v_corr); END IF;
  v_ip := public.client_api_keys_request_ip_v1(p_headers);
  IF cardinality(v_key.allowed_cidrs) > 0 AND (v_ip IS NULL OR NOT EXISTS (SELECT 1 FROM unnest(v_key.allowed_cidrs) n WHERE v_ip <<= n)) THEN
    PERFORM public.client_api_keys_usage_record_v1(v_key,v_environment,'*',v_ip,FALSE,403);
    RETURN jsonb_build_object('action','error','status',403,'body',jsonb_build_object('error','ip_not_allowed'),'correlation_id',v_corr);
  END IF;
  v_quota := public.client_api_keys_quota_problem_v1(v_key);
  IF v_quota IS NOT NULL THEN
    PERFORM public.client_api_keys_usage_record_v1(v_key,v_environment,'*',v_ip,FALSE,429);
    -- An hourly refusal can itself spend the last request of the UTC day.
    IF v_quota = 'hour' AND v_key.quota_per_day IS NOT NULL THEN
      v_quota := public.client_api_keys_quota_problem_v1(v_key);
    END IF;
    v_limit := CASE WHEN v_quota='day' THEN v_key.quota_per_day ELSE v_key.quota_per_hour END;
    -- Use elapsed hours even across a session time zone's daylight-saving transition.
    v_reset_seconds := GREATEST(1, CEIL(EXTRACT(EPOCH FROM
      date_trunc(v_quota,statement_timestamp(),'UTC')
      + CASE WHEN v_quota='day' THEN INTERVAL '24 hours' ELSE INTERVAL '1 hour' END
      - statement_timestamp())))::INTEGER;
    RETURN jsonb_build_object('action','error','status',429,'correlation_id',v_corr,
      'headers',jsonb_build_object('RateLimit-Limit',v_limit::text,'RateLimit-Remaining','0',
        'RateLimit-Reset',v_reset_seconds::text,'retry-after',v_reset_seconds::text),
      'body',jsonb_build_object('error','quota_exceeded','code','quota_exceeded','quota',v_quota));
  END IF;
  v_scope := public.client_api_keys_scope_v1(v_method,v_path);
  IF v_scope IS NULL THEN
    PERFORM public.client_api_keys_usage_record_v1(v_key,v_environment,'*',v_ip,FALSE,404);
    RETURN jsonb_build_object('action','error','status',404,'body',jsonb_build_object('error','route_not_found'),'correlation_id',v_corr);
  END IF;
  IF v_scope NOT IN ('shipments.read','shipments.create') THEN
    PERFORM public.client_api_keys_usage_record_v1(v_key,v_environment,v_scope,v_ip,FALSE,404);
    RETURN jsonb_build_object('action','error','status',404,'body',jsonb_build_object('error','scope_not_implemented'),'correlation_id',v_corr);
  END IF;
  v_capability := public.client_api_keys_scope_capability_v1(v_scope);
  IF NOT v_scope = ANY(v_key.rights) OR v_capability IS NULL OR public.client_api_keys_person_may_v1(v_key.owner_user_id,v_key.client_id,v_capability) IS NOT TRUE THEN
    PERFORM public.client_api_keys_usage_record_v1(v_key,v_environment,v_scope,v_ip,FALSE,403);
    RETURN jsonb_build_object('action','error','status',403,'body',jsonb_build_object('error','right_not_held','right',v_scope),'correlation_id',v_corr);
  END IF;
  p_headers := COALESCE(p_headers, '{}'::jsonb) || jsonb_build_object('x-correlation-id', v_corr);
  IF to_regclass('public.client_api_idempotency_ledger') IS NOT NULL AND v_method = 'POST' THEN
    v_answer := public.client_api_gateway_idempotent_v1(p_token, p_method, p_path, p_headers, p_body);
  ELSE
    v_answer := public.client_api_gateway_intake_without_idempotency_v1(p_token, p_method, p_path, p_headers, p_body);
  END IF;
  IF (v_answer->>'status')::int <> 429 THEN
    UPDATE public.client_api_keys SET last_used_at=clock_timestamp() WHERE source_id=v_source.id
      AND (last_used_at IS NULL OR last_used_at < clock_timestamp()-interval '1 minute');
  END IF;
  PERFORM public.client_api_keys_usage_record_v1(v_key,v_environment,v_scope,v_ip,
    (v_answer->>'status')::int NOT IN (401,403,429),(v_answer->>'status')::int);
  RETURN v_answer;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_gateway_intake_v1(TEXT,TEXT,TEXT,JSONB,JSONB) FROM PUBLIC, anon, authenticated, service_role;

-- Only the guarded intake and the optional ledger call this owner-only handler.
-- reconcile-function: 20261230102013_api_gateway_idempotency_ledger_v1.sql
CREATE OR REPLACE FUNCTION public.client_api_gateway_intake_without_idempotency_v1(
  p_token TEXT, p_method TEXT, p_path TEXT, p_headers JSONB, p_body JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_key public.client_api_keys; v_source public.webhook_sources;
  v_path TEXT := public.normalize_api_path(p_path);
  v_scope TEXT := public.client_api_keys_scope_v1(p_method, v_path);
  v_corr UUID := (p_headers->>'x-correlation-id')::uuid;
  v_limited JSONB;
  v_reference TEXT; v_status INTEGER; v_error TEXT; v_created JSONB; v_shipment public.shipments; v_body JSONB := COALESCE(p_body,'{}'::jsonb); v_sender TEXT;
  v_previous_environment TEXT := COALESCE(current_setting('request.client_api_key_environment',TRUE),'');
  v_claims TEXT := COALESCE(current_setting('request.jwt.claims',TRUE),''); v_claim_sub TEXT := COALESCE(current_setting('request.jwt.claim.sub',TRUE),''); v_claim_role TEXT := COALESCE(current_setting('request.jwt.claim.role',TRUE),'');
BEGIN
  SELECT ws.* INTO STRICT v_source FROM public.webhook_sources ws
    WHERE ws.auth_token_digest=encode(extensions.digest(p_token,'sha256'),'hex') AND ws.managed_by='client_api_key';
  SELECT k.* INTO STRICT v_key FROM public.client_api_keys k WHERE k.source_id=v_source.id;
  -- Every request spends key quota, but an exact ledger replay never executes
  -- this handler and must not charge the source for another operation.
  v_limited := public.consume_webhook_source_rate_limit_v1(v_source.id,'api_gateway_intake','api_gateway',v_corr,
    jsonb_build_object('method',left(upper(p_method),10),'client_api_key',TRUE));
  IF v_limited IS NOT NULL THEN
    RETURN v_limited || jsonb_build_object('action','error','correlation_id',v_corr);
  END IF;
  IF v_scope = 'shipments.read' THEN
    BEGIN SELECT NULLIF(btrim(convert_from(decode(string_agg(COALESCE(m[1],encode(convert_to(m[2],'UTF8'),'hex')),'' ORDER BY ord),'hex'),'UTF8')),'') INTO v_reference
      FROM regexp_matches(split_part(v_path,'/',5),'%([0-9A-Fa-f]{2})|(.)','gs') WITH ORDINALITY AS part(m,ord);
    EXCEPTION WHEN character_not_in_repertoire OR untranslatable_character THEN v_reference := NULL; END;
    SELECT s.* INTO v_shipment FROM public.shipments s WHERE s.organization_id=v_key.organization_id AND s.client_id=v_key.client_id
      AND s.environment=v_key.environment AND (v_source.sender_id IS NULL OR s.sender_id=v_source.sender_id)
      AND (s.tracking_upper=upper(v_reference) OR s.client_reference_upper=upper(v_reference))
      ORDER BY (s.tracking_upper=upper(v_reference)) DESC,s.created_at DESC LIMIT 1;
    IF v_shipment.id IS NULL THEN RETURN jsonb_build_object('action','error','status',404,'body',jsonb_build_object('error','shipment_not_found'),'correlation_id',v_corr); END IF;
    v_status := 200;
  ELSIF v_scope = 'shipments.create' THEN
    IF jsonb_typeof(v_body) <> 'object' THEN v_error := 'body_invalid'; ELSE
      SELECT f INTO v_error FROM jsonb_object_keys(v_body) f WHERE f NOT IN ('client_reference_number','recipient','destination_address','cod','service_type','service_offering_id','sender_id') LIMIT 1;
      v_error := CASE WHEN v_error IS NOT NULL THEN 'field_not_supported' WHEN jsonb_typeof(v_body->'client_reference_number') IS DISTINCT FROM 'string' OR btrim(v_body->>'client_reference_number')='' THEN 'client_reference_number_required' WHEN length(v_body->>'client_reference_number')>120 OR length(v_body::text)>16384 THEN 'shipment_create_input_too_long' WHEN COALESCE(jsonb_typeof(v_body->'recipient'),'null')='null' THEN 'recipient_required' WHEN COALESCE(jsonb_typeof(v_body->'destination_address'),'null')='null' THEN 'destination_address_required' WHEN NULLIF(v_body->>'sender_id','') IS NOT NULL AND public.mapping_studio_try_uuid_v1(v_body->>'sender_id') IS NULL THEN 'sender_not_found' END;
    END IF;
    IF v_error IS NOT NULL THEN RETURN jsonb_build_object('action','error','status',422,'body',jsonb_build_object('error',v_error),'correlation_id',v_corr); END IF;
    v_reference := btrim(v_body->>'client_reference_number'); v_sender := COALESCE(NULLIF(v_body->>'sender_id',''),v_source.sender_id::text);
    IF (v_source.sender_id IS NOT NULL AND v_sender::uuid <> v_source.sender_id) OR (v_sender IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.senders s WHERE s.id=v_sender::uuid AND s.client_id=v_key.client_id AND s.status='active')) THEN RETURN jsonb_build_object('action','error','status',403,'body',jsonb_build_object('error','sender_not_allowed'),'correlation_id',v_corr); END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('shipment_create_reference:'||v_key.client_id::text||':'||upper(v_reference),0));
    SELECT s.* INTO v_shipment FROM public.shipments s
      WHERE s.organization_id=v_key.organization_id AND s.client_id=v_key.client_id AND s.environment=v_key.environment
        AND s.client_reference_upper=upper(v_reference) ORDER BY s.created_at DESC LIMIT 1;
    IF v_shipment.id IS NOT NULL THEN IF v_shipment.sender_id IS DISTINCT FROM v_sender::uuid THEN RETURN jsonb_build_object('action','error','status',409,'body',jsonb_build_object('error','client_reference_in_use'),'correlation_id',v_corr); END IF; v_status:=200;
    ELSE BEGIN PERFORM set_config('request.client_api_key_environment',v_key.environment,TRUE),
      set_config('request.jwt.claims',jsonb_build_object('sub',v_key.owner_user_id,'role','authenticated')::text,TRUE),
      set_config('request.jwt.claim.sub',v_key.owner_user_id::text,TRUE),set_config('request.jwt.claim.role','authenticated',TRUE);
      v_created := public.ui_create_shipment_v1(p_client_id:=v_key.client_id,p_sender_id:=v_sender::uuid,p_service_type:=v_body->>'service_type',p_client_reference_number:=v_reference,p_metadata:=jsonb_strip_nulls(jsonb_build_object('recipient',v_body->'recipient','destination_address',v_body->'destination_address','cod',v_body->'cod','service_offering_id',v_body->'service_offering_id')));
      SELECT s.* INTO v_shipment FROM public.shipments s WHERE s.id=(v_created->>'shipment_id')::uuid AND s.client_id=v_key.client_id
        AND s.organization_id=v_key.organization_id AND s.environment=v_key.environment; IF v_shipment.id IS NULL THEN RAISE EXCEPTION 'shipment_not_created' USING ERRCODE='22023'; END IF;
      PERFORM public.client_api_keys_log_v1(v_key.organization_id,'shipment',v_shipment.id,'client_api_gateway_intake_v1','shipment_created',jsonb_build_object('client_id',v_key.client_id,'client_api_key_id',v_source.id));
    EXCEPTION WHEN insufficient_privilege OR unique_violation OR data_exception OR integrity_constraint_violation OR raise_exception THEN RETURN jsonb_build_object('action','error','status',CASE WHEN SQLSTATE='42501' THEN 403 WHEN SQLSTATE='23505' THEN 409 ELSE 422 END,'body',jsonb_build_object('error',CASE WHEN SQLERRM ~ '^[a-z][a-z0-9_]{2,60}$' THEN SQLERRM ELSE 'shipment_refused' END),'correlation_id',v_corr); END;
      PERFORM set_config('request.client_api_key_environment',v_previous_environment,TRUE),
        set_config('request.jwt.claims',v_claims,TRUE),set_config('request.jwt.claim.sub',v_claim_sub,TRUE),set_config('request.jwt.claim.role',v_claim_role,TRUE); v_status:=201;
    END IF;
  ELSE
    RAISE EXCEPTION 'client_api_keys:invalid_scope' USING ERRCODE='42501';
  END IF;
  RETURN jsonb_build_object('action','respond','status',v_status,'correlation_id',v_corr,'body',jsonb_build_object('shipment',jsonb_build_object('id',v_shipment.id,'tracking_number',v_shipment.tracking_number,'client_reference_number',v_shipment.client_reference_number,'status',v_shipment.status,'status_updated_at',v_shipment.status_updated_at,'created_at',v_shipment.created_at)));
END;
$function$;
REVOKE ALL ON FUNCTION public.client_api_gateway_intake_without_idempotency_v1(TEXT,TEXT,TEXT,JSONB,JSONB) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION api.client_api_keys_usage_v1(p_args JSONB DEFAULT '{}'::jsonb) RETURNS JSONB LANGUAGE sql STABLE SET search_path TO public, pg_temp
AS $function$ SELECT public.client_api_keys_usage_v1(p_args) $function$;
REVOKE ALL ON FUNCTION api.client_api_keys_usage_v1(JSONB) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.client_api_keys_usage_v1(JSONB) TO authenticated;
COMMIT;
