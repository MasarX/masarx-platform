// #1030: a first run offline with no stored handover-mode list tells the
// driver to connect once, keeps the reload as the recovery, and blocks the
// delivery commit.
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MobileV2PodScreen } from "../../apps/fieldops/src/mobile-v2-pod-screen";
import { MOBILE_V2_POD_DEFAULT_POLICY } from "../../apps/fieldops/src/mobile-v2-pod-policy";
import type { MobileV2PodCapturedArtifact } from "../../apps/fieldops/src/mobile-v2-pod-artifacts";
import { MOBILE_V2_THEMES } from "../../apps/fieldops/src/mobile-v2-themes";
import { AR_STRINGS, EN_STRINGS } from "../../apps/fieldops/src/i18n";

jest.mock("react-native", () => jest.requireActual("react-native-web"), { virtual: true });
jest.mock("expo-camera", () => ({ CameraView: () => null, useCameraPermissions: () => [null, jest.fn()] }), { virtual: true });
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return { __esModule: true, default: Stub, Path: Stub, Circle: Stub, Rect: Stub };
}, { virtual: true });

const photo: MobileV2PodCapturedArtifact = {
  artifactId: "00000000-0000-4000-8000-000000001033", kind: "photo", method: "photo", capturedAt: "2026-01-01T00:00:00.000Z",
};
const noop = () => undefined;

test.each([
  ["en-SA", EN_STRINGS.pod],
  ["ar-SA", AR_STRINGS.pod],
])("offline with no stored mode list asks the driver to connect once and blocks the commit (%s)", (locale, strings) => {
  expect(strings.handoverOffline).toEqual(expect.any(String));
  expect(strings.handoverOffline).not.toBe(strings.handoverUnavailable);
  const onCommit = jest.fn();
  const onRetry = jest.fn();
  render(
    <MobileV2PodScreen
      theme={MOBILE_V2_THEMES.light}
      policy={{ ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["photo"] }}
      locale={locale}
      contextKey="stop-synthetic-1030"
      initialArtifacts={[photo]}
      handoverModes={[]}
      handoverModesFailed
      handoverModesOffline
      onRetryHandoverModes={onRetry}
      failSheetOpen={false}
      onCloseFailSheet={noop}
      onExit={noop}
      onCommit={onCommit}
      onSubmitFail={noop}
    />,
  );

  expect(screen.getByText(strings.handoverOffline)).toBeInTheDocument();
  expect(screen.queryByText(strings.handoverUnavailable)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: strings.handoverRetry }));
  expect(onRetry).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: strings.commit }));
  expect(onCommit).not.toHaveBeenCalled();
});

test("the offline message is translated", () => {
  expect(AR_STRINGS.pod.handoverOffline).not.toBe(EN_STRINGS.pod.handoverOffline);
});
