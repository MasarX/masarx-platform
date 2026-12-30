const fs = require("fs");
const path = require("path");

describe("AUD-09 audit export contract", () => {
  const migration = fs.readFileSync(
    path.join(
      __dirname,
      "..",
      "..",
      "supabase",
      "migrations",
      "20261230101104_audit_export_jobs_v1.sql",
    ),
    "utf8",
  );
  const fixMigration = fs.readFileSync(
    path.join(
      __dirname,
      "..",
      "..",
      "supabase",
      "migrations",
      "20261230101114_audit_export_jobs_p0_fixes_v1.sql",
    ),
    "utf8",
  );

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
    expect(fixMigration).toContain(
      "SELECT public.audit_reader_org_v1(p_organization_id)",
    );
    expect(fixMigration).toContain("audit_export_validate_filters_v1");
    expect(fixMigration).toContain("EXCEPTION WHEN OTHERS THEN");
    expect(fixMigration).toContain("status = 'failed'");
    expect(fixMigration).toContain("error_code = v_error_code");
  });
});
