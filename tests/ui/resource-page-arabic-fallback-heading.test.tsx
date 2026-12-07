jest.mock("@masarx/api/server", () => ({
  createUiServerClient: jest.fn(),
}));

jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
  useParams: () => ({}),
}));

import enUiMessages from "../../packages/config/messages/en.json";
import arUiMessages from "../../packages/config/messages/ar.json";
import enPortalMessages from "../../apps/portal/messages/en.json";
import arPortalMessages from "../../apps/portal/messages/ar.json";

async function renderResourcePageMarkup(
  locale: "en" | "ar",
  messages: Record<string, unknown>,
  clientOverrides: Record<string, unknown>,
): Promise<string> {
  process.env.NEXT_PUBLIC_LOCALE = locale;
  const modules = {} as {
    React: typeof import("react");
    server: typeof import("react-dom/server");
    intl: typeof import("next-intl");
    api: typeof import("@masarx/api/server");
    page: typeof import("../../packages/ui/src/resource-page");
    query: typeof import("../../packages/ui/src/query-provider");
    toast: typeof import("../../packages/ui/src/use-toast");
  };
  jest.isolateModules(() => {
    Object.assign(modules, {
      React: require("react"),
      server: require("react-dom/server"),
      intl: require("next-intl"),
      api: require("@masarx/api/server"),
      page: require("../../packages/ui/src/resource-page"),
      query: require("../../packages/ui/src/query-provider"),
      toast: require("../../packages/ui/src/use-toast"),
    });
  });

  const { React, server, intl, api, page, query, toast } = modules;
  (api.createUiServerClient as unknown as jest.Mock).mockReturnValue(
    clientOverrides,
  );

  const element = await page.ResourcePage({
    appKey: "portal",
    appBasePath: "/portal",
    resourceKey: "shipments",
    searchParams: {},
    testIdPrefix: "portal-shipments",
  });

  return server.renderToStaticMarkup(
    React.createElement(
      intl.NextIntlClientProvider,
      { locale, messages },
      React.createElement(
        query.QueryProvider,
        null,
        React.createElement(toast.ToastHost, null, element),
      ),
    ),
  );
}

describe("ResourcePage localized fallback heading (#712)", () => {
  const previousLocale = process.env.NEXT_PUBLIC_LOCALE;

  afterEach(() => {
    if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
  });

  it.each([
    ["ar", { ...arUiMessages, ...arPortalMessages }, "المورد"],
    ["en", { ...enUiMessages, ...enPortalMessages }, "Resource"],
  ] as const)(
    "renders a localized fallback heading instead of raw resourceKey when registry loading fails in %s",
    async (locale, messages, expectedHeading) => {
      const markup = await renderResourcePageMarkup(
        locale,
        messages as Record<string, unknown>,
        {
          readRegistry: jest
            .fn()
            .mockRejectedValue(new Error("Synthetic registry read error")),
          me: jest.fn().mockResolvedValue({ capabilities: ["shipments.read"] }),
          listResource: jest
            .fn()
            .mockRejectedValue(new Error("Synthetic list error")),
        },
      );

      const headingMatch = markup.match(/<h1[^>]*>(.*?)<\/h1>/);
      expect(headingMatch?.[1]).toBe(expectedHeading);
      expect(headingMatch?.[1]).not.toBe("shipments");
    },
  );

  it.each([
    ["ar", { ...arUiMessages, ...arPortalMessages }, "المورد"],
    ["en", { ...enUiMessages, ...enPortalMessages }, "Resource"],
  ] as const)(
    "renders a localized fallback heading when the resource is missing from the registry in %s",
    async (locale, messages, expectedHeading) => {
      const markup = await renderResourcePageMarkup(
        locale,
        messages as Record<string, unknown>,
        {
          readRegistry: jest.fn().mockResolvedValue({ resources: [] }),
          me: jest.fn().mockResolvedValue({ capabilities: ["shipments.read"] }),
          listResource: jest.fn().mockResolvedValue({ items: [], total: 0 }),
        },
      );

      const headingMatch = markup.match(/<h1[^>]*>(.*?)<\/h1>/);
      expect(headingMatch?.[1]).toBe(expectedHeading);
      expect(headingMatch?.[1]).not.toBe("shipments");
    },
  );

  it.each([
    ["ar", { ...arUiMessages, ...arPortalMessages }, "الشحنات"],
    ["en", { ...enUiMessages, ...enPortalMessages }, "Shipments"],
  ] as const)(
    "preserves the localized registry label when resource metadata loads in %s",
    async (locale, messages, expectedHeading) => {
      const markup = await renderResourcePageMarkup(
        locale,
        messages as Record<string, unknown>,
        {
          readRegistry: jest.fn().mockResolvedValue({
            resources: [
              {
                key: "shipments",
                label: "Shipments",
                label_ar: "الشحنات",
                relation: "public.shipments",
                id_column: "id",
                columns: [{ key: "id" }],
                capability_read: "shipments.read",
              },
            ],
          }),
          me: jest.fn().mockResolvedValue({
            org: { id: "org-1" },
            capabilities: ["shipments.read"],
          }),
          settingsPreview: jest.fn().mockResolvedValue({ value: {} }),
          filterOperators: jest.fn().mockResolvedValue([]),
          tableViews: jest.fn().mockResolvedValue({ views: [] }),
          commandRegistry: jest.fn().mockResolvedValue({ commands: [] }),
          listResource: jest.fn().mockResolvedValue({
            items: [],
            total: 0,
            offset: 0,
            keys: ["id"],
          }),
        },
      );

      const headingMatch = markup.match(/<h1[^>]*>(.*?)<\/h1>/);
      expect(headingMatch?.[1]).toBe(expectedHeading);
    },
  );
});
