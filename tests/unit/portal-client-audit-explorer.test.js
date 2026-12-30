const fs = require("node:fs");

const migration =
  "supabase/migrations/20261230100004_portal_client_audit_explorer_v1.sql";
const page = "apps/portal/app/audit/_parts/audit-explorer.tsx";

test("client audit contract is server scoped and records exports", () => {
  const sql = fs.readFileSync(migration, "utf8");
  expect(sql).toMatch(/current_user_client_id\(\)/);
  expect(sql).toMatch(/public\.portal_audit_client_id_v1\(e\) = p_client/);
  expect(sql).toMatch(/audit\.client_exported/);
  expect(sql).toMatch(/client_audit\.read/);
  expect(sql).toMatch(/correlation_id/);
  expect(sql).toMatch(/u\.access_scope_id = p_client/);
  expect(sql).toMatch(/metadata->>'scope_type' = 'client'/);
  expect(sql).toMatch(/portal\/audit/);
});

test("Portal explorer presents bilingual-ready filters, diff and both exports", () => {
  const source = fs.readFileSync(page, "utf8");
  expect(source).toContain('t("changes")');
  expect(source).toContain("csv");
  expect(source).toContain("jsonl");
  expect(source).toContain("correlation_id");
});
