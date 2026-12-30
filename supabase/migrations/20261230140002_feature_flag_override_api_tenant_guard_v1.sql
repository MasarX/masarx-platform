-- SYS-04 follow-up: close the browser API boundary and bind override targets to
-- the caller's tenant before writing or projecting metadata.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE OR REPLACE FUNCTION public.feature_flag_override_target_owned_v1(
  p_scope_type TEXT,
  p_scope_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org_id UUID := public.current_user_org_id();
BEGIN
  IF public.is_platform_user() OR public.ui_rpc_request_is_service_v1() THEN
    RETURN TRUE;
  END IF;

  IF v_org_id IS NULL OR p_scope_type IS NULL OR p_scope_id IS NULL AND p_scope_type <> 'global' THEN
    RETURN FALSE;
  END IF;

  RETURN CASE p_scope_type
    WHEN 'global' THEN FALSE
    WHEN 'tenant' THEN p_scope_id = v_org_id
    WHEN 'client' THEN EXISTS (
      SELECT 1 FROM public.clients c
       WHERE c.id = p_scope_id AND c.organization_id = v_org_id
    )
    WHEN 'sender' THEN EXISTS (
      SELECT 1
        FROM public.senders s
        JOIN public.clients c ON c.id = s.client_id
       WHERE s.id = p_scope_id AND c.organization_id = v_org_id
    )
    WHEN 'user' THEN EXISTS (
      SELECT 1 FROM public.users u
       WHERE u.id = p_scope_id AND u.organization_id = v_org_id
    )
    ELSE FALSE
  END;
END;
$function$;

REVOKE ALL ON FUNCTION public.feature_flag_override_target_owned_v1(TEXT, UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.feature_flag_override_target_owned_v1(TEXT, UUID)
  TO ui_rpc_executor, service_role;

ALTER POLICY feature_flag_overrides_console_read ON public.feature_flag_overrides
  USING (
    (SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()) OR
    (
      (SELECT public.user_has_capability_v1('feature_flags.read'))
      AND public.feature_flag_override_target_owned_v1(scope_type, scope_id)
      AND EXISTS (
        SELECT 1 FROM public.feature_flags f
         WHERE f.id = feature_flag_overrides.feature_flag_id
           AND f.scope_type = 'tenant' AND f.scope_id = (SELECT public.current_user_org_id())
      )
    )
  );

CREATE OR REPLACE VIEW public.v_feature_flag_summary
  WITH (security_invoker = true)
AS
SELECT
  ff.id,
  ff.name AS key,
  COALESCE(NULLIF(btrim(ff.conditions->>'label'), ''), initcap(replace(ff.name, '_', ' '))) AS label,
  ff.description,
  CASE WHEN NOT ff.enabled THEN 'off' WHEN ff.rollout_percentage >= 100 THEN 'on' ELSE 'percentage' END AS status,
  ff.rollout_percentage,
  jsonb_build_object(
    'summary', ((SELECT count(*) FROM public.feature_flag_overrides o
                  WHERE o.feature_flag_id = ff.id
                    AND public.feature_flag_override_target_owned_v1(o.scope_type, o.scope_id))::text || ' durable overrides'),
    'scopes', COALESCE(ff.conditions->'scopes', '[]'::jsonb),
    'overrides', COALESCE((
      SELECT jsonb_agg(
        CASE WHEN public.feature_flag_override_target_owned_v1(o.scope_type, o.scope_id) THEN
          jsonb_build_object(
            'id', o.id,
            'scope_type', o.scope_type,
            'scope_id', o.scope_id,
            'enabled', o.enabled,
            'rollout_pct', o.rollout_percentage,
            'expires_at', o.expires_at,
            'reason', o.reason
          )
        ELSE
          jsonb_build_object(
            'id', NULL,
            'scope_type', o.scope_type,
            'scope_id', NULL,
            'enabled', o.enabled,
            'rollout_pct', o.rollout_percentage,
            'expires_at', o.expires_at,
            'reason', NULL
          )
        END
        ORDER BY CASE o.scope_type WHEN 'global' THEN 10 WHEN 'tenant' THEN 20 WHEN 'client' THEN 30 WHEN 'sender' THEN 40 WHEN 'user' THEN 50 ELSE 0 END DESC, o.created_at
      )
      FROM public.feature_flag_overrides o
      WHERE o.feature_flag_id = ff.id
    ), '[]'::jsonb),
    'screens', COALESCE(ff.conditions->'screens', '[]'::jsonb)
  ) AS targeting,
  ff.scope_type,
  ff.scope_id,
  (NOT ff.enabled AND ff.stopped_at IS NOT NULL) AS kill_switch,
  COALESCE(ff.conditions->'owners', '[]'::jsonb) AS owners,
  ff.updated_at AS last_updated_at,
  ff.conditions->>'last_updated_by_user_id' AS last_updated_by_user_id,
  ff.created_at,
  ff.updated_at
FROM public.feature_flags ff;

CREATE OR REPLACE FUNCTION public.set_feature_flag_override_v1(p_args JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_flag UUID := NULLIF(p_args->>'feature_flag_id', '')::UUID;
  v_flag_row public.feature_flags%ROWTYPE;
  v_item JSONB;
  v_scope TEXT;
  v_scope_id UUID;
  v_id UUID;
  v_old JSONB;
  v_new JSONB;
  v_enabled BOOLEAN;
  v_pct INTEGER;
  v_expires TIMESTAMPTZ;
  v_reason TEXT;
  v_remove BOOLEAN;
  v_count INTEGER := 0;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'set_feature_flag_override_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_feature_flags_write_v1();

  SELECT * INTO v_flag_row FROM public.feature_flags WHERE id = v_flag FOR UPDATE;
  IF v_flag_row.id IS NULL THEN
    RAISE EXCEPTION 'set_feature_flag_override_v1 requires a valid feature_flag_id' USING ERRCODE = '23503';
  END IF;
  IF NOT public.feature_flag_override_target_owned_v1(v_flag_row.scope_type, v_flag_row.scope_id) THEN
    RAISE EXCEPTION 'set_feature_flag_override_v1 flag is outside the caller scope' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_args->'overrides') <> 'array' THEN
    RAISE EXCEPTION 'overrides must be an array' USING ERRCODE = '22023';
  END IF;

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_args->'overrides') LOOP
    v_scope := lower(NULLIF(btrim(v_item->>'scope_type'), ''));
    v_scope_id := NULLIF(v_item->>'scope_id', '')::UUID;
    v_remove := COALESCE(NULLIF(v_item->>'remove', '')::BOOLEAN, FALSE);
    v_reason := NULLIF(btrim(v_item->>'reason'), '');
    IF v_scope NOT IN ('global', 'tenant', 'client', 'sender', 'user')
       OR (v_scope = 'global' AND v_scope_id IS NOT NULL)
       OR (v_scope <> 'global' AND v_scope_id IS NULL) THEN
      RAISE EXCEPTION 'invalid feature flag override scope' USING ERRCODE = '22023';
    END IF;
    IF NOT public.feature_flag_override_target_owned_v1(v_scope, v_scope_id) THEN
      RAISE EXCEPTION 'feature flag override target is outside the caller scope' USING ERRCODE = '42501';
    END IF;
    IF v_reason IS NULL THEN
      RAISE EXCEPTION 'feature flag override requires reason' USING ERRCODE = '23502';
    END IF;

    SELECT to_jsonb(o), o.id INTO v_old, v_id
      FROM public.feature_flag_overrides o
     WHERE o.feature_flag_id = v_flag
       AND o.scope_type = v_scope
       AND o.scope_id IS NOT DISTINCT FROM v_scope_id
     FOR UPDATE;
    IF v_remove THEN
      IF v_id IS NOT NULL THEN
        DELETE FROM public.feature_flag_overrides WHERE id = v_id;
        INSERT INTO public.feature_flag_override_audit(feature_flag_id, override_id, action, old_row, reason, acted_by)
          VALUES (v_flag, v_id, 'removed', v_old, v_reason, v_user);
      END IF;
    ELSE
      v_enabled := NULLIF(v_item->>'enabled', '')::BOOLEAN;
      v_pct := COALESCE(NULLIF(v_item->>'rollout_pct', '')::INTEGER, 100);
      v_expires := NULLIF(v_item->>'expires_at', '')::TIMESTAMPTZ;
      IF v_enabled IS NULL OR v_pct NOT BETWEEN 0 AND 100 THEN
        RAISE EXCEPTION 'invalid feature flag override value' USING ERRCODE = '22023';
      END IF;
      INSERT INTO public.feature_flag_overrides(
        feature_flag_id, scope_type, scope_id, enabled, rollout_percentage, expires_at,
        reason, created_by, updated_by
      ) VALUES (v_flag, v_scope, v_scope_id, v_enabled, v_pct, v_expires, v_reason, v_user, v_user)
      ON CONFLICT (feature_flag_id, scope_type, (COALESCE(scope_id, '00000000-0000-0000-0000-000000000000'::UUID))) DO UPDATE
        SET enabled = EXCLUDED.enabled,
            rollout_percentage = EXCLUDED.rollout_percentage,
            expires_at = EXCLUDED.expires_at,
            reason = EXCLUDED.reason,
            updated_at = now(),
            updated_by = EXCLUDED.updated_by
      RETURNING id INTO v_id;
      SELECT to_jsonb(o) INTO v_new FROM public.feature_flag_overrides o WHERE o.id = v_id;
      INSERT INTO public.feature_flag_override_audit(feature_flag_id, override_id, action, old_row, new_row, reason, acted_by)
        VALUES (v_flag, v_id, CASE WHEN v_old IS NULL THEN 'created' ELSE 'updated' END, v_old, v_new, v_reason, v_user);
    END IF;
    v_count := v_count + 1;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'feature_flag_id', v_flag,
    'updated', v_count,
    'correlation_id', gen_random_uuid()
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.set_feature_flag_override_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_feature_flag_override_v1(JSONB) TO authenticated, service_role;

CREATE SCHEMA IF NOT EXISTS api;
REVOKE ALL ON SCHEMA api FROM PUBLIC;
REVOKE USAGE ON SCHEMA api FROM anon;
GRANT USAGE ON SCHEMA api TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.set_feature_flag_override_v1(p_args JSONB)
RETURNS JSONB
LANGUAGE SQL
VOLATILE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $wrapper$
  SELECT public.set_feature_flag_override_v1(p_args);
$wrapper$;

REVOKE ALL ON FUNCTION api.set_feature_flag_override_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.set_feature_flag_override_v1(JSONB) TO authenticated, service_role;
COMMENT ON FUNCTION api.set_feature_flag_override_v1(JSONB)
  IS 'Console V2 api-schema wrapper delegating to canonical public.set_feature_flag_override_v1(jsonb).';

COMMIT;
