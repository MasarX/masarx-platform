jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: () => ({
    listLookupValues: jest.fn().mockResolvedValue([]),
    listResource: jest.fn().mockResolvedValue({ keys: ["id"], items: [], limit: 25, offset: 0, total: 0 }),
    createWorkflowTemplateStep: jest.fn(),
    reorderResource: jest.fn(),
    updateResource: jest.fn(),
    rpc: jest.fn(),
  }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
}));

import type React from "react";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { createUiServerClient } from "@masarx/api/server";
import arUiMessages from "../../packages/config/messages/ar.json";
import arConsoleMessages from "../../apps/console/messages/ar.json";
import { ResourcePage } from "../../packages/ui/src/resource-page";
import { resolveResourceBulkActions } from "../../packages/ui/src/resource-actions-core";
import { WorkflowTemplateStepsBuilder } from "../../packages/ui/src/workflow-template-steps-builder";
import { WorkflowTemplateStudioPage } from "../../packages/ui/src/workflow-template-studio-page";
import { renderWithIntl } from "./test-utils";

// #1624: every catalog string that inserts {capability} isolates the Latin key in Arabic.
// On main these insertions passed the bare key, so each expected string below is absent there.

// Written by hand, not read from the helper, so the isolation is pinned on its own (QA ruling on #1624).
const isolated = (key: string) => `\u2066${key}\u2069`;
const messages = { ...arUiMessages, ...arConsoleMessages } as Record<string, unknown>;
const renderArabic = (node: unknown) => renderWithIntl(node as React.ReactElement, { locale: "ar", messages });
const mockServerClient = (client: Record<string, unknown>) =>
  (createUiServerClient as unknown as jest.Mock).mockReturnValue(client);
const webhooksDenied = arUiMessages.ui.workflowStudio.triggers.webhooks.denied.replace(
  "{capability}",
  isolated("webhooks.read"),
);

const previousLocale = process.env.NEXT_PUBLIC_LOCALE;
beforeEach(() => {
  process.env.NEXT_PUBLIC_LOCALE = "ar";
  (createUiServerClient as unknown as jest.Mock).mockReset();
  window.location.hash = "";
});
afterEach(() => {
  if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
});

test("resource page import reason isolates the missing import capability in Arabic", async () => {
  mockServerClient({
    readRegistry: jest.fn().mockResolvedValue({
      resources: [
        {
          key: "orders", relation: "public.orders", id_column: "id", columns: [{ key: "id" }],
          capability_read: "orders.read", import: { enabled: true, capability: "orders.import" },
        },
      ],
    }),
    me: jest.fn().mockResolvedValue({ org: { id: "org-1" }, capabilities: ["orders.read"] }),
    settingsPreview: jest.fn().mockResolvedValue({ value: {} }),
    filterOperators: jest.fn().mockResolvedValue([]),
    tableViews: jest.fn().mockResolvedValue({ views: [] }),
    commandRegistry: jest.fn().mockResolvedValue({ commands: [] }),
    listResource: jest.fn().mockResolvedValue({ items: [], total: 0, offset: 0, keys: ["id"] }),
  });
  const { container } = renderArabic(
    await ResourcePage({ appKey: "console", appBasePath: "/console", resourceKey: "orders", searchParams: {}, testIdPrefix: "orders" }),
  );
  expect(screen.getByTestId("orders-ready")).toBeInTheDocument();
  expect(container.textContent).toContain(
    arUiMessages.ui.resourcePage.actions.importRequiresCapability.replace("{capability}", isolated("orders.import")),
  );
});

test("resource download and clone reasons isolate the capability in Arabic", () => {
  const t = (key: string, values?: Record<string, unknown>) => `${key} ${String(values?.capability ?? "")}`;
  const actions = resolveResourceBulkActions({
    t,
    resourceKey: "tasks",
    resource: {
      key: "tasks",
      download: { capability: "tasks.download" },
      create: { enabled: true, route: "/resources/tasks/new", capability: "tasks.write" },
    } as never,
    commands: [],
    appKey: "console",
    appBasePath: "/console",
    downloadBasePath: "https://console.example.test/api/resource-download",
    userCapabilities: [],
    locale: "ar",
  });
  expect(actions.find((action) => action.key === "tasks.download.labels")?.disabledReason).toBe(
    `disabled.requiresCapability ${isolated("tasks.download")}`,
  );
  expect(actions.find((action) => action.key === "tasks.clone")?.disabledReason).toBe(
    `disabled.requiresCapability ${isolated("tasks.write")}`,
  );
});

test("steps builder triggers drawer isolates the denied webhook capability in Arabic", async () => {
  renderArabic(
    <WorkflowTemplateStepsBuilder
      workflowTemplateId="template-1"
      resourceKey="workflow_template_steps"
      steps={[{ id: "step-1", sequence_order: 1, operation_name: "dispatch_labels", enabled: true }]}
      triggers={[]}
      webhookTriggersDeniedReason="webhooks.read"
      appBasePath="/console"
      idKey="id"
      layout="flow"
      capabilities={["workflow_runs.write"]}
      testIdPrefix="steps-builder"
    />,
  );
  fireEvent.click(screen.getByTestId("steps-builder-triggers-card-open"));
  const drawer = await screen.findByTestId("steps-builder-triggers-card-drawer");
  expect(within(drawer).getByText(webhooksDenied)).toBeInTheDocument();
});

test("studio triggers tab isolates the denied webhook capability in Arabic", async () => {
  window.location.hash = "#workflow-triggers";
  mockServerClient({
    readRegistry: jest.fn().mockResolvedValue({ resources: [] }),
    me: jest.fn().mockResolvedValue({ capabilities: ["workflow_runs.write"] }),
    settingsPreview: jest.fn().mockResolvedValue({ value: null }),
    getResource: jest.fn().mockResolvedValue({ id: "template-1", name: "labels_print_workflow_v1" }),
    listResource: jest.fn().mockResolvedValue({ keys: ["id"], items: [], limit: 25, offset: 0, total: 0 }),
  });
  renderArabic(
    await WorkflowTemplateStudioPage({ templateId: "template-1", appBasePath: "/console", testIdPrefix: "studio" }),
  );
  await waitFor(() => expect(screen.getByTestId("studio-triggers-ready")).toBeInTheDocument());
  expect(screen.getByText(webhooksDenied)).toBeInTheDocument();
});
