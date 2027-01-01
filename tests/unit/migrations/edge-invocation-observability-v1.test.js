const fs = require('fs');
const path = require('path');

test('Edge invocation observability migration is append-only, redacted, and tenant scoped', () => {
  const dir = path.join(process.cwd(), 'supabase/migrations');
  const name = '20261231165115_edge_invocation_observability_v1.sql';
  expect(fs.readdirSync(dir).filter(f => f.endsWith('_edge_invocation_observability_v1.sql'))).toEqual([name]);
  const file = path.join(dir, name);
  const sql = fs.readFileSync(file, 'utf8');
  expect(sql).toMatch(/CREATE TABLE public\.edge_invocation_metrics/);
  expect(sql).toMatch(/organization_id UUID REFERENCES public\.organizations/);
  expect(sql).toMatch(/trace_id TEXT NOT NULL CHECK \(trace_id ~ '\^\[0-9a-f\]\{32\}\$'/);
  expect(sql).toMatch(/CREATE POLICY edge_invocation_metrics_tenant_read[\s\S]*auth\.uid\(\)/);
  expect(sql).toContain("FOR SELECT TO authenticated, ui_rpc_executor USING (");
  expect(sql).not.toMatch(/GRANT [^;]+TO [^;]*ui_rpc_executor/i);
  expect(sql).toContain("AND (SELECT public.current_user_scope_type()) IN ('tenant', 'platform')");
  expect(sql).toContain("AND organization_id = (SELECT public.current_user_org_id())");
  expect(sql).toContain("AND (SELECT public.user_has_capability_v1('observability.read'))");
  expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION api\.record_edge_invocation_metric_v1[^;]+TO service_role;/);
  expect(sql).toContain("hashtext('20261231165115_edge_invocation_observability_v1')");
  expect(sql).toMatch(/REVOKE ALL ON FUNCTION api\.record_edge_invocation_metric_v1[\s\S]*FROM PUBLIC, anon, authenticated, ui_rpc_executor/);
  expect(sql).not.toMatch(/DROP TABLE|TRUNCATE|DELETE FROM public\.edge_invocation_metrics/);
});
