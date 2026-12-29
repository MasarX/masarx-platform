/** @jest-environment jsdom */
// #1364: the shared FieldOps V2 bottom sheet is a modal overlay on web
// (DESIGN.md section 9; WCAG 2.2 SC 2.1.1, 2.1.2, 2.4.3). Escape closes it
// through the same path as Android Back, Tab and Shift+Tab stay inside it,
// focus moves in on open and returns to the opening control on close.
// Android Back still closes it, and off web the keyboard code stays out.
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { AccessibilityInfo, BackHandler, Platform } from "react-native";

import { MobileV2BottomSheet } from "../../../apps/fieldops/src/mobile-v2-bottom-sheet";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
// Same web rendering of the Svg root as mobile-v2-icon-control-names.test.ts.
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
const CLOSE_LABEL = "Close sheet";

function host(visible: boolean, onClose: () => void): React.ReactElement {
  return React.createElement(
    "div",
    null,
    React.createElement("button", { type: "button" }, "Open sheet"),
    React.createElement(MobileV2BottomSheet, {
      theme,
      visible,
      onClose,
      title: "Synthetic sheet",
      primary: React.createElement("button", { type: "button" }, "Confirm"),
      children: React.createElement("button", { type: "button" }, "Middle"),
    }),
  );
}

// Reduced motion on: the sheet shows and hides at once, so no slide timers run.
async function openFromOpener(onClose: () => void) {
  jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  jest.spyOn(AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => undefined } as never);
  const view = render(host(false, onClose));
  await act(async () => undefined);
  const opener = screen.getByText("Open sheet");
  opener.focus();
  view.rerender(host(true, onClose));
  return { view, opener };
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe("MobileV2BottomSheet keyboard and focus on web (#1364)", () => {
  test("does not register Android BackHandler on web", async () => {
    const listener = jest.spyOn(BackHandler, "addEventListener");
    await openFromOpener(() => undefined);
    expect(listener).not.toHaveBeenCalled();
  });

  test("opening moves focus to the first control in the sheet", async () => {
    await openFromOpener(() => undefined);
    expect(document.activeElement).toBe(screen.getByLabelText(CLOSE_LABEL));
  });

  test("Escape closes the sheet through onClose", async () => {
    const onClose = jest.fn();
    await openFromOpener(onClose);
    fireEvent.keyDown(screen.getByText("Middle"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("Tab from the last control wraps to the first, Shift+Tab from the first wraps to the last", async () => {
    await openFromOpener(() => undefined);
    const first = screen.getByLabelText(CLOSE_LABEL);
    const last = screen.getByText("Confirm");

    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  test("Tab while focus is outside the open sheet brings it back inside", async () => {
    const { opener } = await openFromOpener(() => undefined);
    opener.focus();
    fireEvent.keyDown(opener, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByLabelText(CLOSE_LABEL));

    opener.focus();
    fireEvent.keyDown(opener, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(screen.getByText("Confirm"));
  });

  test("closing returns focus to the opening control", async () => {
    const { view, opener } = await openFromOpener(() => undefined);
    screen.getByText("Middle").focus();
    view.rerender(host(false, () => undefined));
    expect(screen.queryByText("Middle")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
});

describe("MobileV2BottomSheet off web (#1364)", () => {
  test("Android Back still closes the sheet, and Escape and focus are left alone", async () => {
    jest.replaceProperty(Platform, "OS", "android");
    let back: (() => boolean | null | undefined) | undefined;
    jest.spyOn(BackHandler, "addEventListener").mockImplementation(((_event: string, handler: () => boolean) => {
      back = handler;
      return { remove: () => undefined };
    }) as never);
    const onClose = jest.fn();
    const { opener } = await openFromOpener(onClose);

    expect(document.activeElement).toBe(opener);
    fireEvent.keyDown(opener, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    expect(back?.()).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
