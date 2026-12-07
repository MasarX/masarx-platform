import * as React from "react";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createUiServerClient } from "@masarx/api/server";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { ShipmentResourcePage } from "../../packages/ui/src/shipment-resource-page";
import { TrackingPage } from "../../packages/ui/src/tracking-page";
import { renderWithIntl } from "./test-utils";

const mockPush = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockPush,
    replace: jest.fn(),
    refresh: jest.fn(),
  }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/portal/tracking",
}));

jest.mock("@masarx/api/server", () => ({
  createUiServerClient: jest.fn(),
}));

jest.mock("../../packages/ui/src/resource-page", () => ({
  ResourcePage: ({
    searchParams,
    testIdPrefix,
    visibleColumnKeys,
  }: {
    searchParams: Record<string, string | string[] | undefined>;
    testIdPrefix?: string;
    visibleColumnKeys?: readonly string[];
  }) => (
    <div
      data-testid={testIdPrefix ? `${testIdPrefix}-ready` : "resource-page-ready"}
      data-identifier={String(searchParams.identifier ?? "")}
      data-tracking={String(searchParams.tracking ?? "")}
      data-tracking-number={String(searchParams.tracking_number ?? "")}
      data-visible-column-keys={(visibleColumnKeys ?? []).join(",")}
    />
  ),
}));

const mockedCreateUiServerClient = createUiServerClient as unknown as jest.Mock;

async function resolveShipmentResourceElements(
  node: React.ReactNode
): Promise<React.ReactNode> {
  if (Array.isArray(node)) {
    return Promise.all(node.map((child) => resolveShipmentResourceElements(child)));
  }
  if (!React.isValidElement(node)) {
    return node;
  }
  const props = node.props as Record<string, unknown>;
  if (node.type === ShipmentResourcePage) {
    const resolved = await ShipmentResourcePage(
      props as React.ComponentProps<typeof ShipmentResourcePage>
    );
    return resolveShipmentResourceElements(resolved);
  }
  if ("children" in props && props.children !== undefined) {
    const resolvedChildren = await resolveShipmentResourceElements(
      props.children as React.ReactNode
    );
    return React.cloneElement(node, undefined, resolvedChildren);
  }
  return node;
}

function seedClient(locale: "en" | "ar") {
  mockedCreateUiServerClient.mockReturnValue({
    publicTrackingConfig: jest.fn().mockResolvedValue({
      resource_key: "shipments",
      filter_key: "tracking_number",
      param_key: "tracking_number",
    }),
    me: jest.fn().mockResolvedValue({
      user: { id: "sender-1" },
      org: { id: "org-1" },
      locale,
      timezone: "UTC",
      capabilities: ["shipments.read"],
    }),
    trackingRegistry: jest.fn().mockResolvedValue({
      resource_key: "shipments",
    }),
    readRegistry: jest.fn().mockResolvedValue({
      resources: [
        {
          key: "shipments",
          label: "Shipments",
          relation: "public.shipments",
          id_column: "id",
          capability_read: "shipments.read",
        },
      ],
    }),
    getShipmentTimeline: jest.fn().mockResolvedValue(null),
    getShipmentPodAssets: jest.fn().mockResolvedValue([]),
  });
}

describe.each([
  {
    locale: "en" as const,
    dir: "ltr" as const,
    messages: enMessages,
    expectedLabel: enMessages.ui.shipmentResource.search.identifier,
    expectedPlaceholder: enMessages.ui.shipmentResource.search.placeholder,
    expectedSearchLabel: enMessages.ui.tracking.form.search,
    expectedClearLabel: enMessages.ui.tracking.form.clear,
  },
  {
    locale: "ar" as const,
    dir: "rtl" as const,
    messages: arMessages,
    expectedLabel: arMessages.ui.shipmentResource.search.identifier,
    expectedPlaceholder: arMessages.ui.shipmentResource.search.placeholder,
    expectedSearchLabel: arMessages.ui.tracking.form.search,
    expectedClearLabel: arMessages.ui.tracking.form.clear,
  },
])("Portal /tracking unified lookup bar ($locale)", ({
  locale,
  dir,
  messages,
  expectedLabel,
  expectedPlaceholder,
  expectedSearchLabel,
  expectedClearLabel,
}) => {
  let previousLocale: string | undefined;

  beforeEach(() => {
    previousLocale = process.env.NEXT_PUBLIC_LOCALE;
    process.env.NEXT_PUBLIC_LOCALE = locale;
    mockPush.mockReset();
    mockedCreateUiServerClient.mockReset();
    seedClient(locale);
  });

  afterEach(() => {
    if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
    else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
  });

  it("renders only ONE lookup form and suppresses the nested ShipmentResourcePage search card", async () => {
    const rawTree = await TrackingPage({
      appKey: "portal",
      appBasePath: "/portal",
      searchParams: { tracking: "ORD-4040" },
      testIdPrefix: "portal-tracking",
      locale,
    });
    const resolvedTree = await resolveShipmentResourceElements(rawTree);

    const { container } = renderWithIntl(<div dir={dir}>{resolvedTree}</div>, {
      locale,
      messages,
    });

    expect(container.querySelectorAll("form")).toHaveLength(1);
    expect(screen.getAllByRole("searchbox")).toHaveLength(1);
    expect(screen.getByTestId("portal-tracking-form")).toHaveAttribute(
      "data-tracking-param",
      "tracking"
    );
    expect(screen.getByTestId("portal-tracking-form")).toHaveAttribute(
      "data-tracking-filter",
      "identifier"
    );
    expect(screen.getByRole("searchbox", { name: expectedLabel })).toHaveAttribute(
      "placeholder",
      expectedPlaceholder
    );
    expect(screen.getByTestId("portal-tracking-input")).toHaveValue("ORD-4040");
    expect(screen.getByTestId("portal-tracking-submit")).toHaveTextContent(expectedSearchLabel);
    expect(screen.getByTestId("portal-tracking-clear")).toHaveTextContent(expectedClearLabel);

    expect(screen.queryByTestId("portal-tracking-results-shipment-search")).toBeNull();
    expect(screen.queryByTestId("portal-tracking-results-shipment-search-form")).toBeNull();

    const results = screen.getByTestId("portal-tracking-results-ready");
    expect(results).toHaveAttribute("data-identifier", "ORD-4040");
    expect(results).toHaveAttribute("data-tracking", "");
    expect(results).toHaveAttribute("data-tracking-number", "");
    expect(results).toHaveAttribute(
      "data-visible-column-keys",
      "tracking_number,status,promised_delivery_date,client_reference_number"
    );
  });

  it("submits via Enter or Search to sync ?tracking= URL and clears input and query cleanly", async () => {
    const user = userEvent.setup();
    const emptyTree = await TrackingPage({
      appKey: "portal",
      appBasePath: "/portal",
      searchParams: {},
      testIdPrefix: "portal-tracking",
      locale,
    });

    const emptyView = renderWithIntl(
      <div dir={dir}>{await resolveShipmentResourceElements(emptyTree)}</div>,
      { locale, messages }
    );

    expect(screen.getByTestId("portal-tracking-empty")).toBeInTheDocument();
    expect(screen.queryByTestId("portal-tracking-query-readback")).toBeNull();

    const emptyInput = screen.getByTestId("portal-tracking-input") as HTMLInputElement;
    await user.type(emptyInput, "+12025550123{Enter}");

    expect(mockPush).toHaveBeenCalledWith(
      `/portal/tracking?tracking=${encodeURIComponent("+12025550123")}`
    );
    emptyView.unmount();

    mockPush.mockReset();
    const activeTree = await TrackingPage({
      appKey: "portal",
      appBasePath: "/portal",
      searchParams: { tracking: "+12025550123" },
      testIdPrefix: "portal-tracking",
      locale,
    });
    renderWithIntl(
      <div dir={dir}>{await resolveShipmentResourceElements(activeTree)}</div>,
      { locale, messages }
    );

    const activeInput = screen.getByTestId("portal-tracking-input") as HTMLInputElement;
    expect(activeInput.value).toBe("+12025550123");
    expect(screen.getByTestId("portal-tracking-query-readback")).toHaveAttribute(
      "role",
      "status"
    );

    await user.click(screen.getByTestId("portal-tracking-clear"));
    expect(activeInput.value).toBe("");
    expect(mockPush).toHaveBeenCalledWith("/portal/tracking");
  });

  it("keeps standalone ShipmentResourcePage search card intact by default", async () => {
    const standalone = await ShipmentResourcePage({
      appKey: "portal",
      appBasePath: "/portal",
      searchParams: { identifier: "MX-9001" },
      testIdPrefix: "portal-shipments",
    });

    const { container } = renderWithIntl(<div dir={dir}>{standalone}</div>, {
      locale,
      messages,
    });

    expect(container.querySelectorAll("form")).toHaveLength(1);
    expect(screen.getByTestId("portal-shipments-shipment-search")).toBeInTheDocument();
    const searchForm = screen.getByTestId("portal-shipments-shipment-search-form");
    expect(searchForm).toHaveAttribute("action", "/portal/resources/shipments");
    expect(searchForm).toHaveAttribute("data-tracking-param", "identifier");
    expect(screen.getByTestId("portal-shipments-shipment-search-input")).toHaveValue("MX-9001");
    expect(screen.getByTestId("portal-shipments-ready")).toHaveAttribute(
      "data-identifier",
      "MX-9001"
    );
    expect(screen.getByTestId("portal-shipments-ready")).toHaveAttribute(
      "data-visible-column-keys",
      ""
    );
  });
});
