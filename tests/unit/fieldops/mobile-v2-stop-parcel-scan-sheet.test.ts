/** @jest-environment jsdom */
// #1892: FieldOps pickup/stop parcel scan sheet must keep autoFocus on the
// handheld scanner input on web, read event.nativeEvent.text on submit, and
// reset target state via sessionKey without remounting MobileV2BottomSheet.
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { AccessibilityInfo } from "react-native";

import { MobileV2BottomSheet } from "../../../apps/fieldops/src/mobile-v2-bottom-sheet";
import {
  MobileV2StopParcelScanSheet,
  type MobileV2StopParcelScanSheetProps,
} from "../../../apps/fieldops/src/mobile-v2-stop-parcel-scan-sheet";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock(require.resolve("expo-camera", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")] }), () => ({
  CameraView: () => null,
  useCameraPermissions: () => [null, jest.fn()],
}));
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

const theme = MOBILE_V2_THEMES.hivis;

function mockReducedMotionOn(): void {
  jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  jest.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => undefined } as never);
}

function scanSheetHost(overrides: Partial<MobileV2StopParcelScanSheetProps> & { visible: boolean }): React.ReactElement {
  return React.createElement(
    "div",
    null,
    React.createElement("button", { type: "button" }, "Scan parcel barcode"),
    React.createElement(MobileV2StopParcelScanSheet, {
      theme,
      platform: "web",
      modes: ["scanner", "manual_entry"],
      busy: false,
      status: null,
      reasons: [{ code: "damaged_label", label: "Damaged label" }],
      reasonsState: "ready",
      onRetryReasons: () => undefined,
      onBarcode: () => undefined,
      onClose: () => undefined,
      ...overrides,
    }),
  );
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe("MobileV2BottomSheet autoFocus preservation (#1892)", () => {
  test("preserves focus on an autoFocus descendant on open, still traps Escape/Tab, and restores opener on close", async () => {
    mockReducedMotionOn();
    const onClose = jest.fn();
    const renderSheet = (visible: boolean) => React.createElement(
      "div",
      null,
      React.createElement("button", { type: "button" }, "Open scanner"),
      React.createElement(MobileV2BottomSheet, {
        theme,
        visible,
        onClose,
        title: "Scan parcel",
        primary: React.createElement("button", { type: "button" }, "Done"),
        children: React.createElement("input", {
          "aria-label": "Scanner input",
          autoFocus: true,
          type: "text",
        }),
      }),
    );

    const view = render(renderSheet(false));
    await act(async () => undefined);
    const opener = screen.getByText("Open scanner");
    opener.focus();

    view.rerender(renderSheet(true));
    const input = screen.getByLabelText("Scanner input");
    expect(document.activeElement).toBe(input);

    // Tab wraps cleanly inside the sheet and Escape still closes it.
    const done = screen.getByText("Done");
    done.focus();
    fireEvent.keyDown(done, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByLabelText("Close sheet"));

    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Closing returns focus to the pre-open button, not the unmounted input.
    view.rerender(renderSheet(false));
    expect(document.activeElement).toBe(opener);
  });

  test("preserves autoFocus when mounted directly with visible=true", async () => {
    mockReducedMotionOn();
    render(React.createElement(MobileV2BottomSheet, {
      theme,
      visible: true,
      onClose: () => undefined,
      title: "Scan parcel",
      children: React.createElement("input", {
        "aria-label": "Direct scanner input",
        autoFocus: true,
        type: "text",
      }),
    }));
    await act(async () => undefined);
    expect(document.activeElement).toBe(screen.getByLabelText("Direct scanner input"));
  });
});

describe("MobileV2StopParcelScanSheet scanner focus and submit (#1892)", () => {
  test("keeps focus on the handheld scanner input and submits nativeEvent.text on Enter", async () => {
    mockReducedMotionOn();
    const onBarcode = jest.fn();
    const view = render(scanSheetHost({ visible: false, sessionKey: "stop", onBarcode }));
    await act(async () => undefined);

    const opener = screen.getByText("Scan parcel barcode");
    opener.focus();

    // Switch from stop to pickup via sessionKey without unmounting the sheet.
    view.rerender(scanSheetHost({
      visible: true,
      sessionKey: "pickup:p-1:device",
      title: "Scan pickup parcels",
      onBarcode,
    }));

    const scanner = screen.getByTestId("mobile-v2-stop-scan-scanner-input") as HTMLInputElement;
    expect(document.activeElement).toBe(scanner);

    // Simulate a rapid handheld burst where DOM value is populated before Enter
    // fires onSubmitEditing (react-native-web reads event.target.value into nativeEvent.text).
    scanner.value = "MX-PKP-1892";
    fireEvent.keyDown(scanner, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(onBarcode).toHaveBeenCalledWith("MX-PKP-1892", "scanner", undefined);
  });

  test("falls back to typed state and resets local mode/code when sessionKey switches to manual entry", async () => {
    mockReducedMotionOn();
    const onBarcode = jest.fn();
    const view = render(scanSheetHost({ visible: false, sessionKey: "stop", onBarcode }));
    await act(async () => undefined);

    view.rerender(scanSheetHost({ visible: true, sessionKey: "pickup:p-1:device", onBarcode }));
    const scanner = screen.getByTestId("mobile-v2-stop-scan-scanner-input") as HTMLInputElement;
    fireEvent.change(scanner, { target: { value: "MX-STATE-01" } });
    fireEvent.keyDown(scanner, { key: "Enter", code: "Enter", keyCode: 13 });
    expect(onBarcode).toHaveBeenCalledWith("MX-STATE-01", "scanner", undefined);
    expect(scanner.value).toBe("");

    // Reopen for manual entry on another pickup: resets mode without remounting.
    view.rerender(scanSheetHost({ visible: false, sessionKey: "stop", onBarcode }));
    view.rerender(scanSheetHost({
      visible: true,
      sessionKey: "pickup:p-2:manual_entry",
      initialMode: "manual_entry",
      onBarcode,
    }));
    expect(screen.getByTestId("mobile-v2-stop-scan-manual-code")).toBeTruthy();
  });
});
