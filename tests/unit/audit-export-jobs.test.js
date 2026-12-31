const fs = require("fs");
const path = require("path");

describe("AUD-09 audit export contract", () => {
  const storage = fs.readFileSync(
    path.join(
      __dirname,
      "..",
      "..",
      "supabase",
      "migrations",
      "20261230102304_audit_export_jobs_v1.sql",
    ),
    "utf8",
  );
  const worker = fs.readFileSync(
    path.join(
      __dirname,
      "..",
      "..",
      "supabase",
      "migrations",
      "20261230102314_audit_export_jobs_p0_fixes_v1.sql",
    ),
    "utf8",
  );

  const migration = storage + worker;

  test("queues bounded formats with immutable snapshots and expiry", () => {
    expect(migration).toContain("CREATE TABLE public.audit_export_jobs");
    expect(migration).toContain("format IN ('csv', 'jsonl')");
    expect(migration).toContain("filters_snapshot JSONB NOT NULL");
    expect(migration).toContain("expires_at TIMESTAMPTZ NOT NULL");
    expect(migration).toContain("ui_create_audit_export_v1");
  });

  test("records checksum and signed manifest after chunked processing", () => {
    expect(migration).toContain("process_audit_export_jobs_v1");
    expect(migration).toContain("v_chunk CONSTANT INTEGER := 1000");
    expect(migration).toContain(
      "extensions.digest(convert_to(v_content, 'UTF8'), 'sha256')",
    );
    expect(migration).toContain("'signature'");
    expect(migration).toContain("audit.export_completed");
  });

  test("uses the canonical reader and isolates malformed jobs", () => {
    expect(worker).toContain("public.audit_reader_org_v1(p_organization_id)");
    expect(
      worker.match(/public\.audit_reader_org_v1\(p_organization_id\)/g),
    ).toHaveLength(2);
    expect(worker).toContain("audit_export_validate_filters_v1");
    expect(worker).toContain("EXCEPTION WHEN OTHERS THEN");
    expect(worker).toContain("status = 'failed'");
    expect(worker).toContain("error_code = v_error_code");
  });
});
