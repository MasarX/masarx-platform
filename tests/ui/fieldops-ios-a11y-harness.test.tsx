/** @jest-environment jsdom */
// #1277: verifies that MobileIosA11yHarness mounts all 10 alert scenarios with their
// expected testIDs, visible alert copy, and iOS AccessibilityInfo announcements.
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

import { EN_STRINGS } from "../../apps/fieldops/src/i18n";
import {
  FIELDOPS_IOS_A11Y_SCENARIOS,
  MobileIosA11yHarness,
  isFieldOpsIosA11yHarnessEnabled,
} from "../../apps/fieldops/src/mobile-ios-a11y-harness";

jest.mock("react-native", () => {
  const web = jest.requireActual("react-native-web");
  return {
    ...web,
    Platform: { ...web.Platform },
    BackHandler: web.BackHandler ?? {
      addEventListener: () => ({ remove: () => undefined }),
    },
    AccessibilityInfo: {
      ...web.AccessibilityInfo,
      announceForAccessibility: jest.fn(),
      isReduceMotionEnabled: jest.fn(async () => true),
      addEventListener: jest.fn(() => ({ remove: () => undefined })),
    },
  };
}, { virtual: true });
jest.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children,
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}), { virtual: true });
jest.mock("expo-camera", () => ({
  CameraView: () => null,
  useCameraPermissions: () => [{ granted: false }, async () => ({ granted: false })],
}), { virtual: true });
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return {
    __esModule: true,
    default: Stub,
    Circle: Stub,
    Defs: Stub,
    G: Stub,
    Path: Stub,
    Pattern: Stub,
    Rect: Stub,
    Text: Stub,
  };
}, { virtual: true });

const { AccessibilityInfo, Platform } = jest.requireMock("react-native");
const announce = AccessibilityInfo.announceForAccessibility as jest.Mock;

describe("MobileIosA11yHarness (#1277)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.EXPO_PUBLIC_FIELDOPS_IOS_A11Y_HARNESS;
    delete process.env.EAS_BUILD;
    delete process.env.FIELDOPS_BUILD_PROFILE;
    Platform.OS = "web";
    announce.mockClear();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  test("only enables the harness on iOS when EXPO_PUBLIC_FIELDOPS_IOS_A11Y_HARNESS=1 outside EAS/profile builds", () => {
    expect(isFieldOpsIosA11yHarnessEnabled()).toBe(false);

    process.env.EXPO_PUBLIC_FIELDOPS_IOS_A11Y_HARNESS = "1";
    Platform.OS = "web";
    expect(isFieldOpsIosA11yHarnessEnabled()).toBe(false);

    Platform.OS = "android";
    expect(isFieldOpsIosA11yHarnessEnabled()).toBe(false);

    Platform.OS = "ios";
    expect(isFieldOpsIosA11yHarnessEnabled()).toBe(true);

    process.env.EAS_BUILD = "true";
    expect(isFieldOpsIosA11yHarnessEnabled()).toBe(false);
    delete process.env.EAS_BUILD;

    process.env.FIELDOPS_BUILD_PROFILE = "production";
    expect(isFieldOpsIosA11yHarnessEnabled()).toBe(false);
  });

  test("renders and announces every #1277 alert scenario in order", async () => {
    Platform.OS = "ios";
    render(<MobileIosA11yHarness />);

    const getLogText = () =>
      screen.getByTestId("fieldops-ios-a11y-announcement-log").getAttribute("aria-valuetext") ?? "";
    const advanceTo = (expectedScenario: string) => {
      fireEvent.click(screen.getByTestId("fieldops-ios-a11y-next"));
      expect(screen.getByTestId("fieldops-ios-a11y-scenario")).toHaveTextContent(expectedScenario);
    };

    expect(FIELDOPS_IOS_A11Y_SCENARIOS).toHaveLength(10);

    // 1. status_errors
    expect(screen.getByTestId("fieldops-ios-a11y-scenario")).toHaveTextContent("status_errors");
    expect(screen.getByTestId("fieldops-ios-a11y-composer-error")).toHaveTextContent(
      EN_STRINGS.actionAccessibility.requiredInput,
    );
    expect(screen.getByTestId("fieldops-ios-a11y-route-load-error")).toHaveTextContent(
      EN_STRINGS.routeLoad.queueFailed,
    );
    expect(announce).toHaveBeenCalledWith(EN_STRINGS.actionAccessibility.requiredInput);
    expect(announce).toHaveBeenCalledWith(EN_STRINGS.routeLoad.queueFailed);
    expect(getLogText()).toContain(EN_STRINGS.actionAccessibility.requiredInput);
    expect(getLogText()).toContain(EN_STRINGS.routeLoad.queueFailed);

    // 2. toast_warning
    advanceTo("toast_warning");
    expect(screen.getByRole("alert")).toHaveTextContent(EN_STRINGS.stopScan.notConfirmed);
    expect(announce).toHaveBeenCalledWith(EN_STRINGS.stopScan.notConfirmed);
    expect(getLogText()).toContain(EN_STRINGS.stopScan.notConfirmed);

    // 3. toast_danger
    advanceTo("toast_danger");
    expect(screen.getByRole("alert")).toHaveTextContent(EN_STRINGS.liveReads.stopLoadFailed);
    expect(announce).toHaveBeenCalledWith(EN_STRINGS.liveReads.stopLoadFailed);
    expect(getLogText()).toContain(EN_STRINGS.liveReads.stopLoadFailed);

    // 4. sync_banner
    advanceTo("sync_banner");
    const syncBannerText = EN_STRINGS.shell.pendingOffline.replace("{count}", "2");
    expect(screen.getByRole("button", { name: syncBannerText })).toBeTruthy();
    expect(announce).toHaveBeenCalledWith(syncBannerText);
    expect(getLogText()).toContain(syncBannerText);

    // 5. cod_ledger (mixed-currency notice requires codTotals with >1 currency)
    advanceTo("cod_ledger");
    expect(screen.getByTestId("mobile-v2-cod-ledger-mixed-currency-notice")).toHaveTextContent(
      EN_STRINGS.liveReads.codMixedCurrencyHandover,
    );
    expect(announce).toHaveBeenCalledWith(EN_STRINGS.liveReads.codMixedCurrencyHandover);
    expect(getLogText()).toContain(EN_STRINGS.liveReads.codMixedCurrencyHandover);

    // 6. more_device_refusal
    advanceTo("more_device_refusal");
    expect(screen.getByTestId("mobile-v2-more-device-registration-refusal")).toHaveTextContent(
      EN_STRINGS.more.deviceRegistrationFailed,
    );
    expect(announce).toHaveBeenCalledWith(EN_STRINGS.more.deviceRegistrationFailed);
    expect(getLogText()).toContain(EN_STRINGS.more.deviceRegistrationFailed);

    // 7. stop_refresh_error
    advanceTo("stop_refresh_error");
    const stopRefreshAnnouncement = `${EN_STRINGS.liveReads.stopRefreshFailed} ${EN_STRINGS.liveReads.stopLoadFailed}`;
    expect(screen.getByText(EN_STRINGS.liveReads.stopRefreshFailed)).toBeTruthy();
    expect(announce).toHaveBeenCalledWith(stopRefreshAnnouncement);
    expect(getLogText()).toContain(stopRefreshAnnouncement);

    // 8. scan_reasons_error
    advanceTo("scan_reasons_error");
    expect(screen.getByTestId("mobile-v2-stop-scan-reasons-error")).toHaveTextContent(
      EN_STRINGS.stopScan.reasonsUnavailable,
    );
    fireEvent.click(screen.getByTestId("mobile-v2-stop-scan-done"));
    expect(announce).toHaveBeenCalledWith(EN_STRINGS.stopScan.reasonsUnavailable);
    expect(getLogText()).toContain(EN_STRINGS.stopScan.reasonsUnavailable);

    // 9. scan_submit_error
    advanceTo("scan_submit_error");
    expect(screen.getByTestId("mobile-v2-stop-scan-status")).toHaveTextContent(
      EN_STRINGS.stopScan.manualRefused,
    );
    fireEvent.click(screen.getByTestId("mobile-v2-stop-scan-done"));
    expect(announce).toHaveBeenCalledWith(EN_STRINGS.stopScan.manualRefused);
    expect(getLogText()).toContain(EN_STRINGS.stopScan.manualRefused);

    // 10. pod_capture_error
    advanceTo("pod_capture_error");
    fireEvent.click(screen.getByRole("button", { name: EN_STRINGS.pod.capturePhotoA11y }));
    const podError = await screen.findByText(EN_STRINGS.pod.cameraPermissionRequired);
    expect(podError).toHaveAttribute("role", "alert");
    expect(announce).toHaveBeenCalledWith(EN_STRINGS.pod.cameraPermissionRequired);
    expect(getLogText()).toContain(EN_STRINGS.pod.cameraPermissionRequired);

    expect(announce.mock.calls.length).toBeGreaterThanOrEqual(11);
  });
});
