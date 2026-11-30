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
        AND p.saved IS DISTINCT FROM p.effective
      THEN p.effective ELSE '{}'::jsonb END) child
  )
  SELECT jsonb_build_object(
    'effective_mapping_config', (SELECT effective FROM provenance WHERE path = ARRAY[]::TEXT[]),
    'inherited_mapping_paths', COALESCE((
      SELECT jsonb_agg(to_jsonb(path) ORDER BY path) FROM provenance WHERE saved IS NULL
    ), '[]'::jsonb)
  );
$function$;

-- Preserve the API wrapper and enrich the row only after its scoped getter has read it.
DO $readback$
DECLARE
  v_actor NAME := current_user;
  v_getter REGPROCEDURE := 'public.ui_get_resource_v1(text,uuid)'::regprocedure;
  v_definition TEXT := pg_get_functiondef(v_getter);
  v_old TEXT := $old$  EXECUTE v_sql INTO v_item;
  RETURN v_item;$old$;
  v_new TEXT := $new$  EXECUTE v_sql INTO v_item;
  IF p_resource IN ('mapping_configs', 'mapping_config_directory')
     AND v_item->>'mapping_type' = 'webhook_inbound' AND v_item ? 'mapping_config' THEN
    RETURN v_item || public.shipment_webhook_mapping_readback_v1(v_item->'mapping_config');
  END IF;
  RETURN v_item;$new$;
BEGIN
  IF (SELECT proowner FROM pg_proc WHERE oid = v_getter) <> 'ui_rpc_executor'::regrole
     OR cardinality(string_to_array(v_definition, v_old)) <> 2 THEN
    RAISE EXCEPTION 'Scoped mapping readback requires the current resource getter';
  END IF;

  EXECUTE format('GRANT ui_rpc_executor TO %I WITH INHERIT FALSE, SET TRUE', v_actor);
  GRANT CREATE ON SCHEMA public TO ui_rpc_executor;
  SET LOCAL ROLE ui_rpc_executor;
  EXECUTE replace(v_definition, v_old, v_new);
  REVOKE EXECUTE ON FUNCTION public.ui_get_resource_v1(TEXT, UUID) FROM PUBLIC, anon;
  GRANT EXECUTE ON FUNCTION public.ui_get_resource_v1(TEXT, UUID) TO authenticated, service_role;
  EXECUTE format('SET LOCAL ROLE %I', v_actor);
  REVOKE CREATE ON SCHEMA public FROM ui_rpc_executor;
  EXECUTE format('REVOKE ui_rpc_executor FROM %I', v_actor);

  IF has_schema_privilege('ui_rpc_executor', 'public', 'CREATE') OR EXISTS (
    SELECT 1 FROM pg_auth_members WHERE roleid = 'ui_rpc_executor'::regrole
      AND (inherit_option OR set_option)
  ) THEN
    RAISE EXCEPTION 'Temporary executor replacement authority was not revoked';
  END IF;
END;
$readback$;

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
REVOKE EXECUTE ON FUNCTION public.shipment_webhook_mapping_readback_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE EXECUTE ON FUNCTION public.assert_webhook_source_shipment_sender_v1(UUID, UUID) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.ensure_webhook_source_plugin_binding_v1(UUID) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.apply_mapping_config(JSONB, UUID),
  public.assert_webhook_source_shipment_sender_v1(UUID, UUID)
TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.default_shipment_webhook_intake_mapping_config_v1(),
  public.jsonb_deep_merge(JSONB, JSONB),
  public.normalize_shipment_webhook_mapping_config_v1(TEXT, JSONB)
TO authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.shipment_webhook_mapping_readback_v1(JSONB) TO ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.ensure_webhook_source_plugin_binding_v1(UUID) TO service_role;

-- Extend both sides of the sealed executor receipt by the mapping reader's pure dependencies.
DO $receipt$
DECLARE
  v_seal TEXT;
  v_digest TEXT;
  v_before JSONB;
  v_after JSONB;
  v_current JSONB;
  v_allowed JSONB;
  v_added JSONB;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid = 'public.marketplace_review_readback_state_v1'::regclass)
      IS DISTINCT FROM current_user::regrole::oid THEN
    RAISE EXCEPTION 'Shipment mapping receipt extension requires the existing receipt owner';
  END IF;
  v_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key,value ORDER BY key)::text,'UTF8')),'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Marketplace predecessor receipt integrity mismatch';
  END IF;

  SELECT value INTO STRICT v_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT v_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
    INTO v_current FROM public.ui_rpc_executor_privilege_plan_v1() AS p;
  SELECT jsonb_agg(jsonb_build_object('object_kind','function','object_id',signature::regprocedure::oid,
    'privilege','EXECUTE','column_name',NULL)) INTO v_allowed
  FROM unnest(ARRAY['public.shipment_webhook_mapping_readback_v1(jsonb)',
    'public.normalize_shipment_webhook_mapping_config_v1(text,jsonb)',
    'public.default_shipment_webhook_intake_mapping_config_v1()', 'public.jsonb_deep_merge(jsonb,jsonb)']) signature;
  IF NOT (v_current @> v_after AND v_current @> v_allowed AND (v_after || v_allowed) @> v_current) THEN
    RAISE EXCEPTION 'Unexpected executor privilege plan change for shipment mapping readback';
  END IF;
  SELECT jsonb_agg(entry ORDER BY ordinal) INTO v_added
  FROM jsonb_array_elements(v_current) WITH ORDINALITY AS plan(entry, ordinal)
  WHERE NOT v_after @> jsonb_build_array(entry);

  INSERT INTO public.marketplace_review_readback_state_v1(key,value)
  VALUES ('shipment_mapping_readback_extension_v1', jsonb_build_object(
    'predecessor_seal',v_seal,'plan_before',v_before,'plan_after',v_after,'added',v_added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind',(entry->>'object_id')::oid,
      entry->>'privilege',entry->>'column_name') FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before','plan_after');
  IF (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after')
      IS DISTINCT FROM v_current THEN
    RAISE EXCEPTION 'Shipment mapping executor receipt readback mismatch';
  END IF;
  SELECT encode(sha256(convert_to(jsonb_object_agg(key,value ORDER BY key)::text,'UTF8')),'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

COMMIT;
