// #2261: the Console and Portal dashboard Identity card names the signed-in role by its catalog label in English and
// Arabic, or the translated "Team member" fallback, never the raw role key.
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

async function renderDashboard(
  appKey: "console" | "portal",
  userType: string | null,
  locale: "en" | "ar",
  catalog: typeof messages | typeof arMessages,
) {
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
  });
  const result = await DashboardPage({
    appLabel: appKey === "console" ? "Console" : "Portal",
    appKey,
    appBasePath: `/${appKey}`,
    testIdPrefix: `${appKey}-dashboard`,
    locale,
    messages: catalog,
  });
  render(result as ReactElement);
}

describe("dashboard Identity card role (#2261)", () => {
  beforeEach(() => jest.resetAllMocks());

  it.each([
    ["console", "en", messages, "finance_viewer", "Role: Finance viewer"],
    ["console", "ar", arMessages, "finance_viewer", "الدور: عارض المالية"],
    ["portal", "en", messages, "sender_user", "Role: Sender user"],
    ["portal", "ar", arMessages, "sender_user", "الدور: مستخدم مُرسِل"],
    ["console", "en", messages, "tenant_operator", "Role: Team member"],
    ["console", "ar", arMessages, "tenant_operator", "الدور: عضو الفريق"],
    ["portal", "en", messages, null, "Role: Team member"],
    ["portal", "ar", arMessages, null, "الدور: عضو الفريق"],
  ] as const)("%s in %s shows %s as its label", async (appKey, locale, catalog, userType, text) => {
    await renderDashboard(appKey, userType, locale, catalog);

    expect(screen.getByText(text)).toBeInTheDocument();
    if (userType) expect(screen.queryByText(new RegExp(userType))).toBeNull();
  });
});

describe("resolveUiRoleLabel (#2261)", () => {
  it("reads the catalog of the locale's language when no messages are given", () => {
    expect(resolveUiRoleLabel("dispatcher", { locale: "en" })).toBe("Dispatcher");
    expect(resolveUiRoleLabel("dispatcher", { locale: "ar-SA" })).toBe("منسق التوزيع");
  });

  it("matches a key whatever its case or surrounding space", () => {
    expect(resolveUiRoleLabel("  Ops_Admin ", { locale: "en" })).toBe("Operations admin");
  });

  it("falls back to Team member for empty, unlisted and inherited keys, never the key", () => {
    for (const key of [undefined, null, "", "   ", "warehouse_lead", "constructor", "__proto__", "toString"]) {
      expect(resolveUiRoleLabel(key, { locale: "en" })).toBe("Team member");
      expect(resolveUiRoleLabel(key, { locale: "ar" })).toBe("عضو الفريق");
    }
  });
});
