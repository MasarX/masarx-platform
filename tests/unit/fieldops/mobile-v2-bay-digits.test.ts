/** @jest-environment jsdom */
// #1748: a bay number follows the FieldOps numeral policy on the More loader
// card and the loader scan screen, as on the loader start toast: bare `ar`
// gives Arabic-Indic digits, `ar_AE` and `en` give Latin. A bay label that is
// not a plain number is shown as it is. Literals are typed here on purpose.
import * as React from "react";
import { render, screen } from "@testing-library/react";

import { MOBILE_V2_LOADER_DEFAULT_POLICY } from "../../../apps/fieldops/src/mobile-v2-loader-policy";
import { MobileV2LoaderScanScreen } from "../../../apps/fieldops/src/mobile-v2-loader-scan-screen";
import { MobileV2MoreScreen } from "../../../apps/fieldops/src/mobile-v2-more-screen";
import { formatMobileV2Bay } from "../../../apps/fieldops/src/mobile-v2-ops-helpers";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});
jest.mock(require.resolve("expo-camera", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")] }), () => ({
  CameraView: () => null, useCameraPermissions: () => [null, jest.fn()],
}));
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const noop = () => undefined;
const CASES = [
  ["ar", "الرصيف ١٢"],
  ["ar_AE", "الرصيف 12"],
  ["en", "Bay 12"],
] as const;

describe("FieldOps bay digits", () => {
  test.each([
    ["12", "ar", "١٢"],
    ["07", "ar", "٠٧"],
    ["12", "ar_AE", "12"],
    ["12", "en", "12"],
    ["12", undefined, "12"],
    ["B-12", "ar", "B-12"],
    ["", "ar", ""],
  ] as const)("formats bay %j in %s as %j", (bay, locale, expected) => {
    expect(formatMobileV2Bay(bay, locale)).toBe(expected);
  });

  test.each(CASES)("the More loader card shows bay 12 in %s as %s", (locale, expected) => {
    render(React.createElement(MobileV2MoreScreen, {
      theme: MOBILE_V2_THEMES.hivis,
      locale,
      timeZone: null,
      activeThemeKey: "hivis",
      availableThemeKeys: ["hivis"],
      onSelectTheme: noop,
      activeRole: "loader",
      availableRoles: ["loader"],
      onSelectRole: noop,
      capabilities: [],
      online: true,
      outbox: [],
      userName: "T",
      userBadge: "0001",
      loaderSession: {
        activeOpsSessionId: null,
        bay: "12",
        waveLabel: null,
        routeLabel: null,
        cutOff: null,
        canStart: true,
        isMutating: false,
        readinessLabel: "",
      },
    }));
    expect(screen.getByText(expected)).toBeTruthy();
  });

  test.each(CASES)("the loader scan screen shows bay 12 in %s as %s", (locale, expected) => {
    render(React.createElement(MobileV2LoaderScanScreen, {
      theme: MOBILE_V2_THEMES.hivis,
      locale,
      policy: MOBILE_V2_LOADER_DEFAULT_POLICY,
      mode: "single",
      onChangeMode: noop,
      activeActionKey: "sort",
      onChangeActionKey: noop,
      contextLabels: { bay: "12" },
      recentScans: [],
      onSimulateScan: noop,
      onSubmit: noop,
    }));
    expect(screen.getByText(expected)).toBeTruthy();
  });
});
