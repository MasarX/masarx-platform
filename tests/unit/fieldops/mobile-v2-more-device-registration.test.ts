import * as React from "react";

import { MOBILE_V2_DRIVER_SHIFT_READINESS_BLOCKED_MESSAGE } from "../../../apps/fieldops/src/mobile-v2-driver-shift";
import type { MobileV2DriverShiftPanel } from "../../../apps/fieldops/src/mobile-v2-more-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

const mockNative = () => ({
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { hairlineWidth: 1 },
  Text: "Text",
  View: "View",
});

beforeAll(() => {
  jest.doMock("react-native", mockNative);
  try {
    jest.doMock(require.resolve("../../../apps/fieldops/node_modules/react-native"), mockNative);
  } catch {
    // With hoisted dependencies, the module-name mock covers the screen.
  }
  jest.doMock("../../../apps/fieldops/src/mobile-v2-icon", () => ({ FxIcon: () => null }));
});

type NodeProps = { readonly children?: React.ReactNode; readonly testID?: string };

function collectProps(node: React.ReactNode): NodeProps[] {
  if (Array.isArray(node)) return node.flatMap(collectProps);
  if (!React.isValidElement<NodeProps>(node)) return [];
  return [node.props, ...collectProps(node.props.children)];
}

const NOTICE_ID = "mobile-v2-more-device-registration-refusal";
const START_SHIFT_ID = "mobile-v2-start-driver-shift";
const REGISTRATION_NEEDED = "connect online and register device";

function renderMore(
  locale: string,
  shift: Pick<MobileV2DriverShiftPanel, "canStart" | "readinessLabel"> & { deviceRegistrationFailed: boolean },
): NodeProps[] {
  const { MobileV2MoreScreen } =
    require("../../../apps/fieldops/src/mobile-v2-more-screen") as typeof import("../../../apps/fieldops/src/mobile-v2-more-screen");
  const props = {
    theme: MOBILE_V2_THEMES.hivis,
    locale,
    activeThemeKey: "hivis" as const,
    availableThemeKeys: ["hivis"] as const,
    onSelectTheme: () => undefined,
    activeRole: "driver",
    availableRoles: ["driver"],
    onSelectRole: () => undefined,
    capabilities: [],
    online: true,
    outbox: [],
    userName: "Test Driver",
    userBadge: "T-0001",
    driverShift: { activeOpsSessionId: null, openedAt: null, isMutating: false, ...shift },
  };
  return collectProps(MobileV2MoreScreen(props));
}

describe("Mobile V2 More device registration", () => {
  test.each([
    ["en", "ltr", "This device could not be registered. Contact your dispatcher."],
    ["ar", "rtl", "تعذّر تسجيل هذا الجهاز. تواصل مع مسؤول الإرسال."],
  ])("shows the %s refusal beside pre-shift blockers and keeps Start shift disabled", (locale, direction, copy) => {
    const nodes = renderMore(locale, {
      canStart: false,
      readinessLabel: MOBILE_V2_DRIVER_SHIFT_READINESS_BLOCKED_MESSAGE,
      deviceRegistrationFailed: true,
    });

    expect(nodes).toContainEqual(expect.objectContaining({
      children: ["Readiness: ", MOBILE_V2_DRIVER_SHIFT_READINESS_BLOCKED_MESSAGE],
    }));
    expect(nodes.find((node) => node.testID === NOTICE_ID)).toMatchObject({
      children: copy,
      accessibilityRole: "alert",
      accessibilityLiveRegion: "assertive",
      style: { writingDirection: direction },
    });
    expect(nodes.find((node) => node.testID === START_SHIFT_ID)).toMatchObject({ disabled: true });
  });

  test("shows the refusal when pre-shift requirements are complete", () => {
    const nodes = renderMore("en", {
      canStart: false,
      readinessLabel: REGISTRATION_NEEDED,
      deviceRegistrationFailed: true,
    });

    expect(nodes.find((node) => node.testID === NOTICE_ID)).toMatchObject({ accessibilityRole: "alert" });
  });

  test("removes the notice when the registration failure clears", () => {
    const failed = renderMore("en", {
      canStart: false,
      readinessLabel: REGISTRATION_NEEDED,
      deviceRegistrationFailed: true,
    });
    const registered = renderMore("en", {
      canStart: true,
      readinessLabel: "auth ok - device online",
      deviceRegistrationFailed: false,
    });

    expect(failed.find((node) => node.testID === NOTICE_ID)).toBeDefined();
    expect(registered.find((node) => node.testID === NOTICE_ID)).toBeUndefined();
  });
});
