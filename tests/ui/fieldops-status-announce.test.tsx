// #490: FieldOps stop and POD status messages reach screen readers (WCAG 2.2 SC 4.1.3).
// The stop "Action logged" readback is a polite live region and is announced on iOS,
// the POD capture error is an assertive alert, and the busy spinner has a translated name.
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MobileV2PodScreen } from "../../apps/fieldops/src/mobile-v2-pod-screen";
import { MOBILE_V2_POD_DEFAULT_POLICY } from "../../apps/fieldops/src/mobile-v2-pod-policy";
import { MobileV2StopScreen } from "../../apps/fieldops/src/mobile-v2-stop-screen";
import { MOBILE_V2_PREVIEW_STOP } from "../../apps/fieldops/src/fixtures/mobile-v2-stop-fixtures";
import { MOBILE_V2_THEMES } from "../../apps/fieldops/src/mobile-v2-themes";
import { AR_STRINGS, EN_STRINGS } from "../../apps/fieldops/src/i18n";

const mockSpinnerProps: Array<Record<string, any>> = [];
const mockCamera = { granted: false };
jest.mock("react-native", () => {
  const web = jest.requireActual("react-native-web");
  const react = jest.requireActual("react");
  // Records the props the screen gives its spinner, then renders the real web spinner.
  const ActivityIndicator = (props: Record<string, unknown>) => {
    mockSpinnerProps.push(props);
    return react.createElement(web.ActivityIndicator, props);
  };
  return {
    ...web,
    ActivityIndicator,
    Platform: { ...web.Platform },
    AccessibilityInfo: { ...web.AccessibilityInfo, announceForAccessibility: jest.fn() },
  };
}, { virtual: true });
jest.mock("expo-camera", () => {
  const react = jest.requireActual("react");
  const CameraView = react.forwardRef((_props: unknown, ref: unknown) => {
    react.useImperativeHandle(ref, () => ({ takePictureAsync: async () => ({ base64: "c3ludGhldGlj" }) }));
    return null;
  });
  const permission = () => ({ granted: mockCamera.granted });
  return { CameraView, useCameraPermissions: () => [permission(), async () => permission()] };
}, { virtual: true });
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return { __esModule: true, default: Stub, Circle: Stub, Defs: Stub, G: Stub, Path: Stub, Pattern: Stub, Rect: Stub, Text: Stub };
}, { virtual: true });

const { AccessibilityInfo, Platform } = jest.requireMock("react-native");
const announce = AccessibilityInfo.announceForAccessibility as jest.Mock;
const noop = () => undefined;
const ARABIC = /[؀-ۿ]/;

afterEach(() => {
  Platform.OS = "web";
  mockCamera.granted = false;
  announce.mockClear();
});

function stopScreen(locale: string, readback: { status: string; eventType: string | null; eventCount: number } | null) {
  return (
    <MobileV2StopScreen theme={MOBILE_V2_THEMES.light} stop={MOBILE_V2_PREVIEW_STOP} locale={locale} intentReadback={readback} />
  );
}

function podScreen(locale: string, onCaptureArtifact?: () => Promise<never>) {
  return (
    <MobileV2PodScreen
      theme={MOBILE_V2_THEMES.light}
      policy={{ ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["photo"] }}
      locale={locale}
      failSheetOpen={false}
      onCloseFailSheet={noop}
      onExit={noop}
      onCommit={noop}
      onSubmitFail={noop}
      onCaptureArtifact={onCaptureArtifact}
    />
  );
}

test.each([
  ["en-SA", EN_STRINGS.stop, "1", "synced"],
  ["ar-SA", AR_STRINGS.stop, "١", "تمت المزامنة"],
])("the stop action readback is a polite live region, announced on iOS when it appears (%s)", (locale, strings, count, label) => {
  Platform.OS = "ios";
  const view = render(stopScreen(locale, null));
  expect(announce).not.toHaveBeenCalled();

  view.rerender(stopScreen(locale, { status: "synced", eventType: null, eventCount: 1 }));
  const text = strings.actionLoggedOne.replace("{status}", label).replace("{count}", count);
  expect(screen.getByText(text)).toHaveAttribute("aria-live", "polite");
  expect(announce).toHaveBeenCalledTimes(1);
  expect(announce).toHaveBeenCalledWith(text);
});

test("on Android the stop readback relies on its live region and makes no extra announcement", () => {
  Platform.OS = "android";
  render(stopScreen("en-SA", { status: "synced", eventType: null, eventCount: 2 }));
  const text = EN_STRINGS.stop.actionLoggedOther.replace("{status}", "synced").replace("{count}", "2");
  expect(screen.getByText(text)).toHaveAttribute("aria-live", "polite");
  expect(announce).not.toHaveBeenCalled();
});

test.each([
  ["en-SA", EN_STRINGS.pod],
  ["ar-SA", AR_STRINGS.pod],
])("the POD capture error is an assertive alert (%s)", async (locale, strings) => {
  render(podScreen(locale));
  fireEvent.click(screen.getByRole("button", { name: strings.capturePhotoA11y }));
  const error = await screen.findByText(strings.cameraPermissionRequired);
  expect(error).toHaveAttribute("role", "alert");
  expect(error).toHaveAttribute("aria-live", "assertive");
});

test.each([
  ["en-SA", EN_STRINGS.pod],
  ["ar-SA", AR_STRINGS.pod],
])("the POD busy spinner has a translated name and a busy state (%s)", async (locale, strings) => {
  mockCamera.granted = true;
  render(podScreen(locale, () => new Promise<never>(noop)));
  fireEvent.click(screen.getByRole("button", { name: strings.capturePhotoA11y }));
  const capture = await screen.findByRole("button", { name: strings.captureEvidence });
  mockSpinnerProps.length = 0;
  await act(async () => {
    fireEvent.click(capture);
  });

  await waitFor(() => expect(mockSpinnerProps.length).toBeGreaterThan(0));
  const spinner = mockSpinnerProps[mockSpinnerProps.length - 1];
  expect(spinner).toMatchObject({ accessibilityLabel: strings.registering, accessibilityState: { busy: true } });
  if (locale === "ar-SA") expect(spinner.accessibilityLabel).toMatch(ARABIC);
});
