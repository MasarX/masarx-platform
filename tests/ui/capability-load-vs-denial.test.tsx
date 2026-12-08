import type { ReactElement } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { createUiClient } from "@masarx/api";
import { createUiServerClient } from "@masarx/api/server";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { AccessPolicyPage } from "../../packages/ui/src/access-policy-page";
import { OnboardingReadinessPage } from "../../packages/ui/src/onboarding-readiness-page";
import { PickupRequestsPage } from "../../packages/ui/src/pickup-requests-page";
import { PickupWavesPage } from "../../packages/ui/src/pickup-waves-page";
import { PortalShipmentListPage } from "../../packages/ui/src/portal-shipment-list-page";
import { ResourcePage } from "../../packages/ui/src/resource-page";
import { SettingsRequestPage } from "../../packages/ui/src/settings-request-page";
import { ShipmentManualCreatePage } from "../../packages/ui/src/shipment-manual-create-page";
import { WarehouseTransferManifestCreatePage } from "../../packages/ui/src/warehouse-transfer-manifest-create-page";
import { WarehouseTransferResourcePage } from "../../packages/ui/src/warehouse-transfer-resource-page";
import { WorkflowBindingsPage } from "../../packages/ui/src/workflow-bindings-page";
import { WorkflowRunPage } from "../../packages/ui/src/workflow-run-page";
import { WorkflowTemplateCreatePage } from "../../packages/ui/src/workflow-template-create-page";
import OnboardingReadinessRouteError from "../../apps/portal/app/onboarding/readiness/error";
import { renderWithIntl } from "./test-utils";

// #2158: a failed ui_me read is a load failure (error state with a retry that re-reads ui_me),
// never "access denied". On origin/main each gate below turned a failed read into "no
// capabilities" and showed the denial (or a disabled, "requires capability" action) instead.

const mockRefresh = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mockRefresh, replace: jest.fn(), push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/portal",
  useParams: () => ({}),
}));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@masarx/api", () => ({ ...jest.requireActual("@masarx/api"), createUiClient: jest.fn() }));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("@masarx/auth/server", () => ({
  createServerClient: () => ({ rpc: jest.fn(async () => ({ data: [], error: null })) }),
}));
// The route error file imports the client barrel; point it at the source component under test.
jest.mock(
  "@masarx/ui/client",
  () => ({ RouteErrorPage: jest.requireActual("../../packages/ui/src/route-error-page").RouteErrorPage }),
  { virtual: true },
);

const loadFailure = () => new Error("Synthetic ui_me network failure");
// A server refusal is a confirmed denial, not a load failure (isAccessRefusalUiError).
const refusal = () => Object.assign(new Error("permission denied for function ui_me_v1"), { code: "42501" });

const mockServerClient = (client: object) => {
  jest.mocked(createUiServerClient).mockReturnValue(client as unknown as ReturnType<typeof createUiServerClient>);
  jest.mocked(createUiClient).mockReturnValue(client as unknown as ReturnType<typeof createUiClient>);
};

let previousLocale: string | undefined;
beforeEach(() => {
  previousLocale = process.env.NEXT_PUBLIC_LOCALE;
  jest.mocked(createUiServerClient).mockReset();
  jest.mocked(createUiClient).mockReset();
  mockRefresh.mockClear();
});
afterEach(() => {
  if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
});

const SCOPED_SHIPMENTS = {
  key: "shipments",
  label: "Shipments",
  label_ar: "الشحنات",
  relation: "public.shipments",
  id_column: "id",
  capability_read: "shipments.read",
  capability_write: "shipments.write",
  read_scope_types: ["sender"],
  scope_columns: { tenant: "organization_id", client: "client_id", sender: "sender_id" },
  filters: [{ key: "tracking_number", column: "tracking_number", op: "ilike" }],
  columns: [{ key: "tracking_number", label: "Tracking #" }],
};

const senderMe = {
  user: { id: "user-sender-1" },
  org: { id: "org-1" },
  access_scope: { scope_type: "sender", scope_id: "sender-1" },
  capabilities: ["shipments.read"],
};

function shipmentClient(me: jest.Mock) {
  return {
    readRegistry: jest.fn().mockResolvedValue({ resources: [SCOPED_SHIPMENTS] }),
    me,
    settingsPreview: jest.fn().mockResolvedValue({ value: {} }),
    listLookupValues: jest.fn().mockResolvedValue([]),
    listResource: jest.fn().mockResolvedValue({ items: [], total: 0, offset: 0, total_is_estimate: false }),
    getResource: jest.fn().mockResolvedValue(null),
    getShipmentTimeline: jest.fn().mockResolvedValue({ timeline_events: [] }),
    getShipmentPodAssets: jest.fn().mockResolvedValue([]),
    filterOperators: jest.fn().mockResolvedValue({ operators: [] }),
    tableViews: jest.fn().mockResolvedValue({ views: {} }),
    commandRegistry: jest.fn().mockResolvedValue({ commands: [] }),
  };
}

describe.each([
  ["en", enMessages],
  ["ar", arMessages],
] as const)("Portal shipment list gate (%s)", (locale, messages) => {
  const copy = messages.ui.portalShipmentList;
  const renderList = async () =>
    renderWithIntl(
      (await PortalShipmentListPage({ appBasePath: "/portal", searchParams: {}, testIdPrefix: "portal-resource" })) as ReactElement,
      { locale, messages },
    );

  it("shows the retryable error state for a failed me(), and access denied only for a loaded read outside the scope", async () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    const failed = shipmentClient(jest.fn().mockRejectedValue(loadFailure()));
    mockServerClient(failed);
    const { unmount } = await renderList();

    const error = screen.getByTestId("portal-resource-error");
    expect(within(error).getByText(copy.error.title)).toBeVisible();
    expect(screen.getByTestId("portal-resource-error-retry")).toHaveAttribute("href", "/portal/resources/shipments");
    expect(screen.queryByTestId("portal-resource-blocked")).not.toBeInTheDocument();
    expect(screen.queryByText(copy.denied.title)).not.toBeInTheDocument();
    expect(failed.listResource).not.toHaveBeenCalled();
    unmount();

    mockServerClient(shipmentClient(jest.fn().mockResolvedValue({
      ...senderMe,
      access_scope: { scope_type: "client", scope_id: "client-1" },
    })));
    await renderList();
    expect(within(screen.getByTestId("portal-resource-blocked")).getByText(copy.denied.title)).toBeVisible();
    expect(screen.queryByTestId("portal-resource-error")).not.toBeInTheDocument();
  });

  it("retries by re-reading me() through a plain link, never a resubmit", async () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    const me = jest.fn().mockRejectedValueOnce(loadFailure()).mockResolvedValue(senderMe);
    const client = shipmentClient(me);
    mockServerClient(client);
    const { unmount } = await renderList();

    const retry = screen.getByTestId("portal-resource-error-retry");
    expect(retry.tagName).toBe("A");
    expect(retry.closest("form")).toBeNull();
    unmount();

    // Following the retry link renders the page again, which reads me() again.
    await renderList();
    expect(me).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("portal-resource-ready")).toBeInTheDocument();
    expect(screen.queryByTestId("portal-resource-blocked")).not.toBeInTheDocument();
  });

  it("keeps access denied when the server refuses the me() read", async () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    mockServerClient(shipmentClient(jest.fn().mockRejectedValue(refusal())));
    await renderList();
    expect(screen.getByTestId("portal-resource-blocked")).toBeVisible();
    expect(screen.queryByTestId("portal-resource-error")).not.toBeInTheDocument();
    // A failed read of the same page must not reach this state (first case above).
    mockServerClient(shipmentClient(jest.fn().mockRejectedValue(loadFailure())));
    const again = await PortalShipmentListPage({ appBasePath: "/portal", searchParams: {}, testIdPrefix: "portal-load" });
    renderWithIntl(again as ReactElement, { locale, messages });
    expect(screen.getByTestId("portal-load-error")).toBeInTheDocument();
    expect(screen.queryByTestId("portal-load-blocked")).not.toBeInTheDocument();
  });
});

describe("generic Portal resource page gate", () => {
  const copy = enMessages.ui.resourcePage;
  const renderResource = async () =>
    renderWithIntl(
      (await ResourcePage({
        appKey: "portal",
        resourceKey: "shipments",
        searchParams: {},
        appBasePath: "/portal",
        testIdPrefix: "portal-resource",
      })) as ReactElement,
    );

  it("shows the retryable error state for a failed me(), and access denied only for a loaded read outside the scope", async () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    const failed = shipmentClient(jest.fn().mockRejectedValue(loadFailure()));
    mockServerClient(failed);
    const { unmount } = await renderResource();

    const error = screen.getByTestId("portal-resource-error");
    expect(within(error).getByText(copy.unavailable.title)).toBeVisible();
    expect(screen.getByTestId("portal-resource-error-retry").tagName).toBe("A");
    expect(screen.queryByTestId("portal-resource-blocked")).not.toBeInTheDocument();
    expect(screen.queryByText(copy.blocked.title)).not.toBeInTheDocument();
    expect(failed.listResource).not.toHaveBeenCalled();
    unmount();

    mockServerClient(shipmentClient(jest.fn().mockResolvedValue({
      ...senderMe,
      access_scope: { scope_type: "client", scope_id: "client-1" },
    })));
    await renderResource();
    expect(within(screen.getByTestId("portal-resource-blocked")).getByText(copy.blocked.title)).toBeVisible();
    expect(screen.queryByTestId("portal-resource-error")).not.toBeInTheDocument();
  });
});

describe("route-boundary gates", () => {
  const readinessProps = {
    appKey: "portal" as const,
    appBasePath: "/portal",
    baseHref: "/portal/onboarding/readiness",
    testIdPrefix: "portal-onboarding-readiness",
    searchParams: {},
  };
  const noCapabilityMe = { capabilities: [], access_scope: { scope_type: "tenant", scope_id: "tenant-1" } };

  it("onboarding readiness rejects a failed me() to the route error state, whose retry re-reads me()", async () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    const me = jest.fn().mockRejectedValueOnce(loadFailure()).mockResolvedValue(noCapabilityMe);
    const onboardingReadiness = jest.fn();
    mockServerClient({ me, onboardingReadiness });

    const failure = await OnboardingReadinessPage(readinessProps).then(() => null, (error: unknown) => error);
    expect(failure).toEqual(loadFailure());

    const reset = jest.fn();
    render(<OnboardingReadinessRouteError error={failure as Error} reset={reset} />);
    expect(screen.getByTestId("route-error-page")).toBeInTheDocument();
    expect(screen.queryByText(enMessages.ui.onboardingReadiness.summary.readRequired)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: enMessages.ui.feedback.error.action }));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(mockRefresh).toHaveBeenCalledTimes(1);

    // The refresh renders the page again: me() is read again, and only that loaded read can deny.
    render((await OnboardingReadinessPage(readinessProps)) as ReactElement);
    expect(me).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("portal-onboarding-readiness-blocked")).toBeInTheDocument();
    expect(onboardingReadiness).not.toHaveBeenCalled();
  });

  it("onboarding readiness keeps access denied for a server refusal and never for a failed read", async () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    mockServerClient({ me: jest.fn().mockRejectedValue(refusal()), onboardingReadiness: jest.fn() });
    render((await OnboardingReadinessPage(readinessProps)) as ReactElement);
    expect(screen.getByTestId("portal-onboarding-readiness-blocked")).toBeInTheDocument();

    mockServerClient({ me: jest.fn().mockRejectedValue(loadFailure()), onboardingReadiness: jest.fn() });
    await expect(OnboardingReadinessPage(readinessProps)).rejects.toEqual(loadFailure());
  });

  // Every other gate that has no in-page retry state hands a failed read to its route boundary.
  const translate = (key: string) => key;
  it.each<[string, () => Promise<unknown>]>([
    ["workflow bindings", () => WorkflowBindingsPage({ ...readinessProps, baseHref: "/portal/workflows/bindings", testIdPrefix: "wb" })],
    ["access policy request action", () => AccessPolicyPage({ appLabel: "Portal", testIdPrefix: "ap", requestHref: "/portal/access-policy/request", requestCapability: "access_policy.request" })],
    ["settings request", () => SettingsRequestPage({ appLabel: "Portal", testIdPrefix: "sr", searchParams: {}, requestHref: "/portal/settings/request" })],
    ["pickup requests", () => PickupRequestsPage({ appKey: "portal", appBasePath: "/portal", searchParams: {}, testIdPrefix: "pr" })],
    ["pickup waves", () => PickupWavesPage({ appKey: "portal", appBasePath: "/portal", searchParams: {}, testIdPrefix: "pw" })],
    ["warehouse transfers", () => WarehouseTransferResourcePage({ appKey: "portal", appBasePath: "/portal", searchParams: {}, testIdPrefix: "wt" })],
    ["warehouse transfer manifest create", () => WarehouseTransferManifestCreatePage({ appBasePath: "/portal", returnTo: "/portal", testIdPrefix: "wtc" })],
    ["manual shipment create", () => ShipmentManualCreatePage({ appBasePath: "/portal", returnTo: "/portal", testIdPrefix: "smc" })],
    ["workflow run actions", () => WorkflowRunPage({ runId: "run-1", appBasePath: "/portal", t: translate as never })],
    ["workflow template create", () => WorkflowTemplateCreatePage({ appBasePath: "/portal", testIdPrefix: "wtpl" })],
  ])("%s rejects a failed me() to the route error state instead of a denial", async (_name, renderPage) => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    const me = jest.fn().mockRejectedValue(loadFailure());
    const otherReads: Record<string | symbol, jest.Mock> = {};
    // Any other read resolves empty: only the failed me() can reject the page.
    mockServerClient(new Proxy({ me }, {
      get: (target, prop) =>
        prop in target ? target[prop as "me"]
          : prop === "then" ? undefined
          : (otherReads[prop] ??= jest.fn(async () => null)),
    }));

    await expect(renderPage()).rejects.toEqual(loadFailure());
    expect(me).toHaveBeenCalledTimes(1);
  });
});
