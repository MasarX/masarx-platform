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
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createUiClient } from "@masarx/api";
import { ApiKeys } from "../../apps/portal/app/account/_parts/api-keys";
import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { loadMessages } from "../../apps/portal/i18n";
import { renderWithIntl } from "./test-utils";

const mockedClient = createUiClient as unknown as jest.Mock;
// Made at runtime: a literal key would look like a leaked one.
const SECRET = `mxk_${randomBytes(32).toString("hex")}`;

const returnsScope = {
  key: "returns.read",
  label_en: "Read returns",
  label_ar: "قراءة المرتجعات",
};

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
        userId: "user-1",
        organization: { id: "org-1", name: null },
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
    expect(form.queryByText("Network and request limits")).toBeNull();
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
        },
      },
      { retries: 0 },
    ]);
    expect(calls(rpc, "client_api_keys_list_v1").length).toBeGreaterThan(1);
    await user.click(screen.getByRole("button", { name: "I have copied it" }));
    expect(screen.queryByText(SECRET)).toBeNull();
  });

  test("uses eligible scope labels and never drops invalid limits on create", async () => {
    const user = person();
    const { rpc } = await show({
      client_api_keys_list_v1: list({
        rights: ["shipments.read", "returns.read", "reports.export"],
        scopes: [
          returnsScope,
          {
            key: "billing.read",
            label_en: "Read invoices",
            label_ar: "قراءة الفواتير",
          },
        ],
      }),
      client_api_keys_create_v1: { secret: SECRET, key: row() },
    });
    await user.click(await screen.findByTestId("portal-keys-create"));
    const form = within(screen.getByTestId("portal-keys-form"));
    expect(form.queryByLabelText("Read invoices")).toBeNull();
    expect(form.getByLabelText("reports.export")).toBeVisible();
    expect(form.getByLabelText("Read shipment status")).toBeVisible();
    await user.type(form.getByLabelText("Name"), "Returns");
    await user.click(form.getByLabelText("Read returns"));
    await user.click(form.getByText("Network and request limits"));
    const networks = form.getByLabelText(/Allowed IP ranges/);
    const hour = form.getByLabelText(/Hourly key quota/);
    const day = form.getByLabelText(/Daily key quota/);
    const submit = form.getByRole("button", { name: "Create key" });
    const change = (field: HTMLElement, value: string) =>
      fireEvent.change(field, { target: { value } });
    change(hour, "0");
    change(day, "1.5");
    await user.click(submit);
    expect(hour).toBeInvalid();
    expect(day).toBeInvalid();
    expect(calls(rpc, "client_api_keys_create_v1")).toHaveLength(0);
    change(hour, "٤٠");
    for (const value of ["2147483648", "1e3", " ", "-1"]) {
      change(day, value);
      await user.click(submit);
      expect(day).toBeInvalid();
    }
    change(day, "300");
    for (const value of [
      "192.0.2.1/24",
      "192.0.2.0/33",
      "300.0.0.0/8",
      "2001:db8::1/64",
      "2001::beef::/64",
      "::/129",
      "::/1.5",
      "192.0.2.0/24,xxx",
      Array(101).fill("::/0").join("\n"),
    ]) {
      change(networks, value);
      await user.click(submit);
      expect(networks).toBeInvalid();
    }
    expect(calls(rpc, "client_api_keys_create_v1")).toHaveLength(0);
    const ranges = ["192.0.2.0/24", "2001:db8::/32", "2001:db8::1/128"];
    change(networks, ranges.join("\n"));
    await user.click(submit);
    expect(await screen.findByText(SECRET)).toBeVisible();
    expect(calls(rpc, "client_api_keys_create_v1")).toEqual([
      [
        "client_api_keys_create_v1",
        {
          p_args: expect.objectContaining({
            rights: ["returns.read"],
            allowed_cidrs: ranges,
            quota_per_hour: 40,
            quota_per_day: 300,
          }),
        },
        { retries: 0 },
      ],
    ]);
  });

  test("opens only authorized ranges and pages hourly usage on demand", async () => {
    const user = person();
    const name = "client_api_keys_usage_v1";
    const items = Array.from({ length: 11 }, (_, index) => ({
      key_id: "k-1",
      organization_id: "org-1",
      bucket_start: `2026-12-01T${20 - index}:00:00+00:00`,
      scope_key: "returns.read",
      request_count: 100 + index,
      allowed_count: 80 + index,
      denied_count: 20,
    }));
    const answers = {
      client_api_keys_list_v1: list({
        scopes: [returnsScope],
        items: [
          row({
            problem: "quota_hour",
            rights: ["returns.read"],
            allowed_cidrs: ["2001:db8::/32"],
            allowlist_count: 1,
            quota_per_hour: 50,
            quota_per_day: 800,
            quota_projection: {
              hour_used: 50,
              day_used: 75,
              last_24h: 120,
              projected_hourly: 5,
            },
          }),
        ],
      }),
      [name]: { key_id: "k-1", items },
    };
    const { rpc } = await show(answers);
    await user.click((await screen.findAllByText("Shop system"))[0]!);
    const panel = within(await screen.findByTestId("portal-keys-panel"));
    expect(panel.getByText("This key reached its hourly quota.")).toBeVisible();
    expect(panel.getByText("Read returns")).toBeVisible();
    expect(
      panel.getByText("Projected per hour").nextElementSibling,
    ).toHaveTextContent("5");
    expect(
      panel.getByText("Source limit per hour").nextElementSibling,
    ).toHaveTextContent("1,000");
    expect(
      panel.getByText("Daily key quota").nextElementSibling,
    ).toHaveTextContent("800");
    await user.click(panel.getByText("View IP ranges"));
    expect(panel.getByText("2001:db8::/32")).toBeVisible();
    expect(calls(rpc, name)).toHaveLength(0);
    await user.click(panel.getByText("Usage history"));
    expect(await panel.findByText("100")).toBeVisible();
    expect(panel.queryByText("110")).toBeNull();
    expect(calls(rpc, name)[0]![1]).toEqual({
      p_args: { organization_id: "org-1", key_id: "k-1", offset: 0, limit: 11 },
    });
    answers[name] = { key_id: "k-1", items: items.slice(10) };
    await user.click(panel.getByRole("button", { name: "Next" }));
    expect(await panel.findByText("110")).toBeVisible();
    expect(calls(rpc, name)[1]![1].p_args.offset).toBe(10);
    expect(panel.getByRole("button", { name: "Next" })).toBeDisabled();
    answers[name] = { key_id: "k-1", items };
    await user.click(panel.getByRole("button", { name: "Previous" }));
    expect(await panel.findByText("100")).toBeVisible();
    expect(calls(rpc, name)[2]![1].p_args.offset).toBe(0);
  });

  test("localizes registry labels and a refused history read without retrying", async () => {
    const user = person();
    const { rpc } = await show(
      {
        client_api_keys_list_v1: list({
          rights: [],
          scopes: [returnsScope],
          items: [
            row({
              rights: ["returns.read"],
              quota_projection: { day_used: 0 },
              problem: "quota_day",
            }),
          ],
        }),
        client_api_keys_usage_v1: new Error("client_api_keys:not_allowed"),
      },
      { locale: "ar" },
    );
    await user.click((await screen.findAllByText("Shop system"))[0]!);
    const panel = within(await screen.findByTestId("portal-keys-panel"));
    expect(screen.queryByTestId("portal-keys-create")).toBeNull();
    expect(panel.getByText("قراءة المرتجعات")).toBeVisible();
    expect(panel.getByText("استنفد المفتاح حصته لهذا اليوم.")).toBeVisible();
    await user.click(panel.getByText("سجل الاستخدام"));
    expect(
      await panel.findByText("ليست لديك صلاحية عرض استخدام هذا المفتاح."),
    ).toBeVisible();
    expect(calls(rpc, "client_api_keys_usage_v1")).toHaveLength(1);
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

  test.each([
    ["quota_hour", true],
    ["quota_day", true],
    [null, false],
  ] as const)(
    "rotation at %s with all rights = %s",
    async (problem, eligible) => {
      const rights = ["shipments.read", returnsScope.key];
      const items = [row({ rights, problem })];
      const choices = eligible ? rights : ["shipments.read"];
      await show({ client_api_keys_list_v1: list({ rights: choices, items }) });
      await person().click((await screen.findAllByText("Shop system"))[0]!);
      const panel = within(await screen.findByTestId("portal-keys-panel"));
      const replace = panel.queryByRole("button", { name: "Replace" });
      expect(Boolean(replace)).toBe(eligible);
    },
  );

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
