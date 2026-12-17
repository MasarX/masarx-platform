import type { ReactElement } from "react";
import { fireEvent, render, within } from "@testing-library/react";
import { getVerifiedUser } from "@masarx/auth";
import { createUiServerClient } from "@masarx/api/server";
import type { UiMe } from "../../packages/api/src";
import { DashboardPage } from "../../packages/ui/src/dashboard-page";
import en from "../../packages/config/messages/en.json";
import ar from "../../packages/config/messages/ar.json";

jest.mock("@masarx/auth", () => ({ getVerifiedUser: jest.fn() }));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("tailwind-merge", () => ({ twMerge: (value: string) => value }), { virtual: true });

const mask = '[data-evidence-mask="dashboard-identity"]';
const email = "synthetic-viewer@example.invalid";
const me: UiMe = {
  user: { id: "0b6f2c1e-3d4a-4e5b-8c7d-9e0f1a2b3c4d", email, user_type: "finance_viewer" },
  org: { id: "4c3b2a19-0f8e-4d7c-b6a5-948372615049", name: "Synthetic Org" },
  access_scope: { scope_type: "tenant", scope_id: null, scope_label: "Tenant A" },
  capabilities: [],
  settings_resolution_id: null,
};

test.each([
  ["en", en],
  ["ar", ar],
])("the %s dashboard masks identity through the visible details section", async (locale, messages) => {
  jest.mocked(getVerifiedUser).mockResolvedValue({ user: { id: me.user!.id } } as never);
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

  // Closed details still give hidden children a box, so no mask may sit inside them.
  const section = within(container).getByTestId("console-dashboard-account-details");
  const details = within(section).getByTestId("console-dashboard-account-details-details") as HTMLDetailsElement;
  const summary = within(section).getByTestId("console-dashboard-account-details-summary");
  expect(details.open).toBe(false);
  expect(container.querySelectorAll(mask)).toHaveLength(1);
  expect(details.querySelector(mask)).toBeNull();
  expect(summary.closest(mask)).toBe(section.parentElement);
  expect(summary).toBeVisible();

  fireEvent.click(summary);
  expect(details.open).toBe(true);
  const values = within(details).getAllByText(email);
  for (const value of values) {
    expect(value).toBeVisible();
    expect(value.closest(mask)).toBe(section.parentElement);
  }
  // Every place the page shows the email is inside the one mask.
  expect(within(container).getAllByText(email, { exact: false })).toHaveLength(values.length);
});
