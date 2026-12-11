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
  useParams: () => ({}),
}));

import type { ReactElement } from "react";
import { fireEvent, screen, within } from "@testing-library/react";
import { findCapabilityLabel } from "@masarx/config";
import enUiMessages from "../../packages/config/messages/en.json";
import arUiMessages from "../../packages/config/messages/ar.json";
import enConsoleMessages from "../../apps/console/messages/en.json";
import arConsoleMessages from "../../apps/console/messages/ar.json";
import enPortalMessages from "../../apps/portal/messages/en.json";
import arPortalMessages from "../../apps/portal/messages/ar.json";
import { resolveResourceBulkActions } from "../../packages/ui/src/resource-actions-core";
import { formatCapabilityDenied, formatUiError } from "../../packages/ui/src/utils";
import { WorkflowTemplateStepsBuilder } from "../../packages/ui/src/workflow-template-steps-builder";
import { renderWithIntl } from "./test-utils";

// #2319: every Next.js notice about a missing capability names the permission by its catalog label, or
// leaves it out; a dotted capability key never reaches the text in English or Arabic. Expected text is
// written by hand. On origin/main each site inserts the key ("Capability denied: shipments.write",
// "Requires tasks.write capability.", ...), so every row below fails there.
const DOTTED_KEY = /[a-z0-9_]+\.[a-z0-9_*]+/i;

// The shape postgrest-js returns for a refused RPC, which the UI client rethrows: a plain object, not an Error.
const postgrestRefusal = (key: string) => ({
  code: "P0001",
  message: `Capability denied: ${key}`,
  details: null,
  hint: null,
});

const rows = [
  {
    locale: "en",
    keyFree: "You do not have permission for this action. Ask your organization admin for access.",
    named: (label: string) => `You do not have the ${label} permission. Ask your organization admin for access.`,
    labels: {
      "shipments.write": "shipment update",
      "shipments.read": "shipment access",
      "tasks.complete": "task completion",
      "tasks.write": "task update",
      "labels.download": "labels download",
      "webhooks.read": "webhooks read",
    },
    webhooksUnavailable: "Webhook triggers unavailable.",
    consoleMessages: { ...enUiMessages, ...enConsoleMessages } as Record<string, unknown>,
    portalMessages: { ...enUiMessages, ...enPortalMessages } as Record<string, unknown>,
  },
  {
    locale: "ar",
    keyFree: "ليس لديك إذن لهذا الإجراء. اطلب الوصول من مسؤول مؤسستك.",
    named: (label: string) => `ليس لديك إذن ${label}. اطلب الوصول من مسؤول مؤسستك.`,
    labels: {
      "shipments.write": "تحديث الشحنات",
      "shipments.read": "الوصول إلى الشحنات",
      "tasks.complete": "إكمال المهام",
      "tasks.write": "تحديث المهام",
      "labels.download": "تنزيل الملصقات",
      "webhooks.read": "قراءة خطافات الويب",
    },
    webhooksUnavailable: "محفزات الويبهوك غير متاحة.",
    consoleMessages: { ...arUiMessages, ...arConsoleMessages } as Record<string, unknown>,
    portalMessages: { ...arUiMessages, ...arPortalMessages } as Record<string, unknown>,
  },
] as const;

type Row = (typeof rows)[number];

// The server pages build their translators at import, so each locale loads a fresh module graph.
function loadPages(locale: string) {
  const modules = {} as {
    React: typeof import("react");
    server: typeof import("react-dom/server");
    intl: typeof import("next-intl");
    api: typeof import("@masarx/api/server");
    query: typeof import("../../packages/ui/src/query-provider");
    toast: typeof import("../../packages/ui/src/use-toast");
    accessPolicy: typeof import("../../packages/ui/src/access-policy-page");
    resource: typeof import("../../packages/ui/src/resource-page");
  };
  jest.isolateModules(() => {
    Object.assign(modules, {
      React: require("react"),
      server: require("react-dom/server"),
      intl: require("next-intl"),
      api: require("@masarx/api/server"),
      query: require("../../packages/ui/src/query-provider"),
      toast: require("../../packages/ui/src/use-toast"),
      accessPolicy: require("../../packages/ui/src/access-policy-page"),
      resource: require("../../packages/ui/src/resource-page"),
    });
  });
  const mockClient = (client: Record<string, unknown>) =>
    (modules.api.createUiServerClient as unknown as jest.Mock).mockReturnValue(client);
  const renderMarkup = (element: unknown, messages: Record<string, unknown>) => {
    const { React, server, intl, query, toast } = modules;
    return server.renderToStaticMarkup(
      React.createElement(
        intl.NextIntlClientProvider,
        { locale, messages },
        React.createElement(query.QueryProvider, null, React.createElement(toast.ToastHost, null, element as ReactElement)),
      ),
    );
  };
  return { ...modules, mockClient, renderMarkup };
}

// The resource page keeps a collapsed technical-details panel (support diagnostics); the notice is everything else.
const withoutDiagnostics = (markup: string) => markup.replace(/<details[\s\S]*?<\/details>/g, "");

const previousLocale = process.env.NEXT_PUBLIC_LOCALE;
afterEach(() => {
  if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
});

describe.each(rows)("capability denial notices in $locale", (row: Row) => {
  const { locale, keyFree, named, labels } = row;
  beforeEach(() => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
  });

  test("shared notice: a capability with a catalog label is named by that label", () => {
    const notice = formatCapabilityDenied("shipments.write", "fallback");
    expect(notice).toBe(named(labels["shipments.write"]));
    expect(notice).not.toMatch(DOTTED_KEY);
  });

  test("shared notice: a capability without a catalog label gets the key-free sentence", () => {
    for (const key of ["settings.request.write", "synthetic_area.read"]) {
      const notice = formatCapabilityDenied(key, "fallback");
      expect(notice).toBe(keyFree);
      expect(notice).not.toMatch(DOTTED_KEY);
    }
    expect(formatCapabilityDenied(null, "fallback")).toBe(keyFree);
  });

  test("shared notice: a server refusal carrying a key goes through the same notice", () => {
    expect(formatUiError(postgrestRefusal("shipments.write"), "fallback")).toBe(named(labels["shipments.write"]));
    const unlabelled = formatUiError(postgrestRefusal("synthetic_area.read"), "fallback");
    expect(unlabelled).toBe(keyFree);
    expect(unlabelled).not.toMatch(DOTTED_KEY);
  });

  test("shared label lookup reads the same catalog label and none for an unlabelled key", () => {
    expect(findCapabilityLabel("shipments.write", locale)).toBe(labels["shipments.write"]);
    expect(findCapabilityLabel("Shipments.Write", `${locale}-XX`)).toBe(labels["shipments.write"]);
    expect(findCapabilityLabel("synthetic_area.read", locale)).toBeNull();
    expect(findCapabilityLabel("settings.request.write", locale)).toBeNull();
    expect(findCapabilityLabel("__proto__.constructor", locale)).toBeNull();
    expect(findCapabilityLabel(null, locale)).toBeNull();
  });

  test("resource actions: download, command and clone reasons name the permission in the caller's locale", () => {
    const actions = resolveResourceBulkActions({
      t: (key: string) => key,
      resourceKey: "tasks",
      resource: {
        key: "tasks",
        download: { capability: "labels.download" },
        create: { enabled: true, route: "/resources/tasks/new", capability: "tasks.write" },
      } as never,
      commands: [
        {
          key: "tasks.complete_review",
          label: "Complete review",
          capability: "tasks.complete",
          schema_category: "tasks",
          execution: { type: "rpc", rpc: "ui_execute_command_v1" },
        } as never,
      ],
      appKey: "console",
      appBasePath: "/console",
      downloadBasePath: "https://console.example.test/api/resource-download",
      userCapabilities: [],
      locale,
    });
    const reason = (key: string) => actions.find((action) => action.key === key)?.disabledReason;
    expect(reason("tasks.download.labels")).toBe(named(labels["labels.download"]));
    expect(reason("tasks.complete_review")).toBe(named(labels["tasks.complete"]));
    expect(reason("tasks.clone")).toBe(named(labels["tasks.write"]));
    for (const action of actions) expect(action.disabledReason ?? "").not.toMatch(DOTTED_KEY);
  });

  test("access policy: the request button title and the blocked page leave the unlabelled key out", async () => {
    const pages = loadPages(locale);
    pages.mockClient({
      me: jest.fn().mockResolvedValue({ capabilities: [] }),
      accessPolicy: jest.fn().mockResolvedValue({
        policy: { capabilities: [], roles: [], assignments: {}, denies: [] },
        scope_type: "tenant",
        scope_id: "99999999-aaaa-4bbb-8ccc-dddddddddddd",
      }),
    });
    const ready = pages.renderMarkup(
      await pages.accessPolicy.AccessPolicyPage({
        appLabel: "Console",
        testIdPrefix: "ap",
        requestHref: "/console/access-policy/request",
        requestCapability: "access_policy.request",
      }),
      row.consoleMessages,
    );
    expect(ready).toContain(`title="${keyFree}"`);
    expect(ready).not.toContain("access_policy.request");

    pages.mockClient({
      me: jest.fn().mockResolvedValue({ capabilities: [] }),
      accessPolicy: jest.fn().mockRejectedValue(postgrestRefusal("access_policy.request")),
    });
    const blocked = pages.renderMarkup(
      await pages.accessPolicy.AccessPolicyPage({ appLabel: "Console", testIdPrefix: "ap" }),
      row.consoleMessages,
    );
    expect(blocked).toContain('data-testid="ap-blocked"');
    expect(blocked).toContain(keyFree);
    expect(blocked).not.toContain("access_policy.request");
  });

  test("resource page: the blocked notice names the permission", async () => {
    const pages = loadPages(locale);
    pages.mockClient({
      readRegistry: jest.fn().mockRejectedValue(postgrestRefusal("shipments.read")),
      me: jest.fn().mockResolvedValue({ capabilities: [] }),
      listResource: jest.fn(),
    });
    const markup = pages.renderMarkup(
      await pages.resource.ResourcePage({
        appKey: "portal",
        appBasePath: "/portal",
        resourceKey: "shipments",
        searchParams: {},
        testIdPrefix: "rp",
      }),
      row.portalMessages,
    );
    expect(markup).toContain('data-testid="rp-blocked"');
    expect(markup).toContain(named(labels["shipments.read"]));
    expect(withoutDiagnostics(markup)).not.toContain("shipments.read");
  });

  test("resource page: the import reason leaves the unlabelled key out", async () => {
    const pages = loadPages(locale);
    pages.mockClient({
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
    const markup = pages.renderMarkup(
      await pages.resource.ResourcePage({
        appKey: "console",
        appBasePath: "/console",
        resourceKey: "orders",
        searchParams: {},
        testIdPrefix: "orders",
      }),
      row.consoleMessages,
    );
    expect(markup).toContain('data-testid="orders-ready"');
    expect(markup).toContain(keyFree);
    expect(markup).not.toContain("orders.import");
  });

  test("workflow triggers: the denied webhook notice names the permission", async () => {
    renderWithIntl(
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
      { locale, messages: row.consoleMessages },
    );
    fireEvent.click(screen.getByTestId("steps-builder-triggers-card-open"));
    const drawer = await screen.findByTestId("steps-builder-triggers-card-drawer");
    expect(within(drawer).getByText(`${row.webhooksUnavailable} ${named(labels["webhooks.read"])}`)).toBeInTheDocument();
    expect(drawer.textContent).not.toContain("webhooks.read");
  });
});
