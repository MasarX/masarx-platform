BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.settings_category_registry
  ADD COLUMN console_read_capabilities TEXT[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT settings_category_console_read_capabilities_check
    CHECK (array_position(console_read_capabilities, NULL) IS NULL
           AND array_position(console_read_capabilities, '') IS NULL);

COMMENT ON COLUMN public.settings_category_registry.console_read_capabilities IS
  'Surface capabilities that may read this category in Console V2 in addition to settings.read.';

UPDATE public.settings_category_registry AS registry
SET console_read_capabilities = surface.capabilities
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
) AS surface(category, capabilities)
WHERE registry.category = surface.category;

CREATE FUNCTION api.resolve_console_settings_v1(p_category TEXT, p_context JSONB)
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
  IF (v_check_type = 'tenant' AND v_caller_type IN ('client', 'sender', 'source'))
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
