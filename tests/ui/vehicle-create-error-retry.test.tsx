import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { unwrapMessagesImport } from "@masarx/config";
import { createUiServerClient } from "@masarx/api/server";
import * as enRaw from "../../packages/config/messages/en.json";
import * as arRaw from "../../packages/config/messages/ar.json";
import { VehicleCreatePage } from "../../packages/ui/src/vehicle-create-page";

type Messages = Record<string, unknown>;
type MessagesImport = Messages | { default: Messages };
type Tree = { [key: string]: string | Tree };
type Catalog = { ui: Record<string, Tree> };

const en = unwrapMessagesImport(enRaw as MessagesImport) as Catalog;
const ar = unwrapMessagesImport(arRaw as MessagesImport) as Catalog;

const mockRefresh = jest.fn();
jest.mock("server-only", () => ({}));
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mockRefresh }) }));
jest.mock("@masarx/api/server", () => ({ createUiServerClient: jest.fn() }));

const serverClient = createUiServerClient as jest.Mock;

const lookup = (tree: Tree, path: string) =>
  path.split(".").reduce<string | Tree>((node, part) => (node as Tree)[part], tree) as string;

const leaves = (tree: Tree): string[] =>
  Object.values(tree).flatMap((value) => (typeof value === "string" ? [value] : leaves(value)));

const englishStrings = [
  ...leaves(en.ui.vehicleCreate),
  ...leaves(en.ui.feedback.error as Tree),
].filter((value) => !value.includes("{"));

function expectNoEnglish(container: HTMLElement) {
  const rendered = container.textContent ?? "";
  expect(englishStrings.filter((value) => rendered.includes(value))).toEqual([]);
}

const orgId = "57140461-2e69-4c86-8140-011ec18f7c01";
const schema = {
  type: "object",
  additionalProperties: false,
  required: ["plate_number"],
  properties: { plate_number: { type: "string", minLength: 4 } },
};
const identity = {
  user: { id: "actor-a" },
  org: { id: orgId },
  access_scope: { scope_type: "tenant", scope_id: null },
  capabilities: ["fleet.read", "fleet.write"],
};
const command = {
  key: "vehicles.create",
  label: "New vehicle",
  capability: "fleet.write",
  schema_category: "vehicle_create_form_v1",
};

const locales = [
  { name: "English", locale: "en", catalog: en },
  { name: "Arabic", locale: "ar", catalog: ar },
] as const;

describe.each(locales)("VehicleCreatePage error and permission alerts in $name (#1113)", ({ locale, catalog }) => {
  const vc = (path: string) => lookup(catalog.ui.vehicleCreate, path);
  const retryLabel = lookup(catalog.ui.feedback, "error.action");
  const originalLocale = process.env.NEXT_PUBLIC_LOCALE;
  let ui: {
    me: jest.Mock;
    commandRegistry: jest.Mock;
    listResource: jest.Mock;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NEXT_PUBLIC_LOCALE = locale;
    ui = {
      me: jest.fn().mockResolvedValue(identity),
      commandRegistry: jest.fn().mockResolvedValue({ commands: [command] }),
      listResource: jest.fn().mockResolvedValue({ items: [{ schema }] }),
    };
    serverClient.mockReturnValue(ui);
  });

  afterEach(() => {
    if (originalLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = originalLocale;
  });

  const renderPage = async () =>
    render((await VehicleCreatePage({ testIdPrefix: "console-vehicle-create" })) as React.ReactElement);

  test("failed identity read renders localized error state with working retry and hides raw error", async () => {
    ui.me.mockRejectedValueOnce(new Error("private-error-sentinel"));
    const { container, unmount } = await renderPage();

    expect(screen.getByTestId("console-vehicle-create-error")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(vc("page.unavailableRetry"));
    expect(screen.queryByText(/private-error-sentinel/)).not.toBeInTheDocument();
    if (locale === "ar") expectNoEnglish(container);

    fireEvent.click(screen.getByRole("button", { name: retryLabel }));
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    unmount();

    // Repeating the read after refresh resolves into the ready form when identity recovers.
    await renderPage();
    expect(screen.getByTestId("console-vehicle-create-ready")).toBeInTheDocument();
    expect(ui.me).toHaveBeenCalledTimes(2);
  });

  test("failed command registry read renders localized error state with working retry", async () => {
    ui.commandRegistry.mockRejectedValueOnce(new Error("private-registry-sentinel"));
    const { container } = await renderPage();

    expect(screen.getByTestId("console-vehicle-create-error")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(vc("page.unavailableRetry"));
    expect(screen.queryByText(/private-registry-sentinel/)).not.toBeInTheDocument();
    if (locale === "ar") expectNoEnglish(container);

    fireEvent.click(screen.getByRole("button", { name: retryLabel }));
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  test("missing vehicle create command renders localized error state with working retry", async () => {
    ui.commandRegistry.mockResolvedValueOnce({ commands: [] });
    const { container } = await renderPage();

    expect(screen.getByTestId("console-vehicle-create-error")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(vc("page.notConfigured"));
    if (locale === "ar") expectNoEnglish(container);

    fireEvent.click(screen.getByRole("button", { name: retryLabel }));
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  test("failed form schema read renders localized error state with working retry and hides raw error", async () => {
    ui.listResource.mockRejectedValueOnce(new Error("private-schema-sentinel"));
    const { container } = await renderPage();

    expect(screen.getByTestId("console-vehicle-create-error")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(vc("page.schemaLoadFailed"));
    expect(screen.queryByText(/private-schema-sentinel/)).not.toBeInTheDocument();
    if (locale === "ar") expectNoEnglish(container);

    fireEvent.click(screen.getByRole("button", { name: retryLabel }));
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  test("unavailable form schema renders localized error state with working retry", async () => {
    ui.listResource.mockResolvedValueOnce({ items: [] });
    const { container } = await renderPage();

    expect(screen.getByTestId("console-vehicle-create-error")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(vc("page.schemaUnavailable"));
    if (locale === "ar") expectNoEnglish(container);

    fireEvent.click(screen.getByRole("button", { name: retryLabel }));
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  test("permission-denied state renders localized blocked alert without a retry action", async () => {
    ui.me.mockResolvedValueOnce({ ...identity, capabilities: ["fleet.read"] });
    const { container } = await renderPage();

    expect(screen.getByTestId("console-vehicle-create-blocked")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(vc("page.blocked"));
    expect(screen.queryByRole("button")).toBeNull();
    if (locale === "ar") expectNoEnglish(container);
  });
});
