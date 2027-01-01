-- PostgREST exposes api only. Keep token issuance, storage and canonical RBAC
-- writes behind the existing provisioning boundary.
BEGIN;
SET LOCAL search_path TO pg_catalog, pg_temp;
SET LOCAL lock_timeout = '30s';
SELECT pg_advisory_xact_lock(hashtext('20270101053316_enterprise_scim_service_api_v1'));

-- Check expiry after acquiring the lock, including when a concurrent
-- revocation or another rotation made this request wait.
CREATE FUNCTION public.enterprise_scim_valid_token_v1(t public.enterprise_scim_tokens)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp AS $$
  SELECT (t).active AND (t).revoked_at IS NULL AND ((t).expires_at IS NULL OR (t).expires_at > clock_timestamp())
$$;

CREATE OR REPLACE FUNCTION public.enterprise_scim_authenticate_token_v1(p_token_digest text)
RETURNS TABLE (organization_id uuid, token_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  v_token public.enterprise_scim_tokens%ROWTYPE;
BEGIN
  SELECT * INTO v_token FROM public.enterprise_scim_tokens t WHERE t.token_digest = p_token_digest FOR UPDATE;
  IF NOT FOUND OR public.enterprise_scim_valid_token_v1(v_token) IS NOT TRUE THEN RETURN; END IF;
  UPDATE public.enterprise_scim_tokens SET last_used_at = clock_timestamp() WHERE id = v_token.id;
  RETURN QUERY SELECT v_token.organization_id, v_token.id;
END;
$$;

CREATE OR REPLACE FUNCTION public.enterprise_scim_rotate_token_v1(
  p_current_digest text, p_next_digest text, p_next_prefix text
) RETURNS TABLE (organization_id uuid, token_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  v_token public.enterprise_scim_tokens%ROWTYPE;
BEGIN
  IF (p_next_digest ~ '^[0-9a-f]{64}$' AND p_next_prefix ~ '^scim_[A-Za-z0-9]{6,16}$') IS NOT TRUE THEN
    RETURN;
  END IF;
  SELECT * INTO v_token FROM public.enterprise_scim_tokens t WHERE t.token_digest = p_current_digest FOR UPDATE;
  IF NOT FOUND OR public.enterprise_scim_valid_token_v1(v_token) IS NOT TRUE THEN RETURN; END IF;
  UPDATE public.enterprise_scim_tokens SET active = false, revoked_at = clock_timestamp() WHERE id = v_token.id;
  organization_id := v_token.organization_id;
  token_id := public.enterprise_scim_create_token_v1(organization_id, p_next_digest, p_next_prefix, 'Rotated SCIM token');
  INSERT INTO public.enterprise_scim_audit
    (organization_id, token_id, operation, resource_type, resource_id, request_digest, metadata)
  VALUES (organization_id, v_token.id, 'token.rotate', 'Token', token_id, p_next_digest,
          '{"source":"scim","reason":"token_rotated"}');
  RETURN NEXT;
END;
$$;

CREATE FUNCTION api.enterprise_scim_authenticate_token_v1(p_token_digest text)
RETURNS TABLE (organization_id uuid, token_id uuid)
LANGUAGE sql SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp AS $$
  SELECT * FROM public.enterprise_scim_authenticate_token_v1(p_token_digest)
$$;

CREATE FUNCTION api.enterprise_scim_rotate_token_v1(
  p_current_digest text, p_next_digest text, p_next_prefix text
) RETURNS TABLE (organization_id uuid, token_id uuid)
LANGUAGE sql SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp AS $$
  SELECT * FROM public.enterprise_scim_rotate_token_v1(p_current_digest, p_next_digest, p_next_prefix)
$$;

-- Recheck the token after the Edge authentication call. Serialize with
-- rotation so an already revoked token cannot begin another operation.
CREATE FUNCTION public.enterprise_scim_require_token_v1(
  p_organization_id uuid, p_token_id uuid, p_start_index integer DEFAULT 1, p_count integer DEFAULT 1
) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  v_token public.enterprise_scim_tokens%ROWTYPE;
BEGIN
  SELECT * INTO v_token FROM public.enterprise_scim_tokens t
   WHERE t.organization_id = p_organization_id AND t.id = p_token_id FOR SHARE;
  IF NOT FOUND OR public.enterprise_scim_valid_token_v1(v_token) IS NOT TRUE THEN
    RAISE EXCEPTION 'invalid SCIM token' USING ERRCODE = '42501';
  END IF;
  IF p_start_index IS NULL OR p_start_index < 1 OR p_count IS NULL OR p_count NOT BETWEEN 0 AND 100 THEN
    RAISE EXCEPTION 'invalid SCIM page' USING ERRCODE = '22023';
  END IF;
END;
$$;

-- The stored email constraint is case-sensitive. Never pick a winner
-- from two tenant identities with the same normalized address.
CREATE FUNCTION public.enterprise_scim_email_user_v1(p_organization_id uuid, p_email text)
RETURNS uuid LANGUAGE sql STABLE SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp AS $$
  SELECT (array_agg(candidate.id))[1] FROM (
    SELECT u.id FROM public.users u
     WHERE u.organization_id = p_organization_id AND u.access_scope_type <> 'platform'
       AND lower(btrim(u.email)) = lower(btrim(p_email))
     LIMIT 2
  ) candidate HAVING count(*) = 1
$$;

CREATE FUNCTION api.enterprise_scim_preprovisioned_user_v1(
  p_organization_id uuid, p_token_id uuid, p_email text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  PERFORM public.enterprise_scim_require_token_v1(p_organization_id, p_token_id);
  RETURN (
    SELECT jsonb_build_object('id', u.id, 'email', u.email, 'full_name', u.full_name)
      FROM public.users u
     WHERE u.organization_id = p_organization_id
       AND u.id = public.enterprise_scim_email_user_v1(p_organization_id, p_email)
  );
END;
$$;

CREATE FUNCTION api.enterprise_scim_users_v1(
  p_organization_id uuid, p_token_id uuid, p_resource_id uuid,
  p_start_index integer, p_count integer, p_email text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp AS $$
BEGIN
  PERFORM public.enterprise_scim_require_token_v1(p_organization_id, p_token_id, p_start_index, p_count);
  RETURN (
    WITH matching AS NOT MATERIALIZED (
      SELECT su.id, su.external_id, su.active, su.created_at, su.updated_at, u.email, u.full_name
        FROM public.enterprise_scim_users su
        JOIN public.users u ON u.organization_id = su.organization_id AND u.id = su.user_id
       WHERE su.organization_id = p_organization_id
         AND (p_resource_id IS NULL OR su.id = p_resource_id)
         AND u.access_scope_type <> 'platform'
         AND (p_email IS NULL OR u.id = (SELECT public.enterprise_scim_email_user_v1(p_organization_id, p_email)))
    ), page AS (
      SELECT * FROM matching ORDER BY created_at, id LIMIT p_count OFFSET p_start_index - 1
    )
    SELECT jsonb_build_object('total_results', (SELECT count(*) FROM matching),
      'resources', coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.created_at, p.id), '[]'))
    FROM page p
  );
END;
$$;

CREATE FUNCTION api.enterprise_scim_groups_v1(
  p_organization_id uuid, p_token_id uuid, p_resource_id uuid, p_start_index integer, p_count integer
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  v_result jsonb;
  v_unmapped boolean;
BEGIN
  PERFORM public.enterprise_scim_require_token_v1(p_organization_id, p_token_id, p_start_index, p_count);
  WITH matching AS NOT MATERIALIZED (
    SELECT g.id, g.external_id, g.display_name, g.active, g.created_at, g.updated_at, r.key AS role_key
      FROM public.enterprise_scim_groups g
      JOIN public.rbac_roles r ON r.organization_id = g.organization_id AND r.id = g.role_id
     WHERE g.organization_id = p_organization_id AND (p_resource_id IS NULL OR g.id = p_resource_id)
  ), page AS (
    SELECT * FROM matching ORDER BY created_at, id LIMIT p_count OFFSET p_start_index - 1
  ), members AS (
    SELECT gm.group_id, bool_or(su.id IS NULL) AS unmapped,
           jsonb_agg(jsonb_build_object('id', su.id, 'email', u.email) ORDER BY su.id) AS items
      FROM page p
      JOIN public.enterprise_scim_group_members gm ON gm.group_id = p.id AND gm.organization_id = p_organization_id
      JOIN public.users u ON u.organization_id = gm.organization_id AND u.id = gm.user_id
                         AND u.access_scope_type <> 'platform'
      LEFT JOIN public.enterprise_scim_users su ON su.organization_id = gm.organization_id AND su.user_id = gm.user_id
     GROUP BY gm.group_id
  )
  SELECT jsonb_build_object('total_results', (SELECT count(*) FROM matching),
           'resources', coalesce(jsonb_agg(to_jsonb(p) || jsonb_build_object('members', coalesce(m.items, '[]'))
             ORDER BY p.created_at, p.id), '[]')), bool_or(m.unmapped)
    INTO v_result, v_unmapped
    FROM page p LEFT JOIN members m ON m.group_id = p.id;
  IF v_unmapped THEN
    RAISE EXCEPTION 'unmapped SCIM group member' USING ERRCODE = '22023';
  END IF;
  RETURN v_result;
END;
$$;

-- Resolve each input batch as a set. Never interpret a supplied UUID as a
-- canonical user ID, and never silently drop an unresolved element.
CREATE FUNCTION public.enterprise_scim_member_ids_v1(p_organization_id uuid, p_members jsonb)
RETURNS uuid[]
LANGUAGE plpgsql SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  v_ids uuid[];
BEGIN
  IF jsonb_typeof(p_members) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'expected SCIM members array' USING ERRCODE = '22023';
  END IF;
  SELECT coalesce(array_agg(DISTINCT su.user_id ORDER BY su.user_id), '{}') INTO v_ids
    FROM jsonb_array_elements(p_members) m(item)
    LEFT JOIN public.enterprise_scim_users su ON su.organization_id = p_organization_id
     AND su.id = CASE WHEN m.item->>'value' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
                       THEN (m.item->>'value')::uuid END;
  IF array_position(v_ids, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'invalid SCIM member' USING ERRCODE = '22023';
  END IF;
  RETURN v_ids;
END;
$$;

-- The caller owns the group row lock until the underlying mutation finishes.
-- Track the evolving set so a remove-all includes additions earlier in this
-- same request and never removes a member added later in the request.
CREATE FUNCTION public.enterprise_scim_group_operations_v1(
  p_organization_id uuid, p_group_id uuid, p_operations jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  v_current uuid[];
  v_ids uuid[];
  v_change jsonb;
  v_op text;
  v_value jsonb;
  v_operations jsonb := '[]';
BEGIN
  IF jsonb_typeof(p_operations) IS DISTINCT FROM 'array' OR p_operations = '[]'::jsonb THEN
    RAISE EXCEPTION 'expected SCIM operations' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(p_operations)
              WHERE value = '{"op":"remove","path":"members"}'::jsonb) THEN
    v_current := ARRAY(SELECT gm.user_id FROM public.enterprise_scim_group_members gm
                       WHERE gm.organization_id = p_organization_id AND gm.group_id = p_group_id
                       ORDER BY gm.user_id);
  END IF;

  FOR v_change IN SELECT value FROM jsonb_array_elements(p_operations) WITH ORDINALITY ORDER BY ordinality LOOP
    v_op := v_change->>'op';
    IF v_change->>'path' = 'active' AND v_op IN ('add','replace')
       AND jsonb_typeof(v_change->'value') = 'boolean' THEN
      v_operations := v_operations || jsonb_build_array(v_change);
    ELSIF v_change->>'path' = 'members' AND v_op IN ('add','remove') THEN
      IF v_change = '{"op":"remove","path":"members"}'::jsonb THEN
        v_ids := v_current;
      ELSE
        v_ids := public.enterprise_scim_member_ids_v1(p_organization_id, v_change->'value');
        IF cardinality(v_ids) = 0 THEN
          RAISE EXCEPTION 'expected SCIM member IDs' USING ERRCODE = '22023';
        END IF;
      END IF;
      IF v_current IS NOT NULL AND v_op = 'add' THEN
        v_current := ARRAY(SELECT unnest(v_current) UNION SELECT unnest(v_ids) ORDER BY 1);
      ELSIF v_current IS NOT NULL THEN
        v_current := ARRAY(SELECT unnest(v_current) EXCEPT SELECT unnest(v_ids) ORDER BY 1);
      END IF;
      SELECT coalesce(jsonb_agg(jsonb_build_object('value', id) ORDER BY id), '[]')
        INTO v_value FROM unnest(v_ids) id;
      v_operations := v_operations || jsonb_build_array(jsonb_set(v_change, '{value}', v_value));
    ELSE
      RAISE EXCEPTION 'invalid SCIM group operation' USING ERRCODE = '22023';
    END IF;
  END LOOP;
  RETURN v_operations;
END;
$$;

-- Distinguish wire receipts from direct calls to the canonical writer. In
-- particular, legacy group receipts contain raw user IDs and cannot be served.
ALTER TABLE public.enterprise_scim_idempotency
  ADD COLUMN api_operation text, ADD COLUMN api_user_ids uuid[];

CREATE FUNCTION api.enterprise_scim_mutate_v1(
  p_organization_id uuid, p_token_id uuid, p_idempotency_key text, p_request_digest text,
  p_operation text, p_resource_id uuid, p_payload jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp AS $$
DECLARE
  v_receipt public.enterprise_scim_idempotency%ROWTYPE;
  v_payload jsonb := p_payload;
  v_result jsonb;
  v_members jsonb;
  v_group_id uuid;
  v_role_id uuid;
  v_user_ids uuid[];
  v_locked integer;
  v_user_id uuid;
  v_email text;
BEGIN
  PERFORM public.enterprise_scim_require_token_v1(p_organization_id, p_token_id);
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[A-Za-z0-9._:-]{8,200}$'
     OR p_request_digest IS NULL OR p_request_digest !~ '^[0-9a-f]{64}$'
     OR p_operation IS NULL OR jsonb_typeof(p_payload) IS DISTINCT FROM 'object'
     OR (p_payload ? 'active' AND jsonb_typeof(p_payload->'active') <> 'boolean')
     OR (p_operation IN ('user.create','group.create')) <> (p_resource_id IS NULL) THEN
    RAISE EXCEPTION 'invalid SCIM request' USING ERRCODE = '22023';
  END IF;

  -- Claim before any state-dependent translation. The existing writer sees
  -- its own marker and completes the same row. A concurrent retry waits here
  -- and replays the final wire response even if the mapping has since changed.
  INSERT INTO public.enterprise_scim_idempotency (
    organization_id, idempotency_key, request_digest, response_status, response_body, api_operation
  ) VALUES (p_organization_id, p_idempotency_key, p_request_digest, 200, '{"__scim_claim":true}', p_operation)
  ON CONFLICT (organization_id, idempotency_key) DO NOTHING;
  IF NOT FOUND THEN
    SELECT * INTO STRICT v_receipt FROM public.enterprise_scim_idempotency
     WHERE organization_id = p_organization_id AND idempotency_key = p_idempotency_key FOR UPDATE;
    IF v_receipt.request_digest <> p_request_digest OR v_receipt.api_operation IS DISTINCT FROM p_operation THEN
      RAISE EXCEPTION 'SCIM idempotency conflict' USING ERRCODE = '23505';
    END IF;
    -- A mapping may change after commit. Guard the original identities
    -- without translating the request a second time or rebuilding its body.
    IF (SELECT count(*) FROM public.users u WHERE u.id = ANY(v_receipt.api_user_ids)
         AND u.organization_id = p_organization_id AND u.access_scope_type <> 'platform')
       IS DISTINCT FROM cardinality(v_receipt.api_user_ids) THEN
      RAISE EXCEPTION 'SCIM receipt outside tenant' USING ERRCODE = '42501';
    END IF;
    RETURN jsonb_build_object('status', v_receipt.response_status, 'body', v_receipt.response_body);
  END IF;

  IF p_operation = 'user.create' THEN
    SELECT u.id, u.email INTO v_user_id, v_email FROM public.users u
     WHERE u.organization_id = p_organization_id AND u.id = nullif(p_payload->>'user_id','')::uuid
       AND u.access_scope_type <> 'platform' FOR UPDATE;
    IF NOT FOUND OR public.enterprise_scim_email_user_v1(p_organization_id, v_email) IS DISTINCT FROM v_user_id THEN
      RAISE EXCEPTION 'invalid SCIM identity' USING ERRCODE = '42501';
    END IF;
    v_user_ids := ARRAY[v_user_id];
  ELSIF p_operation IN ('user.update','user.delete') THEN
    SELECT ARRAY[su.user_id] INTO v_user_ids FROM public.enterprise_scim_users su
      JOIN public.users u ON u.organization_id = su.organization_id AND u.id = su.user_id
     WHERE su.organization_id = p_organization_id AND su.id = p_resource_id
       AND u.access_scope_type <> 'platform' FOR UPDATE OF su, u;
    IF NOT FOUND THEN RAISE EXCEPTION 'SCIM user not found' USING ERRCODE = 'P0002'; END IF;
  ELSIF p_operation IN ('group.create','group.update','group.delete') THEN
    IF p_operation = 'group.create' THEN
      SELECT id INTO v_role_id FROM public.rbac_roles
       WHERE organization_id = p_organization_id AND key = lower(btrim(p_payload->>'role_key')) AND is_active FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'invalid SCIM role' USING ERRCODE = '22023'; END IF;
      SELECT coalesce(jsonb_agg(jsonb_build_object('value', id) ORDER BY id), '[]') INTO v_members
        FROM unnest(public.enterprise_scim_member_ids_v1(p_organization_id, coalesce(p_payload->'members', '[]'))) id;
      v_payload := jsonb_set(v_payload, '{members}', v_members);
    ELSE
      SELECT role_id INTO v_role_id FROM public.enterprise_scim_groups
       WHERE organization_id = p_organization_id AND id = p_resource_id FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'SCIM group not found' USING ERRCODE = 'P0002'; END IF;
      IF p_operation = 'group.update' THEN
        v_payload := jsonb_set(v_payload, '{operations}', public.enterprise_scim_group_operations_v1(
          p_organization_id, p_resource_id, p_payload->'operations'));
        v_members := jsonb_path_query_array(v_payload, '$.operations[*] ? (@.path == "members").value[*]');
      END IF;
    END IF;

    -- Match the canonical writer's group -> role -> user lock order. Lock
    -- even members omitted from a patch: clear, active and delete touch them.
    PERFORM pg_advisory_xact_lock(hashtextextended(format('enterprise_scim_group_role:%s:%s', p_organization_id, v_role_id), 0));
    v_user_ids := ARRAY(
      SELECT gm.user_id FROM public.enterprise_scim_group_members gm
       WHERE gm.organization_id = p_organization_id AND gm.group_id = p_resource_id
      UNION SELECT (item->>'value')::uuid FROM jsonb_array_elements(v_members) m(item)
    );
    PERFORM 1 FROM public.users u WHERE u.organization_id = p_organization_id AND u.id = ANY(v_user_ids)
       AND u.access_scope_type <> 'platform' ORDER BY u.id FOR UPDATE;
    GET DIAGNOSTICS v_locked = ROW_COUNT;
    IF v_locked <> cardinality(v_user_ids) THEN
      RAISE EXCEPTION 'invalid SCIM member' USING ERRCODE = '22023';
    END IF;
  END IF;

  v_result := public.enterprise_scim_mutate_v1(p_organization_id, p_token_id, p_idempotency_key,
    p_request_digest, p_operation, p_resource_id, v_payload);

  IF p_operation IN ('group.create','group.update') THEN
    v_group_id := (v_result #>> '{body,id}')::uuid;
    IF v_group_id IS NULL OR (p_resource_id IS NOT NULL AND v_group_id <> p_resource_id) THEN
      RAISE EXCEPTION 'invalid SCIM group result';
    END IF;
    SELECT coalesce(jsonb_agg(jsonb_build_object('value', item->>'id', 'display', item->>'email')
                             ORDER BY item->>'id'), '[]')
      INTO v_members FROM jsonb_array_elements(api.enterprise_scim_groups_v1(
        p_organization_id, p_token_id, v_group_id, 1, 1) #> '{resources,0,members}') m(item);
    v_result := jsonb_set(v_result, '{body,members}', v_members);
  END IF;
  UPDATE public.enterprise_scim_idempotency SET response_body = v_result->'body', api_user_ids = v_user_ids
   WHERE organization_id = p_organization_id AND idempotency_key = p_idempotency_key;
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.enterprise_scim_authenticate_token_v1(text),
  public.enterprise_scim_rotate_token_v1(text,text,text) FROM PUBLIC, anon, authenticated, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.enterprise_scim_authenticate_token_v1(text),
  public.enterprise_scim_rotate_token_v1(text,text,text) TO service_role;

REVOKE ALL ON FUNCTION public.enterprise_scim_valid_token_v1(public.enterprise_scim_tokens),
  public.enterprise_scim_email_user_v1(uuid,text),
  public.enterprise_scim_require_token_v1(uuid,uuid,integer,integer),
  public.enterprise_scim_member_ids_v1(uuid,jsonb),
  public.enterprise_scim_group_operations_v1(uuid,uuid,jsonb)
  FROM PUBLIC, anon, authenticated, ui_rpc_executor, service_role;

REVOKE ALL ON FUNCTION api.enterprise_scim_authenticate_token_v1(text),
  api.enterprise_scim_rotate_token_v1(text,text,text),
  api.enterprise_scim_preprovisioned_user_v1(uuid,uuid,text),
  api.enterprise_scim_users_v1(uuid,uuid,uuid,integer,integer,text),
  api.enterprise_scim_groups_v1(uuid,uuid,uuid,integer,integer),
  api.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)
  FROM PUBLIC, anon, authenticated, ui_rpc_executor, service_role;
GRANT EXECUTE ON FUNCTION api.enterprise_scim_authenticate_token_v1(text),
  api.enterprise_scim_rotate_token_v1(text,text,text),
  api.enterprise_scim_preprovisioned_user_v1(uuid,uuid,text),
  api.enterprise_scim_users_v1(uuid,uuid,uuid,integer,integer,text),
  api.enterprise_scim_groups_v1(uuid,uuid,uuid,integer,integer),
  api.enterprise_scim_mutate_v1(uuid,uuid,text,text,text,uuid,jsonb)
  TO service_role;

COMMIT;
