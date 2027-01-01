-- Apply hierarchy and JIT before scoped RBAC, and enterprise identity before
-- the SCIM mutation boundary. Neither JIT nor scoped RBAC alone is sufficient.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';
SELECT pg_advisory_xact_lock(hashtext('20270101034516_enterprise_scim_assignment_eligibility_v1'));

DO $prerequisites$
BEGIN
  IF to_regclass('public.hierarchy_nodes') IS NULL
     OR to_regclass('public.enterprise_identity_connections') IS NULL
     OR to_regprocedure('public.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)') IS NULL THEN
    RAISE EXCEPTION 'SCIM role integration requires hierarchy, enterprise identity and atomic SCIM mutations';
  END IF;
  -- JIT alone installs both the writer and a window-aware view. Its temporary
  -- scope ban must be replaced by the hierarchy FK and active-node validator.
  IF EXISTS (
    SELECT FROM pg_constraint
     WHERE conrelid = 'public.rbac_user_role_assignments'::regclass
       AND conname = 'rbac_user_role_assignments_unscoped_ck'
  ) THEN
    RAISE EXCEPTION 'SCIM role integration requires removal of the temporary unscoped constraint';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = 'public.rbac_user_role_assignments'::regclass
       AND tgname = 'trg_rbac_user_role_assignments_set_effective_from_v1'
       AND tgenabled IN ('O', 'A')
  ) OR NOT EXISTS (
    SELECT FROM pg_constraint
     WHERE conrelid = 'public.rbac_user_role_assignments'::regclass
       AND conname = 'rbac_user_role_assignments_scope_node_fk'
       AND contype = 'f' AND convalidated AND confrelid = 'public.hierarchy_nodes'::regclass
  ) OR NOT EXISTS (
    SELECT FROM pg_trigger
     WHERE tgrelid = 'public.rbac_user_role_assignments'::regclass
       AND tgname = 'trg_rbac_user_role_assignments_scope_validate_v1'
       AND tgfoid = to_regprocedure('public.rbac_user_role_assignments_scope_validate_v1()')
       AND tgenabled IN ('O', 'A')
  ) OR (
    SELECT count(DISTINCT d.refobjid)
      FROM pg_rewrite r
      JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid
        AND d.refclassid = 'pg_proc'::regclass
     WHERE r.ev_class = to_regclass('public.rbac_effective_assignments_v1')
       AND d.refobjid IN (to_regprocedure('public.organization_access_open_v1(uuid)'),
                          to_regprocedure('public.organization_membership_is_active_v1(uuid,uuid)'))
  ) <> 2 OR (
    SELECT count(DISTINCT a.attname)
      FROM pg_rewrite r
      JOIN pg_depend d ON d.classid = 'pg_rewrite'::regclass AND d.objid = r.oid
        AND d.refclassid = 'pg_class'::regclass
      JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
     WHERE r.ev_class = to_regclass('public.rbac_effective_assignments_v1')
       AND a.attrelid = 'public.rbac_user_role_assignments'::regclass
       AND a.attname IN ('scope_node_id', 'effective_from', 'effective_to', 'revoked_at')
  ) <> 4 THEN
    RAISE EXCEPTION 'SCIM role integration requires JIT access windows followed by scoped effective assignments';
  END IF;
END;
$prerequisites$;

-- Only the definer RPC calls this, with the tenant/role and user locks held
-- and the group change already visible in this transaction.
CREATE FUNCTION public.enterprise_scim_sync_group_role_v1(
  p_organization_id UUID, p_user_id UUID, p_role_id UUID, p_reason TEXT, p_idempotency_key TEXT
)
RETURNS void
LANGUAGE plpgsql SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_assignment_id UUID;
  v_grant BOOLEAN := p_reason = 'group_membership';
BEGIN
  IF v_grant THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.users u
      JOIN public.enterprise_scim_users su ON su.organization_id = u.organization_id AND su.user_id = u.id
       WHERE u.organization_id = p_organization_id AND u.id = p_user_id AND u.status = 'active' AND su.active
    ) THEN RETURN; END IF;
  ELSIF p_reason IN ('group_member_removed', 'group_deactivated', 'group_deleted') THEN
    IF EXISTS (
      SELECT 1 FROM public.enterprise_scim_group_members gm
      JOIN public.enterprise_scim_groups g ON g.organization_id = gm.organization_id AND g.id = gm.group_id
       WHERE gm.organization_id = p_organization_id AND gm.user_id = p_user_id
         AND g.role_id = p_role_id AND g.active
    ) THEN RETURN; END IF;
  ELSE
    RAISE EXCEPTION 'invalid SCIM group role operation' USING ERRCODE = '22023';
  END IF;

  -- The partial unique index reserves the tuple even for node-only, future
  -- and expired grants. Lock its occupant before taking a fresh view snapshot
  -- so a concurrent change to scope or window cannot be missed after a wait.
  SELECT a.id INTO v_assignment_id FROM public.rbac_user_role_assignments a
   WHERE a.organization_id = p_organization_id AND a.user_id = p_user_id
     AND a.role_id = p_role_id AND a.revoked_at IS NULL
   FOR UPDATE;

  IF NOT FOUND THEN
    IF v_grant THEN
      INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, metadata)
      VALUES (p_organization_id, p_user_id, p_role_id,
        jsonb_build_object('source', 'scim', 'reason', p_reason, 'idempotency_key', p_idempotency_key));
    END IF;
    RETURN;
  END IF;

  IF v_grant THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.rbac_effective_assignments_v1 e
       WHERE e.organization_id = p_organization_id AND e.user_id = p_user_id AND e.role_id = p_role_id
    ) THEN
      RAISE EXCEPTION 'SCIM group role conflicts with an existing assignment' USING ERRCODE = '23505';
    END IF;
  ELSE
    -- Suspension and inactive membership hide grants from the effective view.
    -- Remove the current tenant grant so restoring access cannot revive it.
    UPDATE public.rbac_user_role_assignments
       SET revoked_at = now(), metadata = metadata || jsonb_build_object(
         'reason', p_reason, 'idempotency_key', p_idempotency_key)
     WHERE id = v_assignment_id AND organization_id = p_organization_id
       AND user_id = p_user_id AND role_id = p_role_id
       AND revoked_at IS NULL AND metadata->>'source' = 'scim'
       AND scope_node_id IS NULL AND effective_from <= now()
       AND (effective_to IS NULL OR effective_to > now());
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.enterprise_scim_sync_group_role_v1(UUID, UUID, UUID, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;

CREATE OR REPLACE FUNCTION public.enterprise_scim_mutate_v1(
  p_organization_id UUID,
  p_token_id UUID,
  p_idempotency_key TEXT,
  p_request_digest TEXT,
  p_operation TEXT,
  p_resource_id UUID,
  p_payload JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_claim public.enterprise_scim_idempotency%ROWTYPE;
  v_user_id UUID;
  v_scim_user_id UUID;
  v_group_id UUID;
  v_role_id UUID;
  v_member_id UUID;
  v_org_id UUID := p_organization_id;
  v_full_name TEXT;
  v_external_id TEXT;
  v_display_name TEXT;
  v_role_key TEXT;
  v_active BOOLEAN;
  v_old_active BOOLEAN;
  v_path TEXT;
  v_op TEXT;
  v_status INTEGER;
  v_body JSONB;
  v_reason TEXT;
  v_member JSONB;
  v_operation JSONB;
BEGIN
  IF v_org_id IS NULL OR p_idempotency_key IS NULL
     OR p_idempotency_key !~ '^[A-Za-z0-9._:-]{8,200}$'
     OR p_request_digest IS NULL OR p_request_digest !~ '^[0-9a-f]{64}$'
     OR p_operation IS NULL OR p_payload IS NULL THEN
    RAISE EXCEPTION 'invalid SCIM mutation parameters' USING ERRCODE = '22023';
  END IF;

  -- The marker row is the atomic claim. The row lock makes a concurrent retry wait
  -- for the first mutation and then replay its committed response exactly.
  INSERT INTO public.enterprise_scim_idempotency (
    organization_id, idempotency_key, request_digest, response_status, response_body
  ) VALUES (v_org_id, p_idempotency_key, p_request_digest, 200, '{"__scim_claim":true}'::jsonb)
  ON CONFLICT (organization_id, idempotency_key) DO NOTHING;

  SELECT * INTO v_claim
    FROM public.enterprise_scim_idempotency
   WHERE organization_id = v_org_id AND idempotency_key = p_idempotency_key
   FOR UPDATE;
  IF v_claim.request_digest <> p_request_digest THEN
    RAISE EXCEPTION 'Idempotency-Key was already used for a different request'
      USING ERRCODE = '23505';
  END IF;
  IF v_claim.response_status <> 200 OR NOT (v_claim.response_body ? '__scim_claim') THEN
    RETURN jsonb_build_object('status', v_claim.response_status, 'body', v_claim.response_body);
  END IF;

  v_reason := NULLIF(btrim(COALESCE(p_payload->>'reason', '')), '');

  IF p_operation IN ('user.create', 'user.update', 'user.delete') THEN
    IF p_operation = 'user.create' THEN
      -- Mapping must never create an identity or attach a user from a different tenant.
      v_user_id := NULLIF(p_payload->>'user_id', '')::uuid;
      PERFORM 1 FROM public.users WHERE id = v_user_id AND organization_id = p_organization_id FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'SCIM user is outside the tenant' USING ERRCODE = '42501'; END IF;
      v_active := COALESCE((p_payload->>'active')::boolean, TRUE);
      v_full_name := NULLIF(btrim(p_payload->>'full_name'), '');
      INSERT INTO public.enterprise_scim_users (organization_id, user_id, external_id, active)
      VALUES (p_organization_id, v_user_id, btrim(p_payload->>'external_id'), v_active)
      RETURNING id INTO v_scim_user_id;
    ELSE
      v_scim_user_id := p_resource_id;
      UPDATE public.enterprise_scim_users
         SET active = p_operation <> 'user.delete' AND COALESCE((p_payload->>'active')::boolean, active),
             updated_at = now()
       WHERE organization_id = p_organization_id AND id = v_scim_user_id
       RETURNING user_id, active INTO v_user_id, v_active;
      IF NOT FOUND THEN RAISE EXCEPTION 'SCIM user not found' USING ERRCODE = '22023'; END IF;
      v_full_name := NULLIF(btrim(p_payload->>'display_name'), '');
    END IF;
    UPDATE public.users SET status = CASE WHEN v_active THEN 'active' ELSE 'suspended' END,
      full_name = COALESCE(v_full_name, full_name)
     WHERE organization_id = p_organization_id AND id = v_user_id;
    IF NOT v_active THEN
      UPDATE public.rbac_user_role_assignments
         SET revoked_at = now(),
             metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
               'source', 'scim', 'reason', CASE WHEN p_operation = 'user.delete' THEN 'user_deleted' ELSE COALESCE(v_reason, 'user_deprovisioned') END,
               'idempotency_key', p_idempotency_key)
       WHERE organization_id = p_organization_id AND user_id = v_user_id AND revoked_at IS NULL;
    END IF;
    IF p_operation = 'user.delete' THEN
      v_status := 204; v_body := '{}'::jsonb;
    ELSE
      SELECT jsonb_build_object(
        'schemas', jsonb_build_array('urn:ietf:params:scim:schemas:core:2.0:User'),
        'id', su.id, 'externalId', su.external_id, 'userName', u.email,
        'displayName', u.full_name, 'active', su.active,
        'emails', jsonb_build_array(jsonb_build_object('value', u.email, 'type', 'work', 'primary', true)),
        'meta', jsonb_build_object('resourceType', 'User', 'created', su.created_at, 'lastModified', su.updated_at)
      ) INTO v_body
        FROM public.enterprise_scim_users su JOIN public.users u ON u.id = su.user_id
       WHERE su.organization_id = p_organization_id AND su.id = v_scim_user_id;
      v_status := CASE WHEN p_operation = 'user.create' THEN 201 ELSE 200 END;
    END IF;

  ELSIF p_operation = 'group.create' THEN
    v_external_id := NULLIF(btrim(p_payload->>'external_id'), '');
    v_display_name := NULLIF(btrim(p_payload->>'display_name'), '');
    v_role_key := lower(NULLIF(btrim(p_payload->>'role_key'), ''));
    v_active := COALESCE((p_payload->>'active')::boolean, TRUE);
    SELECT id INTO v_role_id FROM public.rbac_roles
     WHERE organization_id = p_organization_id AND key = v_role_key AND is_active;
    IF v_role_id IS NULL THEN RAISE EXCEPTION 'roleKey is not an active tenant role' USING ERRCODE = '22023'; END IF;
    -- Serialize every SCIM group mutation for an organization/role. Locking
    -- only one group permits two concurrent deprovisioners to both observe the
    -- other group as active and leave the assignment behind.
    PERFORM pg_advisory_xact_lock(hashtextextended(format('enterprise_scim_group_role:%s:%s', p_organization_id, v_role_id), 0));
    INSERT INTO public.enterprise_scim_groups (organization_id, external_id, display_name, role_id, active)
    VALUES (p_organization_id, v_external_id, v_display_name, v_role_id, v_active)
    RETURNING id INTO v_group_id;
    FOR v_member IN SELECT value FROM jsonb_array_elements(COALESCE(p_payload->'members', '[]'::jsonb)) LOOP
      IF (v_member->>'value') !~ '^[0-9a-fA-F-]{36}$' THEN CONTINUE; END IF;
      v_member_id := (v_member->>'value')::uuid;
      -- Serialize all mutations for a user, including mutations through other
      -- groups carrying the same role. This closes the deprovision/re-add race.
      PERFORM 1 FROM public.users
       WHERE id = v_member_id AND organization_id = p_organization_id
       FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'SCIM group member is outside the tenant' USING ERRCODE = '42501';
      END IF;
      INSERT INTO public.enterprise_scim_group_members (organization_id, group_id, user_id)
      VALUES (p_organization_id, v_group_id, v_member_id);
      IF v_active THEN
        PERFORM public.enterprise_scim_sync_group_role_v1(
          p_organization_id, v_member_id, v_role_id, 'group_membership', p_idempotency_key);
      END IF;
    END LOOP;
    SELECT jsonb_build_object(
      'schemas', jsonb_build_array('urn:ietf:params:scim:schemas:core:2.0:Group'),
      'id', g.id, 'externalId', g.external_id, 'displayName', g.display_name, 'active', g.active,
      'urn:masarx:scim:role', jsonb_build_object('key', r.key), 'members', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('value', u.id, 'display', u.email))
          FROM public.enterprise_scim_group_members gm JOIN public.users u ON u.id = gm.user_id
         WHERE gm.organization_id = g.organization_id AND gm.group_id = g.id), '[]'::jsonb),
      'meta', jsonb_build_object('resourceType', 'Group', 'created', g.created_at, 'lastModified', g.updated_at)
    ) INTO v_body FROM public.enterprise_scim_groups g JOIN public.rbac_roles r ON r.id = g.role_id
     WHERE g.organization_id = p_organization_id AND g.id = v_group_id;
    v_status := 201;

  ELSIF p_operation IN ('group.update', 'group.delete') THEN
    SELECT g.role_id, g.active INTO v_role_id, v_old_active FROM public.enterprise_scim_groups g
     WHERE g.organization_id = p_organization_id AND g.id = p_resource_id FOR UPDATE;
    IF v_role_id IS NULL THEN RAISE EXCEPTION 'SCIM group not found' USING ERRCODE = '22023'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(format('enterprise_scim_group_role:%s:%s', p_organization_id, v_role_id), 0));
    IF p_operation = 'group.delete' THEN
      UPDATE public.enterprise_scim_groups SET active = false, updated_at = now()
       WHERE organization_id = p_organization_id AND id = p_resource_id;
      FOR v_member_id IN SELECT user_id FROM public.enterprise_scim_group_members
       WHERE organization_id = p_organization_id AND group_id = p_resource_id
       ORDER BY user_id FOR UPDATE LOOP
        PERFORM 1 FROM public.users
         WHERE id = v_member_id AND organization_id = p_organization_id
         FOR UPDATE;
        DELETE FROM public.enterprise_scim_group_members WHERE organization_id = p_organization_id AND group_id = p_resource_id AND user_id = v_member_id;
        PERFORM public.enterprise_scim_sync_group_role_v1(
          p_organization_id, v_member_id, v_role_id, 'group_deleted', p_idempotency_key);
      END LOOP;
      v_status := 204; v_body := '{}'::jsonb;
    ELSE
      FOR v_operation IN SELECT value FROM jsonb_array_elements(COALESCE(p_payload->'operations', '[]'::jsonb)) LOOP
        v_op := lower(COALESCE(v_operation->>'op', ''));
        v_path := lower(COALESCE(v_operation->>'path', ''));
        IF v_path = 'active' OR v_path = '' AND jsonb_typeof(v_operation->'value') = 'boolean' THEN
          IF jsonb_typeof(v_operation->'value') = 'boolean' AND v_op IN ('add', 'replace') THEN
            v_active := (v_operation->>'value')::boolean;
            UPDATE public.enterprise_scim_groups SET active = v_active, updated_at = now()
             WHERE organization_id = p_organization_id AND id = p_resource_id;
            IF NOT v_active AND v_old_active THEN
              FOR v_member_id IN SELECT user_id FROM public.enterprise_scim_group_members
               WHERE organization_id = p_organization_id AND group_id = p_resource_id
               ORDER BY user_id LOOP
                PERFORM 1 FROM public.users
                 WHERE id = v_member_id AND organization_id = p_organization_id
                 FOR UPDATE;
                PERFORM public.enterprise_scim_sync_group_role_v1(
                  p_organization_id, v_member_id, v_role_id, 'group_deactivated', p_idempotency_key);
              END LOOP;
            END IF;
            v_old_active := v_active;
          END IF;
        ELSIF v_path = 'members' OR (v_path = '' AND jsonb_typeof(v_operation->'value') = 'object' AND (v_operation->'value') ? 'members') THEN
          FOR v_member IN SELECT value FROM jsonb_array_elements(CASE WHEN v_path = 'members' AND jsonb_typeof(v_operation->'value') = 'array' THEN v_operation->'value' WHEN v_path = 'members' THEN jsonb_build_array(v_operation->'value') ELSE v_operation->'value'->'members' END) LOOP
            IF (v_member->>'value') !~ '^[0-9a-fA-F-]{36}$' THEN CONTINUE; END IF;
            v_member_id := (v_member->>'value')::uuid;
            PERFORM 1 FROM public.users
             WHERE id = v_member_id AND organization_id = p_organization_id
             FOR UPDATE;
            IF NOT FOUND THEN RAISE EXCEPTION 'SCIM group member is outside the tenant' USING ERRCODE = '42501'; END IF;
            IF v_op = 'add' THEN
              INSERT INTO public.enterprise_scim_group_members (organization_id, group_id, user_id) VALUES (p_organization_id, p_resource_id, v_member_id) ON CONFLICT (organization_id, group_id, user_id) DO NOTHING;
              IF v_old_active THEN
                PERFORM public.enterprise_scim_sync_group_role_v1(
                  p_organization_id, v_member_id, v_role_id, 'group_membership', p_idempotency_key);
              END IF;
            ELSIF v_op = 'remove' THEN
              DELETE FROM public.enterprise_scim_group_members WHERE organization_id = p_organization_id AND group_id = p_resource_id AND user_id = v_member_id;
              IF FOUND THEN
                PERFORM public.enterprise_scim_sync_group_role_v1(
                  p_organization_id, v_member_id, v_role_id, 'group_member_removed', p_idempotency_key);
              END IF;
            END IF;
          END LOOP;
        END IF;
      END LOOP;
      SELECT jsonb_build_object(
        'schemas', jsonb_build_array('urn:ietf:params:scim:schemas:core:2.0:Group'),
        'id', g.id, 'externalId', g.external_id, 'displayName', g.display_name, 'active', g.active,
        'urn:masarx:scim:role', jsonb_build_object('key', r.key), 'members', COALESCE((SELECT jsonb_agg(jsonb_build_object('value', u.id, 'display', u.email)) FROM public.enterprise_scim_group_members gm JOIN public.users u ON u.id = gm.user_id WHERE gm.organization_id = g.organization_id AND gm.group_id = g.id), '[]'::jsonb),
        'meta', jsonb_build_object('resourceType', 'Group', 'created', g.created_at, 'lastModified', g.updated_at)
      ) INTO v_body FROM public.enterprise_scim_groups g JOIN public.rbac_roles r ON r.id = g.role_id WHERE g.organization_id = p_organization_id AND g.id = p_resource_id;
      v_status := 200;
    END IF;
  ELSE
    RAISE EXCEPTION 'unsupported SCIM mutation %', p_operation USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.enterprise_scim_audit (organization_id, token_id, operation, resource_type, resource_id, idempotency_key, request_digest, metadata)
  VALUES (p_organization_id, p_token_id, p_operation, CASE WHEN p_operation LIKE 'user.%' THEN 'User' ELSE 'Group' END, COALESCE(p_resource_id, v_scim_user_id, v_group_id), p_idempotency_key, p_request_digest,
    jsonb_build_object('source', 'scim', 'reason', COALESCE(v_reason, p_operation), 'idempotency_key', p_idempotency_key));
  UPDATE public.enterprise_scim_idempotency SET response_status = v_status, response_body = v_body
   WHERE organization_id = p_organization_id AND idempotency_key = p_idempotency_key;
  RETURN jsonb_build_object('status', v_status, 'body', v_body);
END;
$function$;

REVOKE ALL ON FUNCTION public.enterprise_scim_mutate_v1(UUID, UUID, TEXT, TEXT, TEXT, UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enterprise_scim_mutate_v1(UUID, UUID, TEXT, TEXT, TEXT, UUID, JSONB) TO service_role;
COMMENT ON FUNCTION public.enterprise_scim_mutate_v1(UUID, UUID, TEXT, TEXT, TEXT, UUID, JSONB)
  IS 'Atomic SCIM mutation boundary. Claims idempotency, applies tenant-scoped projection and RBAC deprovisioning, and writes audit metadata in one transaction.';
COMMIT;
