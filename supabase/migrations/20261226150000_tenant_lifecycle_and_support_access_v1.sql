-- Tenant lifecycle and support access.
--
--   organization_lifecycle     suspend, close and erase a tenant. No row means active. It is separate from
--                              organizations.billing_status: access needs both to allow it, so a payment never
--                              reopens a tenant that staff suspended.
--   tenant_support_sessions    time-limited support access. While one is open the staff member is narrowed to
--                              that one tenant, and is view-only unless it was opened with changes allowed.
--
-- Effective grants: both tables are internal (postgres only). Browser roles reach them through the api
-- functions below, granted to authenticated and service_role. anon has none.
-- Rollback-safe: existing signatures, columns and grants stay, and without rows nothing changes.
BEGIN;
SET LOCAL lock_timeout = '30s';

-------------------------------------------------------------------------------
-- Configuration and lookups
-------------------------------------------------------------------------------

INSERT INTO public.settings_category_registry (
  category, description, requires_schema, requires_global_default,
  side_effecting, safe_missing_behavior, allowed_scopes
) VALUES (
  'tenant_lifecycle_policy', 'Closure notice, support access length and when a tenant needs attention.',
  TRUE, TRUE, FALSE, 'hard_fail', '["global"]'::jsonb
);

INSERT INTO public.schema_registry (category, version, schema, description, examples, is_active)
VALUES (
  'tenant_lifecycle_policy', 1,
  '{
    "$schema": "http://json-schema.org/draft-07/schema#",
    "title": "Tenant Lifecycle Policy",
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "version": {"const": 1},
      "closure_notice_days": {"type": "integer", "minimum": 0, "maximum": 365},
      "support_session_max_minutes": {"type": "integer", "minimum": 5, "maximum": 1440},
      "attention_failed_work_7d": {"type": "integer", "minimum": 1, "maximum": 100000}
    },
    "required": ["version", "closure_notice_days", "support_session_max_minutes", "attention_failed_work_7d"]
  }'::jsonb,
  'Closure notice, support access length and the failed work that flags a tenant.',
  '[{"version":1,"closure_notice_days":30,"support_session_max_minutes":240,"attention_failed_work_7d":5}]'::jsonb,
  TRUE
);

SELECT public.upsert_settings_value_v1('tenant_lifecycle_policy', 'global', NULL,
  '{"version":1,"closure_notice_days":30,"support_session_max_minutes":240,"attention_failed_work_7d":5}'::jsonb,
  'migration:20261226150000_tenant_lifecycle_and_support_access_v1.sql', 1, 'Default tenant lifecycle policy');

INSERT INTO public.lookup_definitions (category, description)
VALUES ('organization_lifecycle_status', 'Whether an organization can use the platform')
ON CONFLICT DO NOTHING;

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order, is_default, status, metadata)
SELECT d.id, v.value, v.label, v.description, v.sort_order, v.value = 'active', 'active', v.metadata::jsonb
FROM public.lookup_definitions d
JOIN (VALUES
  ('organization_lifecycle_status', 'active', 'Active', 'Works normally', 10, '{"tone":"good"}'),
  ('organization_lifecycle_status', 'suspended', 'Suspended', 'Access is blocked and can be restored', 20, '{"tone":"danger"}'),
  ('organization_lifecycle_status', 'closing', 'Closing', 'Works until the closure date', 30, '{"tone":"warn"}'),
  ('organization_lifecycle_status', 'closed', 'Closed', 'Access ended', 40, '{"tone":"neutral"}'),
  ('organization_lifecycle_status', 'erased', 'Erased', 'Access ended and personal data removed', 50, '{"tone":"neutral"}')
) AS v(category, value, label, description, sort_order, metadata) ON v.category = d.category
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order, is_default, status)
SELECT d.id, v.value, v.label, v.description, v.sort_order, FALSE, 'active'
FROM public.lookup_definitions d
CROSS JOIN (VALUES
  ('tenant_lifecycle', 'Tenant lifecycle', 'Suspension, reactivation, closure and erasure of a tenant', 9320),
  ('tenant_support_access', 'Tenant support access', 'Support access to a tenant started or ended', 9330),
  ('tenant_export', 'Tenant data export', 'A tenant downloaded its own data', 9340)
) AS v(value, label, description, sort_order)
WHERE d.category = 'decision_category'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

-------------------------------------------------------------------------------
-- Tables
-------------------------------------------------------------------------------

CREATE TABLE public.organization_lifecycle (
  organization_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  status text NOT NULL,
  reason text,
  closure_scheduled_for timestamptz,
  changed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  changed_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  -- Where an erasure continues: the step and the last row it finished. Step 0 removes the stored files;
  -- erase_files holds the ones that staff may delete now.
  erase_step integer NOT NULL DEFAULT 0,
  erase_files jsonb,
  erase_after uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000',
  created_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX organization_lifecycle_changed_by_idx ON public.organization_lifecycle (changed_by);

CREATE TABLE public.tenant_support_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  staff_user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  allow_changes boolean NOT NULL DEFAULT FALSE,
  expires_at timestamptz NOT NULL,
  ended_at timestamptz,
  ended_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
CREATE UNIQUE INDEX tenant_support_sessions_open_idx
  ON public.tenant_support_sessions (staff_user_id) WHERE ended_at IS NULL;
CREATE INDEX tenant_support_sessions_staff_idx ON public.tenant_support_sessions (staff_user_id);
CREATE INDEX tenant_support_sessions_organization_idx
  ON public.tenant_support_sessions (organization_id, created_at DESC);
CREATE INDEX tenant_support_sessions_ended_by_idx ON public.tenant_support_sessions (ended_by);

INSERT INTO public.lookup_column_contracts (table_schema, table_name, column_name, lookup_category)
VALUES ('public', 'organization_lifecycle', 'status', 'organization_lifecycle_status')
ON CONFLICT ON CONSTRAINT lookup_column_contracts_unique DO NOTHING;
CREATE TRIGGER trg_lookup_contract_organization_lifecycle
BEFORE INSERT OR UPDATE OF status ON public.organization_lifecycle
FOR EACH ROW EXECUTE FUNCTION public.enforce_lookup_column_contracts();

ALTER TABLE public.organization_lifecycle ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_support_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.organization_lifecycle, public.tenant_support_sessions
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.organization_lifecycle, public.tenant_support_sessions TO postgres;
CREATE POLICY organization_lifecycle_internal ON public.organization_lifecycle
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
CREATE POLICY tenant_support_sessions_internal ON public.tenant_support_sessions
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES
  ('public', 'organization_lifecycle', TRUE, FALSE, FALSE, 'Current state. Every change is recorded in decision_log.'),
  ('public', 'tenant_support_sessions', TRUE, FALSE, FALSE, 'The rows are the access record. Start and end are also in decision_log.');

-------------------------------------------------------------------------------
-- Who the caller is
-------------------------------------------------------------------------------

CREATE FUNCTION public.organization_access_open_v1(p_organization_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT NOT EXISTS (
      SELECT 1 FROM public.organizations o
      WHERE o.id = p_organization_id AND lower(o.billing_status) = 'suspended')
    AND NOT EXISTS (
      SELECT 1 FROM public.organization_lifecycle l
      WHERE l.organization_id = p_organization_id AND l.status IN ('suspended', 'closed', 'erased'));
$function$;
REVOKE ALL ON FUNCTION public.organization_access_open_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.organization_access_open_v1(uuid) TO postgres;

-- The open support session of a user. Only active platform staff can hold one.
CREATE FUNCTION public.support_session_for_user_v1(p_user_id uuid)
RETURNS public.tenant_support_sessions LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT s FROM public.tenant_support_sessions s
  JOIN public.users u ON u.id = s.staff_user_id
  WHERE s.staff_user_id = p_user_id AND s.ended_at IS NULL AND s.expires_at > statement_timestamp()
    AND u.access_scope_type = 'platform' AND lower(u.status) = 'active';
$function$;
REVOKE ALL ON FUNCTION public.support_session_for_user_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.support_session_for_user_v1(uuid) TO postgres;

CREATE OR REPLACE FUNCTION public.current_user_org_id()
 RETURNS uuid
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  -- Row policies call this once or more per row: PL/pgSQL keeps the plan between calls.
  v_uid UUID := auth.uid();
  v_sub UUID := NULLIF(auth.jwt() ->> 'sub', '')::uuid;
  v_org_id UUID;
BEGIN
  SELECT CASE WHEN u.access_scope_type = 'platform' THEN COALESCE(s.organization_id, u.organization_id)
              ELSE u.organization_id END
    INTO v_org_id
    FROM public.users u
    LEFT JOIN public.organizations o ON o.id = u.organization_id
    LEFT JOIN public.organization_lifecycle l ON l.organization_id = u.organization_id
    LEFT JOIN public.tenant_support_sessions s
      ON s.staff_user_id = u.id AND s.ended_at IS NULL AND s.expires_at > statement_timestamp()
   WHERE u.id = v_uid
     AND lower(COALESCE(u.status, '')) = 'active'
     AND lower(COALESCE(o.billing_status, 'active')) <> 'suspended'
     AND COALESCE(l.status, 'active') NOT IN ('suspended', 'closed', 'erased');

  IF v_org_id IS NULL AND v_sub IS DISTINCT FROM v_uid THEN
    SELECT u.organization_id
      INTO v_org_id
      FROM public.users u
      LEFT JOIN public.organizations o ON o.id = u.organization_id
      LEFT JOIN public.organization_lifecycle l ON l.organization_id = u.organization_id
     WHERE u.id = v_sub
       AND lower(COALESCE(u.status, '')) = 'active'
       AND lower(COALESCE(o.billing_status, 'active')) <> 'suspended'
       AND COALESCE(l.status, 'active') NOT IN ('suspended', 'closed', 'erased');
  END IF;

  RETURN v_org_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.current_user_org_id() FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.current_user_scope_type()
 RETURNS text
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID;
  v_scope TEXT;
BEGIN
  SELECT auth.uid() INTO v_user_id;
  IF v_user_id IS NULL THEN
    RETURN NULL;
  END IF;

  IF public.current_user_org_id() IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT u.access_scope_type
    INTO v_scope
    FROM public.users u
   WHERE u.id = v_user_id;

  -- Support access narrows platform staff to the one tenant.
  IF v_scope = 'platform' AND (public.support_session_for_user_v1(v_user_id)).id IS NOT NULL THEN
    RETURN 'tenant';
  END IF;

  RETURN v_scope;
END;
$function$;
REVOKE ALL ON FUNCTION public.current_user_scope_type() FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.current_user_scope_id()
 RETURNS uuid
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID;
  v_scope_type TEXT;
  v_scope_id UUID;
  v_org_id UUID;
BEGIN
  SELECT auth.uid() INTO v_user_id;
  IF v_user_id IS NULL THEN
    RETURN NULL;
  END IF;

  v_org_id := public.current_user_org_id();
  IF v_org_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT u.access_scope_type, u.access_scope_id
    INTO v_scope_type, v_scope_id
    FROM public.users u
   WHERE u.id = v_user_id;

  IF v_scope_type = 'platform' THEN
    RETURN (public.support_session_for_user_v1(v_user_id)).organization_id;
  END IF;

  IF v_scope_type = 'tenant' AND v_scope_id IS NULL THEN
    RETURN v_org_id;
  END IF;

  RETURN v_scope_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.current_user_scope_id() FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.access_policy_caller_admitted_v1(p_scope_type text, p_scope_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_auth_user_id UUID := auth.uid();
  v_user_status TEXT;
  v_organization_id UUID;
BEGIN
  -- Internal contexts without an end-user JWT keep their existing resolver reach.
  IF v_auth_user_id IS NULL THEN
    RETURN TRUE;
  END IF;

  SELECT u.status, u.organization_id
    INTO v_user_status, v_organization_id
    FROM public.users u
   WHERE u.id = v_auth_user_id
   LIMIT 1;

  IF v_user_status IS NULL OR lower(v_user_status) <> 'active' THEN
    RETURN FALSE;
  END IF;

  IF NOT public.organization_access_open_v1(v_organization_id) THEN
    RETURN FALSE;
  END IF;

  RETURN COALESCE(public.access_policy_scope_is_visible_to_current_user_v1(p_scope_type, p_scope_id), FALSE);
END;
$function$;
REVOKE ALL ON FUNCTION public.access_policy_caller_admitted_v1(text, uuid) FROM PUBLIC;

-- The Console identity follows the support session, and a blocked organization gets its own message.
CREATE OR REPLACE FUNCTION public.ui_me_v1()
RETURNS JSONB
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
SET row_security = on
AS $function$
DECLARE
  v_user_id UUID;
  v_user RECORD;
  v_org RECORD;
  v_session public.tenant_support_sessions;
  v_lifecycle TEXT;
  v_scope_type TEXT;
  v_policy_scope_id UUID;
  v_identity_scope_id UUID;
  v_scope_label TEXT;
  v_policy JSONB;
  v_resolution_id UUID;
  v_roles TEXT[];
  v_caps TEXT[];
BEGIN
  SELECT auth.uid() INTO v_user_id;
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_me_v1 requires authenticated user';
  END IF;

  SELECT * INTO v_user
    FROM public.users
   WHERE id = v_user_id;
  IF v_user.id IS NULL THEN
    RAISE EXCEPTION 'ui_me_v1 requires a Console user profile';
  END IF;

  SELECT l.status INTO v_lifecycle
    FROM public.organization_lifecycle l
   WHERE l.organization_id = v_user.organization_id;
  IF v_lifecycle IN ('closed', 'erased') THEN
    RAISE EXCEPTION 'organization_closed' USING ERRCODE = '42501';
  END IF;

  IF lower(COALESCE(v_user.status, '')) <> 'active' THEN
    RAISE EXCEPTION 'ui_me_v1 requires an active Console user profile';
  END IF;
  IF NOT public.organization_access_open_v1(v_user.organization_id) THEN
    RAISE EXCEPTION 'organization_suspended' USING ERRCODE = '42501';
  END IF;

  v_session := public.support_session_for_user_v1(v_user_id);
  SELECT * INTO v_org
    FROM public.organizations
   WHERE id = COALESCE(v_session.organization_id, v_user.organization_id);
  IF v_org.id IS NULL THEN
    RAISE EXCEPTION 'ui_me_v1 requires an organization profile';
  END IF;

  v_scope_type := public.current_user_scope_type();
  v_policy_scope_id := public.current_user_scope_id();
  v_identity_scope_id := CASE
    WHEN v_scope_type IN ('platform', 'tenant') THEN NULL
    ELSE v_user.access_scope_id
  END;

  SELECT policy, settings_resolution_id
    INTO v_policy, v_resolution_id
    FROM public.resolve_access_control_policy_v1(v_scope_type, v_policy_scope_id, TRUE)
    LIMIT 1;

  v_roles := public.resolve_role_keys_v1(v_policy, v_user_id, v_user.user_type);
  v_caps := public.resolve_capabilities_v1(v_policy, v_roles);

  IF v_scope_type = 'tenant' THEN
    v_scope_label := v_org.name;
  ELSIF v_scope_type = 'client' THEN
    SELECT name INTO v_scope_label
      FROM public.clients
     WHERE id = v_identity_scope_id;
  ELSIF v_scope_type = 'sender' THEN
    SELECT name INTO v_scope_label
      FROM public.senders
     WHERE id = v_identity_scope_id;
  ELSE
    v_scope_label := NULL;
  END IF;

  RETURN jsonb_build_object(
    'user', jsonb_build_object(
      'id', v_user.id,
      'email', v_user.email,
      'name', v_user.full_name,
      'user_type', v_user.user_type
    ),
    'org', jsonb_build_object(
      'id', v_org.id,
      'name', v_org.name
    ),
    'access_scope', jsonb_build_object(
      'scope_type', v_scope_type,
      'scope_id', v_identity_scope_id,
      'scope_label', v_scope_label
    ),
    'locale', COALESCE(v_org.locale, 'en-US'),
    'timezone', COALESCE(v_org.timezone, 'UTC'),
    'capabilities', COALESCE(v_caps, ARRAY[]::text[]),
    'settings_resolution_id', v_resolution_id,
    'support_session', CASE WHEN v_session.id IS NOT NULL THEN jsonb_build_object(
      'id', v_session.id,
      'organization_id', v_session.organization_id,
      'organization_name', v_org.name,
      'allow_changes', v_session.allow_changes,
      'expires_at', v_session.expires_at
    ) END
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_me_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_me_v1() TO authenticated, service_role;

-------------------------------------------------------------------------------
-- View-only support access
-------------------------------------------------------------------------------

-- A view-only session may read. Of the functions that can write, it may call only the listed reads,
-- which write nothing but their own log, and may end the session.
CREATE FUNCTION request_guard.support_session_allows_v1(p_method text, p_path text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT CASE
    WHEN p_method IN ('GET', 'HEAD', 'OPTIONS') THEN TRUE
    WHEN NOT EXISTS (
      SELECT 1 FROM public.support_session_for_user_v1(auth.uid()) s WHERE s.id IS NOT NULL AND NOT s.allow_changes
    ) THEN TRUE
    WHEN p_path NOT LIKE '/rpc/%' THEN FALSE
    WHEN substr(p_path, 6) = ANY (ARRAY[
      'ui_me_v1', 'ui_list_resource_v1', 'ui_get_trace_v2', 'ui_get_tabular_import_run_v1',
      'ui_get_workflow_run_output_status_v1', 'ui_label_renderer_readiness_v1',
      'ui_list_tenant_invitable_roles_v1', 'ui_list_user_security_actions_v1', 'ui_list_user_sessions_v1',
      'label_designer_get_field_catalog', 'label_designer_get_sample_payload', 'label_designer_list_drafts',
      'list_delivery_slots_v1', 'resolve_access_control_policy_v2', 'support_access_end_v1'
    ]) THEN TRUE
    ELSE COALESCE((
      SELECT bool_and(p.provolatile IN ('s', 'i')) FROM pg_proc p
      WHERE p.pronamespace = 'api'::regnamespace AND p.proname = substr(p_path, 6)), FALSE)
  END;
$function$;
REVOKE ALL ON FUNCTION request_guard.support_session_allows_v1(text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION request_guard.support_session_allows_v1(text, text) TO authenticated;

-- Files are written without a function call, so the same rule applies to them here.
-- ui_rpc_executor has no rights on storage. It is named so that every policy covers both roles.
CREATE POLICY support_view_only_insert ON storage.objects AS RESTRICTIVE FOR INSERT TO authenticated, ui_rpc_executor
  WITH CHECK ((SELECT request_guard.support_session_allows_v1('POST', '/storage')));
CREATE POLICY support_view_only_update ON storage.objects AS RESTRICTIVE FOR UPDATE TO authenticated, ui_rpc_executor
  USING ((SELECT request_guard.support_session_allows_v1('POST', '/storage')));
CREATE POLICY support_view_only_delete ON storage.objects AS RESTRICTIVE FOR DELETE TO authenticated, ui_rpc_executor
  USING ((SELECT request_guard.support_session_allows_v1('POST', '/storage')));

CREATE OR REPLACE FUNCTION request_guard.enforce_privileged_session_v1()
 RETURNS void
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
AS $function$
BEGIN
  IF current_user <> 'authenticated' THEN
    RETURN;
  END IF;
  -- This self-only RPC activates a pending account before the user can enroll.
  IF current_setting('request.path', true) = '/rpc/tenant_user_invite_accept_v1'
     AND current_setting('request.method', true) = 'POST' THEN
    RETURN;
  END IF;
  IF NOT request_guard.privileged_session_allowed_v1() THEN
    RAISE EXCEPTION 'mfa_required' USING ERRCODE = 'PT403';
  END IF;
  IF NOT request_guard.support_session_allows_v1(
       COALESCE(current_setting('request.method', true), ''), COALESCE(current_setting('request.path', true), '')) THEN
    RAISE EXCEPTION 'support_access_view_only' USING ERRCODE = 'PT403';
  END IF;
END;
$function$;

-------------------------------------------------------------------------------
-- Webhooks and API keys stop with the organization
-------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_webhook_source_by_token(p_token text)
 RETURNS TABLE(id uuid, source_identifier text, provider_type text, organization_id uuid, sender_id uuid, client_id uuid, enabled boolean, mapping_config_id uuid)
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
    SELECT
        ws.id,
        ws.source_identifier,
        ws.provider_type,
        ws.organization_id,
        ws.sender_id,
        s.client_id,
        ws.enabled AND public.organization_access_open_v1(ws.organization_id),
        ws.mapping_config_id
    FROM public.webhook_sources ws
    LEFT JOIN public.senders s ON s.id = ws.sender_id
    WHERE p_token IS NULL
       OR (ws.auth_token_hash IS NOT NULL AND extensions.crypt(p_token, ws.auth_token_hash) = ws.auth_token_hash)
    ORDER BY ws.created_at DESC, ws.id DESC
    LIMIT CASE WHEN p_token IS NULL THEN 10 ELSE 1 END
$function$;

-------------------------------------------------------------------------------
-- Callers
-------------------------------------------------------------------------------

-- Platform staff with the capability, outside a support session.
CREATE FUNCTION public.assert_platform_staff_v1(p_capability text)
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
BEGIN
  IF auth.uid() IS NULL OR NOT COALESCE(public.is_platform_user(), FALSE)
     OR NOT COALESCE(public.user_has_capability_v1(p_capability), FALSE) THEN
    RAISE EXCEPTION 'platform_staff_required: %', p_capability USING ERRCODE = '42501';
  END IF;
  RETURN auth.uid();
END;
$function$;
REVOKE ALL ON FUNCTION public.assert_platform_staff_v1(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.assert_platform_staff_v1(text) TO postgres;

-- A user of the organization itself. Support staff visiting it cannot act as the customer.
CREATE FUNCTION public.assert_own_tenant_v1(p_capability text)
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_org uuid := public.current_user_org_id();
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR (public.support_session_for_user_v1(auth.uid())).id IS NOT NULL
     OR NOT COALESCE(public.user_has_capability_v1(p_capability), FALSE) THEN
    RAISE EXCEPTION 'tenant_user_required: %', p_capability USING ERRCODE = '42501';
  END IF;
  RETURN v_org;
END;
$function$;
REVOKE ALL ON FUNCTION public.assert_own_tenant_v1(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.assert_own_tenant_v1(text) TO postgres;

CREATE FUNCTION public.tenant_lifecycle_policy_v1(p_key text)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
  SELECT (public.resolve_settings_merged('tenant_lifecycle_policy', 'global', NULL) ->> p_key)::integer;
$function$;
REVOKE ALL ON FUNCTION public.tenant_lifecycle_policy_v1(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_lifecycle_policy_v1(text) TO postgres;

-------------------------------------------------------------------------------
-- Reads
-------------------------------------------------------------------------------

CREATE FUNCTION public.support_session_json_v1(p_session public.tenant_support_sessions, p_can_end boolean)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT jsonb_build_object(
    'id', (p_session).id,
    'organization_id', (p_session).organization_id,
    'organization_name', (SELECT o.name FROM public.organizations o WHERE o.id = (p_session).organization_id),
    'staff_name', (SELECT u.full_name FROM public.users u WHERE u.id = (p_session).staff_user_id),
    'reason', (p_session).reason,
    'allow_changes', (p_session).allow_changes,
    'started_at', (p_session).created_at,
    'expires_at', (p_session).expires_at,
    'ended_at', (p_session).ended_at,
    'ended_by_name', (SELECT u.full_name FROM public.users u WHERE u.id = (p_session).ended_by),
    'status', s.status,
    'can_end', p_can_end AND s.status = 'active')
  FROM (SELECT CASE WHEN (p_session).ended_at IS NOT NULL THEN 'ended'
    WHEN (p_session).expires_at <= statement_timestamp() THEN 'expired' ELSE 'active' END AS status) s;
$function$;
REVOKE ALL ON FUNCTION public.support_session_json_v1(public.tenant_support_sessions, boolean)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.support_session_json_v1(public.tenant_support_sessions, boolean) TO postgres;

CREATE FUNCTION public.support_sessions_json_v1(p_organization_id uuid, p_can_end boolean)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT COALESCE(jsonb_agg(public.support_session_json_v1(s, p_can_end) ORDER BY s.created_at DESC), '[]'::jsonb)
  FROM (
    SELECT * FROM public.tenant_support_sessions t
    WHERE p_organization_id IS NULL OR t.organization_id = p_organization_id
    ORDER BY t.created_at DESC LIMIT 200
  ) s;
$function$;
REVOKE ALL ON FUNCTION public.support_sessions_json_v1(uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.support_sessions_json_v1(uuid, boolean) TO postgres;

-- One row per tenant. Each figure is counted once for all tenants.
CREATE FUNCTION public.platform_tenant_rows_v1(p_organization_id uuid, p_own_organization_id uuid)
RETURNS SETOF jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  WITH people AS (
    SELECT u.organization_id, count(*) FILTER (WHERE lower(u.status) = 'active') AS active_users,
      max(u.last_login_at) AS last_login_at
    FROM public.users u
    WHERE p_organization_id IS NULL OR u.organization_id = p_organization_id
    GROUP BY 1
  ), volume AS (
    SELECT s.organization_id, count(*) FILTER (WHERE s.created_at > now() - interval '30 days') AS recent,
      count(*) FILTER (WHERE s.created_at <= now() - interval '30 days') AS previous, max(s.created_at) AS last_at
    FROM public.shipments s
    WHERE s.created_at > now() - interval '60 days'
      AND (p_organization_id IS NULL OR s.organization_id = p_organization_id)
    GROUP BY 1
  ), exceptions AS (
    SELECT t.organization_id, count(*) AS open
    FROM public.manual_review_tasks t
    WHERE t.resolved_at IS NULL AND (p_organization_id IS NULL OR t.organization_id = p_organization_id)
    GROUP BY 1
  ), webhooks AS (
    SELECT w.organization_id, count(*) AS failed
    FROM public.webhook_inbox w
    WHERE w.created_at > now() - interval '7 days' AND w.processing_status = 'failed'
      AND (p_organization_id IS NULL OR w.organization_id = p_organization_id)
    GROUP BY 1
  ), runs AS (
    SELECT lower(COALESCE(r.context ->> 'organization_id', r.context #>> '{payload,organization_id}')) AS organization_id,
      count(*) AS failed
    FROM public.workflow_runs r
    WHERE r.created_at > now() - interval '7 days' AND r.workflow_status = 'failed'
    GROUP BY 1
  )
  SELECT jsonb_build_object(
    'id', o.id, 'name', o.name, 'slug', o.slug,
    'lifecycle_status', COALESCE(l.status, 'active'),
    'lifecycle_reason', l.reason,
    'lifecycle_changed_at', l.changed_at,
    'closure_scheduled_for', l.closure_scheduled_for,
    'billing_status', o.billing_status,
    'created_at', o.created_at,
    'is_own_organization', o.id = p_own_organization_id,
    'active_users', COALESCE(p.active_users, 0),
    'last_activity_at', GREATEST(p.last_login_at, v.last_at),
    'shipments_30d', COALESCE(v.recent, 0),
    'shipments_prev_30d', COALESCE(v.previous, 0),
    'open_exceptions', COALESCE(e.open, 0),
    'failed_webhooks_7d', COALESCE(w.failed, 0),
    'failed_runs_7d', COALESCE(r.failed, 0),
    'health', CASE
      WHEN NOT public.organization_access_open_v1(o.id) THEN 'blocked'
      WHEN COALESCE(w.failed, 0) + COALESCE(r.failed, 0) >= public.tenant_lifecycle_policy_v1('attention_failed_work_7d')
        OR (COALESCE(v.previous, 0) > 0 AND COALESCE(v.recent, 0) = 0) THEN 'attention'
      ELSE 'good' END,
    'support_session_active', EXISTS (
      SELECT 1 FROM public.tenant_support_sessions s
      WHERE s.organization_id = o.id AND s.ended_at IS NULL AND s.expires_at > statement_timestamp()))
  FROM public.organizations o
  LEFT JOIN public.organization_lifecycle l ON l.organization_id = o.id
  LEFT JOIN people p ON p.organization_id = o.id
  LEFT JOIN volume v ON v.organization_id = o.id
  LEFT JOIN exceptions e ON e.organization_id = o.id
  LEFT JOIN webhooks w ON w.organization_id = o.id
  LEFT JOIN runs r ON r.organization_id = o.id::text
  -- The all-zero organization owns shared records. It is not a tenant.
  WHERE o.id <> '00000000-0000-0000-0000-000000000000' AND (p_organization_id IS NULL OR o.id = p_organization_id)
  ORDER BY lower(o.name), o.id;
$function$;
REVOKE ALL ON FUNCTION public.platform_tenant_rows_v1(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.platform_tenant_rows_v1(uuid, uuid) TO postgres;

CREATE FUNCTION public.ui_platform_tenants_v1()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
BEGIN
  PERFORM public.assert_platform_staff_v1('organizations.read');
  RETURN jsonb_build_object('generated_at', statement_timestamp(), 'tenants', COALESCE((
    SELECT jsonb_agg(t) FROM public.platform_tenant_rows_v1(NULL, public.current_user_org_id()) AS t), '[]'::jsonb));
END;
$function$;

CREATE FUNCTION public.tenant_allowed_actions_v1(p_status text, p_scheduled timestamptz)
RETURNS text[] LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT array_remove(ARRAY[
    CASE WHEN p_status IN ('active', 'closing', 'suspended') THEN 'support_access' END,
    CASE WHEN p_status IN ('active', 'closing') THEN 'suspend' END,
    CASE WHEN p_status = 'suspended' THEN 'reactivate' END,
    CASE WHEN p_status IN ('active', 'suspended') AND p_scheduled IS NULL THEN 'schedule_closure' END,
    CASE WHEN p_status IN ('closing', 'suspended') AND p_scheduled IS NOT NULL THEN 'cancel_closure' END,
    CASE WHEN p_status IN ('closing', 'suspended') AND p_scheduled <= statement_timestamp() THEN 'close' END,
    CASE WHEN p_status = 'closed' THEN 'erase' END
  ], NULL);
$function$;
REVOKE ALL ON FUNCTION public.tenant_allowed_actions_v1(text, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_allowed_actions_v1(text, timestamptz) TO postgres;

CREATE FUNCTION public.ui_platform_tenant_detail_v1(p_organization_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_tenant jsonb;
  v_can_write boolean;
BEGIN
  PERFORM public.assert_platform_staff_v1('organizations.read');
  v_can_write := public.user_has_capability_v1('organizations.write');
  SELECT t INTO v_tenant FROM public.platform_tenant_rows_v1(p_organization_id, public.current_user_org_id()) AS t
  WHERE p_organization_id IS NOT NULL;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002';
  END IF;

  RETURN jsonb_build_object(
    'tenant', v_tenant,
    -- Staff cannot lock themselves out of their own organization.
    'allowed_actions', CASE WHEN v_can_write AND NOT (v_tenant ->> 'is_own_organization')::boolean
      THEN to_jsonb(public.tenant_allowed_actions_v1(v_tenant ->> 'lifecycle_status', (v_tenant ->> 'closure_scheduled_for')::timestamptz))
      ELSE '[]'::jsonb END,
    'history', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', h.id, 'at', h.at, 'action', h.action, 'reason', h.reason,
        'actor_name', (SELECT u.full_name FROM public.users u WHERE u.id = h.actor)) ORDER BY h.at DESC)
      FROM (
        SELECT d.id, d.timestamp AS at, d.decision_point AS action, d.decision_reason AS reason,
          (d.decision_inputs ->> 'actor_user_id')::uuid AS actor
        FROM public.decision_log d
        WHERE d.organization_id = p_organization_id AND d.decision_category = 'tenant_lifecycle'
        ORDER BY d.timestamp DESC LIMIT 100
      ) h), '[]'::jsonb),
    'sessions', public.support_sessions_json_v1(p_organization_id, v_can_write),
    'support_session_max_minutes', public.tenant_lifecycle_policy_v1('support_session_max_minutes'),
    'admins', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('name', a.full_name, 'email', a.email) ORDER BY a.full_name)
      FROM (
        SELECT u.full_name, u.email FROM public.users u
        WHERE u.organization_id = p_organization_id AND u.user_type = 'ops_admin' AND lower(u.status) = 'active'
          AND u.access_scope_type = 'tenant'
        ORDER BY u.created_at LIMIT 10
      ) a), '[]'::jsonb));
END;
$function$;

CREATE FUNCTION public.ui_support_access_sessions_v1(p_organization_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
BEGIN
  PERFORM public.assert_platform_staff_v1('organizations.read');
  RETURN jsonb_build_object('sessions', public.support_sessions_json_v1(p_organization_id,
    public.user_has_capability_v1('organizations.write')));
END;
$function$;

-------------------------------------------------------------------------------
-- Support access
-------------------------------------------------------------------------------

CREATE FUNCTION public.support_access_start_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_actor uuid := public.assert_platform_staff_v1('organizations.write');
  v_org uuid := NULLIF(p_args ->> 'organization_id', '')::uuid;
  v_reason text := NULLIF(btrim(p_args ->> 'reason'), '');
  v_minutes integer := (p_args ->> 'minutes')::integer;
  v_changes boolean := COALESCE((p_args ->> 'allow_changes')::boolean, FALSE);
  v_session public.tenant_support_sessions;
BEGIN
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
  END IF;
  IF v_minutes IS NULL OR v_minutes < 1 OR v_minutes > public.tenant_lifecycle_policy_v1('support_session_max_minutes') THEN
    RAISE EXCEPTION 'support_session_length_not_allowed' USING ERRCODE = '22023';
  END IF;
  IF v_org = public.current_user_org_id() THEN
    RAISE EXCEPTION 'own_organization' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.organizations o LEFT JOIN public.organization_lifecycle l ON l.organization_id = o.id
    WHERE o.id = v_org AND o.id <> '00000000-0000-0000-0000-000000000000' AND COALESCE(l.status, 'active') NOT IN ('closed', 'erased')
  ) THEN
    RAISE EXCEPTION 'tenant_not_available' USING ERRCODE = 'P0002';
  END IF;

  -- An expired session still holds the one open slot.
  UPDATE public.tenant_support_sessions SET ended_at = expires_at
  WHERE staff_user_id = v_actor AND ended_at IS NULL AND expires_at <= statement_timestamp();
  INSERT INTO public.tenant_support_sessions (organization_id, staff_user_id, reason, allow_changes, expires_at)
  VALUES (v_org, v_actor, v_reason, v_changes, statement_timestamp() + make_interval(mins => v_minutes))
  RETURNING * INTO v_session;

  PERFORM public.log_decision(v_org, 'tenant_support_access', 'tenant_support_session', v_session.id,
    'start', 'started', 'support_access_start_v1', public.current_correlation_id(),
    jsonb_build_object('actor_user_id', v_actor, 'expires_at', v_session.expires_at, 'allow_changes', v_changes), v_reason);
  RETURN jsonb_build_object('ok', TRUE, 'session', public.support_session_json_v1(v_session, TRUE));
END;
$function$;

-- The staff member, other platform staff, or an administrator of the visited organization may end it.
CREATE FUNCTION public.support_access_end_v1(p_session_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_session public.tenant_support_sessions;
BEGIN
  SELECT * INTO v_session FROM public.tenant_support_sessions WHERE id = p_session_id FOR UPDATE;
  IF v_actor IS NULL OR v_session.id IS NULL OR NOT COALESCE(
    v_session.staff_user_id = v_actor
      OR ((public.support_session_for_user_v1(v_actor)).id IS NULL
        AND (public.is_platform_user() OR (public.current_user_scope_type() = 'tenant'
          AND public.current_user_org_id() = v_session.organization_id))
        AND public.user_has_capability_v1('organizations.write')), FALSE) THEN
    RAISE EXCEPTION 'support_session_not_found' USING ERRCODE = '42501';
  END IF;

  IF v_session.ended_at IS NULL THEN
    UPDATE public.tenant_support_sessions
    SET ended_at = LEAST(statement_timestamp(), expires_at),
        ended_by = CASE WHEN expires_at > statement_timestamp() THEN v_actor END
    WHERE id = p_session_id RETURNING * INTO v_session;
    PERFORM public.log_decision(v_session.organization_id, 'tenant_support_access', 'tenant_support_session', v_session.id,
      'end', 'ended', 'support_access_end_v1', public.current_correlation_id(), jsonb_build_object('actor_user_id', v_actor));
  END IF;
  RETURN jsonb_build_object('ok', TRUE, 'session', public.support_session_json_v1(v_session, FALSE));
END;
$function$;

-------------------------------------------------------------------------------
-- Erasure
-------------------------------------------------------------------------------

-- Address history is append-only, except when its closed tenant is erased.
CREATE OR REPLACE FUNCTION public.address_versions_immutable_trg_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  IF TG_OP = 'DELETE' AND EXISTS (
    SELECT 1 FROM public.organization_lifecycle l WHERE l.organization_id = OLD.organization_id AND l.status = 'closed'
  ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'address_versions is append-only (immutable); use a new version row instead'
    USING ERRCODE = '2F003';
END;
$function$;

-- Removes keys that hold personal data, at any depth. Everything else stays, such as outcomes and amounts.
CREATE FUNCTION public.jsonb_without_personal_data_v1(p_value jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path TO pg_catalog, public, pg_temp
AS $function$
BEGIN
  RETURN CASE jsonb_typeof(p_value)
    WHEN 'object' THEN (
      SELECT COALESCE(jsonb_object_agg(e.key, public.jsonb_without_personal_data_v1(e.value)), '{}'::jsonb)
      FROM jsonb_each(p_value) e
      WHERE lower(e.key) !~ '(name|phone|mobile|email|address|line1|line2|raw_input|building|short_code|postal|direction|note|comment|summary|message|instruction|identity|national|signature|geostamp|coordinate|latitude|longitude|^lat$|^lng$|^lon$|location)')
    WHEN 'array' THEN (
      SELECT COALESCE(jsonb_agg(public.jsonb_without_personal_data_v1(e.value) ORDER BY e.position), '[]'::jsonb)
      FROM jsonb_array_elements(p_value) WITH ORDINALITY e(value, position))
    ELSE p_value END;
END;
$function$;
REVOKE ALL ON FUNCTION public.jsonb_without_personal_data_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.jsonb_without_personal_data_v1(jsonb) TO postgres;

-- The organization a run belongs to: the one its context names, else the owner of its template.
CREATE FUNCTION public.workflow_run_organization_v1(p_context jsonb, p_workflow_template_id uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT lower(COALESCE(
    NULLIF(p_context ->> 'organization_id', ''),
    NULLIF(p_context #>> '{payload,organization_id}', ''),
    (SELECT CASE t.scope_type
       WHEN 'tenant' THEN t.scope_id
       WHEN 'client' THEN (SELECT c.organization_id FROM public.clients c WHERE c.id = t.scope_id)
       WHEN 'sender' THEN (
         SELECT c.organization_id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE s.id = t.scope_id)
     END::text
     FROM public.workflow_templates t WHERE t.id = p_workflow_template_id)));
$function$;
REVOKE ALL ON FUNCTION public.workflow_run_organization_v1(jsonb, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.workflow_run_organization_v1(jsonb, uuid) TO postgres, service_role;

-- Files of one organization: those in its own folder, those its records point to, and its drivers' applications.
CREATE FUNCTION public.tenant_stored_files_v1(p_organization_id uuid, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
BEGIN
  RETURN (
    SELECT jsonb_agg(jsonb_build_object('bucket', f.bucket_id, 'name', f.name))
    FROM (
      SELECT o.bucket_id, o.name FROM storage.objects o
      WHERE o.name LIKE p_organization_id || '/%' OR o.name LIKE 'bundles/' || p_organization_id || '/%'
      UNION
      SELECT o.bucket_id, o.name FROM public.artifacts a
      JOIN storage.objects o ON o.bucket_id = a.storage_bucket AND o.name = a.storage_key
      WHERE a.organization_id = p_organization_id
      UNION
      SELECT o.bucket_id, o.name FROM public.marketplace_participant_requests p
      JOIN storage.objects o ON o.bucket_id = 'fieldops-evidence' AND o.name LIKE 'driver-applications/' || p.id || '/%'
      WHERE COALESCE(p.approved_organization_id, p.requested_organization_id) = p_organization_id
      LIMIT p_limit
    ) f);
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_stored_files_v1(uuid, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_stored_files_v1(uuid, integer) TO postgres;

-- Files can only be deleted through the Storage API, so the browser of the staff member who erases a tenant
-- deletes them. This returns the files of closed tenants that are being erased, and NULL for everyone else.
CREATE FUNCTION public.tenant_files_to_erase_v1()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
BEGIN
  IF NOT COALESCE(public.is_platform_user(), FALSE)
     OR NOT EXISTS (SELECT 1 FROM public.organization_lifecycle WHERE status = 'closed' AND erase_files IS NOT NULL)
     OR NOT COALESCE(public.user_has_capability_v1('organizations.write'), FALSE) THEN
    RETURN NULL;
  END IF;
  RETURN (
    SELECT jsonb_agg(f.file) FROM public.organization_lifecycle l CROSS JOIN LATERAL jsonb_array_elements(l.erase_files) AS f(file)
    WHERE l.status = 'closed');
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_files_to_erase_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_files_to_erase_v1() TO authenticated;

CREATE POLICY tenant_erase_select ON storage.objects FOR SELECT TO authenticated, ui_rpc_executor
  USING ((SELECT public.tenant_files_to_erase_v1()) @> jsonb_build_array(jsonb_build_object('bucket', bucket_id, 'name', name)));
CREATE POLICY tenant_erase_delete ON storage.objects FOR DELETE TO authenticated, ui_rpc_executor
  USING ((SELECT public.tenant_files_to_erase_v1()) @> jsonb_build_array(jsonb_build_object('bucket', bucket_id, 'name', name)));

-- The Storage API reads a file before it deletes it. These two rules limit reading to the caller's own
-- organization, so they get the same exception; the rest of each rule stays as it is.
ALTER POLICY fieldops_evidence_authenticated_read_restrictive ON storage.objects USING (
  bucket_id <> 'fieldops-evidence'
  OR name LIKE (public.current_user_org_id())::text || '/%'
  OR (SELECT public.tenant_files_to_erase_v1()) @> jsonb_build_array(jsonb_build_object('bucket', bucket_id, 'name', name)));
ALTER POLICY objects_authenticated_restrict_labels ON storage.objects USING (
  bucket_id <> ALL (ARRAY['labels', 'label-render-assets'])
  OR (bucket_id = 'label-render-assets' AND (
    name LIKE (public.current_user_org_id())::text || '/designer/%' OR name LIKE 'fonts/%' OR name LIKE 'global/%'))
  OR (SELECT public.tenant_files_to_erase_v1()) @> jsonb_build_array(jsonb_build_object('bucket', bucket_id, 'name', name)));

-- Removes personal data of a closed tenant, a few seconds at a time, and returns TRUE when it is finished.
-- Shipments, finance, scans and the audit trail stay; the trail keeps who changed what, without the old values.
CREATE FUNCTION public.tenant_erase_batch_v1(p_organization_id uuid, p_batch integer DEFAULT 500)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_started timestamptz := clock_timestamp();
  v_state public.organization_lifecycle;
  v_step text[];
  v_count integer;
  v_last uuid;
  -- Table, the rows of organization $1, and the new values, or DELETE. ALL in front does every
  -- row at once, for tables without a uuid id.
  v_steps constant text[][] := ARRAY[
    -- Sign-in accounts first, so no one can sign in while the rest runs.
    ['auth.users', 't.id IN (SELECT u.id FROM public.users u WHERE u.organization_id = $1)', 'DELETE'],
    ['public.users', 't.organization_id = $1',
      $$email = 'erased-' || t.id || '@erased.invalid', full_name = 'Erased user', status = 'suspended'$$],
    -- +999 is not assigned to any country. The digits keep the numbers different within a client.
    ['public.recipients', 't.organization_id = $1',
      $$name = 'Erased', email = NULL, external_id = NULL, phone_validation_message = NULL, communication_preferences = NULL,
        phone_number = '+999' || lpad((('x' || substr(md5(t.id::text), 1, 10))::bit(40)::bigint % 100000000000)::text, 11, '0')$$],
    ['public.recipient_channel_sessions', 't.recipient_id IN (SELECT r.id FROM public.recipients r WHERE r.organization_id = $1)', 'ALL DELETE'],
    ['public.address_versions', 't.organization_id = $1', 'DELETE'],
    ['public.addresses', 't.organization_id = $1',
      $$raw_input = 'Erased', normalized_line1 = NULL, normalized_line2 = NULL, line1 = NULL, line2 = NULL, district = NULL,
        postal_code = NULL, building_number = NULL, additional_directions = NULL, sa_short_code = NULL, coordinates = NULL$$],
    ['public.geocodes', 't.organization_id = $1', 'DELETE'],
    ['public.shipments', 't.organization_id = $1',
      'special_instructions = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.shipment_actions', 't.organization_id = $1',
      'notes = NULL, coordinates = NULL, action_data = public.jsonb_without_personal_data_v1(t.action_data)'],
    ['public.scan_events', 't.organization_id = $1',
      'device_id = NULL, coordinates = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.location_pings', 't.organization_id = $1', 'DELETE'],
    ['public.mobile_attestation_events', 't.organization_id = $1', 'DELETE'],
    ['public.mobile_attestation_challenges', 't.organization_id = $1', 'DELETE'],
    ['public.user_devices', 't.organization_id = $1', 'DELETE'],
    -- Proof of delivery, tracking links and labels. Their files are already gone.
    ['public.contactless_pod_submissions', 't.organization_id = $1', 'DELETE'],
    ['public.public_tracking_access_events', 't.organization_id = $1', 'DELETE'],
    ['public.public_tracking_live_cells', 't.client_id IN (SELECT c.id FROM public.clients c WHERE c.organization_id = $1)', 'ALL DELETE'],
    ['public.tracking_sessions', 't.organization_id = $1', 'DELETE'],
    ['public.labels', 't.organization_id = $1',
      'metadata = public.jsonb_without_personal_data_v1(t.metadata), renderer_metadata = public.jsonb_without_personal_data_v1(t.renderer_metadata)'],
    -- Labels of branches and locations, in label_artifacts, hold no personal data and cannot change.
    ['public.label_versions', 't.organization_id = $1 AND t.label_artifact_id IS NULL',
      'metadata = public.jsonb_without_personal_data_v1(t.metadata), renderer_metadata = public.jsonb_without_personal_data_v1(t.renderer_metadata)'],
    ['public.label_jobs', 't.organization_id = $1',
      'target_metadata = public.jsonb_without_personal_data_v1(t.target_metadata), renderer_metadata = public.jsonb_without_personal_data_v1(t.renderer_metadata)'],
    -- Drivers: documents, health declarations and field reports.
    ['public.driver_documents', 't.organization_id = $1', 'DELETE'],
    ['public.fieldops_v2_kyc_docs', 't.organization_id = $1', 'DELETE'],
    ['public.fieldops_v2_vehicle_photos', 't.organization_id = $1', 'DELETE'],
    ['public.fieldops_v2_pre_shift_passes', 't.organization_id = $1', 'DELETE'],
    ['public.fieldops_v2_cleaning_checks', 't.organization_id = $1', 'DELETE'],
    ['public.fieldops_v2_incidents', 't.organization_id = $1',
      'statement = NULL, photo_storage_path = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.driver_profiles', 't.organization_id = $1', 'metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.driver_hours_of_service', 't.organization_id = $1', 'notes = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.vehicle_events', 't.organization_id = $1', 'notes = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    -- Accepted evidence of a cash handover is a finance record that cannot change.
    ['public.task_events', $$t.organization_id = $1 AND NOT t.payload ? 'cash_handover_evidence_version'$$,
      'payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.route_run_assignments', 't.organization_id = $1',
      $$notes = NULL, refusal_reason = CASE WHEN t.refusal_reason IS NOT NULL THEN 'Erased' END, response_notes = NULL,
        partner = CASE WHEN t.partner IS NOT NULL THEN jsonb_build_object('erased', TRUE) END,
        response_metadata = public.jsonb_without_personal_data_v1(t.response_metadata),
        metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    -- The step above makes the table keep its old notes in here.
    ['public.route_run_assignments', 't.organization_id = $1', $$metadata = t.metadata - 'previous_assignment'$$],
    ['public.route_run_assignment_events', 't.organization_id = $1',
      'notes = NULL, partner = NULL, payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.route_stop_reassignment_events', 't.organization_id = $1',
      'notes = NULL, payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.route_stops', 't.organization_id = $1', 'metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.route_load_manifest_actions', 't.organization_id = $1', $$ALL note = CASE WHEN t.note IS NOT NULL THEN 'Erased' END$$],
    ['public.shipment_holds', 't.organization_id = $1',
      'note = NULL, photo_storage_path = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.returns', 't.organization_id = $1', 'status_reason = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.return_events', 't.organization_id = $1', 'payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.zone_override_requests', 't.organization_id = $1',
      $$request_reason = 'Erased', resolution_notes = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.ops_session_events', 't.organization_id = $1', 'payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.alert_triggers', 't.organization_id = $1',
      $$message = 'Erased', resolution_notes = NULL, context = public.jsonb_without_personal_data_v1(t.context)$$],
    ['public.ops_alerts', 't.organization_id = $1',
      'message = NULL, resolution_notes = NULL, details = public.jsonb_without_personal_data_v1(t.details)'],
    ['public.ops_alert_events', 't.organization_id = $1', 'notes = NULL, payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.ops_quarantine', 't.organization_id = $1',
      'reason = NULL, resolution_notes = NULL, details = public.jsonb_without_personal_data_v1(t.details)'],
    ['public.fieldops_hub_pickups', 't.organization_id = $1', 'phone_binding = NULL'],
    ['public.tasks', 't.organization_id = $1', 'metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.manual_review_tasks', 't.organization_id = $1',
      'resolution_notes = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.support_cases', 't.organization_id = $1',
      $$subject = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.support_messages', 't.organization_id = $1',
      'body = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.support_case_events', 't.organization_id = $1', 'payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.feedback_events', 't.organization_id = $1', 'comment = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.comms_reply_sessions', 't.organization_id = $1', 'DELETE'],
    ['public.comms_reply_rate_limits', 't.organization_id = $1', 'ALL DELETE'],
    ['public.tabular_import_run_rows', 't.organization_id = $1', 'DELETE'],
    ['public.tabular_import_runs', 't.organization_id = $1', 'source_file_name = NULL'],
    ['public.mapping_operation_reports', 't.organization_id = $1', 'DELETE'],
    ['public.geocoding_alias_audit', 't.organization_id = $1', 'DELETE'],
    ['public.ui_event_log', 't.organization_id = $1', 'DELETE'],
    ['public.artifacts', 't.organization_id = $1', 'DELETE'],
    ['public.api_gateway_requests', 't.organization_id = $1', 'DELETE'],
    ['public.webhook_inbox', 't.organization_id = $1', 'DELETE'],
    ['public.webhook_log', 't.organization_id = $1', 'DELETE'],
    ['public.api_call_log', 't.organization_id = $1', 'DELETE'],
    ['public.geocoding_attempts', 't.organization_id = $1', 'DELETE'],
    ['public.comms_attempts', $$t.outbound_call_id IN (SELECT o.id FROM public.outbound_calls o LEFT JOIN public.shipments s ON s.id = o.shipment_id
      WHERE s.organization_id = $1 OR o.context ->> 'organization_id' = $1::text)$$, 'DELETE'],
    ['public.outbound_calls', $$t.id IN (SELECT o.id FROM public.outbound_calls o LEFT JOIN public.shipments s ON s.id = o.shipment_id
      WHERE s.organization_id = $1 OR o.context ->> 'organization_id' = $1::text)$$, 'DELETE'],
    ['public.domain_events', 't.organization_id = $1', 'DELETE'],
    -- Runs keep their outcome but no input or output, and open ones never continue.
    ['public.workflow_binding_dispatches', 't.organization_id = $1',
      $$context = '{}'::jsonb, inline_progress_result = NULL, step_operation_result = NULL$$],
    ['public.workflow_binding_simulations', 't.organization_id = $1', 'DELETE'],
    ['public.workflow_run_steps', 't.workflow_run_id IN (SELECT r.id FROM public.workflow_runs r
        WHERE public.workflow_run_organization_v1(r.context, r.workflow_template_id) = $1::text)',
      $$operation_result = NULL, last_error = NULL, notes = NULL, metadata = NULL, runtime_state = '{}'::jsonb,
        step_status = CASE WHEN t.step_status IN ('pending', 'in_progress') THEN 'skipped' ELSE t.step_status END$$],
    ['public.workflow_runs', 'public.workflow_run_organization_v1(t.context, t.workflow_template_id) = $1::text',
      $$context = jsonb_build_object('organization_id', $1), failure_reason = NULL, last_error = NULL, metadata = NULL,
        workflow_status = CASE WHEN t.workflow_status IN ('pending', 'in_progress', 'waiting', 'continue') THEN 'cancelled'
          ELSE t.workflow_status END$$],
    ['public.integration_connections', 't.organization_id = $1',
      $$oauth_metadata = '{}'::jsonb, secret_hint = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.tenant_user_invite_requests', 't.organization_id = $1', 'DELETE'],
    ['public.password_reset_intents', 't.organization_id = $1', 'DELETE'],
    ['public.marketplace_participant_profiles', 't.organization_id = $1', $$contact_email = NULL, contact_phone = NULL, legal_name = NULL, display_name = 'Erased'$$],
    ['public.tenant_signup_requests', 't.approved_organization_id = $1',
      $$email = 'erased-' || t.id || '@erased.invalid', full_name = 'Erased', phone = NULL, notes = NULL,
        marketing = '{}'::jsonb, metadata = '{}'::jsonb, ip_hash = NULL, page_url = NULL, referrer = NULL,
        invite_redirect_to = NULL, last_error_message = NULL$$],
    ['public.marketplace_participant_requests', 'COALESCE(t.approved_organization_id, t.requested_organization_id) = $1',
      $$email = 'erased-' || t.id || '@erased.invalid', full_name = 'Erased', phone = NULL, experience_summary = NULL,
        verification_documents = '{}'::jsonb, marketing = '{}'::jsonb, metadata = '{}'::jsonb, ip_hash = NULL,
        page_url = NULL, referrer = NULL, invite_redirect_to = NULL, last_error_message = NULL,
        decision_metadata = public.jsonb_without_personal_data_v1(t.decision_metadata)$$],
    ['public.webhook_sources', 't.organization_id = $1', 'enabled = FALSE, auth_token = NULL'],
    ['public.decision_log', 't.organization_id = $1',
      'geocoding_match = NULL, decision_inputs = public.jsonb_without_personal_data_v1(t.decision_inputs)'],
    -- Last, because the steps above record old values here. Tables without an organization column are
    -- recorded under the zero organization.
    ['public.audit_table_changes', 't.organization_id = $1', 'row_old = NULL, row_new = NULL'],
    ['public.audit_table_changes', $$t.organization_id = '00000000-0000-0000-0000-000000000000'
        AND t.table_name IN ('outbound_calls', 'tenant_signup_requests', 'marketplace_participant_requests', 'workflow_runs', 'workflow_run_steps')
        AND (COALESCE(t.row_new, t.row_old) #>> '{context,organization_id}' = $1::text
          OR COALESCE(t.row_new, t.row_old) #>> '{context,payload,organization_id}' = $1::text
          OR COALESCE(t.row_new, t.row_old) ->> 'approved_organization_id' = $1::text
          OR COALESCE(t.row_new, t.row_old) ->> 'requested_organization_id' = $1::text
          OR (COALESCE(t.row_new, t.row_old) ->> 'workflow_run_id')::uuid IN (
            SELECT r.id FROM public.workflow_runs r WHERE r.context ->> 'organization_id' = $1::text))$$, 'row_old = NULL, row_new = NULL']
  ];
BEGIN
  SELECT * INTO v_state FROM public.organization_lifecycle WHERE organization_id = p_organization_id FOR UPDATE;
  IF v_state.status IS DISTINCT FROM 'closed' THEN
    RAISE EXCEPTION 'tenant_not_closed' USING ERRCODE = '22023';
  END IF;
  IF v_state.erase_step = 0 THEN
    v_state.erase_files := public.tenant_stored_files_v1(p_organization_id, 100);
    UPDATE public.organization_lifecycle
    SET erase_files = v_state.erase_files, erase_step = CASE WHEN v_state.erase_files IS NULL THEN 1 ELSE 0 END
    WHERE organization_id = p_organization_id;
    IF v_state.erase_files IS NOT NULL THEN
      RETURN FALSE;
    END IF;
    v_state.erase_step := 1;
    -- Its connections keep their row, so the stored credentials are overwritten instead of deleted.
    PERFORM vault.update_secret(c.credentials_vault_id, 'erased') FROM public.integration_connections c
    WHERE c.organization_id = p_organization_id AND c.credentials_vault_id IS NOT NULL;
  END IF;
  -- Erasing an address must not write a new version of it.
  PERFORM set_config('app.address_versioning_skip', '1', TRUE);
  -- Archived webhook sources lose their token too.
  PERFORM set_config('app.webhook_source_archive_bypass', 'on', TRUE);

  WHILE v_state.erase_step <= array_length(v_steps, 1) AND clock_timestamp() - v_started < interval '3 seconds' LOOP
    v_step := ARRAY[v_steps[v_state.erase_step][1], v_steps[v_state.erase_step][2], v_steps[v_state.erase_step][3]];
    IF v_step[3] LIKE 'ALL %' THEN
      EXECUTE format(CASE v_step[3] WHEN 'ALL DELETE' THEN 'DELETE FROM %1$s t WHERE %2$s' ELSE 'UPDATE %1$s t SET %3$s WHERE %2$s' END,
        v_step[1], v_step[2], substr(v_step[3], 5)) USING p_organization_id;
      v_state.erase_step := v_state.erase_step + 1;
      CONTINUE;
    END IF;
    EXECUTE format(
      'WITH page AS MATERIALIZED (SELECT t.id FROM %1$s t WHERE %2$s AND t.id > $3 ORDER BY t.id LIMIT $2), changed AS ('
        || CASE v_step[3] WHEN 'DELETE' THEN 'DELETE FROM %1$s t' ELSE 'UPDATE %1$s t SET %3$s' END
        || ' WHERE t.id IN (SELECT id FROM page)) SELECT count(*), (array_agg(id ORDER BY id DESC))[1] FROM page',
      v_step[1], v_step[2], v_step[3])
    INTO v_count, v_last USING p_organization_id, p_batch, v_state.erase_after;
    IF v_count < p_batch THEN
      v_state.erase_step := v_state.erase_step + 1;
      v_state.erase_after := '00000000-0000-0000-0000-000000000000';
    ELSE
      v_state.erase_after := v_last;
    END IF;
  END LOOP;

  PERFORM set_config('app.address_versioning_skip', '0', TRUE);
  PERFORM set_config('app.webhook_source_archive_bypass', 'off', TRUE);
  UPDATE public.organization_lifecycle SET erase_step = v_state.erase_step, erase_after = v_state.erase_after
  WHERE organization_id = p_organization_id;
  RETURN v_state.erase_step > array_length(v_steps, 1);
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_erase_batch_v1(uuid, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_erase_batch_v1(uuid, integer) TO postgres;

-------------------------------------------------------------------------------
-- Changing the status
-------------------------------------------------------------------------------

CREATE FUNCTION public.tenant_lifecycle_change_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_actor uuid := auth.uid();
  v_action text := p_args ->> 'action';
  v_org uuid := NULLIF(p_args ->> 'organization_id', '')::uuid;
  v_reason text := NULLIF(btrim(p_args ->> 'reason'), '');
  v_staff boolean := COALESCE(public.is_platform_user(), FALSE);
  v_name text;
  v_before public.organization_lifecycle;
  v_status text;
  v_scheduled timestamptz;
  v_done boolean := TRUE;
BEGIN
  IF v_staff THEN
    PERFORM public.assert_platform_staff_v1('organizations.write');
    IF v_org IS NOT DISTINCT FROM public.current_user_org_id() THEN
      RAISE EXCEPTION 'own_organization' USING ERRCODE = '22023';
    END IF;
  ELSE
    -- A customer may only plan or withdraw the closure of its own organization.
    IF public.assert_own_tenant_v1('organizations.write') IS DISTINCT FROM v_org
       OR COALESCE(v_action, '') NOT IN ('schedule_closure', 'cancel_closure') THEN
      RAISE EXCEPTION 'platform_staff_required: organizations.write' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- The organization row serializes changes, also before a lifecycle row exists.
  SELECT o.name INTO v_name FROM public.organizations o
  WHERE o.id = v_org AND o.id <> '00000000-0000-0000-0000-000000000000' FOR UPDATE;
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_before FROM public.organization_lifecycle WHERE organization_id = v_org;
  v_status := COALESCE(v_before.status, 'active');
  v_scheduled := v_before.closure_scheduled_for;

  IF v_action IS NULL OR v_action = 'support_access'
     OR NOT (v_action = ANY (public.tenant_allowed_actions_v1(v_status, v_scheduled))) THEN
    RAISE EXCEPTION 'tenant_action_not_allowed' USING ERRCODE = '22023',
      DETAIL = format('%s is not possible while the tenant is %s', COALESCE(v_action, 'This action'), v_status);
  END IF;
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
  END IF;
  IF (v_action IN ('close', 'erase') OR (v_action = 'schedule_closure' AND NOT v_staff))
     AND btrim(COALESCE(p_args ->> 'confirm_name', '')) IS DISTINCT FROM btrim(v_name) THEN
    RAISE EXCEPTION 'confirm_name_mismatch' USING ERRCODE = '22023';
  END IF;

  CASE v_action
    WHEN 'suspend' THEN v_status := 'suspended';
    WHEN 'reactivate' THEN v_status := CASE WHEN v_scheduled IS NULL THEN 'active' ELSE 'closing' END;
    WHEN 'schedule_closure' THEN
      v_scheduled := statement_timestamp() + make_interval(days => public.tenant_lifecycle_policy_v1('closure_notice_days'));
      v_status := CASE WHEN v_status = 'suspended' THEN v_status ELSE 'closing' END;
    WHEN 'cancel_closure' THEN
      v_scheduled := NULL;
      v_status := CASE WHEN v_status = 'suspended' THEN v_status ELSE 'active' END;
    WHEN 'close' THEN v_status := 'closed';
    WHEN 'erase' THEN
      v_done := public.tenant_erase_batch_v1(v_org);
      IF v_done THEN v_status := 'erased'; END IF;
  END CASE;

  IF v_done THEN
    INSERT INTO public.organization_lifecycle (organization_id, status, reason, closure_scheduled_for, changed_by)
    VALUES (v_org, v_status, v_reason, v_scheduled, v_actor)
    ON CONFLICT (organization_id) DO UPDATE
    SET status = EXCLUDED.status, reason = EXCLUDED.reason, closure_scheduled_for = EXCLUDED.closure_scheduled_for,
        changed_by = EXCLUDED.changed_by, changed_at = statement_timestamp();
    IF v_status IN ('closed', 'erased') THEN
      UPDATE public.tenant_support_sessions SET ended_at = LEAST(statement_timestamp(), expires_at), ended_by = v_actor
      WHERE organization_id = v_org AND ended_at IS NULL;
    END IF;
    PERFORM public.log_decision(v_org, 'tenant_lifecycle', 'organization', v_org, v_action, v_status,
      'tenant_lifecycle_change_v1', public.current_correlation_id(),
      jsonb_build_object('actor_user_id', v_actor, 'from', COALESCE(v_before.status, 'active'), 'closure_scheduled_for', v_scheduled),
      v_reason);
  END IF;

  RETURN jsonb_build_object('ok', TRUE, 'organization_id', v_org, 'action', v_action,
    'lifecycle_status', v_status, 'closure_scheduled_for', v_scheduled, 'done', v_done,
    -- While an erasure is not done: the files to delete before the next call.
    'files', CASE WHEN v_done THEN NULL ELSE (SELECT l.erase_files FROM public.organization_lifecycle l WHERE l.organization_id = v_org) END);
END;
$function$;

-------------------------------------------------------------------------------
-- The customer's own account: export and support history
-------------------------------------------------------------------------------

-- Rows of one dataset for one organization, in id order. The list here is the list of what can be exported.
CREATE FUNCTION public.tenant_export_rows_v1(p_organization_id uuid, p_dataset text, p_after uuid, p_limit integer)
RETURNS TABLE (id uuid, row_data jsonb) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_after uuid := COALESCE(p_after, '00000000-0000-0000-0000-000000000000');
BEGIN
  CASE p_dataset
    WHEN 'organization' THEN RETURN QUERY
      SELECT t.id, to_jsonb(t) FROM public.organizations t WHERE t.id = p_organization_id AND t.id > v_after;
    WHEN 'users' THEN RETURN QUERY
      SELECT t.id, to_jsonb(t) FROM public.users t WHERE t.organization_id = p_organization_id AND t.id > v_after ORDER BY t.id LIMIT p_limit;
    WHEN 'clients' THEN RETURN QUERY
      SELECT t.id, to_jsonb(t) FROM public.clients t WHERE t.organization_id = p_organization_id AND t.id > v_after ORDER BY t.id LIMIT p_limit;
    WHEN 'senders' THEN RETURN QUERY
      SELECT t.id, to_jsonb(t) FROM public.senders t JOIN public.clients c ON c.id = t.client_id
      WHERE c.organization_id = p_organization_id AND t.id > v_after ORDER BY t.id LIMIT p_limit;
    WHEN 'recipients' THEN RETURN QUERY
      SELECT t.id, to_jsonb(t) FROM public.recipients t WHERE t.organization_id = p_organization_id AND t.id > v_after ORDER BY t.id LIMIT p_limit;
    WHEN 'addresses' THEN RETURN QUERY
      SELECT t.id, (to_jsonb(t) - 'coordinates') || jsonb_build_object('latitude', ST_Y(t.coordinates::geometry), 'longitude', ST_X(t.coordinates::geometry))
      FROM public.addresses t WHERE t.organization_id = p_organization_id AND t.id > v_after ORDER BY t.id LIMIT p_limit;
    WHEN 'shipments' THEN RETURN QUERY
      SELECT t.id, to_jsonb(t) FROM public.shipments t WHERE t.organization_id = p_organization_id AND t.id > v_after ORDER BY t.id LIMIT p_limit;
    WHEN 'scan_events' THEN RETURN QUERY
      SELECT t.id, (to_jsonb(t) - 'coordinates') || jsonb_build_object('latitude', ST_Y(t.coordinates::geometry), 'longitude', ST_X(t.coordinates::geometry))
      FROM public.scan_events t WHERE t.organization_id = p_organization_id AND t.id > v_after ORDER BY t.id LIMIT p_limit;
    WHEN 'tasks' THEN RETURN QUERY
      SELECT t.id, to_jsonb(t) FROM public.tasks t WHERE t.organization_id = p_organization_id AND t.id > v_after ORDER BY t.id LIMIT p_limit;
    WHEN 'route_runs' THEN RETURN QUERY
      SELECT t.id, to_jsonb(t) FROM public.route_runs t WHERE t.organization_id = p_organization_id AND t.id > v_after ORDER BY t.id LIMIT p_limit;
    WHEN 'support_cases' THEN RETURN QUERY
      SELECT t.id, to_jsonb(t) FROM public.support_cases t WHERE t.organization_id = p_organization_id AND t.id > v_after ORDER BY t.id LIMIT p_limit;
    WHEN 'billing_invoices' THEN RETURN QUERY
      SELECT t.id, to_jsonb(t) FROM public.billing_invoices t WHERE t.organization_id = p_organization_id AND t.id > v_after ORDER BY t.id LIMIT p_limit;
    ELSE
      RAISE EXCEPTION 'export_dataset_unknown' USING ERRCODE = '22023';
  END CASE;
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_export_rows_v1(uuid, text, uuid, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_export_rows_v1(uuid, text, uuid, integer) TO postgres;

CREATE FUNCTION public.tenant_export_page_v1(p_dataset text, p_after uuid DEFAULT NULL, p_limit integer DEFAULT 500)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_org uuid := public.assert_own_tenant_v1('organizations.write');
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 500), 1), 1000);
  v_rows jsonb;
  v_count integer;
  v_last uuid;
BEGIN
  SELECT COALESCE(jsonb_agg(r.row_data ORDER BY r.id), '[]'::jsonb), count(*), (array_agg(r.id ORDER BY r.id DESC))[1]
    INTO v_rows, v_count, v_last
  FROM public.tenant_export_rows_v1(v_org, p_dataset, p_after, v_limit) r;

  IF p_after IS NULL THEN
    PERFORM public.log_decision(v_org, 'tenant_export', 'organization', v_org, p_dataset, 'exported',
      'tenant_export_page_v1', public.current_correlation_id(), jsonb_build_object('actor_user_id', auth.uid()));
  END IF;
  RETURN jsonb_build_object('rows', v_rows, 'next', CASE WHEN v_count = v_limit THEN v_last END);
END;
$function$;

CREATE FUNCTION public.ui_tenant_account_v1()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_org uuid := public.current_user_org_id();
  v_can_manage boolean;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR NOT COALESCE(public.user_has_capability_v1('organizations.read'), FALSE) THEN
    RAISE EXCEPTION 'tenant_user_required: organizations.read' USING ERRCODE = '42501';
  END IF;
  v_can_manage := COALESCE(public.user_has_capability_v1('organizations.write'), FALSE)
    AND (public.support_session_for_user_v1(auth.uid())).id IS NULL;

  RETURN (
    SELECT jsonb_build_object(
      'tenant', jsonb_build_object('id', o.id, 'name', o.name, 'lifecycle_status', COALESCE(l.status, 'active'),
        'created_at', o.created_at, 'closure_scheduled_for', l.closure_scheduled_for),
      'closure_notice_days', public.tenant_lifecycle_policy_v1('closure_notice_days'),
      'can_manage', v_can_manage,
      'datasets', jsonb_build_array(
        jsonb_build_object('key', 'organization', 'rows', 1),
        jsonb_build_object('key', 'users', 'rows', (SELECT count(*) FROM public.users t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'clients', 'rows', (SELECT count(*) FROM public.clients t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'senders', 'rows', (SELECT count(*) FROM public.senders t
          JOIN public.clients c ON c.id = t.client_id WHERE c.organization_id = v_org)),
        jsonb_build_object('key', 'recipients', 'rows', (SELECT count(*) FROM public.recipients t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'addresses', 'rows', (SELECT count(*) FROM public.addresses t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'shipments', 'rows', (SELECT count(*) FROM public.shipments t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'scan_events', 'rows', (SELECT count(*) FROM public.scan_events t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'tasks', 'rows', (SELECT count(*) FROM public.tasks t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'route_runs', 'rows', (SELECT count(*) FROM public.route_runs t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'support_cases', 'rows', (SELECT count(*) FROM public.support_cases t WHERE t.organization_id = v_org)),
        jsonb_build_object('key', 'billing_invoices', 'rows', (SELECT count(*) FROM public.billing_invoices t WHERE t.organization_id = v_org))),
      'sessions', public.support_sessions_json_v1(v_org, v_can_manage),
      'last_export_at', (SELECT max(d.timestamp) FROM public.decision_log d
        WHERE d.organization_id = v_org AND d.decision_category = 'tenant_export'))
    FROM public.organizations o
    LEFT JOIN public.organization_lifecycle l ON l.organization_id = o.id
    WHERE o.id = v_org);
END;
$function$;

-------------------------------------------------------------------------------
-- API
-------------------------------------------------------------------------------

CREATE FUNCTION api.ui_platform_tenants_v1() RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO public, pg_temp AS $$ SELECT public.ui_platform_tenants_v1(); $$;
CREATE FUNCTION api.ui_platform_tenant_detail_v1(p_organization_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO public, pg_temp AS $$ SELECT public.ui_platform_tenant_detail_v1(p_organization_id); $$;
CREATE FUNCTION api.ui_support_access_sessions_v1(p_organization_id uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO public, pg_temp AS $$ SELECT public.ui_support_access_sessions_v1(p_organization_id); $$;
CREATE FUNCTION api.ui_tenant_account_v1() RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO public, pg_temp AS $$ SELECT public.ui_tenant_account_v1(); $$;
-- One step of an erasure can read a large table once.
CREATE FUNCTION api.tenant_lifecycle_change_v1(p_args jsonb) RETURNS jsonb
LANGUAGE sql SET search_path TO public, pg_temp SET statement_timeout TO '60s' AS $$ SELECT public.tenant_lifecycle_change_v1(p_args); $$;
CREATE FUNCTION api.support_access_start_v1(p_args jsonb) RETURNS jsonb
LANGUAGE sql SET search_path TO public, pg_temp AS $$ SELECT public.support_access_start_v1(p_args); $$;
CREATE FUNCTION api.support_access_end_v1(p_session_id uuid) RETURNS jsonb
LANGUAGE sql SET search_path TO public, pg_temp AS $$ SELECT public.support_access_end_v1(p_session_id); $$;
CREATE FUNCTION api.tenant_export_page_v1(p_dataset text, p_after uuid DEFAULT NULL, p_limit integer DEFAULT 500) RETURNS jsonb
LANGUAGE sql SET search_path TO public, pg_temp AS $$ SELECT public.tenant_export_page_v1(p_dataset, p_after, p_limit); $$;

REVOKE ALL ON FUNCTION
  public.ui_platform_tenants_v1(), public.ui_platform_tenant_detail_v1(uuid), public.ui_support_access_sessions_v1(uuid),
  public.ui_tenant_account_v1(), public.tenant_lifecycle_change_v1(jsonb), public.support_access_start_v1(jsonb),
  public.support_access_end_v1(uuid), public.tenant_export_page_v1(text, uuid, integer),
  api.ui_platform_tenants_v1(), api.ui_platform_tenant_detail_v1(uuid), api.ui_support_access_sessions_v1(uuid),
  api.ui_tenant_account_v1(), api.tenant_lifecycle_change_v1(jsonb), api.support_access_start_v1(jsonb),
  api.support_access_end_v1(uuid), api.tenant_export_page_v1(text, uuid, integer)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.ui_platform_tenants_v1(), public.ui_platform_tenant_detail_v1(uuid), public.ui_support_access_sessions_v1(uuid),
  public.ui_tenant_account_v1(), public.tenant_lifecycle_change_v1(jsonb), public.support_access_start_v1(jsonb),
  public.support_access_end_v1(uuid), public.tenant_export_page_v1(text, uuid, integer),
  api.ui_platform_tenants_v1(), api.ui_platform_tenant_detail_v1(uuid), api.ui_support_access_sessions_v1(uuid),
  api.ui_tenant_account_v1(), api.tenant_lifecycle_change_v1(jsonb), api.support_access_start_v1(jsonb),
  api.support_access_end_v1(uuid), api.tenant_export_page_v1(text, uuid, integer)
TO authenticated;

-------------------------------------------------------------------------------
-- Console menu
-------------------------------------------------------------------------------

DO $menu$
DECLARE
  v_row record;
  v_items constant jsonb := '[
    {"id":"platform-tenants","key":"platform-tenants","label":"Tenants","label_ar":"المستأجرون","icon":"layers","href":"/platform/tenants","route":"/platform/tenants","capability":"organizations.read","required_scope_type":"platform"},
    {"id":"platform-account","key":"platform-account","label":"Account","label_ar":"الحساب","icon":"database","href":"/platform/account","route":"/platform/account","capability":"organizations.read","required_scope_type":"tenant"}
  ]';
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.schema_version, jsonb_set(sv.value, '{apps,console,sections}', (
      SELECT jsonb_agg(CASE WHEN section ->> 'id' = 'platform' AND jsonb_typeof(section -> 'items') = 'array'
          THEN jsonb_set(section, '{items}', (section -> 'items') || COALESCE((
            SELECT jsonb_agg(item) FROM jsonb_array_elements(v_items) AS item
            WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(section -> 'items') AS old WHERE old ->> 'id' = item ->> 'id')), '[]'::jsonb))
          ELSE section END ORDER BY position)
      FROM jsonb_array_elements(sv.value #> '{apps,console,sections}') WITH ORDINALITY AS sections(section, position))) AS value
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'ui_navigation' AND jsonb_typeof(sv.value #> '{apps,console,sections}') = 'array'
      AND jsonb_array_length(sv.value #> '{apps,console,sections}') > 0
  LOOP
    PERFORM public.upsert_settings_value_v1('ui_navigation', v_row.scope_type, v_row.scope_id, v_row.value,
      'migration:20261226150000_tenant_lifecycle_and_support_access_v1.sql', v_row.schema_version,
      'Add tenant administration and account to the Console menu');
  END LOOP;
END;
$menu$;

COMMIT;
