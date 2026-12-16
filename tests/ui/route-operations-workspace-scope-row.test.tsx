jest.mock("next-intl", () => ({
  NextIntlClientProvider: ({ children }: { children: unknown }) => children,
  useTranslations:
    (namespace?: string) =>
    (key: string) =>
      namespace ? `${namespace}.${key}` : key,
  // The page's server-side copy renders from the real EN and AR catalogs.
  createTranslator: jest.requireActual("next-intl").createTranslator,
}));

import type { ReactElement } from "react";
import { screen } from "@testing-library/react";
import { renderWithIntl } from "./test-utils";
import { RouteOperationsWorkspacePage } from "../../packages/ui/src/route-operations-workspace-page";
import { getVerifiedUser } from "@masarx/auth";
import { createUiServerClient } from "@masarx/api/server";
import enMessages from "../../packages/config/messages/en.json";
import arMessages from "../../packages/config/messages/ar.json";

jest.mock("@masarx/auth", () => ({
  getVerifiedUser: jest.fn(),
}));

jest.mock("@masarx/api/server", () => ({
  createUiServerClient: jest.fn(),
}));

const mockedGetVerifiedUser = getVerifiedUser as jest.Mock;
const mockedCreateUiServerClient = createUiServerClient as jest.Mock;

const ORG_NAME = "Synthetic Freight Org";
const CATALOGS = { en: enMessages, ar: arMessages } as const;
const NAMESPACES = ["routeOperations", "exceptionInbox"] as const;

type Scope = { scope_type: string; scope_id: string | null; scope_label: string | null };

function createUiClientMock(accessScope: Scope, org: { id: string; name?: string | null } | null) {
  return {
    context: jest.fn().mockResolvedValue({
      me: {
        user: { id: "user-1", email: "dispatcher@example.invalid", user_type: "dispatcher" },
        org,
        access_scope: accessScope,
      },
      navigation: {
        app: "console",
        sections: [
          {
            id: "operations",
            label: "Operations",
            items: [{ id: "routes", label: "Routes", href: "/console/resources/routes", resource: "routes" }],
          },
        ],
      },
    }),
    readRegistry: jest.fn().mockResolvedValue({
      resources: [{ key: "routes", label: "Routes", capability_read: "routes.read" }],
    }),
    commandRegistry: jest.fn().mockResolvedValue({ commands: [] }),
    dashboardMetrics: jest.fn().mockResolvedValue({ metrics: [{ resource: "routes", total: 5 }] }),
    listResource: jest.fn().mockResolvedValue({ resource: "routes", items: [], limit: 1, offset: 0, total: 0 }),
  };
}

async function renderWorkspace(locale: "en" | "ar", namespace: (typeof NAMESPACES)[number], scope: Scope, org: { id: string; name?: string | null } | null) {
  mockedGetVerifiedUser.mockResolvedValue({
    user: { id: "user-1", email: "dispatcher@example.invalid" },
    error: null,
  });
  mockedCreateUiServerClient.mockReturnValue(createUiClientMock(scope, org));
  process.env.NEXT_PUBLIC_LOCALE = locale;
  const node = await RouteOperationsWorkspacePage({
    appBasePath: "/console",
    appKey: "console",
    testIdPrefix: "console-route-operations",
    i18nNamespace: `ui.${namespace}`,
  });
  return renderWithIntl(node as ReactElement, { locale });
}

const cases = (["en", "ar"] as const).flatMap((locale) => NAMESPACES.map((namespace) => [locale, namespace] as const));

describe("route operations workspace scope row (#2318)", () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  afterEach(() => {
    delete process.env.NEXT_PUBLIC_LOCALE;
  });

  it.each(cases)("names the organisation for an unlabelled tenant scope in %s %s", async (locale, namespace) => {
    const copy = CATALOGS[locale].ui[namespace];
    const view = await renderWorkspace(
      locale,
      namespace,
      { scope_type: "tenant", scope_id: null, scope_label: null },
      { id: "org-1", name: ORG_NAME },
    );

    const name = screen.getByText(ORG_NAME);
    expect(name.tagName).toBe("BDI");
    expect(name.parentElement).toHaveTextContent(`${copy.scopeTypes.tenant}: ${ORG_NAME}`);
    expect(screen.getByText(copy.summary.scope)).toBeInTheDocument();
    expect(view.container).not.toHaveTextContent(copy.unknown);
  });

  it.each(cases)("leaves the scope row out when the scope has no name in %s %s", async (locale, namespace) => {
    const copy = CATALOGS[locale].ui[namespace];
    const view = await renderWorkspace(
      locale,
      namespace,
      { scope_type: "tenant", scope_id: null, scope_label: null },
      null,
    );

    // The exception inbox also uses this text as its lanes heading.
    expect(screen.getAllByText(copy.summary.lanes).length).toBeGreaterThan(0);
    expect(screen.queryByText(copy.summary.scope)).not.toBeInTheDocument();
    expect(view.container).not.toHaveTextContent(copy.unknown);
  });

  it.each(cases)("leaves the scope row out for an unrecognised scope type in %s %s", async (locale, namespace) => {
    const copy = CATALOGS[locale].ui[namespace];
    const view = await renderWorkspace(
      locale,
      namespace,
      { scope_type: "warehouse", scope_id: "wh-1", scope_label: "North hub" },
      { id: "org-1", name: ORG_NAME },
    );

    // The exception inbox also uses this text as its lanes heading.
    expect(screen.getAllByText(copy.summary.lanes).length).toBeGreaterThan(0);
    expect(screen.queryByText(copy.summary.scope)).not.toBeInTheDocument();
    expect(view.container).not.toHaveTextContent(copy.unknown);
  });
});
