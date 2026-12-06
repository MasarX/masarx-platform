/** @jest-environment jsdom */
// #912: the More tab's shift and loader readiness lines come from the FieldOps
// catalogs in plain user wording. The synthetic data is Arabic or digits, so
// any Latin word left in the Arabic render is untranslated UI text.
import * as React from "react";
import { render, screen } from "@testing-library/react";

import { AR_STRINGS, EN_STRINGS } from "../../../apps/fieldops/src/i18n";
import { MobileV2MoreScreen } from "../../../apps/fieldops/src/mobile-v2-more-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const READINESS_KEYS = [
  "readinessDeviceReady",
  "readinessRegisterDevice",
  "readinessSessionReady",
  "readinessLoaderReady",
  "readinessLoaderNoBay",
  "readinessPreShiftBlocked",
] as const;
const noop = () => undefined;

function renderMore(locale: string, canStart: boolean) {
  return render(React.createElement(MobileV2MoreScreen, {
    theme: MOBILE_V2_THEMES.hivis,
    locale,
    timeZone: null,
    activeThemeKey: "hivis",
    availableThemeKeys: ["hivis"],
    onSelectTheme: noop,
    activeRole: "سائق",
    availableRoles: ["سائق"],
    onSelectRole: noop,
    capabilities: [],
    online: true,
    outbox: [],
    userName: "سائق تجريبي",
    userBadge: "0001",
    driverShift: { activeOpsSessionId: null, openedAt: null, canStart, isMutating: false, readinessLabel: null },
  }));
}

describe("FieldOps More readiness text", () => {
  test.each(READINESS_KEYS)("%s has plain English and Arabic text", (key) => {
    expect(EN_STRINGS.more[key]).toMatch(/^[A-Z]/);
    expect(EN_STRINGS.more[key]).not.toMatch(/auth ok/i);
    expect(AR_STRINGS.more[key]).toMatch(/[؀-ۿ]/);
    expect(AR_STRINGS.more[key]).not.toMatch(/[A-Za-z]/);
  });

  test.each([
    [true, "readinessDeviceReady"],
    [false, "readinessRegisterDevice"],
  ] as const)("driver shift with canStart=%s shows the %s catalog text", (canStart, key) => {
    renderMore("ar-SA", canStart);
    const line = screen.getByText(AR_STRINGS.more.readiness.replace("{status}", () => AR_STRINGS.more[key]));
    expect(line.textContent).not.toMatch(/[A-Za-z]/);
  });

  test("English shows the English readiness text", () => {
    renderMore("en", false);
    expect(screen.getByText("Readiness: Go online and register this device")).toBeTruthy();
  });
});
