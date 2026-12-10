// #2261: the Console and Portal dashboard Identity card names the signed-in role as its user_type lookup row or the
// shared lookup-value catalog names it, in English and Arabic, or the translated "Team member" fallback; never the
// raw role key.
import type { ReactElement } from "react";
import { render, screen } from "@testing-library/react";
import { getVerifiedUser } from "@masarx/auth";
import { createUiServerClient } from "@masarx/api/server";
import { DashboardPage } from "../../packages/ui/src/dashboard-page";
import { resolveUiRoleLabel } from "../../packages/ui/src/role-label";
import messages from "../../packages/config/messages/en.json";
import arMessages from "../../packages/config/messages/ar.json";

jest.mock("@masarx/auth", () => ({ getVerifiedUser: jest.fn() }));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("tailwind-merge", () => ({ twMerge: (value: string) => value }), { virtual: true });

const mockedGetVerifiedUser = getVerifiedUser as jest.Mock;
const mockedCreateUiServerClient = createUiServerClient as jest.Mock;

// A seeded row as the migrations write it: an English label only, no label_ar.
const SEEDED_ROW = { value: "fleet_manager", label: "Fleet Manager" };
// A role added later as a governed lookup row, with no entry in the shared catalog, with and without an Arabic label.
const LOOKUP_ONLY_ROW = { value: "warehouse_lead", label: "Warehouse Lead", metadata: { label_ar: "قائد المستودع" } };
const LOOKUP_ONLY_ENGLISH_ROW = { value: "warehouse_assistant", label: "Warehouse Assistant" };
const CATALOGS = { en: messages, ar: arMessages };

type Case = {
  appKey: "console" | "portal";
  locale: "en" | "ar";
  userType: string | null;
  lookupRows: unknown[] | null;
  text: string;
};

async function renderDashboard({ appKey, locale, userType, lookupRows }: Case) {
  mockedGetVerifiedUser.mockResolvedValue({ user: { id: "user-1", email: "ops@example.com" } });
  mockedCreateUiServerClient.mockReturnValue({
    context: jest.fn().mockResolvedValue({
      me: {
        user: { id: "user-1", email: "ops@example.com", user_type: userType },
        org: { id: "org-1", name: "Example Org" },
        access_scope: { scope_type: "tenant", scope_id: "tenant-1", scope_label: "Tenant A" },
        capabilities: [],
        settings_resolution_id: "settings-resolution-1",
      },
      navigation: { sections: [] },
    }),
    dashboardConfig: jest.fn().mockResolvedValue({
      max_sections: 4,
      max_items_per_section: 6,
      max_actions: 4,
      max_metrics: 6,
    }),
    commandRegistry: jest.fn().mockResolvedValue({ commands: [] }),
    readRegistry: jest.fn().mockResolvedValue({ resources: [] }),
    dashboardMetrics: jest.fn().mockResolvedValue({ metrics: [] }),
    listResource: jest.fn().mockResolvedValue({ resource: "shipments", items: [], limit: 1, offset: 0, total: 0 }),
    listLookupValues: jest.fn(async (category: string) => {
      if (lookupRows === null) throw new Error("lookup read denied");
      return category === "user_type" ? lookupRows : [];
    }),
  });
  const result = await DashboardPage({
    appLabel: appKey === "console" ? "Console" : "Portal",
    appKey,
    appBasePath: `/${appKey}`,
    testIdPrefix: `${appKey}-dashboard`,
    locale,
    messages: CATALOGS[locale],
  });
  render(result as ReactElement);
}

describe("dashboard Identity card role (#2261)", () => {
  beforeEach(() => jest.resetAllMocks());

  it.each<Case>([
    { appKey: "console", locale: "en", userType: "finance_viewer", lookupRows: [], text: "Role: Finance Viewer" },
    { appKey: "console", locale: "ar", userType: "finance_viewer", lookupRows: [], text: "الدور: عارض المالية" },
    { appKey: "portal", locale: "en", userType: "sender_user", lookupRows: null, text: "Role: Sender User" },
    { appKey: "portal", locale: "ar", userType: "sender_user", lookupRows: null, text: "الدور: مستخدم مُرسِل" },
    { appKey: "console", locale: "en", userType: "warehouse_lead", lookupRows: [LOOKUP_ONLY_ROW], text: "Role: Warehouse Lead" },
    { appKey: "console", locale: "ar", userType: "warehouse_lead", lookupRows: [LOOKUP_ONLY_ROW], text: "الدور: قائد المستودع" },
    { appKey: "console", locale: "en", userType: "fleet_manager", lookupRows: [SEEDED_ROW], text: "Role: Fleet Manager" },
    { appKey: "console", locale: "ar", userType: "fleet_manager", lookupRows: [SEEDED_ROW], text: "الدور: مدير الأسطول" },
    {
      appKey: "portal",
      locale: "en",
      userType: "warehouse_assistant",
      lookupRows: [LOOKUP_ONLY_ENGLISH_ROW],
      text: "Role: Warehouse Assistant",
    },
    // A row with no Arabic name reads as the translated fallback in Arabic, never as English text.
    {
      appKey: "portal",
      locale: "ar",
      userType: "warehouse_assistant",
      lookupRows: [LOOKUP_ONLY_ENGLISH_ROW],
      text: "الدور: عضو الفريق",
    },
    { appKey: "console", locale: "en", userType: "tenant_operator", lookupRows: [], text: "Role: Team member" },
    { appKey: "console", locale: "ar", userType: "tenant_operator", lookupRows: [], text: "الدور: عضو الفريق" },
    { appKey: "portal", locale: "en", userType: null, lookupRows: [], text: "Role: Team member" },
    { appKey: "portal", locale: "ar", userType: null, lookupRows: [], text: "الدور: عضو الفريق" },
  ])("$appKey in $locale shows user type $userType as $text", async (testCase) => {
    await renderDashboard(testCase);

    expect(screen.getByText(testCase.text)).toBeInTheDocument();
    if (testCase.userType) expect(screen.queryByText(new RegExp(testCase.userType))).toBeNull();
  });
});

describe("resolveUiRoleLabel (#2261)", () => {
  it("reads the shared user_type catalog of the locale's language when there are no lookup rows", () => {
    expect(resolveUiRoleLabel("dispatcher", { locale: "en" })).toBe("Dispatcher");
    expect(resolveUiRoleLabel("dispatcher", { locale: "ar-SA" })).toBe("منسق التوزيع");
  });

  it("names the role as its lookup row does, ahead of the shared catalog", () => {
    const lookupRows = [{ value: "ops_admin", label: "Operations Lead", label_ar: "قائد العمليات" }];
    expect(resolveUiRoleLabel("ops_admin", { locale: "en", lookupRows })).toBe("Operations Lead");
    expect(resolveUiRoleLabel("ops_admin", { locale: "ar", lookupRows })).toBe("قائد العمليات");
  });

  it("names a role that exists only as a lookup row", () => {
    expect(resolveUiRoleLabel("warehouse_lead", { locale: "en", lookupRows: [LOOKUP_ONLY_ROW] })).toBe("Warehouse Lead");
    expect(resolveUiRoleLabel("warehouse_lead", { locale: "ar", lookupRows: [LOOKUP_ONLY_ROW] })).toBe("قائد المستودع");
  });

  it("names a seeded row with an English label only from the shared catalog in Arabic", () => {
    expect(resolveUiRoleLabel("fleet_manager", { locale: "en", lookupRows: [SEEDED_ROW] })).toBe("Fleet Manager");
    expect(resolveUiRoleLabel("fleet_manager", { locale: "ar", lookupRows: [SEEDED_ROW] })).toBe("مدير الأسطول");
  });

  it("shows the Arabic fallback, not English, for a lookup-only row without an Arabic label", () => {
    const lookupRows = [LOOKUP_ONLY_ENGLISH_ROW];
    expect(resolveUiRoleLabel("warehouse_assistant", { locale: "en", lookupRows })).toBe("Warehouse Assistant");
    expect(resolveUiRoleLabel("warehouse_assistant", { locale: "ar", lookupRows })).toBe("عضو الفريق");
  });

  it("matches a key whatever its case or surrounding space", () => {
    expect(resolveUiRoleLabel("  Ops_Admin ", { locale: "en" })).toBe("Ops Admin");
  });

  it("falls back to Team member for empty, unlisted and inherited keys, never the key", () => {
    for (const key of [undefined, null, "", "   ", "warehouse_lead", "constructor", "__proto__", "toString"]) {
      expect(resolveUiRoleLabel(key, { locale: "en" })).toBe("Team member");
      expect(resolveUiRoleLabel(key, { locale: "ar" })).toBe("عضو الفريق");
    }
  });
});
