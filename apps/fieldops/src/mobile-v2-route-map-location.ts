import { EN_STRINGS, formatFieldOpsTemplate, type FieldOpsStrings } from "./i18n";
import { readRpcErrorFields, redactDisplayErrorText } from "./mobile-display-error";
import { formatMobileV2Number } from "./mobile-v2-ops-helpers";
import { normalizePushToken } from "./mobile-push-policy";
import type {
  MobileV2MapLocationReadback,
  MobileV2MapStop,
} from "./mobile-v2-map-screen";
import type { MobileV2LocationPingReadback } from "./mobile-v2-rpc-hooks";

export interface MobileV2RouteMapPositionLike {
  readonly coords: {
    readonly latitude: number | null | undefined;
    readonly longitude: number | null | undefined;
    readonly accuracy?: number | null | undefined;
    readonly speed?: number | null | undefined;
    readonly heading?: number | null | undefined;
  };
  readonly timestamp?: number | null | undefined;
}

export interface MobileV2StopLocationReadback {
  readonly shortAddress: string | null;
  readonly coordinateLine: string | null;
  readonly geocodeLine: string | null;
}

export interface MobileV2NativeDeviceRegistrationPayloadInput {
  readonly deviceIdentifierSha256: string;
  readonly platform: string;
  readonly deviceLabel: string | null;
  readonly pushToken?: string | null;
  readonly appVersion: string | null;
  readonly osVersion: string | null;
  readonly expoSdk: string | null;
  readonly expoRuntime: string | null;
}

export const MOBILE_V2_ROUTE_MAP_LAST_KNOWN_POSITION_OPTIONS = Object.freeze({
  maxAge: 120_000,
  requiredAccuracy: 100,
});

// #1171: every driver-facing message of the save-location flow. The screen
// passes its display catalog, so this has no English default.
const MOBILE_V2_SAVE_LOCATION_MESSAGE_KINDS = [
  "deviceMissing",
  "routeMissing",
  "stopMissing",
  "saving",
  "saved",
  "permissionRequired",
  "invalidCoordinates",
  "currentLocationUnavailable",
] as const;

export type MobileV2SaveLocationMessageKind = (typeof MOBILE_V2_SAVE_LOCATION_MESSAGE_KINDS)[number];

export function formatMobileV2SaveLocationMessage(
  kind: MobileV2SaveLocationMessageKind,
  strings: FieldOpsStrings,
): string {
  const routeMap = strings.routeMap;
  switch (kind) {
    case "deviceMissing":
      return strings.actionAccessibility.deviceMissing;
    case "routeMissing":
      return routeMap.saveNeedsRoute;
    case "stopMissing":
      return routeMap.saveNeedsStop;
    case "saving":
      return routeMap.savingLocation;
    case "saved":
      // The map status line. The driver needs the result only, never the saved record id.
      return routeMap.locationSaved;
    case "permissionRequired":
      return routeMap.locationPermissionRequired;
    case "invalidCoordinates":
      return routeMap.invalidCoordinates;
    case "currentLocationUnavailable":
      return routeMap.currentLocationUnavailable;
  }
}

// #1182: the success toast names the saved stop, so it never repeats the map's
// "Location saved" status line. No record id here either.
export function formatMobileV2SaveLocationToast(
  stop: Pick<MobileV2MapStop, "seq" | "customer"> | null,
  strings: FieldOpsStrings,
  locale?: string,
): string {
  if (stop === null) return strings.routeMap.routeLocationSaved;
  const label = formatMobileV2SavedStopLabel(stop, strings, locale);
  return strings.routeMap.locationSavedForStop.replace("{stop}", () => label);
}

interface MobileV2SaveLocationError extends Error {
  readonly saveLocationKind: MobileV2SaveLocationMessageKind;
}

// A known save failure. Its message stays English for logs; the screen shows
// the catalog text through formatMobileV2RouteMapLocationError.
export function createMobileV2SaveLocationError(kind: MobileV2SaveLocationMessageKind): Error {
  const error: MobileV2SaveLocationError = Object.assign(
    new Error(formatMobileV2SaveLocationMessage(kind, EN_STRINGS)),
    { saveLocationKind: kind },
  );
  return error;
}

function isMobileV2SaveLocationMessageKind(value: unknown): value is MobileV2SaveLocationMessageKind {
  return (MOBILE_V2_SAVE_LOCATION_MESSAGE_KINDS as ReadonlyArray<unknown>).includes(value);
}

// #1202: the catalog is required, so a caller that drops it fails the type
// check instead of silently showing English.
export function formatMobileV2RouteMapLocationError(
  error: unknown,
  strings: FieldOpsStrings,
): string {
  if (error instanceof Error && "saveLocationKind" in error) {
    const kind: unknown = error.saveLocationKind;
    // #1205: an unrecognised kind gets the generic failure, never no text or the English log message.
    return isMobileV2SaveLocationMessageKind(kind)
      ? formatMobileV2SaveLocationMessage(kind, strings)
      : strings.routeMap.unableToSaveLocation;
  }
  const { message } = readRpcErrorFields(error);
  return redactDisplayErrorText(
    message?.trim() ? message : undefined,
    strings.routeMap.unableToSaveLocation,
  );
}

// #1153: stored in location_pings.metadata.route_stop_label. It must stay
// byte-stable and independent of the display language; never show it.
export function buildMobileV2RouteStopStoredLabel(
  stop: Pick<MobileV2MapStop, "seq" | "customer"> | null,
): string | null {
  return stop !== null ? `Stop ${stop.seq} · ${stop.customer}` : null;
}

// #1153: routeStopLabel is the stored value; the map shows routeStop
// through the display catalog instead. #1202: the catalog is required.
export function buildMobileV2RouteMapReadback(
  readback: MobileV2LocationPingReadback,
  routeStopLabel: string | null,
  routeStop: Pick<MobileV2MapStop, "seq" | "customer"> | null,
  strings: FieldOpsStrings,
): MobileV2MapLocationReadback {
  return Object.freeze({
    status: "saved",
    pingId: readback.locationPingId,
    capturedAt: readback.capturedAt,
    latitude: readback.latitude,
    longitude: readback.longitude,
    accuracyM: readback.accuracyM,
    routeStopLabel,
    ...(routeStop ? { routeStop: { seq: routeStop.seq, customer: routeStop.customer } } : {}),
    message: formatMobileV2SaveLocationMessage("saved", strings),
  });
}

export function mobileV2MapStopHasGeocodeReadback(stop: MobileV2MapStop): boolean {
  const hasCoordinatePair =
    typeof stop.latitude === "number" &&
    Number.isFinite(stop.latitude) &&
    typeof stop.longitude === "number" &&
    Number.isFinite(stop.longitude);
  return (
    hasCoordinatePair ||
    (typeof stop.shortAddress === "string" && stop.shortAddress.trim() !== "") ||
    (typeof stop.geocodingStatus === "string" && stop.geocodingStatus.trim() !== "") ||
    (typeof stop.geocodingAccuracy === "string" && stop.geocodingAccuracy.trim() !== "") ||
    (typeof stop.geocodingProvider === "string" && stop.geocodingProvider.trim() !== "") ||
    (typeof stop.geocodingMatch === "string" && stop.geocodingMatch.trim() !== "")
  );
}

export function resolveMobileV2RouteMapGeocodeReadbackStop(
  active: MobileV2MapStop | null,
  mapStops: ReadonlyArray<MobileV2MapStop>,
): MobileV2MapStop | null {
  if (active !== null && mobileV2MapStopHasGeocodeReadback(active)) return active;
  return mapStops.find(mobileV2MapStopHasGeocodeReadback) ?? null;
}

// #1143: display labels take the caller's catalog; English when none is given.
export function formatMobileV2MapStopCoordinateLine(
  stop: MobileV2MapStop,
  strings: FieldOpsStrings = EN_STRINGS,
  locale?: string,
): string | null {
  if (
    typeof stop.latitude !== "number" ||
    !Number.isFinite(stop.latitude) ||
    typeof stop.longitude !== "number" ||
    !Number.isFinite(stop.longitude)
  ) {
    return null;
  }
  const accuracyM = stop.accuracyM;
  const accuracy =
    typeof accuracyM === "number" && Number.isFinite(accuracyM)
      ? ` - ${strings.routeMap.accuracyRange.replace("{m}", () => formatMobileV2Number(Math.round(accuracyM), locale))}`
      : "";
  const lat = formatMobileV2Number(stop.latitude, locale, { minimumFractionDigits: 5, maximumFractionDigits: 5 });
  const lng = formatMobileV2Number(stop.longitude, locale, { minimumFractionDigits: 5, maximumFractionDigits: 5 });
  return `${lat}, ${lng}${accuracy}`;
}

function normalizeMobileV2GeocodeToken(value: string | null | undefined): string | null {
  const normalized =
    typeof value === "string"
      ? value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")
      : "";
  return normalized !== "" ? normalized : null;
}

function formatMobileV2GeocodeStatusLabel(
  value: string | null | undefined,
  labels: FieldOpsStrings["routeMap"]["geocodeStatus"],
): string | null {
  const token = normalizeMobileV2GeocodeToken(value);
  if (token === null) return null;
  if (token === "geocoded" || token === "verified" || token === "resolved" || token === "matched") {
    return labels.verified;
  }
  if (token === "review_required" || token === "needs_review") return labels.needsReview;
  if (token === "failed" || token === "error") return labels.locationNeedsReview;
  if (token === "pending") return labels.pending;
  return null;
}

function formatMobileV2GeocodeAccuracyLabel(
  value: string | null | undefined,
  labels: FieldOpsStrings["routeMap"]["geocodeAccuracy"],
): string | null {
  const token = normalizeMobileV2GeocodeToken(value);
  if (token === null) return null;
  if (token.includes("rooftop")) return labels.rooftop;
  if (token.includes("entrance")) return labels.entrance;
  if (token.includes("parcel")) return labels.parcel;
  if (token.includes("centroid")) return labels.centroid;
  if (token.includes("street")) return labels.street;
  if (token.includes("district")) return labels.district;
  if (token.includes("city")) return labels.city;
  return null;
}

function formatMobileV2GeocodeMatchLabel(
  value: string | null | undefined,
  labels: FieldOpsStrings["routeMap"]["geocodeMatch"],
): string | null {
  const token = normalizeMobileV2GeocodeToken(value);
  if (token === null) return null;
  if (token.includes("sa_short_code") || (token.includes("short") && token.includes("code"))) {
    return labels.shortAddress;
  }
  if (token.includes("district")) return labels.district;
  if (token.includes("locality")) return labels.locality;
  if (token.includes("address")) return labels.address;
  if (token.includes("exact")) return labels.exact;
  if (token.includes("fuzzy")) return labels.fuzzy;
  return null;
}

function pushUniqueMobileV2LocationLabel(labels: string[], value: string | null): void {
  if (value !== null && !labels.includes(value)) labels.push(value);
}

export function formatMobileV2MapStopGeocodeLine(
  stop: MobileV2MapStop,
  strings: FieldOpsStrings = EN_STRINGS,
): string | null {
  const labels = strings.routeMap;
  const parts: string[] = [];
  pushUniqueMobileV2LocationLabel(parts, formatMobileV2GeocodeStatusLabel(stop.geocodingStatus, labels.geocodeStatus));
  pushUniqueMobileV2LocationLabel(parts, formatMobileV2GeocodeAccuracyLabel(stop.geocodingAccuracy, labels.geocodeAccuracy));
  pushUniqueMobileV2LocationLabel(parts, formatMobileV2GeocodeMatchLabel(stop.geocodingMatch, labels.geocodeMatch));
  return parts.length > 0 ? parts.join(" - ") : null;
}

export function formatMobileV2MapStopShortAddress(stop: MobileV2MapStop): string | null {
  return typeof stop.shortAddress === "string" && stop.shortAddress.trim().length > 0
    ? stop.shortAddress.trim()
    : null;
}

export function buildMobileV2StopLocationReadback(
  stop: Pick<
    MobileV2MapStop,
    | "latitude"
    | "longitude"
    | "accuracyM"
    | "shortAddress"
    | "geocodingStatus"
    | "geocodingAccuracy"
    | "geocodingProvider"
    | "geocodingMatch"
  > | null,
  strings: FieldOpsStrings = EN_STRINGS,
  locale?: string,
): MobileV2StopLocationReadback | null {
  if (stop === null) return null;
  const shortAddress = formatMobileV2MapStopShortAddress(stop as MobileV2MapStop);
  const coordinateLine = formatMobileV2MapStopCoordinateLine(stop as MobileV2MapStop, strings, locale);
  const geocodeLine = formatMobileV2MapStopGeocodeLine(stop as MobileV2MapStop, strings);
  if (shortAddress === null && coordinateLine === null && geocodeLine === null) return null;
  return Object.freeze({
    shortAddress,
    coordinateLine,
    geocodeLine,
  });
}

export async function resolveMobileV2RouteMapPosition(input: {
  readonly getCurrentPosition: () => Promise<MobileV2RouteMapPositionLike>;
  readonly getLastKnownPosition: () => Promise<MobileV2RouteMapPositionLike | null>;
  readonly currentTimeoutMs?: number;
}): Promise<MobileV2RouteMapPositionLike> {
  // Cached positions are accepted only after Expo applies
  // MOBILE_V2_ROUTE_MAP_LAST_KNOWN_POSITION_OPTIONS at the caller boundary.
  const lastKnownBeforeCurrent = await input.getLastKnownPosition();
  if (lastKnownBeforeCurrent !== null) return lastKnownBeforeCurrent;

  const timeoutMs =
    typeof input.currentTimeoutMs === "number" && Number.isFinite(input.currentTimeoutMs)
      ? Math.max(1, input.currentTimeoutMs)
      : 8_000;
  let currentError: unknown = null;
  let currentTimeout: ReturnType<typeof setTimeout> | null = null;
  try {
    const currentTimeoutPromise = new Promise<never>((_, reject) => {
      currentTimeout = setTimeout(() => {
        reject(createMobileV2SaveLocationError("currentLocationUnavailable"));
      }, timeoutMs);
    });
    return await Promise.race([
      input.getCurrentPosition(),
      currentTimeoutPromise,
    ]);
  } catch (error) {
    currentError = error;
  } finally {
    if (currentTimeout !== null) {
      clearTimeout(currentTimeout);
    }
  }

  const lastKnownAfterCurrent = await input.getLastKnownPosition();
  if (lastKnownAfterCurrent !== null) return lastKnownAfterCurrent;
  throw currentError;
}

export function normalizeMobileV2DeviceId(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed !== "" ? trimmed : null;
}

export function resolveMobileV2NativeShellDeviceId(
  providedDeviceId: string | null | undefined,
  storedDeviceId: string | null | undefined,
): string | null {
  return normalizeMobileV2DeviceId(providedDeviceId) ?? normalizeMobileV2DeviceId(storedDeviceId);
}

export function buildMobileV2NativeDeviceRegistrationPayload(
  input: MobileV2NativeDeviceRegistrationPayloadInput,
): Record<string, unknown> {
  return Object.freeze({
    device_platform: input.platform,
    device_identifier_sha256: input.deviceIdentifierSha256,
    device_label: input.deviceLabel,
    push_token: normalizePushToken(input.pushToken),
    app_version: input.appVersion,
    os_version: input.osVersion,
    metadata: Object.freeze({
      app: "fieldops",
      platform: input.platform,
      source: "mobile_v2_native_shell",
      expo_sdk: input.expoSdk,
      expo_runtime: input.expoRuntime,
    }),
  });
}

export function normalizeMobileV2LocationNumber(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function normalizeMobileV2LocationAccuracy(value: number | null | undefined): number | null {
  const n = normalizeMobileV2LocationNumber(value);
  return n === null ? null : Math.max(0, Math.round(n));
}

export function normalizeMobileV2LocationHeading(value: number | null | undefined): number | null {
  const n = normalizeMobileV2LocationNumber(value);
  return n !== null && n >= 0 && n <= 360 ? Math.round(n) : null;
}

export function normalizeMobileV2RouteMapStopId(stop: MobileV2MapStop | null): string | null {
  const raw = stop?.id ?? null;
  if (raw === null) return null;
  return raw.startsWith("stop:") ? raw.slice("stop:".length) : raw;
}

export function buildMobileV2RouteMapLocationError(message: string): MobileV2MapLocationReadback {
  return Object.freeze({
    status: "error",
    pingId: null,
    capturedAt: null,
    latitude: null,
    longitude: null,
    accuracyM: null,
    routeStopLabel: null,
    message,
  });
}

export function formatMobileV2MapLocationChipLabel(
  location: MobileV2MapLocationReadback,
  strings: FieldOpsStrings = EN_STRINGS,
): string {
  if (location.status === "saving") return strings.routeMap.savingLocation;
  if (location.status === "error") return location.message ?? strings.routeMap.locationFailed;
  return strings.routeMap.locationSaved;
}

export function formatMobileV2SavedStopLabel(
  stop: Pick<MobileV2MapStop, "seq" | "customer">,
  strings: FieldOpsStrings,
  locale?: string,
): string {
  return formatFieldOpsTemplate(
    strings.routeMap.savedStop,
    { seq: formatMobileV2Number(stop.seq, locale), name: stop.customer },
    locale ?? strings.listFormat.locale,
  );
}

export function formatMobileV2MapLocationIdentityLine(
  location: MobileV2MapLocationReadback,
  fallbackStopSeq: number,
  strings: FieldOpsStrings = EN_STRINGS,
  locale?: string,
): string {
  const stop = location.routeStop;
  if (stop) return formatMobileV2SavedStopLabel(stop, strings, locale);
  return location.routeStopLabel ?? formatFieldOpsTemplate(
    strings.stop.stopSeq,
    { seq: formatMobileV2Number(fallbackStopSeq, locale) },
    locale ?? strings.listFormat.locale,
  );
}

export function formatMobileV2MapLocationCoordinateLine(
  location: MobileV2MapLocationReadback,
  strings: FieldOpsStrings = EN_STRINGS,
  locale?: string,
): string {
  const formatCoord = (value: number | null): string =>
    value === null
      ? "?"
      : formatMobileV2Number(value, locale, { minimumFractionDigits: 5, maximumFractionDigits: 5 });
  const lat = formatCoord(location.latitude);
  const lng = formatCoord(location.longitude);
  const accuracyM = location.accuracyM;
  const accuracy =
    accuracyM !== null
      ? ` - ${strings.routeMap.accuracyMeters.replace("{m}", () => formatMobileV2Number(Math.round(accuracyM), locale))}`
      : "";
  return `${lat}, ${lng}${accuracy}`;
}
