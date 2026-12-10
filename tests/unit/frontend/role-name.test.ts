// #2298: one helper names roles and role templates on Console and Console V2. A seeded template (its key in the shared
// `ui.resourceDetail.values.role_template` catalog, still carrying its seeded English name) reads as its catalog label;
// a tenant's own or renamed role reads as stored, isolated in Arabic; the key alone shows only when there is no name.
import {
  formatRoleName,
  resolveRoleTemplateLabel,
  resolveUiMessages,
  roleDisplayName,
} from "@masarx/config";

const FSI = "\u2068";
const PDI = "\u2069";

function catalog(locale: "en" | "ar"): Record<string, string> {
  const ui = resolveUiMessages(locale).ui as {
    resourceDetail: { values: { role_template: Record<string, string> } };
  };
  return ui.resourceDetail.values.role_template;
}

describe("role names from the shared role_template catalog (#2298)", () => {
  test.each(["en", "ar"] as const)(
    "names a seeded template by its %s label, by key or by seeded name",
    (locale) => {
      const label = catalog(locale).fleet_manager;
      expect(
        resolveRoleTemplateLabel(
          { key: "fleet_manager", name: "Fleet Manager" },
          locale,
        ),
      ).toBe(label);
      expect(resolveRoleTemplateLabel({ key: "fleet_manager" }, locale)).toBe(
        label,
      );
      expect(resolveRoleTemplateLabel({ name: "Fleet Manager" }, locale)).toBe(
        label,
      );
      expect(
        formatRoleName({ key: "fleet_manager", name: "Fleet Manager" }, locale),
      ).toBe(label);
    },
  );

  test("Arabic labels are Arabic text, never the English seed", () => {
    expect(catalog("ar").fleet_manager).toMatch(/[\u0600-\u06FF]/);
    expect(catalog("ar").fleet_manager).not.toBe(catalog("en").fleet_manager);
  });

  test("a renamed seeded role, or a custom key with a template's name, keeps the tenant's name", () => {
    expect(
      resolveRoleTemplateLabel(
        { key: "fleet_manager", name: "Fleet Leads" },
        "ar",
      ),
    ).toBeNull();
    expect(
      resolveRoleTemplateLabel(
        { key: "fleet_leads", name: "Fleet Manager" },
        "ar",
      ),
    ).toBeNull();
    expect(
      formatRoleName({ key: "fleet_manager", name: "Fleet Leads" }, "en"),
    ).toBe("Fleet Leads");
    expect(
      formatRoleName({ key: "fleet_manager", name: "Fleet Leads" }, "ar"),
    ).toBe(`${FSI}Fleet Leads${PDI}`);
  });

  test("a custom role reads as stored, isolated only in Arabic", () => {
    expect(
      resolveRoleTemplateLabel({ name: "Night Shift Lead" }, "en"),
    ).toBeNull();
    expect(formatRoleName({ name: "Night Shift Lead" }, "en")).toBe(
      "Night Shift Lead",
    );
    expect(formatRoleName({ name: "Night Shift Lead" }, "ar")).toBe(
      `${FSI}Night Shift Lead${PDI}`,
    );
    expect(formatRoleName({ name: "قائد الوردية" }, "ar-SA")).toBe(
      `${FSI}قائد الوردية${PDI}`,
    );
  });

  test("falls back to the key only when a custom role has no name", () => {
    expect(formatRoleName({ key: "night_lead", name: "" }, "en")).toBe(
      "night_lead",
    );
    expect(formatRoleName({ key: "night_lead", name: null }, "ar")).toBe(
      `${FSI}night_lead${PDI}`,
    );
  });

  test("roleDisplayName gives the same name with no isolate, for callers that isolate fields once", () => {
    expect(
      roleDisplayName({ key: "fleet_manager", name: "Fleet Manager" }, "ar"),
    ).toBe(catalog("ar").fleet_manager);
    expect(
      roleDisplayName({ key: "fleet_manager", name: "Fleet Leads" }, "ar"),
    ).toBe("Fleet Leads");
    expect(roleDisplayName({ name: "Night Shift Lead" }, "ar")).toBe(
      "Night Shift Lead",
    );
    expect(roleDisplayName({ key: "night_lead", name: "" }, "ar")).toBe(
      "night_lead",
    );
  });
});
