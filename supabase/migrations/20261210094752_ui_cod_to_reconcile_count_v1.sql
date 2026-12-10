BEGIN;
SET LOCAL lock_timeout = '10s';

-- Keep the COD list's existing row source and projection. The filter can
-- reuse its payment status without exposing another payment detail.
CREATE OR REPLACE VIEW public.console_cod_entries_read_v1
WITH (security_invoker = true) AS
SELECT
  entry.id,
  entry.organization_id,
  entry.subject_type,
  entry.subject_id,
  entry.shipment_id,
  entry.currency,
  entry.collected_at,
  entry.created_at,
  public.console_v2_project_json_v1(entry.metadata, '{
    "tracking":true,"expected":true,"collected":true,"remitted":true,"status":true,
    "driver":true,"discrepancy":true,"settlement_context_ready":true,
    "branch_id":true,"driver_user_id":true
  }'::jsonb) AS metadata,
  entry.metadata->>'status' IN ('collected', 'shortfall') AS needs_reconciliation
FROM public.cod_entries AS entry;

DO $registry$
DECLARE
  v_registry RECORD;
  v_next JSONB;
BEGIN
  SELECT s.scope_type, sv.value, sv.schema_version INTO STRICT v_registry
  FROM public.settings s
  JOIN public.settings_versions sv
    ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
  WHERE s.category = 'ui_read_registry'
    AND s.scope_type = public.get_root_scope_type_key_v1() AND s.scope_id IS NULL
  FOR UPDATE OF s;

  IF (SELECT count(*) FROM jsonb_array_elements(v_registry.value->'resources') AS resource
      WHERE resource->>'key' = 'cod_entries'
        AND resource->>'read_relation' = 'public.console_cod_entries_read_v1'
        AND resource->>'capability_read' = 'cod.read') <> 1 THEN
    RAISE EXCEPTION 'COD count requires the canonical COD read resource';
  END IF;

  SELECT jsonb_set(v_registry.value, '{resources}', jsonb_agg(
    CASE WHEN resource->>'key' = 'cod_entries' THEN resource || jsonb_build_object(
      'select', resource->'select' || '["needs_reconciliation"]'::jsonb,
      'filters', resource->'filters' || '[{"key":"needs_reconciliation","column":"needs_reconciliation","op":"eq"}]'::jsonb
    ) ELSE resource END ORDER BY ordinal
  )) INTO v_next
  FROM jsonb_array_elements(v_registry.value->'resources') WITH ORDINALITY AS entries(resource, ordinal);

  PERFORM public.upsert_settings_value_v1(
    'ui_read_registry', v_registry.scope_type, NULL, v_next,
    'migration:20261210094752_ui_cod_to_reconcile_count_v1.sql', v_registry.schema_version,
    'Add the COD reconciliation work filter to the existing scoped list'
  );
END;
$registry$;

CREATE FUNCTION api.ui_cod_to_reconcile_count_v1()
RETURNS BIGINT
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
AS $count$
  SELECT (public.ui_resource_metrics_v1(
    'cod_entries', '{"needs_reconciliation":true}'::jsonb, ARRAY[NULL]::text[]
  )->>'total')::bigint;
$count$;

REVOKE ALL ON FUNCTION api.ui_cod_to_reconcile_count_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION api.ui_cod_to_reconcile_count_v1() TO authenticated, service_role;

COMMENT ON FUNCTION api.ui_cod_to_reconcile_count_v1() IS
  'Exact count of collected or shortfall COD entries visible to the caller of the COD list.';

COMMIT;
