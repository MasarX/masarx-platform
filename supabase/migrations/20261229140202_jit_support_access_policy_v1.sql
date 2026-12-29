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
      "default_resource_scopes":{"type":"array","items":{"type":"string","minLength":1},"uniqueItems":true},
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
  'migration:20261229140202_jit_support_access_policy_v1.sql', 1,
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
  ('approved', 'Approved', 'Approved and active or ready to start', 20),
  ('rejected', 'Rejected', 'Rejected by an approver', 30),
  ('revoked', 'Revoked', 'Ended by the tenant or platform', 40),
  ('expired', 'Expired', 'No longer usable', 50)
) AS v(value, label, description, sort_order)
WHERE d.category = 'tenant_support_access_request_status'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

CREATE TABLE public.tenant_support_access_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  requested_by uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  ticket_reference text,
  support_case_id uuid REFERENCES public.support_cases(id) ON DELETE SET NULL,
  requested_resource_scopes jsonb NOT NULL DEFAULT '["support.read"]'::jsonb,
  allow_changes boolean NOT NULL DEFAULT false,
  minutes integer NOT NULL CHECK (minutes BETWEEN 1 AND 1440),
  status text NOT NULL DEFAULT 'pending',
  approved_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  rejected_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  CONSTRAINT tenant_support_access_requests_link_ck CHECK (
    ticket_reference IS NULL OR btrim(ticket_reference) <> ''
  ),
  CONSTRAINT tenant_support_access_requests_scopes_ck CHECK (jsonb_typeof(requested_resource_scopes) = 'array'),
  CONSTRAINT tenant_support_access_requests_status_ck CHECK (status = lower(status))
);
ALTER TABLE public.tenant_support_sessions
  ADD COLUMN IF NOT EXISTS support_access_request_id uuid
    REFERENCES public.tenant_support_access_requests(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS requested_resource_scopes jsonb
    NOT NULL DEFAULT '["support.read"]'::jsonb;
CREATE INDEX IF NOT EXISTS tenant_support_sessions_request_idx
  ON public.tenant_support_sessions (support_access_request_id)
  WHERE support_access_request_id IS NOT NULL;
CREATE INDEX tenant_support_access_requests_org_idx
  ON public.tenant_support_access_requests (organization_id, created_at DESC);
CREATE INDEX tenant_support_access_requests_case_idx
  ON public.tenant_support_access_requests (support_case_id) WHERE support_case_id IS NOT NULL;
CREATE UNIQUE INDEX tenant_support_access_requests_pending_idx
  ON public.tenant_support_access_requests (organization_id, requested_by)
  WHERE status = 'pending';

ALTER TABLE public.tenant_support_access_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.tenant_support_access_requests FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.tenant_support_access_requests TO postgres;
CREATE POLICY tenant_support_access_requests_internal ON public.tenant_support_access_requests
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'tenant_support_access_requests', TRUE, TRUE, TRUE,
  'JIT support access request and approval ledger. Mutations use RPCs and decision_log.')
ON CONFLICT (table_schema, table_name) DO NOTHING;

CREATE OR REPLACE FUNCTION public.tenant_support_access_policy_v1(p_key text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $$
  SELECT public.resolve_settings_merged('tenant_support_access_policy', 'global', NULL) -> p_key
$$;
REVOKE ALL ON FUNCTION public.tenant_support_access_policy_v1(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_support_access_policy_v1(text) TO postgres;

CREATE OR REPLACE FUNCTION public.support_access_requested_scopes_v1(p_scopes jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path TO pg_catalog, pg_temp
AS $function$
BEGIN
  IF p_scopes IS NULL OR jsonb_typeof(p_scopes) <> 'array' OR jsonb_array_length(p_scopes) = 0 THEN
    RETURN '["support.read"]'::jsonb;
  END IF;
  RETURN COALESCE((SELECT jsonb_agg(to_jsonb(value) ORDER BY value)
    FROM (SELECT DISTINCT btrim(value) AS value FROM jsonb_array_elements_text(p_scopes)
          WHERE btrim(value) <> '') s), '["support.read"]'::jsonb);
END;
$function$;
REVOKE ALL ON FUNCTION public.support_access_requested_scopes_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.support_access_requested_scopes_v1(jsonb) TO postgres;

CREATE OR REPLACE FUNCTION public.support_access_resource_allowed_v1(p_resource_scope text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.support_session_for_user_v1(auth.uid()) s
    WHERE s.id IS NOT NULL
      AND public.support_access_requested_scopes_v1(s.requested_resource_scopes) ? p_resource_scope
      AND NOT (public.tenant_support_access_policy_v1('denied_resource_scopes') ? p_resource_scope)
  )
$$;
REVOKE ALL ON FUNCTION public.support_access_resource_allowed_v1(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.support_access_resource_allowed_v1(text) TO postgres;

CREATE OR REPLACE FUNCTION public.support_access_request_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_actor uuid := public.assert_platform_staff_v1('organizations.write');
  v_org uuid := NULLIF(p_args ->> 'organization_id', '')::uuid;
  v_reason text := NULLIF(btrim(p_args ->> 'reason'), '');
  v_ticket text := NULLIF(btrim(p_args ->> 'ticket_reference'), '');
  v_case uuid := NULLIF(p_args ->> 'support_case_id', '')::uuid;
  v_minutes integer := COALESCE((p_args ->> 'minutes')::integer, 60);
  v_scopes jsonb := public.support_access_requested_scopes_v1(p_args -> 'resource_scopes');
  v_id uuid;
BEGIN
  IF v_org IS NULL OR v_reason IS NULL THEN RAISE EXCEPTION 'support_access_request_invalid' USING ERRCODE = '22023'; END IF;
  IF v_ticket IS NULL THEN RAISE EXCEPTION 'support_access_ticket_required' USING ERRCODE = '22023'; END IF;
  IF v_case IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.support_cases c WHERE c.id = v_case AND c.organization_id = v_org) THEN
    RAISE EXCEPTION 'support_access_case_not_found' USING ERRCODE = '42501';
  END IF;
  IF v_minutes < 1 OR v_minutes > (public.tenant_support_access_policy_v1('max_minutes') #>> '{}')::integer THEN
    RAISE EXCEPTION 'support_access_length_not_allowed' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(v_scopes) s
             WHERE public.tenant_support_access_policy_v1('denied_resource_scopes') ? s) THEN
    RAISE EXCEPTION 'support_access_scope_denied' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.tenant_support_access_requests
    (organization_id, requested_by, reason, ticket_reference, support_case_id, requested_resource_scopes, allow_changes, minutes)
  VALUES (v_org, v_actor, v_reason, v_ticket, v_case, v_scopes, COALESCE((p_args ->> 'allow_changes')::boolean, false), v_minutes)
  RETURNING id INTO v_id;
  PERFORM public.log_decision(v_org, 'tenant_support_access', 'tenant_support_access_request', v_id,
    'request', 'pending', 'support_access_request_v1', public.current_correlation_id(),
    jsonb_build_object('actor_user_id', v_actor, 'ticket_reference', v_ticket, 'resource_scopes', v_scopes), v_reason);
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
  SELECT * INTO v_request FROM public.tenant_support_access_requests WHERE id = p_request_id FOR UPDATE;
  IF v_request.id IS NULL OR v_request.status <> 'pending' THEN RAISE EXCEPTION 'support_access_request_not_pending' USING ERRCODE = '42501'; END IF;
  UPDATE public.tenant_support_access_requests
  SET status = 'approved', approved_by = v_actor, approved_at = statement_timestamp(), updated_at = statement_timestamp()
  WHERE id = p_request_id RETURNING * INTO v_request;
  PERFORM public.log_decision(v_request.organization_id, 'tenant_support_access', 'tenant_support_access_request', p_request_id,
    'approve', 'approved', 'support_access_approve_v1', public.current_correlation_id(),
    jsonb_build_object('actor_user_id', v_actor, 'ticket_reference', v_request.ticket_reference));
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
  IF v_actor IS NULL OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR public.current_user_org_id() IS DISTINCT FROM p_organization_id
     OR NOT public.user_has_capability_v1('organizations.write') THEN
    RAISE EXCEPTION 'support_access_revoke_denied' USING ERRCODE = '42501';
  END IF;
  UPDATE public.tenant_support_sessions
  SET ended_at = LEAST(statement_timestamp(), expires_at), ended_by = v_actor
  WHERE organization_id = p_organization_id AND ended_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  UPDATE public.tenant_support_access_requests
  SET status = 'revoked', revoked_at = statement_timestamp(), updated_at = statement_timestamp()
  WHERE organization_id = p_organization_id AND status = 'approved';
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

COMMIT;
