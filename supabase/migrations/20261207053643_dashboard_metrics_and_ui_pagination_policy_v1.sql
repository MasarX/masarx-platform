-- Register dashboard_metrics_policy and extend ui_pagination with view page-size defaults.
BEGIN;
SET LOCAL lock_timeout = '30s';

INSERT INTO public.settings_category_registry (
  category,
  description,
  requires_schema,
  requires_global_default,
  side_effecting,
  safe_missing_behavior,
  allowed_scopes,
  request_capability
)
VALUES
  (
    'dashboard_metrics_policy',
    'Dashboard KPI delivery-rate tone thresholds and default KPI resource keys',
    TRUE,
    TRUE,
    FALSE,
    'hard_fail',
    '["global","tenant","client","sender"]'::jsonb,
    'settings.request'
  ),
  (
    'ui_pagination',
    'UI pagination limits and default page sizes',
    TRUE,
    TRUE,
    FALSE,
    'hard_fail',
    '["global","tenant","client","sender"]'::jsonb,
    'settings.request'
  )
ON CONFLICT (category) DO NOTHING;

INSERT INTO public.schema_registry (
  category,
  version,
  schema,
  description,
  examples,
  is_active
)
VALUES (
  'dashboard_metrics_policy',
  1,
  jsonb_build_object(
    '$schema', 'http://json-schema.org/draft-07/schema#',
    'type', 'object',
    'properties', jsonb_build_object(
      'delivery_rate_success_threshold', jsonb_build_object('type', 'integer', 'minimum', 0, 'maximum', 100),
      'delivery_rate_warning_threshold', jsonb_build_object('type', 'integer', 'minimum', 0, 'maximum', 100),
      'kpi_keys', jsonb_build_object(
        'type', 'array',
        'minItems', 5,
        'maxItems', 20,
        'items', jsonb_build_object('type', 'string', 'minLength', 1)
      )
    ),
    'required', jsonb_build_array('delivery_rate_success_threshold', 'delivery_rate_warning_threshold'),
    'additionalProperties', FALSE
  ),
  'Dashboard KPI delivery-rate tone thresholds and default KPI keys (v1)',
  '[{"delivery_rate_success_threshold":90,"delivery_rate_warning_threshold":70,"kpi_keys":["shipments","in_transit","out_for_delivery","exceptions","delivered"]}]'::jsonb,
  TRUE
)
ON CONFLICT (category, version) DO NOTHING;

-- Keep ui_pagination schema v1 active for prior-release rollback compatibility
-- and publish additive schema v2 with optional view-specific page-size keys.
INSERT INTO public.schema_registry (
  category,
  version,
  schema,
  description,
  examples,
  is_active
)
VALUES (
  'ui_pagination',
  2,
  jsonb_build_object(
    '$schema', 'http://json-schema.org/draft-07/schema#',
    'type', 'object',
    'properties', jsonb_build_object(
      'max_page_size', jsonb_build_object('type', 'integer', 'minimum', 1, 'maximum', 1000),
      'default_page_size', jsonb_build_object('type', 'integer', 'minimum', 1),
      'allowed_sizes', jsonb_build_object(
        'type', 'array',
        'items', jsonb_build_object('type', 'integer', 'minimum', 1)
      ),
      'list_page_size', jsonb_build_object('type', 'integer', 'minimum', 1, 'maximum', 1000),
      'detail_page_size', jsonb_build_object('type', 'integer', 'minimum', 1, 'maximum', 1000),
      'map_pin_fetch_limit', jsonb_build_object('type', 'integer', 'minimum', 1, 'maximum', 5000),
      'autocomplete_page_size', jsonb_build_object('type', 'integer', 'minimum', 1, 'maximum', 1000)
    ),
    'required', jsonb_build_array('max_page_size', 'default_page_size', 'allowed_sizes')
  ),
  'UI pagination limits and view-specific default page sizes (v2)',
  '[{"max_page_size":200,"default_page_size":25,"allowed_sizes":[10,25,50,100,200],"list_page_size":50,"detail_page_size":200,"map_pin_fetch_limit":500,"autocomplete_page_size":25}]'::jsonb,
  TRUE
)
ON CONFLICT (category, version) DO NOTHING;

DO $seed_ui_policies$
DECLARE
  v_root TEXT := public.get_root_scope_type_key_v1();
  v_actor CONSTANT TEXT := 'migration:20261207053643_dashboard_metrics_and_ui_pagination_policy_v1.sql';
  v_metrics_defaults JSONB := jsonb_build_object(
    'delivery_rate_success_threshold', 90,
    'delivery_rate_warning_threshold', 70,
    'kpi_keys', jsonb_build_array('shipments', 'in_transit', 'out_for_delivery', 'exceptions', 'delivered')
  );
  v_view_defaults JSONB := jsonb_build_object(
    'list_page_size', 50,
    'detail_page_size', 200,
    'map_pin_fetch_limit', 500,
    'autocomplete_page_size', 25
  );
  v_pagination_defaults JSONB := jsonb_build_object(
    'max_page_size', 200,
    'default_page_size', 25,
    'allowed_sizes', jsonb_build_array(10, 25, 50, 100, 200)
  ) || v_view_defaults;
  v_current RECORD;
  v_scoped RECORD;
  v_next JSONB;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.settings
    WHERE category = 'dashboard_metrics_policy'
      AND scope_type = v_root
      AND scope_id IS NULL
  ) THEN
    PERFORM public.upsert_settings_value_v1(
      'dashboard_metrics_policy',
      v_root,
      NULL,
      v_metrics_defaults,
      v_actor,
      1,
      'Seed dashboard_metrics_policy platform defaults'
    );
  END IF;

  SELECT s.scope_type, s.scope_id, sv.value
    INTO v_current
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
   WHERE s.category = 'ui_pagination'
     AND s.scope_type = v_root
     AND s.scope_id IS NULL
   LIMIT 1;

  IF NOT FOUND THEN
    PERFORM public.upsert_settings_value_v1(
      'ui_pagination',
      v_root,
      NULL,
      v_pagination_defaults,
      v_actor,
      2,
      'Seed ui_pagination platform defaults'
    );
  ELSIF jsonb_typeof(v_current.value) = 'object' THEN
    -- Preserve any existing explicit keys while filling missing view page-size defaults.
    v_next := v_pagination_defaults || v_current.value;
    IF v_next IS DISTINCT FROM v_current.value THEN
      PERFORM public.upsert_settings_value_v1(
        'ui_pagination',
        v_current.scope_type,
        v_current.scope_id,
        v_next,
        v_actor,
        2,
        'Seed ui_pagination view page size defaults'
      );
    END IF;
  END IF;

  -- Backfill missing view-size keys on pre-existing non-global ui_pagination rows
  -- (ui_settings_preview_v1 returns the winning scope row without key-merging global).
  FOR v_scoped IN
    SELECT s.scope_type, s.scope_id, sv.value
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE s.category = 'ui_pagination'
       AND NOT (s.scope_type = v_root AND s.scope_id IS NULL)
       AND jsonb_typeof(sv.value) = 'object'
     ORDER BY s.scope_type, s.scope_id
  LOOP
    v_next := v_view_defaults || v_scoped.value;
    IF v_next IS DISTINCT FROM v_scoped.value THEN
      PERFORM public.upsert_settings_value_v1(
        'ui_pagination',
        v_scoped.scope_type,
        v_scoped.scope_id,
        v_next,
        v_actor,
        2,
        'Backfill ui_pagination view page size defaults on scoped rows'
      );
    END IF;
  END LOOP;

  DELETE FROM public.settings_cache
   WHERE cache_key LIKE 'dashboard_metrics_policy:%'
      OR cache_key LIKE 'ui_pagination:%';
END;
$seed_ui_policies$;

COMMIT;
