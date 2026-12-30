// #984: the V2 POD wizard offers the delivery handover modes, adds the
// signature step a mode requires, blocks the commit until that signature is
// registered, and commits the chosen mode with the signature artifact id.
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

const modes = [
  { value: "named_recipient", label: "Synthetic named recipient", isDefault: true as const, metadata: { requires_signature: false } },
  { value: "front_desk", label: "Synthetic front desk", description: "Synthetic desk handover", metadata: { requires_signature: true } },
];
const photo: MobileV2PodCapturedArtifact = {
  artifactId: "00000000-0000-4000-8000-000000000001", kind: "photo", method: "photo", capturedAt: "2026-01-01T00:00:00.000Z",
};
const signature: MobileV2PodCapturedArtifact = {
  artifactId: "00000000-0000-4000-8000-000000000002", kind: "signature", method: "sig", capturedAt: "2026-01-01T00:00:01.000Z",
};
const noop = () => undefined;

function pod(onCommit: jest.Mock, locale: string, artifacts: ReadonlyArray<MobileV2PodCapturedArtifact>) {
  return (
    <MobileV2PodScreen
      theme={MOBILE_V2_THEMES.light}
      policy={{ ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["photo"] }}
      locale={locale}
      contextKey="stop-synthetic-1"
      handoverModes={modes}
      initialArtifacts={artifacts}
      failSheetOpen={false}
      onCloseFailSheet={noop}
      onExit={noop}
      onCommit={onCommit}
      onSubmitFail={noop}
    />
  );
}

test.each([
  ["en-SA", EN_STRINGS.pod],
  ["ar-SA", AR_STRINGS.pod],
])("a mode that needs no signature commits with the default mode and no signature (%s)", (locale, strings) => {
  const onCommit = jest.fn();
  render(pod(onCommit, locale, [photo]));
  fireEvent.click(screen.getByTestId("mobile-v2-pod-handover"));
  expect(screen.getByRole("radio", { name: modes[0].label })).toHaveAttribute("aria-label", modes[0].label);
  expect(screen.getByRole("radio", { name: `${modes[1].label}, ${modes[1].description}` }))
    .toHaveAttribute("aria-label", `${modes[1].label}, ${modes[1].description}`);
  expect(screen.getByText(strings.handoverRequires.replace("{list}", strings.methodPhoto))).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: strings.handoverUse }));

  fireEvent.click(screen.getByRole("button", { name: strings.commit }));
  expect(onCommit).toHaveBeenCalledTimes(1);
  expect(onCommit.mock.calls[0][0]).toMatchObject({
    methods: ["photo"],
    handoverMode: "named_recipient",
    signatureArtifactId: null,
  });
});

test("a signature-required mode adds the signature step and blocks the commit until it is registered", () => {
  const strings = EN_STRINGS.pod;
  const onCommit = jest.fn();
  const view = render(pod(onCommit, "en-SA", [photo]));

  fireEvent.click(screen.getByTestId("mobile-v2-pod-handover"));
  fireEvent.click(screen.getByRole("radio", { name: `${modes[1].label}, ${modes[1].description}` }));
  expect(screen.getByText(strings.handoverRequires.replace("{list}", `${strings.methodPhoto}, ${strings.methodSig}`)))
    .toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: EN_STRINGS.pod.handoverUse }));
  fireEvent.click(screen.getByRole("button", { name: strings.captureContinue.replace("{step}", strings.methodSig) }));

  fireEvent.click(screen.getByRole("button", { name: strings.commit }));
  expect(onCommit).not.toHaveBeenCalled();
  expect(screen.getAllByText(strings.gateFinal.replace("{list}", strings.methodSig)).length).toBeGreaterThan(0);

  view.rerender(pod(onCommit, "en-SA", [photo, signature]));
  fireEvent.click(screen.getByRole("button", { name: strings.commit }));
  expect(onCommit).toHaveBeenCalledTimes(1);
  expect(onCommit.mock.calls[0][0]).toMatchObject({
    methods: ["photo", "sig"],
    handoverMode: "front_desk",
    signatureArtifactId: signature.artifactId,
  });
});

test("a failed mode list explains itself, offers a reload and blocks the commit", () => {
  const strings = EN_STRINGS.pod;
  const onCommit = jest.fn();
  const onRetry = jest.fn();
  render(
    <MobileV2PodScreen
      theme={MOBILE_V2_THEMES.light}
      policy={{ ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["photo"] }}
      onRetryHandoverModes={onRetry}
      initialArtifacts={[photo]}
      failSheetOpen={false}
      onCloseFailSheet={noop}
      onExit={noop}
      onCommit={onCommit}
      onSubmitFail={noop}
    />,
  );
  expect(screen.getByText(strings.handoverUnavailable)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: strings.handoverRetry }));
  expect(onRetry).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: strings.commit }));
  expect(onCommit).not.toHaveBeenCalled();
});
