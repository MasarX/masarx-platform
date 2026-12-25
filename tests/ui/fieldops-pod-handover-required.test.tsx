// #996: the server refuses a full or partial delivery of a delivery stop
// without a handover mode, so the V2 POD wizard blocks that commit while the
// mode list is empty or failed and offers the reload. Other stop kinds and the
// failed-delivery path stay unchanged.
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MobileV2PodScreen, type MobileV2PodScreenProps } from "../../apps/fieldops/src/mobile-v2-pod-screen";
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

const modes = [
  { value: "named_recipient", label: "Synthetic named recipient", isDefault: true as const, metadata: { requires_signature: false } },
  { value: "mailroom", label: "Synthetic mailroom", metadata: { requires_signature: false } },
];
const photo: MobileV2PodCapturedArtifact = {
  artifactId: "00000000-0000-4000-8000-000000000001", kind: "photo", method: "photo", capturedAt: "2026-01-01T00:00:00.000Z",
};
const parcels = [
  { id: "synthetic-parcel-1", code: "SYN-PARCEL-1" },
  { id: "synthetic-parcel-2", code: "SYN-PARCEL-2" },
];
const noop = () => undefined;

function pod(props: Partial<MobileV2PodScreenProps>) {
  return (
    <MobileV2PodScreen
      theme={MOBILE_V2_THEMES.light}
      policy={{ ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["photo"] }}
      contextKey="stop-synthetic-1"
      initialArtifacts={[photo]}
      failSheetOpen={false}
      onCloseFailSheet={noop}
      onExit={noop}
      onCommit={noop}
      onSubmitFail={noop}
      {...props}
    />
  );
}

test.each([
  ["en-SA", EN_STRINGS.pod],
  ["ar-SA", AR_STRINGS.pod],
])("an empty mode list blocks a full delivery and offers the reload (%s)", (locale, strings) => {
  const onCommit = jest.fn();
  const onRetry = jest.fn();
  render(pod({ locale, handoverModes: [], onRetryHandoverModes: onRetry, onCommit }));

  expect(screen.getByText(strings.handoverUnavailable)).toBeInTheDocument();
  expect(screen.queryByText(strings.handoverGate)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: strings.handoverRetry }));
  expect(onRetry).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: strings.commit }));
  expect(onCommit).not.toHaveBeenCalled();
});

test("an empty mode list blocks a partial delivery", () => {
  const strings = EN_STRINGS.pod;
  const onCommit = jest.fn();
  render(pod({
    policy: { ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["scan"] },
    scanExpectedParcels: parcels,
    initialArtifacts: [],
    handoverModes: [],
    onRetryHandoverModes: noop,
    onCommit,
  }));

  fireEvent.click(screen.getByRole("button", {
    name: strings.parcelA11y.replace("{index}", "1").replace("{code}", parcels[0].code),
  }));
  expect(screen.getByRole("button", { name: strings.handoverRetry })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: strings.commitPartial }));
  expect(onCommit).not.toHaveBeenCalled();
});

test("after a failed list reloads, the chosen mode commits", () => {
  const strings = EN_STRINGS.pod;
  const onCommit = jest.fn();
  const onRetry = jest.fn();
  const view = render(pod({ handoverModesFailed: true, onRetryHandoverModes: onRetry, onCommit }));

  fireEvent.click(screen.getByRole("button", { name: strings.commit }));
  expect(onCommit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: strings.handoverRetry }));
  expect(onRetry).toHaveBeenCalledTimes(1);

  view.rerender(pod({ handoverModes: modes, onRetryHandoverModes: onRetry, onCommit }));
  expect(screen.queryByText(strings.handoverUnavailable)).toBeNull();
  fireEvent.click(screen.getByTestId("mobile-v2-pod-handover"));
  fireEvent.click(screen.getByRole("radio", { name: modes[1].label }));
  fireEvent.click(screen.getByRole("button", { name: EN_STRINGS.pod.handoverUse }));
  fireEvent.click(screen.getByRole("button", { name: strings.commit }));
  expect(onCommit).toHaveBeenCalledTimes(1);
  expect(onCommit.mock.calls[0][0]).toMatchObject({ outcome: "delivered", methods: ["photo"], handoverMode: "mailroom" });
});

test("a failed delivery still submits while the mode list is unavailable", () => {
  const strings = EN_STRINGS.pod;
  const reason = { ...MOBILE_V2_POD_DEFAULT_POLICY.failReasons[0], note: false, photo: false, escalate: false };
  const onCommit = jest.fn();
  const onSubmitFail = jest.fn();
  render(pod({
    policy: { ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["photo"], failReasons: [reason] },
    handoverModesFailed: true,
    onRetryHandoverModes: noop,
    failSheetOpen: true,
    onCommit,
    onSubmitFail,
  }));

  fireEvent.click(screen.getByRole("radio", { name: strings.reasonRecipientUnavailable }));
  fireEvent.click(screen.getByRole("button", { name: strings.submitFail.replace("{reason}", strings.reasonRecipientUnavailable) }));
  expect(onSubmitFail).toHaveBeenCalledTimes(1);
  expect(onSubmitFail.mock.calls[0][0]).toMatchObject({ code: reason.code });
  expect(onCommit).not.toHaveBeenCalled();
});

test.each(["pickup", "swap", "rto"])("a %s stop commits while the mode list is unavailable", (stopKind) => {
  const strings = EN_STRINGS.pod;
  const onCommit = jest.fn();
  render(pod({ stopKind, handoverModesFailed: true, onRetryHandoverModes: noop, onCommit }));

  expect(screen.queryByText(strings.handoverUnavailable)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: strings.commit }));
  expect(onCommit).toHaveBeenCalledTimes(1);
  expect(onCommit.mock.calls[0][0]).toMatchObject({ outcome: "delivered", handoverMode: null });
});

test("a failed mode list is announced once, by one live region that stays mounted from loading", () => {
  const strings = EN_STRINGS.pod;
  const announcers = () => Array.from(document.querySelectorAll('[aria-live], [role="alert"], [role="status"]'));
  const view = render(pod({ handoverModesLoading: true, onRetryHandoverModes: noop }));
  const loading = announcers().filter((node) => node.textContent === strings.handoverLoading);
  expect(loading).toHaveLength(1);

  view.rerender(pod({ handoverModesFailed: true, onRetryHandoverModes: noop }));
  const failed = announcers().filter((node) => node.textContent?.includes(strings.handoverUnavailable));
  expect(failed).toHaveLength(1);
  expect(failed[0]).toBe(loading[0]);
  expect(failed[0]).toHaveAttribute("aria-live", "polite");
  expect(screen.queryByText(strings.handoverGate)).toBeNull();
  expect(document.querySelector('[role="alert"]')).toBeNull();
});
