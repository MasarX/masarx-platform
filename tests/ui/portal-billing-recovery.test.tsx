import React from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { billingAccess } from "../../apps/portal/app/billing/access";
import { loadBilling } from "../../apps/portal/app/billing/overview";
import { BillingScreen } from "../../apps/portal/app/billing/recovery";
import { Frame } from "../../apps/portal/app/_frame/frame";
import { ToastHost } from "../../packages/ui/src/use-toast";
import en from "../../apps/portal/messages/areas/en/billing.json";
import ar from "../../apps/portal/messages/areas/ar/billing.json";
import enFrame from "../../apps/portal/messages/areas/en/frame.json";
import arFrame from "../../apps/portal/messages/areas/ar/frame.json";

let mockPath = "/";
const mockRefresh = jest.fn();
const mockMe = jest.fn();
const mockAlert = jest.fn();
const mockRevoke = jest.fn();
let mockSession: (event: string, session: { user: { id: string } }) => void;
jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: () => ({
    me: mockMe, entitlementSummary: mockRead, listNotifications: async () => ({ items: [] }),
    tenantSupportAlert: mockAlert, revokeTenantSupport: mockRevoke,
  }),
}));
jest.mock("@masarx/auth/browser", () => ({
  createBrowserClient: () => ({ auth: { onAuthStateChange: (cb: typeof mockSession) => {
    mockSession = cb;
    return { data: { subscription: { unsubscribe: jest.fn() } } };
  } } }),
}));
const mockRead = jest.fn();
const mockRpc = jest.fn();
jest.mock("@masarx/api/server", () => ({
  createUiServerClient: () => ({ entitlementSummary: mockRead, rpc: mockRpc }),
}));
jest.mock("next/navigation", () => ({ usePathname: () => mockPath, useSearchParams: () => "", useRouter: () => ({ refresh: mockRefresh }) }));
jest.mock("../../packages/ui/src/read-registry-client", () => ({ useReadRegistry: () => ({ data: {}, isError: false }) }));

const organization_id = "00000000-0000-4000-8000-000000000011";
const manager = ["saas_billing.read", "saas_billing.write"];
const overview = {
  organization_id,
  subscription: { plan: { name_en: "Standard", name_ar: "قياسية" } },
  usage: [{ key: "seats", kind: "gauge", name_en: "Seats", name_ar: "المقاعد", used: 12, limit: 10 }],
  profile: { billing_email: "sensitive@example.test" },
  invoices: [{ id: "private-invoice" }],
};
function identity(capabilities = manager, isRtl = false, scope_type = "tenant") {
  return {
    hasSession: true, sessionUserId: "caller", isRtl, contextError: null,
    me: { user: { id: "caller" }, org: { id: organization_id }, capabilities, access_scope: { scope_type, scope_id: null } },
  } as Parameters<typeof billingAccess>[0];
}
const origin = process.env.CONSOLE_V2_ORIGIN;
beforeEach(() => {
  mockPath = "/";
  jest.resetAllMocks();
  process.env.CONSOLE_V2_ORIGIN = "https://console.example.test";
  mockRead.mockResolvedValue({ organization_id, state: "hard_limit", recovery_href: "https://wrong.example.test" });
  mockRpc.mockResolvedValue(overview);
  mockMe.mockResolvedValue(identity().me);
  mockAlert.mockResolvedValue({ active: false });
});
afterEach(() => {
  if (origin === undefined) delete process.env.CONSOLE_V2_ORIGIN;
  else process.env.CONSOLE_V2_ORIGIN = origin;
});

async function show(context = identity()) {
  const rtl = context.isRtl;
  const access = await billingAccess(context);
  const page = mockPath === "/billing" ? <BillingScreen view={await loadBilling(context)} /> : <button>New shipment</button>;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const frame = (content: React.ReactNode) => (
    <QueryClientProvider client={client}>
      <NextIntlClientProvider locale={rtl ? "ar" : "en"} messages={{ portal: { billing: rtl ? ar : en, frame: rtl ? arFrame : enFrame } }}>
        <ToastHost>
          <Frame
            appName="Portal" locale={rtl ? "ar" : "en"} basePath="/portal" organizationId={organization_id}
            sections={[]} skipLink={null} capabilities={context.me!.capabilities!} billing={access}
            account={{ id: "caller", name: null, email: null, organization: null, scopeType: context.me!.access_scope!.scope_type ?? null, scopeId: null,
              scopeName: null, signOut: null, requestAccess: null, details: [] }}
          >
            {content}
          </Frame>
        </ToastHost>
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
  const root = render(frame(page));
  return { ...root, navigate(path: string, content: React.ReactNode = <button>New shipment</button>) {
    mockPath = path;
    root.rerender(frame(content));
  } };
}

function follow(label: string) {
  const link = screen.getByRole("link", { name: label });
  let href = "";
  link.addEventListener("click", event => { event.preventDefault(); href = link.getAttribute("href")!; }, { once: true });
  fireEvent.click(link);
  return href;
}

test.each([false, true])("follows recovery from the blocked frame to billing and Console, RTL=%s", async rtl => {
  const copy = rtl ? ar : en;
  const title = (rtl ? arFrame : enFrame).titles.billing;
  const context = identity(manager, rtl);
  const root = await show(context);
  expect(screen.queryByText("New shipment")).toBeNull();
  expect(mockRead).toHaveBeenCalledWith(organization_id);
  expect(mockRpc).not.toHaveBeenCalled();
  mockPath = follow(title);
  expect(mockPath).toBe("/billing");
  root.unmount();
  await show(context);
  expect(mockRpc).toHaveBeenCalledWith("saas_billing_overview_v1");
  expect(screen.getByText(rtl ? "قياسية" : "Standard")).toBeVisible();
  expect(screen.getByText(rtl ? "المقاعد" : "Seats")).toBeVisible();
  expect(screen.getByText("12").tagName).toBe("BDI");
  expect(screen.getByText("10")).toBeVisible();
  expect(screen.queryByRole("link", { name: title })).toBeNull();
  expect(follow(copy.manage)).toBe("https://console.example.test/platform/subscription");
  expect(JSON.stringify(await loadBilling(context))).not.toMatch(/sensitive|private-invoice|wrong.example/);
});

test.each(["tenant", "sender"])("no overview or recovery link for unauthorized %s", async scope => {
  mockPath = "/billing";
  await show(identity(scope === "tenant" ? [] : ["*"], true, scope));
  expect(screen.getByText(ar.hard_limit, { exact: false })).toHaveTextContent(ar.contact);
  expect(screen.getByRole("status")).toHaveTextContent(ar.denied);
  expect(mockRpc).not.toHaveBeenCalled();
  expect(screen.queryByText(ar.manage)).toBeNull();
  expect(screen.queryByText("قياسية")).toBeNull();
});

test("readers can check usage and contact their administrator without a management link", async () => {
  mockPath = "/billing";
  await show(identity(["saas_billing.read"]));
  expect(screen.getByText("Seats")).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent(en.contact);
  expect(screen.queryByText(en.manage)).toBeNull();
});

test("the overview can refuse a manager without disclosing billing fields", async () => {
  mockPath = "/billing";
  mockRpc.mockRejectedValue({ code: "42501", message: "private-invoice" });
  await show();
  expect(screen.getByRole("status")).toHaveTextContent(en.contact);
  expect(screen.queryByText(/Standard|private-invoice|Manage subscription/)).toBeNull();
});

test("a failed summary is closed until retry restores healthy access", async () => {
  mockRead.mockRejectedValueOnce(new Error("private-invoice"));
  const root = await show();
  expect(screen.getByRole("alert")).toHaveTextContent(en.failed);
  expect(screen.queryByText("New shipment")).toBeNull();
  fireEvent.click(screen.getByText(en.retry));
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  root.unmount();
  mockRead.mockResolvedValue({ organization_id, state: "healthy" });
  await show();
  expect(screen.getByText("New shipment")).toBeVisible();
  expect(screen.queryByText(en.failed)).toBeNull();
});

test("auth, session and tenant mismatches fail closed before private reads", async () => {
  const context = identity();
  for (const overrides of [{ hasSession: false }, { sessionUserId: "changed" }, { contextError: new Error() }]) {
    expect((await loadBilling({ ...context, ...overrides })).outcome).toBe("failed");
  }
  expect(mockRead).not.toHaveBeenCalled();
  mockRead.mockResolvedValueOnce({ organization_id: "other", state: "healthy" });
  expect((await loadBilling(context)).outcome).toBe("failed");
  expect(mockRpc).not.toHaveBeenCalled();
  mockRpc.mockResolvedValueOnce({ ...overview, organization_id: "other" });
  expect(await loadBilling(context)).toEqual({ outcome: "failed", state: "hard_limit" });
  mockRpc.mockResolvedValueOnce({ ...overview, usage: [{}] });
  expect((await loadBilling(context)).outcome).toBe("failed");
});

test("invalid Console configuration provides an administrator path", async () => {
  process.env.CONSOLE_V2_ORIGIN = "https://user@wrong.example.test";
  mockPath = "/billing";
  await show();
  expect(screen.getByRole("status")).toHaveTextContent(en.unconfigured);
  expect(screen.getByRole("status")).toHaveTextContent(en.contact);
  expect(screen.queryByText(en.manage)).toBeNull();
});

test("soft navigation blocks while checking, allows billing and rechecks on return", async () => {
  mockRead.mockResolvedValueOnce({ organization_id, state: "healthy" });
  const root = await show();
  const frame = screen.getByTestId("portal-app-shell-toolbar");
  expect(screen.getByText("New shipment")).toBeVisible();
  root.navigate("/tracking");
  expect(screen.queryByText("New shipment")).toBeNull();
  expect(await screen.findByText(en.hard_limit)).toBeVisible();
  root.navigate("/billing", <BillingScreen view={await loadBilling(identity())} />);
  expect(await screen.findByText("Seats")).toBeVisible();
  mockRead.mockResolvedValue({ organization_id, state: "trial" });
  root.navigate("/");
  expect(screen.queryByText("New shipment")).toBeNull();
  expect(await screen.findByText("New shipment")).toBeVisible();
  expect(screen.getByText(en.trial)).toBeVisible();
  expect(screen.getByTestId("portal-app-shell-toolbar")).toBe(frame);
});

test("a different user in the same tenant cannot reuse a cached billing page or healthy decision", async () => {
  mockRead.mockResolvedValue({ organization_id, state: "healthy" });
  const root = await show();
  mockMe.mockResolvedValue({ ...identity().me, user: { id: "changed" } });
  root.navigate("/billing", <BillingScreen view={await loadBilling(identity())} />);
  expect(screen.queryByText("Seats")).toBeNull();
  expect(await screen.findByRole("alert")).toHaveTextContent(en.failed);
  root.navigate("/");
  expect(await screen.findByRole("alert")).toHaveTextContent(en.failed);
  expect(screen.queryByText("New shipment")).toBeNull();
});

test("a session switch hides the current plan without waiting for navigation", async () => {
  mockPath = "/billing";
  await show();
  expect(screen.getByText("Seats")).toBeVisible();
  act(() => mockSession("SIGNED_IN", { user: { id: "other" } }));
  expect(screen.queryByText("Seats")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent(en.failed);
});

test.each(["past_due", "hard_limit"].flatMap(state => [false, true].map(rtl => ({ state, rtl }))))(
  "support revocation stays available during $state, RTL=$rtl", async ({ state, rtl }) => {
    mockRead.mockResolvedValue({ organization_id, state });
    mockAlert.mockResolvedValueOnce({ active: true, staff_name: "Support", reason: "Case" });
    mockRevoke.mockResolvedValue({ ok: true });
    await show(identity(manager, rtl));
    const alert = await screen.findByTestId("portal-support-access-alert");
    fireEvent.click(within(alert).getByRole("button"));
    await waitFor(() => expect(alert).not.toBeInTheDocument());
    expect(mockRevoke).toHaveBeenCalledWith(organization_id);
    expect(screen.queryByText("New shipment")).toBeNull();
  },
);
