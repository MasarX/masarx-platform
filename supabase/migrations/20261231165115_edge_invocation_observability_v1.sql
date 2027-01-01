-- No arbitrary attributes or request data. Unattributed requests are service-only.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(hashtext('20261231165115_edge_invocation_observability_v1'));

CREATE TABLE public.edge_invocation_metrics (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID REFERENCES public.organizations(id),
  service TEXT NOT NULL CHECK (service ~ '^[a-zA-Z][a-zA-Z0-9_.-]{0,119}$'),
  operation TEXT NOT NULL CHECK (operation ~ '^[A-Z]{1,16}$'),
  duration_ms INTEGER NOT NULL CHECK (duration_ms BETWEEN 0 AND 86400000),
  status_code INTEGER NOT NULL CHECK (status_code BETWEEN 100 AND 599),
  outcome TEXT GENERATED ALWAYS AS (CASE WHEN status_code >= 400 THEN 'error' ELSE 'ok' END) STORED,
  trace_id TEXT NOT NULL CHECK (trace_id ~ '^[0-9a-f]{32}$' AND trace_id <> repeat('0',32)),
  correlation_id UUID NOT NULL,
  sampled BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX edge_invocation_metrics_org_time_idx ON public.edge_invocation_metrics (organization_id, created_at DESC);
CREATE INDEX edge_invocation_metrics_service_time_idx ON public.edge_invocation_metrics (service, created_at DESC);
CREATE INDEX edge_invocation_metrics_trace_idx ON public.edge_invocation_metrics (trace_id);
ALTER TABLE public.edge_invocation_metrics ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.edge_invocation_metrics FROM PUBLIC, anon, authenticated, ui_rpc_executor, service_role;
GRANT SELECT, INSERT ON TABLE public.edge_invocation_metrics TO service_role;
-- Policy applicability follows authenticated. The executor's exact grants
-- remain registry-driven, and this table is not a UI registry resource.
GRANT SELECT ON TABLE public.edge_invocation_metrics TO authenticated;
CREATE POLICY edge_invocation_metrics_service ON public.edge_invocation_metrics
  FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY edge_invocation_metrics_tenant_read ON public.edge_invocation_metrics
  FOR SELECT TO authenticated, ui_rpc_executor USING (
    (SELECT auth.uid()) IS NOT NULL
    AND (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')
    AND organization_id = (SELECT public.current_user_org_id())
    AND (SELECT public.user_has_capability_v1('observability.read'))
  );

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'edge_invocation_metrics', TRUE, FALSE, FALSE, 'Append-only Edge durations and outcomes without payloads.');

-- PostgREST exposes only api. Invoker privileges prevent writes from browser roles.
CREATE FUNCTION api.record_edge_invocation_metric_v1(
  p_service TEXT, p_operation TEXT, p_duration_ms INTEGER, p_status_code INTEGER,
  p_trace_id TEXT, p_correlation_id UUID, p_sampled BOOLEAN, p_organization_id UUID
)
RETURNS UUID
LANGUAGE sql SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $$
  INSERT INTO public.edge_invocation_metrics
    (service, operation, duration_ms, status_code, trace_id, correlation_id, sampled, organization_id)
  VALUES (p_service, p_operation, p_duration_ms, p_status_code, p_trace_id, p_correlation_id, p_sampled, p_organization_id)
  RETURNING id;
$$;

REVOKE ALL ON FUNCTION api.record_edge_invocation_metric_v1(TEXT, TEXT, INTEGER, INTEGER, TEXT, UUID, BOOLEAN, UUID)
  FROM PUBLIC, anon, authenticated, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION api.record_edge_invocation_metric_v1(TEXT, TEXT, INTEGER, INTEGER, TEXT, UUID, BOOLEAN, UUID)
  TO service_role;
COMMIT;
