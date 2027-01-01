-- The summary's single usage window cannot identify which policy row to edit.
-- Keep the version and the editable fields together, only on the platform RPC.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION api.saas_admin_organization_v1(p_organization_id UUID)
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_limits JSONB;
BEGIN
  PERFORM public.saas_require_platform_v1();
  PERFORM public.assert_capability_v1('saas_plans.read');
  SELECT jsonb_build_object('version_id', r.settings_version_id, 'rows', (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'metric_key', item->'metric_key', 'period', item->'period', 'max', item->'max'
    ) ORDER BY ord), '[]'::jsonb)
    FROM jsonb_array_elements(NULLIF(r.value->'limits', 'null'::jsonb)) WITH ORDINALITY AS l(item, ord)
    JOIN public.saas_entitlements e ON e.key = item->>'metric_key' AND e.is_active AND e.kind <> 'feature'
    WHERE COALESCE((item->>'is_active')::boolean, TRUE)
  )) INTO v_limits
  FROM public.resolve_settings_row('saas_entitlements_policy', 'tenant', p_organization_id) r;
  RETURN public.saas_organization_plan_summary_v1(p_organization_id)
    || jsonb_build_object('agreed_limits', v_limits);
END;
$function$;

-- p_limits = {version_id, changes: [{metric_key, period, max}]}. Null clears one active row.
CREATE OR REPLACE FUNCTION api.saas_save_agreed_limits_v1(p_organization_id UUID, p_limits JSONB, p_reason TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE
  v_policy JSONB;
  v_version UUID;
  v_rows JSONB;
  v_changes JSONB;
  v_merged JSONB;
BEGIN
  PERFORM public.saas_require_platform_v1();
  PERFORM public.assert_capability_v1('saas_plans.write');
  IF NOT EXISTS (SELECT 1 FROM public.organizations WHERE id = p_organization_id) THEN
    RAISE EXCEPTION 'Organization not found' USING ERRCODE = 'P0002';
  END IF;
  IF jsonb_typeof(p_limits) IS DISTINCT FROM 'object' OR p_reason IS NULL OR p_reason !~ '[^[:space:]]' THEN
    RAISE EXCEPTION 'Agreed limits require a reason' USING ERRCODE = '22023';
  END IF;

  -- Serialize even the first tenant override (no row to lock yet). A platform-wide
  -- enforcement change must not copy an earlier policy back over a concurrent save.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('saas_entitlements_policy', 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('saas_entitlements_policy:' || p_organization_id, 0));
  -- Coordinate with settings writes outside the billing RPCs too.
  PERFORM 1 FROM public.settings WHERE category = 'saas_entitlements_policy'
    AND scope_type = 'tenant' AND scope_id = p_organization_id FOR UPDATE;
  IF NOT FOUND THEN
    PERFORM 1 FROM public.settings WHERE category = 'saas_entitlements_policy'
      AND scope_type = 'global' AND scope_id IS NULL FOR SHARE;
  END IF;
  SELECT r.value, r.settings_version_id INTO v_policy, v_version
  FROM public.resolve_settings_row('saas_entitlements_policy', 'tenant', p_organization_id) r;
  IF v_version IS NULL OR jsonb_typeof(v_policy) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Entitlement policy unavailable' USING ERRCODE = '55000';
  END IF;
  v_rows := COALESCE(NULLIF(v_policy->'limits', 'null'::jsonb), '[]'::jsonb);

  IF p_limits ?| ARRAY['changes', 'version_id'] THEN
    IF p_limits - ARRAY['changes', 'version_id'] <> '{}'::jsonb
       OR jsonb_typeof(p_limits->'changes') IS DISTINCT FROM 'array'
       OR jsonb_typeof(p_limits->'version_id') IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'Expected version_id and changes' USING ERRCODE = '22023';
    END IF;
    IF p_limits->>'version_id' <> v_version::text THEN
      RAISE EXCEPTION 'saas_agreed_limits_stale' USING ERRCODE = '40001';
    END IF;
    v_changes := p_limits->'changes';
  ELSE
    -- Legacy callers may still set a first monthly cap. They supply neither a
    -- period nor a version, so cannot safely replace or clear existing caps.
    IF (SELECT count(*) FROM jsonb_object_keys(p_limits)) <> 1 OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_rows) AS l(item)
      WHERE p_limits ? (item->>'metric_key') AND COALESCE((item->>'is_active')::boolean, TRUE)
    ) THEN
      RAISE EXCEPTION 'Specify the policy version and limit period' USING ERRCODE = '22023';
    END IF;
    SELECT jsonb_build_array(jsonb_build_object('metric_key', key, 'period', 'month', 'max', value))
      INTO v_changes FROM jsonb_each(p_limits);
  END IF;

  IF v_changes = '[]'::jsonb OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_changes) AS c(item)
    LEFT JOIN public.saas_entitlements e ON e.key = item->>'metric_key' AND e.is_active AND e.kind <> 'feature'
    WHERE e.key IS NULL OR jsonb_typeof(item->'metric_key') IS DISTINCT FROM 'string'
       OR (item->>'period') IS NULL OR item->>'period' NOT IN ('day', 'month', 'year')
       OR CASE jsonb_typeof(item->'max')
            WHEN 'number' THEN (item->>'max')::numeric < 0
            WHEN 'null' THEN FALSE
            ELSE TRUE END
       OR CASE WHEN jsonb_typeof(item) = 'object' THEN item - ARRAY['metric_key', 'period', 'max'] <> '{}'::jsonb
               ELSE TRUE END
  ) THEN
    RAISE EXCEPTION 'Invalid agreed limit change' USING ERRCODE = '22023';
  END IF;

  -- Never pick a winner among duplicates or collapse them into a single cap.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_changes) AS c(change)
    LEFT JOIN jsonb_array_elements(v_rows) AS l(item)
      ON item->>'metric_key' = change->>'metric_key' AND item->>'period' = change->>'period'
      AND COALESCE((item->>'is_active')::boolean, TRUE)
    GROUP BY change->>'metric_key', change->>'period' HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Ambiguous agreed limit change' USING ERRCODE = '22023';
  END IF;

  -- Preserve row order and all fields except the selected maximum. Append
  -- new caps in request order, leaving inactive rows in place even on clear.
  SELECT COALESCE(jsonb_agg(
    CASE WHEN change IS NULL THEN item
         WHEN item IS NULL THEN change
         ELSE jsonb_set(item, '{max}', change->'max') END
    ORDER BY l.ord NULLS LAST, c.ord
  ) FILTER (WHERE change IS NULL OR change->'max' <> 'null'::jsonb), '[]'::jsonb)
  INTO v_merged
  FROM jsonb_array_elements(v_rows) WITH ORDINALITY AS l(item, ord)
  FULL JOIN jsonb_array_elements(v_changes) WITH ORDINALITY AS c(change, ord)
    ON item->>'metric_key' = change->>'metric_key' AND item->>'period' = change->>'period'
    AND COALESCE((item->>'is_active')::boolean, TRUE);

  IF v_rows IS DISTINCT FROM v_merged THEN
    PERFORM public.upsert_settings_value_v1('saas_entitlements_policy', 'tenant', p_organization_id,
      jsonb_set(v_policy, '{limits}', v_merged), 'saas_save_agreed_limits_v1:' || auth.uid(), 1, btrim(p_reason));
    PERFORM public.saas_log_event_v1(p_organization_id, 'limits.agreed', NULL,
      jsonb_build_object('limits', p_limits, 'reason', btrim(p_reason)));
  END IF;
  RETURN jsonb_build_object('organization_id', p_organization_id);
END;
$function$;

-- Take the exclusive counterpart before reading any tenant policy for the bulk switch.
CREATE OR REPLACE FUNCTION api.saas_save_billing_settings_v1(p_policy JSONB, p_enforced BOOLEAN)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_actor TEXT := 'saas_save_billing_settings_v1:' || auth.uid();
  v_row RECORD;
  v_schema_version INTEGER;
  v_normalized JSONB;
BEGIN
  PERFORM public.saas_require_platform_v1();
  PERFORM public.assert_capability_v1('saas_plans.write');
  IF p_enforced IS NULL THEN
    RAISE EXCEPTION 'saas_enforcement_required' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('saas_entitlements_policy', 0));
  -- Use the installed schema, never the shape supplied by an older client.
  SELECT version INTO STRICT v_schema_version FROM public.schema_registry
    WHERE category = 'saas_billing_policy' AND is_active;
  IF v_schema_version = 2 THEN
    v_normalized := public.saas_normalize_billing_policy_v2(p_policy);
  ELSIF v_schema_version = 1 AND NOT (p_policy ? 'fx_policy') THEN
    v_normalized := p_policy;
  ELSE
    RAISE EXCEPTION 'saas_billing_policy_invalid' USING ERRCODE = '22023';
  END IF;
  IF v_normalized IS DISTINCT FROM public.resolve_settings('saas_billing_policy', 'global', NULL) THEN
    PERFORM public.upsert_settings_value_v1('saas_billing_policy', 'global', NULL, v_normalized,
      v_actor, v_schema_version, 'Billing settings changed');
  END IF;
  -- Organizations with agreed limits hold their own copy of the switch.
  FOR v_row IN SELECT scope_type, scope_id, cached_value FROM public.settings
    WHERE category = 'saas_entitlements_policy'
      AND (cached_value->>'enforcement_mode' = 'hard_fail') IS DISTINCT FROM p_enforced
  LOOP
    PERFORM public.upsert_settings_value_v1('saas_entitlements_policy', v_row.scope_type, v_row.scope_id,
      v_row.cached_value || jsonb_build_object('enforcement_mode', CASE WHEN p_enforced THEN 'hard_fail' ELSE 'log_only' END),
      v_actor, 1, 'Plan limit blocking changed');
  END LOOP;
  RETURN jsonb_build_object('ok', TRUE);
END;
$function$;

REVOKE ALL ON FUNCTION api.saas_admin_organization_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_save_agreed_limits_v1(UUID, JSONB, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.saas_save_billing_settings_v1(JSONB, BOOLEAN) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.saas_admin_organization_v1(UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_save_agreed_limits_v1(UUID, JSONB, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION api.saas_save_billing_settings_v1(JSONB, BOOLEAN) TO authenticated;

COMMIT;
