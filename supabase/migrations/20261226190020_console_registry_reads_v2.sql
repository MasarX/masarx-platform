-- Three lists the Console already opens, made to answer properly.
--
-- mis_sort_exceptions, wrong_zone_exceptions   gain tracking_number, shown and filterable, read through a view
--                                              that joins the shipment. Updates still target the table.
-- token_rotation_requests                      returns only webhook token changes. It read every domain event
--                                              of the organization and left the narrowing to the screen.
--
-- Effective grants: SELECT on public.console_mis_sort_exceptions_read_v1 to ui_rpc_executor, and nothing for
-- PUBLIC, anon or authenticated. The view runs with the caller's rights, so the row rules of both tables apply:
-- the tracking number is empty where the caller may not read the shipment. No policy or capability changes.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE VIEW public.console_mis_sort_exceptions_read_v1 WITH (security_invoker = true) AS
SELECT m.id, m.organization_id, m.shipment_id, m.shipment_client_id, s.tracking_number, m.basket_item_id, m.basket_id,
  m.exception_reason, m.actual_zone_id, m.expected_zone_id, m.actual_sort_branch_id, m.expected_sort_branch_id,
  m.actual_sort_service_key, m.expected_sort_service_key, m.actual_sort_route_key, m.expected_sort_route_key,
  m.actual_sort_priority_key, m.expected_sort_priority_key, m.detected_at, m.updated_at
FROM public.mis_sort_exceptions m
LEFT JOIN public.shipments s ON s.id = m.shipment_id AND s.client_id = m.shipment_client_id;
COMMENT ON VIEW public.console_mis_sort_exceptions_read_v1 IS
  'Wrong-basket parcels with the tracking number of the shipment, for ui_read_registry.';
REVOKE ALL ON TABLE public.console_mis_sort_exceptions_read_v1 FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT SELECT ON TABLE public.console_mis_sort_exceptions_read_v1 TO ui_rpc_executor;

DO $registry$
DECLARE
  v_changes CONSTANT jsonb := $json${
    "mis_sort_exceptions": {"read_relation": "public.console_mis_sort_exceptions_read_v1"},
    "wrong_zone_exceptions": {"read_relation": "public.console_mis_sort_exceptions_read_v1"},
    "token_rotation_requests": {"base_filter": {"op": "and", "rules": [
      {"op": "eq", "key": "event_type", "value": "webhook_source.token_rotated"}]}}
  }$json$::jsonb;
  v_column CONSTANT jsonb := $json${"key": "tracking_number", "label": "Tracking number", "label_ar": "رقم التتبّع",
    "mono": true, "edit_mode": "none", "render_type": "text", "detail_section": "Shipment",
    "import": {"aliases": [], "enabled": false, "identity": false, "required": false, "coercions": ["trim", "null"]}}$json$::jsonb;
  v_filter CONSTANT jsonb := '{"key": "tracking_number", "op": "ilike", "column": "tracking_number"}'::jsonb;
  v_setting record;
  v_value jsonb;
BEGIN
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
     WHERE s.category = 'ui_read_registry' AND jsonb_typeof(sv.value->'resources') = 'array'
       AND jsonb_array_length(sv.value->'resources') > 0
     ORDER BY s.scope_type, s.scope_id
  LOOP
    SELECT jsonb_set(v_setting.value, '{resources}', jsonb_agg(
      CASE
        WHEN resource->>'key' IN ('mis_sort_exceptions', 'wrong_zone_exceptions')
          AND resource->>'relation' = 'public.mis_sort_exceptions'
          AND NOT COALESCE(resource->'select', '[]'::jsonb) @> '["tracking_number"]'::jsonb
        THEN resource || (v_changes->(resource->>'key')) || jsonb_build_object(
          'select', (resource->'select') || '["tracking_number"]'::jsonb,
          'columns', jsonb_build_array(v_column) || COALESCE(resource->'columns', '[]'::jsonb),
          'filters', COALESCE(resource->'filters', '[]'::jsonb) || jsonb_build_array(v_filter))
        WHEN resource->>'key' = 'token_rotation_requests' AND resource->>'relation' = 'public.domain_events'
        THEN resource || (v_changes->(resource->>'key'))
        ELSE resource
      END ORDER BY ordinal))
      INTO v_value
      FROM jsonb_array_elements(v_setting.value->'resources') WITH ORDINALITY AS items(resource, ordinal);

    IF v_value IS DISTINCT FROM v_setting.value THEN
      PERFORM public.upsert_settings_value_v1('ui_read_registry', v_setting.scope_type, v_setting.scope_id, v_value,
        'migration:20261226190020_console_registry_reads_v2.sql', v_setting.schema_version,
        'Tracking numbers on wrong-basket parcels, only token changes as token changes');
    END IF;
  END LOOP;
END;
$registry$;

DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';

-- Record the SELECT grant in the sealed privilege receipt, and stop on any other change.
DO $receipt$
DECLARE
  v_seal text;
  v_digest text;
  v_before jsonb;
  v_after jsonb;
  v_added jsonb;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  v_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_digest IS NULL OR v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Privilege receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT v_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT v_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';

  v_added := jsonb_build_array(jsonb_build_object('object_kind', 'relation',
    'object_id', 'public.console_mis_sort_exceptions_read_v1'::regclass::oid, 'privilege', 'SELECT', 'column_name', NULL));

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('console_registry_reads_v2', jsonb_build_object('predecessor_seal', v_seal,
    'plan_before', v_before, 'plan_after', v_after, 'added', v_added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');

  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for the console reads';
  END IF;

  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

COMMIT;
