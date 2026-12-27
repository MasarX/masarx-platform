import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { createUiClient } from "@masarx/api";
import * as pickupsAr from "../../apps/portal/messages/areas/ar/pickups.json";
import * as pickupsEn from "../../apps/portal/messages/areas/en/pickups.json";
import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { NewPickup } from "../../apps/portal/app/operations/pickups/_parts/new-pickup";
import { renderWithIntl } from "./test-utils";

jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));

if (!globalThis.crypto.randomUUID)
  Object.defineProperty(globalThis.crypto, "randomUUID", {
    value: jest.requireActual("node:crypto").randomUUID,
  });

const client = {
  listResource: jest.fn(),
  settingValue: jest.fn(),
  rpc: jest.fn(),
};

const show = (locale: "en" | "ar" = "en") => {
  const pickups = locale === "ar" ? pickupsAr : pickupsEn;
  renderWithIntl(
    <PortalContextProvider
      value={{
        basePath: "",
        timeZone: "UTC",
        organization: { id: "o", name: "Najd" },
        scopeType: "client",
        scopeId: "c",
        capabilities: ["*"],
      }}
    >
      <NewPickup
        onClose={jest.fn()}
        onDone={jest.fn().mockResolvedValue(undefined)}
      />
    </PortalContextProvider>,
    { locale, messages: { portal: { pickups } } },
  );
  return pickups.new;
};

beforeEach(() => {
  jest.clearAllMocks();
  (createUiClient as jest.Mock).mockReturnValue(client);
  client.listResource.mockResolvedValue({ items: [], total: 0 });
  client.rpc.mockResolvedValue({});
});

test("a pickup address starts in the organization's country and is sent with it", async () => {
  client.settingValue.mockResolvedValue({
    iso_code: "MA",
    e164_prefix: "+212",
  });
  const words = show();
  await waitFor(() =>
    expect(screen.getByLabelText(words.fields.country)).toHaveValue("MA"),
  );
  expect(client.settingValue).toHaveBeenCalledWith("tenant_phone_country_code");
  const type = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(new RegExp(`^${label}`)), {
      target: { value },
    });
  type(words.fields.line1, "Main Street");
  type(words.fields.city, "Rabat");
  type(words.fields.start, "2026-12-27T10:00");
  fireEvent.click(screen.getByRole("button", { name: words.save }));
  await waitFor(() =>
    expect(client.rpc).toHaveBeenCalledWith("portal_pickup_request_v1", {
      p_input: expect.objectContaining({
        origin_address: expect.objectContaining({ country: "MA" }),
      }),
    }),
  );
});

test("no country is made up when the setting is missing", async () => {
  client.settingValue.mockResolvedValue(null);
  const words = show("ar");
  const country = await screen.findByLabelText(words.fields.country);
  await waitFor(() => expect(client.settingValue).toHaveBeenCalled());
  expect(country).toHaveValue("");
  expect(country).toHaveDisplayValue(words.choose);
});
