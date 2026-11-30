// Issue #1066: the stop-detail parcel scan control is an icon-only button. It
// must carry a translated accessible name (WCAG 2.2 SC 4.1.2) and a stable
// test id so screen readers and native journeys (#679, #700) can find it.
import * as React from "react";

import type { MobileV2StopDetail } from "../../../apps/fieldops/src/mobile-v2-stop-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

function createReactNativeMock() {
  const ReactRuntime = require("react") as typeof React;
  const native = (name: string) =>
    function MockNativeComponent(props: { readonly children?: React.ReactNode }) {
      return ReactRuntime.createElement(name, props, props.children);
    };

  return {
    Pressable: native("Pressable"),
    ScrollView: native("ScrollView"),
    StyleSheet: {
      create: <T>(styles: T): T => styles,
      hairlineWidth: 1,
    },
    Text: native("Text"),
    View: native("View"),
  };
}

function createReactNativeSvgMock() {
  const ReactRuntime = require("react") as typeof React;
  const svg = (name: string) =>
    function MockSvgComponent(props: { readonly children?: React.ReactNode }) {
      return ReactRuntime.createElement(name, props, props.children);
    };

  return {
    __esModule: true,
    default: svg("Svg"),
    Circle: svg("Circle"),
    Defs: svg("Defs"),
    G: svg("G"),
    Path: svg("Path"),
    Pattern: svg("Pattern"),
    Rect: svg("Rect"),
    Text: svg("SvgText"),
  };
}

function mockMobileV2StopScreenNativeModules(): void {
  jest.doMock("react-native", createReactNativeMock);
  jest.doMock("../../../apps/fieldops/node_modules/react-native", createReactNativeMock, { virtual: true });
  jest.doMock("react-native-svg", createReactNativeSvgMock);
  try {
    jest.doMock(
      require.resolve("../../../apps/fieldops/node_modules/react-native"),
      createReactNativeMock,
    );
  } catch {
    // Clean installs may not have an app-local package; the module-name mock covers that path.
  }
}

type NodeProps = {
  readonly [key: string]: unknown;
  readonly accessibilityLabel?: string;
  readonly accessibilityRole?: string;
  readonly testID?: string;
  readonly onPress?: () => void;
};

// The scan button sits in FxSectionHead's `right` slot, so walk every
// element-valued prop, not only `children`.
function collectNodeProps(node: unknown): NodeProps[] {
  if (Array.isArray(node)) return node.flatMap(collectNodeProps);
  if (!React.isValidElement<NodeProps>(node)) return [];
  const props = node.props;
  return [props, ...Object.values(props).flatMap(collectNodeProps)];
}

const stop: MobileV2StopDetail = Object.freeze({
  id: "50fa256f-58e9-4071-a8f8-54be6743210f",
  seq: 1,
  customerInitials: "PV",
  customerName: "Preview Recipient",
  trackingCode: "FIXTURE-TRACKING",
  stopType: "delivery",
  hazards: [],
  etaMinutes: 0,
  distanceKm: 0,
  window: "10:00",
  addressLines: ["Preview address"],
  parcels: [{ id: "box-1", code: "TEST-BOX-01", status: "pending" }],
  proofChecklist: [],
  timeline: [],
});

function renderStop(handlers: { onScanParcel?: () => void; locale?: string } = {}): NodeProps[] {
  const { MobileV2StopScreen } =
    require("../../../apps/fieldops/src/mobile-v2-stop-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-stop-screen");
  return collectNodeProps(MobileV2StopScreen({ theme: MOBILE_V2_THEMES.hivis, stop, ...handlers }));
}

describe("MobileV2StopScreen parcel scan button (#1066)", () => {
  beforeEach(() => {
    jest.resetModules();
    mockMobileV2StopScreenNativeModules();
  });

  test("is a named button with a stable test id that opens the scan path", () => {
    const onScanParcel = jest.fn();
    const nodes = renderStop({ onScanParcel });
    const byName = nodes.filter((n) => n.accessibilityLabel === "Scan parcel");
    const byTestId = nodes.find((n) => n.testID === "mobile-v2-stop-scan-parcel");

    expect(byName).toHaveLength(1);
    expect(byTestId).toBe(byName[0]);
    expect(byTestId?.accessibilityRole).toBe("button");

    byTestId?.onPress?.();
    expect(onScanParcel).toHaveBeenCalledTimes(1);
  });

  test("takes its accessible name from the Arabic catalog", () => {
    const { AR_STRINGS } = require("../../../apps/fieldops/src/i18n") as typeof import("../../../apps/fieldops/src/i18n");
    const button = renderStop({ locale: "ar-SA" }).find((n) => n.testID === "mobile-v2-stop-scan-parcel");

    expect(AR_STRINGS.detail.scanParcel).not.toBe("Scan parcel");
    expect(button?.accessibilityLabel).toBe(AR_STRINGS.detail.scanParcel);
  });
});
