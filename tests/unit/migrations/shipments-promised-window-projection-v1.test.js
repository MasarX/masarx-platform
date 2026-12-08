const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const read = (file) => readFileSync(join(__dirname, '../../..', file), 'utf8');
const sql = read('supabase/migrations/20261208165425_shipments_promised_window_projection_v1.sql');
const pgtap = read('supabase/tests/pgtap/0zz_shipments_promised_window_projection_v1.sql');
const foundation = read('supabase/migrations/202601212350_sla_promise_foundation.sql');

const windowField = (key) => {
  const match = sql.match(new RegExp(`jsonb_build_object\\(\\s*'key', '${key}',([\\s\\S]*?)\\n    \\)`));
  expect(match).not.toBeNull();
  return match[0];
};

test('projects only the existing typed window columns', () => {
  for (const key of ['promised_window_start_at', 'promised_window_end_at']) {
    expect(foundation).toMatch(new RegExp(`ADD COLUMN IF NOT EXISTS ${key} TIMESTAMPTZ`));
    expect(sql).toContain(`'${key}'`);
  }
  expect(sql).toContain("a.atttypid = 'timestamptz'::regtype");
  expect(sql).toContain("RAISE EXCEPTION 'public.shipments promised window columns are missing or not timestamptz'");
});

test('window fields are read-only, non-importable datetimes with Arabic labels', () => {
  for (const key of ['promised_window_start_at', 'promised_window_end_at']) {
    const field = windowField(key);
    expect(field).toContain("'format', 'datetime'");
    expect(field).toContain("'render_type', 'datetime'");
    expect(field).toContain("'edit_mode', 'none'");
    expect(field).toContain("'import', jsonb_build_object('enabled', FALSE)");
    expect(field).not.toMatch(/edit_type|aliases|'required'/);
    expect(field).toMatch(/'label_ar', '[؀-ۿ ]+'/);
  }
});

test('adds to the root shipments resource only, leaving every other contract alone', () => {
  expect(sql).toContain('s.scope_type = public.get_root_scope_type_key_v1()');
  expect(sql).toContain('AND s.scope_id IS NULL');
  expect(sql).toContain('FOR UPDATE OF s');
  expect(sql).toContain("WHERE entry.value->>'key' = 'shipments'");
  expect(sql).toContain("ARRAY['resources', shipments_position, 'columns']");
  expect(sql).toContain("WHERE existing->>'key' = f.value->>'key'");
  expect(sql).not.toMatch(/\b(?:GRANT|REVOKE|DROP|ALTER TABLE|CREATE OR REPLACE FUNCTION|UPDATE public\.settings)/i);
  expect(sql).not.toMatch(/'\{(?:select|filters|scope_columns|import|capability_read)\}'/);
  expect(sql).not.toMatch(/ - '|#-/);
  expect(sql).toContain("DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%'");
});

test('native proof reads back the row and covers operator, client, sender, driver and anonymous callers', () => {
  const plan = Number(pgtap.match(/SELECT plan\((\d+)\);/)[1]);
  expect(pgtap.match(/^\s*(?:SELECT|RETURN NEXT)\s+(?:is|ok|col_type_is|throws_ok)\(/gm)).toHaveLength(plan);
  for (const userType of ["'ops_admin', 'tenant'", "'client_admin', 'client'", "'sender_user', 'sender'"]) {
    expect(pgtap).toContain(userType);
  }
  expect(pgtap).toContain('SET LOCAL ROLE anon;');
  expect(pgtap).toContain("mine.change_reason = 'Project the promised delivery window on shipments'");
  expect(sql).toContain("'Project the promised delivery window on shipments'");
  expect(sql).toContain("NULL, next_value, 'migration:20261208165425_shipments_promised_window_projection_v1.sql',");
  expect(pgtap).toContain("'the new registry version records the migration as its system actor'");
  expect(pgtap).toContain("'driver', 'tenant', NULL");
  expect(pgtap).toContain("'driver cannot read a foreign tenant shipment window'");
  expect(pgtap).toContain("'the shipments resource changed only by adding the two window fields'");
  expect(pgtap).toContain("'sender user cannot read another sender shipment window in the same client'");
  expect(pgtap).toContain("'client user cannot read a sibling client shipment window'");
});
