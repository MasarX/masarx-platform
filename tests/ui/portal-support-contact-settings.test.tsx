jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/settings/request",
}));
jest.mock("../../apps/portal/app/settings/_parts/submit-settings", () => ({ submitSettingsChange: jest.fn() }));

import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SettingsRequest } from "../../apps/portal/app/settings/_parts/settings-request";
import { withContactRows } from "../../apps/portal/app/settings/_parts/settings-model";
import { renderPortal } from "./portal-test-utils";

const saved = { version: 1, recent_shipments_limit: 6, recent_decisions_limit: 5 };

async function show(value: unknown = saved) {
  await renderPortal(
    <SettingsRequest
      categories={[{ key: "support_policy", label: null, scopes: ["tenant"] }]}
      category="support_policy"
      scopeType="tenant"
      scopeId="org-1"
      organizationId="org-1"
      current={{ state: "ready", value: withContactRows("support_policy", value), configured: null, detail: null, from: "tenant", versionId: null, resolutionId: null }}
    />,
  );
  return () => JSON.parse(document.querySelector<HTMLInputElement>('input[name="settings_json"]')!.value);
}

it("adds a contact without the code view and keeps the other support settings", async () => {
  const sent = await show();
  expect(screen.getByTestId("portal-settings-request-request-submit")).toBeDisabled();
  await userEvent.type(screen.getByLabelText("WhatsApp"), "+966500000001");
  expect(sent()).toEqual({ ...saved, portal_contacts: { whatsapp: "+966500000001", phone: "", email: "" } });
  expect(screen.getByTestId("portal-settings-request-request-submit")).toBeEnabled();
});

it("keeps saved contacts and refuses one that cannot be opened", async () => {
  const sent = await show({ ...saved, portal_contacts: { phone: "920000001" } });
  await userEvent.type(screen.getByLabelText("WhatsApp"), "0500000001");
  expect(sent().portal_contacts.phone).toBe("920000001");
  expect(screen.getByText("Write the WhatsApp number with its country code, such as +966.")).toBeInTheDocument();
  expect(screen.getByTestId("portal-settings-request-request-submit")).toBeDisabled();
});

it("leaves every other setting as it is", () => {
  expect(withContactRows("map_policy", saved)).toBe(saved);
});
