-- ACC-06: SCIM mutation transaction and RBAC lifecycle hardening.
-- Every stateful SCIM update below takes the tenant-scoped row locks, applies the
-- canonical projection and RBAC changes, persists idempotency, and appends audit
-- evidence before the transaction commits.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT pg_advisory_xact_lock(hashtext('20261230143000_enterprise_scim_atomic_mutations_v1'));

CREATE OR REPLACE FUNCTION public.enterprise_scim_mutation_response_v1(
  p_status INTEGER,
  p_body JSONB
) RETURNS JSONB
LANGUAGE SQL IMMUTABLE
AS $$ SELECT jsonb_build_object('status', p_status, 'body', COALESCE(p_body, '{}'::jsonb)) $$;

CREATE OR REPLACE FUNCTION public.enterprise_scim_user_mutate_v1(
  p_organization_id UUID,
  p_token_id UUID,
  p_scim_user_id UUID,
  p_operation TEXT,
  p_active BOOLEAN DEFAULT NULL,
  p_display_name TEXT DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL,
  p_request_digest TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_existing public.enterprise_scim_idempotency%ROWTYPE;
  v_scim public.enterprise_scim_users%ROWTYPE;
  v_user public.users%ROWTYPE;
  v_status INTEGER;
  v_body JSONB;
  v_active BOOLEAN;
BEGIN
  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_existing
      FROM public.enterprise_scim_idempotency
     WHERE organization_id = p_organization_id
       AND idempotency_key = p_idempotency_key
     FOR UPDATE;
    IF v_existing.idempotency_key IS NOT NULL THEN
      IF v_existing.request_digest IS DISTINCT FROM p_request_digest THEN
        RETURN public.enterprise_scim_mutation_response_v1(409, jsonb_build_object(
          'schemas', jsonb_build_array('urn:ietf:params:scim:api:messages:2.0:Error'),
          'status', '409', 'scimType', 'uniqueness',
          'detail', 'Idempotency-Key was already used for a different request'));
      END IF;
      RETURN public.enterprise_scim_mutation_response_v1(v_existing.response_status, v_existing.response_body);
    END IF;
  END IF;

  SELECT su.* INTO v_scim
    FROM public.enterprise_scim_users su
   WHERE su.organization_id = p_organization_id AND su.id = p_scim_user_id
   FOR UPDATE;
  IF v_scim.id IS NOT NULL THEN
    SELECT u.* INTO v_user FROM public.users u
     WHERE u.organization_id = p_organization_id AND u.id = v_scim.user_id
     FOR UPDATE;
  END IF;
  IF v_scim.id IS NULL THEN
    v_status := 404;
    v_body := jsonb_build_object('schemas', jsonb_build_array('urn:ietf:params:scim:api:messages:2.0:Error'), 'status', '404', 'scimType', 'invalidPath', 'detail', 'User not found');
  ELSE
    v_active := CASE WHEN lower(p_operation) = 'delete' THEN false ELSE COALESCE(p_active, v_scim.active) END;
    UPDATE public.enterprise_scim_users
       SET active = v_active, updated_at = now()
     WHERE organization_id = p_organization_id AND id = p_scim_user_id;
    UPDATE public.users
       SET status = CASE WHEN v_active THEN 'active' ELSE 'suspended' END,
           full_name = CASE WHEN NULLIF(btrim(p_display_name), '') IS NULL THEN full_name ELSE btrim(p_display_name) END
     WHERE organization_id = p_organization_id AND id = v_scim.user_id;
    IF NOT v_active THEN
      UPDATE public.rbac_user_role_assignments
         SET revoked_at = COALESCE(revoked_at, now()),
             revoked_by_user_id = NULL,
             metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('source', 'scim', 'reason', 'user_deactivated'),
             updated_at = now()
       WHERE organization_id = p_organization_id AND user_id = v_scim.user_id AND revoked_at IS NULL;
    END IF;
    SELECT su.id, su.external_id, su.active, su.created_at, su.updated_at,
           u.email, u.full_name
      INTO v_scim.id, v_scim.external_id, v_scim.active, v_scim.created_at, v_scim.updated_at,
           v_user.email, v_user.full_name
      FROM public.enterprise_scim_users su
      JOIN public.users u ON u.id = su.user_id AND u.organization_id = su.organization_id
     WHERE su.organization_id = p_organization_id AND su.id = p_scim_user_id;
    IF lower(p_operation) = 'delete' THEN
      v_status := 204; v_body := '{}'::jsonb;
    ELSE
      v_status := 200;
      v_body := jsonb_build_object(
        'schemas', jsonb_build_array('urn:ietf:params:scim:schemas:core:2.0:User'),
        'id', v_scim.id, 'externalId', v_scim.external_id, 'userName', v_user.email,
        'displayName', v_user.full_name, 'active', v_scim.active,
        'emails', jsonb_build_array(jsonb_build_object('value', v_user.email, 'type', 'work', 'primary', true)),
        'meta', jsonb_build_object('resourceType', 'User', 'created', v_scim.created_at, 'lastModified', v_scim.updated_at));
    END IF;
  END IF;

  IF p_idempotency_key IS NOT NULL AND v_status < 400 THEN
    INSERT INTO public.enterprise_scim_idempotency(organization_id, idempotency_key, request_digest, response_status, response_body)
    VALUES (p_organization_id, p_idempotency_key, p_request_digest, v_status, v_body);
  END IF;
  IF v_status < 400 THEN
    INSERT INTO public.enterprise_scim_audit(organization_id, token_id, operation, resource_type, resource_id, idempotency_key, request_digest)
    VALUES (p_organization_id, p_token_id, CASE WHEN lower(p_operation) = 'delete' THEN 'user.delete' ELSE 'user.update' END, 'User', p_scim_user_id, p_idempotency_key, p_request_digest);
  END IF;
  RETURN public.enterprise_scim_mutation_response_v1(v_status, v_body);
END;
$function$;

CREATE OR REPLACE FUNCTION public.enterprise_scim_group_mutate_v1(
  p_organization_id UUID,
  p_token_id UUID,
  p_group_id UUID,
  p_operations JSONB DEFAULT '[]'::jsonb,
  p_delete BOOLEAN DEFAULT false,
  p_idempotency_key TEXT DEFAULT NULL,
  p_request_digest TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_existing public.enterprise_scim_idempotency%ROWTYPE;
  v_group public.enterprise_scim_groups%ROWTYPE;
  v_member RECORD;
  v_op JSONB;
  v_user UUID;
  v_path TEXT;
  v_action TEXT;
  v_value JSONB;
  v_status INTEGER := 200;
  v_body JSONB;
  v_now TIMESTAMPTZ := now();
BEGIN
  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_existing FROM public.enterprise_scim_idempotency
     WHERE organization_id = p_organization_id AND idempotency_key = p_idempotency_key FOR UPDATE;
    IF v_existing.idempotency_key IS NOT NULL THEN
      IF v_existing.request_digest IS DISTINCT FROM p_request_digest THEN
        RETURN public.enterprise_scim_mutation_response_v1(409, jsonb_build_object('schemas', jsonb_build_array('urn:ietf:params:scim:api:messages:2.0:Error'), 'status', '409', 'scimType', 'uniqueness', 'detail', 'Idempotency-Key was already used for a different request'));
      END IF;
      RETURN public.enterprise_scim_mutation_response_v1(v_existing.response_status, v_existing.response_body);
    END IF;
  END IF;

  SELECT * INTO v_group FROM public.enterprise_scim_groups
   WHERE organization_id = p_organization_id AND id = p_group_id FOR UPDATE;
  IF v_group.id IS NULL THEN
    v_status := 404;
    v_body := jsonb_build_object('schemas', jsonb_build_array('urn:ietf:params:scim:api:messages:2.0:Error'), 'status', '404', 'scimType', 'invalidPath', 'detail', 'Group not found');
  ELSE
    -- Serialize all membership changes for this tenant/user/role pair. This
    -- prevents concurrent group edits from resurrecting a revoked assignment.
    IF p_delete OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(p_operations, '[]'::jsonb)) op WHERE lower(op->>'path') IN ('', 'active') AND (op->>'value')::boolean IS FALSE) THEN
      FOR v_member IN SELECT user_id FROM public.enterprise_scim_group_members WHERE organization_id = p_organization_id AND group_id = p_group_id FOR UPDATE LOOP
        PERFORM pg_advisory_xact_lock(hashtextextended(format('%s:%s:%s', p_organization_id, v_member.user_id, v_group.role_id), 0));
      END LOOP;
      UPDATE public.enterprise_scim_groups SET active = false, updated_at = v_now WHERE organization_id = p_organization_id AND id = p_group_id;
      DELETE FROM public.enterprise_scim_group_members WHERE organization_id = p_organization_id AND group_id = p_group_id;
      FOR v_member IN SELECT DISTINCT ura.user_id FROM public.rbac_user_role_assignments ura WHERE ura.organization_id = p_organization_id AND ura.role_id = v_group.role_id AND ura.revoked_at IS NULL LOOP
        IF NOT EXISTS (
          SELECT 1 FROM public.enterprise_scim_group_members gm
          JOIN public.enterprise_scim_groups g ON g.organization_id = gm.organization_id AND g.id = gm.group_id AND g.active
          WHERE gm.organization_id = p_organization_id AND gm.user_id = v_member.user_id AND g.role_id = v_group.role_id
        ) THEN
          UPDATE public.rbac_user_role_assignments SET revoked_at = v_now, revoked_by_user_id = NULL, metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('source', 'scim', 'reason', 'group_deactivated'), updated_at = v_now WHERE organization_id = p_organization_id AND user_id = v_member.user_id AND role_id = v_group.role_id AND revoked_at IS NULL;
        END IF;
      END LOOP;
    ELSE
      FOR v_op IN SELECT value FROM jsonb_array_elements(COALESCE(p_operations, '[]'::jsonb)) LOOP
        v_action := lower(COALESCE(v_op->>'op', ''));
        v_path := lower(COALESCE(v_op->>'path', ''));
        v_value := v_op->'value';
        IF v_path IN ('', 'active') AND jsonb_typeof(v_value) = 'boolean' THEN
          UPDATE public.enterprise_scim_groups SET active = (v_value #>> '{}')::boolean, updated_at = v_now WHERE organization_id = p_organization_id AND id = p_group_id;
          IF (v_value #>> '{}')::boolean IS FALSE THEN
            FOR v_member IN SELECT user_id FROM public.enterprise_scim_group_members WHERE organization_id = p_organization_id AND group_id = p_group_id FOR UPDATE LOOP
              PERFORM pg_advisory_xact_lock(hashtextextended(format('%s:%s:%s', p_organization_id, v_member.user_id, v_group.role_id), 0));
            END LOOP;
            DELETE FROM public.enterprise_scim_group_members WHERE organization_id = p_organization_id AND group_id = p_group_id;
            FOR v_member IN SELECT DISTINCT ura.user_id FROM public.rbac_user_role_assignments ura WHERE ura.organization_id = p_organization_id AND ura.role_id = v_group.role_id AND ura.revoked_at IS NULL LOOP
              IF NOT EXISTS (
                SELECT 1 FROM public.enterprise_scim_group_members gm
                JOIN public.enterprise_scim_groups g ON g.organization_id = gm.organization_id AND g.id = gm.group_id AND g.active
                WHERE gm.organization_id = p_organization_id AND gm.user_id = v_member.user_id AND g.role_id = v_group.role_id
              ) THEN
                UPDATE public.rbac_user_role_assignments SET revoked_at = v_now, revoked_by_user_id = NULL, metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('source', 'scim', 'reason', 'group_deactivated'), updated_at = v_now WHERE organization_id = p_organization_id AND user_id = v_member.user_id AND role_id = v_group.role_id AND revoked_at IS NULL;
              END IF;
            END LOOP;
          END IF;
        ELSIF v_path = 'members' AND v_action IN ('add', 'remove') THEN
          FOR v_member IN SELECT value FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v_value) = 'array' THEN v_value ELSE jsonb_build_array(v_value) END) LOOP
            v_user := NULLIF(v_member.value->>'value', '')::uuid;
            IF v_user IS NULL THEN CONTINUE; END IF;
            PERFORM pg_advisory_xact_lock(hashtextextended(format('%s:%s:%s', p_organization_id, v_user, v_group.role_id), 0));
            IF v_action = 'add' THEN
              INSERT INTO public.enterprise_scim_group_members(organization_id, group_id, user_id) VALUES (p_organization_id, p_group_id, v_user) ON CONFLICT DO NOTHING;
              IF EXISTS (SELECT 1 FROM public.users WHERE organization_id = p_organization_id AND id = v_user AND status = 'active') THEN
                INSERT INTO public.rbac_user_role_assignments(organization_id, user_id, role_id, metadata) VALUES (p_organization_id, v_user, v_group.role_id, jsonb_build_object('source', 'scim')) ON CONFLICT DO NOTHING;
              END IF;
            ELSE
              DELETE FROM public.enterprise_scim_group_members WHERE organization_id = p_organization_id AND group_id = p_group_id AND user_id = v_user;
              IF NOT EXISTS (SELECT 1 FROM public.enterprise_scim_group_members gm JOIN public.enterprise_scim_groups g ON g.organization_id = gm.organization_id AND g.id = gm.group_id AND g.active WHERE gm.organization_id = p_organization_id AND gm.user_id = v_user AND g.role_id = v_group.role_id) THEN
                UPDATE public.rbac_user_role_assignments SET revoked_at = v_now, revoked_by_user_id = NULL, metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('source', 'scim', 'reason', 'group_member_removed'), updated_at = v_now WHERE organization_id = p_organization_id AND user_id = v_user AND role_id = v_group.role_id AND revoked_at IS NULL;
              END IF;
            END IF;
          END LOOP;
        END IF;
      END LOOP;
    END IF;
    SELECT jsonb_build_object(
      'schemas', jsonb_build_array('urn:ietf:params:scim:schemas:core:2.0:Group'), 'id', g.id,
      'externalId', g.external_id, 'displayName', g.display_name, 'active', g.active,
      'urn:masarx:scim:role', jsonb_build_object('key', r.key),
      'members', COALESCE((SELECT jsonb_agg(jsonb_build_object('value', u.id, 'display', u.email, '$ref', '/scim/v2.0/Users/' || u.id)) FROM public.enterprise_scim_group_members gm JOIN public.users u ON u.organization_id = gm.organization_id AND u.id = gm.user_id WHERE gm.organization_id = g.organization_id AND gm.group_id = g.id), '[]'::jsonb),
      'meta', jsonb_build_object('resourceType', 'Group', 'created', g.created_at, 'lastModified', g.updated_at)
    ) INTO v_body FROM public.enterprise_scim_groups g JOIN public.rbac_roles r ON r.organization_id = g.organization_id AND r.id = g.role_id WHERE g.organization_id = p_organization_id AND g.id = p_group_id;
  END IF;

  IF p_idempotency_key IS NOT NULL AND v_status < 400 THEN
    INSERT INTO public.enterprise_scim_idempotency(organization_id, idempotency_key, request_digest, response_status, response_body) VALUES (p_organization_id, p_idempotency_key, p_request_digest, CASE WHEN p_delete THEN 204 ELSE v_status END, CASE WHEN p_delete THEN '{}'::jsonb ELSE v_body END);
  END IF;
  IF v_status < 400 THEN
    INSERT INTO public.enterprise_scim_audit(organization_id, token_id, operation, resource_type, resource_id, idempotency_key, request_digest) VALUES (p_organization_id, p_token_id, CASE WHEN p_delete THEN 'group.delete' ELSE 'group.update' END, 'Group', p_group_id, p_idempotency_key, p_request_digest);
  END IF;
  RETURN public.enterprise_scim_mutation_response_v1(CASE WHEN p_delete AND v_status < 400 THEN 204 ELSE v_status END, CASE WHEN p_delete AND v_status < 400 THEN '{}'::jsonb ELSE v_body END);
END;
$function$;

REVOKE ALL ON FUNCTION public.enterprise_scim_mutation_response_v1(INTEGER, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enterprise_scim_user_mutate_v1(UUID, UUID, UUID, TEXT, BOOLEAN, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enterprise_scim_group_mutate_v1(UUID, UUID, UUID, JSONB, BOOLEAN, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enterprise_scim_mutation_response_v1(INTEGER, JSONB) TO service_role;
GRANT EXECUTE ON FUNCTION public.enterprise_scim_user_mutate_v1(UUID, UUID, UUID, TEXT, BOOLEAN, TEXT, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.enterprise_scim_group_mutate_v1(UUID, UUID, UUID, JSONB, BOOLEAN, TEXT, TEXT) TO service_role;

COMMIT;
