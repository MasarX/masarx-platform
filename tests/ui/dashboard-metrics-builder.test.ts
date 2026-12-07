import {
  buildKpiCards,
  buildStatusDonut,
  loadDashboardMetricsPolicy,
  resolveDashboardMetricsPolicy,
  resolveDeliveryRateTone,
} from "../../packages/ui/src/dashboard-metrics-builder";

const mockT = (key: string) => key;

const PLATFORM_DEFAULT_POLICY = resolveDashboardMetricsPolicy({
  delivery_rate_success_threshold: 90,
  delivery_rate_warning_threshold: 70,
  kpi_keys: [
    "shipments",
    "in_transit",
    "out_for_delivery",
    "exceptions",
    "delivered",
  ],
});

const PLATFORM_DEFAULT_CONFIG = {
  deliveryRateThresholds: PLATFORM_DEFAULT_POLICY.deliveryRateThresholds,
  kpiKeys: PLATFORM_DEFAULT_POLICY.kpiKeys ?? undefined,
};

describe("buildKpiCards", () => {
  it("computes KPI cards from resource counts using platform default thresholds", () => {
    const counts = new Map<string, number | null>([
      ["shipments", 100],
      ["in_transit", 20],
      ["out_for_delivery", 10],
      ["exceptions", 5],
      ["delivered", 80],
    ]);

    const cards = buildKpiCards(counts, mockT, PLATFORM_DEFAULT_CONFIG);

    expect(cards).toHaveLength(4);
    expect(cards[0]).toMatchObject({
      title: "metricsTotalShipments",
      value: "100",
      tone: "neutral",
    });
    expect(cards[1]).toMatchObject({
      title: "metricsActiveDeliveries",
      value: "30",
      tone: "success",
    });
    expect(cards[2]).toMatchObject({
      title: "metricsPendingExceptions",
      value: "5",
      tone: "warning",
    });
    expect(cards[3]).toMatchObject({
      title: "metricsDeliveryRate",
      value: "80%",
      tone: "warning",
    });
  });

  it("handles empty counts gracefully", () => {
    const counts = new Map<string, number | null>();
    const cards = buildKpiCards(counts, mockT, PLATFORM_DEFAULT_CONFIG);

    expect(cards).toHaveLength(4);
    expect(cards[0].value).toBe("0");
    expect(cards[3].value).toBe("0%");
  });

  it("handles null counts", () => {
    const counts = new Map<string, number | null>([
      ["shipments", null],
      ["in_transit", null],
    ]);
    const cards = buildKpiCards(counts, mockT, PLATFORM_DEFAULT_CONFIG);

    expect(cards[0].value).toBe("0");
    expect(cards[1].value).toBe("0");
  });

  it("applies warning tone for exceptions > 0", () => {
    const counts = new Map<string, number | null>([["exceptions", 3]]);
    const cards = buildKpiCards(counts, mockT, PLATFORM_DEFAULT_CONFIG);
    const exceptionsCard = cards.find(
      (c) => c.title === "metricsPendingExceptions",
    );
    expect(exceptionsCard?.tone).toBe("warning");
  });

  it("applies neutral tone when exceptions is 0", () => {
    const counts = new Map<string, number | null>([["exceptions", 0]]);
    const cards = buildKpiCards(counts, mockT, PLATFORM_DEFAULT_CONFIG);
    const exceptionsCard = cards.find(
      (c) => c.title === "metricsPendingExceptions",
    );
    expect(exceptionsCard?.tone).toBe("neutral");
  });

  it("computes delivery rate with correct rounding", () => {
    const counts = new Map<string, number | null>([
      ["shipments", 3],
      ["delivered", 2],
    ]);
    const cards = buildKpiCards(counts, mockT, PLATFORM_DEFAULT_CONFIG);
    expect(cards[3].value).toBe("67%");
  });

  it("applies danger tone for low delivery rate under platform defaults", () => {
    const counts = new Map<string, number | null>([
      ["shipments", 10],
      ["delivered", 5],
    ]);
    const cards = buildKpiCards(counts, mockT, PLATFORM_DEFAULT_CONFIG);
    expect(cards[3].tone).toBe("danger");
  });

  it("applies warning tone for medium delivery rate under platform defaults", () => {
    const counts = new Map<string, number | null>([
      ["shipments", 10],
      ["delivered", 8],
    ]);
    const cards = buildKpiCards(counts, mockT, PLATFORM_DEFAULT_CONFIG);
    expect(cards[3].tone).toBe("warning");
  });

  it("applies success tone for high delivery rate under platform defaults", () => {
    const counts = new Map<string, number | null>([
      ["shipments", 10],
      ["delivered", 9],
    ]);
    const cards = buildKpiCards(counts, mockT, PLATFORM_DEFAULT_CONFIG);
    expect(cards[3].tone).toBe("success");
  });

  it("applies tenant override thresholds and custom KPI keys from dashboard_metrics_policy", async () => {
    const settingsPreview = jest.fn(
      async (params: {
        category: string;
        scopeType?: string | null;
        scopeId?: string | null;
      }) => {
        if (params.scopeId === "tenant-override") {
          return {
            value: {
              delivery_rate_success_threshold: 80,
              delivery_rate_warning_threshold: 50,
              kpi_keys: [
                "total_orders",
                "active_transit",
                "last_mile",
                "failed_stops",
                "completed_orders",
              ],
            },
          };
        }
        return {
          value: {
            delivery_rate_success_threshold: 90,
            delivery_rate_warning_threshold: 70,
            kpi_keys: [
              "shipments",
              "in_transit",
              "out_for_delivery",
              "exceptions",
              "delivered",
            ],
          },
        };
      },
    );

    const platformPolicy = await loadDashboardMetricsPolicy(
      { settingsPreview },
      { scopeType: "tenant", scopeId: "tenant-default" },
    );
    const tenantPolicy = await loadDashboardMetricsPolicy(
      { settingsPreview },
      { scopeType: "tenant", scopeId: "tenant-override" },
    );

    expect(settingsPreview).toHaveBeenCalledWith({
      category: "dashboard_metrics_policy",
      scopeType: "tenant",
      scopeId: "tenant-default",
    });
    expect(settingsPreview).toHaveBeenCalledWith({
      category: "dashboard_metrics_policy",
      scopeType: "tenant",
      scopeId: "tenant-override",
    });

    const defaultCounts = new Map<string, number | null>([
      ["shipments", 10],
      ["delivered", 8],
    ]);
    const defaultCards = buildKpiCards(defaultCounts, mockT, {
      deliveryRateThresholds: platformPolicy.deliveryRateThresholds,
      kpiKeys: platformPolicy.kpiKeys ?? undefined,
    });
    expect(defaultCards[3].tone).toBe("warning");

    const overrideCounts = new Map<string, number | null>([
      ["total_orders", 10],
      ["active_transit", 1],
      ["last_mile", 1],
      ["failed_stops", 0],
      ["completed_orders", 8],
    ]);
    const overrideSuccessCards = buildKpiCards(overrideCounts, mockT, {
      deliveryRateThresholds: tenantPolicy.deliveryRateThresholds,
      kpiKeys: tenantPolicy.kpiKeys ?? undefined,
    });
    expect(overrideSuccessCards[3].value).toBe("80%");
    expect(overrideSuccessCards[3].tone).toBe("success");

    const overrideWarningCounts = new Map<string, number | null>([
      ["total_orders", 10],
      ["completed_orders", 6],
    ]);
    const overrideWarningCards = buildKpiCards(overrideWarningCounts, mockT, {
      deliveryRateThresholds: tenantPolicy.deliveryRateThresholds,
      kpiKeys: tenantPolicy.kpiKeys ?? undefined,
    });
    expect(overrideWarningCards[3].tone).toBe("warning");
  });

  it("stays neutral and bounded when dashboard_metrics_policy is absent or malformed", async () => {
    const counts = new Map<string, number | null>([
      ["shipments", 10],
      ["delivered", 8],
    ]);
    expect(buildKpiCards(counts, mockT)[3].tone).toBe("neutral");

    expect(
      resolveDashboardMetricsPolicy({
        delivery_rate_success_threshold: 150,
        delivery_rate_warning_threshold: -10,
      }).deliveryRateThresholds,
    ).toBeNull();

    expect(
      resolveDashboardMetricsPolicy({
        delivery_rate_success_threshold: "   ",
        delivery_rate_warning_threshold: "\t\n",
      }).deliveryRateThresholds,
    ).toBeNull();

    const inverted = resolveDashboardMetricsPolicy({
      delivery_rate_success_threshold: 65,
      delivery_rate_warning_threshold: 85,
    });
    expect(inverted.deliveryRateThresholds).toEqual({
      success: 65,
      warning: 65,
    });
    expect(resolveDeliveryRateTone(65, inverted.deliveryRateThresholds)).toBe(
      "success",
    );
    expect(resolveDeliveryRateTone(64, inverted.deliveryRateThresholds)).toBe(
      "danger",
    );

    const failedPolicy = await loadDashboardMetricsPolicy({
      settingsPreview: jest.fn().mockRejectedValue(new Error("denied")),
    });
    expect(failedPolicy).toEqual({
      deliveryRateThresholds: null,
      kpiKeys: null,
    });
  });

  it("normalizes scopeType and scopeId before calling settingsPreview", async () => {
    const settingsPreview = jest.fn().mockResolvedValue({ value: null });

    await loadDashboardMetricsPolicy(
      { settingsPreview },
      { scopeType: "  ", scopeId: "  " },
    );
    expect(settingsPreview).toHaveBeenLastCalledWith({
      category: "dashboard_metrics_policy",
      scopeType: "tenant",
      scopeId: null,
    });

    await loadDashboardMetricsPolicy(
      { settingsPreview },
      { scopeType: " PLATFORM ", scopeId: "org-1" },
    );
    expect(settingsPreview).toHaveBeenLastCalledWith({
      category: "dashboard_metrics_policy",
      scopeType: "global",
      scopeId: null,
    });

    await loadDashboardMetricsPolicy(
      { settingsPreview },
      { scopeType: " GLOBAL ", scopeId: "org-1" },
    );
    expect(settingsPreview).toHaveBeenLastCalledWith({
      category: "dashboard_metrics_policy",
      scopeType: "global",
      scopeId: null,
    });

    await loadDashboardMetricsPolicy(
      { settingsPreview },
      { scopeType: " TENANT ", scopeId: " org-1 " },
    );
    expect(settingsPreview).toHaveBeenLastCalledWith({
      category: "dashboard_metrics_policy",
      scopeType: "tenant",
      scopeId: "org-1",
    });
  });
});

describe("buildStatusDonut", () => {
  it("builds donut segments from resource counts", () => {
    const counts = new Map<string, number | null>([
      ["delivered", 80],
      ["in_transit", 15],
      ["out_for_delivery", 5],
      ["exceptions", 3],
      ["pending", 2],
    ]);

    const { segments, total } = buildStatusDonut(counts, mockT);

    expect(segments).toHaveLength(5);
    expect(total).toBe(105);
    expect(segments[0]).toMatchObject({
      name: "metricsStatusDelivered",
      value: 80,
    });
    expect(segments[1]).toMatchObject({
      name: "metricsStatusInTransit",
      value: 15,
    });
  });

  it("omits segments with zero values", () => {
    const counts = new Map<string, number | null>([
      ["delivered", 10],
      ["in_transit", 0],
      ["exceptions", 0],
    ]);

    const { segments, total } = buildStatusDonut(counts, mockT);

    expect(segments).toHaveLength(1);
    expect(total).toBe(10);
  });

  it("returns empty segments for empty counts", () => {
    const counts = new Map<string, number | null>();
    const { segments, total } = buildStatusDonut(counts, mockT);

    expect(segments).toHaveLength(0);
    expect(total).toBe(0);
  });

  it("assigns colors to segments", () => {
    const counts = new Map<string, number | null>([["delivered", 5]]);
    const { segments } = buildStatusDonut(counts, mockT);

    expect(segments[0].color).toBeDefined();
    expect(segments[0].color).toContain("--ui-success");
  });
});
