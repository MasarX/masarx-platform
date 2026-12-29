import fs from "node:fs";
import path from "node:path";

test("legacy audit page remains on the shared governed resource surface", () => {
  const page = fs.readFileSync(
    path.join(process.cwd(), "apps/console/app/security/audit-logs/page.tsx"),
    "utf8",
  );
  expect(page).toContain('resourceKey="audit_table_changes"');
  expect(page).not.toMatch(/from ["']@supabase\/supabase-js["']/);
  expect(page).not.toMatch(/\.from\(["']audit_table_changes["']\)/);
});
