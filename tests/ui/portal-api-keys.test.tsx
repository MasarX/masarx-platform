jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: jest.fn(),
    push: jest.fn(),
    refresh: jest.fn(),
  }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/account/keys",
}));

import { randomBytes } from "node:crypto";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createUiClient } from "@masarx/api";
import { ApiKeys } from "../../apps/portal/app/account/_parts/api-keys";
import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { loadMessages } from "../../apps/portal/i18n";
import { renderWithIntl } from "./test-utils";

const mockedClient = createUiClient as unknown as jest.Mock;
// Made at runtime: a literal key would look like a leaked one.
const SECRET = `mxk_${randomBytes(32).toString("hex")}`;

const row = (values: object = {}) => ({
  id: "k-1",
  name: "Shop system",
  prefix: SECRET.slice(0, 12),
  rights: ["shipments.create", "shipments.read"],
  sender_name: null,
  owner_name: "Mona",
  created_at: "2026-12-01T08:00:00Z",
  last_used_at: "2026-12-20T08:00:00Z",
  expires_at: null,
  stopped_at: null,
  replaced: false,
  rate_limit_per_hour: 1000,
  problem: null,
  ...values,
});
const list = (values: object = {}) => ({
  enabled: true,
  max_active_keys: 5,
  total: 1,
  items: [row()],
  rights: ["shipments.create", "shipments.read"],
  senders: [{ id: "s-1", name: "North shop" }],
  ...values,
});

async function show(
  answers: Record<string, unknown>,
  {
    capabilities = ["client_api_keys.manage"],
    locale = "en" as "en" | "ar",
  } = {},
) {
  const rpc = jest.fn(async (name: string) => {
    const answer = answers[name];
    if (answer instanceof Error) throw answer;
    return answer;
  });
  mockedClient.mockReturnValue({ rpc });
  const view = await renderWithIntl(
    <PortalContextProvider
      value={{
        basePath: "/portal",
        timeZone: "Asia/Riyadh",
        organization: null,
        scopeType: "client",
        scopeId: "11111111-1111-4111-8111-111111111111",
        capabilities,
      }}
    >
      <ApiKeys />
    </PortalContextProvider>,
    {
      locale,
      messages: (await loadMessages(locale)) as Record<string, unknown>,
    },
  );
  return { rpc, view };
}
// A drawer that was open when a test ended leaves the page locked for the next one.
const person = () => userEvent.setup({ pointerEventsCheck: 0 });
const calls = (rpc: jest.Mock, name: string) =>
  rpc.mock.calls.filter(([called]) => called === name);

describe("the client's API keys", () => {
  // The list keeps the open row in the address.
  beforeEach(() => window.history.replaceState(null, "", "/"));

  test("needs the permission", async () => {
    const { rpc } = await show({}, { capabilities: [] });
    expect(screen.getByTestId("portal-account-keys-denied")).toBeVisible();
    expect(rpc).not.toHaveBeenCalled();
  });

  test("makes a key, shows it once and never tries twice", async () => {
    const user = person();
    const { rpc } = await show({
      client_api_keys_list_v1: list({ items: [], total: 0 }),
      client_api_keys_create_v1: { ok: true, secret: SECRET, key: row() },
    });
    await user.click(await screen.findByTestId("portal-keys-create"));
    const form = within(screen.getByTestId("portal-keys-form"));
    await user.click(form.getByRole("button", { name: "Create key" }));
    expect(form.getByText("Enter a name.")).toBeVisible();
    expect(form.getByText("Choose at least one.")).toBeVisible();
    expect(calls(rpc, "client_api_keys_create_v1")).toHaveLength(0);

    await user.type(form.getByLabelText("Name"), " Shop system ");
    await user.click(form.getByLabelText("Read shipment status"));
    await user.selectOptions(form.getByLabelText("Sender"), "s-1");
    await user.type(form.getByLabelText(/Last day/), "2027-01-31");
    await user.click(form.getByRole("button", { name: "Create key" }));

    expect(await screen.findByText(SECRET)).toBeVisible();
    expect(calls(rpc, "client_api_keys_create_v1")[0]!.slice(1)).toEqual([
      {
        p_args: {
          name: "Shop system",
          rights: ["shipments.read"],
          sender_id: "s-1",
          end_date: "2027-01-31",
          environment: "live",
        },
      },
      { retries: 0 },
    ]);
    expect(calls(rpc, "client_api_keys_list_v1").length).toBeGreaterThan(1);
    await user.click(screen.getByRole("button", { name: "I have copied it" }));
    expect(screen.queryByText(SECRET)).toBeNull();
  });

  test("offers only the rights the person holds and shows a refusal", async () => {
    const user = person();
    await show({
      client_api_keys_list_v1: list({ rights: ["shipments.read"] }),
      client_api_keys_create_v1: new Error("client_api_keys:too_many"),
    });
    await user.click(await screen.findByTestId("portal-keys-create"));
    const form = within(screen.getByTestId("portal-keys-form"));
    expect(form.queryByLabelText("Create shipments")).toBeNull();
    await user.type(form.getByLabelText("Name"), "Second");
    await user.click(form.getByLabelText("Read shipment status"));
    await user.click(form.getByRole("button", { name: "Create key" }));
    expect(
      await screen.findByText(
        "You have the most keys allowed. Stop one first.",
      ),
    ).toBeVisible();
  });

  test("replaces a key with the chosen overlap and stops it after a second press", async () => {
    const user = person();
    const { rpc } = await show({
      client_api_keys_list_v1: list(),
      client_api_keys_replace_v1: { ok: true, secret: SECRET, key: row() },
      client_api_keys_stop_v1: { ok: true },
    });
    await user.click((await screen.findAllByText("Shop system"))[0]!);
    const panel = within(await screen.findByTestId("portal-keys-panel"));
    await user.click(panel.getByRole("button", { name: "Replace" }));
    await user.selectOptions(
      panel.getByLabelText(/When should the old one stop/),
      "24",
    );
    await user.click(panel.getByRole("button", { name: "Create the new key" }));
    expect(await panel.findByText(SECRET)).toBeVisible();
    expect(calls(rpc, "client_api_keys_replace_v1")[0]!.slice(1)).toEqual([
      { p_args: { key_id: "k-1", overlap_hours: 24 } },
      { retries: 0 },
    ]);

    await user.click(panel.getByRole("button", { name: "Stop" }));
    expect(calls(rpc, "client_api_keys_stop_v1")).toHaveLength(0);
    await user.click(panel.getByRole("button", { name: "Stop this key" }));
    await waitFor(() =>
      expect(calls(rpc, "client_api_keys_stop_v1")[0]![1]).toEqual({
        p_args: { key_id: "k-1" },
      }),
    );
  });

  test("says why a key does not work and offers nothing on a stopped one", async () => {
    const user = person();
    await show({
      client_api_keys_list_v1: list({
        items: [
          row({ problem: "stopped", stopped_at: "2026-12-21T08:00:00Z" }),
        ],
      }),
    });
    await user.click((await screen.findAllByText("Shop system"))[0]!);
    const panel = within(await screen.findByTestId("portal-keys-panel"));
    expect(panel.getByText("This key was stopped.")).toBeVisible();
    expect(panel.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(panel.queryByRole("button", { name: "Replace" })).toBeNull();
  });

  test("offers no key while the delivery company has it off", async () => {
    await show({
      client_api_keys_list_v1: list({ enabled: false, items: [], total: 0 }),
    });
    expect(await screen.findByText(/has not turned on API keys/)).toBeVisible();
    expect(screen.queryByTestId("portal-keys-create")).toBeNull();
  });

  test("offers another try when the list cannot be read", async () => {
    await show({
      client_api_keys_list_v1: new Error("client_api_keys:not_allowed"),
    });
    expect(
      await screen.findByText(
        "Your role cannot do this.",
        {},
        { timeout: 5000 },
      ),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
  });

  test("reads in Arabic", async () => {
    const user = person();
    const { view } = await show(
      { client_api_keys_list_v1: list() },
      { locale: "ar" },
    );
    await user.click(await screen.findByTestId("portal-keys-create"));
    expect(screen.getByLabelText("إنشاء الشحنات")).toBeInTheDocument();
    expect(view.container.textContent).not.toMatch(
      /portal\.account|shipments\.(create|read)/,
    );
    expect(screen.getAllByText("يعمل").length).toBeGreaterThan(0);
  });
});
