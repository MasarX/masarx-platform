/**
 * Compute KPI card data and donut segments from dashboard resource counts.
 * Runs server-side; produces serializable props for the client panel.
 *
 * Delivery-rate tone thresholds and KPI resource keys are resolved from
 * `dashboard_metrics_policy` (and `lookup_values` metadata) through the
 * settings override ladder instead of compile-time constants.
 */

import { normalizeUiScope } from "@masarx/api";
import { resolveUiLocale } from "./i18n";
import { getCachedNumberFormatter } from "./intl-cache";
import { resolveStatusToneColor } from "./status-colors";
import {
  DEFAULT_KPI_KEYS,
  DEFAULT_DONUT_KEYS,
  STATUS_DELIVERED,
  STATUS_IN_TRANSIT,
} from "./status-defaults";

export type KpiTone = "neutral" | "success" | "warning" | "danger";

export type KpiItem = {
  title: string;
  value: string | number;
  change?: number | null;
  changeLabel?: string | null;
  tone?: KpiTone;
};

export type DonutSegment = {
  name: string;
  value: number;
  color?: string;
};

/** Delivery-rate percentage thresholds resolved from `dashboard_metrics_policy`. */
export type DeliveryRateToneThresholds = {
  /** Minimum delivery rate (0-100) for a `success` tone. */
  success: number;
  /** Minimum delivery rate (0-100) for a `warning` tone; below this is `danger`. */
  warning: number;
};

/** Normalized `dashboard_metrics_policy` settings payload. */
export type DashboardMetricsPolicy = {
  deliveryRateThresholds: DeliveryRateToneThresholds | null;
  kpiKeys: string[] | null;
};

export type DashboardMetricsPolicyScope = {
  scopeType?: string | null;
  scopeId?: string | null;
};

export type DashboardMetricsPolicyClient = {
  settingsPreview?: (params: {
    category: string;
    scopeType?: string | null;
    scopeId?: string | null;
  }) => Promise<{ value?: unknown } | null | undefined>;
};

/** Configuration for which resource keys and thresholds to use in metrics builders.
 * Resolved server-side from `dashboard_metrics_policy` and `lookup_values` metadata.
 */
export type DashboardMetricsConfig = {
  /** Keys to pull for KPI cards (e.g. ["shipments","in_transit","out_for_delivery","exceptions","delivered"]) */
  kpiKeys?: string[];
  /** Keys for donut segments, each with its i18n label key */
  donutKeys?: { key: string; labelKey: string; color?: string }[];
  /** Delivery-rate tone thresholds resolved from `dashboard_metrics_policy`. */
  deliveryRateThresholds?: DeliveryRateToneThresholds | null;
};

function parsePercentThreshold(value: unknown): number | null {
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    (typeof value === "string" && value.trim() === "")
  ) {
    return null;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
    return null;
  }
  return parsed;
}

function parseKpiKeys(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const keys = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return keys.length >= 5 ? keys : null;
}

/**
 * Parse and defensively bound a `dashboard_metrics_policy` settings value.
 * Returns null thresholds/keys when absent or malformed rather than duplicating
 * policy constants in code.
 */
export function resolveDashboardMetricsPolicy(
  value: unknown,
): DashboardMetricsPolicy {
  const raw =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const success = parsePercentThreshold(raw.delivery_rate_success_threshold);
  const warning = parsePercentThreshold(raw.delivery_rate_warning_threshold);
  const deliveryRateThresholds =
    success !== null && warning !== null
      ? { success, warning: Math.min(warning, success) }
      : null;
  return {
    deliveryRateThresholds,
    kpiKeys: parseKpiKeys(raw.kpi_keys),
  };
}

/**
 * Load `dashboard_metrics_policy` through the server settings override ladder.
 * Defaults to tenant scope when no explicit scope is provided so tenant
 * overrides resolve ahead of the global platform default.
 */
export async function loadDashboardMetricsPolicy(
  ui: DashboardMetricsPolicyClient | null | undefined,
  scope?: DashboardMetricsPolicyScope,
): Promise<DashboardMetricsPolicy> {
  if (!ui || typeof ui.settingsPreview !== "function") {
    return resolveDashboardMetricsPolicy(null);
  }
  const normalized = normalizeUiScope({
    scopeType: scope?.scopeType ?? null,
    scopeId: scope?.scopeId ?? null,
  });
  const scopeType = normalized.scopeType ?? "tenant";
  const scopeId = scopeType === "global" ? null : normalized.scopeId;
  try {
    const preview = await ui.settingsPreview({
      category: "dashboard_metrics_policy",
      scopeType,
      scopeId,
    });
    return resolveDashboardMetricsPolicy(preview?.value);
  } catch {
    return resolveDashboardMetricsPolicy(null);
  }
}

/**
 * Resolve KPI tone for a delivery rate percentage against configured thresholds.
 * Returns `"neutral"` when thresholds have not been configured or are invalid.
 */
export function resolveDeliveryRateTone(
  deliveryRate: number,
  thresholds?: DeliveryRateToneThresholds | null,
): KpiTone {
  if (!Number.isFinite(deliveryRate) || !thresholds) {
    return "neutral";
  }
  const success = parsePercentThreshold(thresholds.success);
  const warningRaw = parsePercentThreshold(thresholds.warning);
  if (success === null || warningRaw === null) {
    return "neutral";
  }
  const warning = Math.min(warningRaw, success);
  if (deliveryRate >= success) return "success";
  if (deliveryRate >= warning) return "warning";
  return "danger";
}

export const safeCount = (counts: Map<string, number | null>, key: string): number => {
  const v = counts.get(key);
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
};

/**
 * Build KPI card props from resource counts.
 * Accepts optional `config.kpiKeys` and `config.deliveryRateThresholds` resolved
 * from `dashboard_metrics_policy`.
 */
export function buildKpiCards(
  counts: Map<string, number | null>,
  t: (key: string, values?: Record<string, string>) => string,
  config?: DashboardMetricsConfig,
  locale?: string,
): KpiItem[] {
  const keys =
    config?.kpiKeys && config.kpiKeys.length > 0
      ? config.kpiKeys
      : DEFAULT_KPI_KEYS;
  const get = (key: string) => safeCount(counts, key);
  const formatNumber = (value: number) =>
    getCachedNumberFormatter(resolveUiLocale(locale)).format(value);

  const shipments = get(keys[0] ?? "shipments");
  const inTransit = get(keys[1] ?? STATUS_IN_TRANSIT);
  const outForDelivery = get(keys[2] ?? "out_for_delivery");
  const exceptions = get(keys[3] ?? "exceptions");
  const delivered = get(keys[4] ?? STATUS_DELIVERED);

  const activeDeliveries = inTransit + outForDelivery;
  const deliveryRate =
    shipments > 0 ? Math.round((delivered / shipments) * 100) : 0;

  return [
    {
      title: t("metricsTotalShipments"),
      value: formatNumber(shipments),
      tone: "neutral" as const,
    },
    {
      title: t("metricsActiveDeliveries"),
      value: formatNumber(activeDeliveries),
      tone: "success" as const,
    },
    {
      title: t("metricsPendingExceptions"),
      value: formatNumber(exceptions),
      tone: exceptions > 0 ? ("warning" as const) : ("neutral" as const),
    },
    {
      title: t("metricsDeliveryRate"),
      value: `${deliveryRate}%`,
      tone: resolveDeliveryRateTone(
        deliveryRate,
        config?.deliveryRateThresholds,
      ),
    },
  ];
}

/**
 * Build donut chart segments from resource counts for shipment status breakdown.
 * Labels are resolved via the i18n translator so RTL locales display correctly.
 * Accepts optional `config.donutKeys` to override segment definitions.
 */
export function buildStatusDonut(
  counts: Map<string, number | null>,
  t: (key: string) => string,
  config?: DashboardMetricsConfig
): { segments: DonutSegment[]; total: number } {
  const donutDefs = config?.donutKeys ?? DEFAULT_DONUT_KEYS;

  const segments: DonutSegment[] = [];
  let total = 0;

  for (const s of donutDefs) {
    const v = safeCount(counts, s.key);
    if (v > 0) {
      const color = s.color ?? resolveStatusToneColor(s.key);
      segments.push({ name: t(s.labelKey), value: v, color });
      total += v;
    }
  }

  return { segments, total };
}
