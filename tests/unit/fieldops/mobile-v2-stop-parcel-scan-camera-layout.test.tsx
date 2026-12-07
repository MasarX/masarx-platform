/** @jest-environment jsdom */
// #1115: FieldOps V2 stop parcel scan camera panel sizes from V2 dimension
// tokens and the bottom sheet layout across small and large screens, in EN
// and AR, rather than hard-coding a 220 px height.
import * as fs from "node:fs";
import * as path from "node:path";
import * as React from "react";
import { act, render, screen } from "@testing-library/react";

import { MOBILE_V2_BOTTOM_SHEET_DEFAULT_HEIGHT_FRACTION } from "../../../apps/fieldops/src/mobile-v2-bottom-sheet-layering";
import type { MobileV2StopParcelScanSheetProps } from "../../../apps/fieldops/src/mobile-v2-stop-parcel-scan-sheet";
import {
  MOBILE_V2_CAMERA_PANEL_SHEET_HEIGHT_FRACTION,
  MOBILE_V2_DIMENSIONS,
  MOBILE_V2_RADII,
  MOBILE_V2_THEMES,
} from "../../../apps/fieldops/src/mobile-v2-themes";

type Style = Record<string, unknown>;

const SHEET_MODULE = "../../../apps/fieldops/src/mobile-v2-stop-parcel-scan-sheet";
const FIELDOPS_SRC_DIR = path.resolve(__dirname, "../../../apps/fieldops/src");
const FIELDOPS_APP_DIR = path.resolve(__dirname, "../../../apps/fieldops");

let viewport = { width: 390, height: 844, scale: 1, fontScale: 1 };
const capturedViewStyles = new Map<string, Style>();
let capturedCameraProps: Record<string, unknown> | null = null;

function flattenStyle(style: unknown): Style {
  if (typeof style === "function") {
    return flattenStyle((style as (state: { pressed: boolean }) => unknown)({ pressed: false }));
  }
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map(flattenStyle));
  }
  return style !== null && typeof style === "object" ? { ...(style as Style) } : {};
}

const mockNative = () => {
  const web = jest.requireActual("react-native-web") as Record<string, unknown>;
  const ActualView = web.View as React.ComponentType<Record<string, unknown>>;
  const TrackedView = React.forwardRef(function TrackedView(
    props: Record<string, unknown>,
    ref: React.ForwardedRef<unknown>,
  ) {
    if (typeof props.testID === "string") {
      capturedViewStyles.set(props.testID, flattenStyle(props.style));
    }
    return React.createElement(ActualView, { ...props, ref });
  });
  return {
    ...web,
    View: TrackedView,
    useWindowDimensions: () => viewport,
  };
};

const mockCamera = () => ({
  CameraView: (props: Record<string, unknown>) => {
    capturedCameraProps = props;
    return <div data-testid="mock-camera-view" />;
  },
  useCameraPermissions: () => [{ granted: true, canAskAgain: true }, jest.fn()],
});

const mockSvg = () => {
  const web = jest.requireActual<{ unstable_createElement: (type: string, props: object) => unknown }>(
    "react-native-web",
  );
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
};

beforeAll(() => {
  jest.doMock(require.resolve("react", { paths: [FIELDOPS_APP_DIR] }), () => jest.requireActual("react"));
  jest.doMock("react-native", mockNative);
  try {
    const fieldopsRn = require.resolve("react-native", { paths: [FIELDOPS_SRC_DIR] });
    if (fieldopsRn !== require.resolve("react-native")) {
      jest.doMock(fieldopsRn, mockNative);
    }
  } catch {
    // Hoisted installs resolve through the top-level react-native mock.
  }
  jest.doMock(require.resolve("expo-camera", { paths: [FIELDOPS_SRC_DIR] }), mockCamera);
  jest.doMock("react-native-svg", mockSvg);
  try {
    const fieldopsSvg = require.resolve("react-native-svg", { paths: [FIELDOPS_SRC_DIR] });
    if (fieldopsSvg !== require.resolve("react-native-svg")) {
      jest.doMock(fieldopsSvg, mockSvg);
    }
  } catch {
    // Hoisted installs resolve through the top-level react-native-svg mock.
  }
});

beforeEach(() => {
  viewport = { width: 390, height: 844, scale: 1, fontScale: 1 };
  capturedViewStyles.clear();
  capturedCameraProps = null;
  const rn = require("react-native") as {
    AccessibilityInfo: {
      isReduceMotionEnabled: () => Promise<boolean>;
      addEventListener: () => { remove: () => void };
    };
  };
  jest.spyOn(rn.AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  jest.spyOn(rn.AccessibilityInfo, "addEventListener").mockReturnValue({ remove: () => undefined });
});

afterEach(() => {
  jest.restoreAllMocks();
});

function loadSheetModule() {
  return require(SHEET_MODULE) as typeof import("../../../apps/fieldops/src/mobile-v2-stop-parcel-scan-sheet");
}

function makeProps(overrides: Partial<MobileV2StopParcelScanSheetProps> = {}): MobileV2StopParcelScanSheetProps {
  return {
    theme: MOBILE_V2_THEMES.hivis,
    visible: true,
    locale: "en-SA",
    platform: "android",
    modes: ["camera", "manual_entry"],
    busy: false,
    status: null,
    reasons: [{ code: "damaged_label", label: "Damaged label" }],
    reasonsState: "ready",
    onRetryReasons: () => undefined,
    onBarcode: () => undefined,
    onClose: () => undefined,
    ...overrides,
  };
}

describe("FieldOps V2 stop parcel scan camera panel layout (#1115)", () => {
  test("source removes hard-coded height: 220 and sizes the camera panel from V2 tokens and sheet layout", () => {
    const source = fs.readFileSync(path.join(FIELDOPS_SRC_DIR, "mobile-v2-stop-parcel-scan-sheet.tsx"), "utf8");
    expect(source).not.toMatch(/height\s*:\s*220\b/);
    expect(source).toContain("MOBILE_V2_DIMENSIONS");
    expect(source).toContain("MOBILE_V2_CAMERA_PANEL_SHEET_HEIGHT_FRACTION");
    expect(source).toContain("MOBILE_V2_BOTTOM_SHEET_DEFAULT_HEIGHT_FRACTION");
    expect(source).toContain("useWindowDimensions");

    expect(MOBILE_V2_DIMENSIONS.cameraPanelMinHeight).toBeGreaterThan(0);
    expect(MOBILE_V2_DIMENSIONS.cameraPanelMaxHeight).toBeGreaterThan(
      MOBILE_V2_DIMENSIONS.cameraPanelMinHeight,
    );
    expect(MOBILE_V2_CAMERA_PANEL_SHEET_HEIGHT_FRACTION).toBeGreaterThan(0);
    expect(MOBILE_V2_CAMERA_PANEL_SHEET_HEIGHT_FRACTION).toBeLessThan(1);
  });

  test("resolver scales cleanly from small to large viewports and clamps edge/invalid heights", () => {
    const { resolveMobileV2StopScanCameraPanelHeight } = loadSheetModule();
    const min = MOBILE_V2_DIMENSIONS.cameraPanelMinHeight;
    const max = MOBILE_V2_DIMENSIONS.cameraPanelMaxHeight;

    expect(resolveMobileV2StopScanCameraPanelHeight(0)).toBe(min);
    expect(resolveMobileV2StopScanCameraPanelHeight(-120)).toBe(min);
    expect(resolveMobileV2StopScanCameraPanelHeight(Number.NaN)).toBe(min);
    // Compact landscape viewport clamps to the minimum usable viewfinder height.
    expect(resolveMobileV2StopScanCameraPanelHeight(375)).toBe(min);

    const smallPhone = resolveMobileV2StopScanCameraPanelHeight(640);
    const standardPhone = resolveMobileV2StopScanCameraPanelHeight(844);
    const largePhone = resolveMobileV2StopScanCameraPanelHeight(932);
    const tablet = resolveMobileV2StopScanCameraPanelHeight(1024);

    expect(smallPhone).toBeGreaterThanOrEqual(min);
    expect(smallPhone).toBeLessThan(standardPhone);
    expect(standardPhone).toBeLessThan(largePhone);
    expect(largePhone).toBeLessThanOrEqual(tablet);
    expect(tablet).toBe(max);

    for (const height of [568, 640, 667, 844, 932, 1024, 1366]) {
      const panelHeight = resolveMobileV2StopScanCameraPanelHeight(height);
      const sheetHeight = height * MOBILE_V2_BOTTOM_SHEET_DEFAULT_HEIGHT_FRACTION;
      expect(panelHeight).toBeGreaterThanOrEqual(min);
      expect(panelHeight).toBeLessThanOrEqual(max);
      // Leaves vertical room for the sheet header, mode chips, hint, status, and primary Done footer.
      expect(panelHeight).toBeLessThan(sheetHeight * 0.5);
    }
  });

  test.each([
    { label: "small phone", width: 320, height: 640 },
    { label: "compact phone", width: 375, height: 667 },
    { label: "large phone", width: 430, height: 932 },
    { label: "tablet", width: 768, height: 1024 },
  ])("renders a token-bounded camera panel with flex: 1 CameraView on $label in EN and AR", async ({ width, height }) => {
    const { MobileV2StopParcelScanSheet, resolveMobileV2StopScanCameraPanelHeight } = loadSheetModule();
    viewport = { width, height, scale: 1, fontScale: 1 };
    const expectedHeight = resolveMobileV2StopScanCameraPanelHeight(height);

    for (const locale of ["en-SA", "ar-SA"] as const) {
      capturedViewStyles.clear();
      capturedCameraProps = null;
      const view = render(<MobileV2StopParcelScanSheet {...makeProps({ locale })} />);
      await act(async () => undefined);

      expect(screen.getByTestId("mobile-v2-stop-scan-camera-panel")).toBeTruthy();
      expect(screen.getByTestId("mock-camera-view")).toBeTruthy();
      expect(screen.getByTestId("mobile-v2-stop-scan-done")).toBeTruthy();

      const panelStyle = capturedViewStyles.get("mobile-v2-stop-scan-camera-panel");
      expect(panelStyle).toBeDefined();
      expect(panelStyle?.height).toBe(expectedHeight);
      expect(Number(panelStyle?.height)).toBeGreaterThanOrEqual(MOBILE_V2_DIMENSIONS.cameraPanelMinHeight);
      expect(Number(panelStyle?.height)).toBeLessThanOrEqual(MOBILE_V2_DIMENSIONS.cameraPanelMaxHeight);
      expect(panelStyle?.borderRadius).toBe(MOBILE_V2_RADII.input);
      expect(panelStyle?.overflow).toBe("hidden");

      expect(capturedCameraProps).not.toBeNull();
      expect(flattenStyle(capturedCameraProps?.style)).toMatchObject({ flex: 1 });
      expect(capturedCameraProps?.facing).toBe("back");

      view.unmount();
    }
  });

  test("updates camera panel height reactively between small and large screen sizes", async () => {
    const { MobileV2StopParcelScanSheet, resolveMobileV2StopScanCameraPanelHeight } = loadSheetModule();
    viewport = { width: 320, height: 640, scale: 1, fontScale: 1 };
    const view = render(<MobileV2StopParcelScanSheet {...makeProps()} />);
    await act(async () => undefined);

    const smallHeight = Number(capturedViewStyles.get("mobile-v2-stop-scan-camera-panel")?.height);
    expect(smallHeight).toBe(resolveMobileV2StopScanCameraPanelHeight(640));

    viewport = { width: 768, height: 1024, scale: 1, fontScale: 1 };
    view.rerender(<MobileV2StopParcelScanSheet {...makeProps()} />);
    await act(async () => undefined);

    const largeHeight = Number(capturedViewStyles.get("mobile-v2-stop-scan-camera-panel")?.height);
    expect(largeHeight).toBe(resolveMobileV2StopScanCameraPanelHeight(1024));
    expect(largeHeight).toBeGreaterThan(smallHeight);
  });
});
