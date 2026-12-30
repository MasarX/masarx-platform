-- SYS-04: resolve user overrides, expiry and kill-switch precedence, and expose audited writes.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE OR REPLACE FUNCTION public.feature_flag_matches_v1(
  p_flag public.feature_flags, p_org uuid, p_client uuid, p_sender uuid, p_user uuid
)
RETURNS boolean LANGUAGE sql STABLE SET search_path TO public, extensions, pg_temp
AS $function$
  WITH durable AS (
    SELECT o.scope_type, o.scope_id::text AS scope_id, o.enabled, o.rollout_percentage::numeric AS pct, 2 AS source_rank
      FROM public.feature_flag_overrides o
     WHERE o.feature_flag_id = p_flag.id
       AND (o.expires_at IS NULL OR o.expires_at > now())
  ), legacy AS (
    SELECT s->>'scope_type' AS scope_type, NULLIF(s->>'scope_id', '') AS scope_id,
           COALESCE(s->'enabled' = 'true'::jsonb, false) AS enabled,
           COALESCE((s->>'rollout_pct')::numeric, 0) AS pct, 1 AS source_rank
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_flag.conditions->'scopes') = 'array'
                                     THEN p_flag.conditions->'scopes' ELSE '[]'::jsonb END) s
  ), matching AS (
    SELECT x.*,
           CASE x.scope_type WHEN 'user' THEN 50 WHEN 'sender' THEN 40 WHEN 'client' THEN 30
             WHEN 'tenant' THEN 20 WHEN 'global' THEN 10 ELSE 0 END AS precedence
      FROM (SELECT * FROM durable UNION ALL SELECT * FROM legacy) x
     WHERE (x.scope_type = 'user' AND x.scope_id = p_user::text)
        OR (x.scope_type = 'sender' AND x.scope_id = p_sender::text)
        OR (x.scope_type = 'client' AND x.scope_id = p_client::text)
        OR (x.scope_type = 'tenant' AND x.scope_id = p_org::text)
        OR (x.scope_type = 'global' AND x.scope_id IS NULL)
  ), winner AS (
    SELECT * FROM matching ORDER BY precedence DESC, source_rank DESC LIMIT 1
  ), bucket AS (
    SELECT ('x' || substr(md5(p_flag.name || ':' || COALESCE(p_org::text, '')), 1, 7))::bit(28)::int % 100 AS org,
           ('x' || substr(md5(p_flag.name || ':' || COALESCE(p_user::text, '')), 1, 7))::bit(28)::int % 100 AS person
  )
  SELECT COALESCE(p_flag.enabled, false) AND p_flag.stopped_at IS NULL
    AND CASE p_flag.scope_type
      WHEN 'global' THEN true WHEN 'tenant' THEN p_flag.scope_id = p_org
      WHEN 'client' THEN p_flag.scope_id = p_client WHEN 'sender' THEN p_flag.scope_id = p_sender
      ELSE false END IS TRUE
    AND COALESCE(
      (SELECT w.enabled AND CASE WHEN p_user IS NULL THEN w.pct >= 100 ELSE b.person < w.pct END
         FROM winner w CROSS JOIN bucket b),
      (SELECT CASE WHEN p_org IS NULL THEN p_flag.rollout_percentage >= 100 ELSE b.org < p_flag.rollout_percentage END FROM bucket b)
    );
$function$;
COMMENT ON FUNCTION public.feature_flag_matches_v1(public.feature_flags, uuid, uuid, uuid, uuid) IS
  'Evaluates global, tenant, client, sender and user overrides in descending precedence. Expired rows are ignored and a stopped flag is always off.';

CREATE OR REPLACE VIEW public.v_feature_flag_summary WITH (security_invoker = true) AS
SELECT ff.id, ff.name AS key,
  COALESCE(NULLIF(btrim(ff.conditions->>'label'), ''), initcap(replace(ff.name, '_', ' '))) AS label,
  ff.description,
  CASE WHEN NOT ff.enabled THEN 'off' WHEN ff.rollout_percentage >= 100 THEN 'on' ELSE 'percentage' END AS status,
  ff.rollout_percentage,
  jsonb_build_object(
    'summary', ((SELECT count(*) FROM public.feature_flag_overrides o WHERE o.feature_flag_id = ff.id)::text || ' durable overrides'),
    'scopes', COALESCE(ff.conditions->'scopes', '[]'::jsonb),
    'overrides', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', o.id, 'scope_type', o.scope_type, 'scope_id', o.scope_id, 'enabled', o.enabled, 'rollout_pct', o.rollout_percentage, 'expires_at', o.expires_at, 'reason', o.reason) ORDER BY CASE o.scope_type WHEN 'global' THEN 10 WHEN 'tenant' THEN 20 WHEN 'client' THEN 30 WHEN 'sender' THEN 40 WHEN 'user' THEN 50 ELSE 0 END DESC, o.created_at)
                            FROM public.feature_flag_overrides o WHERE o.feature_flag_id = ff.id), '[]'::jsonb),
    'screens', COALESCE(ff.conditions->'screens', '[]'::jsonb)
  ) AS targeting,
  ff.scope_type, ff.scope_id, (NOT ff.enabled AND ff.stopped_at IS NOT NULL) AS kill_switch,
  COALESCE(ff.conditions->'owners', '[]'::jsonb) AS owners,
  ff.updated_at AS last_updated_at, ff.conditions->>'last_updated_by_user_id' AS last_updated_by_user_id,
  ff.created_at, ff.updated_at
FROM public.feature_flags ff;

CREATE OR REPLACE FUNCTION public.set_feature_flag_override_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user uuid := auth.uid(); v_flag uuid := NULLIF(p_args->>'feature_flag_id', '')::uuid;
  v_item jsonb; v_scope text; v_scope_id uuid; v_id uuid; v_old jsonb; v_new jsonb;
  v_enabled boolean; v_pct integer; v_expires timestamptz; v_reason text; v_remove boolean; v_count integer := 0;
BEGIN
  IF v_user IS NULL THEN RAISE EXCEPTION 'set_feature_flag_override_v1 requires authenticated user' USING ERRCODE = '42501'; END IF;
  PERFORM public.assert_feature_flags_write_v1();
  IF v_flag IS NULL OR NOT EXISTS (SELECT 1 FROM public.feature_flags WHERE id = v_flag) THEN
    RAISE EXCEPTION 'set_feature_flag_override_v1 requires a valid feature_flag_id' USING ERRCODE = '23503';
  END IF;
  IF jsonb_typeof(p_args->'overrides') <> 'array' THEN RAISE EXCEPTION 'overrides must be an array' USING ERRCODE = '22023'; END IF;
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_args->'overrides') LOOP
    v_scope := lower(NULLIF(btrim(v_item->>'scope_type'), ''));
    v_scope_id := NULLIF(v_item->>'scope_id', '')::uuid;
    v_remove := COALESCE(NULLIF(v_item->>'remove', '')::boolean, false);
    v_reason := NULLIF(btrim(v_item->>'reason'), '');
    IF v_scope NOT IN ('global', 'tenant', 'client', 'sender', 'user') OR (v_scope = 'global' AND v_scope_id IS NOT NULL) OR (v_scope <> 'global' AND v_scope_id IS NULL) THEN
      RAISE EXCEPTION 'invalid feature flag override scope' USING ERRCODE = '22023';
    END IF;
    IF v_reason IS NULL THEN RAISE EXCEPTION 'feature flag override requires reason' USING ERRCODE = '23502'; END IF;
    SELECT to_jsonb(o), o.id INTO v_old, v_id FROM public.feature_flag_overrides o
      WHERE o.feature_flag_id = v_flag AND o.scope_type = v_scope
        AND o.scope_id IS NOT DISTINCT FROM v_scope_id FOR UPDATE;
    IF v_remove THEN
      IF v_id IS NOT NULL THEN
        DELETE FROM public.feature_flag_overrides WHERE id = v_id;
        INSERT INTO public.feature_flag_override_audit(feature_flag_id, override_id, action, old_row, reason, acted_by)
          VALUES (v_flag, v_id, 'removed', v_old, v_reason, v_user);
      END IF;
    ELSE
      v_enabled := NULLIF(v_item->>'enabled', '')::boolean;
      v_pct := COALESCE(NULLIF(v_item->>'rollout_pct', '')::integer, 100);
      v_expires := NULLIF(v_item->>'expires_at', '')::timestamptz;
      IF v_enabled IS NULL OR v_pct NOT BETWEEN 0 AND 100 THEN RAISE EXCEPTION 'invalid feature flag override value' USING ERRCODE = '22023'; END IF;
      INSERT INTO public.feature_flag_overrides(feature_flag_id, scope_type, scope_id, enabled, rollout_percentage, expires_at, reason, created_by, updated_by)
        VALUES (v_flag, v_scope, v_scope_id, v_enabled, v_pct, v_expires, v_reason, v_user, v_user)
        ON CONFLICT (feature_flag_id, scope_type, (COALESCE(scope_id, '00000000-0000-0000-0000-000000000000'::uuid))) DO UPDATE
          SET enabled = EXCLUDED.enabled, rollout_percentage = EXCLUDED.rollout_percentage, expires_at = EXCLUDED.expires_at,
              reason = EXCLUDED.reason, updated_at = now(), updated_by = EXCLUDED.updated_by
        RETURNING id INTO v_id;
      SELECT to_jsonb(o) INTO v_new FROM public.feature_flag_overrides o WHERE o.id = v_id;
      INSERT INTO public.feature_flag_override_audit(feature_flag_id, override_id, action, old_row, new_row, reason, acted_by)
        VALUES (v_flag, v_id, CASE WHEN v_old IS NULL THEN 'created' ELSE 'updated' END, v_old, v_new, v_reason, v_user);
    END IF;
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('ok', true, 'feature_flag_id', v_flag, 'updated', v_count, 'correlation_id', gen_random_uuid());
END;
$function$;
REVOKE ALL ON FUNCTION public.set_feature_flag_override_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_feature_flag_override_v1(jsonb) TO authenticated, service_role;

COMMIT;
