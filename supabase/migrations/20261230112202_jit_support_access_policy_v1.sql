-- JIT support access policy and request ledger.
-- This migration is additive. Existing support sessions keep their current shape.
BEGIN;
SET LOCAL lock_timeout = '30s';

INSERT INTO public.settings_category_registry (
  category, description, requires_schema, requires_global_default,
  side_effecting, safe_missing_behavior, allowed_scopes
) VALUES (
  'tenant_support_access_policy',
  'Break-glass support access limits and resource scopes.',
  TRUE, TRUE, FALSE, 'hard_fail', '["global"]'::jsonb
)
ON CONFLICT (category) DO NOTHING;

INSERT INTO public.schema_registry (category, version, schema, description, examples, is_active)
VALUES (
  'tenant_support_access_policy', 1,
  '{
    "$schema":"http://json-schema.org/draft-07/schema#",
    "type":"object",
    "additionalProperties":false,
    "properties":{
      "version":{"const":1},
      "max_minutes":{"type":"integer","minimum":5,"maximum":1440},
      "default_resource_scopes":{"type":"array","minItems":1,"items":{"enum":["support.read","support.write"]},"uniqueItems":true},
      "denied_resource_scopes":{"type":"array","items":{"type":"string","minLength":1},"uniqueItems":true}
    },
    "required":["version","max_minutes","default_resource_scopes","denied_resource_scopes"]
  }'::jsonb,
  'JIT support access policy. Denied scopes remain blocked even for change-enabled visits.',
  '[{"version":1,"max_minutes":240,"default_resource_scopes":["support.read"],"denied_resource_scopes":["tenant.export","tenant.closure","cross_tenant"]}]'::jsonb,
  TRUE
)
ON CONFLICT (category, version) DO NOTHING;

SELECT public.upsert_settings_value_v1(
  'tenant_support_access_policy', 'global', NULL,
  '{"version":1,"max_minutes":240,"default_resource_scopes":["support.read"],"denied_resource_scopes":["tenant.export","tenant.closure","cross_tenant"]}'::jsonb,
  'migration:20261230112202_jit_support_access_policy_v1.sql', 1,
  'Default JIT support access policy'
);

INSERT INTO public.lookup_definitions (category, description, owner_role, approval_policy, is_mutable)
VALUES ('tenant_support_access_request_status', 'JIT support access request lifecycle', 'operations', 'tier_1', FALSE)
ON CONFLICT (category) DO NOTHING;
INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order, is_default, status)
SELECT d.id, v.value, v.label, v.description, v.sort_order, v.value = 'pending', 'active'
FROM public.lookup_definitions d
CROSS JOIN (VALUES
  ('pending', 'Pending', 'Waiting for approval', 10),
  ('approved', 'Approved', 'Ready to start', 20),
  ('started', 'Started', 'Approval consumed', 25),
  ('rejected', 'Rejected', 'Rejected by an approver', 30),
  ('revoked', 'Revoked', 'Ended by the tenant or platform', 40),
  ('expired', 'Expired', 'No longer usable', 50)
) AS v(value, label, description, sort_order)
WHERE d.category = 'tenant_support_access_request_status'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

-- Use the same Unicode whitespace set for the RPC and ledger, independent of database locale.
CREATE FUNCTION public.support_access_text_v1(p_text text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path TO pg_catalog, pg_temp AS $$
  SELECT NULLIF(btrim(p_text, U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF'), '')
$$;
REVOKE ALL ON FUNCTION public.support_access_text_v1(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.support_access_text_v1(text) TO postgres;

CREATE TABLE public.tenant_support_access_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  requested_by uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  reason text NOT NULL CHECK (public.support_access_text_v1(reason) IS NOT NULL),
  ticket_reference text NOT NULL CHECK (public.support_access_text_v1(ticket_reference) IS NOT NULL),
  support_case_id uuid REFERENCES public.support_cases(id) ON DELETE SET NULL,
  requested_resource_scopes jsonb NOT NULL,
  allow_changes boolean NOT NULL DEFAULT false,
  minutes integer NOT NULL CHECK (minutes BETWEEN 1 AND 1440),
  status text NOT NULL DEFAULT 'pending',
  approved_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  rejected_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT tenant_support_access_requests_scopes_ck CHECK (jsonb_typeof(requested_resource_scopes) = 'array'),
  CONSTRAINT tenant_support_access_requests_status_ck CHECK (status = lower(status))
);
ALTER TABLE public.tenant_support_sessions
  ADD COLUMN IF NOT EXISTS support_access_request_id uuid
    REFERENCES public.tenant_support_access_requests(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS requested_resource_scopes jsonb
    NOT NULL DEFAULT '["support.read"]'::jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS tenant_support_sessions_request_idx
  ON public.tenant_support_sessions (support_access_request_id);
CREATE INDEX tenant_support_access_requests_requester_idx ON public.tenant_support_access_requests (requested_by);
CREATE INDEX tenant_support_access_requests_approver_idx ON public.tenant_support_access_requests (approved_by);
CREATE INDEX tenant_support_access_requests_org_idx
  ON public.tenant_support_access_requests (organization_id, created_at DESC);
CREATE INDEX tenant_support_access_requests_case_idx
  ON public.tenant_support_access_requests (support_case_id);
CREATE UNIQUE INDEX tenant_support_access_requests_pending_idx
  ON public.tenant_support_access_requests (organization_id, requested_by)
  WHERE status IN ('pending', 'approved');

INSERT INTO public.lookup_column_contracts (table_schema, table_name, column_name, lookup_category)
VALUES ('public', 'tenant_support_access_requests', 'status', 'tenant_support_access_request_status');
CREATE TRIGGER trg_lookup_contract_tenant_support_access_requests
  BEFORE INSERT OR UPDATE OF status ON public.tenant_support_access_requests
  FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();
CREATE TRIGGER trg_tenant_support_access_requests_set_updated_at
  BEFORE UPDATE ON public.tenant_support_access_requests
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.tenant_support_access_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.tenant_support_access_requests FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.tenant_support_access_requests TO postgres;
CREATE POLICY tenant_support_access_requests_internal ON public.tenant_support_access_requests
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'tenant_support_access_requests', TRUE, TRUE, FALSE,
  'JIT support access request and approval ledger. Mutations use RPCs and decision_log.')
ON CONFLICT (table_schema, table_name) DO NOTHING;

CREATE OR REPLACE FUNCTION public.tenant_support_access_policy_v1(p_key text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $$
  SELECT public.resolve_settings_merged('tenant_support_access_policy', 'global', NULL) -> p_key
$$;
REVOKE ALL ON FUNCTION public.tenant_support_access_policy_v1(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_support_access_policy_v1(text) TO postgres;

-- Omission selects the configured default. An explicit malformed or empty grant never widens access.
CREATE FUNCTION public.support_access_requested_scopes_v1(p_scopes jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  scopes jsonb := COALESCE(p_scopes, public.tenant_support_access_policy_v1('default_resource_scopes'));
  denied jsonb := public.tenant_support_access_policy_v1('denied_resource_scopes');
BEGIN
  IF jsonb_typeof(scopes) IS DISTINCT FROM 'array' OR scopes = '[]'::jsonb
     OR jsonb_typeof(denied) IS DISTINCT FROM 'array'
     OR NOT (scopes <@ '["support.read","support.write"]'::jsonb)
     OR denied ?| ARRAY(SELECT jsonb_array_elements_text(scopes)) THEN
    RAISE EXCEPTION 'support_access_scope_denied' USING ERRCODE = '42501';
  END IF;
  RETURN scopes;
END;
$function$;
REVOKE ALL ON FUNCTION public.support_access_requested_scopes_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.support_access_requested_scopes_v1(jsonb) TO postgres;

-- Use the lifecycle writer's lock order: organization before approval or session.
CREATE FUNCTION public.lock_support_tenant_v1(v_org uuid) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  PERFORM 1 FROM public.organizations WHERE id = v_org FOR SHARE;
  IF NOT FOUND OR EXISTS (SELECT FROM public.organization_lifecycle WHERE organization_id = v_org AND status IN ('closed', 'erased')) THEN
    RAISE EXCEPTION 'tenant_not_available' USING ERRCODE = 'P0002';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.lock_support_tenant_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.lock_support_tenant_v1(uuid) TO postgres;

CREATE OR REPLACE FUNCTION public.support_access_request_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_actor uuid := public.assert_platform_staff_v1('organizations.write');
  v_org uuid := NULLIF(p_args ->> 'organization_id', '')::uuid;
  v_reason text := public.support_access_text_v1(p_args ->> 'reason');
  v_ticket text := public.support_access_text_v1(p_args ->> 'ticket_reference');
  v_case uuid := NULLIF(p_args ->> 'support_case_id', '')::uuid;
  v_minutes integer := COALESCE((p_args ->> 'minutes')::integer, 60);
  v_scopes jsonb := public.support_access_requested_scopes_v1(p_args -> 'resource_scopes');
  v_id uuid;
BEGIN
  IF v_org IS NULL OR v_reason IS NULL OR jsonb_typeof(p_args -> 'reason') <> 'string'
     OR (p_args ? 'allow_changes' AND jsonb_typeof(p_args -> 'allow_changes') <> 'boolean') THEN
    RAISE EXCEPTION 'support_access_request_invalid' USING ERRCODE = '22023';
  END IF;
  IF v_ticket IS NULL OR jsonb_typeof(p_args -> 'ticket_reference') <> 'string' THEN
    RAISE EXCEPTION 'support_access_ticket_required' USING ERRCODE = '22023';
  END IF;
  PERFORM public.lock_support_tenant_v1(v_org);
  IF v_case IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.support_cases c WHERE c.id = v_case AND c.organization_id = v_org) THEN
    RAISE EXCEPTION 'support_access_case_not_found' USING ERRCODE = '42501';
  END IF;
  IF v_minutes < 1 OR v_minutes > COALESCE((public.tenant_support_access_policy_v1('max_minutes') #>> '{}')::integer, 0)
     OR v_minutes > public.tenant_lifecycle_policy_v1('support_session_max_minutes') THEN
    RAISE EXCEPTION 'support_access_length_not_allowed' USING ERRCODE = '22023';
  END IF;
  IF NOT (v_scopes ? 'support.read') OR (v_scopes ? 'support.write') IS DISTINCT FROM COALESCE((p_args ->> 'allow_changes')::boolean, false) THEN
    RAISE EXCEPTION 'support_access_scope_denied' USING ERRCODE = '42501';
  END IF;
  UPDATE public.tenant_support_access_requests SET status = 'expired'
  WHERE requested_by = v_actor AND organization_id = v_org AND status IN ('pending', 'approved')
    AND created_at + make_interval(mins => minutes) <= statement_timestamp();
  INSERT INTO public.tenant_support_access_requests
    (organization_id, requested_by, reason, ticket_reference, support_case_id, requested_resource_scopes, allow_changes, minutes)
  VALUES (v_org, v_actor, v_reason, v_ticket, v_case, v_scopes, COALESCE((p_args ->> 'allow_changes')::boolean, false), v_minutes)
  RETURNING id INTO v_id;
  PERFORM public.log_decision(v_org, 'tenant_support_access', 'tenant_support_access_request', v_id,
    'request', 'pending', 'support_access_request_v1', public.current_correlation_id(),
    jsonb_build_object('actor_user_id', v_actor, 'resource_scopes', v_scopes));
  RETURN jsonb_build_object('ok', true, 'request_id', v_id, 'status', 'pending');
END;
$function$;

CREATE OR REPLACE FUNCTION public.support_access_approve_v1(p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_actor uuid := public.assert_platform_staff_v1('organizations.write');
  v_request public.tenant_support_access_requests;
BEGIN
  PERFORM public.lock_support_tenant_v1(organization_id) FROM public.tenant_support_access_requests WHERE id = p_request_id;
  SELECT * INTO v_request FROM public.tenant_support_access_requests WHERE id = p_request_id FOR UPDATE;
  IF v_request.id IS NULL OR v_request.status <> 'pending'
     OR v_request.requested_by = v_actor OR v_request.created_at + make_interval(mins => v_request.minutes) <= statement_timestamp() THEN RAISE EXCEPTION 'support_access_request_not_pending' USING ERRCODE = '42501'; END IF;
  UPDATE public.tenant_support_access_requests
  SET status = 'approved', approved_by = v_actor, approved_at = statement_timestamp()
  WHERE id = p_request_id RETURNING * INTO v_request;
  PERFORM public.log_decision(v_request.organization_id, 'tenant_support_access', 'tenant_support_access_request', p_request_id,
    'approve', 'approved', 'support_access_approve_v1', public.current_correlation_id(),
    jsonb_build_object('actor_user_id', v_actor));
  RETURN jsonb_build_object('ok', true, 'request_id', p_request_id, 'status', v_request.status);
END;
$function$;

CREATE OR REPLACE FUNCTION public.support_access_revoke_v1(p_organization_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_count integer;
BEGIN
  IF public.assert_own_tenant_v1('organizations.write') IS DISTINCT FROM p_organization_id THEN
    RAISE EXCEPTION 'support_access_revoke_denied' USING ERRCODE = '42501';
  END IF;
  -- Take the request lock before the session lock, in the same order as start.
  UPDATE public.tenant_support_access_requests
  SET status = 'revoked', revoked_at = statement_timestamp()
  WHERE organization_id = p_organization_id AND (status IN ('pending', 'approved') OR
    (status = 'started' AND id IN (SELECT support_access_request_id FROM public.tenant_support_sessions
      WHERE organization_id = p_organization_id AND ended_at IS NULL AND expires_at > statement_timestamp())));
  UPDATE public.tenant_support_sessions
  SET ended_at = LEAST(statement_timestamp(), expires_at), ended_by = v_actor
  WHERE organization_id = p_organization_id AND ended_at IS NULL AND expires_at > statement_timestamp();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM public.log_decision(p_organization_id, 'tenant_support_access', 'tenant_support_session', p_organization_id,
    'revoke', 'revoked', 'support_access_revoke_v1', public.current_correlation_id(),
    jsonb_build_object('actor_user_id', v_actor, 'sessions_ended', v_count));
  RETURN jsonb_build_object('ok', true, 'sessions_ended', v_count);
END;
$function$;

REVOKE ALL ON FUNCTION public.support_access_request_v1(jsonb), public.support_access_approve_v1(uuid), public.support_access_revoke_v1(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.support_access_request_v1(jsonb), public.support_access_approve_v1(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.support_access_revoke_v1(uuid) TO authenticated;

-- The batch persists erase_after even on its final call. A migration saving a
-- resume cursor is bookkeeping only. Scrub once on the next real checkpoint.
ALTER TABLE public.organization_lifecycle ADD COLUMN support_scrubbed boolean NOT NULL DEFAULT false;
CREATE FUNCTION public.erase_support_requests_v1() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  IF to_jsonb(NEW)->>'erase_resume_step' IS NOT NULL AND to_jsonb(OLD)->>'erase_resume_step' IS NULL THEN
    RETURN NEW;
  END IF;
  IF to_regprocedure('public.tenant_assert_erasure_unheld_v1(uuid)') IS NOT NULL THEN
    PERFORM public.tenant_assert_erasure_unheld_v1(NEW.organization_id);
  ELSIF to_regclass('public.retention_legal_holds') IS NOT NULL THEN
    RAISE EXCEPTION 'tenant_erasure_preflight_unavailable' USING ERRCODE = '55000';
  END IF;
  UPDATE public.tenant_support_access_requests SET reason = 'Erased', ticket_reference = 'Erased'
  WHERE organization_id = NEW.organization_id;
  -- A resumed batch may already have passed the decision log.
  UPDATE public.decision_log SET decision_reason = CASE WHEN decision_reason IS NOT NULL THEN 'Erased' END,
    decision_inputs = public.jsonb_without_personal_data_v1(decision_inputs)
  WHERE organization_id = NEW.organization_id AND resource_type = 'tenant_support_access_request';
  NEW.support_scrubbed := true;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.erase_support_requests_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.erase_support_requests_v1() TO postgres;
CREATE TRIGGER erase_support_requests BEFORE UPDATE OF erase_after ON public.organization_lifecycle
  FOR EACH ROW WHEN (NEW.status = 'closed' AND NEW.erase_step > 0 AND NOT OLD.support_scrubbed)
  EXECUTE FUNCTION public.erase_support_requests_v1();

-- The same ticket can also occur in nested decision inputs.
CREATE OR REPLACE FUNCTION public.jsonb_without_personal_data_v1(p_value jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
BEGIN
  RETURN CASE jsonb_typeof(p_value)
    WHEN 'object' THEN (
      SELECT COALESCE(jsonb_object_agg(e.key, public.jsonb_without_personal_data_v1(e.value)), '{}'::jsonb)
      FROM jsonb_each(p_value) e
      WHERE lower(e.key) !~ '(name|phone|mobile|email|address|district|line1|line2|raw_input|building|short_code|postal|direction|note|comment|summary|message|instruction|identity|national|signature|geostamp|coordinate|latitude|longitude|^lat$|^lng$|^lon$|location|contacts|^contact$|(^|_)recipients?$|^to$|^cc$|^body$|^text$|^subject$|^ip$|user_agent|reason|^ticket_reference$|title|description)')
    WHEN 'array' THEN (
      SELECT COALESCE(jsonb_agg(public.jsonb_without_personal_data_v1(e.value) ORDER BY e.position), '[]'::jsonb)
      FROM jsonb_array_elements(p_value) WITH ORDINALITY e(value, position))
    ELSE p_value END;
END;
$function$;
REVOKE ALL ON FUNCTION public.jsonb_without_personal_data_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.jsonb_without_personal_data_v1(jsonb) TO postgres;

COMMIT;
