/** @jest-environment jsdom */
// #970: the shared FieldOps V2 bottom sheet honors the OS reduced-motion
// setting (DESIGN.md section 9; WCAG 2.2 SC 2.3.3). With it on, the sheet
// appears and disappears at once and still unmounts after closing. With it
// off, the 200 ms slide still runs. The setting is read live.
import * as React from "react";
import { act, render, screen } from "@testing-library/react";
import { AccessibilityInfo, Animated } from "react-native";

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

type TimingConfig = { readonly toValue: number; readonly duration: number };
type EndCallback = (result: { finished: boolean }) => void;

const BODY = "Synthetic sheet body";
const theme = MOBILE_V2_THEMES.hivis;

let slides: Array<{ config: TimingConfig; end?: EndCallback }>;
let motionListener: ((reduced: boolean) => void) | undefined;

function sheet(visible: boolean): React.ReactElement {
  return React.createElement(MobileV2BottomSheet, {
    theme,
    visible,
    onClose: () => undefined,
    children: React.createElement("span", null, BODY),
  });
}

async function mountClosed(reducedMotion: boolean) {
  jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(reducedMotion);
  jest.spyOn(AccessibilityInfo, "addEventListener").mockImplementation(((_event: string, handler: (reduced: boolean) => void) => {
    motionListener = handler;
    return { remove: () => undefined };
  }) as never);
  const view = render(sheet(false));
  // Let the setting resolve.
  await act(async () => undefined);
  slides.length = 0;
  return view;
}

beforeEach(() => {
  slides = [];
  motionListener = undefined;
  // Record each timed slide; the test ends it by hand.
  jest.spyOn(Animated, "timing").mockImplementation(((_value: unknown, config: TimingConfig) => {
    const slide: { config: TimingConfig; end?: EndCallback } = { config };
    slides.push(slide);
    return {
      start: (end?: EndCallback) => {
        slide.end = end;
      },
      stop: () => undefined,
      reset: () => undefined,
    };
  }) as never);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("MobileV2BottomSheet reduced motion (#970)", () => {
  test("with reduced motion on, opening and closing run no timed slide and the sheet unmounts on close", async () => {
    const view = await mountClosed(true);

    view.rerender(sheet(true));
    expect(screen.queryByText(BODY)).not.toBeNull();

    view.rerender(sheet(false));
    expect(slides).toEqual([]);
    expect(screen.queryByText(BODY)).toBeNull();
  });

  test("with reduced motion off, the 200 ms slide still runs both ways and the sheet unmounts after it", async () => {
    const view = await mountClosed(false);

    view.rerender(sheet(true));
    expect(slides.map((s) => [s.config.toValue, s.config.duration])).toEqual([[1, 200]]);
    expect(screen.queryByText(BODY)).not.toBeNull();

    view.rerender(sheet(false));
    expect(slides.map((s) => [s.config.toValue, s.config.duration])).toEqual([[1, 200], [0, 200]]);
    // Still mounted while the exit slide plays.
    expect(screen.queryByText(BODY)).not.toBeNull();
    act(() => slides[1].end?.({ finished: true }));
    expect(screen.queryByText(BODY)).toBeNull();
  });

  test("turning reduced motion on while the app runs applies on the next open", async () => {
    const view = await mountClosed(false);
    expect(motionListener).toBeDefined();

    act(() => motionListener?.(true));
    slides.length = 0;

    view.rerender(sheet(true));
    view.rerender(sheet(false));
    expect(slides).toEqual([]);
    expect(screen.queryByText(BODY)).toBeNull();
  });
});
