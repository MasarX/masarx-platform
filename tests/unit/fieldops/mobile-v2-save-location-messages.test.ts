// #1171: every driver-facing message of the save-location flow comes from the
// display catalog (WCAG 2.2 SC 3.1.2), and the success toast shows no record id.
import { getStrings, resolveLocaleCode } from "../../../apps/fieldops/src/i18n";
import {
  buildMobileV2RouteMapReadback,
  createMobileV2SaveLocationError,
  formatMobileV2RouteMapLocationError,
  formatMobileV2SaveLocationMessage,
  resolveMobileV2RouteMapPosition,
  type MobileV2SaveLocationMessageKind,
} from "../../../apps/fieldops/src/mobile-v2-route-map-location";
import type { MobileV2LocationPingReadback } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";

type Locale = "en-SA" | "ar-SA";

// The preview screen resolves its display catalog the same way and passes it
// to every save-location message call.
const catalog = (locale: Locale) => getStrings(resolveLocaleCode(locale));

// Synthetic saved ping.
const PING_ID = "44444444-4444-4444-8444-444444444444";
const PING: MobileV2LocationPingReadback = {
  locationPingId: PING_ID,
  created: true,
  idempotencyKey: "loc-key-1171",
  deviceId: "4d1fbd36-6b6e-4c35-acc4-5e3ad9043830",
  routeRunId: "22222222-2222-4222-8222-222222222222",
  routeStopId: "33333333-3333-4333-8333-333333333333",
  latitude: 24.71355,
  longitude: 46.6753,
  accuracyM: 9,
  capturedAt: "2026-05-27T18:00:00.000Z",
};

// Each message as the screen shows it: prerequisite and status messages
// directly, thrown failures through the screen's catch formatter.
function shown(kind: MobileV2SaveLocationMessageKind, locale: Locale): string {
  const strings = catalog(locale);
  if (kind === "permissionRequired" || kind === "invalidCoordinates" || kind === "currentLocationUnavailable") {
    return formatMobileV2RouteMapLocationError(createMobileV2SaveLocationError(kind), strings);
  }
  return formatMobileV2SaveLocationMessage(kind, strings);
}

const ARABIC: Record<MobileV2SaveLocationMessageKind, string> = {
  deviceMissing: "أكمل تسجيل الجهاز قبل استخدام هذا الإجراء.",
  routeMissing: "يحتاج تحديث الموقع إلى مسار نشط",
  stopMissing: "يحتاج تحديث الموقع إلى محطة نشطة",
  saving: "جارٍ حفظ الموقع",
  saved: "تم حفظ الموقع",
  permissionRequired: "يلزم إذن الموقع لحفظ موقعك على خريطة المسار",
  invalidCoordinates: "لم يُرجع الجهاز إحداثيات موقع صالحة",
  currentLocationUnavailable: "الموقع الحالي غير متاح. تأكد من تفعيل خدمات الموقع",
};

// main's English text; the device prompt now reuses the registration key.
const ENGLISH: Record<MobileV2SaveLocationMessageKind, string> = {
  deviceMissing: "Complete device registration before using this action.",
  routeMissing: "Location update needs an active route",
  stopMissing: "Location update needs an active stop",
  saving: "Saving location",
  saved: "Location saved",
  permissionRequired: "Location permission is required to record a route-map ping",
  invalidCoordinates: "Device did not return valid location coordinates",
  currentLocationUnavailable: "Current location is unavailable. Make sure that location services are enabled",
};

const KINDS = Object.keys(ARABIC) as MobileV2SaveLocationMessageKind[];

describe("save-location messages follow the display language (#1171)", () => {
  test("the success toast in Arabic is the plain confirmation with no record id", () => {
    const toast = formatMobileV2SaveLocationMessage("saved", catalog("ar-SA"));
    expect(toast).toBe("تم حفظ الموقع");
    expect(toast).not.toContain(PING_ID.slice(0, 8));
    expect(toast).not.toMatch(/[0-9a-f]{8}/i);
    expect(buildMobileV2RouteMapReadback(PING, null, null, catalog("ar-SA")).message).toBe("تم حفظ الموقع");
  });

  test("the success toast in English has no record id either", () => {
    const toast = formatMobileV2SaveLocationMessage("saved", catalog("en-SA"));
    expect(toast).toBe("Location saved");
    expect(toast).not.toContain(PING_ID.slice(0, 8));
  });

  test.each(KINDS)("the %s message is the exact Arabic text", (kind) => {
    expect(shown(kind, "ar-SA")).toBe(ARABIC[kind]);
  });

  test.each(KINDS)("the %s message keeps its English text", (kind) => {
    expect(shown(kind, "en-SA")).toBe(ENGLISH[kind]);
  });

  test("the current-location timeout is shown in Arabic", async () => {
    const error = await resolveMobileV2RouteMapPosition({
      getCurrentPosition: async () => new Promise<never>(() => undefined),
      getLastKnownPosition: async () => null,
      currentTimeoutMs: 1,
    }).catch((err: unknown) => err);
    expect(formatMobileV2RouteMapLocationError(error, catalog("ar-SA"))).toBe(ARABIC.currentLocationUnavailable);
    expect(formatMobileV2RouteMapLocationError(error, catalog("en-SA"))).toBe(ENGLISH.currentLocationUnavailable);
  });

  test("a save message needs the screen's display catalog", () => {
    // The screen passes its catalog; the language switch changes every message.
    for (const kind of KINDS) {
      expect(formatMobileV2SaveLocationMessage(kind, catalog("ar-SA"))).not.toBe(
        formatMobileV2SaveLocationMessage(kind, catalog("en-SA")),
      );
    }
    // No silent English default: a call without a catalog fails instead.
    expect(() =>
      formatMobileV2SaveLocationMessage("saved", undefined as unknown as ReturnType<typeof catalog>),
    ).toThrow(TypeError);
  });
});
