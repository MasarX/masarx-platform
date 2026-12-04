/** @jest-environment jsdom */
// #1205: a save-location error whose kind the app does not know shows the
// generic translated failure (WCAG 2.2 SC 3.1.2), and Save location stays
// available so the driver can retry. Known kinds keep their own message.
import * as React from "react";
import { cleanup, render, screen } from "@testing-library/react";

import { getStrings, resolveLocaleCode } from "../../../apps/fieldops/src/i18n";
import { MobileV2MapScreen, type MobileV2MapStop } from "../../../apps/fieldops/src/mobile-v2-map-screen";
import {
  buildMobileV2RouteMapLocationError,
  createMobileV2SaveLocationError,
  formatMobileV2RouteMapLocationError,
} from "../../../apps/fieldops/src/mobile-v2-route-map-location";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const web = jest.requireActual<{ unstable_createElement: (type: string, props: object) => unknown }>("react-native-web");
  const Shape = () => null;
  return {
    __esModule: true,
    default: (props: object) => web.unstable_createElement("svg", props),
    Circle: Shape,
    Defs: Shape,
    G: Shape,
    Path: Shape,
    Pattern: Shape,
    Rect: Shape,
    Text: Shape,
  };
});

type Locale = "en-SA" | "ar-SA";

// The preview screen resolves its catalog the same way.
const catalog = (locale: Locale) => getStrings(resolveLocaleCode(locale));

const ARABIC_FAILURE = "تعذّر حفظ الموقع";
const ARABIC_SAVE_CONTROL = "حفظ الموقع الحالي";

// Synthetic stop.
const ACTIVE: MobileV2MapStop = {
  id: "stop:test-1205",
  seq: 3,
  customer: "Test Customer",
  address: "Test address",
  sla: "10:00",
  etaMin: 5,
  distanceKm: 1.2,
  cod: 0,
};

// A thrown error carrying a kind this release does not know, with an English log message.
function unknownKindError(kind: unknown): Error {
  return Object.assign(new Error("Synthetic English log text"), { saveLocationKind: kind });
}

afterEach(cleanup);

describe("unknown save-location error kinds (#1205)", () => {
  test.each(["gpsDisabled", "", 42, null])("an unknown kind %p shows the generic failure in Arabic", (kind) => {
    expect(formatMobileV2RouteMapLocationError(unknownKindError(kind), catalog("ar-SA"))).toBe(ARABIC_FAILURE);
    expect(formatMobileV2RouteMapLocationError(unknownKindError(kind), catalog("en-SA"))).toBe("Unable to save location");
  });

  test("a known kind keeps its own Arabic message", () => {
    expect(
      formatMobileV2RouteMapLocationError(createMobileV2SaveLocationError("permissionRequired"), catalog("ar-SA")),
    ).toBe("يلزم إذن الموقع لحفظ موقعك على خريطة المسار");
  });

  test("the map shows the generic failure and keeps Save location available to retry", () => {
    const message = formatMobileV2RouteMapLocationError(unknownKindError("gpsDisabled"), catalog("ar-SA"));
    render(
      React.createElement(MobileV2MapScreen, {
        theme: MOBILE_V2_THEMES.hivis,
        routeId: "TEST-ROUTE",
        pendingCount: 1,
        distanceLeftKm: 1,
        alerts: [],
        upcoming: [ACTIVE],
        active: ACTIVE,
        followEnabled: false,
        trafficEnabled: false,
        locationReadback: buildMobileV2RouteMapLocationError(message),
        locale: "ar-SA",
        onRecordLocation: () => undefined,
      }),
    );
    expect(screen.getAllByText(ARABIC_FAILURE).length).toBeGreaterThan(0);
    expect(screen.queryAllByText("Synthetic English log text")).toHaveLength(0);
    const controls = screen.getAllByLabelText(ARABIC_SAVE_CONTROL);
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) expect(control.getAttribute("aria-disabled")).not.toBe("true");
  });
});
