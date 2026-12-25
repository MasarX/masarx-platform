// #2601: the Portal shipment detail header mirrors its directional chevrons in RTL and keeps its
// controls apart on 390px phones; the Portal shipments empty state speaks about shipments, never "resource".
jest.mock("@masarx/api/server", () => ({
  createUiServerClient: jest.fn(),
}));

jest.mock("@masarx/api", () => ({
  ...jest.requireActual("@masarx/api"),
  createUiClient: jest.fn(),
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/resources/shipments",
  useParams: () => ({}),
}));

import { render, screen, within } from "@testing-library/react";
import { createUiServerClient } from "@masarx/api/server";
import { ChevronEndIcon, ChevronStartIcon } from "../../packages/ui/src/icons";
import { PortalShipmentListPage } from "../../packages/ui/src/portal-shipment-list-page";
import { ResourceDetailClient } from "../../packages/ui/src/resource-detail-client";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { renderWithIntl } from "./test-utils";

const mockedCreateUiServerClient = createUiServerClient as unknown as jest.Mock;

const SHIPMENTS_RESOURCE = {
  key: "shipments",
  label: "Shipments",
  label_ar: "الشحنات",
  relation: "public.shipments",
  id_column: "id",
  capability_read: "shipments.read",
  capability_write: "shipments.write",
  scope_columns: { tenant: "organization_id", client: "client_id", sender: "sender_id" },
  filters: [{ key: "tracking_number", column: "tracking_number", op: "ilike" }],
  default_sort: { column: "created_at", direction: "desc" as const },
  columns: [
    { key: "tracking_number", label: "Tracking #" },
    { key: "status", label: "Status" },
  ],
};

function createEmptySenderClient() {
  return {
    readRegistry: jest.fn().mockResolvedValue({ resources: [SHIPMENTS_RESOURCE] }),
    me: jest.fn().mockResolvedValue({
      user: { id: "user-sender-1", user_type: "sender_user" },
      org: { id: "org-1" },
      locale: "en-US",
      timezone: "UTC",
      access_scope: { scope_type: "sender", scope_id: "sender-1" },
      capabilities: ["shipments.read"],
    }),
    settingsPreview: jest.fn().mockResolvedValue({ value: {} }),
    listLookupValues: jest.fn().mockResolvedValue([]),
    listResource: jest.fn().mockResolvedValue({ items: [], total: 0, offset: 0, total_is_estimate: false }),
    getResource: jest.fn().mockResolvedValue(null),
    getShipmentTimeline: jest.fn().mockResolvedValue({ shipment_id: "", timeline_events: [] }),
    getShipmentPodAssets: jest.fn().mockResolvedValue([]),
    filterOperators: jest.fn().mockResolvedValue({ operators: [] }),
    tableViews: jest.fn().mockResolvedValue({ views: {} }),
    commandRegistry: jest.fn().mockResolvedValue({ commands: [] }),
  };
}

const RESOURCE_JARGON = /resource|المورد/i;

let previousLocale: string | undefined;

beforeEach(() => {
  previousLocale = process.env.NEXT_PUBLIC_LOCALE;
  jest.resetAllMocks();
});

afterEach(() => {
  if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
});

describe("shared directional chevrons", () => {
  it("mirror themselves in RTL so callers never flip them", () => {
    const { container } = render(
      <>
        <ChevronStartIcon />
        <ChevronEndIcon />
      </>
    );
    const [start, end] = Array.from(container.querySelectorAll("svg"));
    expect(start).toHaveAttribute("data-icon-direction", "start");
    expect(end).toHaveAttribute("data-icon-direction", "end");
    for (const icon of [start, end]) {
      expect(icon).toHaveClass("rtl:rotate-180");
      expect(icon).toHaveAttribute("aria-hidden");
    }
  });
});

describe("resource detail header", () => {
  const props = {
    detailId: "shp-1",
    initialOpen: true,
    initialLayout: "full" as const,
    detailTitle: "MX-1001",
    detailBody: <div>Detail content</div>,
    navigation: { prevHref: "/portal/resources/shipments?id=shp-0", nextHref: null, currentIndex: 1, totalCount: 3 },
    listHref: "/portal/resources/shipments",
    table: <div>Table content</div>,
    splitLayoutStorageKey: "test:split",
    appBasePath: "/portal",
    detailPreferenceResourceKey: "shipments",
    testIdPrefix: "portal-resource",
  };

  it.each([
    ["en", "ltr"],
    ["ar", "rtl"],
  ] as const)("mirrors the back and pagination chevrons and spaces wrapped controls (%s)", (locale, dir) => {
    document.documentElement.setAttribute("dir", dir);
    try {
      renderWithIntl(<ResourceDetailClient {...props} />, {
        locale,
        messages: locale === "ar" ? arMessages : enMessages,
      });

      const header = screen.getByTestId("resource-detail-header-controls");
      // The header wraps rather than squeezing, with explicit row and column gaps between wrapped groups.
      expect(header).toHaveClass("flex", "flex-wrap", "gap-x-3", "gap-y-2");

      const back = within(header).getAllByRole("button")[0];
      expect(back).toHaveClass("min-h-8");
      expect(back.querySelector("svg")).toHaveAttribute("data-icon-direction", "start");
      expect(back.querySelector("svg")).toHaveClass("rtl:rotate-180");

      const actions = screen.getByTestId("resource-detail-header-actions");
      // When wrapped, the action group sits on its own row at the inline end, with gaps inside it too.
      expect(actions).toHaveClass("ms-auto", "flex-wrap", "justify-end", "gap-x-2", "gap-y-2");
      expect(within(actions).getByTestId("portal-resource-detail-toggle")).toBeInTheDocument();

      const directions = Array.from(actions.querySelectorAll("svg[data-icon-direction]")).map((icon) =>
        icon.getAttribute("data-icon-direction")
      );
      expect(directions).toEqual(["start", "end"]);
      for (const icon of Array.from(actions.querySelectorAll("svg[data-icon-direction]"))) {
        expect(icon).toHaveClass("rtl:rotate-180");
      }
    } finally {
      document.documentElement.removeAttribute("dir");
    }
  });
});

describe.each([
  ["en", enMessages, "No shipments yet."],
  ["ar", arMessages, "لا توجد شحنات بعد."],
] as const)("Portal shipments empty state (%s)", (locale, messages, title) => {
  it("uses customer shipment copy and never says resource", async () => {
    process.env.NEXT_PUBLIC_LOCALE = locale;
    mockedCreateUiServerClient.mockReturnValue(createEmptySenderClient());

    renderWithIntl(
      await PortalShipmentListPage({ appBasePath: "/portal", searchParams: {}, testIdPrefix: "portal-resource" }),
      { locale, messages }
    );

    const empty = screen.getByTestId("portal-resource-ready").querySelector('[role="status"][data-state="empty"]');
    expect(empty).not.toBeNull();
    expect(messages.ui.portalShipmentList.empty.title).toBe(title);
    expect(within(empty as HTMLElement).getByText(title)).toBeVisible();
    expect(
      within(empty as HTMLElement).getByText(messages.ui.portalShipmentList.empty.description)
    ).toBeVisible();
    expect(empty?.textContent ?? "").not.toMatch(RESOURCE_JARGON);
    expect(screen.queryByText(messages.ui.resourcePage.table.empty)).toBeNull();
  });
});
