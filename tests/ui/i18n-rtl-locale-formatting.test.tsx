import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { LabelDesignerLocaleProvider } from "../../packages/ui/src/label-designer/i18n";
import { DraftTimeline } from "../../packages/ui/src/label-designer/draft-timeline";
import { PodViewer } from "../../packages/ui/src/pod/pod-viewer";
import { CodReconciliation } from "../../packages/ui/src/settlement/cod-reconciliation";
import { buildKpiCards } from "../../packages/ui/src/dashboard-metrics-builder";
import { getCachedDateTimeFormatter, getCachedNumberFormatter } from "../../packages/ui/src/intl-cache";

describe("Shared UI locale formatting and RTL isolation", () => {
  it("formats DraftTimeline timestamps in the active locale and uses logical text-start", () => {
    const updatedAt = "2025-06-01T10:30:00Z";
    const expectedAr = getCachedDateTimeFormatter("ar", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(updatedAt));

    const { container } = render(
      <LabelDesignerLocaleProvider locale="ar">
        <DraftTimeline
          drafts={[
            {
              id: "d-1",
              scope_type: "tenant",
              scope_id: "org-1",
              label_type: "shipping",
              draft_name: "مسودة 1",
              draft_value: {},
              status: "draft",
              updated_at: updatedAt,
              published_at: null,
            },
          ]}
          selectedDraftId="d-1"
          onSelect={jest.fn()}
        />
      </LabelDesignerLocaleProvider>,
    );

    expect(screen.getByText(expectedAr)).toBeInTheDocument();
    const button = screen.getByTestId("draft-timeline-item-0");
    expect(button.className).toContain("text-start");
    expect(button.className).not.toContain("text-left");
    expect(container.querySelector(".text-left")).toBeNull();
  });

  it("formats PodViewer capturedAt with explicit locale and isolates coordinates in <bdi>", () => {
    const capturedAt = "2025-06-01T10:30:00Z";
    const expectedAr = getCachedDateTimeFormatter("ar", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(capturedAt));

    const { container } = render(
      <PodViewer
        locale="ar"
        pod={{
          capturedAt,
          latitude: 24.7136,
          longitude: 46.6753,
          otpConfirmed: true,
        }}
      />,
    );

    expect(screen.getByText(expectedAr).tagName).toBe("BDI");
    expect(screen.getByText("24.713600, 46.675300").tagName).toBe("BDI");
    expect(container.querySelector('[dir="ltr"]')).toBeNull();
  });

  it("localizes CodReconciliation statuses, formats numbers in Arabic, and uses logical alignment", () => {
    const { container } = render(
      <CodReconciliation
        locale="ar-SA"
        entries={[
          {
            id: "1",
            orderId: "ORD-1001",
            expectedAmount: 1200,
            collectedAmount: 1000,
            currency: "SAR",
            status: "short",
          },
          {
            id: "2",
            orderId: "ORD-1002",
            expectedAmount: 500,
            collectedAmount: 500,
            currency: "SAR",
            status: "matched",
          },
        ]}
      />,
    );

    const fmt = getCachedNumberFormatter("ar-SA");
    expect(screen.getByText(`${fmt.format(1700)} SAR`).tagName).toBe("BDI");
    expect(screen.getByText(`${fmt.format(1500)} SAR`).tagName).toBe("BDI");
    expect(screen.getByText(`${fmt.format(-200)} SAR`).tagName).toBe("BDI");
    expect(screen.getByText("ORD-1001").tagName).toBe("BDI");
    expect(screen.getByText("نقص")).toBeInTheDocument();
    expect(screen.getByText("مطابق")).toBeInTheDocument();
    expect(screen.queryByText("short")).not.toBeInTheDocument();
    expect(screen.queryByText("matched")).not.toBeInTheDocument();
    expect(container.querySelector(".text-left")).toBeNull();
    expect(container.querySelector(".text-right")).toBeNull();
    expect(container.querySelectorAll(".text-start").length).toBeGreaterThan(0);
    expect(container.querySelectorAll(".text-end").length).toBeGreaterThan(0);
  });

  it("formats buildKpiCards counts with the provided locale instead of browser defaults", () => {
    const counts = new Map<string, number | null>([
      ["shipments", 1250],
      ["in_transit", 400],
      ["out_for_delivery", 100],
      ["exceptions", 12],
      ["delivered", 1000],
    ]);
    const arCards = buildKpiCards(counts, (key) => key, undefined, "ar-SA");
    const fmt = getCachedNumberFormatter("ar-SA");
    expect(arCards[0].value).toBe(fmt.format(1250));
    expect(arCards[1].value).toBe(fmt.format(500));
    expect(arCards[2].value).toBe(fmt.format(12));
  });

  it("isolates Portal command-palette shortcut hints with <bdi> instead of forcing dir='ltr'", () => {
    const portalFrame = readFileSync(
      resolve(__dirname, "../../apps/portal/app/_frame/frame.tsx"),
      "utf8",
    );
    expect(portalFrame).not.toContain('<kbd dir="ltr"');
    expect(portalFrame).toContain("<kbd className=");
    expect(portalFrame).toContain("<bdi>{hydrated && /mac|iphone|ipad/i.test(navigator.platform)");
  });
});
