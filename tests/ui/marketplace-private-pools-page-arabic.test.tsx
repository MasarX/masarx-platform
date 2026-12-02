import type React from "react";
import { render, screen } from "@testing-library/react";
import { unwrapMessagesImport } from "@masarx/config";
import { createUiServerClient } from "@masarx/api/server";
import * as arRaw from "../../packages/config/messages/ar.json";
import * as enRaw from "../../packages/config/messages/en.json";
import { MarketplacePrivatePoolsPage } from "../../packages/ui/src/marketplace-private-pools-page";

jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));
// createUiTranslator reads the locale from getPublicConfig at render time.
jest.mock("@masarx/config", () => ({
  ...jest.requireActual("@masarx/config"),
  getPublicConfig: () => ({ locale: "ar" }),
}));

type Messages = Record<string, unknown>;
type Tree = { [key: string]: string | Tree };
const area = (raw: unknown) =>
  (unwrapMessagesImport(raw as Messages | { default: Messages }) as {
    ui: { marketplace: { privatePools: Tree } };
  }).ui.marketplace.privatePools;
const ar = area(arRaw);
const en = area(enRaw);
const ARABIC = /[؀-ۿ]/;

// Every string of the namespace, keyed by its dotted path.
const leaves = (tree: Tree, prefix = ""): Array<[string, string]> =>
  Object.entries(tree).flatMap(([key, value]) =>
    typeof value === "string" ? [[`${prefix}${key}`, value]] : leaves(value, `${prefix}${key}.`)
  );
const arStrings = leaves(ar);
const enStrings = Object.fromEntries(leaves(en));

async function renderPage(privatePools: Record<string, unknown>[]) {
  (createUiServerClient as jest.Mock).mockReturnValue({
    marketplacePrivatePoolsWorkspace: jest.fn().mockResolvedValue({
      summary: { request_count: privatePools.length, membership_count: privatePools.length },
      private_pools: privatePools,
    }),
  });
  const node = await MarketplacePrivatePoolsPage({
    appBasePath: "/portal",
    testIdPrefix: "portal-marketplace-private-pools",
  });
  return render(node as React.ReactElement);
}

describe("MarketplacePrivatePoolsPage in Arabic", () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it.each(arStrings)("translates %s into Arabic", (key, value) => {
    expect(value).toMatch(ARABIC);
    expect(enStrings[key]).toEqual(expect.any(String));
    expect(value).not.toBe(enStrings[key]);
  });

  it("renders every page string from ar.json", async () => {
    const rows = await renderPage([
      { request_id: "request-1", supplier_organization_id: "supplier-1", request_title: "Synthetic request" },
      { request_id: "00000000-0000-4000-8000-000000001111", requester_organization_id: "00000000-0000-4000-8000-000000002222" },
      { request_id: "" },
    ]);
    const rendered = rows.container.textContent ?? "";
    expect(screen.getAllByRole("link", { name: ar.openRequestWorkspace as string })[0]).toHaveAttribute(
      "href",
      "/portal/marketplace/requests/request-1"
    );
    rows.unmount();

    const empty = await renderPage([]);
    const all = rendered + (empty.container.textContent ?? "");
    expect(arStrings.filter(([, value]) => !all.includes(value)).map(([key]) => key)).toEqual([]);
  });
});
