import type { ReactElement } from "react";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { createUiClient } from "@masarx/api";
import { createUiServerClient } from "@masarx/api/server";
import { unwrapMessagesImport } from "@masarx/config";
import * as enRaw from "../../packages/config/messages/en.json";
import { MarketplaceProviderWorkboardPage } from "../../packages/ui/src/marketplace-provider-workboard-page";
import { MarketplacePrivatePoolsPage } from "../../packages/ui/src/marketplace-private-pools-page";
import { MarketplaceContractRoomPage } from "../../packages/ui/src/marketplace-contract-room-page";
import { MarketplaceRequestWorkspacePage } from "../../packages/ui/src/marketplace-request-workspace-page";
import { MarketplaceRequestCreatePage } from "../../packages/ui/src/marketplace-request-create-page";
import { ManualReviewQueuePage } from "../../packages/ui/src/manual-review-queue-page";
import { MarketplaceParticipantRequestsPage } from "../../packages/ui/src/marketplace-participant-requests-page";
import { TenantSignupRequestsPage } from "../../packages/ui/src/tenant-signup-requests-page";
import { LabelDesignerPage } from "../../packages/ui/src/label-designer-page";
import { ResourceImportPage } from "../../packages/ui/src/resource-import-page";
import {
  loadWorkflowTriggerContextLookupOptions,
  useWorkflowTriggerContextLookups,
  WorkflowTriggerContextPatchControls,
} from "../../packages/ui/src/workflow-trigger-context-patch-controls";
import { RouteErrorPage as ProviderRouteError } from "../../packages/ui/src/route-error-page";
import OrganizationRequestsRouteError from "../../apps/console/app/organizations/requests/error";
import { CodReconciliationPage } from "../../packages/ui/src/cod-reconciliation-page";
import { getVerifiedAccessToken } from "@masarx/auth";
import { MarketplacePage } from "../../apps/console/app/automation/marketplace/_components/marketplace-page";
import { renderWithIntl } from "./test-utils";

// #1526: a failed page read must reach the route error boundary (shared ErrorState with a retry),
// not render as empty lists. On origin/main each page caught the rejection and resolved instead.

const mockRefresh = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mockRefresh }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@masarx/api", () => ({ ...jest.requireActual("@masarx/api"), createUiClient: jest.fn() }));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("@masarx/auth/browser", () => ({ createBrowserClient: () => ({
  auth: { getSession: async () => ({ data: { session: { access_token: "synthetic-session" } } }) },
  functions: { invoke: async () => ({ data: { ok: true, assets: [] } }) },
}) }));
jest.mock("../../packages/ui/src/label-designer/asset-manager", () => ({ AssetManager: () => null }));
jest.mock("../../packages/ui/src/label-designer/effective-config-panel", () => ({ EffectiveConfigPanel: () => null }));
jest.mock("../../packages/ui/src/tabular-file", () => ({ TABULAR_FILE_ACCEPT: ".csv,.xlsx" }));
const mockParseTabularFile = jest.fn();
jest.mock("../../packages/ui/src/resource-import/tabular-file-parser-worker-client", () => ({
  parseTabularFileWithWorker: (...args: unknown[]) => mockParseTabularFile(...args),
}));
jest.mock("@masarx/auth/server", () => ({
  createServerReachableFetch: jest.fn(),
  getVerifiedAccessToken: jest.fn(),
}));
// The route error file imports the client barrel; point it at the source component under test.
jest.mock(
  "@masarx/ui/client",
  () => ({ RouteErrorPage: jest.requireActual("../../packages/ui/src/route-error-page").RouteErrorPage }),
  { virtual: true },
);
jest.mock("../../packages/ui/src/marketplace-action-form", () => ({ MarketplaceActionForm: () => null }));
jest.mock("@masarx/auth", () => ({ getVerifiedAccessToken: jest.fn() }));
// The automation marketplace shell imports the package barrel; serve only the modules it uses.
jest.mock("@masarx/ui", () => ({
  ...jest.requireActual("../../packages/ui/src/url-guard"),
  ...jest.requireActual("../../packages/ui/src/button"),
  ...jest.requireActual("../../packages/ui/src/empty-state"),
  ...jest.requireActual("../../packages/ui/src/i18n"),
  ...jest.requireActual("../../packages/ui/src/capabilities"),
  isAccessRefusalUiError: jest.requireActual("../../packages/ui/src/utils").isAccessRefusalUiError,
}));
jest.mock("../../apps/console/app/_components/resource-page", () => ({ ResourcePage: () => null }));

type Tree = { [key: string]: string | Tree };
const en = unwrapMessagesImport(enRaw as unknown as Tree) as Tree;
const workboardText = ((en.ui as Tree).marketplace as Tree).providerWorkboard as Tree;
const text = (path: string) =>
  path.split(".").reduce<string | Tree>((node, key) => (node as Tree)[key], workboardText) as string;

const uiText = (path: string, values: Record<string, string> = {}) =>
  Object.entries(values).reduce(
    (message, [key, value]) => message.replace(`{${key}}`, value),
    path.split(".").reduce<string | Tree>((node, key) => (node as Tree)[key], en.ui as Tree) as string,
  );

const readFailure = () => new Error("Synthetic read failure");
// The two refusal shapes the shared classifier (isAccessRefusalUiError) recognises.
const tableRefusal = () => Object.assign(new Error("permission denied for table synthetic_rows"), { code: "42501" });
const capabilityRefusal = () => new Error("Capability denied: synthetic.read");
const throws = (makeError: () => Error) => () => { throw makeError(); };
const mockBrowserClient = (client: Record<string, unknown>) =>
  jest.mocked(createUiClient).mockReturnValue(client as unknown as ReturnType<typeof createUiClient>);
const mockClient = (client: Record<string, unknown>) =>
  jest.mocked(createUiServerClient).mockReturnValue(client as unknown as ReturnType<typeof createUiServerClient>);
const lookups = (failing?: string) =>
  jest.fn(async (category: string) => {
    if (category === failing) throw readFailure();
    return [];
  });

beforeEach(() => {
  jest.mocked(createUiServerClient).mockReset();
  jest.mocked(createUiClient).mockReset();
  mockRefresh.mockClear();
});

describe("provider workboard (#1526)", () => {
  const props = { appBasePath: "/portal", baseHref: "/portal/marketplace/provider", testIdPrefix: "wb" };

  it("rejects when the workboard read fails, and the route boundary offers a retry", async () => {
    mockClient({ marketplaceProviderWorkboard: jest.fn().mockRejectedValue(readFailure()), listLookupValues: lookups() });
    const failure = await MarketplaceProviderWorkboardPage(props).then(() => null, (error: unknown) => error);
    expect(failure).toEqual(readFailure());

    const reset = jest.fn();
    render(<ProviderRouteError error={failure as Error} reset={reset} />);
    expect(screen.getByTestId("route-error-page")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it("rejects when an offer lookup read fails instead of hiding the priced offer form", async () => {
    mockClient({ marketplaceProviderWorkboard: jest.fn().mockResolvedValue({}), listLookupValues: lookups("currency") });
    await expect(MarketplaceProviderWorkboardPage(props)).rejects.toThrow("Synthetic read failure");
  });

  it("still renders every empty state when a successful read returns no work", async () => {
    mockClient({ marketplaceProviderWorkboard: jest.fn().mockResolvedValue({}), listLookupValues: lookups() });
    renderWithIntl((await MarketplaceProviderWorkboardPage(props)) as ReactElement);
    for (const key of ["availability.empty", "requests.empty", "awards.empty", "work.noContracts", "work.noWorkPackages"]) {
      expect(screen.getByText(text(key))).toBeInTheDocument();
    }
    expect(screen.queryByTestId("route-error-page")).toBeNull();
  });
});

describe("other pages that turned a failed read into empty data (#1526)", () => {
  it.each([
    ["private pools workspace", () => {
      mockClient({ marketplacePrivatePoolsWorkspace: jest.fn().mockRejectedValue(readFailure()) });
      return MarketplacePrivatePoolsPage({ appBasePath: "/portal", testIdPrefix: "pp" });
    }],
    ["contract room", () => {
      mockClient({ marketplaceContractRoom: jest.fn().mockRejectedValue(readFailure()) });
      return MarketplaceContractRoomPage({ appBasePath: "/portal", contractId: "contract-1", contractsHref: "/portal/marketplace/contracts", testIdPrefix: "cr" });
    }],
    ["request workspace", () => {
      mockClient({ marketplaceRequestWorkspace: jest.fn().mockRejectedValue(readFailure()), listLookupValues: lookups() });
      return MarketplaceRequestWorkspacePage({ appBasePath: "/portal", requestsHref: "/portal/marketplace/requests", requestId: "request-1", testIdPrefix: "rw" });
    }],
    ["request workspace release-state lookup", () => {
      mockClient({ marketplaceRequestWorkspace: jest.fn().mockResolvedValue({ ok: true }), listLookupValues: lookups("marketplace_request_release_state") });
      return MarketplaceRequestWorkspacePage({ appBasePath: "/portal", requestsHref: "/portal/marketplace/requests", requestId: "request-1", testIdPrefix: "rw" });
    }],
    ["request create profile", () => {
      mockClient({ me: jest.fn().mockRejectedValue(readFailure()), marketplaceRequestKindCatalog: jest.fn().mockResolvedValue({}) });
      return MarketplaceRequestCreatePage({ appBasePath: "/portal", requestsHref: "/portal/marketplace/requests", testIdPrefix: "rc" });
    }],
    ["request create kind catalog", () => {
      mockClient({ me: jest.fn().mockResolvedValue({ org: { id: "org-1" } }), marketplaceRequestKindCatalog: jest.fn().mockRejectedValue(readFailure()) });
      return MarketplaceRequestCreatePage({ appBasePath: "/portal", requestsHref: "/portal/marketplace/requests", testIdPrefix: "rc" });
    }],
    ["request create private-pool participants", () => {
      mockClient({
        me: jest.fn().mockResolvedValue({ org: { id: "org-1" } }),
        marketplaceRequestKindCatalog: jest.fn().mockResolvedValue({}),
        listResource: jest.fn().mockRejectedValue(readFailure()),
      });
      return MarketplaceRequestCreatePage({ appBasePath: "/console", requestsHref: "/console/marketplace/requests", testIdPrefix: "rc", privatePoolLookup: true });
    }],
    ["manual review outcome lookup", () => {
      mockClient({
        listLookupValues: lookups("manual_review_resolution_outcome"),
        me: jest.fn().mockResolvedValue({ capabilities: ["manual_review.resolve", "lookups.read"] }),
      });
      return ManualReviewQueuePage({ searchParams: {}, appKey: "console", appBasePath: "/console", baseHref: "/console/workflows/tasks", testIdPrefix: "mr" } as Parameters<typeof ManualReviewQueuePage>[0]);
    }],
    ["participant request decision lookup", () => {
      mockClient({ listLookupValues: lookups("marketplace_participant_request_review_decision"), me: jest.fn() });
      return MarketplaceParticipantRequestsPage({ appKey: "console", searchParams: {}, appBasePath: "/console", baseHref: "/console/marketplace/participants", testIdPrefix: "pr" } as Parameters<typeof MarketplaceParticipantRequestsPage>[0]);
    }],
    ["tenant signup decision lookup", () => {
      mockClient({ listLookupValues: lookups("tenant_signup_review_decision"), me: jest.fn() });
      return TenantSignupRequestsPage({ appKey: "console", searchParams: {}, appBasePath: "/console", baseHref: "/console/organizations/requests", testIdPrefix: "ts" } as Parameters<typeof TenantSignupRequestsPage>[0]);
    }],
  ])("%s: a failed read rejects to the route error boundary", async (_name, renderPage) => {
    await expect(renderPage()).rejects.toThrow("Synthetic read failure");
  });

  it.each([
    ["a reader without manual_review.resolve", ["manual_review.read", "lookups.read"]],
    ["a resolver without lookups.read", ["manual_review.read", "manual_review.resolve"]],
  ])("manual review outcome lookup: %s renders without the refused lookup read", async (_name, capabilities) => {
    const listLookupValues = lookups("manual_review_resolution_outcome");
    mockClient({ listLookupValues, me: jest.fn().mockResolvedValue({ capabilities }) });
    await expect(
      ManualReviewQueuePage({ searchParams: {}, appKey: "portal", appBasePath: "/portal", baseHref: "/portal/workflows/queue", testIdPrefix: "mr" } as Parameters<typeof ManualReviewQueuePage>[0]),
    ).resolves.toBeTruthy();
    expect(listLookupValues).not.toHaveBeenCalled();
  });

  it("tenant signup decision lookup: the console route boundary shows a safe error with Try again", async () => {
    mockClient({ listLookupValues: lookups("tenant_signup_review_decision"), me: jest.fn() });
    const failure = await TenantSignupRequestsPage({ appKey: "console", searchParams: {}, appBasePath: "/console", baseHref: "/console/organizations/requests", testIdPrefix: "ts" } as Parameters<typeof TenantSignupRequestsPage>[0])
      .then(() => null, (error: unknown) => error);
    expect(failure).toEqual(readFailure());

    const reset = jest.fn();
    render(<OrganizationRequestsRouteError error={failure as Error} reset={reset} />);
    expect(screen.getByText(uiText("feedback.error.title"))).toBeInTheDocument();
    expect(screen.queryByText(/Synthetic read failure/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: uiText("feedback.error.action") }));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });
});

// The three option lists that turned any failed read into an empty list (#1526 ruling): a refusal is
// explained (disabled picker or denied state), a real failure shows the shared error state with Try again,
// and a genuine empty result stays empty. On origin/main each `.catch` returned the empty list for both.
describe("label designer bootstrap lists (#1526)", () => {
  const lists = (overrides: Record<string, () => unknown> = {}) =>
    jest.fn(async (resource: string) => {
      const override = overrides[resource];
      if (override) return override();
      return { items: [] };
    });
  const designerClient = (listResource: jest.Mock, me: () => unknown = async () => ({ capabilities: [] })) => ({
    rpc: jest.fn(async (name: string) =>
      name === "label_designer_whoami"
        ? { ok: true, organization_id: "org-1", can_read: true, can_write: true }
        : { ok: true, value: {}, drafts: [] }),
    me: jest.fn(me),
    listResource,
  });

  it.each(["clients", "senders", "shipments", "me"])(
    "a failed %s read shows the shared error state, and Try again reloads",
    async (failing) => {
      let failures = 1;
      const fail = () => {
        if (failures-- > 0) throw readFailure();
        return failing === "me" ? { capabilities: [] } : { items: [] };
      };
      const listResource = lists(failing === "me" ? {} : { [failing]: fail });
      mockBrowserClient(designerClient(listResource, failing === "me" ? async () => fail() : undefined));
      renderWithIntl(<LabelDesignerPage appBasePath="/console" testIdPrefix="ld" />);

      const errorState = await screen.findByTestId("ld-boot-error");
      expect(screen.queryByTestId("ld-ready")).toBeNull();
      fireEvent.click(within(errorState).getByRole("button", { name: uiText("feedback.error.action") }));
      expect(await screen.findByTestId("ld-ready")).toBeInTheDocument();
      expect(screen.queryByTestId("ld-boot-error")).toBeNull();
    },
  );

  it("explains refused client, sender and shipment lists instead of showing them as empty", async () => {
    mockBrowserClient(designerClient(lists({
      clients: throws(tableRefusal), senders: throws(capabilityRefusal), shipments: throws(tableRefusal),
    })));
    renderWithIntl(<LabelDesignerPage appBasePath="/console" testIdPrefix="ld" />);

    await screen.findByTestId("ld-ready");
    expect(screen.getByTestId("ld-scope-select")).toHaveAccessibleDescription(uiText("labelDesigner.scope.refused"));
    const shipment = screen.getByTestId("ld-shipment");
    expect(shipment).toBeDisabled();
    expect(shipment).toHaveAccessibleDescription(uiText("labelDesigner.preview.shipmentsRefused"));
    expect(screen.queryByTestId("ld-boot-error")).toBeNull();
  });

  it("keeps a genuinely empty result as an empty, enabled picker", async () => {
    mockBrowserClient(designerClient(lists()));
    renderWithIntl(<LabelDesignerPage appBasePath="/console" testIdPrefix="ld" />);

    await screen.findByTestId("ld-ready");
    expect(screen.getByTestId("ld-shipment")).toBeEnabled();
    expect(screen.queryByText(uiText("labelDesigner.scope.refused"))).toBeNull();
    expect(screen.queryByText(uiText("labelDesigner.preview.shipmentsRefused"))).toBeNull();
  });
});

describe("workflow trigger context lookups (#1526)", () => {
  const cp = (key: string) => uiText(`workflowStudio.triggers.contextPatch.${key}`);
  type LookupClient = Parameters<typeof loadWorkflowTriggerContextLookupOptions>[0];
  const lookupClient = (overrides: Record<string, () => unknown> = {}) => ({
    listResource: jest.fn(async (resource: string) => overrides[resource]?.() ?? { items: [] }),
    listLookupValues: jest.fn(async () => overrides.service_type?.() ?? []),
  }) as unknown as LookupClient;
  const lookupAccess = { canReadLookupValues: true };
  const controlProps = {
    value: "{}", onChange: jest.fn(), label: "Context", hint: "", invalidContextPatchMessage: "bad",
    formatLabel: "Format", resetLabel: "Reset", lookupTestId: "ctx",
  };

  it.each(["clients", "senders", "service_type"])("a failed %s read rejects instead of resolving empty", async (failing) => {
    await expect(loadWorkflowTriggerContextLookupOptions(
      lookupClient({ [failing]: () => { throw readFailure(); } }), lookupAccess,
    )).rejects.toThrow("Synthetic read failure");
  });

  it("marks refused lists and disables their pickers with an explanation", async () => {
    const options = await loadWorkflowTriggerContextLookupOptions(
      lookupClient({ senders: throws(capabilityRefusal), service_type: throws(tableRefusal) }),
      lookupAccess,
    );
    expect([...options.refused].sort()).toEqual(["senders", "serviceTypes"]);

    render(<WorkflowTriggerContextPatchControls {...controlProps} lookupOptions={options} />);
    const [client, sender, serviceType] = within(screen.getByTestId("ctx")).getAllByRole("combobox");
    expect(client).toBeEnabled();
    for (const picker of [sender, serviceType]) {
      expect(picker).toBeDisabled();
      expect(picker).toHaveAccessibleDescription(cp("refused"));
    }
  });

  it("keeps genuinely empty lists empty, enabled and unexplained", async () => {
    const options = await loadWorkflowTriggerContextLookupOptions(lookupClient(), lookupAccess);
    expect(options).toMatchObject({ clients: [], senders: [], serviceTypes: [], refused: [], error: null });
  });

  it("never requests service types without lookups.read and shows that picker as refused", async () => {
    const ui = lookupClient();
    const options = await loadWorkflowTriggerContextLookupOptions(ui, { canReadLookupValues: false });
    expect((ui as unknown as { listLookupValues: jest.Mock }).listLookupValues).not.toHaveBeenCalled();
    expect(options).toMatchObject({ serviceTypes: [], refused: ["serviceTypes"], error: null });

    render(<WorkflowTriggerContextPatchControls {...controlProps} lookupOptions={options} />);
    const [clientPicker, sender, serviceType] = within(screen.getByTestId("ctx")).getAllByRole("combobox");
    expect(clientPicker).toBeEnabled();
    expect(sender).toBeEnabled();
    expect(serviceType).toBeDisabled();
    expect(serviceType).toHaveAccessibleDescription(cp("refused"));
  });

  it("shows the shared error state with Try again after a real failure, and the retry reloads", async () => {
    let failures = 1;
    mockBrowserClient(lookupClient({ clients: () => {
      if (failures-- > 0) throw readFailure();
      return { items: [{ id: "client-1", name: "Synthetic client" }] };
    } }));
    const { result } = renderHook(() => useWorkflowTriggerContextLookups(true, true));
    await waitFor(() => expect(result.current.error).toBe(cp("loadFailed")));

    render(<WorkflowTriggerContextPatchControls {...controlProps} lookupOptions={result.current} />);
    const errorState = screen.getByTestId("ctx-error");
    expect(errorState).toHaveTextContent(cp("loadFailed"));
    act(() => {
      fireEvent.click(within(errorState).getByRole("button", { name: uiText("feedback.error.action") }));
    });
    await waitFor(() => expect(result.current.error).toBeNull());
    expect(result.current.clients).toEqual([{ value: "client-1", label: "Synthetic client" }]);
  });
});

describe("resource import reference picker (#1526)", () => {
  const prepare = jest.fn();
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: jest.fn() });
  });
  const importClient = (listResource: jest.Mock) => ({
    readRegistry: jest.fn().mockResolvedValue({
      resources: [
        {
          key: "clients", label: "Clients", relation: "public.clients", id_column: "id", capability_read: "clients.read",
          columns: [{ key: "id", label: "ID", edit_type: "uuid" }, { key: "name", label: "Name", edit_type: "text" }],
        },
        {
          key: "shipments", label: "Shipments", relation: "public.shipments", capability_write: "shipments.write",
          import: { enabled: true, capability: "shipments.write", default_write_mode: "create", accepted_formats: ["xlsx", "csv"] },
          columns: [
            {
              key: "client_id", label: "Client", edit_type: "uuid",
              import: { enabled: true, required: true, reference: { resource: "clients", id_column: "id", label_column: "name" } },
            },
            { key: "tracking_number", label: "Tracking Number", edit_type: "text", import: { enabled: true, required: true } },
          ],
        },
      ],
    }),
    me: jest.fn().mockResolvedValue({ org: { id: "org-1" }, capabilities: ["shipments.write", "clients.read"] }),
    resourceImports: { prepare, start: jest.fn(), getRun: jest.fn(), cancel: jest.fn() },
    listResource,
  });

  async function openClientPicker(listResource: jest.Mock) {
    mockBrowserClient(importClient(listResource));
    mockParseTabularFile.mockResolvedValue({
      format: "xlsx", fileName: "shipments.xlsx", workbookSheets: ["Sheet1"], selectedSheet: "Sheet1",
      headers: ["Tracking Number"], rows: [{ "Tracking Number": "trk-1" }], totalRows: 1,
    });
    prepare.mockResolvedValue({
      ok: true,
      dry_run: {
        run_id: "run-1", resource: "shipments", write_mode: "create", source_format: "xlsx", source_file_name: "shipments.xlsx",
        sheet_name: "Sheet1", total_rows: 1, will_create: 0, will_update: 0, will_skip: 0, blocked_count: 1, warning_count: 0,
        unresolved_targets: ["client_id"], unmatched_headers: [], rows: [{ row_number: 1, action: "block", execution_status: "blocked" }],
      },
      available_profiles: [],
      resolved_rules: [{ source_column: "Tracking Number", target_field: "tracking_number", confidence: 0.98, source: "label", enabled: true }],
    });
    renderWithIntl(<ResourceImportPage appBasePath="/console" initialResourceKey="shipments" />);
    await screen.findByTestId("resource-import-file-input");
    const file = new File(["xlsx"], "shipments.xlsx");
    Object.defineProperty(file, "arrayBuffer", { value: async () => new ArrayBuffer(16) });
    fireEvent.change(screen.getByTestId("resource-import-file-input"), { target: { files: [file] } });
    await waitFor(() => expect(prepare).toHaveBeenCalled());
    fireEvent.change(screen.getByTestId("resource-import-mode-client_id"), { target: { value: "fixed" } });
    await waitFor(() => expect(listResource).toHaveBeenCalledWith("clients", {}, 100, 0, expect.anything()));
    return screen.getByTestId("resource-import-fixed-client_id");
  }

  it("a failed read shows the shared error state, and Try again reloads the options", async () => {
    const listResource = jest.fn()
      .mockRejectedValueOnce(readFailure())
      .mockResolvedValue({ items: [{ id: "client-1", name: "Synthetic client" }] });
    const picker = await openClientPicker(listResource);

    const errorState = await within(picker).findByTestId("resource-import-fixed-client_id-error");
    expect(errorState).toHaveTextContent(uiText("resourceImport.editor.referenceFailed", { resource: "Clients" }));
    // The field wrapper is not a <label>, so the picker is named by its visible label and Try again keeps its own name.
    expect(within(picker).getByRole("combobox")).toHaveAccessibleName(uiText("resourceImport.mapping.sharedValue"));
    fireEvent.click(within(errorState).getByRole("button", { name: uiText("feedback.error.action") }));
    await waitFor(() => expect(within(picker).queryByTestId("resource-import-fixed-client_id-error")).toBeNull());
    expect(listResource.mock.calls.filter(([resource]) => resource === "clients")).toHaveLength(2);
  });

  it.each([["table permission", tableRefusal], ["capability", capabilityRefusal]])(
    "a %s refusal disables the picker with an explanation instead of an empty list",
    async (_name, refusal) => {
      const picker = await openClientPicker(jest.fn().mockRejectedValue(refusal()));
      const message = uiText("resourceImport.editor.referenceRefused", { resource: "Clients" });
      expect(await within(picker).findByText(message)).toBeInTheDocument();
      const combobox = within(picker).getByRole("combobox");
      expect(combobox).toHaveAttribute("aria-disabled", "true");
      expect(combobox).toHaveAccessibleDescription(message);
      expect(within(picker).queryByTestId("resource-import-fixed-client_id-error")).toBeNull();
    },
  );

  it("keeps a genuinely empty result as an empty picker with no error or refusal", async () => {
    const picker = await openClientPicker(jest.fn().mockResolvedValue({ items: [] }));
    await waitFor(() => expect(within(picker).getByRole("combobox")).not.toHaveAttribute("aria-disabled", "true"));
    expect(within(picker).queryByTestId("resource-import-fixed-client_id-error")).toBeNull();
    expect(within(picker).queryByText(uiText("resourceImport.editor.referenceRefused", { resource: "Clients" }))).toBeNull();
  });
});

describe("COD reconciliation list (#1526)", () => {
  const codRegistry = {
    key: "cod_reconciliation", relation: "api.cod_reconciliation", id_column: "id", capability_read: "shipments.read",
    select: ["id", "order_reference", "tracking_number", "original_cod_amount", "original_cod_currency", "payment_collection_present", "payment_collection"],
    filters: ["id", "client_id", "sender_id", "tracking_number"].map((key) => ({ key, column: key, op: key === "tracking_number" ? "ilike" : "eq" })),
  };
  const codClient = (listResource: () => Promise<unknown>) => mockClient({
    readRegistry: jest.fn().mockResolvedValue({ resources: [codRegistry] }),
    me: jest.fn().mockResolvedValue({ capabilities: ["shipments.read"] }),
    settingsPreview: jest.fn().mockResolvedValue({ value: { allowed_sizes: [2, 10], default_page_size: 2, max_page_size: 10 } }),
    listResource: jest.fn(listResource),
  });
  const renderCod = async (searchParams: Record<string, string> = {}) =>
    renderWithIntl((await CodReconciliationPage({ appBasePath: "/console", searchParams })) as ReactElement);
  const retry = () => screen.queryByRole("link", { name: uiText("feedback.error.action") });

  it("a failed list read keeps the safe error and offers Try again for the same page and filters", async () => {
    codClient(async () => { throw readFailure(); });
    await renderCod({ tracking_number: "A&B", limit: "2", page: "1", irrelevant: "drop-me" });

    expect(screen.getByRole("alert")).toHaveTextContent(uiText("codReconciliation.unavailable"));
    expect(screen.queryByText(/Synthetic read failure/)).toBeNull();
    const url = new URL(retry()!.getAttribute("href")!, "https://example.invalid");
    expect(url.pathname).toBe("/console/marketplace/cod-reconciliation");
    expect(Object.fromEntries(url.searchParams)).toEqual({ tracking_number: "A&B", limit: "2", page: "1" });
  });

  it.each([["table permission", tableRefusal], ["capability", capabilityRefusal]])(
    "a %s refusal keeps the unavailable state without Try again",
    async (_name, refusal) => {
      codClient(async () => { throw refusal(); });
      await renderCod();
      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(retry()).toBeNull();
    },
  );

  it("an empty successful read stays an empty list with no error", async () => {
    codClient(async () => ({ resource: "cod_reconciliation", items: [], total: 0, limit: 2, offset: 0, total_strategy: "exact", total_is_estimate: false }));
    await renderCod();
    expect(screen.getByText(uiText("codReconciliation.empty"))).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(retry()).toBeNull();
  });
});

describe("automation marketplace pages (#1526)", () => {
  const children = jest.fn(() => null);
  const renderMarketplace = () => MarketplacePage({ capability: "automation_marketplace.read", children });
  beforeEach(() => {
    children.mockClear();
    jest.mocked(getVerifiedAccessToken).mockResolvedValue({ user: { id: "user-1" }, accessToken: "synthetic-session" } as never);
  });

  it("a failed profile read rejects to the app error page instead of showing access denied", async () => {
    mockClient({ me: jest.fn().mockRejectedValue(readFailure()) });
    await expect(renderMarketplace()).rejects.toThrow("Synthetic read failure");
    expect(children).not.toHaveBeenCalled();
  });

  it("a failed read inside the page rejects to the app error page", async () => {
    mockClient({ me: jest.fn().mockResolvedValue({ user: { id: "user-1" }, capabilities: ["automation_marketplace.read"] }) });
    children.mockImplementationOnce(() => { throw readFailure(); });
    await expect(renderMarketplace()).rejects.toThrow("Synthetic read failure");
  });

  it.each([["table permission", tableRefusal], ["capability", capabilityRefusal]])(
    "a %s refusal keeps the access-denied state",
    async (_name, refusal) => {
      mockClient({ me: jest.fn().mockRejectedValue(refusal()) });
      render((await renderMarketplace()) as ReactElement);
      expect(screen.getByTestId("console-automation-marketplace-blocked")).toBeInTheDocument();
    },
  );
});
