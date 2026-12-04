BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.settings_category_registry
  ADD COLUMN console_read_capabilities TEXT[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT settings_category_console_read_capabilities_check
    CHECK (array_position(console_read_capabilities, NULL) IS NULL
           AND array_position(console_read_capabilities, '') IS NULL);

COMMENT ON COLUMN public.settings_category_registry.console_read_capabilities IS
  'Surface capabilities that may read this category in Console V2 in addition to settings.read.';

-- Promote the existing Console policy defaults into the governed settings registry.
DO $register$
DECLARE
  policy RECORD;
  policy_schema JSONB;
BEGIN
  FOR policy IN
    SELECT *
    FROM (VALUES
      ('alert_rule_test_payload_template', 'Sample event payload for testing alert rules.',
        '{"payload":{"type":"object"}}',
        '{"payload":{"error_rate":0.087,"surface":"api-ingress","region":"eu-west-1"}}'),
      ('alerts_age_thresholds', 'Age thresholds for alert severity.',
        '{"minor_minutes":{"type":"integer","minimum":0},"major_hours":{"type":"integer","minimum":0}}',
        '{"minor_minutes":60,"major_hours":24}'),
      ('alerts_kpi_thresholds', 'Warning thresholds for alert counters.',
        '{"triggered_today_warn_threshold":{"type":"integer","minimum":0},"open_ops_danger_threshold":{"type":"integer","minimum":0}}',
        '{"triggered_today_warn_threshold":5,"open_ops_danger_threshold":0}'),
      ('branch_capacity_policy', 'Branch utilization warning and danger thresholds as percentages.',
        '{"utilization_danger_min":{"type":"number","minimum":0,"maximum":100},"utilization_warn_min":{"type":"number","minimum":0,"maximum":100}}',
        '{"utilization_danger_min":90,"utilization_warn_min":70}'),
      ('branch_zone_band_priority_threshold', 'Priority at which a branch-zone link enters the fallback band.',
        '{"fallback_min":{"type":"integer","minimum":0}}',
        '{"fallback_min":20}'),
      ('capability_grant_policy', 'Default and maximum durations shown for temporary capability grants.',
        '{"default_hours":{"type":"integer","minimum":1},"max_hours":{"type":"integer","minimum":1}}',
        '{"default_hours":24,"max_hours":720}'),
      ('catalog_kpi_thresholds', 'Service offering counter thresholds, card limits and bulk-action notice duration.',
        '{"active_offerings_min":{"type":"integer","minimum":0},"archived_offerings_max":{"type":"integer","minimum":0},
          "card_feature_chips_max":{"type":"integer","minimum":0},"bulk_pending_dismiss_ms":{"type":"integer","minimum":1}}',
        '{"active_offerings_min":1,"archived_offerings_max":0,"card_feature_chips_max":3,"bulk_pending_dismiss_ms":4500}'),
      ('marketplace_disputes_policy', 'Warning threshold for open marketplace disputes.',
        '{"open_disputes_warn_threshold":{"type":"integer","minimum":0}}',
        '{"open_disputes_warn_threshold":2}'),
      ('marketplace_health_policy', 'Marketplace award backlog and offer and contract expiry warnings.',
        '{"pending_awards_warn_threshold":{"type":"integer","minimum":0},"offer_expiry_warn_days":{"type":"integer","minimum":0},
          "contract_expiry_warn_days":{"type":"integer","minimum":0}}',
        '{"pending_awards_warn_threshold":5,"offer_expiry_warn_days":2,"contract_expiry_warn_days":14}'),
      ('partner_compliance_policy', 'Warning threshold for pending partner compliance work.',
        '{"pending_compliance_warn_threshold":{"type":"integer","minimum":0}}',
        '{"pending_compliance_warn_threshold":2}'),
      ('pod.required_evidence', 'Proof-of-delivery evidence presented in the settings scope card.',
        NULL,
        '["photo","signature"]'),
      ('tenant_phone_country_code', 'Country and calling prefix for recipient phone guidance.',
        '{"iso_code":{"type":"string","pattern":"^[A-Z]{2}$"},"e164_prefix":{"type":"string","pattern":"^[+][1-9][0-9]{0,2}$"}}',
        '{"iso_code":"SA","e164_prefix":"+966"}'),
      ('vehicle_kpi_thresholds', 'Fleet fuel-level warning and danger thresholds as fractions.',
        '{"fuel_level_warn":{"type":"number","minimum":0,"maximum":1},"fuel_level_danger":{"type":"number","minimum":0,"maximum":1}}',
        '{"fuel_level_warn":0.5,"fuel_level_danger":0.2}'),
      ('zone_backlog_policy', 'Warning threshold for the zone work backlog.',
        '{"warn_max":{"type":"integer","minimum":0}}',
        '{"warn_max":2}'),
      ('zone_performance_policy', 'On-time and capacity saturation thresholds as fractions.',
        '{"on_time_good_min":{"type":"number","minimum":0,"maximum":1},"on_time_warn_min":{"type":"number","minimum":0,"maximum":1},
          "saturation_danger_min":{"type":"number","minimum":0,"maximum":1},"saturation_warn_min":{"type":"number","minimum":0,"maximum":1}}',
        '{"on_time_good_min":0.9,"on_time_warn_min":0.8,"saturation_danger_min":0.85,"saturation_warn_min":0.7}')
    ) AS policies(category, description, properties, default_value)
  LOOP
    policy_schema := CASE WHEN policy.properties IS NULL THEN
      '{"type":"array","items":{"type":"string","minLength":1},"uniqueItems":true}'::jsonb
    ELSE jsonb_build_object(
      'type', 'object',
      'properties', policy.properties::jsonb,
      'required', (SELECT jsonb_agg(key ORDER BY key) FROM jsonb_object_keys(policy.properties::jsonb) AS keys(key)),
      'additionalProperties', FALSE
    ) END;

    INSERT INTO public.settings_category_registry (
      category, description, requires_schema, requires_global_default, side_effecting, safe_missing_behavior, allowed_scopes
    ) VALUES (
      policy.category, policy.description, TRUE, TRUE, FALSE, 'hard_fail',
      CASE WHEN policy.category = 'pod.required_evidence'
        THEN '["global","tenant","client","sender"]'::jsonb
        ELSE '["global","tenant"]'::jsonb
      END
    ) ON CONFLICT (category) DO NOTHING;

    INSERT INTO public.schema_registry (category, version, schema, description, is_active)
    VALUES (policy.category, 1, policy_schema, policy.description, TRUE)
    ON CONFLICT (category, version) DO NOTHING;

    IF NOT EXISTS (
      SELECT 1 FROM public.settings
      WHERE category = policy.category AND scope_type = 'global' AND scope_id IS NULL
    ) THEN
      PERFORM public.upsert_settings_value_v1(
        policy.category, 'global', NULL, policy.default_value::jsonb,
        'migration:20261203175426_console_settings_read_v1.sql', 1, 'Register Console V2 settings defaults'
      );
    END IF;
  END LOOP;
END;
$register$;


DO $backfill$
DECLARE
  surface RECORD;
BEGIN
  FOR surface IN
    SELECT *
    FROM (VALUES
      ('address_policy', ARRAY['network.read']),
      ('address_resolution_policy', ARRAY['network.read']),
      ('alert_rule_test_payload_template', ARRAY['alerts.read']),
      ('alerts_age_thresholds', ARRAY['alerts.read']),
      ('alerts_kpi_thresholds', ARRAY['alerts.read']),
      ('api_gateway_thresholds', ARRAY['api_gateway.read']),
      ('bank_recon_policy', ARRAY['finance.read']),
      ('bank_reconciliation_policy', ARRAY['finance.read']),
      ('basket_policy', ARRAY['baskets.read']),
      ('billing_policy', ARRAY['billing.read']),
      ('branch_capacity_policy', ARRAY['branches.read']),
      ('branch_zone_band_priority_threshold', ARRAY['branches.read', 'zones.read']),
      ('capability_grant_policy', ARRAY['access_policy.read']),
      ('catalog_kpi_thresholds', ARRAY['service_offerings.read']),
      ('cod.float.max_per_driver', ARRAY['routes.read']),
      ('cod_policy', ARRAY['cod.read']),
      ('communication_policy', ARRAY['comms.write']),
      ('delivery_slot_policy', ARRAY['shipments.read']),
      ('dispute_resolution_policy', ARRAY['disputes.read']),
      ('driver_kpi_thresholds', ARRAY['fleet.read']),
      ('driver_safety_policy', ARRAY['fleet.read']),
      ('feature_flags_thresholds', ARRAY['feature_flags.read']),
      ('geocoding_policy', ARRAY['network.read']),
      ('live_tail_policy', ARRAY['api_gateway.read', 'observability.read', 'webhooks.read']),
      ('map_policy', ARRAY['network.read', 'routes.read', 'route_plans.read', 'shipments.read', 'zones.read']),
      ('marketplace_disputes_policy', ARRAY['marketplace.read']),
      ('marketplace_health_policy', ARRAY['marketplace.read']),
      ('marketplace_participant_application_filter', ARRAY['marketplace_participant_requests.read']),
      ('marketplace_reputation_policy', ARRAY['marketplace.read']),
      ('partner_compliance_policy', ARRAY['marketplace.read']),
      ('pickup_policy', ARRAY['pickups.read']),
      ('pod.required_evidence', ARRAY['shipments.read']),
      ('provider_credential_policy', ARRAY['provider_auth.read']),
      ('route_assignment_policy', ARRAY['routes.read']),
      ('route_plan_thresholds', ARRAY['route_plans.read']),
      ('settlement_policy', ARRAY['finance.read', 'settlements.read']),
      ('shipment_operation_policy', ARRAY['shipments.write']),
      ('support_policy', ARRAY['support.read']),
      ('task_sla_thresholds', ARRAY['shipments.read', 'tasks.read']),
      ('tenant_currency', ARRAY['console_metadata.read', 'billing.read', 'marketplace.read',
                               'routes.read', 'service_offerings.read', 'shipments.read']),
      ('tenant_default_timezone', ARRAY['console_metadata.read', 'branches.read', 'service_offerings.read']),
      ('tenant_phone_country_code', ARRAY['recipients.read', 'shipments.read']),
      ('ui_presentation_policy', ARRAY['console_metadata.read', 'tasks.read', 'workflows.read']),
      ('ux_safety_policy', ARRAY['zones.read', 'zones.write']),
      ('vehicle_kpi_thresholds', ARRAY['fleet.read']),
      ('vehicle_maintenance_default_window', ARRAY['fleet.read']),
      ('webhook_ingest_policy', ARRAY['webhooks.read']),
      ('webhook_source_default_policy', ARRAY['webhooks.read']),
      ('workflow_binding_defaults', ARRAY['workflows.read']),
      ('workflow_binding_policy', ARRAY['workflows.read']),
      ('zone_backlog_policy', ARRAY['zones.read']),
      ('zone_performance_policy', ARRAY['zones.read'])
    ) AS mapped(category, capabilities)
  LOOP
    UPDATE public.settings_category_registry
    SET console_read_capabilities = surface.capabilities
    WHERE category = surface.category;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Console settings capability backfill has no registered category: %', surface.category
        USING ERRCODE = '23514';
    END IF;
  END LOOP;
END;
$backfill$;

CREATE OR REPLACE FUNCTION api.resolve_console_settings_v1(p_category TEXT, p_context JSONB)
RETURNS TABLE (
  settings_id UUID,
  settings_version_id UUID,
  scope_type TEXT,
  scope_id UUID,
  value JSONB,
  version INTEGER,
  scope_path JSONB,
  value_redacted BOOLEAN
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_caller_type TEXT := public.current_user_scope_type();
  v_caller_id UUID := public.current_user_scope_id();
  v_context JSONB := COALESCE(p_context, '{}'::jsonb);
  v_capabilities TEXT[];
  v_provider_account BOOLEAN;
  v_check_type TEXT;
  v_check_id UUID;
  v_scope RECORD;
  v_id UUID;
  v_row RECORD;
  v_value JSONB;
BEGIN
  IF current_setting('role', TRUE) IS DISTINCT FROM 'authenticated'
     OR auth.uid() IS NULL OR v_org IS NULL OR v_caller_type IS NULL THEN
    RAISE EXCEPTION 'Console settings require an active tenant session' USING ERRCODE = '42501';
  END IF;

  IF jsonb_typeof(v_context) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Console settings context must be a JSON object' USING ERRCODE = '22023';
  END IF;
  IF v_context - ARRAY['resource_id', 'webhook_source_id', 'sender_id', 'client_id', 'organization_id']
       <> '{}'::jsonb THEN
    RAISE EXCEPTION 'Console settings context contains unsupported keys' USING ERRCODE = '22023';
  END IF;

  SELECT registry.console_read_capabilities INTO v_capabilities
  FROM public.settings_category_registry AS registry
  WHERE registry.category = p_category;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Console settings read denied' USING ERRCODE = '42501';
  END IF;

  v_context := jsonb_strip_nulls(v_context);
  IF NOT v_context ? 'organization_id' THEN
    v_context := v_context || jsonb_build_object('organization_id', v_org);
  END IF;
  FOR v_scope IN
    SELECT selector.scope_type, v_context ->> selector.context_key AS id
    FROM (VALUES
      (1, 'resource', 'resource_id'),
      (2, 'source', 'webhook_source_id'),
      (3, 'sender', 'sender_id'),
      (4, 'client', 'client_id'),
      (5, 'tenant', 'organization_id')
    ) AS selector(rank, scope_type, context_key)
    WHERE v_context ? selector.context_key
    ORDER BY selector.rank
  LOOP
    v_id := public.mapping_studio_try_uuid_v1(v_scope.id);
    IF v_id IS NULL THEN
      RAISE EXCEPTION 'Console settings context requires valid scope identifiers' USING ERRCODE = '22023';
    END IF;
    IF NOT COALESCE(public.access_policy_scope_is_visible_to_current_user_v1(v_scope.scope_type, v_id), FALSE)
       AND NOT (v_caller_type = 'sender' AND v_scope.scope_type = 'client'
                AND public.current_user_client_id() IS NOT DISTINCT FROM v_id) THEN
      RAISE EXCEPTION 'Console settings read denied' USING ERRCODE = '42501';
    END IF;
    IF v_check_type IS NULL THEN
      v_check_type := v_scope.scope_type;
      v_check_id := v_id;
    END IF;
  END LOOP;

  -- Platform-scoped sessions are also bound to their own tenant here.
  PERFORM public.settings_policy_assert_context_scope_v1(p_category, v_context, p_bound_org => v_org);

  -- A restricted caller may read inherited settings using their own scoped capability.
  IF (v_check_type = 'tenant' AND v_caller_type IN ('client', 'sender'))
     OR (v_check_type = 'client' AND v_caller_type = 'sender') THEN
    v_check_type := v_caller_type;
    v_check_id := v_caller_id;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.schema_registry AS registered
    WHERE registered.category = p_category AND registered.is_active
      AND registered.schema = public.provider_account_settings_schema_v1()
  ) INTO v_provider_account;
  IF v_provider_account THEN
    v_capabilities := v_capabilities || ARRAY['api_gateway.read', 'provider_auth.read', 'integration_plugins.write'];
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM unnest(array_prepend('settings.read', v_capabilities)) AS allowed(capability)
    WHERE public.user_has_capability_v1(allowed.capability, v_check_type, v_check_id)
  ) THEN
    RAISE EXCEPTION 'Console settings read denied' USING ERRCODE = '42501';
  END IF;

  SELECT resolved.* INTO v_row
  FROM public.resolve_settings_row_from_bound_policy_context_v1(p_category, v_context) AS resolved;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_value := public.settings_preview_redact_v1(v_row.value);
  -- The snooze selector is an option identifier already included in the safe value.
  IF p_category = 'ui_presentation_policy' AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(v_value #> '{task_snooze,options}') = 'array'
        THEN v_value #> '{task_snooze,options}' ELSE '[]'::jsonb END
    ) AS option
    WHERE jsonb_typeof(option -> 'value') = 'string'
      AND option -> 'value' <> '"REDACTED"'::jsonb
      AND option -> 'value' = v_row.value #> '{task_snooze,default_key}'
  ) THEN
    v_value := jsonb_set(v_value, '{task_snooze,default_key}', v_row.value #> '{task_snooze,default_key}');
  END IF;

  RETURN QUERY SELECT v_row.settings_id, v_row.settings_version_id, v_row.scope_type,
    v_row.scope_id, v_value, v_row.version, v_row.scope_path, v_value IS DISTINCT FROM v_row.value;
END;
$function$;

REVOKE ALL ON FUNCTION api.resolve_console_settings_v1(TEXT, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.resolve_console_settings_v1(TEXT, JSONB) TO authenticated;

COMMIT;
