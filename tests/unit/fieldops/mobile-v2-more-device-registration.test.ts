/** @jest-environment jsdom */

import { dirname } from "node:path";
import * as React from "react";
import { render, waitFor } from "@testing-library/react";

import { getStrings, resolveLocaleCode } from "../../../apps/fieldops/src/i18n";
import {
  MOBILE_V2_DEVICE_INSTALL_ID_STORAGE_KEY,
} from "../../../apps/fieldops/src/mobile-v2-driver-shift";
import type { MobileV2DriverShiftPanel } from "../../../apps/fieldops/src/mobile-v2-more-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

const previewModule = "../../../apps/fieldops/src/mobile-v2-preview-screen";

type RegistrationSnapshot = {
  readonly deviceId: string | null;
  readonly driverShift: MobileV2DriverShiftPanel;
};

const mockRegistrationSnapshot = jest.fn<void, [RegistrationSnapshot]>();
const mockStorage = {
  getItem: async (key: string) => key === MOBILE_V2_DEVICE_INSTALL_ID_STORAGE_KEY ? "test-install" : null,
  setItem: jest.fn().mockResolvedValue(undefined),
};

const mockNative = () => ({
  Platform: { OS: "android", Version: 35 },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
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
  const paths = [dirname(require.resolve(previewModule))];
  for (const name of ["expo-camera", "expo-device", "expo-location", "expo-status-bar", "react-native-svg"]) {
    jest.doMock(require.resolve(name, { paths }), () => ({}));
  }
  jest.doMock("expo-constants", () => ({ __esModule: true, default: {} }));
  jest.doMock("expo-crypto", () => ({
    CryptoDigestAlgorithm: { SHA256: "SHA-256" },
    digestStringAsync: jest.fn().mockResolvedValue("a".repeat(64)),
  }));
  jest.doMock("expo-network", () => ({
    getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }),
    addNetworkStateListener: () => ({ remove: jest.fn() }),
  }));
  jest.doMock("react-native-safe-area-context", () => ({
    SafeAreaProvider: ({ children }: React.PropsWithChildren) => children,
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-background-location", () => ({
    stopBackgroundLocationTracking: jest.fn(),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-crash-reporting", () => ({
    setMobileCrashReportingUser: jest.fn(),
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-storage", () => ({
    createFieldOpsStorage: () => mockStorage,
  }));
  jest.doMock("../../../apps/fieldops/src/mobile-v2-theme-context", () => ({
    // The native shell body reads the display locale from the theme it runs inside.
    useMobileV2Theme: () => ({ locale: "en-SA" }),
    MobileV2ThemeProvider: function CaptureNativeRegistration({ children }: React.PropsWithChildren) {
      // Read the native shell body's output without mounting its unrelated screens.
      const body = React.Children.toArray(children).at(-1);
      if (!React.isValidElement(body) || typeof body.type !== "function") {
        throw new Error("Expected the native shell body");
      }
      const renderBody = body.type as (props: unknown) => React.ReactElement<RegistrationSnapshot>;
      mockRegistrationSnapshot(renderBody(body.props).props);
      return null;
    },
  }));
});

type NodeProps = { readonly children?: React.ReactNode; readonly testID?: string };

function collectProps(node: React.ReactNode): NodeProps[] {
  if (Array.isArray(node)) return node.flatMap(collectProps);
  if (!React.isValidElement<NodeProps>(node)) return [];
  // The account kit's rows are read as drawn.
  if (typeof node.type === "function" && /^Ak[A-Z]/.test(node.type.name)) return collectProps((node.type as (props: unknown) => React.ReactNode)(node.props));
  return [node.props, ...collectProps(node.props.children)];
}

const NOTICE_ID = "mobile-v2-more-device-registration-refusal";
const START_SHIFT_ID = "mobile-v2-start-driver-shift";
const REGISTRATION_NEEDED = "connect online and register device";

function renderMore(
  locale: string,
  shift: Pick<MobileV2DriverShiftPanel, "canStart" | "readinessLabel" | "deviceRegistrationFailed">,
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
  ])("shows the %s refusal beside pre-shift blockers and keeps Start shift disabled", async (locale, direction, copy) => {
    const { MobileV2NativeShell } =
      require(previewModule) as typeof import("../../../apps/fieldops/src/mobile-v2-preview-screen");
    mockRegistrationSnapshot.mockClear();
    mockStorage.setItem.mockClear();
    const rpc = jest.fn()
      .mockResolvedValueOnce({ data: [], error: null })
      .mockResolvedValueOnce({ data: null, error: { message: "Device registration refused" } });

    render(React.createElement(MobileV2NativeShell, {
      timeZone: null,
      supabase: { rpc } as React.ComponentProps<typeof MobileV2NativeShell>["supabase"],
      localStores: {
        outboxStore: { clear: jest.fn() },
        cacheStore: { clear: jest.fn() },
        appQueryClient: { clear: jest.fn() },
      },
    }));
    const registration = await waitFor(() => {
      const latest = mockRegistrationSnapshot.mock.lastCall?.[0];
      if (!latest?.driverShift.deviceRegistrationFailed) throw new Error("Expected a device registration refusal");
      return latest;
    });
    expect(rpc.mock.calls.map(([name]) => name)).toEqual([
      "resolve_mobile_attestation_policy",
      "register_user_device_v1",
    ]);
    expect(mockStorage.setItem).not.toHaveBeenCalled();
    expect(registration.deviceId).toBeNull();

    const readinessLabel = locale === "en"
      ? "Complete documents, vehicle, photos, cleaning, and pre-shift clearance before starting shift"
      : "أكمل المستندات والمركبة والصور والتنظيف وتصريح ما قبل الوردية قبل بدء الوردية";
    const nodes = renderMore(locale, {
      ...registration.driverShift,
      readinessLabel,
    });

    const readinessText = nodes
      .map(({ children }) => React.Children.toArray(children).join(""))
      .find((text) => text.includes(readinessLabel));
    const template = getStrings(resolveLocaleCode(locale)).more.readiness;
    expect(readinessText).toBe(template.replace("{status}", () => readinessLabel));
    if (locale === "en") {
      expect(readinessText).toBe(`${readinessLabel}`);
    } else {
      expect(readinessText).not.toContain("Readiness");
      expect(readinessText).not.toContain("Driver shift did not confirm the open session");
    }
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
