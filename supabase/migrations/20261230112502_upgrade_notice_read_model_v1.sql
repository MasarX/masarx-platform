-- Track 2 / PR 2F. Shared upgrade-notice read model for Console V2 and future
-- operator surfaces. The source of truth remains list_upgrade_notices_v1.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE TABLE public.upgrade_notice_remediations (
  organization_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  notice_type text NOT NULL CHECK (notice_type IN ('workflow_runs', 'label_templates')),
  record_id uuid NOT NULL,
  remediation_status text NOT NULL DEFAULT 'open'
    CHECK (remediation_status IN ('open', 'in_progress', 'resolved')),
  acknowledged_at timestamptz,
  acknowledged_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id, notice_type, record_id)
);
COMMENT ON TABLE public.upgrade_notice_remediations IS
  'Per-operator acknowledgement and remediation state for active upgrade notices. Active membership is derived from list_upgrade_notices_v1 and therefore auto-clears when fixed.';
-- The primary key covers tenant-scoped lookups. User deletion needs each FK first.
CREATE INDEX idx_upgrade_notice_remediations__user_id__fk
  ON public.upgrade_notice_remediations (user_id);
CREATE INDEX idx_upgrade_notice_remediations__acknowledged_by__fk
  ON public.upgrade_notice_remediations (acknowledged_by);

-- Only the definer RPCs below may access state after checking the active notices.
ALTER TABLE public.upgrade_notice_remediations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.upgrade_notice_remediations
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
CREATE POLICY upgrade_notice_remediations_internal ON public.upgrade_notice_remediations
  AS RESTRICTIVE FOR ALL TO anon, authenticated, service_role, ui_rpc_executor
  USING (false) WITH CHECK (false);

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'upgrade_notice_remediations', TRUE, TRUE, TRUE,
  'Per-operator remediation state for scoped upgrade notices.');
CREATE TRIGGER trg_upgrade_notice_remediations_set_updated_at BEFORE UPDATE ON public.upgrade_notice_remediations
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
-- Audit only the row written by the upsert, after set_updated_at has run.
CREATE TRIGGER audit_row_change AFTER INSERT OR UPDATE OR DELETE ON public.upgrade_notice_remediations
  FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
CREATE TRIGGER audit_truncate_change AFTER TRUNCATE ON public.upgrade_notice_remediations
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_capture_row_change();

CREATE OR REPLACE FUNCTION public.read_upgrade_notice_dashboard_v1(p_limit integer DEFAULT 50)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user uuid := auth.uid();
  v_org uuid := public.current_user_org_id();
  v_workflows boolean;
  v_labels boolean;
  v_source jsonb;
  v_records jsonb;
BEGIN
  IF v_user IS NULL OR v_org IS NULL THEN
    RETURN jsonb_build_object('total', 0, 'records', '[]'::jsonb);
  END IF;
  v_workflows := COALESCE(public.user_has_capability_v1('workflow_runs.read'), FALSE)
    OR COALESCE(public.user_has_resource_capability_v1('workflow_runs', 'read'), FALSE);
  v_labels := COALESCE(public.user_has_resource_capability_v1('label_template_validation', 'read'), FALSE);
  IF NOT (v_workflows OR v_labels) THEN
    RETURN jsonb_build_object('total', 0, 'records', '[]'::jsonb);
  END IF;

  -- The source owns record visibility. Join only permitted types in source order.
  v_source := public.list_upgrade_notices_v1(p_limit);
  WITH notices AS (
    SELECT kind.priority, kind.notice_type, item.position, item.record,
           CASE WHEN pg_input_is_valid(item.record ->> 'id', 'uuid')
                THEN (item.record ->> 'id')::uuid END AS record_id
    FROM (VALUES (1, 'workflow_runs', v_workflows), (2, 'label_templates', v_labels))
      AS kind(priority, notice_type, allowed)
    CROSS JOIN LATERAL jsonb_array_elements(v_source -> kind.notice_type -> 'records')
      WITH ORDINALITY AS item(record, position)
    WHERE kind.allowed
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'notice_type', n.notice_type,
    'record_id', n.record_id,
    'reason', n.record ->> 'reason',
    'affected_record', n.record,
    'remediation_status', COALESCE(r.remediation_status, 'open'),
    'acknowledged_at', r.acknowledged_at,
    'acknowledged', r.acknowledged_at IS NOT NULL
  ) ORDER BY n.priority, n.position), '[]'::jsonb)
  INTO v_records
  FROM notices n
  LEFT JOIN public.upgrade_notice_remediations r
    ON r.organization_id = v_org AND r.user_id = v_user
   AND r.notice_type = n.notice_type AND r.record_id = n.record_id
  WHERE n.record_id IS NOT NULL;
  RETURN jsonb_build_object('total', jsonb_array_length(v_records), 'records', v_records);
END;
$function$;

CREATE OR REPLACE FUNCTION public.acknowledge_upgrade_notice_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user uuid := auth.uid();
  v_org uuid := public.current_user_org_id();
  v_type text := NULLIF(btrim(p_args ->> 'notice_type'), '');
  v_id uuid;
  v_status text := COALESCE(NULLIF(btrim(p_args ->> 'remediation_status'), ''), 'in_progress');
  v_can_read boolean;
BEGIN
  IF v_user IS NULL OR v_org IS NULL THEN RAISE EXCEPTION 'authenticated operator required'; END IF;
  IF v_type NOT IN ('workflow_runs', 'label_templates') OR NOT pg_input_is_valid(p_args ->> 'record_id', 'uuid') THEN
    RAISE EXCEPTION 'notice_type and record_id are required';
  END IF;
  IF v_status NOT IN ('open', 'in_progress', 'resolved') THEN RAISE EXCEPTION 'invalid remediation_status'; END IF;
  v_id := (p_args ->> 'record_id')::uuid;
  v_can_read := CASE v_type
    WHEN 'workflow_runs' THEN COALESCE(public.user_has_capability_v1('workflow_runs.read'), FALSE)
      OR COALESCE(public.user_has_resource_capability_v1('workflow_runs', 'read'), FALSE)
    ELSE COALESCE(public.user_has_resource_capability_v1('label_template_validation', 'read'), FALSE)
  END;
  IF NOT v_can_read THEN RAISE EXCEPTION 'upgrade notice read capability required'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(COALESCE(public.list_upgrade_notices_v1(100) -> v_type -> 'records', '[]'::jsonb)) r
     WHERE r ->> 'id' = v_id::text
  ) THEN RAISE EXCEPTION 'upgrade notice is unavailable in the current scope'; END IF;
  INSERT INTO public.upgrade_notice_remediations AS u (organization_id, user_id, notice_type, record_id, remediation_status, acknowledged_at, acknowledged_by)
  VALUES (v_org, v_user, v_type, v_id, v_status, CASE WHEN v_status = 'open' THEN NULL ELSE now() END,
          CASE WHEN v_status = 'open' THEN NULL ELSE v_user END)
  ON CONFLICT (organization_id, user_id, notice_type, record_id) DO UPDATE SET
    remediation_status = EXCLUDED.remediation_status,
    acknowledged_at = EXCLUDED.acknowledged_at,
    acknowledged_by = EXCLUDED.acknowledged_by;
  RETURN jsonb_build_object('ok', true, 'notice_type', v_type, 'record_id', v_id, 'remediation_status', v_status);
END;
$function$;

REVOKE ALL ON FUNCTION public.read_upgrade_notice_dashboard_v1(integer), public.acknowledge_upgrade_notice_v1(jsonb) FROM PUBLIC, anon, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.read_upgrade_notice_dashboard_v1(integer), public.acknowledge_upgrade_notice_v1(jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION api.read_upgrade_notice_dashboard_v1(p_args jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $wrapper$ SELECT public.read_upgrade_notice_dashboard_v1(LEAST(GREATEST(COALESCE((p_args ->> 'limit')::integer, 50), 1), 100)); $wrapper$;
CREATE OR REPLACE FUNCTION api.acknowledge_upgrade_notice_v1(p_args jsonb)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path TO public, extensions, pg_temp
AS $wrapper$ SELECT public.acknowledge_upgrade_notice_v1(p_args); $wrapper$;
REVOKE ALL ON FUNCTION api.read_upgrade_notice_dashboard_v1(jsonb), api.acknowledge_upgrade_notice_v1(jsonb) FROM PUBLIC, anon, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION api.read_upgrade_notice_dashboard_v1(jsonb), api.acknowledge_upgrade_notice_v1(jsonb) TO authenticated, service_role;
COMMENT ON FUNCTION api.read_upgrade_notice_dashboard_v1(jsonb) IS 'Scoped shared upgrade-notice read model with affected-record drill-down and per-operator remediation state.';
COMMENT ON FUNCTION api.acknowledge_upgrade_notice_v1(jsonb) IS 'Capability-gated, idempotent upgrade-notice acknowledgement and remediation status update.';
COMMIT;
