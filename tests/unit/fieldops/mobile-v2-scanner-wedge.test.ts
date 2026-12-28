/** @jest-environment jsdom */
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

import { MOBILE_V2_LOADER_DEFAULT_POLICY } from "../../../apps/fieldops/src/mobile-v2-loader-policy";
import { MobileV2LoaderScanScreen } from "../../../apps/fieldops/src/mobile-v2-loader-scan-screen";
import { MobileV2StopParcelScanSheet } from "../../../apps/fieldops/src/mobile-v2-stop-parcel-scan-sheet";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock(require.resolve("expo-camera", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")] }), () => ({
  CameraView: () => null,
  useCameraPermissions: () => [null, jest.fn()],
}));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
// Keep the input mounted throughout the exit slide, without advancing an animation clock.
jest.mock("../../../apps/fieldops/src/mobile-v2-bottom-sheet", () => ({
  MobileV2BottomSheet: ({ children }: { children: React.ReactNode }) => children,
}));

const noop = () => undefined;
const theme = MOBILE_V2_THEMES.hivis;

function scan(input: HTMLInputElement, text: string) {
  // A wedge can finish its Enter burst before controlled state catches up.
  input.value = text;
  fireEvent.keyDown(input, { key: "Enter", code: "Enter", keyCode: 13 });
}

test("loader Enter clears the native input and keeps focus for the next label without submitting the batch", () => {
  const onBarcodeEntry = jest.fn();
  const onSubmit = jest.fn();
  render(React.createElement(MobileV2LoaderScanScreen, {
    theme, policy: MOBILE_V2_LOADER_DEFAULT_POLICY, mode: "bulk", activeActionKey: "sort",
    onChangeMode: noop, onChangeActionKey: noop, contextLabels: {}, recentScans: [],
    onSimulateScan: noop, onBarcodeEntry, onSubmit,
  }));
  const input = screen.getByTestId("mobile-v2-loader-barcode-input") as HTMLInputElement;
  input.focus();
  scan(input, " mx-01 ");
  expect(input.value).toBe("");
  expect(document.activeElement).toBe(input);
  scan(input, "");
  scan(input, "mx-02");
  expect(onBarcodeEntry.mock.calls).toEqual([["MX-01"], ["MX-02"]]);
  expect(onSubmit).not.toHaveBeenCalled();
});

test("the active parcel sheet accepts a wedge burst while busy and refuses empty or closing submissions", () => {
  const onBarcode = jest.fn();
  const sheet = (visible: boolean, busy: boolean) => React.createElement(MobileV2StopParcelScanSheet, {
    theme, visible, busy, platform: "android", modes: ["scanner"], reasons: [],
    status: null, reasonsState: "ready", onRetryReasons: noop, onClose: noop, onBarcode,
  });
  const view = render(sheet(true, false));
  const input = screen.getByTestId("mobile-v2-stop-scan-scanner-input") as HTMLInputElement;
  scan(input, "  ");
  scan(input, "\u0002Mx\u001d01\u0003");
  expect(onBarcode.mock.calls).toEqual([["Mx\u001d01", "scanner", undefined]]);
  view.rerender(sheet(true, true));
  scan(input, "MX-BUSY");
  expect(onBarcode.mock.calls).toEqual([
    ["Mx\u001d01", "scanner", undefined],
    ["MX-BUSY", "scanner", undefined],
  ]);
  view.rerender(sheet(false, false));
  expect(screen.getByTestId("mobile-v2-stop-scan-scanner-input")).toBe(input);
  scan(input, "MX-CLOSED");
  expect(onBarcode).toHaveBeenCalledTimes(2);
});
