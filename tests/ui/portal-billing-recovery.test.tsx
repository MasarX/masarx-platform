import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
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
const mockRead = jest.fn();
const mockRpc = jest.fn();
jest.mock("@masarx/api/server", () => ({
  createUiServerClient: () => ({ entitlementSummary: mockRead, rpc: mockRpc }),
}));
jest.mock("next/navigation", () => ({ usePathname: () => mockPath, useRouter: () => ({ refresh: mockRefresh }) }));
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
});
afterEach(() => {
  if (origin === undefined) delete process.env.CONSOLE_V2_ORIGIN;
  else process.env.CONSOLE_V2_ORIGIN = origin;
});

async function show(context = identity()) {
  const rtl = context.isRtl;
  const access = await billingAccess(context);
  const page = mockPath === "/billing" ? <BillingScreen view={await loadBilling(context)} /> : <button>New shipment</button>;
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <NextIntlClientProvider locale={rtl ? "ar" : "en"} messages={{ portal: { billing: rtl ? ar : en, frame: rtl ? arFrame : enFrame } }}>
        <ToastHost>
          <Frame
            appName="Portal" locale={rtl ? "ar" : "en"} basePath="/portal" organizationId={organization_id}
            sections={[]} skipLink={null} capabilities={context.me!.capabilities!} billing={access}
            account={{ id: "caller", name: null, email: null, organization: null, scopeType: "tenant", scopeId: null,
              scopeName: null, signOut: null, requestAccess: null, details: [] }}
          >
            {page}
          </Frame>
        </ToastHost>
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

function follow(label: string) {
  const link = screen.getByRole("link", { name: label });
  expect(link.closest("[inert]")).toBeNull();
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
  expect(screen.getByText("New shipment").closest("[inert]")).not.toBeNull();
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
  expect(screen.getByText("New shipment").closest("[inert]")).not.toBeNull();
  fireEvent.click(screen.getByText(en.retry));
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  root.unmount();
  mockRead.mockResolvedValue({ organization_id, state: "healthy" });
  await show();
  expect(screen.getByText("New shipment").closest("[inert]")).toBeNull();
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
