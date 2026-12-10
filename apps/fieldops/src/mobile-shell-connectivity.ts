import {
  formatFieldOpsList,
  formatFieldOpsTemplate,
  getStrings,
  resolveLocaleCode,
  selectFieldOpsPluralForm,
  type FieldOpsStrings,
} from "./i18n";
import { formatRelativeAge } from "./mobile-outbox-aging";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";

export type MobileConnectivityStatus = "online" | "degraded" | "offline";

export type MobileConnectivitySnapshot = {
  effectiveOnline: boolean;
  status: MobileConnectivityStatus;
  reasons: string[];
};

export function resolveEffectiveOnline(input: {
  networkOnline: boolean;
  diagnosticsEnabled: boolean;
  simulatedOffline: boolean | null | undefined;
}): boolean {
  if (input.diagnosticsEnabled && input.simulatedOffline === true) return false;
  return input.networkOnline;
}

export function resolveConnectivitySnapshot(input: {
  networkOnline: boolean;
  diagnosticsEnabled: boolean;
  simulatedOffline: boolean | null | undefined;
  outboxPendingCount: number;
  lastSyncSuccessAt: string | null | undefined;
  syncErrorCount: number;
  degradedPendingThreshold: number;
  staleSyncAfterSeconds: number;
}): MobileConnectivitySnapshot {
  const effectiveOnline = resolveEffectiveOnline({
    networkOnline: input.networkOnline,
    diagnosticsEnabled: input.diagnosticsEnabled,
    simulatedOffline: input.simulatedOffline,
  });

  if (!effectiveOnline) {
    return {
      effectiveOnline: false,
      status: "offline",
      reasons: ["network_unavailable"],
    };
  }

  const reasons: string[] = [];

  if (input.syncErrorCount > 0) {
    reasons.push("sync_errors");
  }

  if (Number.isFinite(input.outboxPendingCount) && input.outboxPendingCount >= input.degradedPendingThreshold) {
    reasons.push("queue_pressure");
  }

  if (input.staleSyncAfterSeconds > 0) {
    const lastSyncMs = input.lastSyncSuccessAt ? Date.parse(input.lastSyncSuccessAt) : Number.NaN;
    if (!Number.isNaN(lastSyncMs)) {
      const ageSeconds = Math.floor((Date.now() - lastSyncMs) / 1000);
      if (ageSeconds >= input.staleSyncAfterSeconds) {
        reasons.push("stale_sync");
      }
    } else if ((input.outboxPendingCount || 0) > 0) {
      reasons.push("missing_sync_baseline");
    }
  }

  return {
    effectiveOnline: true,
    status: reasons.length > 0 ? "degraded" : "online",
    reasons,
  };
}

export type MobileConnectivitySummaryInput = {
  status: MobileConnectivityStatus;
  reasons: readonly string[];
  outboxCount: number;
  lastSyncSuccessAt: string | null;
  locale: string;
  timeZone: string | null | undefined;
  nowMs?: number;
};

/** The catalog label of a degraded-connection reason; a reason without one is not shown. */
export function formatConnectivityReason(reason: string, strings: FieldOpsStrings): string | null {
  const labels: Readonly<Record<string, string>> = strings.shell.connectivityReasons;
  const key = String(reason || "").trim().toLowerCase();
  return Object.hasOwn(labels, key) ? labels[key]! : null;
}

/** The connectivity notice line in the display language, with its counts in the locale's digits. */
export function formatConnectivitySummary(input: MobileConnectivitySummaryInput): string {
  const strings = getStrings(resolveLocaleCode(input.locale));
  const nowMs = input.nowMs ?? Date.now();
  if (input.status === "online") {
    const lastSyncMs = input.lastSyncSuccessAt ? Date.parse(input.lastSyncSuccessAt) : Number.NaN;
    if (!Number.isFinite(lastSyncMs)) return strings.shell.connectionHealthy;
    const time = formatRelativeAge(nowMs - lastSyncMs, input.locale, input.timeZone, nowMs);
    return strings.shell.lastSync.replace("{time}", () => time);
  }
  if (input.status === "offline") {
    if (!(input.outboxCount > 0)) return strings.shell.queueUntilOnline;
    return formatFieldOpsTemplate(
      selectFieldOpsPluralForm(strings.shell, "retryQueued", input.locale, input.outboxCount),
      { count: formatMobileV2Number(input.outboxCount, input.locale) },
      input.locale,
    );
  }
  const labels = input.reasons
    .map((reason) => formatConnectivityReason(reason, strings))
    .filter((label): label is string => Boolean(label));
  return labels.length ? formatFieldOpsList(labels, strings) : strings.shell.connectionDegraded;
}
