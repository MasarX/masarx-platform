import type * as React from "react";
import { screen } from "@testing-library/react";
import { createUiServerClient } from "@masarx/api/server";
import { unwrapMessagesImport } from "@masarx/config";
import * as arRaw from "../../packages/config/messages/ar.json";
import * as enRaw from "../../packages/config/messages/en.json";
import { WarehouseTransferResourcePage } from "../../packages/ui/src/warehouse-transfer-resource-page";
import { renderWithIntl } from "./test-utils";

jest.mock("@masarx/api/server", () => ({
  createUiServerClient: jest.fn(),
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/",
  useParams: () => ({}),
}));

// createUiTranslator reads the locale from getPublicConfig at render time.
jest.mock("@masarx/config", () => ({
  ...jest.requireActual("@masarx/config"),
  getPublicConfig: () => ({ locale: "ar" }),
}));

jest.mock("../../packages/ui/src/resource-page", () => ({
  ResourcePage: ({ headerActions }: { headerActions?: React.ReactNode }) => (
    <div data-testid="resource-page">{headerActions}</div>
  ),
}));

type Messages = Record<string, unknown>;
const unwrapPageTitle = (raw: unknown) =>
  (
    unwrapMessagesImport(raw as Messages | { default: Messages }) as {
      ui: { transferManifestCreate: { page: { title: string } } };
    }
  ).ui.transferManifestCreate.page.title;

const arTitle = unwrapPageTitle(arRaw);
const enTitle = unwrapPageTitle(enRaw);
const arMessages = unwrapMessagesImport(arRaw as Messages | { default: Messages });
const ARABIC = /[\u0600-\u06FF]/;
const mockedCreateUiServerClient = createUiServerClient as unknown as jest.Mock;

function mockWarehouseTransfersClient(capabilities: string[]) {
  mockedCreateUiServerClient.mockReturnValue({
    me: jest.fn().mockResolvedValue({
      org: { id: "org-1" },
      capabilities,
    }),
    readRegistry: jest.fn().mockResolvedValue({
      resources: [
        {
          key: "warehouse_transfers",
          label: "Warehouse Transfers",
          relation: "public.warehouse_transfers",
          id_column: "id",
          capability_read: "warehouse_transfers.read",
          capability_write: "warehouse_transfers.write",
          select: ["id", "transfer_code", "status"],
        },
      ],
    }),
  });
}

describe("WarehouseTransferResourcePage in Arabic", () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it("renders the create transfer manifest link label from ar.json", async () => {
    expect(arTitle).toMatch(ARABIC);
    expect(arTitle).not.toBe(enTitle);

    mockWarehouseTransfersClient(["warehouse_transfers.write", "warehouse_transfers.read"]);

    const node = await WarehouseTransferResourcePage({
      appKey: "console",
      appBasePath: "/console",
      searchParams: {},
      testIdPrefix: "console-resource",
    });

    renderWithIntl(node, { locale: "ar", messages: arMessages });

    expect(screen.getByRole("link", { name: arTitle })).toHaveAttribute(
      "href",
      "/console/resources/warehouse_transfers/new?return_to=%2Fconsole%2Fresources%2Fwarehouse_transfers"
    );
    expect(screen.queryByRole("link", { name: enTitle })).not.toBeInTheDocument();
  });

  it("omits the create action when write capability is unavailable", async () => {
    mockWarehouseTransfersClient(["warehouse_transfers.read"]);

    const node = await WarehouseTransferResourcePage({
      appKey: "portal",
      appBasePath: "/portal",
      searchParams: {},
      testIdPrefix: "portal-resource",
    });

    renderWithIntl(node, { locale: "ar", messages: arMessages });

    expect(screen.queryByRole("link", { name: arTitle })).not.toBeInTheDocument();
  });
});
