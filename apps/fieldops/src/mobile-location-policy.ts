import { getFieldOpsStrings, resolveLocaleCode } from "./i18n";

export type MobileLocationAccuracy = "lowest" | "low" | "balanced" | "high" | "highest";

export type MobileLocationTrackingPolicy = {
  enabled: boolean;
  minIntervalSeconds: number;
  maxAccuracyM: number | null;
  backgroundEnabled: boolean;
  requestBackgroundPermission: boolean;
  backgroundDistanceIntervalM: number;
  backgroundTimeIntervalMs: number;
  backgroundDeferredUpdatesIntervalMs: number;
  backgroundShowsIndicator: boolean;
  backgroundPausesUpdatesAutomatically: boolean;
  backgroundNotificationTitle: string;
  backgroundNotificationBody: string;
  foregroundAccuracy: MobileLocationAccuracy;
  backgroundAccuracy: MobileLocationAccuracy;
};

export function getDefaultMobileLocationTrackingPolicy(
  locale?: string
): MobileLocationTrackingPolicy {
  const copy = getFieldOpsStrings(resolveLocaleCode(locale)).location;
  return {
    enabled: false,
    minIntervalSeconds: 15,
    maxAccuracyM: 200,
    backgroundEnabled: false,
    requestBackgroundPermission: true,
    backgroundDistanceIntervalM: 50,
    backgroundTimeIntervalMs: 60_000,
    backgroundDeferredUpdatesIntervalMs: 60_000,
    backgroundShowsIndicator: false,
    backgroundPausesUpdatesAutomatically: true,
    backgroundNotificationTitle: copy.backgroundNotificationTitle,
    backgroundNotificationBody: copy.backgroundNotificationBody,
    foregroundAccuracy: "balanced",
    backgroundAccuracy: "balanced",
  };
}

export const DEFAULT_MOBILE_LOCATION_TRACKING_POLICY: MobileLocationTrackingPolicy =
  getDefaultMobileLocationTrackingPolicy("en");

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  return fallback;
}

function readString(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed : fallback;
}

function readPositiveInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const next = Math.floor(value);
  if (next < 0) return fallback;
  return next;
}

function readNullablePositiveInt(value: unknown, fallback: number | null): number | null {
  if (value === undefined) return fallback;
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const next = Math.floor(value);
  if (next < 0) return fallback;
  return next;
}

function normalizeAccuracy(value: unknown, fallback: MobileLocationAccuracy): MobileLocationAccuracy {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  if (
    normalized === "lowest" ||
    normalized === "low" ||
    normalized === "balanced" ||
    normalized === "high" ||
    normalized === "highest"
  ) {
    return normalized;
  }
  return fallback;
}

export function normalizeMobileLocationTrackingPolicy(
  value: unknown,
  locale?: string
): MobileLocationTrackingPolicy {
  const input = asRecord(value);
  const defaults = getDefaultMobileLocationTrackingPolicy(locale);
  return {
    enabled: readBoolean(input.enabled, defaults.enabled),
    minIntervalSeconds: readPositiveInt(
      input.min_interval_seconds,
      defaults.minIntervalSeconds
    ),
    maxAccuracyM: readNullablePositiveInt(
      input.max_accuracy_m,
      defaults.maxAccuracyM
    ),
    backgroundEnabled: readBoolean(
      input.background_enabled,
      defaults.backgroundEnabled
    ),
    requestBackgroundPermission: readBoolean(
      input.request_background_permission,
      defaults.requestBackgroundPermission
    ),
    backgroundDistanceIntervalM: readPositiveInt(
      input.background_distance_interval_m,
      defaults.backgroundDistanceIntervalM
    ),
    backgroundTimeIntervalMs: readPositiveInt(
      input.background_time_interval_ms,
      defaults.backgroundTimeIntervalMs
    ),
    backgroundDeferredUpdatesIntervalMs: readPositiveInt(
      input.background_deferred_updates_interval_ms,
      defaults.backgroundDeferredUpdatesIntervalMs
    ),
    backgroundShowsIndicator: readBoolean(
      input.background_shows_indicator,
      defaults.backgroundShowsIndicator
    ),
    backgroundPausesUpdatesAutomatically: readBoolean(
      input.background_pauses_updates_automatically,
      defaults.backgroundPausesUpdatesAutomatically
    ),
    backgroundNotificationTitle: readString(
      input.background_notification_title,
      defaults.backgroundNotificationTitle
    ),
    backgroundNotificationBody: readString(
      input.background_notification_body,
      defaults.backgroundNotificationBody
    ),
    foregroundAccuracy: normalizeAccuracy(
      input.foreground_accuracy,
      defaults.foregroundAccuracy
    ),
    backgroundAccuracy: normalizeAccuracy(
      input.background_accuracy,
      defaults.backgroundAccuracy
    ),
  };
}
