const fs = require('fs');
const path = require('path');

test('Edge invocation observability migration is append-only, redacted, and tenant scoped', () => {
  const file = path.join(process.cwd(), 'supabase/migrations/20261231165115_edge_invocation_observability_v1.sql');
  const sql = fs.readFileSync(file, 'utf8');
  expect(fs.existsSync(path.join(process.cwd(), 'supabase/migrations/20261229120515_edge_invocation_observability_v1.sql'))).toBe(false);
  expect(sql).toMatch(/CREATE TABLE public\.edge_invocation_metrics/);
  expect(sql).toMatch(/organization_id UUID REFERENCES public\.organizations/);
  expect(sql).toMatch(/trace_id TEXT NOT NULL CHECK \(trace_id ~ '\^\[0-9a-f\]\{32\}\$'/);
  expect(sql).toMatch(/CREATE POLICY edge_invocation_metrics_tenant_read[\s\S]*auth\.uid\(\)/);
  expect(sql).toMatch(/record_edge_invocation_metric_v1/);
  expect(sql).toContain("hashtext('20261231165115_edge_invocation_observability_v1')");
  expect(sql).toMatch(/REVOKE ALL ON FUNCTION api\.record_edge_invocation_metric_v1[\s\S]*FROM PUBLIC, anon, authenticated, ui_rpc_executor/);
  expect(sql).not.toMatch(/DROP TABLE|TRUNCATE|DELETE FROM public\.edge_invocation_metrics/);
});
