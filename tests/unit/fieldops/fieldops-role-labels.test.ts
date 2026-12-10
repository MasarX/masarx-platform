/** @jest-environment jsdom */
// #1288: the FieldOps shell header, More role chips and navigation drawer role chips name each role through one
// shared helper (apps/fieldops/src/i18n/role-label.ts) in EN and AR. A `user_type` reads from the shared catalog
// #2274 made the source (`ui.resourceDetail.values.user_type`); a work role reads from FieldOps' `header.roles`. An
// unlisted role reads as the translated fallback ("Team member"), never a raw or title-cased key, and switching
// still sends the role key.
import * as fs from "node:fs";
import * as path from "node:path";
import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import {
  AR_STRINGS,
  EN_STRINGS,
  formatFieldOpsRoleSwitched,
  resolveFieldOpsActiveRoleLabel,
  resolveFieldOpsUserTypeLabel,
  resolveFieldOpsWorkRoleLabel,
} from "../../../apps/fieldops/src/i18n";
import { extractFieldOpsActiveRoleSnapshot } from "../../../apps/fieldops/src/mobile-shell-surface-helpers";
import {
  resolveMobileRoleCode,
  resolveMobileRoleLabel,
  resolveMobileShellHeaderLines,
  resolveMobileShellHeaderTitle,
} from "../../../apps/fieldops/src/mobile-shell-header";
import {
  MOBILE_V2_DEFAULT_DISPLAY_PREFS,
  localeDirectionDefault,
  type MobileV2LocaleCode,
} from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { MobileV2MoreScreen, type MobileV2MoreScreenProps } from "../../../apps/fieldops/src/mobile-v2-more-screen";
import { AppDrawer } from "../../../apps/fieldops/src/mobile-v2-shell";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(
  require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }),
  () => jest.requireActual("react"),
);
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return {
    __esModule: true,
    default: Shape,
    Circle: Shape,
    Defs: Shape,
    G: Shape,
    Path: Shape,
    Pattern: Shape,
    Rect: Shape,
    Text: Shape,
  };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const REPO_ROOT = path.resolve(__dirname, "../../..");
const FALLBACK = { en: "Team member", ar: "عضو الفريق" } as const;
const SHARED_USER_TYPES = {
  en: readSharedUserTypes("en"),
  ar: readSharedUserTypes("ar"),
};

function readSharedUserTypes(locale: "en" | "ar"): Record<string, string> {
  const catalog = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "packages/config/messages", `${locale}.json`), "utf8"),
  ) as { ui: { resourceDetail: { values: { user_type: Record<string, string> } } } };
  return catalog.ui.resourceDetail.values.user_type;
}

function collectTextAndAccessibleNames(root: ParentNode): string {
  const values: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    values.push(node.textContent ?? "");
  }
  for (const el of Array.from(root.querySelectorAll("[aria-label]"))) {
    values.push(el.getAttribute("aria-label") ?? "");
  }
  return values.join("\n");
}

afterEach(cleanup);

describe("shell header role (#1288)", () => {
  test.each([
    ["driver", "Driver", "سائق"],
    ["ops_admin", "Ops Admin", "مسؤول العمليات"],
    ["fieldops_money_driver", "FieldOps Money Driver", "سائق التحصيل النقدي"],
    ["dispatcher", "Dispatcher", "منسق التوزيع"],
    [" OPS_ADMIN ", "Ops Admin", "مسؤول العمليات"],
  ] as const)("names user_type %p from the shared catalog in EN and AR", (userType, en, ar) => {
    expect(resolveMobileRoleLabel(userType, "en")).toBe(en);
    expect(resolveMobileRoleLabel(userType, "ar")).toBe(ar);
    expect(resolveMobileShellHeaderLines("Fieldops", userType, "ar")).toEqual({ title: "MasarX Field Ops", role: ar });
    expect(resolveMobileShellHeaderTitle("MasarX Field Ops", userType, "en")).toBe(`MasarX Field Ops · ${en}`);
    expect(resolveMobileShellHeaderTitle("MasarX Field Ops", userType, "ar")).toBe(`MasarX Field Ops · ${ar}`);
  });

  test("every user_type in the shared catalog resolves to its catalog entry, never its key", () => {
    for (const locale of ["en", "ar"] as const) {
      const entries = Object.entries(SHARED_USER_TYPES[locale]);
      expect(entries.length).toBeGreaterThanOrEqual(12);
      for (const [key, label] of entries) {
        expect(resolveFieldOpsUserTypeLabel(key, locale)).toBe(label);
        expect(resolveMobileRoleLabel(key, locale)).not.toBe(key);
      }
    }
  });

  test.each(["warehouse", "cashier", "line_manager", "constructor", "__proto__", "toString"])(
    "reads unlisted user_type %p as the translated fallback, never a title-cased key",
    (userType) => {
      expect(resolveMobileRoleLabel(userType, "en")).toBe(FALLBACK.en);
      expect(resolveMobileRoleLabel(userType, "ar")).toBe(FALLBACK.ar);
      expect(resolveMobileShellHeaderTitle("MasarX Field Ops", userType, "ar")).toBe(
        `MasarX Field Ops · ${FALLBACK.ar}`,
      );
    },
  );

  test("a missing role hides the role line and never masquerades as Driver", () => {
    for (const missing of [null, undefined, "", "   ", 42]) {
      expect(resolveMobileRoleLabel(missing, "ar")).toBe("");
      expect(resolveMobileShellHeaderTitle("MasarX Field Ops", missing, "ar")).toBe("MasarX Field Ops");
    }
  });

  test("App.tsx passes the display language to every header role call", () => {
    const app = fs.readFileSync(path.join(REPO_ROOT, "apps/fieldops/App.tsx"), "utf8");
    expect(app).toMatch(/resolveMobileRoleLabel\(me\?\.user\?\.user_type \?\? null, selectedLocaleMode\)/);
    expect(app).toMatch(
      /resolveMobileShellHeaderLines\(publicConfig\.appName, me\?\.user\?\.user_type \?\? null, selectedLocaleMode\)/,
    );
    expect(app).toMatch(
      /resolveMobileShellHeaderTitle\(publicConfig\.appName, me\?\.user\?\.user_type \?\? null, selectedLocaleMode\)/,
    );
  });

  test("FieldOps keeps no English role-name map or title-casing of role keys", () => {
    const header = fs.readFileSync(path.join(REPO_ROOT, "apps/fieldops/src/mobile-shell-header.ts"), "utf8");
    expect(header).not.toMatch(/ROLE_LABELS_EN_FALLBACK|toTitleCase|"Ops Admin"|"Super Admin"/);
  });
});

describe("work role labels (#1288)", () => {
  test.each([
    ["driver", "Driver", "سائق"],
    ["loader", "Loader", "محمّل"],
    ["rider", "Rider", "مندوب دراجة"],
    ["supervisor", "Supervisor", "مشرف"],
    ["LOADER", "Loader", "محمّل"],
  ] as const)("names work role %p from the FieldOps catalog in EN and AR", (role, en, ar) => {
    expect(resolveFieldOpsWorkRoleLabel(role, "en")).toBe(en);
    expect(resolveFieldOpsWorkRoleLabel(role, "ar")).toBe(ar);
  });

  test.each(["custom_role", "سائق", "toString", "constructor", "", null])(
    "reads unlisted work role %p as the translated fallback, never the raw value",
    (role) => {
      expect(resolveFieldOpsWorkRoleLabel(role, "en")).toBe(FALLBACK.en);
      expect(resolveFieldOpsWorkRoleLabel(role, "ar")).toBe(FALLBACK.ar);
    },
  );
});

describe("eligible role labels from ui_get_fieldops_active_role_v1 (#1288)", () => {
  // Seeded work roles carry English rbac_roles.name values; custom roles carry the tenant's own name.
  const snapshot = extractFieldOpsActiveRoleSnapshot({
    selected_role_id: "role-2",
    eligible_roles: [
      { role_id: "role-1", role_key: "driver", label: "Driver", branch_ids: [] },
      { role_id: "role-2", role_key: "loader", label: "Loader", branch_ids: [] },
      { role_id: "role-3", role_key: "supervisor", label: "   ", branch_ids: [] },
      { role_id: "role-4", role_key: "warehouse_lead", label: " Warehouse Lead ", branch_ids: [] },
      { role_id: "role-5", role_key: "night_lead", label: "قائد الوردية", branch_ids: [] },
      { role_id: "role-6", role_key: "custom_unnamed", branch_ids: [] },
      { role_id: "role-7", role_key: "ops_admin", label: "Ops Admin", branch_ids: [] },
      { role_id: "role-8", role_key: "warehouse_operator", label: "Warehouse Operator", branch_ids: [] },
      { role_id: "role-9", role_key: "agreements_admin", branch_ids: [] },
    ],
  });

  test("a blank or missing server label is kept as null, never replaced by the role key", () => {
    expect(snapshot.eligibleRoles.map((role) => role.label)).toEqual([
      "Driver",
      "Loader",
      null,
      "Warehouse Lead",
      "قائد الوردية",
      null,
      "Ops Admin",
      "Warehouse Operator",
      null,
    ]);
    expect(snapshot.selectedRole?.roleKey).toBe("loader");
  });

  test.each([
    [
      "en",
      [
        "Driver",
        "Loader",
        "Supervisor",
        "Warehouse Lead",
        "قائد الوردية",
        FALLBACK.en,
        "Ops Admin",
        "Warehouse Operator",
        "Agreements Admin",
      ],
    ],
    [
      "ar",
      [
        "سائق",
        "محمّل",
        "مشرف",
        "\u2068Warehouse Lead\u2069",
        "\u2068قائد الوردية\u2069",
        FALLBACK.ar,
        "مسؤول العمليات",
        "مشغّل المستودع",
        "مسؤول الاتفاقيات",
      ],
    ],
  ] as const)(
    "in %s, a work role or seeded template reads in the display language, a custom role shows its own name, and neither reads the fallback",
    (locale, expected) => {
      expect(snapshot.eligibleRoles.map((role) => resolveFieldOpsActiveRoleLabel(role, locale))).toEqual(expected);
      expect(resolveFieldOpsActiveRoleLabel(snapshot.selectedRole!, locale)).toBe(expected[1]);
    },
  );

  test("the avatar initial is the role name's first letter, never a bidi isolate", () => {
    const custom = snapshot.eligibleRoles[3]!;
    expect(resolveMobileRoleCode(resolveFieldOpsActiveRoleLabel(custom, "ar"))).toBe("W");
    expect(resolveMobileRoleCode(resolveFieldOpsActiveRoleLabel(snapshot.selectedRole!, "ar"))).toBe("م");
  });

  test("App.tsx shows eligible and active roles only through the resolver", () => {
    const app = fs.readFileSync(path.join(REPO_ROOT, "apps/fieldops/App.tsx"), "utf8");
    expect(app).not.toMatch(/\{role\.label\}|effectiveActiveRole\?\.label/);
    expect(app).toContain("resolveFieldOpsActiveRoleLabel(role, selectedLocaleMode)");
    expect(app).toContain("resolveFieldOpsActiveRoleLabel(effectiveActiveRole, selectedLocaleMode)");
  });
});

describe("role switch toast (#1288)", () => {
  test.each([
    ["loader", "Switched to Loader", "تم التبديل إلى محمّل"],
    ["supervisor", "Switched to Supervisor", "تم التبديل إلى مشرف"],
    ["DRIVER", "Switched to Driver", "تم التبديل إلى سائق"],
    ["custom_role", `Switched to ${FALLBACK.en}`, `تم التبديل إلى ${FALLBACK.ar}`],
  ] as const)("names work role %p by its catalog label in EN and AR, never its key", (role, en, ar) => {
    expect(formatFieldOpsRoleSwitched(role, "en")).toBe(en);
    expect(formatFieldOpsRoleSwitched(role, "ar")).toBe(ar);
    expect(formatFieldOpsRoleSwitched(role, "ar")).not.toMatch(/[A-Za-z]/);
  });

  test("both role-switch toasts in the preview screen use the catalog message", () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, "apps/fieldops/src/mobile-v2-preview-screen.tsx"), "utf8");
    expect(source).not.toMatch(/Switched to \$\{/);
    expect(source).toContain("message: formatFieldOpsRoleSwitched(nextRole, localeCode),");
    expect(source).toContain("message: formatFieldOpsRoleSwitched(envelope.activeRole, localeCode),");
  });
});

describe("Work mode list and live operations notice copy (#1288)", () => {
  test.each([
    ["en", EN_STRINGS, "Active Role", "Selected", "Unavailable", "Live operations · Loader"],
    ["ar", AR_STRINGS, "الدور النشط", "محدد", "غير متاح", "العمليات المباشرة · محمّل"],
  ] as const)("in %s, the role list frame and the notice read from the FieldOps catalog", (locale, strings, title, selected, unavailable, notice) => {
    expect(strings.shell.activeRole).toBe(title);
    expect(strings.roleSelectScreen.selected).toBe(selected);
    expect(strings.shell.unavailable).toBe(unavailable);
    const label = resolveFieldOpsActiveRoleLabel({ roleKey: "loader", label: "Loader" }, locale);
    expect(strings.shell.liveOperations.replace("{role}", () => label)).toBe(notice);
  });

  test("App.tsx shows the Work mode list and notice through the catalog, not English literals", () => {
    const app = fs.readFileSync(path.join(REPO_ROOT, "apps/fieldops/App.tsx"), "utf8");
    expect(app).not.toMatch(/>Work mode<|>Selected<|Live operations ·/);
    expect(app.match(/<Text style=\{styles\.sectionTitle\}>\{strings\.shell\.activeRole\}<\/Text>/g)).toHaveLength(2);
    expect(app.match(/\{strings\.roleSelectScreen\.selected\}/g)).toHaveLength(2);
    expect(app).toContain('{strings.shell.liveOperations.replace("{role}", () => userRoleLabel)}');
  });
});

function buildMoreProps(overrides: Partial<MobileV2MoreScreenProps>): MobileV2MoreScreenProps {
  return {
    theme: MOBILE_V2_THEMES.light,
    locale: "ar-SA",
    timeZone: null,
    activeThemeKey: "light",
    availableThemeKeys: ["light"],
    onSelectTheme: () => undefined,
    activeRole: "loader",
    availableRoles: ["loader", "driver", "custom_role"],
    onSelectRole: () => undefined,
    capabilities: [],
    online: true,
    outbox: [],
    userName: "Synthetic Driver",
    userBadge: "TEST-042",
    ...overrides,
  };
}

describe("More role chips (#1288)", () => {
  test.each([
    ["ar-SA", "التبديل إلى", "محمّل", "سائق", FALLBACK.ar],
    ["en-SA", "Switch to", "Loader", "Driver", FALLBACK.en],
  ] as const)("in %s, chips and accessible names use catalog labels and switch by key", (locale, verb, loader, driver, fallback) => {
    const onSelectRole = jest.fn();
    render(React.createElement(MobileV2MoreScreen, buildMoreProps({ locale, onSelectRole })));

    const loaderChip = screen.getByRole("button", { name: `${verb} ${loader}` });
    const driverChip = screen.getByRole("button", { name: `${verb} ${driver}` });
    const unknownChip = screen.getByRole("button", { name: `${verb} ${fallback}` });
    expect(loaderChip.textContent).toBe(loader);
    expect(driverChip.textContent).toBe(driver);
    expect(unknownChip.textContent).toBe(fallback);

    fireEvent.click(unknownChip);
    fireEvent.click(driverChip);
    expect(onSelectRole.mock.calls).toEqual([["custom_role"], ["driver"]]);
    expect(collectTextAndAccessibleNames(document.body)).not.toContain("custom_role");
  });
});

function renderDrawer(locale: MobileV2LocaleCode, onSelectRole: (role: string) => void) {
  return render(
    React.createElement(MobileV2ThemeProvider, {
      storage: {
        getItem: async () => null,
        setItem: async () => undefined,
        removeItem: async () => undefined,
      },
      initialPrefs: {
        ...MOBILE_V2_DEFAULT_DISPLAY_PREFS,
        locale,
        direction: localeDirectionDefault(locale),
      },
      children: React.createElement(AppDrawer, {
        theme: MOBILE_V2_THEMES.light,
        visible: true,
        onClose: () => undefined,
        identity: { name: "مستخدم تجريبي", employeeId: "DRV-0001" },
        availableRoles: ["driver", "loader", "custom_role"],
        activeRole: "loader",
        onSelectRole,
        allSections: [],
        capabilities: [],
        onSelectItem: () => undefined,
      }),
    }),
  );
}

describe("navigation drawer role chips (#1288)", () => {
  test.each([
    ["ar-SA", "التبديل إلى", "محمّل", "سائق", FALLBACK.ar],
    ["en-SA", "Switch to", "Loader", "Driver", FALLBACK.en],
  ] as const)("in %s, chips and accessible names use catalog labels and switch by key", (locale, verb, loader, driver, fallback) => {
    const onSelectRole = jest.fn();
    renderDrawer(locale, onSelectRole);

    const loaderChip = screen.getByRole("button", { name: `${verb} ${loader}` });
    const driverChip = screen.getByRole("button", { name: `${verb} ${driver}` });
    const unknownChip = screen.getByRole("button", { name: `${verb} ${fallback}` });
    expect(loaderChip.textContent).toBe(loader);
    expect(driverChip.textContent).toBe(driver);
    expect(unknownChip.textContent).toBe(fallback);

    fireEvent.click(unknownChip);
    fireEvent.click(loaderChip);
    expect(onSelectRole.mock.calls).toEqual([["custom_role"], ["loader"]]);

    const shown = collectTextAndAccessibleNames(document.body);
    expect(shown).not.toContain("custom_role");
    if (locale === "ar-SA") expect(shown).not.toMatch(/\b(driver|loader)\b/i);
  });
});
