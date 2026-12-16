// #2316: FieldOps names role templates only through the shared helper from #2311 (packages/config/src/role-name.ts).
// Rows come in the shape `ui_get_fieldops_active_role_v1` returns (supabase/migrations/20260913094000_fieldops_active_role_v1.sql:81)
// and are parsed by the app's own `extractFieldOpsActiveRoleSnapshot`. A seeded template that keeps its seeded name
// reads as its catalog label; a renamed template and a tenant's own role read as stored, isolated once in Arabic; the
// role key is never the label. Every expected text is typed.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  AR_STRINGS,
  EN_STRINGS,
  resolveFieldOpsActiveRoleLabel,
} from "../../../apps/fieldops/src/i18n";
import { resolveMobileRoleCode } from "../../../apps/fieldops/src/mobile-shell-header";
import { extractFieldOpsActiveRoleSnapshot } from "../../../apps/fieldops/src/mobile-shell-surface-helpers";

const REPO_ROOT = resolve(__dirname, "../../..");
const FSI = "\u2068";
const PDI = "\u2069";

// Synthetic ids only.
const role = (n: number, key: string, label: string | null) => ({
  role_id: `00000000-0000-4000-8000-00000000000${n}`,
  role_key: key,
  label,
  branch_ids: ["00000000-0000-4000-8000-0000000000b1"],
});

const snapshot = extractFieldOpsActiveRoleSnapshot({
  device_id: "00000000-0000-4000-8000-0000000000d1",
  selected_role_id: "00000000-0000-4000-8000-000000000004",
  selection_state: "selected",
  eligible_roles: [
    role(1, "ops_admin", "Ops Admin"),
    role(2, "driver", "Driver"),
    role(3, "fleet_manager", null),
    role(4, "ops_admin", "Hub Control"),
    role(5, "driver", "Route Captain"),
    role(6, "supervisor", "مشرف الوردية"),
    role(7, "night_lead", "Night Lead"),
    role(8, "night_lead_ar", "قائد الليل"),
  ],
});

const EXPECTED = {
  en: [
    "Ops Admin",
    "Driver",
    "Fleet Manager",
    "Hub Control",
    "Route Captain",
    "مشرف الوردية",
    "Night Lead",
    "قائد الليل",
  ],
  ar: [
    "مسؤول العمليات",
    "سائق",
    "مدير الأسطول",
    `${FSI}Hub Control${PDI}`,
    `${FSI}Route Captain${PDI}`,
    `${FSI}مشرف الوردية${PDI}`,
    `${FSI}Night Lead${PDI}`,
    `${FSI}قائد الليل${PDI}`,
  ],
} as const;

describe("FieldOps role template names through the shared helper (#2316)", () => {
  test.each(["en", "ar"] as const)(
    "in %s, seeded templates read as catalog labels and renamed or custom roles as stored",
    (locale) => {
      expect(
        snapshot.eligibleRoles.map((r) =>
          resolveFieldOpsActiveRoleLabel(r, locale),
        ),
      ).toEqual(EXPECTED[locale]);
    },
  );

  test("a renamed seeded template shows its stored name, not the catalog label", () => {
    const renamed = snapshot.selectedRole!;
    expect(renamed.roleKey).toBe("ops_admin");
    expect(resolveFieldOpsActiveRoleLabel(renamed, "en")).toBe("Hub Control");
    expect(resolveFieldOpsActiveRoleLabel(renamed, "ar")).toBe(
      `${FSI}Hub Control${PDI}`,
    );
  });

  test("Arabic isolates a stored name exactly once and a catalog label not at all", () => {
    snapshot.eligibleRoles.forEach((r, index) => {
      const label = resolveFieldOpsActiveRoleLabel(r, "ar");
      const isolates = label.split(FSI).length - 1;
      expect(isolates).toBe(index < 3 ? 0 : 1);
      expect(label.split(PDI).length - 1).toBe(isolates);
    });
  });

  test.each(["en", "ar"] as const)(
    "in %s, the role key is never the label",
    (locale) => {
      for (const r of snapshot.eligibleRoles) {
        const label = resolveFieldOpsActiveRoleLabel(r, locale);
        expect(label).not.toContain(r.roleKey);
      }
    },
  );

  test.each([
    [
      "en",
      EN_STRINGS,
      "Live operations · Hub Control",
      "Role Hub Control. Long press to sign out.",
    ],
    [
      "ar",
      AR_STRINGS,
      `العمليات المباشرة · ${FSI}Hub Control${PDI}`,
      `الدور ${FSI}Hub Control${PDI}. اضغط مطولًا لتسجيل الخروج.`,
    ],
  ] as const)(
    "in %s, the App.tsx notice and avatar label show a renamed template as stored",
    (locale, strings, notice, avatar) => {
      // App.tsx:5373 `userRoleLabel`, used at App.tsx:6093 and App.tsx:6514.
      const userRoleLabel = resolveFieldOpsActiveRoleLabel(
        snapshot.selectedRole!,
        locale,
      );
      expect(
        strings.shell.liveOperations.replace("{role}", () => userRoleLabel),
      ).toBe(notice);
      expect(
        strings.session.avatarSignOut.replace("{role}", () => userRoleLabel),
      ).toBe(avatar);
      expect(resolveMobileRoleCode(userRoleLabel)).toBe("H");
    },
  );

  test("FieldOps keeps no role_template lookup of its own", () => {
    const source = readFileSync(
      resolve(REPO_ROOT, "apps/fieldops/src/i18n/role-label.ts"),
      "utf8",
    );
    expect(source).not.toContain("role_template");
    expect(source).toMatch(
      /import \{[^}]*\bformatRoleName\b[^}]*\} from "@masarx\/config";/,
    );
  });
});
