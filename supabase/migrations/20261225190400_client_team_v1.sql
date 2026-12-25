-- Client administrators manage their own team in the Portal.
-- client_team.manage goes to client_admin only and never replaces users.manage: every function below takes the
-- client from the caller's own account, and people outside that client stay out of reach.
-- client_updates.manage is granted in the same policy version; 20261225190420 uses it.
-- Invitations keep using the tenant-user-invite Edge Function and its three database functions.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-------------------------------------------------------------------------------
-- 1) Capability and the two role records that an invitation assigns.
-------------------------------------------------------------------------------
INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, status, metadata)
SELECT ld.id, v.key, v.label, v.description, 'active',
       jsonb_build_object('resource', split_part(v.key, '.', 1), 'action', 'manage')
  FROM public.lookup_definitions ld
  CROSS JOIN (VALUES
    ('client_team.manage', 'Client Team Manage', 'Invite and manage the people of the caller''s own client.'),
    ('client_updates.manage', 'Client Updates Manage', 'Set where status updates of the caller''s own client are sent.')
  ) AS v(key, label, description)
 WHERE ld.category = 'rbac_permission'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

INSERT INTO public.rbac_role_template_permissions (role_template_id, permission_id, metadata)
SELECT template.id, permission.id, jsonb_build_object('seed', TRUE, 'source', 'client_team_v1')
  FROM public.rbac_role_templates template
  JOIN public.lookup_definitions definition ON definition.category = 'rbac_permission'
  JOIN public.lookup_values permission ON permission.lookup_definition_id = definition.id
   AND permission.organization_id IS NULL AND permission.value IN ('client_team.manage', 'client_updates.manage')
 WHERE template.key = 'super_admin'
ON CONFLICT (role_template_id, permission_id) DO NOTHING;

-- These carry no permissions of their own: access follows the user type in the access policy.
INSERT INTO public.rbac_role_templates (key, name, description, metadata) VALUES
  ('client_admin', 'Client Admin', 'Manages one client in the Portal.', '{"scope_type":"client","source":"client_team_v1"}'),
  ('sender_user', 'Sender User', 'Works for one sender in the Portal.', '{"scope_type":"sender","source":"client_team_v1"}')
ON CONFLICT (key) DO NOTHING;

DO $grant_client_team$
DECLARE
  v_actor CONSTANT TEXT := 'migration:20261225190400_client_team_v1.sql';
  v_keys CONSTANT JSONB := '["client_team.manage", "client_updates.manage"]';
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
             CASE WHEN r->>'key' = 'client_admin'
               THEN jsonb_set(r, '{capability_keys}', COALESCE(r->'capability_keys', '[]'::jsonb) || (
                 SELECT COALESCE(jsonb_agg(k), '[]'::jsonb) FROM jsonb_array_elements_text(v_keys) k
                  WHERE NOT COALESCE(r->'capability_keys', '[]'::jsonb) ? k), TRUE)
               ELSE r END ORDER BY ord))
      INTO v_value
      FROM jsonb_array_elements(v_row.value->'roles') WITH ORDINALITY AS item(r, ord);
    IF jsonb_typeof(v_value->'capabilities') = 'array' THEN
      v_value := jsonb_set(v_value, '{capabilities}', (v_value->'capabilities') || (
        SELECT COALESCE(jsonb_agg(jsonb_build_object('key', k,
                 'label', CASE k WHEN 'client_team.manage' THEN 'Client team manage' ELSE 'Client updates manage' END)), '[]'::jsonb)
          FROM jsonb_array_elements_text(v_keys) k
         WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_value->'capabilities') c WHERE c->>'key' = k)));
    END IF;
    IF v_value IS DISTINCT FROM v_row.value THEN
      PERFORM public.upsert_settings_value_v1('access_control_policy', v_row.scope_type, v_row.scope_id,
        v_value, v_actor, v_row.schema_version, 'Let client administrators manage their own team and status updates');
    END IF;
  END LOOP;
END;
$grant_client_team$;

-------------------------------------------------------------------------------
-- 2) Owner-only helpers.
-------------------------------------------------------------------------------

-- The client a person belongs to, or NULL for staff and platform people.
CREATE FUNCTION public.client_team_member_client_v1(p_scope_type TEXT, p_scope_id UUID)
RETURNS UUID LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT CASE p_scope_type
    WHEN 'client' THEN p_scope_id
    WHEN 'sender' THEN (SELECT s.client_id FROM public.senders s WHERE s.id = p_scope_id)
  END;
$function$;
REVOKE ALL ON FUNCTION public.client_team_member_client_v1(TEXT, UUID) FROM PUBLIC, anon, authenticated, service_role;

-- The signed-in client administrator, or a refusal. The client comes from the account, never from input.
CREATE FUNCTION public.client_team_actor_v1()
RETURNS public.users LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_actor public.users;
BEGIN
  SELECT * INTO v_actor FROM public.users WHERE id = auth.uid();
  IF v_actor.id IS NULL OR v_actor.status IS DISTINCT FROM 'active'
     OR v_actor.access_scope_type IS DISTINCT FROM 'client' OR v_actor.access_scope_id IS NULL
     OR NOT public.user_has_capability_v1('client_team.manage', 'client', v_actor.access_scope_id) THEN
    RAISE EXCEPTION 'client_team:not_allowed' USING ERRCODE = '42501';
  END IF;
  RETURN v_actor;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_team_actor_v1() FROM PUBLIC, anon, authenticated, service_role;

-- The same for a change. Changes within one client run one after the other, and the caller is read again once it is
-- this caller's turn, so two administrators cannot turn each other off.
CREATE FUNCTION public.client_team_writer_v1()
RETURNS public.users LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_client UUID := (public.client_team_actor_v1()).access_scope_id;
  v_actor public.users;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('client_team:' || v_client, 0));
  v_actor := public.client_team_actor_v1();
  IF v_actor.access_scope_id IS DISTINCT FROM v_client THEN
    RAISE EXCEPTION 'client_team:not_allowed' USING ERRCODE = '42501';
  END IF;
  RETURN v_actor;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_team_writer_v1() FROM PUBLIC, anon, authenticated, service_role;

-- A person of the caller's client, locked for change. Strangers and missing people read the same.
CREATE FUNCTION public.client_team_target_v1(p_actor public.users, p_target_user_id UUID)
RETURNS public.users LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_target public.users;
BEGIN
  SELECT * INTO v_target FROM public.users WHERE id = p_target_user_id FOR UPDATE;
  IF v_target.id IS NULL OR v_target.organization_id IS DISTINCT FROM p_actor.organization_id
     OR v_target.user_type NOT IN ('client_admin', 'sender_user')
     OR public.client_team_member_client_v1(v_target.access_scope_type, v_target.access_scope_id)
        IS DISTINCT FROM p_actor.access_scope_id THEN
    RAISE EXCEPTION 'client_team:member_not_found' USING ERRCODE = '42501';
  END IF;
  IF v_target.id = p_actor.id THEN
    RAISE EXCEPTION 'client_team:own_account' USING ERRCODE = '23514';
  END IF;
  RETURN v_target;
END;
$function$;
REVOKE ALL ON FUNCTION public.client_team_target_v1(public.users, UUID) FROM PUBLIC, anon, authenticated, service_role;

-------------------------------------------------------------------------------
-- 3) Invitations: the same functions, now open to a client administrator within the client.
-------------------------------------------------------------------------------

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
        OR (p_scope_type = 'client' AND v_cap IN ('client_team.manage', 'client_updates.manage')));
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

CREATE OR REPLACE FUNCTION public.tenant_user_invite_assert_operator_v1(p_organization_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_actor_user_id UUID := auth.uid();
  v_actor_org_id UUID := public.current_user_org_id();
  v_target_org_id UUID := COALESCE(p_organization_id, v_actor_org_id);
  v_org_name TEXT;
BEGIN
  IF v_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_assert_operator_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  -- A client administrator invites into the own client; tenant_user_invite_apply_v1 enforces that boundary.
  IF public.current_user_scope_type() IS DISTINCT FROM 'client'
     OR NOT public.user_has_capability_v1('client_team.manage') THEN
    PERFORM public.assert_capability_v1('users.manage');
  END IF;

  IF v_target_org_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_assert_operator_v1 requires organization_id'
      USING ERRCODE = '23502';
  END IF;

  IF v_actor_org_id IS NOT NULL
     AND v_target_org_id <> v_actor_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'tenant_user_invite_assert_operator_v1 organization % outside tenant scope', v_target_org_id
      USING ERRCODE = '42501';
  END IF;

  SELECT o.name INTO v_org_name
    FROM public.organizations o
   WHERE o.id = v_target_org_id;

  IF v_org_name IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_assert_operator_v1 organization % not found', v_target_org_id
      USING ERRCODE = '23503';
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'actor_user_id', v_actor_user_id,
    'organization_id', v_target_org_id,
    'organization_name', v_org_name
  );
END;
$function$
;
REVOKE ALL ON FUNCTION public.tenant_user_invite_assert_operator_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_assert_operator_v1(UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_apply_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_is_service BOOLEAN := public.request_role_is_service_v1();
  v_actor_user_id UUID := COALESCE(NULLIF(p_args->>'actor_user_id', '')::uuid, auth.uid());
  v_actor public.users%ROWTYPE;
  v_actor_scope_type TEXT;
  v_actor_scope_id UUID;
  v_actor_policy JSONB;
  v_client_team BOOLEAN := FALSE;
  v_role public.rbac_roles%ROWTYPE;
  v_template public.rbac_role_templates%ROWTYPE;
  v_target_org_id UUID := NULLIF(p_args->>'organization_id', '')::uuid;
  v_email TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'email', '')), ''));
  v_full_name TEXT := NULLIF(btrim(COALESCE(p_args->>'full_name', '')), '');
  v_role_key TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'role_key', '')), ''));
  v_access_scope_type TEXT := lower(COALESCE(NULLIF(btrim(p_args->>'access_scope_type'), ''), 'tenant'));
  v_access_scope_id UUID := NULLIF(p_args->>'access_scope_id', '')::uuid;
  v_auth_user_id UUID := NULLIF(p_args->>'auth_user_id', '')::uuid;
  v_invite_email_sent BOOLEAN := COALESCE((p_args->>'invite_email_sent')::boolean, false);
  v_invite_email_requested BOOLEAN := COALESCE((p_args->>'send_invite_email_requested')::boolean, false);
  v_invite_redirect_to TEXT := NULLIF(btrim(COALESCE(p_args->>'invite_redirect_to', '')), '');
  v_preflight_only BOOLEAN := COALESCE((p_args->>'preflight_only')::boolean, false);
  v_existing public.users%ROWTYPE;
  v_target_user_id UUID;
  v_user_type TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'user_type', '')), ''));
  v_default_user_type TEXT;
  v_role_id UUID;
  v_assignment_id UUID;
  v_idempotent BOOLEAN := FALSE;
  v_status TEXT;
  v_correlation_id UUID := gen_random_uuid();
  v_decision_id UUID := gen_random_uuid();
BEGIN
  IF v_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires actor_user_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT u.* INTO v_actor FROM public.users u WHERE u.id = v_actor_user_id;
  IF v_actor.id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 actor user % not found', v_actor_user_id
      USING ERRCODE = '23503';
  END IF;

  v_target_org_id := COALESCE(v_target_org_id, v_actor.organization_id);

  IF (NOT v_is_service AND v_actor_user_id IS DISTINCT FROM auth.uid())
     OR v_actor.status IS DISTINCT FROM 'active'
     OR NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = v_actor.organization_id
       AND lower(COALESCE(o.billing_status, 'active')) <> 'suspended')
     OR (v_actor.access_scope_type IS DISTINCT FROM 'platform'
       AND v_target_org_id IS DISTINCT FROM v_actor.organization_id) THEN
    RAISE EXCEPTION 'tenant_user_invite:inviter_not_authorized' USING ERRCODE = '42501';
  END IF;

  v_actor_scope_type := CASE WHEN v_actor.access_scope_type = 'platform'
    THEN 'global' ELSE v_actor.access_scope_type END;
  v_actor_scope_id := CASE WHEN v_actor_scope_type = 'tenant'
    THEN v_actor.organization_id ELSE v_actor.access_scope_id END;
  SELECT policy INTO v_actor_policy
    FROM public.resolve_access_control_policy_v1(v_actor_scope_type, v_actor_scope_id, FALSE)
    LIMIT 1;
  IF NOT COALESCE((SELECT allowed FROM public.access_eval_capability_v1(v_actor_policy,
    'users.manage', v_actor_scope_type, v_actor_scope_id, v_actor.id, v_actor.user_type)), FALSE) THEN
    v_client_team := v_actor_scope_type = 'client' AND COALESCE((SELECT allowed
      FROM public.access_eval_capability_v1(v_actor_policy, 'client_team.manage',
        v_actor_scope_type, v_actor_scope_id, v_actor.id, v_actor.user_type)), FALSE);
    IF NOT v_client_team THEN
      RAISE EXCEPTION 'tenant_user_invite:inviter_not_authorized' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- A client administrator picks one of two roles; the role decides the kind of person and the scope.
  IF v_client_team AND (v_role_key IS NULL OR v_role_key NOT IN ('client_admin', 'sender_user')
     OR COALESCE(v_user_type, v_role_key) <> v_role_key
     OR v_access_scope_type <> CASE v_role_key WHEN 'client_admin' THEN 'client' ELSE 'sender' END) THEN
    RAISE EXCEPTION 'client_team:role_not_allowed' USING ERRCODE = '42501';
  END IF;
  -- The invited person always confirms the address, so nobody can open an account for someone else.
  IF v_client_team AND NOT v_invite_email_requested THEN
    RAISE EXCEPTION 'client_team:email_required' USING ERRCODE = '23514';
  END IF;
  IF v_client_team AND v_preflight_only AND (SELECT count(*) FROM public.decision_log d
      WHERE d.organization_id = v_actor.organization_id AND d.decision_category = 'users.invite'
        AND d.decision_point = 'tenant_user_invite_apply_v1' AND d."timestamp" > now() - interval '1 hour'
        AND d.decision_inputs->>'actor_user_id' = v_actor.id::text) >= 30 THEN
    RAISE EXCEPTION 'client_team:too_many_invites' USING ERRCODE = '54000';
  END IF;

  IF v_target_org_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires organization_id'
      USING ERRCODE = '23502';
  END IF;

  IF v_email IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires email'
      USING ERRCODE = '23502';
  END IF;

  IF v_role_key IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires role_key'
      USING ERRCODE = '23502';
  END IF;

  SELECT lv.value INTO v_default_user_type
    FROM public.lookup_definitions ld
    JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
   WHERE ld.category = 'user_type'
     AND lv.status = 'active'
   ORDER BY COALESCE(lv.is_default, FALSE) DESC, COALESCE(lv.sort_order, 0), lv.value
   LIMIT 1;

  IF v_user_type IS NULL THEN
    SELECT lv.value INTO v_user_type
      FROM public.lookup_definitions ld
      JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
     WHERE ld.category = 'user_type'
       AND lv.status = 'active'
       AND lv.value = v_role_key
     LIMIT 1;

    v_user_type := COALESCE(v_user_type, v_default_user_type);
  ELSIF NOT EXISTS (
    SELECT 1
      FROM public.lookup_definitions ld
      JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
     WHERE ld.category = 'user_type'
       AND lv.status = 'active'
       AND lv.value = v_user_type
  ) THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 unsupported user_type %', v_user_type
      USING ERRCODE = '23514';
  END IF;

  IF v_user_type IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 user_type lookup has no active default'
      USING ERRCODE = '23514';
  END IF;

  IF v_access_scope_type NOT IN ('platform', 'tenant', 'client', 'sender') THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 unsupported access_scope_type %', v_access_scope_type
      USING ERRCODE = '23514';
  END IF;

  IF v_access_scope_type IN ('platform', 'tenant') THEN
    v_access_scope_id := NULL;
  ELSIF v_access_scope_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires access_scope_id for %', v_access_scope_type
      USING ERRCODE = '23502';
  END IF;

  SELECT u.* INTO v_existing
    FROM public.users u
   WHERE lower(u.email) = v_email
   LIMIT 1;

  -- The answer never tells a client administrator whether another account uses the address.
  IF v_client_team THEN
    IF v_existing.id IS NULL AND v_auth_user_id IS NOT NULL THEN
      SELECT u.* INTO v_existing FROM public.users u WHERE u.id = v_auth_user_id;
    END IF;
    IF v_existing.id IS NOT NULL THEN
      IF v_existing.organization_id IS DISTINCT FROM v_actor.organization_id
         OR v_existing.user_type NOT IN ('client_admin', 'sender_user')
         OR public.client_team_member_client_v1(v_existing.access_scope_type, v_existing.access_scope_id)
            IS DISTINCT FROM v_actor.access_scope_id THEN
        RAISE EXCEPTION 'client_team:email_unavailable' USING ERRCODE = '23505';
      END IF;
      IF v_existing.status IS DISTINCT FROM 'invited' OR v_existing.user_type <> v_role_key
         OR v_existing.access_scope_id IS DISTINCT FROM v_access_scope_id THEN
        RAISE EXCEPTION 'client_team:already_member' USING ERRCODE = '23505';
      END IF;
    END IF;
  END IF;

  IF v_existing.id IS NOT NULL AND v_existing.organization_id IS DISTINCT FROM v_target_org_id THEN
    -- Only a platform account learns that the address is in use elsewhere.
    IF v_actor.access_scope_type IS DISTINCT FROM 'platform' THEN
      RAISE EXCEPTION 'tenant_user_invite:email_unavailable' USING ERRCODE = '23505';
    END IF;
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 email % already belongs to another organization', v_email
      USING ERRCODE = '23505';
  END IF;

  IF v_existing.id IS NULL AND v_auth_user_id IS NOT NULL THEN
    SELECT u.* INTO v_existing
      FROM public.users u
     WHERE u.id = v_auth_user_id
     LIMIT 1;

    IF v_existing.id IS NOT NULL AND v_existing.organization_id IS DISTINCT FROM v_target_org_id THEN
      IF v_actor.access_scope_type IS DISTINCT FROM 'platform' THEN
        RAISE EXCEPTION 'tenant_user_invite:email_unavailable' USING ERRCODE = '23505';
      END IF;
      RAISE EXCEPTION 'tenant_user_invite_apply_v1 auth user % already belongs to another organization', v_auth_user_id
        USING ERRCODE = '23505';
    END IF;
  END IF;

  SELECT t.* INTO v_template FROM public.rbac_role_templates t
  WHERE t.key = v_role_key AND t.is_active FOR UPDATE;
  SELECT r.* INTO v_role FROM public.rbac_roles r
  WHERE r.organization_id = v_target_org_id AND r.key = v_role_key FOR UPDATE;

  IF (v_role.id IS NULL AND v_template.id IS NULL) OR v_role.is_active IS FALSE THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 role_key % not found or provisionable for org %', v_role_key, v_target_org_id
      USING ERRCODE = '23503';
  END IF;

  -- Preflight and apply check the rights the invitation would confer.
  PERFORM public.tenant_user_invite_assert_role_subset_v1(v_actor, v_target_org_id,
    COALESCE(v_existing.user_type, v_user_type), v_role_key, v_role.id, v_template.id,
    COALESCE(v_existing.access_scope_type, v_access_scope_type),
    CASE WHEN v_existing.id IS NULL THEN v_access_scope_id ELSE v_existing.access_scope_id END,
    COALESCE(v_existing.id, v_auth_user_id));

  IF v_preflight_only THEN
    RETURN jsonb_build_object(
      'ok', true,
      'preflight_only', true,
      'organization_id', v_target_org_id,
      'role_key', v_role_key,
      'existing_user_id', v_existing.id
    );
  END IF;

  v_target_user_id := COALESCE(v_existing.id, v_auth_user_id);

  IF v_target_user_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 requires auth_user_id for a new user'
      USING ERRCODE = '23502';
  END IF;

  v_status := CASE WHEN v_invite_email_sent OR v_invite_email_requested THEN 'invited' ELSE 'active' END;
  v_full_name := COALESCE(v_full_name, v_email);

  INSERT INTO public.users (
    id,
    organization_id,
    email,
    full_name,
    user_type,
    status,
    access_scope_type,
    access_scope_id
  ) VALUES (
    v_target_user_id,
    v_target_org_id,
    v_email,
    v_full_name,
    v_user_type,
    v_status,
    v_access_scope_type,
    v_access_scope_id
  )
  ON CONFLICT (id) DO UPDATE
  SET email = EXCLUDED.email,
      full_name = COALESCE(NULLIF(public.users.full_name, ''), EXCLUDED.full_name)
  RETURNING id INTO v_target_user_id;

  IF v_template.id IS NOT NULL THEN
    PERFORM public.provision_rbac_roles_from_templates_v1(v_target_org_id, ARRAY[v_role_key], NULL);
  END IF;

  SELECT r.id INTO v_role_id
    FROM public.rbac_roles r
   WHERE r.organization_id = v_target_org_id
     AND r.key = v_role_key
   LIMIT 1;

  IF v_role_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_apply_v1 role_key % not found in org %', v_role_key, v_target_org_id
      USING ERRCODE = '23503';
  END IF;

  SELECT a.id INTO v_assignment_id
    FROM public.rbac_user_role_assignments a
   WHERE a.organization_id = v_target_org_id
     AND a.user_id = v_target_user_id
     AND a.role_id = v_role_id
     AND a.revoked_at IS NULL
   LIMIT 1;

  IF v_assignment_id IS NULL THEN
    INSERT INTO public.rbac_user_role_assignments (
      organization_id,
      user_id,
      role_id,
      assigned_by_user_id,
      metadata
    ) VALUES (
      v_target_org_id,
      v_target_user_id,
      v_role_id,
      v_actor_user_id,
      jsonb_strip_nulls(jsonb_build_object(
        'source', 'tenant_user_invite_apply_v1',
        'invite_email_sent', v_invite_email_sent,
        'send_invite_email_requested', v_invite_email_requested,
        'invite_redirect_to', v_invite_redirect_to
      ))
    )
    RETURNING id INTO v_assignment_id;
  ELSE
    v_idempotent := TRUE;
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system,
    correlation_id, settings_resolution_id
  ) VALUES (
    v_decision_id, v_target_org_id,
    'users.invite', 'user', v_target_user_id,
    'tenant_user_invite_apply_v1',
    CASE WHEN v_idempotent THEN 'idempotent_existing_assignment' ELSE 'invited' END,
    jsonb_strip_nulls(jsonb_build_object(
      'actor_user_id', v_actor_user_id,
      'email', v_email,
      'role_key', v_role_key,
      'user_type', v_user_type,
      'access_scope_type', v_access_scope_type,
      'access_scope_id', v_access_scope_id,
      'invite_email_sent', v_invite_email_sent,
      'send_invite_email_requested', v_invite_email_requested,
      'idempotent_no_op', v_idempotent
    )) || jsonb_build_object('invite_redirect_to', v_invite_redirect_to),
    'tenant_user_invite_apply_v1', v_correlation_id, v_decision_id
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload,
    correlation_id, status
  ) VALUES (
    v_target_org_id, 'user.invited', 'user', v_target_user_id,
    jsonb_strip_nulls(jsonb_build_object(
      'actor_user_id', v_actor_user_id,
      'email', v_email,
      'role_key', v_role_key,
      'user_type', v_user_type,
      'invite_email_sent', v_invite_email_sent,
      'send_invite_email_requested', v_invite_email_requested,
      'idempotent_no_op', v_idempotent
    )) || jsonb_build_object('invite_redirect_to', v_invite_redirect_to),
    v_correlation_id, 'pending'
  );

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'ok', true,
    'user_id', v_target_user_id,
    'organization_id', v_target_org_id,
    'email', v_email,
    'full_name', v_full_name,
    'user_type', v_user_type,
    'role_key', v_role_key,
    'status', v_status,
    'access_scope_type', v_access_scope_type,
    'access_scope_id', v_access_scope_id,
    'rbac_user_role_assignment_id', v_assignment_id,
    'invite_email_sent', v_invite_email_sent,
    'invite_redirect_to', v_invite_redirect_to,
    'idempotent_no_op', v_idempotent,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  ));
END;
$function$
;
REVOKE ALL ON FUNCTION public.tenant_user_invite_apply_v1(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_apply_v1(JSONB) TO service_role;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_resend_assert_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_is_service BOOLEAN := public.request_role_is_service_v1();
  v_actor_user_id UUID := CASE
    WHEN public.request_role_is_service_v1() THEN COALESCE(NULLIF(p_args->>'actor_user_id', '')::uuid, auth.uid())
    ELSE auth.uid()
  END;
  v_target_org_id UUID := NULLIF(p_args->>'organization_id', '')::uuid;
  v_target_user_id UUID := NULLIF(p_args->>'target_user_id', '')::uuid;
  v_email TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'email', '')), ''));
  v_actor_org_id UUID;
  v_target_org UUID;
  v_target_email TEXT;
  v_target_status TEXT;
  v_role_key TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'role_key', '')), ''));
  v_status_is_invited BOOLEAN := FALSE;
  v_has_active_assignment BOOLEAN := FALSE;
BEGIN
  IF v_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 requires actor_user_id'
      USING ERRCODE = '23502';
  END IF;

  IF v_target_user_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 requires target_user_id'
      USING ERRCODE = '23502';
  END IF;

  SELECT u.organization_id INTO v_actor_org_id
    FROM public.users u
   WHERE u.id = v_actor_user_id;

  IF v_actor_org_id IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 actor user % not found', v_actor_user_id
      USING ERRCODE = '23503';
  END IF;

  IF NOT v_is_service THEN
    PERFORM public.assert_capability_v1('users.manage');
  END IF;

  SELECT u.organization_id, lower(u.email), u.status
    INTO v_target_org, v_target_email, v_target_status
    FROM public.users u
   WHERE u.id = v_target_user_id;

  IF v_target_org IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 target user % not found', v_target_user_id
      USING ERRCODE = '23503';
  END IF;

  v_target_org_id := COALESCE(v_target_org_id, v_actor_org_id);

  IF v_target_org IS DISTINCT FROM v_target_org_id
     OR (v_actor_org_id IS NOT NULL AND v_target_org_id <> v_actor_org_id AND NOT public.is_platform_user()) THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 target user % outside tenant scope', v_target_user_id
      USING ERRCODE = '42501';
  END IF;

  -- A client-scoped inviter reaches only people of the own client.
  IF EXISTS (
    SELECT 1 FROM public.users actor JOIN public.users target ON target.id = v_target_user_id
     WHERE actor.id = v_actor_user_id AND actor.access_scope_type IN ('client', 'sender')
       AND public.client_team_member_client_v1(target.access_scope_type, target.access_scope_id)
           IS DISTINCT FROM public.client_team_member_client_v1(actor.access_scope_type, actor.access_scope_id)
  ) THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 target user % outside client scope', v_target_user_id
      USING ERRCODE = '42501';
  END IF;

  IF v_email IS NOT NULL AND v_email <> v_target_email THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 email does not match target user'
      USING ERRCODE = '23514';
  END IF;

  IF v_role_key IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 requires role_key'
      USING ERRCODE = '23502';
  END IF;

  SELECT COALESCE((lv.metadata->>'is_invited')::boolean, FALSE)
    INTO v_status_is_invited
    FROM public.lookup_definitions ld
    JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
   WHERE ld.category = 'user_status'
     AND lv.value = v_target_status
   LIMIT 1;

  IF NOT COALESCE(v_status_is_invited, FALSE) THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 target user % is not invited', v_target_user_id
      USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM public.rbac_user_role_assignments a
      JOIN public.rbac_roles r ON r.id = a.role_id
     WHERE a.organization_id = v_target_org
       AND a.user_id = v_target_user_id
       AND a.revoked_at IS NULL
       AND r.key = v_role_key
  ) INTO v_has_active_assignment;

  IF NOT COALESCE(v_has_active_assignment, FALSE) THEN
    RAISE EXCEPTION 'tenant_user_invite_resend_assert_v1 role_key % is not actively assigned to target user %', v_role_key, v_target_user_id
      USING ERRCODE = '23514';
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'actor_user_id', v_actor_user_id,
    'target_user_id', v_target_user_id,
    'organization_id', v_target_org,
    'email', v_target_email,
    'role_key', v_role_key,
    'status', v_target_status
  );
END;
$function$
;
REVOKE ALL ON FUNCTION public.tenant_user_invite_resend_assert_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_resend_assert_v1(JSONB) TO authenticated, service_role;

-------------------------------------------------------------------------------
-- 4) The team itself: list, change role, deactivate and reactivate.
-------------------------------------------------------------------------------
CREATE FUNCTION public.client_team_list_v1()
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_actor public.users := public.client_team_actor_v1();
BEGIN
  RETURN jsonb_build_object(
    'ok', TRUE,
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
          'user_id', u.id, 'email', u.email, 'full_name', u.full_name, 'role', u.user_type,
          'sender_id', CASE WHEN u.access_scope_type = 'sender' THEN u.access_scope_id END,
          'sender_name', s.name, 'status', u.status, 'last_login_at', u.last_login_at,
          'created_at', u.created_at, 'is_self', u.id = v_actor.id) ORDER BY lower(u.full_name), u.id)
        FROM public.users u
        LEFT JOIN public.senders s ON u.access_scope_type = 'sender' AND s.id = u.access_scope_id
       WHERE u.organization_id = v_actor.organization_id
         AND u.user_type IN ('client_admin', 'sender_user')
         AND ((u.access_scope_type = 'client' AND u.access_scope_id = v_actor.access_scope_id)
           OR (u.access_scope_type = 'sender' AND s.client_id = v_actor.access_scope_id))), '[]'::jsonb),
    'senders', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name) ORDER BY lower(s.name), s.id)
        FROM public.senders s
       WHERE s.client_id = v_actor.access_scope_id AND s.status = 'active'), '[]'::jsonb));
END;
$function$;

CREATE FUNCTION public.client_team_change_role_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_actor public.users := public.client_team_writer_v1();
  v_target public.users := public.client_team_target_v1(v_actor, NULLIF(p_args->>'target_user_id', '')::uuid);
  v_role TEXT := p_args->>'role';
  v_sender UUID := NULLIF(p_args->>'sender_id', '')::uuid;
  v_scope_type TEXT;
  v_scope_id UUID;
  v_role_id UUID;
  v_changed BOOLEAN;
  v_decision UUID := gen_random_uuid();
  v_correlation UUID := gen_random_uuid();
BEGIN
  IF v_role = 'client_admin' THEN
    v_scope_type := 'client'; v_scope_id := v_actor.access_scope_id;
  ELSIF v_role = 'sender_user' THEN
    SELECT s.id INTO v_scope_id FROM public.senders s
     WHERE s.id = v_sender AND s.client_id = v_actor.access_scope_id AND s.status = 'active';
    v_scope_type := 'sender';
    IF v_scope_id IS NULL THEN
      RAISE EXCEPTION 'client_team:sender_not_found' USING ERRCODE = '42501';
    END IF;
  ELSE
    RAISE EXCEPTION 'client_team:role_not_allowed' USING ERRCODE = '42501';
  END IF;
  IF v_target.status = 'suspended' THEN
    RAISE EXCEPTION 'client_team:member_suspended' USING ERRCODE = '23514';
  END IF;

  v_changed := (v_target.user_type, v_target.access_scope_type, v_target.access_scope_id)
    IS DISTINCT FROM (v_role, v_scope_type, v_scope_id);
  IF v_changed THEN
    PERFORM public.provision_rbac_roles_from_templates_v1(v_actor.organization_id, ARRAY[v_role], NULL);
    SELECT id INTO v_role_id FROM public.rbac_roles
     WHERE organization_id = v_actor.organization_id AND key = v_role AND is_active;
    IF v_role_id IS NULL THEN
      RAISE EXCEPTION 'client_team:role_not_allowed' USING ERRCODE = '42501';
    END IF;
    -- The same check as an invitation: nobody receives a right the caller could not give.
    PERFORM public.tenant_user_invite_assert_role_subset_v1(v_actor, v_actor.organization_id, v_role, v_role,
      v_role_id, NULL, v_scope_type, v_scope_id, v_target.id);

    UPDATE public.users SET user_type = v_role, access_scope_type = v_scope_type, access_scope_id = v_scope_id
     WHERE id = v_target.id;
    UPDATE public.rbac_user_role_assignments a SET revoked_at = now(), revoked_by_user_id = v_actor.id
      FROM public.rbac_roles r
     WHERE r.id = a.role_id AND a.user_id = v_target.id AND a.revoked_at IS NULL
       AND r.key IN ('client_admin', 'sender_user') AND r.id <> v_role_id;
    INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id, metadata)
    VALUES (v_actor.organization_id, v_target.id, v_role_id, v_actor.id, '{"source":"client_team_change_role_v1"}')
    ON CONFLICT (organization_id, user_id, role_id) WHERE revoked_at IS NULL DO NOTHING;
  END IF;

  INSERT INTO public.decision_log (id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id)
  VALUES (v_decision, v_actor.organization_id, 'users.grant_role', 'user', v_target.id,
    'client_team_change_role_v1', CASE WHEN v_changed THEN 'changed' ELSE 'noop' END,
    jsonb_build_object('actor_user_id', v_actor.id, 'client_id', v_actor.access_scope_id,
      'before', jsonb_build_object('role', v_target.user_type, 'scope_id', v_target.access_scope_id),
      'after', jsonb_build_object('role', v_role, 'scope_id', v_scope_id)),
    'client_team_change_role_v1', v_correlation);
  IF v_changed THEN
    INSERT INTO public.domain_events (organization_id, event_type, resource_type, resource_id, payload, correlation_id, status)
    VALUES (v_actor.organization_id, 'users.role_granted', 'user', v_target.id,
      jsonb_build_object('role', v_role, 'client_id', v_actor.access_scope_id), v_correlation, 'pending');
  END IF;
  RETURN jsonb_build_object('ok', TRUE, 'user_id', v_target.id, 'role', v_role,
    'sender_id', CASE WHEN v_scope_type = 'sender' THEN v_scope_id END, 'idempotent_no_op', NOT v_changed);
END;
$function$;

CREATE FUNCTION public.client_team_set_active_v1(p_args JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_actor public.users := public.client_team_writer_v1();
  v_target public.users := public.client_team_target_v1(v_actor, NULLIF(p_args->>'target_user_id', '')::uuid);
  v_active BOOLEAN := (p_args->>'active')::boolean;
  v_last RECORD;
  v_status TEXT;
  v_decision UUID := gen_random_uuid();
  v_correlation UUID := gen_random_uuid();
BEGIN
  IF v_active IS NULL THEN
    RAISE EXCEPTION 'client_team:invalid_request' USING ERRCODE = '22023';
  END IF;
  IF v_active AND v_target.status = 'suspended' THEN
    -- Only undo what this client's team did. A person whom the operator suspended stays suspended.
    SELECT d.performed_by_system, d.decision_inputs->>'client_id' AS client_id,
           d.decision_inputs->>'prior_status' AS prior_status
      INTO v_last
      FROM public.decision_log d
     WHERE d.organization_id = v_actor.organization_id AND d.resource_type = 'user' AND d.resource_id = v_target.id
       AND d.decision_category = 'users.suspend'
     ORDER BY d."timestamp" DESC, (d.decision_outcome = 'suspended') LIMIT 1;
    IF v_last.performed_by_system IS DISTINCT FROM 'client_team_set_active_v1'
       OR v_last.client_id IS DISTINCT FROM v_actor.access_scope_id::text THEN
      RAISE EXCEPTION 'client_team:suspended_by_operator' USING ERRCODE = '42501';
    END IF;
    -- A person who never accepted goes back to waiting for the invitation.
    v_status := CASE WHEN v_last.prior_status = 'invited' THEN 'invited' ELSE 'active' END;
  ELSIF v_active THEN
    v_status := v_target.status;
  ELSE
    v_status := 'suspended';
  END IF;

  IF v_status IS DISTINCT FROM v_target.status THEN
    UPDATE public.users SET status = v_status WHERE id = v_target.id;
    INSERT INTO public.decision_log (id, organization_id, decision_category, resource_type, resource_id,
      decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id)
    VALUES (v_decision, v_actor.organization_id, CASE WHEN v_active THEN 'users.reactivate' ELSE 'users.suspend' END,
      'user', v_target.id, 'client_team_set_active_v1', CASE WHEN v_active THEN 'reactivated' ELSE 'suspended' END,
      jsonb_build_object('actor_user_id', v_actor.id, 'client_id', v_actor.access_scope_id,
        'prior_status', v_target.status, 'status', v_status),
      'client_team_set_active_v1', v_correlation);
    INSERT INTO public.domain_events (organization_id, event_type, resource_type, resource_id, payload, correlation_id, status)
    VALUES (v_actor.organization_id, CASE WHEN v_active THEN 'users.reactivated' ELSE 'users.suspended' END, 'user',
      v_target.id, jsonb_build_object('target_user_id', v_target.id, 'prior_status', v_target.status), v_correlation, 'pending');
  END IF;
  RETURN jsonb_build_object('ok', TRUE, 'user_id', v_target.id, 'status', v_status,
    'idempotent_no_op', v_status IS NOT DISTINCT FROM v_target.status);
END;
$function$;

CREATE FUNCTION api.client_team_list_v1() RETURNS JSONB LANGUAGE sql STABLE SET search_path TO public, pg_temp
AS $function$ SELECT public.client_team_list_v1() $function$;
CREATE FUNCTION api.client_team_change_role_v1(p_args JSONB) RETURNS JSONB LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.client_team_change_role_v1(p_args) $function$;
CREATE FUNCTION api.client_team_set_active_v1(p_args JSONB) RETURNS JSONB LANGUAGE sql SET search_path TO public, pg_temp
AS $function$ SELECT public.client_team_set_active_v1(p_args) $function$;

REVOKE ALL ON FUNCTION public.client_team_list_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.client_team_change_role_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.client_team_set_active_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.client_team_list_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.client_team_change_role_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.client_team_set_active_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.client_team_list_v1() TO authenticated;
GRANT EXECUTE ON FUNCTION public.client_team_change_role_v1(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.client_team_set_active_v1(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION api.client_team_list_v1() TO authenticated;
GRANT EXECUTE ON FUNCTION api.client_team_change_role_v1(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION api.client_team_set_active_v1(JSONB) TO authenticated;

COMMIT;
