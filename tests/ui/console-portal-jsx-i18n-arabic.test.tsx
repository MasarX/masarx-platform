import type React from "react";
import { render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { unwrapMessagesImport } from "@masarx/config";
import * as uiArRaw from "../../packages/config/messages/ar.json";
import * as uiEnRaw from "../../packages/config/messages/en.json";
import * as consoleArRaw from "../../apps/console/messages/ar.json";
import * as consoleEnRaw from "../../apps/console/messages/en.json";

jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
// createUiTranslator reads the locale from getPublicConfig at render time.
jest.mock("@masarx/config", () => ({
  ...jest.requireActual("@masarx/config"),
  getPublicConfig: () => ({ locale: "ar" }),
}));

type ShellProps = {
  description?: string;
  headerActions?: React.ReactNode;
  renderDetailFooter?: (context: Record<string, unknown>) => React.ReactNode;
};
// Stands in for the shared resource and shipment-change shells: renders the copy each page passes in.
const mockShell = (props: ShellProps) => (
  <div>
    <p data-testid="page-description">{props.description}</p>
    {props.headerActions}
    {props.renderDetailFooter?.({
      detailId: "record-1",
      detail: { id: "record-1", active_version_id: "version-1" },
      detailError: null,
      downloadHref: null,
      baseHref: "/base",
      resource: null,
    })}
  </div>
);
const mockSendTest: { current?: () => Promise<{ statusText: string; body: string }> } = {};

// Page modules call these wrappers while they load, so each factory defines its own.
jest.mock("../../apps/console/app/app-context", () => ({
  withConsoleConfig:
    (renderPage: (context: object, props: object) => unknown) =>
    async (props: { params?: Promise<unknown>; searchParams: Promise<unknown> }) =>
      renderPage({ appKey: "console", appBasePath: "/console" }, { params: await props.params, searchParams: await props.searchParams }),
}));
jest.mock("../../apps/portal/app/app-context", () => ({
  withPortalConfig:
    (renderPage: (context: object, props: object) => unknown) =>
    async (props: { params?: Promise<unknown>; searchParams: Promise<unknown> }) =>
      renderPage({ appKey: "portal", appBasePath: "/portal" }, { params: await props.params, searchParams: await props.searchParams }),
}));
jest.mock("../../apps/console/app/_components/resource-page", () => ({ ResourcePage: (p: ShellProps) => mockShell(p) }));
jest.mock("../../apps/portal/app/_components/resource-page", () => ({ ResourcePage: (p: ShellProps) => mockShell(p) }));
jest.mock("../../apps/console/app/_components/customer-shipment-changes-page", () => ({
  CustomerShipmentChangesPage: (p: ShellProps) => mockShell(p),
}));
jest.mock("../../apps/portal/app/_components/customer-shipment-changes-page", () => ({
  CustomerShipmentChangesPage: (p: ShellProps) => mockShell(p),
}));
jest.mock("../../apps/console/app/automation/marketplace/_components/marketplace-page", () => ({
  MarketplacePublishLink: () => null,
}));
jest.mock("@masarx/ui/client", () => ({
  PageContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageHeader: ({ title, description }: { title: string; description: string }) => (
    <header>
      <h1>{title}</h1>
      <p>{description}</p>
    </header>
  ),
}));
// Serve only the package modules these pages use: the whole barrel is slow to load in the serial UI lane
jest.mock("@masarx/ui", () => ({
  ...jest.requireActual("../../packages/ui/src/button"),
  ...jest.requireActual("../../packages/ui/src/page-header"),
  ...jest.requireActual("../../packages/ui/src/section"),
  ...jest.requireActual("../../packages/ui/src/i18n"),
}));
jest.mock("../../packages/ui/src/integrations/webhook-tester", () => ({
  WebhookTester: ({ onSendTest }: { onSendTest: () => Promise<{ statusText: string; body: string }> }) => {
    mockSendTest.current = onSendTest;
    return null;
  },
}));

import ConsolePluginsPage from "../../apps/console/app/integrations/plugins/page";
import ConsolePluginDetailPage from "../../apps/console/app/integrations/plugins/[plugin_id]/page";
import ConsolePluginVersionPage from "../../apps/console/app/integrations/plugins/[plugin_id]/versions/[version]/page";
import ConsoleContractsPage from "../../apps/console/app/marketplace/contracts/page";
import ConsoleDisputesPage from "../../apps/console/app/marketplace/disputes/page";
import ConsoleParticipantsPage from "../../apps/console/app/marketplace/participants/page";
import ConsoleRequestsPage from "../../apps/console/app/marketplace/requests/page";
import ConsoleSettlementsPage from "../../apps/console/app/marketplace/settlements/page";
import ConsoleTrackingRequestsPage from "../../apps/console/app/operations/public-tracking-requests/page";
import ConsoleTemplatesPage from "../../apps/console/app/workflows/templates/page";
import { WebhookTesterPage } from "../../apps/console/app/_components/webhook-tester-page";
import PortalContractsPage from "../../apps/portal/app/marketplace/contracts/page";
import PortalNetworkPage from "../../apps/portal/app/marketplace/network/page";
import PortalRequestsPage from "../../apps/portal/app/marketplace/requests/page";
import PortalSettlementsPage from "../../apps/portal/app/marketplace/settlements/page";
import PortalWorkPackagesPage from "../../apps/portal/app/marketplace/work-packages/page";
import PortalTrackingRequestsPage from "../../apps/portal/app/operations/public-tracking-requests/page";
import PortalTemplatesPage from "../../apps/portal/app/workflows/templates/page";
import PortalMappingsPage from "../../apps/portal/app/integrations/mappings/page";

type Messages = Record<string, any>;
const unwrap = (raw: unknown) => unwrapMessagesImport(raw as Messages | { default: Messages }) as Messages;
const ar = unwrap(uiArRaw).ui;
const en = unwrap(uiEnRaw).ui;
const consoleAr = unwrap(consoleArRaw);
const consoleEn = unwrap(consoleEnRaw);
const ARABIC = /[؀-ۿ]/;
const VERSION_ID = "4d1fbd36-6b6e-4c35-acc4-5e3ad9043830";

type Page = (props: { params?: Promise<unknown>; searchParams: Promise<unknown> }) => unknown;
async function renderPage(page: unknown, params: Record<string, string> = {}) {
  const node = await (page as Page)({ params: Promise.resolve(params), searchParams: Promise.resolve({}) });
  return render(node as React.ReactElement);
}
const expectLinks = (names: string[]) => {
  for (const name of names) expect(screen.getByRole("link", { name })).toBeInTheDocument();
};

describe("Console and Portal pages in Arabic", () => {
  it("localizes the plugin navigation and detail links", async () => {
    const actions = ar.integrationPlugins.actions;
    const first = await renderPage(ConsolePluginsPage);
    expectLinks([ar.onboardingReadiness.page.title, actions.newPlugin, actions.providerHealth, actions.circuitBreakers, actions.openWorkspace]);
    first.unmount();

    const detail = await renderPage(ConsolePluginDetailPage, { plugin_id: "plugin-1" });
    expectLinks([actions.openAllVersions, actions.openActiveVersion]);
    detail.unmount();

    await renderPage(ConsolePluginVersionPage, { plugin_id: "plugin-1", version: VERSION_ID });
    expectLinks([actions.openValidationRuns, actions.openApprovalEvents]);
  });

  it.each([
    ["Console contracts", ConsoleContractsPage, "consoleContracts"],
    ["Console disputes", ConsoleDisputesPage, "consoleDisputes"],
    ["Console participants", ConsoleParticipantsPage, "consoleParticipants"],
    ["Console requests", ConsoleRequestsPage, "requests"],
    ["Console settlements", ConsoleSettlementsPage, "consoleSettlements"],
    ["Portal contracts", PortalContractsPage, "portalContracts"],
    ["Portal network", PortalNetworkPage, "portalNetwork"],
    ["Portal requests", PortalRequestsPage, "requests"],
    ["Portal settlements", PortalSettlementsPage, "portalSettlements"],
    ["Portal work packages", PortalWorkPackagesPage, "portalWorkPackages"],
  ])("localizes the %s marketplace introduction", async (_name, page, key) => {
    await renderPage(page);
    expect(screen.getByTestId("page-description")).toHaveTextContent(ar.marketplace.indexPages[key]);
  });

  it.each([
    ["Console", ConsoleTrackingRequestsPage],
    ["Portal", PortalTrackingRequestsPage],
  ])("localizes the %s public tracking requests introduction", async (_name, page) => {
    await renderPage(page);
    expect(screen.getByTestId("page-description")).toHaveTextContent(ar.customerShipmentChanges.pendingReviewDescription);
  });

  it("localizes the workflow template navigation in Console and Portal", async () => {
    const consoleView = await renderPage(ConsoleTemplatesPage);
    expectLinks([ar.onboardingReadiness.page.title, ar.workflowBindings.header.title]);
    consoleView.unmount();

    await renderPage(PortalTemplatesPage);
    expectLinks([ar.workflowBindings.header.title]);
  });

  it("localizes the Portal mappings introduction, sections and actions", async () => {
    const entry = ar.mappingStudio.portalEntry;
    await renderPage(PortalMappingsPage);
    for (const text of [ar.mappingStudio.page.title, entry.description, entry.start.title, entry.start.description, entry.start.body, entry.reports.title, entry.reports.description, entry.reports.body]) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
    expectLinks([ar.onboardingReadiness.page.title, entry.start.action, entry.reports.action]);
  });

  it("localizes the Console webhook tester preview result", async () => {
    render(
      <NextIntlClientProvider locale="ar" messages={consoleAr}>
        <WebhookTesterPage />
      </NextIntlClientProvider>,
    );
    await expect(mockSendTest.current?.()).resolves.toMatchObject({
      statusText: consoleAr.webhookTester.previewStatus,
      body: consoleAr.webhookTester.previewBody,
    });
  });

  it("keeps the English values equal to the former literals and gives each one an Arabic value", () => {
    const pairs: Array<[string, string, string]> = [
      [en.integrationPlugins.actions.newPlugin, ar.integrationPlugins.actions.newPlugin, "New Plugin"],
      [en.integrationPlugins.actions.providerHealth, ar.integrationPlugins.actions.providerHealth, "Provider Health"],
      [en.integrationPlugins.actions.circuitBreakers, ar.integrationPlugins.actions.circuitBreakers, "Circuit Breakers"],
      [en.integrationPlugins.actions.openWorkspace, ar.integrationPlugins.actions.openWorkspace, "Open Plugin Workspace"],
      [en.integrationPlugins.actions.openAllVersions, ar.integrationPlugins.actions.openAllVersions, "Open All Versions"],
      [en.integrationPlugins.actions.openActiveVersion, ar.integrationPlugins.actions.openActiveVersion, "Open Active Version"],
      [en.integrationPlugins.actions.openValidationRuns, ar.integrationPlugins.actions.openValidationRuns, "Open Validation Runs"],
      [en.integrationPlugins.actions.openApprovalEvents, ar.integrationPlugins.actions.openApprovalEvents, "Open Approval Events"],
      [en.marketplace.indexPages.consoleContracts, ar.marketplace.indexPages.consoleContracts, "Inspect marketplace contracts before opening the detailed contract room."],
      [en.marketplace.indexPages.consoleDisputes, ar.marketplace.indexPages.consoleDisputes, "Resolve marketplace commercial and execution disputes through the platform queue."],
      [en.marketplace.indexPages.consoleParticipants, ar.marketplace.indexPages.consoleParticipants, "Inspect approved marketplace participants, listing posture, and compliance state."],
      [en.marketplace.indexPages.consoleSettlements, ar.marketplace.indexPages.consoleSettlements, "Inspect contract-scoped marketplace settlement batches and posted finance records."],
      [en.marketplace.indexPages.requests, ar.marketplace.indexPages.requests, "Track draft, published, awarded, and in-execution marketplace demand."],
      [en.marketplace.indexPages.portalContracts, ar.marketplace.indexPages.portalContracts, "Review awarded marketplace contracts, commercial modes, and execution state."],
      [en.marketplace.indexPages.portalNetwork, ar.marketplace.indexPages.portalNetwork, "Manage the tenant network, freelancer profiles, and curated supply visibility."],
      [en.marketplace.indexPages.portalSettlements, ar.marketplace.indexPages.portalSettlements, "Internal marketplace settlements stay attached to contract-scoped batches."],
      [en.marketplace.indexPages.portalWorkPackages, ar.marketplace.indexPages.portalWorkPackages, "Monitor awarded marketplace work as contract-scoped work packages."],
      [en.customerShipmentChanges.pendingReviewDescription, ar.customerShipmentChanges.pendingReviewDescription, "Review customer shipment changes that still need an operator decision."],
      [en.mappingStudio.portalEntry.description, ar.mappingStudio.portalEntry.description, "Portal entrypoint for provider onboarding mapping drafts and persisted operation reports."],
      [en.mappingStudio.portalEntry.start.title, ar.mappingStudio.portalEntry.start.title, "Start a new mapping draft"],
      [en.mappingStudio.portalEntry.start.description, ar.mappingStudio.portalEntry.start.description, "Open the guided studio when you need to parse source contracts, infer mappings, and submit a governed draft."],
      [en.mappingStudio.portalEntry.start.body, ar.mappingStudio.portalEntry.start.body, "The studio supports runtime mappings, tabular imports, webhook inbound flows, API outbound flows, and integration plugin drafts."],
      [en.mappingStudio.portalEntry.start.action, ar.mappingStudio.portalEntry.start.action, "Start new mapping draft"],
      [en.mappingStudio.portalEntry.reports.title, ar.mappingStudio.portalEntry.reports.title, "Review operation reports"],
      [en.mappingStudio.portalEntry.reports.description, ar.mappingStudio.portalEntry.reports.description, "Reopen completed submits and inspect the persisted operation report that the studio exposes after save."],
      [en.mappingStudio.portalEntry.reports.body, ar.mappingStudio.portalEntry.reports.body, "Saved reports stay visible from the studio result panel and can also be reopened from the canonical report index."],
      [en.mappingStudio.portalEntry.reports.action, ar.mappingStudio.portalEntry.reports.action, "Open report index"],
      [consoleEn.webhookTester.previewStatus, consoleAr.webhookTester.previewStatus, "Preview only"],
      [consoleEn.webhookTester.previewBody, consoleAr.webhookTester.previewBody, "Webhook delivery is unavailable on this page. No request was sent."],
      // Reused keys: the former literals already had these catalog entries.
      [en.onboardingReadiness.page.title, ar.onboardingReadiness.page.title, "Onboarding readiness"],
      [en.workflowBindings.header.title, ar.workflowBindings.header.title, "Workflow bindings"],
      [en.mappingStudio.page.title, ar.mappingStudio.page.title, "Mapping Studio"],
    ];
    for (const [english, arabic, former] of pairs) {
      expect(english).toBe(former);
      expect(arabic).toMatch(ARABIC);
      expect(arabic).not.toBe(english);
    }
  });
});
