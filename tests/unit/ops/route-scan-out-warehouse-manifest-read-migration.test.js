const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '../../..');

test('warehouse manifest visibility is checked before driver route visibility', () => {
  const sql = readFileSync(join(
    root,
    'supabase/migrations/20261229160000_route_scan_out_warehouse_manifest_read_v1.sql',
  ), 'utf8');
  const warehouseCheck = sql.indexOf("public.warehouse_route_manifest_visible_v1(");
  const driverCheck = sql.indexOf("public.route_run_actor_can_read_v1(");

  expect(warehouseCheck).toBeGreaterThanOrEqual(0);
  expect(driverCheck).toBeGreaterThan(warehouseCheck);
  expect(sql).toContain("'route_execution_manifest.read'");
});
