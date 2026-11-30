BEGIN;
SET LOCAL lock_timeout = '10s';

DROP TRIGGER trg_mapping_configs_normalize_shipment_webhook_config_v1 ON public.mapping_configs;

CREATE OR REPLACE FUNCTION public.apply_mapping_config(p_source JSONB, p_mapping_config_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_mapping_type TEXT;
  v_saved JSONB;
  v_effective JSONB;
  v_result JSONB;
BEGIN
  IF p_source IS NULL OR p_mapping_config_id IS NULL THEN RETURN p_source; END IF;
  SELECT mc.mapping_type, mc.mapping_config INTO v_mapping_type, v_saved
  FROM public.mapping_configs mc WHERE mc.id = p_mapping_config_id;
  IF NOT FOUND OR v_saved IS NULL THEN RETURN p_source; END IF;

  v_effective := public.normalize_shipment_webhook_mapping_config_v1(v_mapping_type, v_saved);
  v_result := public.evaluate_mapping_config_v1(p_source, v_effective);
  IF v_effective IS NOT DISTINCT FROM v_saved
     OR v_effective ? 'field_mappings' OR NOT (v_effective ? 'transforms') THEN
    RETURN v_result;
  END IF;

  -- Keep explicit transform output, including nulls, and omit unmatched inherited leaves.
  RETURN (
    SELECT COALESCE(jsonb_object_agg(group_key, resolved.fields), '{}'::jsonb)
    FROM jsonb_each(v_result) AS output_group(group_key, group_fields)
    CROSS JOIN LATERAL (
      SELECT COALESCE(jsonb_object_agg(field_key, field_value), '{}'::jsonb) AS fields
      FROM jsonb_each(output_group.group_fields) AS output_field(field_key, field_value)
      WHERE field_value <> 'null'::jsonb
         OR v_saved #> ARRAY['transforms', group_key, field_key] IS NOT NULL
    ) AS resolved
    WHERE resolved.fields <> '{}'::jsonb
       OR jsonb_typeof(v_saved #> ARRAY['transforms', group_key]) = 'object'
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.shipment_webhook_mapping_readback_v1(p_mapping_config JSONB)
RETURNS JSONB
LANGUAGE sql STABLE
SET search_path TO public, pg_temp
AS $function$
  WITH RECURSIVE provenance(path, saved, effective) AS (
    SELECT ARRAY[]::TEXT[], COALESCE(NULLIF(p_mapping_config, 'null'::jsonb), '{}'::jsonb),
           public.normalize_shipment_webhook_mapping_config_v1('webhook_inbound', p_mapping_config)
    UNION ALL
    SELECT p.path || child.key, p.saved->child.key, child.value
    FROM provenance p
    CROSS JOIN LATERAL jsonb_each(CASE
      WHEN jsonb_typeof(p.saved) = 'object' AND jsonb_typeof(p.effective) = 'object'
      THEN p.effective ELSE '{}'::jsonb END) child
  )
  SELECT jsonb_build_object(
    'effective_mapping_config', (SELECT effective FROM provenance WHERE path = ARRAY[]::TEXT[]),
    'inherited_mapping_paths', COALESCE((
      SELECT jsonb_agg(to_jsonb(path) ORDER BY path) FROM provenance WHERE saved IS NULL
    ), '[]'::jsonb)
  );
$function$;

CREATE OR REPLACE FUNCTION api.ui_get_resource_v1(p_resource TEXT, p_id UUID)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_item JSONB := public.ui_get_resource_v1(p_resource, p_id);
BEGIN
  IF p_resource IN ('mapping_configs', 'mapping_config_directory')
     AND v_item->>'mapping_type' = 'webhook_inbound' AND v_item ? 'mapping_config' THEN
    RETURN v_item || public.shipment_webhook_mapping_readback_v1(v_item->'mapping_config');
  END IF;
  RETURN v_item;
END;
$function$;

-- Source binding and its sender guard must see the same target as the evaluator.
DO $catalog$
DECLARE
  v_guard TEXT := pg_get_functiondef('public.assert_webhook_source_shipment_sender_v1(uuid,uuid)'::regprocedure);
  v_binding TEXT := pg_get_functiondef('public.ensure_webhook_source_plugin_binding_v1(uuid)'::regprocedure);
  v_guard_target TEXT := $old$NULLIF(btrim(mapping_config->>'target'), '')$old$;
  v_binding_target TEXT := $old$  v_target := lower(NULLIF(btrim(COALESCE(v_mapping.mapping_config->>'target', '')), ''));$old$;
BEGIN
  IF position(v_guard_target IN v_guard) = 0 OR position(v_binding_target IN v_binding) = 0 THEN
    RAISE EXCEPTION 'Webhook source mapping target resolution changed';
  END IF;
  EXECUTE replace(v_guard, v_guard_target,
    $new$NULLIF(btrim(public.normalize_shipment_webhook_mapping_config_v1(mapping_type, mapping_config)->>'target'), '')$new$);
  EXECUTE replace(v_binding, v_binding_target,
    $new$  v_mapping.mapping_config := public.normalize_shipment_webhook_mapping_config_v1(
    v_mapping.mapping_type, v_mapping.mapping_config);
$new$ || v_binding_target);
END;
$catalog$;

REVOKE EXECUTE ON FUNCTION public.apply_mapping_config(JSONB, UUID) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION api.ui_get_resource_v1(TEXT, UUID) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.shipment_webhook_mapping_readback_v1(JSONB) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.assert_webhook_source_shipment_sender_v1(UUID, UUID) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.ensure_webhook_source_plugin_binding_v1(UUID) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.apply_mapping_config(JSONB, UUID),
  public.default_shipment_webhook_intake_mapping_config_v1(),
  public.jsonb_deep_merge(JSONB, JSONB),
  public.normalize_shipment_webhook_mapping_config_v1(TEXT, JSONB),
  public.shipment_webhook_mapping_readback_v1(JSONB),
  public.assert_webhook_source_shipment_sender_v1(UUID, UUID),
  api.ui_get_resource_v1(TEXT, UUID)
TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ensure_webhook_source_plugin_binding_v1(UUID) TO service_role;

COMMIT;
