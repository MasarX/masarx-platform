jest.mock("@masarx/api/server", () => ({
  createUiServerClient: jest.fn(),
}));

jest.mock("../../packages/ui/src/resource-page", () => ({
  ResourcePage: () => null,
}));

jest.mock("../../packages/ui/src/tracking-search-form", () => ({
  TrackingSearchForm: () => null,
}));

import { screen, within } from "@testing-library/react";
import type { UiNavigation } from "@masarx/api";
import arMessages from "../../packages/config/messages/ar.json";
import enMessages from "../../packages/config/messages/en.json";
import { localizeNavigation } from "../../packages/ui/src/i18n";
import {
  renderShipmentPodAssetSection,
  renderShipmentTimelineSection,
} from "../../packages/ui/src/shipment-resource-page";
import { renderWithIntl } from "./test-utils";

const ARABIC_SCRIPT_RE = /[\u0600-\u06FF]/;

let previousLocale: string | undefined;

beforeEach(() => {
  previousLocale = process.env.NEXT_PUBLIC_LOCALE;
});

afterEach(() => {
  if (previousLocale === undefined) {
    delete process.env.NEXT_PUBLIC_LOCALE;
  } else {
    process.env.NEXT_PUBLIC_LOCALE = previousLocale;
  }
});

describe("Portal Arabic shipment timeline and navigation labels (#2064)", () => {
  it.each(["ar", "ar-SA"] as const)(
    "translates Timeline, Note, and sibling Shipment History badges and facts in %s with zero raw English leaks",
    (locale) => {
      process.env.NEXT_PUBLIC_LOCALE = locale;

      renderWithIntl(
        renderShipmentTimelineSection({
          appBasePath: "/portal",
          canViewTrace: false,
          locale,
          timeZone: "UTC",
          testIdPrefix: "portal-resource",
          timelineError: null,
          timeline: {
            shipment_id: "shipment-2064",
            timeline_events: [
              {
                event_id: "evt-note-timeline",
                event_source: "shipment_action",
                event_type: "note",
                status: "timeline",
                event_time: "2026-12-07T09:00:00.000Z",
                summary: "SHP-2064",
                metadata: {
                  action_category: "timeline",
                  canonical_status: "pending_dispatch",
                },
              },
              {
                event_id: "evt-status-change",
                event_source: "shipment_action",
                event_type: "status_change",
                status: "out_for_delivery",
                event_time: "2026-12-07T09:15:00.000Z",
                metadata: {
                  action_category: "operational",
                },
              },
              {
                event_id: "evt-decision",
                event_source: "decision_log",
                event_type: "shipment_create",
                status: "completed",
                event_time: "2026-12-07T09:30:00.000Z",
                metadata: {},
              },
              {
                event_id: "evt-outbound",
                event_source: "outbound_communication",
                event_type: "comms_whatsapp",
                status: "failed",
                event_time: "2026-12-07T09:45:00.000Z",
                metadata: {},
              },
            ],
          },
        }),
        { locale: "ar", messages: arMessages }
      );

      const noteEvent = screen.getByTestId("portal-resource-shipment-timeline-event-0");
      expect(within(noteEvent).getByText("إجراء الشحنة")).toBeInTheDocument();
      expect(within(noteEvent).getByText("ملاحظة")).toBeInTheDocument();
      expect(within(noteEvent).getAllByText("الخط الزمني").length).toBeGreaterThanOrEqual(2);
      expect(within(noteEvent).getByText("بانتظار الإرسال")).toBeInTheDocument();
      expect(within(noteEvent).queryByText(/^Note$/i)).not.toBeInTheDocument();
      expect(within(noteEvent).queryByText(/^Timeline$/i)).not.toBeInTheDocument();

      const statusEvent = screen.getByTestId("portal-resource-shipment-timeline-event-1");
      expect(within(statusEvent).getByText("تغيير الحالة")).toBeInTheDocument();
      expect(within(statusEvent).getByText("خارج للتسليم")).toBeInTheDocument();
      expect(within(statusEvent).getByText("تشغيلي")).toBeInTheDocument();

      const decisionEvent = screen.getByTestId("portal-resource-shipment-timeline-event-2");
      expect(within(decisionEvent).getByText("إنشاء الشحنة")).toBeInTheDocument();
      expect(within(decisionEvent).getByText("مكتمل")).toBeInTheDocument();

      const outboundEvent = screen.getByTestId("portal-resource-shipment-timeline-event-3");
      expect(within(outboundEvent).getByText("واتساب")).toBeInTheDocument();
      expect(within(outboundEvent).getByText("فشل")).toBeInTheDocument();
    }
  );

  it("translates POD asset kind badges in Arabic without leaking English Signature or Photo", () => {
    process.env.NEXT_PUBLIC_LOCALE = "ar";

    renderWithIntl(
      renderShipmentPodAssetSection({
        appBasePath: "/portal",
        locale: "ar-SA",
        timeZone: "UTC",
        testIdPrefix: "portal-resource",
        assetsError: null,
        assets: [
          {
            shipment_id: "shipment-2064",
            artifact_id: "art-1",
            asset_kind: "signature",
            file_name: "sig-2064.png",
          },
          {
            shipment_id: "shipment-2064",
            artifact_id: "art-2",
            asset_kind: "photo",
            file_name: "photo-2064.jpg",
          },
        ],
      }),
      { locale: "ar", messages: arMessages }
    );

    const sig = screen.getByTestId("portal-resource-shipment-pod-asset-0");
    expect(within(sig).getByText("توقيع المستلم")).toBeInTheDocument();
    expect(within(sig).getByText("توقيع")).toBeInTheDocument();
    expect(within(sig).queryByText(/^Signature$/i)).not.toBeInTheDocument();

    const photo = screen.getByTestId("portal-resource-shipment-pod-asset-1");
    expect(within(photo).getByText("صورة الإثبات")).toBeInTheDocument();
    expect(within(photo).getByText("صورة")).toBeInTheDocument();
    expect(within(photo).queryByText(/^Photo$/i)).not.toBeInTheDocument();
  });

  it("keeps English labels for Timeline and Note when app locale is en", () => {
    process.env.NEXT_PUBLIC_LOCALE = "en";

    renderWithIntl(
      renderShipmentTimelineSection({
        appBasePath: "/portal",
        canViewTrace: false,
        locale: "en-US",
        timeZone: "UTC",
        testIdPrefix: "portal-resource",
        timelineError: null,
        timeline: {
          shipment_id: "shipment-2064",
          timeline_events: [
            {
              event_id: "evt-note-en",
              event_source: "shipment_action",
              event_type: "note",
              status: "timeline",
              event_time: "2026-12-07T09:00:00.000Z",
              metadata: { action_category: "timeline" },
            },
          ],
        },
      }),
      { locale: "en", messages: enMessages }
    );

    const noteEvent = screen.getByTestId("portal-resource-shipment-timeline-event-0");
    expect(within(noteEvent).getByText("Shipment action")).toBeInTheDocument();
    expect(within(noteEvent).getByText("Note")).toBeInTheDocument();
    expect(within(noteEvent).getAllByText("Timeline").length).toBeGreaterThanOrEqual(2);
  });

  it.each(["ar", "ar-SA"] as const)(
    "translates SLA Deadline Alerts and sibling Portal nav items in %s even when DB rows omit label_ar",
    (locale) => {
      const navigation: UiNavigation = {
        app: "portal",
        sections: [
          {
            id: "operations",
            label: "Operations",
            items: [
              {
                id: "portal-dispatch-exception-review",
                label: "Dispatch Exception Review",
                href: "/portal/operations/exceptions/dispatch_exception_review",
                resource: "dispatch_exception_review",
                capability: "tasks.read",
              },
              {
                id: "portal-dispatch-exception-review-mine",
                label: "My Exception Reviews",
                href: "/portal/operations/exceptions/dispatch_exception_review_mine",
                resource: "dispatch_exception_review_mine",
                capability: "tasks.read",
              },
              {
                id: "portal-unassigned-exceptions",
                label: "Unassigned Exceptions",
                href: "/portal/operations/exceptions/unassigned_exceptions",
                resource: "unassigned_exceptions",
                capability: "tasks.read",
              },
              {
                id: "portal-sla-deadline-alerts",
                label: "SLA Deadline Alerts",
                href: "/portal/operations/exceptions/sla_deadline_alerts",
                resource: "sla_deadline_alerts",
                capability: "tasks.read",
              },
              {
                id: "portal-warehouse-transfer-items",
                label: "Warehouse Transfer Items",
                href: "/portal/resources/warehouse_transfer_items",
                resource: "warehouse_transfer_items",
                capability: "warehouse_transfers.read",
              },
              {
                id: "custom-sla-alias",
                label: "SLA Deadline Alerts",
                href: "/portal/operations/exceptions/sla_deadline_alerts",
              },
            ],
          },
        ],
      };

      const localized = localizeNavigation(navigation, locale);
      expect(localized.sections[0]?.label).toBe("العمليات");

      const labels = (localized.sections[0]?.items ?? []).map((item) => item.label);
      expect(labels).toEqual([
        "مراجعة استثناءات التوزيع",
        "مراجعات الاستثناءات الخاصة بي",
        "الاستثناءات غير المسندة",
        "تنبيهات مواعيد اتفاقية مستوى الخدمة",
        "عناصر تحويلات المستودعات",
        "تنبيهات مواعيد اتفاقية مستوى الخدمة",
      ]);

      for (const label of labels) {
        expect(label).not.toContain("SLA Deadline Alerts");
        expect(label).toMatch(ARABIC_SCRIPT_RE);
      }

      // Server-provided label_ar still takes precedence over shared catalog defaults.
      const overrideNav: UiNavigation = {
        app: "portal",
        sections: [
          {
            id: "operations",
            label: "Operations",
            label_ar: "عمليات مخصصة",
            items: [
              {
                id: "portal-sla-deadline-alerts",
                label: "SLA Deadline Alerts",
                label_ar: "تنبيهات مخصصة",
                href: "/portal/operations/exceptions/sla_deadline_alerts",
              },
            ],
          },
        ],
      };
      const overridden = localizeNavigation(overrideNav, locale);
      expect(overridden.sections[0]?.label).toBe("عمليات مخصصة");
      expect(overridden.sections[0]?.items[0]?.label).toBe("تنبيهات مخصصة");

      // English locale preserves original English labels.
      const english = localizeNavigation(navigation, "en");
      expect(english.sections[0]?.items[3]?.label).toBe("SLA Deadline Alerts");
    }
  );

  it("maintains exact EN/AR catalog parity for new shipment timeline and navigation namespaces", () => {
    const pairs: Array<[Record<string, string>, Record<string, string>]> = [
      [enMessages.ui.shipmentResource.timelineEventType, arMessages.ui.shipmentResource.timelineEventType],
      [enMessages.ui.shipmentResource.timelineStatus, arMessages.ui.shipmentResource.timelineStatus],
      [enMessages.ui.shipmentResource.podAssetKind, arMessages.ui.shipmentResource.podAssetKind],
      [enMessages.ui.navigation.sections, arMessages.ui.navigation.sections],
      [enMessages.ui.navigation.items, arMessages.ui.navigation.items],
    ];

    for (const [enMap, arMap] of pairs) {
      expect(Object.keys(arMap).sort()).toEqual(Object.keys(enMap).sort());
      for (const [key, arValue] of Object.entries(arMap)) {
        expect(arValue).toMatch(ARABIC_SCRIPT_RE);
        expect(arValue).not.toContain("\uFFFD");
        expect(arValue).not.toMatch(/\p{Bidi_Control}/u);
        expect(enMap[key]?.trim().length).toBeGreaterThan(0);
      }
    }
  });
});
