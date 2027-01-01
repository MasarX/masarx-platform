jest.mock("@masarx/auth/browser", () => ({ createBrowserClient: jest.fn() }));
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
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createBrowserClient } from "@masarx/auth/browser";
import { ApiKeys } from "../../apps/portal/app/account/_parts/api-keys";
import { PortalContextProvider } from "../../apps/portal/app/_kit/portal-context";
import { loadMessages } from "../../apps/portal/i18n";
import { renderWithIntl } from "./test-utils";

// Made at runtime: a literal key would look like a leaked one.
const SECRET = `mxk_${randomBytes(32).toString("hex")}`;

const CLIENT = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const ORG = "33333333-3333-4333-8333-333333333333";
const SESSION = "44444444-4444-4444-8444-444444444444";
const OTHER = "55555555-5555-4555-8555-555555555555";
const session = (userId = USER, sessionId = SESSION, exp = 100) => ({
  user: { id: userId },
  access_token: [
    "header",
    btoa(JSON.stringify({ sub: userId, session_id: sessionId, exp })),
    "signature",
  ].join("."),
});
type Session = ReturnType<typeof session> | null;

const row = (values: object = {}) => ({
  id: "k-1",
  client_id: CLIENT,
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
    initial = session() as Session,
    scopeType = "client",
    sessionId = SESSION as string | null,
    locale = "en" as "en" | "ar",
  } = {},
) {
  let live = initial;
  let listener: ((event: string, current: Session) => void) | undefined;
  const unsubscribe = jest.fn();
  const auth = {
    getSession: jest.fn(async () => ({ data: { session: live }, error: null })),
    getUser: jest.fn(async () => ({ data: { user: live?.user }, error: null })),
    onAuthStateChange: jest.fn((callback: typeof listener) => {
      listener = callback;
      listener?.("INITIAL_SESSION", live);
      return { data: { subscription: { unsubscribe } } };
    }),
  };
  const me = {
    user: { id: USER },
    org: { id: ORG },
    access_scope: { scope_type: "client", scope_id: CLIENT },
    capabilities,
  };
  const rpc = jest.fn<
    Promise<{ data: unknown; error: unknown }>,
    [string, unknown, unknown]
  >(async (name) => {
    const answer = name === "ui_me_v1" ? me : await answers[name];
    return answer instanceof Error
      ? { data: null, error: answer }
      : { data: answer, error: null };
  });
  (createBrowserClient as jest.Mock).mockReturnValue({
    auth,
    rpc(name: string, args: unknown) {
      if (name === "ui_saved_views_v1")
        return Promise.resolve({
          data: { views: [], default_view_id: null, can_share: false },
          error: null,
        });
      const options: Record<string, unknown> = {};
      return {
        setHeader(key: string, value: string) {
          options[key] = value;
          return this;
        },
        retry(enabled: boolean) {
          options.retry = enabled;
          return this;
        },
        abortSignal(signal: AbortSignal) {
          options.signal = signal;
          return this;
        },
        then(
          resolve: (result: unknown) => void,
          reject: (cause: unknown) => void,
        ) {
          return rpc(name, args, options).then(resolve, reject);
        },
      };
    },
  });
  const page = (scopeId: string) => (
    <PortalContextProvider
      value={{
        basePath: "/portal",
        timeZone: "Asia/Riyadh",
        userId: USER,
        organization: { id: ORG, name: null },
        scopeType,
        scopeId,
        capabilities,
      }}
    >
      <ApiKeys sessionId={sessionId} />
    </PortalContextProvider>
  );
  const view = await renderWithIntl(page(CLIENT), {
    locale,
    messages: (await loadMessages(locale)) as Record<string, unknown>,
  });
  return {
    rpc,
    view,
    auth,
    unsubscribe,
    me,
    page,
    change(next: Session, event?: string) {
      live = next;
      if (event) act(() => listener?.(event, next));
    },
  };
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
          client_id: CLIENT,
          name: "Shop system",
          rights: ["shipments.read"],
          sender_id: "s-1",
          end_date: "2027-01-31",
        },
      },
      {
        retry: false,
        Authorization: `Bearer ${session().access_token}`,
        signal: expect.any(AbortSignal),
      },
    ]);
    expect(calls(rpc, "client_api_keys_list_v1").length).toBeGreaterThan(1);
    expect(calls(rpc, "client_api_keys_list_v1")[0]![1]).toEqual({
      p_args: { client_id: CLIENT, limit: 200 },
    });
    for (const [, , options] of rpc.mock.calls) {
      expect(options).toMatchObject({
        Authorization: `Bearer ${session().access_token}`,
      });
    }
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
      { p_args: { client_id: CLIENT, key_id: "k-1", overlap_hours: 24 } },
      {
        retry: false,
        Authorization: `Bearer ${session().access_token}`,
        signal: expect.any(AbortSignal),
      },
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

async function prepareCreate() {
  const user = person();
  await user.click(await screen.findByTestId("portal-keys-create"));
  const form = within(screen.getByTestId("portal-keys-form"));
  await user.type(form.getByLabelText("Name"), "Shop");
  await user.click(form.getByLabelText("Read shipment status"));
  return () => user.click(form.getByRole("button", { name: "Create key" }));
}

describe("API key session isolation", () => {
  beforeEach(() => window.history.replaceState(null, "", "/"));

  test("rejects a different signed-in user before listing keys", async () => {
    const { rpc } = await show(
      { client_api_keys_list_v1: list() },
      { initial: session(OTHER, OTHER) },
    );
    expect(calls(rpc, "client_api_keys_list_v1")).toHaveLength(0);
    expect(
      await screen.findByTestId("portal-keys-session-ended"),
    ).toBeVisible();
  });

  test("prevents a stale form from issuing a key after a silent cookie switch", async () => {
    const { change, rpc } = await show({
      client_api_keys_list_v1: list(),
      client_api_keys_create_v1: { ok: true, secret: SECRET, key: row() },
    });
    const submit = await prepareCreate();
    change(session(OTHER, OTHER));
    await submit();
    expect(calls(rpc, "client_api_keys_create_v1")).toHaveLength(0);
    expect(
      await screen.findByTestId("portal-keys-session-ended"),
    ).toBeVisible();
  });

  test.each(["Replace", "Stop"])(
    "blocks %s after a same-user session replacement",
    async (action) => {
      const { change, rpc } = await show({ client_api_keys_list_v1: list() });
      const user = person();
      await user.click((await screen.findAllByText("Shop system"))[0]!);
      const panel = within(await screen.findByTestId("portal-keys-panel"));
      await user.click(panel.getByRole("button", { name: action }));
      change(session(USER, OTHER));
      await user.click(
        panel.getByRole("button", {
          name: action === "Stop" ? "Stop this key" : "Create the new key",
        }),
      );
      expect(
        calls(rpc, "client_api_keys_" + action.toLowerCase() + "_v1"),
      ).toHaveLength(0);
      expect(
        await screen.findByTestId("portal-keys-session-ended"),
      ).toBeVisible();
    },
  );

  test("keeps the shown secret through refresh and clears it on sign-out", async () => {
    const { change, unsubscribe, auth } = await show({
      client_api_keys_list_v1: list(),
      client_api_keys_create_v1: { ok: true, secret: SECRET, key: row() },
    });
    const submit = await prepareCreate();
    await submit();
    expect(await screen.findByText(SECRET)).toBeVisible();
    const refreshed = session(USER, SESSION, 200);
    await act(async () => change(refreshed, "TOKEN_REFRESHED"));
    expect(auth.getUser).toHaveBeenCalledWith(refreshed.access_token);
    expect(screen.getByText(SECRET)).toBeVisible();
    change(null, "SIGNED_OUT");
    expect(screen.queryByText(SECRET)).toBeNull();
    expect(screen.queryByTestId("portal-keys-ready")).toBeNull();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  test("discards a late create result even if the original session comes back", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    const { change, rpc } = await show({
      client_api_keys_list_v1: list(),
      client_api_keys_create_v1: pending,
    });
    const submit = await prepareCreate();
    await submit();
    expect(calls(rpc, "client_api_keys_create_v1")).toHaveLength(1);
    change(session(OTHER, OTHER), "SIGNED_IN");
    change(session(), "SIGNED_IN");
    await act(async () => finish({ ok: true, secret: SECRET, key: row() }));
    expect(screen.queryByText(SECRET)).toBeNull();
    expect(calls(rpc, "client_api_keys_list_v1")).toHaveLength(1);
  });

  test.each([
    { scopeType: "tenant" },
    { sessionId: null },
    { initial: null },
    { initial: session(USER, "") },
  ])(
    "fails closed when session or client scope is unavailable (%#)",
    async (options) => {
      const { rpc } = await show({}, { ...options, locale: "ar" });
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "تعذّر التحقق من حسابك",
      );
      expect(rpc).not.toHaveBeenCalled();
    },
  );

  test.each([
    "user",
    "organization",
    "scope type",
    "client",
    "capability",
    "auth error",
  ])("requires a live match for %s before submitting", async (field) => {
    const { auth, rpc, me } = await show({ client_api_keys_list_v1: list() });
    const submit = await prepareCreate();
    if (field === "user")
      auth.getUser.mockResolvedValue({
        data: { user: { id: OTHER } },
        error: null,
      });
    if (field === "organization") me.org.id = OTHER;
    if (field === "scope type") me.access_scope.scope_type = "sender";
    if (field === "client") me.access_scope.scope_id = OTHER;
    if (field === "capability") me.capabilities = [];
    if (field === "auth error")
      auth.getUser.mockRejectedValue(new Error("verification failed"));
    await submit();
    expect(
      await screen.findByTestId("portal-keys-session-ended"),
    ).toBeVisible();
    expect(calls(rpc, "client_api_keys_create_v1")).toHaveLength(0);
  });

  test("drops the former client's cache and secret when the page scope changes", async () => {
    const answers = {
      client_api_keys_list_v1: list(),
      client_api_keys_create_v1: { ok: true, secret: SECRET, key: row() },
    };
    const { view, page, me, rpc } = await show(answers);
    const submit = await prepareCreate();
    await submit();
    expect(await screen.findByText(SECRET)).toBeVisible();
    me.access_scope.scope_id = OTHER;
    answers.client_api_keys_list_v1 = list({
      items: [row({ name: "New shop", client_id: OTHER })],
    });
    view.rerender(page(OTHER));
    expect(screen.queryByText(SECRET)).toBeNull();
    expect(screen.queryByText("Shop system")).toBeNull();
    expect((await screen.findAllByText("New shop")).length).toBeGreaterThan(0);
    expect(calls(rpc, "client_api_keys_list_v1").at(-1)![1]).toEqual({
      p_args: { limit: 200, client_id: OTHER },
    });
  });

  test("checks a silent sign-out when the tab regains focus", async () => {
    const { change } = await show({ client_api_keys_list_v1: list() });
    expect(await screen.findByTestId("portal-keys-create")).toBeVisible();
    change(null);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(screen.queryByText("Shop system")).toBeNull();
    expect(screen.getByTestId("portal-keys-session-ended")).toBeVisible();
  });

  test("discards a list if the session silently changes in flight", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    const { change, rpc } = await show({ client_api_keys_list_v1: pending });
    await waitFor(() =>
      expect(calls(rpc, "client_api_keys_list_v1")).toHaveLength(1),
    );
    change(session(USER, OTHER));
    await act(async () => finish(list()));
    expect(screen.queryByText("Shop system")).toBeNull();
    expect(screen.getByTestId("portal-keys-session-ended")).toBeVisible();
  });

  test("ignores a replacement issued before live client access changed", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    const { me, rpc } = await show({
      client_api_keys_list_v1: list(),
      client_api_keys_replace_v1: pending,
    });
    const user = person();
    await user.click((await screen.findAllByText("Shop system"))[0]!);
    const panel = within(await screen.findByTestId("portal-keys-panel"));
    await user.click(panel.getByRole("button", { name: "Replace" }));
    await user.click(panel.getByRole("button", { name: "Create the new key" }));
    expect(calls(rpc, "client_api_keys_replace_v1")).toHaveLength(1);
    me.access_scope.scope_id = OTHER;
    await act(async () => finish({ ok: true, key: row(), secret: SECRET }));
    expect(screen.queryByText(SECRET)).toBeNull();
    expect(screen.queryByTestId("portal-keys-panel")).toBeNull();
    expect(calls(rpc, "client_api_keys_list_v1")).toHaveLength(1);
  });

  test("does not present a key returned for a different client", async () => {
    await show({
      client_api_keys_list_v1: list(),
      client_api_keys_create_v1: {
        ok: true,
        key: row({ client_id: OTHER }),
        secret: SECRET,
      },
    });
    const submit = await prepareCreate();
    await submit();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Your role cannot do this.",
    );
    expect(screen.queryByText(SECRET)).toBeNull();
  });
});
