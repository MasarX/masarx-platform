BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE FUNCTION public.assert_shipment_import_create_permission_v1(p_resource_key TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF p_resource_key = 'shipments' THEN
    -- Use the same actor-scope capability as ui_create_shipment_v1.
    PERFORM public.assert_capability_v1(
      'shipments.write', public.current_user_scope_type(), public.current_user_scope_id()
    );
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.assert_shipment_import_create_permission_v1(TEXT)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.assert_shipment_import_create_permission_v1(TEXT) TO postgres;

DO $migration$
DECLARE
  v_signature REGPROCEDURE;
  v_resource_key TEXT;
  v_definition TEXT;
  v_gate_position INT;
  v_gate CONSTANT TEXT := E'  v_capability := COALESCE(\n';
BEGIN
  FOR v_signature, v_resource_key IN
    SELECT * FROM (VALUES
      ('public.ui_tabular_import_profiles_v1(text)'::regprocedure, 'v_resource_key'),
      ('public.ui_tabular_import_profiles_v1(text,jsonb)'::regprocedure, 'v_resource_key'),
      ('public.tabular_import_prepare_base_v1(jsonb)'::regprocedure, 'v_resource_key'),
      ('public.ui_start_tabular_import_run_v1(uuid,jsonb)'::regprocedure, 'v_run.resource_key')
    ) AS targets(signature, resource_key)
  LOOP
    v_definition := pg_get_functiondef(v_signature);
    v_gate_position := strpos(v_definition, v_gate);
    IF v_gate_position = 0 OR strpos(substring(v_definition FROM v_gate_position + length(v_gate)), v_gate) > 0 THEN
      RAISE EXCEPTION 'Expected one import capability gate in %', v_signature;
    END IF;

    EXECUTE replace(v_definition, v_gate, format(
      E'  PERFORM public.assert_shipment_import_create_permission_v1(%s);\n\n%s', v_resource_key, v_gate
    ));
  END LOOP;
END;
$migration$;

REVOKE ALL ON FUNCTION public.ui_tabular_import_profiles_v1(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ui_tabular_import_profiles_v1(TEXT) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.ui_tabular_import_profiles_v1(TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ui_tabular_import_profiles_v1(TEXT, JSONB) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.tabular_import_prepare_base_v1(JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tabular_import_prepare_base_v1(JSONB) TO service_role;
REVOKE ALL ON FUNCTION public.ui_start_tabular_import_run_v1(UUID, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ui_start_tabular_import_run_v1(UUID, JSONB) TO authenticated, service_role;

COMMIT;
