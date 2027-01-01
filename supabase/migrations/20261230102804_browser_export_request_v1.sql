-- AUD-04. Only the request can be witnessed for a file assembled on the device.
-- The browser already holds the rows. This RPC does not authorize reads or accept
-- their contents, identifiers, file names, filters, actor or tenant.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION api.request_browser_export_v1(p_kind text)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_org uuid := public.current_user_org_id();
  v_scope text := public.current_user_scope_type();
  v_client uuid := public.current_user_client_id();
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR v_scope IS NULL
     OR auth.uid() IS DISTINCT FROM public.signed_in_person_v1() THEN
    RAISE EXCEPTION 'Active user required' USING ERRCODE = '42501';
  END IF;
  IF v_scope IN ('client', 'sender') AND NOT EXISTS (
    SELECT 1 FROM public.clients c
    WHERE c.id = v_client AND c.organization_id = v_org AND c.status = 'active'
  ) THEN
    RAISE EXCEPTION 'Active client required' USING ERRCODE = '42501';
  END IF;

  IF v_scope = 'sender' AND NOT EXISTS (
    SELECT 1 FROM public.senders s WHERE s.id = public.current_user_sender_id()
      AND s.client_id = v_client AND s.status = 'active'
  ) THEN
    RAISE EXCEPTION 'Active sender required' USING ERRCODE = '42501';
  END IF;

  IF p_kind IS NULL OR p_kind NOT IN (
    'table_visible_csv', 'table_selected_csv', 'table_excel', 'table_metrics_csv',
    'ledger_csv', 'records_csv', 'import_errors_csv', 'import_excluded_csv',
    'mapping_configs_json', 'mapping_report_json', 'workflow_logs_json'
  ) THEN
    RAISE EXCEPTION 'Invalid browser export kind' USING ERRCODE = '22023';
  END IF;

  RETURN public.audit_sensitive_access_v1(
    'security.sensitive_exported', 'browser_export_request', NULL,
    jsonb_strip_nulls(jsonb_build_object(
      'phase', 'requested', 'export_kind', p_kind, 'client_id', v_client
    )), v_org
  ) IS NOT NULL;
END;
$function$;
COMMENT ON FUNCTION api.request_browser_export_v1(text) IS
  'Acknowledges a recorded browser export request only. No assertion about file delivery.';
REVOKE ALL ON FUNCTION api.request_browser_export_v1(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.request_browser_export_v1(text) TO authenticated;

COMMIT;
