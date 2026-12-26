-- Feature flags that take effect, per tenant.
--
-- Until now nothing evaluated a flag: staff could switch one, but no screen or service read the answer.
-- This adds the one evaluator, lets a flag control Console screens, and tells "off" apart from "stopped".
--
-- How a flag resolves for a caller (deny by default):
--   1. An unknown flag, or one that is off or stopped, is off for everyone.
--   2. A flag that belongs to one tenant, client or sender is off for everybody else.
--   3. The closest entry in conditions.scopes wins: sender, client, tenant.
--      Its percentage picks people inside that group.
--   4. Otherwise rollout_percentage picks whole organizations, so a tenant's staff always see the same product.
-- A flag controls rollout. It is not an access check: capabilities and RLS still decide what a user may do.
--
-- Rollback safety: the view and write functions keep their names, arguments and existing result keys.
-- stopped_at and conditions.screens are new and ignored by the previous release.
--
-- Effective grants:
--   api.my_feature_flags_v1()                                       authenticated
--   public.feature_flag_enabled_v1(text, uuid, uuid, uuid, uuid)    service_role
--   public.assert_feature_flags_write_v1(), public.feature_flag_screens_v1(jsonb),
--   public.current_feature_flags_v1(), public.feature_flag_matches_v1(...)   owner only
--   The five replaced write functions keep authenticated and service_role.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

ALTER TABLE public.feature_flags ADD COLUMN stopped_at timestamptz;
COMMENT ON COLUMN public.feature_flags.stopped_at IS
  'When the emergency stop was engaged. NULL when the flag is not stopped; a flag can be off without being stopped.';

UPDATE public.feature_flags f
   SET stopped_at = e.created_at
  FROM (
    SELECT DISTINCT ON (feature_flag_id) feature_flag_id, event_type, created_at
      FROM public.feature_flag_kill_events
     WHERE event_type IN ('engaged', 'released', 'toggled')
     ORDER BY feature_flag_id, created_at DESC
  ) e
 WHERE e.feature_flag_id = f.id AND e.event_type = 'engaged' AND NOT f.enabled;

INSERT INTO public.lookup_values (lookup_definition_id, value, label, status, sort_order, metadata)
SELECT ld.id, v.value, v.label, 'active', v.sort_order, '{}'::jsonb
FROM public.lookup_definitions ld
JOIN (VALUES
  ('decision_category', 'feature_flags.targeting', 'Feature Flags Targeting', 1300),
  ('decision_outcome', 'targeting_changed', 'Targeting changed', 1300)
) AS v(category, value, label, sort_order) ON v.category = ld.category
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

CREATE FUNCTION public.assert_feature_flags_write_v1()
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
BEGIN
  IF public.is_platform_user() IS TRUE THEN
    PERFORM public.assert_capability_v1('feature_flags.write');
  ELSIF NOT EXISTS (
    -- The scope resolver requires an organization. Use the same global policy
    -- for an active platform profile that has no organization.
    SELECT 1
    FROM public.users u
    CROSS JOIN LATERAL public.access_eval_capability_v1(
      public.resolve_settings_merged('access_control_policy', 'global', NULL),
      'feature_flags.write', 'global', NULL, u.id, u.user_type
    ) AS capability
    WHERE u.id = v_user_id
      AND u.organization_id IS NULL
      AND u.access_scope_type = 'platform'
      AND lower(u.status) = 'active'
      AND capability.allowed
      AND EXISTS (
        SELECT 1
        FROM public.resolve_settings_row('access_control_policy', 'global', NULL) policy
        WHERE policy.settings_id IS NOT NULL
      )
  ) THEN
    RAISE EXCEPTION 'Capability denied: feature_flags.write'
      USING ERRCODE = '42501';
  END IF;
END;
$function$;

-- The Console screens a flag controls, as clean, unique paths. The home page cannot be hidden.
CREATE FUNCTION public.feature_flag_screens_v1(p_screens jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF p_screens IS NULL OR p_screens = 'null'::jsonb THEN
    RETURN '[]'::jsonb;
  END IF;
  IF jsonb_typeof(p_screens) <> 'array' OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_screens) s
     WHERE jsonb_typeof(s) <> 'string' OR s #>> '{}' !~ '^(/[a-z0-9][a-z0-9-]*)+$'
  ) THEN
    RAISE EXCEPTION 'A flag screen must be a page path such as /finance/billing' USING ERRCODE = '22023';
  END IF;
  RETURN (SELECT COALESCE(jsonb_agg(DISTINCT s ORDER BY s), '[]'::jsonb) FROM jsonb_array_elements_text(p_screens) s);
END;
$function$;

-- 0..99, stable for one flag and one subject, and independent between flags.
CREATE FUNCTION public.feature_flag_matches_v1(
  p_flag public.feature_flags, p_org uuid, p_client uuid, p_sender uuid, p_user uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
  WITH override AS (
    SELECT s->'enabled' = 'true'::jsonb AS enabled,
           COALESCE((s->>'rollout_pct')::numeric, 0) AS pct
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(p_flag.conditions->'scopes') = 'array' THEN p_flag.conditions->'scopes' ELSE '[]'::jsonb END
      ) s
     WHERE (s->>'scope_type' = 'sender' AND s->>'scope_id' = p_sender::text)
        OR (s->>'scope_type' = 'client' AND s->>'scope_id' = p_client::text)
        OR (s->>'scope_type' = 'tenant' AND s->>'scope_id' = p_org::text)
     ORDER BY array_position(ARRAY['sender', 'client', 'tenant'], s->>'scope_type')
     LIMIT 1
  ), bucket AS (
    SELECT ('x' || substr(md5(p_flag.name || ':' || COALESCE(p_org::text, '')), 1, 7))::bit(28)::int % 100 AS org,
           ('x' || substr(md5(p_flag.name || ':' || COALESCE(p_user::text, '')), 1, 7))::bit(28)::int % 100 AS person
  )
  SELECT COALESCE(p_flag.enabled, false)
    AND CASE p_flag.scope_type
      WHEN 'global' THEN true
      WHEN 'tenant' THEN p_flag.scope_id = p_org
      WHEN 'client' THEN p_flag.scope_id = p_client
      WHEN 'sender' THEN p_flag.scope_id = p_sender
      ELSE false
    END IS TRUE
    AND COALESCE(
      -- Without a person, only a group that is fully on counts as on.
      (SELECT o.enabled AND CASE WHEN p_user IS NULL THEN o.pct >= 100 ELSE b.person < o.pct END
         FROM override o CROSS JOIN bucket b),
      (SELECT CASE WHEN p_org IS NULL THEN p_flag.rollout_percentage >= 100 ELSE b.org < p_flag.rollout_percentage END
         FROM bucket b)
    );
$function$;

CREATE FUNCTION public.feature_flag_enabled_v1(
  p_key text, p_org uuid, p_client uuid DEFAULT NULL, p_sender uuid DEFAULT NULL, p_user uuid DEFAULT NULL
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT COALESCE((
    SELECT public.feature_flag_matches_v1(f, p_org, p_client, p_sender, p_user)
      FROM public.feature_flags f WHERE f.name = p_key
  ), false);
$function$;
COMMENT ON FUNCTION public.feature_flag_enabled_v1(text, uuid, uuid, uuid, uuid) IS
  'Whether a feature flag is on for an organization, and optionally a client, sender and user. Unknown flags are off.';

-- Every flag resolved for the signed-in user: {"<key>": true|false}.
CREATE FUNCTION public.current_feature_flags_v1()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
  WITH scope AS (
    SELECT public.current_user_org_id() AS org, public.current_user_scope_type() AS kind,
           public.current_user_scope_id() AS id
  ), subject AS (
    SELECT s.org,
           CASE s.kind WHEN 'client' THEN s.id
             WHEN 'sender' THEN (SELECT x.client_id FROM public.senders x WHERE x.id = s.id) END AS client,
           CASE s.kind WHEN 'sender' THEN s.id END AS sender
      FROM scope s
  )
  SELECT COALESCE(jsonb_object_agg(f.name,
           public.feature_flag_matches_v1(f, s.org, s.client, s.sender, auth.uid())), '{}'::jsonb)
    FROM public.feature_flags f CROSS JOIN subject s;
$function$;

-- What the signed-in app may show. Only flags that are on are named, so a tenant cannot see what is being tried
-- elsewhere. Platform staff keep every screen, or a flag could lock them out of the page that controls it.
CREATE FUNCTION api.my_feature_flags_v1()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_flags jsonb;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Sign in required' USING ERRCODE = '42501';
  END IF;
  v_flags := public.current_feature_flags_v1();
  RETURN jsonb_build_object(
    'enabled', (SELECT COALESCE(jsonb_agg(key ORDER BY key), '[]'::jsonb)
                  FROM jsonb_each(v_flags) WHERE value = 'true'::jsonb),
    'hidden_screens', CASE WHEN public.is_platform_user() IS TRUE THEN '[]'::jsonb ELSE (
      -- A screen named by several flags needs all of them.
      SELECT COALESCE(jsonb_agg(DISTINCT screen ORDER BY screen), '[]'::jsonb)
        FROM public.feature_flags f
        CROSS JOIN LATERAL jsonb_array_elements_text(
          CASE WHEN jsonb_typeof(f.conditions->'screens') = 'array' THEN f.conditions->'screens' ELSE '[]'::jsonb END
        ) screen
       WHERE v_flags->f.name IS DISTINCT FROM 'true'::jsonb
    ) END
  );
END;
$function$;

CREATE OR REPLACE VIEW public.v_feature_flag_summary
  WITH (security_invoker = true)
AS
SELECT
  ff.id,
  ff.name AS key,
  COALESCE(NULLIF(btrim(ff.conditions->>'label'), ''), initcap(replace(ff.name, '_', ' '))) AS label,
  ff.description,
  CASE
    WHEN NOT ff.enabled THEN 'off'
    WHEN ff.enabled AND ff.rollout_percentage >= 100 THEN 'on'
    ELSE 'percentage'
  END AS status,
  ff.rollout_percentage,
  jsonb_build_object(
    'summary',
    CASE
      WHEN ff.conditions ? 'scopes'
        AND jsonb_typeof(ff.conditions->'scopes') = 'array'
      THEN (jsonb_array_length(ff.conditions->'scopes'))::text || ' scopes'
      ELSE 'no overrides'
    END,
    'scopes',
    COALESCE(ff.conditions->'scopes', '[]'::jsonb),
    'screens',
    COALESCE(ff.conditions->'screens', '[]'::jsonb)
  ) AS targeting,
  ff.scope_type,
  ff.scope_id,
  (NOT ff.enabled AND ff.stopped_at IS NOT NULL) AS kill_switch,
  COALESCE(ff.conditions->'owners', '[]'::jsonb) AS owners,
  ff.updated_at AS last_updated_at,
  (ff.conditions->>'last_updated_by_user_id') AS last_updated_by_user_id,
  ff.created_at,
  ff.updated_at
FROM public.feature_flags ff;

CREATE OR REPLACE FUNCTION public.create_feature_flag_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_key TEXT := NULLIF(btrim(COALESCE(p_args->>'flag_key', p_args->>'name', '')), '');
  v_description TEXT := NULLIF(btrim(COALESCE(p_args->>'description', '')), '');
  v_status TEXT := COALESCE(NULLIF(btrim(COALESCE(p_args->>'initial_status', p_args->>'status', '')), ''), 'off');
  v_scope_type TEXT := COALESCE(NULLIF(btrim(p_args->>'scope_type'), ''), 'global');
  v_scope_id UUID := NULLIF(p_args->>'scope_id', '')::uuid;
  v_enabled BOOLEAN := FALSE;
  v_rollout INTEGER := 0;
  v_conditions JSONB := '{}'::jsonb;
  v_flag_id UUID;
  v_correlation_id UUID := gen_random_uuid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'create_feature_flag_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_feature_flags_write_v1();

  IF v_key IS NULL THEN
    RAISE EXCEPTION 'create_feature_flag_v1 requires flag_key or name'
      USING ERRCODE = '23502';
  END IF;

  IF v_scope_type = 'global' THEN
    v_scope_id := NULL;
  ELSIF v_scope_id IS NULL THEN
    RAISE EXCEPTION 'create_feature_flag_v1 requires scope_id for scope_type=%', v_scope_type
      USING ERRCODE = '23502';
  END IF;

  IF v_status = 'on' THEN
    v_enabled := TRUE;
    v_rollout := 100;
  ELSIF v_status = 'percentage' THEN
    v_enabled := TRUE;
    v_rollout := LEAST(100, GREATEST(0, COALESCE(NULLIF(p_args->>'rollout_percentage', '')::int, 1)));
  ELSE
    v_enabled := FALSE;
    v_rollout := 0;
  END IF;

  v_conditions := jsonb_strip_nulls(jsonb_build_object(
    'label', NULLIF(btrim(COALESCE(p_args->>'flag_label', p_args->>'label', '')), ''),
    'owners', COALESCE(p_args->'owners', '[]'::jsonb),
    'scopes', COALESCE(p_args#>'{targeting,scopes}', '[]'::jsonb),
    'screens', public.feature_flag_screens_v1(p_args#>'{targeting,screens}'),
    'last_updated_by_user_id', v_user_id
  ));

  INSERT INTO public.feature_flags (
    name,
    description,
    scope_type,
    scope_id,
    enabled,
    rollout_percentage,
    conditions
  ) VALUES (
    v_key,
    v_description,
    v_scope_type,
    v_scope_id,
    v_enabled,
    v_rollout,
    v_conditions
  )
  RETURNING id INTO v_flag_id;

  RETURN jsonb_build_object(
    'ok', true,
    'feature_flag_id', v_flag_id,
    'name', v_key,
    'enabled', v_enabled,
    'rollout_percentage', v_rollout,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_correlation_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.update_feature_flag_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_flag_id UUID := NULLIF(p_args->>'feature_flag_id', '')::uuid;
  v_flag_name TEXT := NULLIF(btrim(COALESCE(p_args->>'name', p_args->>'flag_key', '')), '');
  v_flag public.feature_flags%ROWTYPE;
  v_conditions JSONB;
  v_scope_type TEXT := NULLIF(btrim(p_args->>'scope_type'), '');
  v_scope_id UUID := NULLIF(p_args->>'scope_id', '')::uuid;
  v_correlation_id UUID := gen_random_uuid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'update_feature_flag_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_feature_flags_write_v1();

  IF v_flag_id IS NULL AND v_flag_name IS NULL THEN
    RAISE EXCEPTION 'update_feature_flag_v1 requires feature_flag_id or name'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_flag
    FROM public.feature_flags
   WHERE (v_flag_id IS NULL OR id = v_flag_id)
     AND (v_flag_name IS NULL OR name = v_flag_name)
   ORDER BY updated_at DESC
   LIMIT 1
   FOR UPDATE;

  IF v_flag.id IS NULL THEN
    RAISE EXCEPTION 'update_feature_flag_v1 feature_flag % not found',
      COALESCE(v_flag_id::text, v_flag_name)
      USING ERRCODE = '23503';
  END IF;

  v_conditions := COALESCE(v_flag.conditions, '{}'::jsonb);

  IF p_args ? 'conditions' THEN
    v_conditions := v_conditions || COALESCE(p_args->'conditions', '{}'::jsonb);
  END IF;
  -- A caller that sends only one of scopes and screens keeps the other.
  IF p_args ? 'targeting' AND ((p_args->'targeting') ? 'scopes' OR NOT (p_args->'targeting') ? 'screens') THEN
    v_conditions := jsonb_set(
      v_conditions,
      '{scopes}',
      COALESCE(p_args#>'{targeting,scopes}', '[]'::jsonb),
      TRUE
    );
  END IF;
  IF (p_args->'targeting') ? 'screens' THEN
    v_conditions := jsonb_set(
      v_conditions, '{screens}', public.feature_flag_screens_v1(p_args#>'{targeting,screens}'), TRUE
    );
  END IF;
  IF p_args ? 'owners' THEN
    v_conditions := jsonb_set(v_conditions, '{owners}', COALESCE(p_args->'owners', '[]'::jsonb), TRUE);
  END IF;

  v_conditions := jsonb_set(v_conditions, '{last_updated_by_user_id}', to_jsonb(v_user_id::text), TRUE);

  IF v_scope_type = 'global' THEN
    v_scope_id := NULL;
  END IF;

  UPDATE public.feature_flags
     SET description = CASE WHEN p_args ? 'description' THEN NULLIF(btrim(p_args->>'description'), '') ELSE description END,
         scope_type = COALESCE(v_scope_type, scope_type),
         scope_id = CASE WHEN v_scope_type IS NULL THEN scope_id ELSE v_scope_id END,
         conditions = v_conditions,
         updated_at = now()
   WHERE id = v_flag.id;

  IF v_conditions->'scopes' IS DISTINCT FROM v_flag.conditions->'scopes'
     OR v_conditions->'screens' IS DISTINCT FROM v_flag.conditions->'screens' THEN
    INSERT INTO public.decision_log (
      organization_id, decision_category, resource_type, resource_id,
      decision_point, decision_outcome, performed_by_system, correlation_id
    ) VALUES (
      COALESCE(public.current_user_org_id(), v_flag.scope_id),
      'feature_flags.targeting', 'feature_flag', v_flag.id,
      'update_feature_flag_v1', 'targeting_changed', 'update_feature_flag_v1', v_correlation_id
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'feature_flag_id', v_flag.id,
    'name', v_flag.name,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_correlation_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.toggle_feature_flag_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_flag_id UUID := NULLIF(p_args->>'feature_flag_id', '')::uuid;
  v_flag_name TEXT := NULLIF(btrim(p_args->>'name'), '');
  v_correlation_id UUID := gen_random_uuid();
  v_decision_id UUID := gen_random_uuid();
  v_target_enabled BOOLEAN := NULLIF(p_args->>'enabled', '')::boolean;
  v_flag public.feature_flags%ROWTYPE;
  v_rollout INTEGER;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'toggle_feature_flag_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_feature_flags_write_v1();

  IF v_flag_id IS NULL AND v_flag_name IS NULL THEN
    RAISE EXCEPTION 'toggle_feature_flag_v1 requires feature_flag_id or name'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_flag
    FROM public.feature_flags
   WHERE (v_flag_id IS NULL OR id = v_flag_id)
     AND (v_flag_name IS NULL OR name = v_flag_name)
   ORDER BY updated_at DESC
   LIMIT 1
   FOR UPDATE;

  IF v_flag.id IS NULL THEN
    RAISE EXCEPTION 'toggle_feature_flag_v1 feature_flag % not found',
      COALESCE(v_flag_id::text, v_flag_name)
      USING ERRCODE = '23503';
  END IF;

  -- If target enabled supplied, set to that; otherwise flip
  IF v_target_enabled IS NULL THEN
    v_target_enabled := NOT v_flag.enabled;
  END IF;

  -- Switching on must reach somebody. A stop zeroed the percentage, so bring that back first.
  -- With no percentage and nobody chosen, On means everyone.
  v_rollout := v_flag.rollout_percentage;
  IF v_target_enabled AND NOT v_flag.enabled AND v_rollout = 0 THEN
    IF v_flag.stopped_at IS NOT NULL THEN
      v_rollout := COALESCE((
        SELECT e.prior_rollout_percentage FROM public.feature_flag_kill_events e
         WHERE e.feature_flag_id = v_flag.id AND e.event_type = 'engaged'
         ORDER BY e.created_at DESC LIMIT 1
      ), 0);
    END IF;
    IF v_rollout = 0 AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(v_flag.conditions->'scopes') = 'array' THEN v_flag.conditions->'scopes' ELSE '[]'::jsonb END
      ) s
      WHERE s->>'scope_type' <> 'global' AND s->'enabled' = 'true'::jsonb
    ) THEN
      v_rollout := 100;
    END IF;
  END IF;

  IF v_flag.enabled <> v_target_enabled THEN
    UPDATE public.feature_flags
       SET enabled = v_target_enabled,
           rollout_percentage = v_rollout,
           stopped_at = CASE WHEN v_target_enabled THEN NULL ELSE stopped_at END,
           updated_at = now()
     WHERE id = v_flag.id;

    INSERT INTO public.feature_flag_kill_events (
      feature_flag_id, organization_id, event_type, reason,
      prior_enabled, prior_rollout_percentage,
      acted_by, correlation_id, decision_log_id, settings_resolution_id, payload
    ) VALUES (
      v_flag.id, v_org_id, 'toggled',
      NULLIF(btrim(p_args->>'reason'), ''),
      v_flag.enabled, v_flag.rollout_percentage,
      v_user_id, v_correlation_id, v_decision_id, NULL,
      jsonb_build_object('from', v_flag.enabled, 'to', v_target_enabled)
    );

    INSERT INTO public.decision_log (
      id, organization_id, decision_category, resource_type, resource_id,
      decision_point, decision_outcome, performed_by_system, correlation_id
    ) VALUES (
      v_decision_id, COALESCE(v_org_id, v_flag.scope_id),
      'feature_flags.toggle', 'feature_flag', v_flag.id,
      'toggle_feature_flag_v1',
      CASE WHEN v_target_enabled THEN 'enabled' ELSE 'disabled' END,
      'toggle_feature_flag_v1', v_correlation_id
    );

    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      COALESCE(v_org_id, v_flag.scope_id, '00000000-0000-0000-0000-000000000000'::uuid),
      CASE WHEN v_target_enabled THEN 'feature_flag.enabled' ELSE 'feature_flag.disabled' END,
      'feature_flag', v_flag.id,
      jsonb_build_object('name', v_flag.name, 'enabled', v_target_enabled),
      v_correlation_id, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'feature_flag_id', v_flag.id,
    'name', v_flag.name,
    'enabled', v_target_enabled,
    'rollout_percentage', v_rollout,
    'idempotent', v_flag.enabled = v_target_enabled,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.engage_kill_switch_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_flag_id UUID := NULLIF(p_args->>'feature_flag_id', '')::uuid;
  v_flag_name TEXT := NULLIF(btrim(p_args->>'name'), '');
  v_correlation_id UUID := gen_random_uuid();
  v_decision_id UUID := gen_random_uuid();
  v_reason TEXT := NULLIF(btrim(p_args->>'reason'), '');
  v_flag public.feature_flags%ROWTYPE;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'engage_kill_switch_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_feature_flags_write_v1();

  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'engage_kill_switch_v1 requires reason for audit trail'
      USING ERRCODE = '23502';
  END IF;

  IF v_flag_id IS NULL AND v_flag_name IS NULL THEN
    RAISE EXCEPTION 'engage_kill_switch_v1 requires feature_flag_id or name'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_flag
    FROM public.feature_flags
   WHERE (v_flag_id IS NULL OR id = v_flag_id)
     AND (v_flag_name IS NULL OR name = v_flag_name)
   ORDER BY updated_at DESC
   LIMIT 1
   FOR UPDATE;

  IF v_flag.id IS NULL THEN
    RAISE EXCEPTION 'engage_kill_switch_v1 feature_flag % not found',
      COALESCE(v_flag_id::text, v_flag_name)
      USING ERRCODE = '23503';
  END IF;

  -- Always append kill_events for engagement intent (audit even on idempotent)
  INSERT INTO public.feature_flag_kill_events (
    feature_flag_id, organization_id, event_type, reason,
    prior_enabled, prior_rollout_percentage,
    acted_by, correlation_id, decision_log_id, settings_resolution_id, payload
  ) VALUES (
    v_flag.id, v_org_id, 'engaged', v_reason,
    v_flag.enabled, v_flag.rollout_percentage,
    v_user_id, v_correlation_id, v_decision_id, NULL,
    jsonb_build_object('idempotent', NOT v_flag.enabled AND v_flag.rollout_percentage = 0)
  );

  UPDATE public.feature_flags SET stopped_at = COALESCE(stopped_at, now()) WHERE id = v_flag.id;

  IF v_flag.enabled OR v_flag.rollout_percentage > 0 THEN
    UPDATE public.feature_flags
       SET enabled = FALSE,
           rollout_percentage = 0,
           updated_at = now()
     WHERE id = v_flag.id;

    INSERT INTO public.decision_log (
      id, organization_id, decision_category, resource_type, resource_id,
      decision_point, decision_outcome, decision_reason, performed_by_system, correlation_id
    ) VALUES (
      v_decision_id, COALESCE(v_org_id, v_flag.scope_id),
      'feature_flags.kill_switch', 'feature_flag', v_flag.id,
      'engage_kill_switch_v1', 'engaged', v_reason,
      'engage_kill_switch_v1', v_correlation_id
    );

    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      COALESCE(v_org_id, v_flag.scope_id, '00000000-0000-0000-0000-000000000000'::uuid),
      'feature_flag.kill_switch_engaged', 'feature_flag', v_flag.id,
      jsonb_build_object('reason', v_reason, 'name', v_flag.name),
      v_correlation_id, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'feature_flag_id', v_flag.id,
    'enabled', false,
    'rollout_percentage', 0,
    'idempotent', NOT v_flag.enabled AND v_flag.rollout_percentage = 0,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.release_kill_switch_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_flag_id UUID := NULLIF(p_args->>'feature_flag_id', '')::uuid;
  v_flag_name TEXT := NULLIF(btrim(p_args->>'name'), '');
  v_correlation_id UUID := gen_random_uuid();
  v_decision_id UUID := gen_random_uuid();
  v_reason TEXT := NULLIF(btrim(p_args->>'reason'), '');
  v_target_enabled BOOLEAN := NULLIF(p_args->>'target_enabled', '')::boolean;
  v_target_rollout INT := NULLIF(p_args->>'target_rollout', '')::int;
  v_flag public.feature_flags%ROWTYPE;
  v_engage RECORD;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'release_kill_switch_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_feature_flags_write_v1();

  IF v_flag_id IS NULL AND v_flag_name IS NULL THEN
    RAISE EXCEPTION 'release_kill_switch_v1 requires feature_flag_id or name'
      USING ERRCODE = '23502';
  END IF;

  SELECT * INTO v_flag
    FROM public.feature_flags
   WHERE (v_flag_id IS NULL OR id = v_flag_id)
     AND (v_flag_name IS NULL OR name = v_flag_name)
   ORDER BY updated_at DESC
   LIMIT 1
   FOR UPDATE;

  IF v_flag.id IS NULL THEN
    RAISE EXCEPTION 'release_kill_switch_v1 feature_flag % not found',
      COALESCE(v_flag_id::text, v_flag_name)
      USING ERRCODE = '23503';
  END IF;

  -- If no explicit target, derive from latest 'engaged' kill_event prior_* state.
  IF v_target_enabled IS NULL OR v_target_rollout IS NULL THEN
    SELECT prior_enabled, prior_rollout_percentage
      INTO v_engage
      FROM public.feature_flag_kill_events
     WHERE feature_flag_id = v_flag.id
       AND event_type = 'engaged'
     ORDER BY created_at DESC
     LIMIT 1;

    v_target_enabled := COALESCE(v_target_enabled, v_engage.prior_enabled, FALSE);
    v_target_rollout := COALESCE(v_target_rollout, v_engage.prior_rollout_percentage, 0);
  END IF;

  IF v_target_rollout < 0 OR v_target_rollout > 100 THEN
    RAISE EXCEPTION 'release_kill_switch_v1 target_rollout must be 0..100'
      USING ERRCODE = '22023';
  END IF;

  -- Append audit even if no-op
  INSERT INTO public.feature_flag_kill_events (
    feature_flag_id, organization_id, event_type, reason,
    prior_enabled, prior_rollout_percentage,
    acted_by, correlation_id, decision_log_id, settings_resolution_id, payload
  ) VALUES (
    v_flag.id, v_org_id, 'released', v_reason,
    v_flag.enabled, v_flag.rollout_percentage,
    v_user_id, v_correlation_id, v_decision_id, NULL,
    jsonb_build_object('restored_enabled', v_target_enabled, 'restored_rollout', v_target_rollout)
  );

  UPDATE public.feature_flags SET stopped_at = NULL WHERE id = v_flag.id AND stopped_at IS NOT NULL;

  IF v_flag.enabled <> v_target_enabled OR v_flag.rollout_percentage <> v_target_rollout THEN
    UPDATE public.feature_flags
       SET enabled = v_target_enabled,
           rollout_percentage = v_target_rollout,
           updated_at = now()
     WHERE id = v_flag.id;

    INSERT INTO public.decision_log (
      id, organization_id, decision_category, resource_type, resource_id,
      decision_point, decision_outcome, decision_reason, performed_by_system, correlation_id
    ) VALUES (
      v_decision_id, COALESCE(v_org_id, v_flag.scope_id),
      'feature_flags.kill_switch', 'feature_flag', v_flag.id,
      'release_kill_switch_v1', 'released', v_reason,
      'release_kill_switch_v1', v_correlation_id
    );

    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      COALESCE(v_org_id, v_flag.scope_id, '00000000-0000-0000-0000-000000000000'::uuid),
      'feature_flag.kill_switch_released', 'feature_flag', v_flag.id,
      jsonb_build_object('name', v_flag.name, 'enabled', v_target_enabled, 'rollout', v_target_rollout),
      v_correlation_id, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'feature_flag_id', v_flag.id,
    'enabled', v_target_enabled,
    'rollout_percentage', v_target_rollout,
    'idempotent', v_flag.enabled = v_target_enabled AND v_flag.rollout_percentage = v_target_rollout,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$$;

REVOKE ALL ON FUNCTION
  public.assert_feature_flags_write_v1(),
  public.feature_flag_screens_v1(jsonb),
  public.feature_flag_matches_v1(public.feature_flags, uuid, uuid, uuid, uuid),
  public.feature_flag_enabled_v1(text, uuid, uuid, uuid, uuid),
  public.current_feature_flags_v1(),
  api.my_feature_flags_v1()
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.feature_flag_enabled_v1(text, uuid, uuid, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION api.my_feature_flags_v1() TO authenticated;

REVOKE EXECUTE ON FUNCTION
  public.create_feature_flag_v1(jsonb),
  public.update_feature_flag_v1(jsonb),
  public.toggle_feature_flag_v1(jsonb),
  public.engage_kill_switch_v1(jsonb),
  public.release_kill_switch_v1(jsonb)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.create_feature_flag_v1(jsonb),
  public.update_feature_flag_v1(jsonb),
  public.toggle_feature_flag_v1(jsonb),
  public.engage_kill_switch_v1(jsonb),
  public.release_kill_switch_v1(jsonb)
TO authenticated, service_role;

COMMIT;
