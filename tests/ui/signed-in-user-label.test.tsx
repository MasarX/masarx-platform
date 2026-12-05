import type { ReactElement } from "react";
import { render } from "@testing-library/react";
import { getVerifiedUser } from "@masarx/auth";
import { createUiServerClient } from "@masarx/api/server";
import type { UiMe } from "../../packages/api/src";
import { buildContextHealthChecks } from "../../packages/ui/src/context-health";
import { DashboardPage } from "../../packages/ui/src/dashboard-page";
import en from "../../packages/config/messages/en.json";
import ar from "../../packages/config/messages/ar.json";

jest.mock("@masarx/auth", () => ({ getVerifiedUser: jest.fn() }));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("tailwind-merge", () => ({ twMerge: (value: string) => value }), { virtual: true });

// An account with no email: no screen may show its user id in place of a name.
const userId = "5d0c6a52-8f1e-4c3b-9a7d-2e4f6b8c0a19";
const me: UiMe = {
  user: { id: userId, email: null, user_type: "tenant_operator" },
  access_scope: { scope_type: "tenant", scope_id: null, scope_label: "Tenant A" },
  capabilities: [],
  settings_resolution_id: null,
};

test("context health names an account with no email as unknown, not by its id", () => {
  const t = (key: string, values: Record<string, string> = {}) =>
    key === "healthChecks.identity.detail" ? values.user ?? "" : key;
  const identity = buildContextHealthChecks(
    { me, navigationCount: 0, commandCount: 0, resourceCount: 0 },
    t,
  ).find((check) => check.id === "identity");
  expect(identity?.status).toBe("ok");
  expect(identity?.detail).toBe("unknown");
});

test.each([
  ["en", en],
  ["ar", ar],
])("the %s dashboard shows no user id for an account with no email", async (locale, messages) => {
  jest.mocked(getVerifiedUser).mockResolvedValue({ user: { id: userId } } as never);
  jest.mocked(createUiServerClient).mockReturnValue({
    context: jest.fn().mockResolvedValue({ me, navigation: { sections: [] } }),
    dashboardConfig: jest.fn().mockResolvedValue({}),
    commandRegistry: jest.fn().mockResolvedValue({ commands: [] }),
    readRegistry: jest.fn().mockResolvedValue({ resources: [] }),
    dashboardMetrics: jest.fn().mockResolvedValue({ metrics: [] }),
    listResource: jest.fn().mockResolvedValue({ items: [], total: 0 }),
  } as never);

  const { container } = render((await DashboardPage({
    appLabel: "Console",
    appKey: "console",
    appBasePath: "/console",
    testIdPrefix: "console-dashboard",
    locale,
    messages,
  })) as ReactElement);

  const identityCard = container.querySelector('[data-evidence-mask="dashboard-identity"]');
  expect(identityCard).toHaveTextContent(messages.ui.dashboard.unknown);
  expect(container.textContent).not.toContain(userId);
});
