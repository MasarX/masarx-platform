const mockInvoke = jest.fn();
jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));
jest.mock("@masarx/auth/browser", () => ({
  createBrowserClient: () => ({ functions: { invoke: mockInvoke } }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: jest.fn(),
    push: jest.fn(),
    refresh: jest.fn(),
  }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/account",
}));

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createUiClient } from "@masarx/api";
import { MyAccount } from "../../apps/portal/app/account/_parts/my-account";
import { StatusUpdates } from "../../apps/portal/app/account/_parts/status-updates";
import { Team } from "../../apps/portal/app/account/_parts/team";
import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { loadMessages } from "../../apps/portal/i18n";
import { renderWithIntl } from "./test-utils";

const mockedClient = createUiClient as unknown as jest.Mock;
const CLIENT = "11111111-1111-4111-8111-111111111111";
const ALL = ["client_team.manage", "client_updates.manage"];

async function show(
  node: React.ReactElement,
  answers: Record<string, unknown>,
  { capabilities = ALL, locale = "en" as "en" | "ar" } = {},
) {
  const rpc = jest.fn(async (name: string) => {
    const answer = answers[name];
    if (answer instanceof Error) throw answer;
    return answer ?? { ok: true };
  });
  mockedClient.mockReturnValue({ rpc });
  await renderWithIntl(
    <PortalContextProvider
      value={{
        basePath: "/portal",
        timeZone: "Asia/Riyadh",
        organization: null,
        scopeType: "client",
        scopeId: CLIENT,
        capabilities,
      }}
    >
      {node}
    </PortalContextProvider>,
    {
      locale,
      messages: (await loadMessages(locale)) as Record<string, unknown>,
    },
  );
  return rpc;
}
const sent = (rpc: jest.Mock, name: string) =>
  rpc.mock.calls
    .filter(([called]) => called === name)
    .map(([, args]) => args?.p_args);

const member = (values: object) => ({
  user_id: "u-1",
  email: "sara@example.test",
  full_name: "Sara",
  role: "sender_user",
  sender_id: "s-1",
  sender_name: "North shop",
  status: "active",
  last_login_at: null,
  created_at: "2026-12-01T08:00:00Z",
  is_self: false,
  ...values,
});
const TEAM = {
  client_team_list_v1: {
    members: [
      member({}),
      member({
        user_id: "u-2",
        email: "me@example.test",
        full_name: "Mona",
        role: "client_admin",
        sender_id: null,
        sender_name: null,
        is_self: true,
      }),
    ],
    senders: [
      { id: "s-1", name: "North shop" },
      { id: "s-2", name: "South shop" },
    ],
  },
};
const ACCOUNT = {
  my_account_v1: {
    email: "mona@example.test",
    full_name: "Mona",
    phone_number: null as string | null,
    phone_confirmed: false,
    language: "en",
    notices: { request_reply: ["email"] },
    events: ["shipment_delivered", "request_reply"],
    channels: ["email", "whatsapp"],
  },
};
const UPDATES = {
  client_updates_read_v1: {
    enabled: true,
    url: "https://hooks.example.test/a",
    url_host: "hooks.example.test",
    url_hidden: false,
    status_mode: "all",
    statuses: [],
    status_options: ["delivered", "in_transit"],
    internal_changes: false,
    operator_sign_in: true,
    signing: false,
    signing_since: null,
    previous_key_until: null,
  },
  client_updates_deliveries_v1: {
    total: 1,
    items: [
      {
        id: "d-1",
        created_at: "2026-12-20T08:00:00Z",
        completed_at: null,
        state: "failed",
        response_code: 500,
        latency_ms: 900,
        attempts: 3,
        problem: "refused",
        kind: "internal",
        shipment_status: "delivered",
        tracking_number: "TRACK-1",
      },
    ],
  },
  client_updates_rotate_key_v1: { ok: true, secret: "shown-once" },
};

beforeEach(() => {
  mockInvoke.mockReset();
  window.history.replaceState(null, "", "/");
});

describe("the client's team", () => {
  test("needs the permission", async () => {
    const rpc = await show(<Team />, TEAM, { capabilities: [] });
    expect(
      screen.getByTestId("portal-account-team-denied"),
    ).toBeInTheDocument();
    expect(rpc).not.toHaveBeenCalled();
  });

  test("invites a sender's person through the shared service", async () => {
    mockInvoke.mockResolvedValue({ data: { ok: true }, error: null });
    await show(<Team />, TEAM);
    const invite = await screen.findByTestId("portal-team-invite");
    await waitFor(() => expect(invite).toBeEnabled());
    await userEvent.click(invite);
    const form = within(screen.getByTestId("portal-team-invite-form"));
    await userEvent.click(
      form.getByRole("button", { name: "Send invitation" }),
    );
    expect(form.getByText("Enter a valid email.")).toBeInTheDocument();
    expect(mockInvoke).not.toHaveBeenCalled();
    await userEvent.type(form.getByLabelText("Name"), "Omar");
    await userEvent.type(form.getByLabelText("Email"), "Omar@Example.test");
    await userEvent.selectOptions(form.getByLabelText("Sender"), "s-2");
    await userEvent.click(
      form.getByRole("button", { name: "Send invitation" }),
    );
    expect(await screen.findByText(/Invitation sent to/)).toBeInTheDocument();
    expect(mockInvoke).toHaveBeenCalledWith("tenant-user-invite", {
      body: {
        email: "omar@example.test",
        full_name: "Omar",
        role_key: "sender_user",
        access_scope_type: "sender",
        access_scope_id: "s-2",
        send_invite_email: true,
        invite_redirect_to: `${window.location.origin}/portal/auth/callback`,
      },
    });
  });

  test("shows why an invitation was refused", async () => {
    mockInvoke.mockResolvedValue({
      data: null,
      error: Object.assign(new Error("non-2xx"), {
        context: {
          json: async () => ({
            error: { code: "x", message: "client_team:email_unavailable" },
          }),
        },
      }),
    });
    await show(<Team />, TEAM);
    const invite = await screen.findByTestId("portal-team-invite");
    await waitFor(() => expect(invite).toBeEnabled());
    await userEvent.click(invite);
    const form = within(screen.getByTestId("portal-team-invite-form"));
    await userEvent.type(form.getByLabelText("Name"), "Omar");
    await userEvent.type(form.getByLabelText("Email"), "omar@example.test");
    await userEvent.selectOptions(form.getByLabelText("Role"), "client_admin");
    await userEvent.click(
      form.getByRole("button", { name: "Send invitation" }),
    );
    expect(await form.findByRole("alert")).toHaveTextContent(
      "This email cannot be invited.",
    );
    expect(mockInvoke.mock.calls[0][1].body).toMatchObject({
      access_scope_type: "client",
      access_scope_id: CLIENT,
    });
  });

  test("changes a role and turns access off only after a second press", async () => {
    const rpc = await show(<Team />, TEAM);
    await userEvent.click((await screen.findAllByText("Sara"))[0]!);
    const panel = within(await screen.findByTestId("portal-team-member"));
    await userEvent.selectOptions(panel.getByLabelText("Role"), "client_admin");
    await userEvent.click(panel.getByRole("button", { name: "Save role" }));
    await waitFor(() =>
      expect(sent(rpc, "client_team_change_role_v1")).toEqual([
        { target_user_id: "u-1", role: "client_admin" },
      ]),
    );
    await userEvent.click(
      panel.getByRole("button", { name: "Turn access off" }),
    );
    expect(sent(rpc, "client_team_set_active_v1")).toEqual([]);
    await userEvent.click(
      panel.getByRole("button", { name: "Turn access off" }),
    );
    await waitFor(() =>
      expect(sent(rpc, "client_team_set_active_v1")).toEqual([
        { target_user_id: "u-1", active: false },
      ]),
    );
  });

  test("offers no change to the own account, in Arabic", async () => {
    await show(<Team />, TEAM, { locale: "ar" });
    await userEvent.click((await screen.findAllByText("Mona"))[0]!);
    const panel = within(await screen.findByTestId("portal-team-member"));
    expect(
      panel.getByText("هذا حسابك. يستطيع مسؤول آخر تغيير دورك."),
    ).toBeInTheDocument();
    expect(panel.queryByRole("button")).not.toBeInTheDocument();
  });
});

describe("my account", () => {
  test("saves the details and the message choices", async () => {
    const rpc = await show(<MyAccount />, ACCOUNT, { capabilities: [] });
    const save = await screen.findByTestId("portal-account-save");
    expect(save).toBeDisabled();
    expect(
      screen.queryByTestId("portal-account-tab-team"),
    ).not.toBeInTheDocument();
    await userEvent.type(
      screen.getByLabelText("Mobile number"),
      "+966500000000",
    );
    const delivered = within(
      screen.getByRole("group", { name: "A shipment is delivered" }),
    );
    // Was chosen together with a new number: a phone channel now waits until the number is confirmed.
    expect(delivered.getByLabelText("WhatsApp")).toBeDisabled();
    expect(screen.getByText(/Save the number first/)).toBeInTheDocument();
    await userEvent.click(delivered.getByLabelText("Email"));
    await userEvent.click(save);
    await waitFor(() =>
      expect(sent(rpc, "my_account_update_v1")).toEqual([
        {
          full_name: "Mona",
          phone_number: "+966500000000",
          language: "en",
          notices: {
            request_reply: ["email"],
            shipment_delivered: ["email"],
          },
        },
      ]),
    );
  });

  test("confirms the saved number with a code before WhatsApp can be chosen", async () => {
    const saved = { ...ACCOUNT.my_account_v1, phone_number: "+966500000000" };
    const answers: Record<string, unknown> = {
      my_account_v1: saved,
      my_account_phone_code_send_v1: { ok: true },
      my_account_phone_code_confirm_v1: {
        ok: false,
        error: { code: "code_wrong" },
      },
    };
    const rpc = await show(<MyAccount />, answers, { capabilities: [] });
    await userEvent.click(
      await screen.findByRole("button", { name: "Send code on WhatsApp" }),
    );
    expect(sent(rpc, "my_account_phone_code_send_v1")).toEqual([
      { channel: "whatsapp" },
    ]);
    await userEvent.type(await screen.findByLabelText("Code"), "111111{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This code is not right.",
    );
    answers.my_account_phone_code_confirm_v1 = { ok: true };
    answers.my_account_v1 = { ...saved, phone_confirmed: true };
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(
      await screen.findByText("This number is confirmed."),
    ).toBeInTheDocument();
    expect(
      within(
        screen.getByRole("group", { name: "A shipment is delivered" }),
      ).getByLabelText("WhatsApp"),
    ).toBeEnabled();
    expect(sent(rpc, "my_account_update_v1")).toEqual([]);
  });

  test("shows a refusal in plain Arabic", async () => {
    await show(
      <MyAccount />,
      {
        ...ACCOUNT,
        my_account_update_v1: new Error("my_account:invalid_phone"),
      },
      { locale: "ar" },
    );
    await userEvent.type(await screen.findByLabelText("رقم الجوال"), "12");
    await userEvent.click(screen.getByTestId("portal-account-save"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "أدخل الرقم مع علامة + ورمز الدولة.",
    );
  });
});

describe("status updates to the client's system", () => {
  test("needs the permission", async () => {
    await show(<StatusUpdates />, UPDATES, { capabilities: [] });
    expect(
      screen.getByTestId("portal-account-updates-denied"),
    ).toBeInTheDocument();
  });

  test("warns about the lost sign-in and saves the choices", async () => {
    const rpc = await show(<StatusUpdates />, UPDATES);
    const url = await screen.findByLabelText("Address that receives them");
    await userEvent.clear(url);
    await userEvent.type(url, "http://new.example.test");
    expect(screen.getByText(/will be removed/)).toBeInTheDocument();
    await userEvent.click(screen.getByTestId("portal-updates-save"));
    expect(sent(rpc, "client_updates_save_v1")).toEqual([]);
    await userEvent.clear(url);
    await userEvent.type(url, "https://new.example.test");
    await userEvent.selectOptions(
      screen.getByLabelText("Which statuses"),
      "allowlist",
    );
    await userEvent.click(screen.getByLabelText("Delivered"));
    await userEvent.click(screen.getByLabelText(/Also send changes/));
    await userEvent.click(screen.getByTestId("portal-updates-save"));
    await waitFor(() =>
      expect(sent(rpc, "client_updates_save_v1")).toEqual([
        {
          enabled: true,
          url: "https://new.example.test",
          status_mode: "allowlist",
          statuses: ["delivered"],
          internal_changes: true,
        },
      ]),
    );
  });

  test("names only the server of an address the delivery company set, and keeps it", async () => {
    const rpc = await show(
      <StatusUpdates />,
      {
        ...UPDATES,
        client_updates_read_v1: {
          ...UPDATES.client_updates_read_v1,
          url: null,
          url_hidden: true,
        },
      },
      { locale: "ar" },
    );
    const url = await screen.findByLabelText("العنوان الذي يستقبلها");
    expect(url).toHaveValue("");
    expect(screen.getByText(/hooks\.example\.test/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "إرسال تجربة" })).toBeEnabled();
    await userEvent.click(screen.getByLabelText(/إرسال التغييرات/));
    await userEvent.click(screen.getByTestId("portal-updates-save"));
    await waitFor(() =>
      expect(sent(rpc, "client_updates_save_v1")).toHaveLength(1),
    );
    expect(sent(rpc, "client_updates_save_v1")[0].url).toBeUndefined();
  });

  test("shows a new key once, sends a test and sends a failed update again", async () => {
    const rpc = await show(<StatusUpdates />, UPDATES);
    await userEvent.click(
      await screen.findByRole("button", { name: "Create a key" }),
    );
    expect(await screen.findByText("shown-once")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Send a test" }));
    await waitFor(() =>
      expect(sent(rpc, "client_updates_test_v1")).toEqual([{}]),
    );
    await userEvent.click(screen.getByRole("button", { name: /Dec 20/ }));
    await userEvent.click(
      await screen.findByRole("button", { name: "Send again" }),
    );
    await waitFor(() =>
      expect(sent(rpc, "client_updates_retry_v1")).toEqual([
        { delivery_id: "d-1" },
      ]),
    );
  });

  test("reads in Arabic", async () => {
    await show(<StatusUpdates />, UPDATES, { locale: "ar" });
    expect(
      await screen.findByText("التحديثات المرسلة إلى نظامك"),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole("button", { name: "إرسال تجربة" }),
    ).toBeInTheDocument();
  });
});
