import type { ReactElement } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { createUiClient } from "@masarx/api";
import { createUiServerClient } from "@masarx/api/server";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { AccessPolicyPage } from "../../packages/ui/src/access-policy-page";
import { AccessPolicyRequestPage } from "../../packages/ui/src/access-policy-request-page";
import { OnboardingReadinessPage } from "../../packages/ui/src/onboarding-readiness-page";
import { PickupFailuresPage } from "../../packages/ui/src/pickup-failures-page";
import { PickupRequestsPage } from "../../packages/ui/src/pickup-requests-page";
import { PickupWavesPage } from "../../packages/ui/src/pickup-waves-page";
import { PortalShipmentListPage } from "../../packages/ui/src/portal-shipment-list-page";
import { SettingsRequestPage } from "../../packages/ui/src/settings-request-page";
import { ShipmentManualCreatePage } from "../../packages/ui/src/shipment-manual-create-page";
import { ShipmentResourcePage } from "../../packages/ui/src/shipment-resource-page";
import { WarehouseTransferManifestCreatePage } from "../../packages/ui/src/warehouse-transfer-manifest-create-page";
import { WarehouseTransferResourcePage } from "../../packages/ui/src/warehouse-transfer-resource-page";
import { WorkflowBindingsPage } from "../../packages/ui/src/workflow-bindings-page";
import { WorkflowRunPage } from "../../packages/ui/src/workflow-run-page";
import { WorkflowTemplateCreatePage } from "../../packages/ui/src/workflow-template-create-page";
import { WorkflowTemplateStudioPage } from "../../packages/ui/src/workflow-template-studio-page";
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
let mockRequestFormProps: Record<string, unknown> | null = null;
jest.mock("../../packages/ui/src/access-policy-request-form", () => ({
  AccessPolicyRequestForm: (props: Record<string, unknown>) => {
    mockRequestFormProps = props;
    return null;
  },
}));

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
  key: "shipments", label: "Shipments", label_ar: "الشحنات", relation: "public.shipments", id_column: "id",
  capability_read: "shipments.read", capability_write: "shipments.write",
  read_scope_types: ["sender"],
  scope_columns: { tenant: "organization_id", client: "client_id", sender: "sender_id" },
  filters: [{ key: "tracking_number", column: "tracking_number", op: "ilike" }],
  columns: [{ key: "tracking_number", label: "Tracking #" }],
};

const senderMe = {
  user: { id: "user-sender-1" }, org: { id: "org-1" }, access_scope: { scope_type: "sender", scope_id: "sender-1" },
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

// Expected copy is typed here, not read from the catalogs the page renders (QA 4b).
describe.each([
  ["en", enMessages, { error: "Unable to load shipments.", denied: "You do not have access to shipments." }],
  ["ar", arMessages, { error: "تعذّر تحميل الشحنات.", denied: "ليست لديك صلاحية عرض الشحنات." }],
] as const)("Portal shipment list gate (%s)", (locale, messages, literal) => {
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
    expect(within(error).getByText(literal.error)).toBeVisible();
    expect(screen.getByTestId("portal-resource-error-retry")).toHaveAttribute("href", "/portal/resources/shipments");
    expect(screen.queryByTestId("portal-resource-blocked")).not.toBeInTheDocument();
    expect(screen.queryByText(literal.denied)).not.toBeInTheDocument();
    expect(failed.listResource).not.toHaveBeenCalled();
    unmount();

    mockServerClient(shipmentClient(jest.fn().mockResolvedValue({
      ...senderMe,
      access_scope: { scope_type: "client", scope_id: "client-1" },
    })));
    await renderList();
    expect(within(screen.getByTestId("portal-resource-blocked")).getByText(literal.denied)).toBeVisible();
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
  });
});

// resource-page.tsx builds its translators when the module loads, so each locale loads its own
// copy of the page and its React tree (as tests/ui/resource-page-arabic-fallback-heading.test.tsx does).
function loadResourcePage(locale: "en" | "ar") {
  process.env.NEXT_PUBLIC_LOCALE = locale;
  const modules = {} as {
    React: typeof import("react");
    markup: typeof import("react-dom/server");
    intl: typeof import("next-intl");
    api: typeof import("@masarx/api");
    server: typeof import("@masarx/api/server");
    page: typeof import("../../packages/ui/src/resource-page");
    query: typeof import("../../packages/ui/src/query-provider");
    toast: typeof import("../../packages/ui/src/use-toast");
  };
  jest.isolateModules(() => {
    Object.assign(modules, {
      React: require("react"),
      markup: require("react-dom/server"),
      intl: require("next-intl"),
      api: require("@masarx/api"),
      server: require("@masarx/api/server"),
      page: require("../../packages/ui/src/resource-page"),
      query: require("../../packages/ui/src/query-provider"),
      toast: require("../../packages/ui/src/use-toast"),
    });
  });
  const { React, markup, intl, api, server, page, query, toast } = modules;
  return {
    mockClient: (client: object) => {
      jest.mocked(server.createUiServerClient).mockReturnValue(client as unknown as ReturnType<typeof server.createUiServerClient>);
      jest.mocked(api.createUiClient).mockReturnValue(client as unknown as ReturnType<typeof api.createUiClient>);
    },
    render: async (messages: Record<string, unknown>, testIdPrefix = "portal-resource") => {
      const element = await page.ResourcePage({
        appKey: "portal",
        resourceKey: "shipments",
        searchParams: {},
        appBasePath: "/portal",
        testIdPrefix,
      });
      // The isolated tree renders with its own React, so it is mounted as markup and queried in the DOM.
      document.body.innerHTML = markup.renderToStaticMarkup(
        React.createElement(
          intl.NextIntlClientProvider,
          { locale, messages },
          React.createElement(query.QueryProvider, null, React.createElement(toast.ToastHost, null, element)),
        ),
      );
      return { unmount: () => { document.body.innerHTML = ""; } };
    },
  };
}

describe.each([
  ["en", enMessages, { unavailable: "Resource view unavailable.", blocked: "Resource view is not available for your role." }],
  ["ar", arMessages, { unavailable: "عرض المورد غير متاح.", blocked: "عرض المورد غير متاح لدورك." }],
] as const)("generic Portal resource page gate (%s)", (locale, messages, literal) => {
  let isolated: ReturnType<typeof loadResourcePage>;
  beforeEach(() => {
    isolated = loadResourcePage(locale);
  });
  afterEach(() => {
    document.body.innerHTML = "";
  });
  const renderResource = () => isolated.render(messages as unknown as Record<string, unknown>);

  it("shows the retryable error state for a failed me(), and access denied only for a loaded read outside the scope", async () => {
    const failed = shipmentClient(jest.fn().mockRejectedValue(loadFailure()));
    isolated.mockClient(failed);
    const { unmount } = await renderResource();

    const error = screen.getByTestId("portal-resource-error");
    expect(within(error).getByText(literal.unavailable)).toBeVisible();
    expect(screen.getByTestId("portal-resource-error-retry").tagName).toBe("A");
    expect(screen.queryByTestId("portal-resource-blocked")).not.toBeInTheDocument();
    expect(screen.queryByText(literal.blocked)).not.toBeInTheDocument();
    expect(failed.listResource).not.toHaveBeenCalled();
    unmount();

    isolated.mockClient(shipmentClient(jest.fn().mockResolvedValue({
      ...senderMe,
      access_scope: { scope_type: "client", scope_id: "client-1" },
    })));
    await renderResource();
    expect(within(screen.getByTestId("portal-resource-blocked")).getByText(literal.blocked)).toBeVisible();
    expect(screen.queryByTestId("portal-resource-error")).not.toBeInTheDocument();
  });

  it("retries by re-reading me() through a plain link", async () => {
    const me = jest.fn().mockRejectedValueOnce(loadFailure()).mockResolvedValue(senderMe);
    isolated.mockClient(shipmentClient(me));
    const { unmount } = await renderResource();
    const retry = screen.getByTestId("portal-resource-error-retry");
    expect(retry.tagName).toBe("A");
    expect(retry.closest("form")).toBeNull();
    unmount();

    await renderResource();
    expect(me).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("portal-resource-error")).not.toBeInTheDocument();
    expect(screen.queryByTestId("portal-resource-blocked")).not.toBeInTheDocument();
  });

  it("keeps access denied when the server refuses the me() read", async () => {
    const refused = shipmentClient(jest.fn().mockRejectedValue(refusal()));
    isolated.mockClient(refused);
    await renderResource();
    expect(within(screen.getByTestId("portal-resource-blocked")).getByText(literal.blocked)).toBeVisible();
    expect(screen.queryByTestId("portal-resource-error")).not.toBeInTheDocument();
    expect(refused.listResource).not.toHaveBeenCalled();
  });
});

describe("access policy request scope lock", () => {
  const props = { appLabel: "Portal", testIdPrefix: "apr", returnHref: "/portal/access-policy" };
  const tenantScopeId = "550e8400-e29b-41d4-a716-446655440000";
  const tenantMe = { user: { id: "user-1" }, access_scope: { scope_type: "tenant", scope_id: tenantScopeId } };
  const client = (me: jest.Mock) => ({
    me,
    accessPolicy: jest.fn().mockResolvedValue({
      policy: { capabilities: [], roles: [], assignments: {} },
      scope_type: "tenant",
      scope_id: tenantScopeId,
    }),
  });
  beforeEach(() => {
    mockRequestFormProps = null;
  });

  it("rejects a failed me() to the route error state and never renders an unlocked scope choice", async () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    const failed = client(jest.fn().mockRejectedValue(loadFailure()));
    mockServerClient(failed);
    await expect(AccessPolicyRequestPage(props)).rejects.toEqual(loadFailure());
    expect(failed.accessPolicy).not.toHaveBeenCalled();
    expect(mockRequestFormProps).toBeNull();
  });

  it("locks the scope for a loaded tenant read, and the retry re-reads me()", async () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    const me = jest.fn().mockRejectedValueOnce(loadFailure()).mockResolvedValue(tenantMe);
    const retried = client(me);
    mockServerClient(retried);
    await expect(AccessPolicyRequestPage(props)).rejects.toEqual(loadFailure());

    render((await AccessPolicyRequestPage(props)) as ReactElement);
    expect(me).toHaveBeenCalledTimes(2);
    expect(retried.accessPolicy).toHaveBeenCalledWith("tenant", tenantScopeId);
    expect(mockRequestFormProps).toEqual(expect.objectContaining({
      lockScope: true,
      defaultScopeType: "tenant",
      defaultScopeId: tenantScopeId,
    }));
  });

  it("shows access denied for a server refusal and never unlocks the scope", async () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    const refused = client(jest.fn().mockRejectedValue(refusal()));
    mockServerClient(refused);
    render((await AccessPolicyRequestPage(props)) as ReactElement);
    expect(screen.getByTestId("apr-blocked")).toBeInTheDocument();
    expect(screen.queryByTestId("apr-ready")).not.toBeInTheDocument();
    expect(mockRequestFormProps).toBeNull();
    expect(refused.accessPolicy).not.toHaveBeenCalled();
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
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(mockRefresh).toHaveBeenCalledTimes(1);

    // The refresh renders the page again: me() is read again, and only that loaded read can deny.
    render((await OnboardingReadinessPage(readinessProps)) as ReactElement);
    expect(me).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("portal-onboarding-readiness-blocked")).toBeInTheDocument();
    expect(onboardingReadiness).not.toHaveBeenCalled();
  });

  describe.each([
    ["en", "Try again"],
    ["ar", "أعد المحاولة"],
  ])("route error retry (%s)", (locale, tryAgain) => {
    it.each([
      ["Portal onboarding readiness", "portal/app/onboarding/readiness"], ["Portal settings readiness", "portal/app/settings/readiness"],
      ["Console onboarding readiness", "console/app/onboarding/readiness"], ["Console organizations readiness", "console/app/organizations/readiness"],
      ["Console operate shipments", "console/app/operate/shipments"], ["Console automation marketplace", "console/app/automation/marketplace"],
      ["Console marketplace requests", "console/app/marketplace/requests"], ["Console resources (users)", "console/app/resources"],
      ["Portal workflow run", "portal/app/workflows/runs/[run_id]"], ["Portal workflow template", "portal/app/workflows/templates/[template_id]"],
      ["Console workflow run", "console/app/workflows/runs/[run_id]"], ["Console workflow template", "console/app/workflows/templates/[template_id]"],
    ])("%s route error retry resets and refreshes, so the page reads me() again", (_name, route) => {
      const RouteError = require(`../../apps/${route}/error`).default as typeof OnboardingReadinessRouteError;
      process.env.NEXT_PUBLIC_LOCALE = locale;
      const reset = jest.fn();
      render(<RouteError error={loadFailure()} reset={reset} />);
      expect(screen.getByTestId("route-error-page")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: tryAgain }));
      expect(reset).toHaveBeenCalledTimes(1);
      expect(mockRefresh).toHaveBeenCalledTimes(1);
    });
  });

  it("onboarding readiness keeps access denied for a server refusal and never for a failed read", async () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    mockServerClient({ me: jest.fn().mockRejectedValue(refusal()), onboardingReadiness: jest.fn() });
    render((await OnboardingReadinessPage(readinessProps)) as ReactElement);
    expect(screen.getByTestId("portal-onboarding-readiness-blocked")).toBeInTheDocument();

    mockServerClient({ me: jest.fn().mockRejectedValue(loadFailure()), onboardingReadiness: jest.fn() });
    await expect(OnboardingReadinessPage(readinessProps)).rejects.toEqual(loadFailure());
  });

  // Every other gate without an in-page retry state hands a failed read to its route boundary,
  // whose "Try again" re-renders the page (shown above for onboarding readiness).
  const translate = (key: string) => key;
  const loadedMe = { user: { id: "user-1" }, org: { id: "org-1" }, access_scope: { scope_type: "tenant", scope_id: "tenant-1" }, capabilities: [] };
  // Other reads resolve empty, so only the me() read decides whether the page rejects.
  const empty = { items: [], total: 0, offset: 0, resources: [], commands: [], views: {}, operators: [] };
  type Reads = Record<string, (...args: unknown[]) => Promise<unknown>>;
  const gateClient = (me: jest.Mock, overrides: Reads = {}) => {
    const reads: Record<string, jest.Mock> = {
      me,
      listLookupValues: jest.fn(async () => []),
      getShipmentPodAssets: jest.fn(async () => []),
      relatedResources: jest.fn(async () => []),
      ...Object.fromEntries(Object.entries(overrides).map(([key, read]) => [key, jest.fn(read)])),
    };
    return new Proxy(reads, {
      get: (target, prop) => {
        if (typeof prop !== "string" || prop === "then") return undefined;
        return (target[prop] ??= jest.fn(async () => empty));
      },
    });
  };
  // The element a gate resolves to, walked without rendering its children: test ids, copy and the
  // props it hands down (a disabled action, header actions, the capabilities a form or action checks).
  type View = { testIds: string[]; text: string; props: Array<Record<string, unknown>> };
  const inspect = (node: unknown): View => {
    const view: View = { testIds: [], text: "", props: [] };
    const walk = (value: unknown): void => {
      if (typeof value === "string" || typeof value === "number") view.text += `${value}\n`;
      else if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object" && "type" in value && "props" in value) {
        const props = ((value as { props?: Record<string, unknown> }).props ?? {});
        view.props.push(props);
        const testId = props["data-testid"] ?? props.testId;
        if (typeof testId === "string") view.testIds.push(testId);
        Object.values(props).forEach(walk);
      }
    };
    walk(node);
    return view;
  };
  type Denial = "refusal" | "loaded";
  // Renders the form the gate hands its capabilities to, in EN and AR. A refusal hands it `null` and a
  // loaded read hands it `[]`; both must show the form's own denial, so a form reading `null` as allowed fails.
  const expectFormDenied = (literal: { en: string; ar: string }, disabledTestIds: string[] = []) =>
    (_view: View, _denial: Denial, element: unknown) => {
      for (const [locale, messages] of [["en", enMessages], ["ar", arMessages]] as const) {
        process.env.NEXT_PUBLIC_LOCALE = locale;
        const { unmount } = renderWithIntl(element as ReactElement, { locale, messages });
        expect(screen.getAllByText(literal[locale]).length).toBeGreaterThan(0);
        for (const testId of disabledTestIds) expect(screen.getByTestId(testId)).toBeDisabled();
        unmount();
      }
    };
  const expectNoHeaderAction = (view: View, testId: string) => {
    expect(view.props.find((props) => "headerActions" in props)?.headerActions).toBeNull();
    expect(view.testIds).not.toContain(testId);
  };
  const expectPickupBlocked = (prefix: string, permission: string) => (view: View, denial: Denial) => {
    const detail = String(view.props.find((props) => props.testId === `${prefix}-blocked`)?.detail);
    if (denial === "loaded") expect(detail).toBe(`You do not have the ${permission} permission. Ask your organization admin for access.`);
    else expect(detail).toBe("Your session could not be loaded.");
    expect(view.props.some((props) => props.testIdPrefix === `${prefix}-create`)).toBe(false);
  };
  const registry = (...resources: object[]): Reads => ({ readRegistry: async () => ({ resources }) });
  const shipments = { key: "shipments", capability_read: "shipments.read", capability_write: "shipments.write" };
  const gates: Array<[string, () => Promise<unknown>, Reads, (view: View, denial: Denial, element: unknown) => void]> = [
    ["workflow bindings", () => WorkflowBindingsPage({ ...readinessProps, baseHref: "/portal/workflows/bindings", testIdPrefix: "wb" }), {}, (view) => {
      expect(view.text).toContain("You need permission to view workflow runs to see this page.");
      expect(view.text).toContain("read missing");
    }],
    ["access policy request action", () => AccessPolicyPage({ appLabel: "Portal", testIdPrefix: "ap", requestHref: "/portal/access-policy/request", requestCapability: "access_policy.request" }), {}, (view) => {
      expect(view.props.find((props) => props["data-testid"] === "ap-request")).toEqual(
        expect.objectContaining({ disabled: true, title: "You do not have permission for this action. Ask your organization admin for access." }));
      expect(view.props.some((props) => props.href === "/portal/access-policy/request")).toBe(false);
    }],
    // A loaded read is denied by the server policy read; a refusal never makes that read.
    ["access policy request form", () => AccessPolicyRequestPage({ appLabel: "Portal", testIdPrefix: "apr" }), {
      accessPolicy: async () => { throw new Error("Missing required capability: access_policy.read"); },
    }, (view) => {
      expect(view.testIds).toContain("apr-blocked");
      expect(view.testIds).not.toContain("apr-ready");
      expect(view.props.some((props) => "lockScope" in props)).toBe(false);
    }],
    ["settings request", () => SettingsRequestPage({ appLabel: "Portal", testIdPrefix: "sr", searchParams: {}, requestHref: "/portal/settings/request" }), {
      listResource: async () => ({ items: [{ category: "branding", request_capability: "settings.request", allowed_scopes: ["tenant"] }], total: 1 }),
    }, (view) => {
      expect(view.props.find((props) => props.testId === "sr-blocked-notice")?.detail).toBe("You do not have permission for this action. Ask your organization admin for access.");
      expect(view.testIds).toContain("sr-blocked");
      expect(view.testIds).not.toContain("sr-ready");
    }],
    ["pickup requests", () => PickupRequestsPage({ appKey: "portal", appBasePath: "/portal", searchParams: {}, testIdPrefix: "pr" }), {}, expectPickupBlocked("pr", "shipment update")],
    ["pickup waves", () => PickupWavesPage({ appKey: "portal", appBasePath: "/portal", searchParams: {}, testIdPrefix: "pw" }), {}, expectPickupBlocked("pw", "fleet update")],
    // A read-only ledger with no client-side denial: rows come only from the server-scoped read, and no action renders.
    ["pickup failures", () => PickupFailuresPage({ appBasePath: "/portal", searchParams: {}, testIdPrefix: "pf" }), {}, (view) => {
      expect(view.testIds).toContain("pf-ready");
      expect(view.props.some((props) => typeof props.action === "function")).toBe(false);
    }],
    ["warehouse transfers", () => WarehouseTransferResourcePage({ appKey: "portal", appBasePath: "/portal", searchParams: {}, testIdPrefix: "wt" }),
      registry({ key: "warehouse_transfers", capability_write: "warehouse_transfers.write" }), (view) => expectNoHeaderAction(view, "wt-create-action")],
    ["warehouse transfer manifest create", () => WarehouseTransferManifestCreatePage({ appBasePath: "/portal", returnTo: "/portal", testIdPrefix: "wtc" }),
      registry({ key: "warehouse_transfers", capability_write: "warehouse_transfers.write" }), expectFormDenied({ en: "You do not have permission to create warehouse transfers from this surface.", ar: "ليست لديك صلاحية إنشاء عمليات نقل المستودعات من هذه الواجهة." }, ["wtc-submit"])],
    ["manual shipment create", () => ShipmentManualCreatePage({ appBasePath: "/portal", returnTo: "/portal", testIdPrefix: "smc" }),
      registry(shipments), expectFormDenied({ en: "You do not have permission to create shipments from this surface.", ar: "ليس لديك صلاحية لإنشاء شحنات من هذا السطح." }, ["smc-submit"])],
    ["shipment workspace actions", () => ShipmentResourcePage({ appKey: "console", appBasePath: "/console", searchParams: {}, testIdPrefix: "srp" }),
      registry(shipments), (view) => expectNoHeaderAction(view, "srp-create-action")],
    ["shipment operator handoff", () => ShipmentResourcePage({ appKey: "console", appBasePath: "/console", searchParams: {}, testIdPrefix: "srh", operatorHandoffDestination: true }),
      registry(shipments), (view) => expect(view.testIds).toEqual(["srh-blocked", "srh-handoff-unavailable"])],
    ["workflow run actions", () => WorkflowRunPage({ runId: "run-1", appBasePath: "/portal", t: translate as never, testIdPrefix: "wr" }), {
      getResource: async () => ({ id: "run-1", workflow_template_id: "template-1", payload: { source: "replay" } }),
    }, expectFormDenied({ en: "Change status", ar: "تغيير الحالة" }, ["wr-replay-test-run", "wr-replay-status"])],
    ["workflow template create", () => WorkflowTemplateCreatePage({ appBasePath: "/portal", testIdPrefix: "wtpl" }),
      registry({ key: "workflow_templates", capability_write: "workflow_templates.write" }), expectFormDenied({ en: "You do not have permission to create workflows in this scope.", ar: "ليس لديك صلاحية لإنشاء سير عمل في هذا النطاق." }, ["wtpl-name", "wtpl-clone", "wtpl-submit"])],
    ["workflow template studio", () => WorkflowTemplateStudioPage({ templateId: "template-1", appBasePath: "/portal", testIdPrefix: "wts" }), {}, (view) => {
      expect(view.props.some((props) => props.webhookTriggersDeniedReason === "webhooks.read") ||
        view.text.includes("Webhook triggers unavailable. You do not have the webhooks read permission. Ask your organization admin for access.")).toBe(true);
    }],
  ];

  it.each(gates)("%s rejects a failed me() to the route error state instead of a denial", async (_name, renderPage, reads) => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    const me = jest.fn().mockRejectedValue(loadFailure());
    mockServerClient(gateClient(me, reads));
    await expect(renderPage()).rejects.toEqual(loadFailure());
    expect(me).toHaveBeenCalledTimes(1);
  });

  it.each(gates)("%s re-reads me() on retry and denies from a loaded read without the capability", async (_name, renderPage, reads, expectDenied) => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    const me = jest.fn().mockRejectedValueOnce(loadFailure()).mockResolvedValue(loadedMe);
    mockServerClient(gateClient(me, reads));
    await expect(renderPage()).rejects.toEqual(loadFailure());
    const element = await renderPage();
    expectDenied(inspect(element), "loaded", element);
    expect(me).toHaveBeenCalledTimes(2);
  });

  it.each(gates)("%s shows its denied state for a server refusal and never rejects", async (_name, renderPage, reads, expectDenied) => {
    process.env.NEXT_PUBLIC_LOCALE = "en";
    const me = jest.fn().mockRejectedValue(refusal());
    mockServerClient(gateClient(me, reads));
    const element = await renderPage();
    expectDenied(inspect(element), "refusal", element);
    expect(me).toHaveBeenCalledTimes(1);
  });
});
