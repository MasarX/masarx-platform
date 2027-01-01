-- AUD-04: structured audit capture for high-risk domain mutations and data access.
--
-- The existing audit_events ledger is the single sink. These triggers sit below the
-- canonical RPCs, so Console, Portal, FieldOps, imports and service workers share
-- the same tenant, actor, redaction and correlation-id behavior.
BEGIN;
SELECT pg_advisory_lock(hashtext('20261230102104_domain_write_audit_v1'));
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE OR REPLACE FUNCTION public.audit_sensitive_access_v1(
  p_action TEXT,
  p_resource_type TEXT,
  p_resource_id TEXT DEFAULT NULL,
  p_metadata JSONB DEFAULT '{}'::jsonb,
  p_organization_id UUID DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := p_organization_id;
  v_actor UUID := auth.uid();
BEGIN
  IF v_actor IS NULL AND public.request_role_is_service_v1() THEN
    BEGIN
      v_actor := NULLIF(p_metadata->>'actor_user_id', '')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'Sensitive access audit actor is invalid' USING ERRCODE = '42501';
    END;
  END IF;
  IF p_action NOT IN ('security.sensitive_downloaded', 'security.sensitive_exported') THEN
    RAISE EXCEPTION 'Unsupported sensitive access audit action' USING ERRCODE = '22023';
  END IF;
  IF p_resource_type IS NULL OR p_resource_type !~ '^[a-z][a-z0-9_]*$' THEN
    RAISE EXCEPTION 'Sensitive access resource type is invalid' USING ERRCODE = '22023';
  END IF;
  IF v_actor IS NULL AND NOT public.request_role_is_service_v1() THEN
    RAISE EXCEPTION 'Sensitive access audit requires an authenticated actor' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'Sensitive access audit requires explicit tenant scope' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS NOT NULL THEN
    IF auth.uid() IS NOT NULL AND NOT public.is_platform_user()
       AND v_org IS DISTINCT FROM public.current_user_org_id() THEN
      RAISE EXCEPTION 'Sensitive access audit belongs to another organization' USING ERRCODE = '42501';
    ELSIF auth.uid() IS NULL AND public.request_role_is_service_v1()
      AND NOT EXISTS (
        SELECT 1 FROM public.users u
        WHERE u.id = v_actor
          AND (u.access_scope_type = 'platform' OR u.organization_id = v_org)
      ) THEN
      RAISE EXCEPTION 'Sensitive access audit actor belongs to another organization' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN public.audit_append_v1(
    v_org,
    p_action,
    'success',
    p_resource_type,
    p_resource_id,
    NULL,
    NULL,
    public.audit_scrub_v1(COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object(
      'correlation_id', public.current_correlation_id(),
      'access_kind', CASE WHEN p_action = 'security.sensitive_downloaded' THEN 'download' ELSE 'export' END
    )),
    NULL,
    v_actor
  );
END;
$function$;
COMMENT ON FUNCTION public.audit_sensitive_access_v1(TEXT, TEXT, TEXT, JSONB, UUID) IS
  'Canonical audit boundary for sensitive exports and downloads. Persists identifiers and correlation metadata, never file contents or URLs.';
REVOKE ALL ON FUNCTION public.audit_sensitive_access_v1(TEXT, TEXT, TEXT, JSONB, UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.audit_sensitive_access_v1(TEXT, TEXT, TEXT, JSONB, UUID)
  TO service_role;

CREATE OR REPLACE FUNCTION api.audit_sensitive_access_v1(
  p_action TEXT,
  p_resource_type TEXT,
  p_resource_id TEXT DEFAULT NULL,
  p_metadata JSONB DEFAULT '{}'::jsonb,
  p_organization_id UUID DEFAULT NULL
)
RETURNS UUID
LANGUAGE sql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT public.audit_sensitive_access_v1(p_action, p_resource_type, p_resource_id, p_metadata, p_organization_id);
$function$;
REVOKE ALL ON FUNCTION api.audit_sensitive_access_v1(TEXT, TEXT, TEXT, JSONB, UUID)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.audit_sensitive_access_v1(TEXT, TEXT, TEXT, JSONB, UUID)
  TO service_role;

-- A caller can start at any cursor. Summarize the first page once and also
-- audit every continuation that returns data, before releasing the page.
CREATE FUNCTION public.audit_tenant_export_page_v1(
  p_organization_id UUID, p_dataset TEXT, p_first_page BOOLEAN, p_page_size INTEGER,
  p_row_count INTEGER, p_extra JSONB DEFAULT '{}'::jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_sequence JSONB := '{}'::jsonb;
BEGIN
  IF p_first_page IS NULL OR p_page_size IS NULL OR p_page_size < 1
     OR p_row_count IS NULL OR p_row_count < 0 THEN
    RAISE EXCEPTION 'Invalid export page counts' USING ERRCODE = '22023';
  END IF;
  IF NOT p_first_page AND p_row_count = 0 THEN RETURN; END IF;

  -- Only the server's sequence can be shared between the two ledgers.
  IF p_extra->>'export_sequence' IS NOT NULL THEN
    IF jsonb_typeof(p_extra->'export_sequence') <> 'number' OR p_extra->>'export_sequence' !~ '^-?[0-9]+$' THEN
      RAISE EXCEPTION 'Invalid export sequence' USING ERRCODE = '22023';
    END IF;
    v_sequence := jsonb_build_object('export_sequence', (p_extra->>'export_sequence')::bigint);
  END IF;
  IF p_first_page THEN
    IF p_extra->>'manifest_version' !~ '^[1-9][0-9]*$'
       OR p_extra->>'manifest_checksum' !~ '^[0-9a-fA-F]{64}$'
       OR p_extra->>'page_checksum' !~ '^[0-9a-fA-F]{64}$' THEN
      RAISE EXCEPTION 'Invalid export manifest metadata' USING ERRCODE = '22023';
    END IF;
    PERFORM public.log_decision(p_organization_id, 'tenant_export', 'organization', p_organization_id,
      p_dataset, 'exported', 'tenant_export_page_v1', public.current_correlation_id(),
      jsonb_strip_nulls(jsonb_build_object('actor_user_id', auth.uid(),
        'manifest_version', (p_extra->>'manifest_version')::integer,
        'manifest_checksum', p_extra->>'manifest_checksum', 'page_checksum', p_extra->>'page_checksum')) || v_sequence);
  END IF;
  PERFORM public.audit_sensitive_access_v1('security.sensitive_exported', 'tenant_dataset', p_dataset,
    jsonb_build_object('dataset', p_dataset, 'page_size', p_page_size,
      'row_count', p_row_count, 'first_page', p_first_page) || v_sequence, p_organization_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.audit_tenant_export_page_v1(UUID, TEXT, BOOLEAN, INTEGER, INTEGER, JSONB)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.tenant_export_page_v1(
  p_dataset TEXT, p_after UUID DEFAULT NULL, p_limit INTEGER DEFAULT 500
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, pg_temp
AS $function$
DECLARE
  v_org UUID := public.assert_own_tenant_v1('organizations.write');
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 500), 1), 1000);
  v_rows JSONB;
  v_count INTEGER;
  v_last UUID;
BEGIN
  SELECT COALESCE(jsonb_agg(r.row_data ORDER BY r.id), '[]'::jsonb), count(*), (array_agg(r.id ORDER BY r.id DESC))[1]
    INTO v_rows, v_count, v_last
    FROM public.tenant_export_rows_v1(v_org, p_dataset, p_after, v_limit) r;
  PERFORM public.audit_tenant_export_page_v1(v_org, p_dataset, p_after IS NULL, v_limit, v_count);
  RETURN jsonb_build_object('rows', v_rows, 'next', CASE WHEN v_count = v_limit THEN v_last END);
END;
$function$;
REVOKE ALL ON FUNCTION public.tenant_export_page_v1(TEXT, UUID, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_export_page_v1(TEXT, UUID, INTEGER) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.audit_domain_write_capture_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  -- Cloned row triggers see the leaf partition name. Pass the parent on partitioned tables.
  v_table TEXT := COALESCE(TG_ARGV[0], TG_TABLE_NAME);
  v_old JSONB := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  v_new JSONB := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  v_row JSONB := COALESCE(v_new, v_old);
  v_org UUID := NULLIF(v_row->>'organization_id', '')::uuid;
  v_action TEXT;
  v_full_action TEXT;
  v_resource_type TEXT;
  v_outcome TEXT := 'success';
  v_changes JSONB := '{}'::jsonb;
  v_metadata JSONB := jsonb_build_object(
    'table_name', v_table,
    'operation', TG_OP,
    'correlation_id', public.current_correlation_id()
  );
BEGIN
  IF v_table = 'shipments' THEN
    IF TG_OP = 'UPDATE' AND (OLD.cod_amount, OLD.cod_currency) IS DISTINCT FROM (NEW.cod_amount, NEW.cod_currency) THEN
      v_action := 'cod_adjusted';
      v_resource_type := 'shipment';
      v_changes := jsonb_build_object('cod_amount', jsonb_build_object('from', OLD.cod_amount, 'to', NEW.cod_amount),
        'cod_currency', jsonb_build_object('from', OLD.cod_currency, 'to', NEW.cod_currency));
    ELSIF TG_OP = 'UPDATE' AND OLD.status IS DISTINCT FROM NEW.status THEN
      v_action := 'shipment_status_overridden';
      v_resource_type := 'shipment';
      v_changes := jsonb_build_object('status', jsonb_build_object('from', OLD.status, 'to', NEW.status));
    END IF;
  ELSIF v_table = 'shipment_actions' THEN
    v_resource_type := 'shipment';
    IF lower(COALESCE(v_row->>'action_type', '')) IN ('cod_update', 'cod_adjustment', 'cod_override') THEN
      v_action := 'cod_adjusted';
    ELSIF lower(COALESCE(v_row->>'action_type', '')) ~ '(pod|proof|signature|photo|handover)' THEN
      v_action := 'shipment_pod_changed';
    ELSIF lower(COALESCE(v_row->>'action_type', '')) IN ('status_override', 'status_overridden') THEN
      v_action := 'shipment_status_overridden';
    END IF;
    v_changes := jsonb_build_object('action_type', v_row->'action_type', 'canonical_status', v_row->'canonical_status');
  ELSIF v_table IN ('settlement_batches', 'settlement_events') THEN
    v_action := 'settlement_adjusted';
    v_resource_type := CASE WHEN v_table = 'settlement_batches' THEN 'settlement_batch' ELSE 'settlement_event' END;
    v_changes := jsonb_build_object('status', v_row->'status', 'event_type', v_row->'event_type', 'to_status', v_row->'to_status');
  ELSIF v_table = 'finance_events' THEN
    v_action := CASE WHEN lower(COALESCE(v_row->>'event_type', '')) LIKE '%cod%' THEN 'cod_adjusted' ELSE 'settlement_adjusted' END;
    v_resource_type := 'finance_event';
    v_changes := jsonb_build_object('event_type', v_row->'event_type', 'amount', v_row->'amount', 'currency', v_row->'currency');
  ELSIF v_table = 'tasks' THEN
    v_resource_type := 'task';
    IF TG_OP = 'UPDATE' AND OLD.assigned_to IS DISTINCT FROM NEW.assigned_to THEN
      v_action := 'task_reassigned';
      v_changes := jsonb_build_object('assigned_to', jsonb_build_object('from', OLD.assigned_to, 'to', NEW.assigned_to));
    ELSIF TG_OP = 'UPDATE' AND (OLD.status IS DISTINCT FROM NEW.status OR OLD.status_reason IS DISTINCT FROM NEW.status_reason) THEN
      v_action := 'task_overridden';
      v_changes := jsonb_build_object('status', jsonb_build_object('from', OLD.status, 'to', NEW.status),
        'status_reason', jsonb_build_object('from', OLD.status_reason, 'to', NEW.status_reason));
    END IF;
  ELSIF v_table = 'route_run_assignments' THEN
    v_action := 'task_reassigned';
    v_resource_type := 'route_run_assignment';
    v_changes := jsonb_build_object('driver_user_id', jsonb_build_object('from', v_old->'driver_user_id', 'to', v_new->'driver_user_id'),
      'assignment_status', jsonb_build_object('from', v_old->'assignment_status', 'to', v_new->'assignment_status'));
  ELSIF v_table = 'fieldops_reassignment_requests' THEN
    v_action := 'task_reassigned';
    v_resource_type := 'reassignment_request';
    v_changes := jsonb_build_object('target_driver_user_id', v_row->'target_driver_user_id', 'completed_event_id', v_row->'completed_event_id');
  ELSIF v_table = 'tabular_import_runs' THEN
    IF TG_OP = 'UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status THEN
      IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
    END IF;
    v_action := 'import_lifecycle_outcome';
    v_resource_type := 'import_run';
    v_outcome := CASE WHEN lower(COALESCE(v_row->>'status', '')) IN ('failed', 'canceled') THEN 'failure' ELSE 'success' END;
    v_changes := jsonb_build_object('status', jsonb_build_object('from', v_old->'status', 'to', v_new->'status'),
      'created_count', v_row->'created_count', 'updated_count', v_row->'updated_count', 'failed_count', v_row->'failed_count');
  ELSIF v_table = 'artifact_links' AND lower(COALESCE(v_row->>'relation_type', '')) ~ '(pod|proof|signature|photo|export)' THEN
    v_action := 'shipment_pod_changed';
    v_resource_type := 'artifact_link';
    v_changes := jsonb_build_object('relation_type', v_row->'relation_type', 'artifact_id', v_row->'artifact_id');
  ELSIF v_table = 'contactless_pod_submissions' THEN
    v_action := 'shipment_pod_changed';
    v_resource_type := 'pod_submission';
    v_changes := jsonb_build_object('submitted_at', v_row->'submitted_at', 'signature_artifact_id', v_row->'signature_artifact_id');
  ELSIF v_table = 'route_stops' AND TG_OP = 'UPDATE'
    AND (v_old->'metadata'->'proof' IS DISTINCT FROM v_new->'metadata'->'proof'
      OR v_old->'metadata'->'last_proof' IS DISTINCT FROM v_new->'metadata'->'last_proof') THEN
    v_action := 'shipment_pod_changed';
    v_resource_type := 'route_stop';
    v_changes := jsonb_build_object('proof', jsonb_build_object('changed', true));
  ELSIF v_table = 'label_artifacts' AND TG_OP = 'UPDATE' AND v_old->'print_count' IS DISTINCT FROM v_new->'print_count' THEN
    v_action := 'sensitive_downloaded';
    v_resource_type := 'label_artifact';
    v_changes := jsonb_build_object('print_count', jsonb_build_object('from', OLD.print_count, 'to', NEW.print_count));
  END IF;

  IF v_action IS NULL THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;
  v_full_action := CASE WHEN v_action = 'sensitive_downloaded' THEN 'security.sensitive_downloaded'
    ELSE 'operations.' || v_action END;
  PERFORM public.audit_append_v1(v_org, v_full_action, v_outcome, v_resource_type,
    v_row->>'id', NULL, v_changes, v_metadata, NULL, NULL);
  IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$function$;
COMMENT ON FUNCTION public.audit_domain_write_capture_v1() IS
  'Captures high-risk shipment, POD, COD, settlement, task and import outcomes into audit_events with correlation metadata.';
REVOKE ALL ON FUNCTION public.audit_domain_write_capture_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER audit_domain_shipments
  AFTER UPDATE OF status, cod_amount, cod_currency ON public.shipments
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1('shipments');
CREATE TRIGGER audit_domain_shipment_actions
  AFTER INSERT OR UPDATE OF action_type, canonical_status, action_data ON public.shipment_actions
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1();
CREATE TRIGGER audit_domain_settlement_batches
  AFTER INSERT OR UPDATE OF status, metadata ON public.settlement_batches
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1();
CREATE TRIGGER audit_domain_settlement_events
  AFTER INSERT ON public.settlement_events
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1();
CREATE TRIGGER audit_domain_finance_events
  AFTER INSERT ON public.finance_events
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1('finance_events');
CREATE TRIGGER audit_domain_tasks
  AFTER UPDATE OF assigned_to, status, status_reason ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1();
CREATE TRIGGER audit_domain_route_assignments
  AFTER INSERT OR UPDATE OF assignment_status, driver_user_id, vehicle_id ON public.route_run_assignments
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1();
CREATE TRIGGER audit_domain_reassignment_requests
  AFTER INSERT OR UPDATE OF target_driver_user_id, completed_event_id ON public.fieldops_reassignment_requests
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1();
CREATE TRIGGER audit_domain_import_runs
  AFTER UPDATE OF status, created_count, updated_count, failed_count ON public.tabular_import_runs
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1();
CREATE TRIGGER audit_domain_artifact_links
  AFTER INSERT ON public.artifact_links
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1();
CREATE TRIGGER audit_domain_pod_submissions
  AFTER UPDATE OF submitted_at, signature_artifact_id ON public.contactless_pod_submissions
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1();
CREATE TRIGGER audit_domain_route_stop_pod
  AFTER UPDATE OF metadata ON public.route_stops
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1();
CREATE TRIGGER audit_domain_label_downloads
  AFTER UPDATE OF print_count ON public.label_artifacts
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1();

-- POD downloads are reads, so they need an explicit call at the canonical RPC boundary.
CREATE OR REPLACE FUNCTION public.ui_get_shipment_pod_asset_download_v1(
  p_shipment_id UUID, p_artifact_id UUID
)
RETURNS TABLE (storage_bucket TEXT, storage_key TEXT, file_name TEXT, mime_type TEXT, asset_kind TEXT)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp SET row_security = on
AS $function$
DECLARE
  v_shipment JSONB := NULL;
  v_shipment_org UUID := NULL;
BEGIN
  IF p_shipment_id IS NULL OR p_artifact_id IS NULL THEN
    RAISE EXCEPTION 'ui_get_shipment_pod_asset_download_v1 requires shipment_id and artifact_id';
  END IF;

  v_shipment := public.ui_get_resource_v1('shipments', p_shipment_id);
  IF v_shipment IS NULL THEN
    RAISE EXCEPTION 'ui_get_shipment_pod_asset_download_v1 artifact % is not available for shipment %', p_artifact_id, p_shipment_id
      USING ERRCODE = 'P0002';
  END IF;
  v_shipment_org := (v_shipment->>'organization_id')::uuid;

  RETURN QUERY
  SELECT a.storage_bucket, a.storage_key, assets.file_name, assets.mime_type, assets.asset_kind
    FROM public.ui_list_shipment_pod_assets_v1(p_shipment_id) assets
    JOIN public.artifacts a ON a.id = assets.artifact_id AND a.organization_id = v_shipment_org
   WHERE assets.artifact_id = p_artifact_id LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ui_get_shipment_pod_asset_download_v1 artifact % is not available for shipment %', p_artifact_id, p_shipment_id
      USING ERRCODE = 'P0002';
  END IF;
  PERFORM public.audit_sensitive_access_v1('security.sensitive_downloaded', 'pod_artifact', p_artifact_id::text,
    jsonb_build_object('shipment_id', p_shipment_id), v_shipment_org);
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_get_shipment_pod_asset_download_v1(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_get_shipment_pod_asset_download_v1(UUID, UUID) TO authenticated, service_role;

-- PostgREST runs STABLE RPCs read-only even on POST. The audit insert needs a writable transaction.
ALTER FUNCTION api.ui_get_shipment_pod_asset_download_v1(UUID, UUID) VOLATILE;

SELECT pg_advisory_unlock(hashtext('20261230102104_domain_write_audit_v1'));
COMMIT;
