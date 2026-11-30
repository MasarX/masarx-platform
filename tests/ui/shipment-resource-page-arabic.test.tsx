jest.mock("@masarx/api/server", () => ({
  createUiServerClient: jest.fn(),
}));

jest.mock("../../packages/ui/src/resource-page", () => ({
  ResourcePage: ({
    renderDetailFooter,
  }: {
    renderDetailFooter?: (context: Record<string, unknown>) => unknown;
  }) => (
    <div data-testid="resource-page">
      {renderDetailFooter
        ? (renderDetailFooter({
            resourceKey: "shipments",
            detailId: "shipment-1",
            detail: { id: "shipment-1" },
            detailError: null,
            downloadHref: null,
            baseHref: "/console/resources/shipments",
            resource: { key: "shipments" },
          }) as React.ReactNode)
        : null}
    </div>
  ),
}));

jest.mock("../../packages/ui/src/tracking-search-form", () => ({
  TrackingSearchForm: () => <div data-testid="shipment-search-form" />,
}));

import { screen, within } from "@testing-library/react";
import { createUiServerClient } from "@masarx/api/server";
import { ShipmentResourcePage } from "../../packages/ui/src/shipment-resource-page";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { renderWithIntl } from "./test-utils";

const copy = {
  ar: {
    podTitle: "إثبات التسليم",
    podDescription: "مستندات الإثبات المعتمدة المسجلة لتسليم هذه الشحنة.",
    signature: "توقيع المستلم",
    photo: "صورة الإثبات",
    download: "تنزيل الملف",
    outbound: "اتصال صادر",
    decision: "القرار",
    unknown: "غير معروف",
    podUnavailable: "ملفات إثبات التسليم غير متاحة حاليًا.",
    podLoadFailed: "تعذّر تحميل ملفات إثبات التسليم.",
    podEmpty: "لم تُسجَّل ملفات إثبات تسليم بعد.",
  },
  en: {
    podTitle: "Proof of delivery",
    podDescription: "Authorized proof artifacts captured for this shipment handover.",
    signature: "Recipient signature",
    photo: "Proof photo",
    download: "Download asset",
    outbound: "Outbound communication",
    decision: "Decision",
    unknown: "Unknown",
    podUnavailable: "Proof-of-delivery assets are unavailable right now.",
    podLoadFailed: "Proof-of-delivery assets could not be loaded.",
    podEmpty: "No POD assets recorded yet.",
  },
} as const;

type Locale = keyof typeof copy;

const mockedCreateUiServerClient = createUiServerClient as unknown as jest.Mock;
let previousLocale: string | undefined;

beforeEach(() => {
  previousLocale = process.env.NEXT_PUBLIC_LOCALE;
  mockedCreateUiServerClient.mockReset();
});

afterEach(() => {
  if (previousLocale === undefined) delete process.env.NEXT_PUBLIC_LOCALE;
  else process.env.NEXT_PUBLIC_LOCALE = previousLocale;
});

async function renderShipment(locale: Locale, overrides: Record<string, unknown> = {}) {
  process.env.NEXT_PUBLIC_LOCALE = locale;
  mockedCreateUiServerClient.mockReturnValue({
    me: jest.fn().mockResolvedValue({ org: { id: "org-1" }, locale, timezone: "UTC", capabilities: ["shipments.read"] }),
    readRegistry: jest.fn().mockResolvedValue({ resources: [] }),
    getShipmentTimeline: jest.fn().mockResolvedValue({
      shipment_id: "shipment-1",
      timeline_events: [
        { event_id: "evt-1", event_source: "outbound_communication", event_type: "comms_sms", summary: "SHP-1001", metadata: {} },
        { event_id: "evt-2", event_source: "decision_log", metadata: { decision_reason: "Block 4, Street 12" } },
      ],
    }),
    getShipmentPodAssets: jest.fn().mockResolvedValue([
      { shipment_id: "shipment-1", artifact_id: "artifact-1", asset_kind: "signature", file_name: "signature-1.png" },
      { shipment_id: "shipment-1", artifact_id: "artifact-2", asset_kind: "photo", file_name: "photo-1.jpg" },
    ]),
    ...overrides,
  });
  renderWithIntl(await ShipmentResourcePage({
    appKey: "console",
    appBasePath: "/console",
    searchParams: { id: "shipment-1", detail_open: "1" },
    testIdPrefix: "ship",
  }), { locale, messages: locale === "ar" ? arMessages : enMessages });
}

describe.each(["ar", "en"] as const)("shipment detail copy in %s", (locale) => {
  const text = copy[locale];

  test("names the proof of delivery, its assets and download links", async () => {
    await renderShipment(locale);
    const pod = screen.getByTestId("ship-shipment-pod-assets");
    expect(within(pod).getByText(text.podTitle)).toBeInTheDocument();
    expect(within(pod).getByText(text.podDescription)).toBeInTheDocument();
    const signature = screen.getByTestId("ship-shipment-pod-asset-0");
    expect(within(signature).getByText(text.signature)).toBeInTheDocument();
    expect(within(screen.getByTestId("ship-shipment-pod-asset-1")).getByText(text.photo)).toBeInTheDocument();
    const download = within(signature).getByRole("link", { name: text.download });
    expect(download).toHaveAttribute("href", expect.stringContaining("id=artifact-1"));
    expect(download.parentElement).toHaveClass("text-end");
    expect(within(signature).getByText("signature-1.png")).toHaveAttribute("dir", "auto");
  });

  test("names the timeline sources and keeps user text in its own direction", async () => {
    await renderShipment(locale);
    const outbound = screen.getByTestId("ship-shipment-timeline-event-0");
    expect(within(outbound).getByText(text.outbound)).toBeInTheDocument();
    expect(within(outbound).getByText("SHP-1001")).toHaveAttribute("dir", "auto");
    const decision = screen.getByTestId("ship-shipment-timeline-event-1");
    expect(within(decision).getAllByText(text.decision).length).toBeGreaterThan(0);
    expect(within(decision).getByText(text.unknown)).toBeInTheDocument();
    expect(within(decision).getByText("Block 4, Street 12")).toHaveAttribute("dir", "auto");
  });

  test("reports unavailable and empty proof of delivery", async () => {
    await renderShipment(locale, { getShipmentPodAssets: jest.fn().mockRejectedValue(new Error("synthetic")) });
    const failed = screen.getByTestId("ship-shipment-pod-assets");
    expect(within(failed).getByText(text.podUnavailable)).toBeInTheDocument();
    expect(within(failed).getByText(text.podLoadFailed)).toBeInTheDocument();
  });

  test("reports no proof of delivery yet", async () => {
    await renderShipment(locale, { getShipmentPodAssets: jest.fn().mockResolvedValue([]) });
    expect(within(screen.getByTestId("ship-shipment-pod-assets")).getByText(text.podEmpty)).toBeInTheDocument();
  });
});
