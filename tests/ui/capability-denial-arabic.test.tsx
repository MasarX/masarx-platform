jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
  useParams: () => ({}),
}));
jest.mock("../../packages/ui/src/pickup-page-shared", () => ({
  ...jest.requireActual("../../packages/ui/src/pickup-page-shared"),
  loadPickupWaveRows: jest.fn(),
}));

import type { ReactElement } from "react";
import enUiMessages from "../../packages/config/messages/en.json";
import arUiMessages from "../../packages/config/messages/ar.json";
import arConsoleMessages from "../../apps/console/messages/ar.json";
import arPortalMessages from "../../apps/portal/messages/ar.json";
import { formatUiError } from "../../packages/ui/src/utils";
import { resolveResourceBulkActions } from "../../packages/ui/src/resource-actions-core";

// #1624: in Arabic every capability-denial notice is Arabic copy with the Latin capability key in direction isolates.
// #2319: the shared denial notice (formatCapabilityDenied) names the permission instead and shows no key.
// Each assertion uses only APIs that exist on main, where the formatter returned the English prefix and no key was isolated.

type Tree = { [key: string]: string | Tree };
const text = (catalog: unknown, path: string) =>
  path.split(".").reduce<string | Tree | undefined>((node, key) => (node as Tree | undefined)?.[key], catalog as Tree) as
    | string
    | undefined;
// Written by hand, not read from the catalog or the helper, so the isolation is pinned on its own (QA ruling on #1624).
const isolated = (key: string) => `\u2066${key}\u2069`;
const capabilityRefusal = (key: string) => new Error(`Capability denied: ${key}`);
const consoleMessages = { ...arUiMessages, ...arConsoleMessages } as Record<string, unknown>;
const portalMessages = { ...arUiMessages, ...arPortalMessages } as Record<string, unknown>;

const previousLocale = process.env.NEXT_PUBLIC_LOCALE;
beforeEach(() => {
  process.env.NEXT_PUBLIC_LOCALE = "ar";
});
afterEach(() => {
  if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
});

// The pages build their translators at import, so each render loads a fresh module graph in Arabic.
function loadArabicPages() {
  const modules = {} as {
    React: typeof import("react");
    server: typeof import("react-dom/server");
    intl: typeof import("next-intl");
    api: typeof import("@masarx/api/server");
    query: typeof import("../../packages/ui/src/query-provider");
    toast: typeof import("../../packages/ui/src/use-toast");
    shared: typeof import("../../packages/ui/src/pickup-page-shared");
    accessPolicy: typeof import("../../packages/ui/src/access-policy-page");
    resource: typeof import("../../packages/ui/src/resource-page");
    waves: typeof import("../../packages/ui/src/pickup-waves-page");
  };
  jest.isolateModules(() => {
    Object.assign(modules, {
      React: require("react"),
      server: require("react-dom/server"),
      intl: require("next-intl"),
      api: require("@masarx/api/server"),
      query: require("../../packages/ui/src/query-provider"),
      toast: require("../../packages/ui/src/use-toast"),
      shared: require("../../packages/ui/src/pickup-page-shared"),
      accessPolicy: require("../../packages/ui/src/access-policy-page"),
      resource: require("../../packages/ui/src/resource-page"),
      waves: require("../../packages/ui/src/pickup-waves-page"),
    });
  });
  const mockClient = (client: Record<string, unknown>) =>
    (modules.api.createUiServerClient as unknown as jest.Mock).mockReturnValue(client);
  const renderMarkup = (element: unknown, messages: Record<string, unknown>) => {
    const { React, server, intl, query, toast } = modules;
    return server.renderToStaticMarkup(
      React.createElement(
        intl.NextIntlClientProvider,
        { locale: "ar", messages },
        React.createElement(query.QueryProvider, null, React.createElement(toast.ToastHost, null, element as ReactElement)),
      ),
    );
  };
  return { ...modules, mockClient, renderMarkup };
}

test("the shared formatter writes the denial in Arabic without the capability key (#2319)", () => {
  expect(formatUiError(capabilityRefusal("settings.request.write"), "حاول مرة أخرى.")).toBe(
    "ليس لديك إذن لهذا الإجراء. اطلب الوصول من مسؤول مؤسستك.",
  );
  expect(formatUiError({ code: "P0001", message: "Capability denied" }, "حاول مرة أخرى.")).toBe(
    "ليس لديك إذن لهذا الإجراء. اطلب الوصول من مسؤول مؤسستك.",
  );
});

test("access policy page keeps its blocked state in Arabic and isolates the capability", async () => {
  const page = loadArabicPages();
  page.mockClient({
    me: jest.fn().mockResolvedValue({ capabilities: [] }),
    accessPolicy: jest.fn().mockRejectedValue(capabilityRefusal("access_policy.request")),
  });
  const markup = page.renderMarkup(
    await page.accessPolicy.AccessPolicyPage({ appLabel: "Console", testIdPrefix: "console-access-policy" }),
    consoleMessages,
  );
  expect(markup).toContain('data-testid="console-access-policy-blocked"');
  expect(markup).not.toContain('data-testid="console-access-policy-error"');
  expect(markup).toContain(
    text(arUiMessages, "ui.accessPolicy.request.requiresCapability")?.replace("{capability}", isolated("access_policy.request")),
  );
  expect(markup).toContain(isolated("access_policy.request"));
});

test("access policy request button explains the missing capability with the key isolated in Arabic", async () => {
  const page = loadArabicPages();
  page.mockClient({
    me: jest.fn().mockResolvedValue({ capabilities: [] }),
    accessPolicy: jest.fn().mockResolvedValue({
      policy: { capabilities: [], roles: [], assignments: {}, denies: [] },
      scope_type: "tenant",
      scope_id: "99999999-aaaa-4bbb-8ccc-dddddddddddd",
    }),
  });
  const markup = page.renderMarkup(
    await page.accessPolicy.AccessPolicyPage({
      appLabel: "Console",
      testIdPrefix: "console-access-policy",
      requestHref: "/console/access-policy/request",
      requestCapability: "access_policy.request",
    }),
    consoleMessages,
  );
  expect(markup).toContain(
    `title="${text(arUiMessages, "ui.accessPolicy.request.requiresCapability")?.replace("{capability}", isolated("access_policy.request"))}"`,
  );
});

test("resource page keeps its blocked state in Arabic and isolates the capability", async () => {
  const page = loadArabicPages();
  page.mockClient({
    readRegistry: jest.fn().mockRejectedValue(capabilityRefusal("shipments.read")),
    me: jest.fn().mockResolvedValue({ capabilities: [] }),
    listResource: jest.fn(),
  });
  const markup = page.renderMarkup(
    await page.resource.ResourcePage({
      appKey: "portal",
      appBasePath: "/portal",
      resourceKey: "shipments",
      searchParams: {},
      testIdPrefix: "portal-shipments",
    }),
    portalMessages,
  );
  expect(markup).toContain('data-testid="portal-shipments-blocked"');
  expect(markup).not.toContain('data-testid="portal-shipments-error"');
  expect(markup).toContain(
    text(arUiMessages, "ui.resourcePage.diagnostics.blockedDetailWithCapability")?.replace(
      "{capability}",
      isolated("shipments.read"),
    ),
  );
});

test("resource page import reason isolates the missing import capability in Arabic", async () => {
  const page = loadArabicPages();
  page.mockClient({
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
  const markup = page.renderMarkup(
    await page.resource.ResourcePage({
      appKey: "console",
      appBasePath: "/console",
      resourceKey: "orders",
      searchParams: {},
      testIdPrefix: "orders",
    }),
    consoleMessages,
  );
  expect(markup).toContain('data-testid="orders-ready"');
  expect(markup).toContain(
    text(arUiMessages, "ui.resourcePage.actions.importRequiresCapability")?.replace("{capability}", isolated("orders.import")),
  );
});

test("pickup waves page shows the Arabic denial with the permission named in Arabic (#2319)", async () => {
  const page = loadArabicPages();
  page.mockClient({ me: jest.fn().mockResolvedValue({ org: { id: "tenant" }, capabilities: [] }) });
  (page.shared.loadPickupWaveRows as jest.Mock).mockResolvedValue({ rows: [], error: null });
  const markup = page.renderMarkup(
    await page.waves.PickupWavesPage({ appKey: "console", appBasePath: "/console", searchParams: {}, testIdPrefix: "pickup" }),
    consoleMessages,
  );
  expect(markup).toContain('data-testid="pickup-blocked"');
  expect(markup).toContain("ليس لديك إذن تحديث الأسطول. اطلب الوصول من مسؤول مؤسستك.");
  expect(markup).not.toContain("fleet.write");
});

test("resource action reasons isolate the capability in the caller's locale", () => {
  const translate = (key: string, values?: Record<string, unknown>) => `${key} ${String(values?.capability ?? "")}`;
  const command = {
    key: "tasks.complete_review",
    label: "Complete review",
    capability: "tasks.complete",
    schema_category: "tasks",
    execution: { type: "rpc", rpc: "ui_execute_command_v1" },
  } as never;
  const input = {
    t: translate,
    resourceKey: "tasks",
    resource: { key: "tasks" } as never,
    commands: [command],
    appKey: "console" as const,
    appBasePath: "/console",
    downloadBasePath: "https://console.example.test/api/resource-download",
    userCapabilities: [],
  };
  expect(resolveResourceBulkActions({ ...input, locale: "ar" })[0].disabledReason).toBe(
    `disabled.requiresCapability ${isolated("tasks.complete")}`,
  );
  expect(resolveResourceBulkActions({ ...input, locale: "en" })[0].disabledReason).toBe(
    "disabled.requiresCapability tasks.complete",
  );
});

test.each([
  ["en", enUiMessages],
  ["ar", arUiMessages],
] as const)("the %s catalog keeps one source for the denial notice", (_locale, catalog) => {
  expect(text(catalog, "ui.common.capabilityDeniedWithLabel")).toContain("{permission}");
  expect(text(catalog, "ui.common.capabilityDeniedWithKey")).toBeUndefined();
  expect(text(catalog, "ui.pickupRequests.blocked.capabilityDenied")).toBeUndefined();
  expect(text(catalog, "ui.pickupWaves.blocked.capabilityDenied")).toBeUndefined();
});
