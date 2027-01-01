// The last part of a delivery: the parcels, the cash, and the confirmation.
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MobileV2DeliveredScreen } from "../../apps/fieldops/src/mobile-v2-delivered-screen";
import { MobileV2PodScreen } from "../../apps/fieldops/src/mobile-v2-pod-screen";
import { MOBILE_V2_POD_DEFAULT_POLICY } from "../../apps/fieldops/src/mobile-v2-pod-policy";
import { MOBILE_V2_THEMES } from "../../apps/fieldops/src/mobile-v2-themes";
import { AR_STRINGS, EN_STRINGS } from "../../apps/fieldops/src/i18n";

jest.mock("../../apps/fieldops/src/mobile-v2-icon", () => ({
  FxIcon: ({ name }: { name: string }) => <span data-testid={`icon-${name}`} />,
}));
let mockScan: ((result: { data: string }) => void) | undefined;
jest.mock("react-native", () => jest.requireActual("react-native-web"), { virtual: true });
jest.mock("expo-camera", () => ({
  CameraView: (props: { onBarcodeScanned?: (result: { data: string }) => void }) => {
    mockScan = props.onBarcodeScanned;
    return null;
  },
  useCameraPermissions: () => [{ granted: true }, jest.fn()],
}), { virtual: true });
jest.mock("react-native-svg", () => {
  const Stub = () => null;
  return { __esModule: true, default: Stub, Path: Stub, Circle: Stub, Rect: Stub };
}, { virtual: true });

const pod = EN_STRINGS.pod;
const noop = () => undefined;
const modes = [
  { value: "named_recipient", label: "Named Recipient", isDefault: true as const, metadata: {} },
  { value: "locker", label: "Blue locker", metadata: {} },
];

function screenFor(props: Partial<React.ComponentProps<typeof MobileV2PodScreen>>) {
  return (
    <MobileV2PodScreen
      theme={MOBILE_V2_THEMES.hivis}
      policy={{ ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["scan"] }}
      scanExpectedCodes={["PCL-1", "PCL-2"]}
      handoverModes={modes}
      failSheetOpen={false}
      onCloseFailSheet={noop}
      onExit={noop}
      onCommit={noop}
      onSubmitFail={noop}
      {...props}
    />
  );
}

test("the camera marks a parcel of this stop, names a foreign one, and part of the stop can be delivered", async () => {
  const onCommit = jest.fn();
  render(screenFor({ onCommit }));
  expect(screen.queryByRole("button", { name: pod.commitPartial })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: pod.scanMoreZero }));
  await screen.findByRole("button", { name: pod.stopScanning });

  React.act(() => mockScan?.({ data: "OTHER-9" }));
  expect(screen.getByText(/OTHER-9.* is not for this stop/)).toBeInTheDocument();
  expect(screen.getByText("0 of 2 scanned")).toBeInTheDocument();
  React.act(() => mockScan?.({ data: "PCL-2" }));
  expect(screen.queryByText(/is not for this stop/)).toBeNull();
  expect(screen.getByText("1 of 2 scanned")).toBeInTheDocument();
  // The same label held in view does not undo itself.
  React.act(() => mockScan?.({ data: "PCL-2" }));
  expect(screen.getByText("1 of 2 scanned")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: pod.commitPartial }));
  expect(onCommit.mock.calls[0][0]).toMatchObject({ outcome: "partial", scanCodes: ["PCL-2"], handoverMode: "named_recipient" });
});

test("shipped handover labels use the app's words and a tenant's own label is shown as written", () => {
  render(screenFor({ locale: "ar-SA" }));
  expect(screen.getByText(AR_STRINGS.pod.modeRecipient)).toBeInTheDocument();
  fireEvent.click(screen.getByTestId("mobile-v2-pod-handover"));
  expect(screen.getByRole("radio", { name: "Blue locker" })).toBeInTheDocument();
});

test("a typed cash amount below the amount due cannot be used", () => {
  const onCommit = jest.fn();
  render(screenFor({
    policy: { ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["cod"] }, hasCod: true, codAmount: 320, codCurrency: "SAR", onCommit,
  }));
  fireEvent.click(screen.getByRole("button", { name: pod.editAmount }));
  const type = (digits: string) => [...digits].forEach((digit) =>
    fireEvent.click(screen.getByRole("button", { name: EN_STRINGS.fxControls.enterDigit.replace("{digit}", digit) })));
  type("30");
  expect(screen.getByRole("button", { name: pod.amountTooLow })).toHaveAttribute("aria-disabled", "true");
  type("5");
  fireEvent.click(screen.getByRole("button", { name: pod.amountTooLow }));
  type("0");
  fireEvent.click(screen.getByRole("button", { name: /^Use / }));
  fireEvent.click(screen.getByRole("button", { name: pod.commit }));
  expect(onCommit.mock.calls[0][0]).toMatchObject({ codTenderedAmount: 3050 });
});

test("the fail view keeps Save off until the reason has its note", () => {
  const onSubmitFail = jest.fn();
  render(screenFor({ failSheetOpen: true, onSubmitFail }));
  fireEvent.click(screen.getByRole("radio", { name: pod.reasonRecipientUnavailable }));
  const save = () => screen.getByRole("button", { name: pod.submitFail.replace("{reason}", pod.reasonRecipientUnavailable) });
  fireEvent.click(save());
  expect(onSubmitFail).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: pod.quickCalledTwice }));
  fireEvent.click(save());
  expect(onSubmitFail.mock.calls[0]).toEqual([
    expect.objectContaining({ code: "recipient_unavailable" }),
    { note: pod.quickCalledTwice, photoCaptured: false, escalateAcknowledged: false, artifactIds: [] },
  ]);
});

const receipt = { customer: "Test Recipient", time: "11:34 AM", parcels: 2, parcelsExpected: null, cash: "320 SAR", proofStatus: "confirmed" as const };

test("the confirmation says where the proof is and leads to the next stop", () => {
  const onGoToNext = jest.fn();
  const base = { theme: MOBILE_V2_THEMES.hivis, strings: EN_STRINGS, locale: "en-SA", onGoToNext, onBackToTasks: noop };
  const next = { seq: 4, customer: "Test Pharmacy", address: "Test Tower" };
  const view = render(<MobileV2DeliveredScreen {...base} receipt={receipt} next={next} />);
  expect(screen.getByText(EN_STRINGS.delivered.title)).toBeInTheDocument();
  expect(screen.getByText(EN_STRINGS.delivered.proofSaved)).toBeInTheDocument();
  expect(screen.getByTestId("icon-cloud-check")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Go to stop 4" }));
  expect(onGoToNext).toHaveBeenCalledTimes(1);

  view.rerender(<MobileV2DeliveredScreen {...base} receipt={{ ...receipt, parcels: 1, parcelsExpected: 2, proofStatus: "queued" }} next={null} />);
  expect(screen.getByText(EN_STRINGS.delivered.partialTitle)).toBeInTheDocument();
  expect(screen.getByText("Parcels: 1 of 2")).toBeInTheDocument();
  expect(screen.getByText(EN_STRINGS.delivered.waitingToSend)).toBeInTheDocument();
  expect(screen.getByTestId("icon-wifi-off")).toBeInTheDocument();
  expect(screen.queryByText(EN_STRINGS.delivered.proofSaved)).toBeNull();
  expect(screen.queryByRole("button", { name: /Go to stop/ })).toBeNull();
});

test.each([
  ["en-SA", EN_STRINGS, null],
  ["ar-SA", AR_STRINGS, 3],
] as const)("deferred proof in %s shows pending sync without claiming success or asking to reconnect", (locale, strings, parcelsExpected) => {
  const copy = strings.delivered;
  render(<MobileV2DeliveredScreen
    theme={MOBILE_V2_THEMES.hivis} strings={strings} locale={locale}
    receipt={{ ...receipt, proofStatus: "deferred", parcelsExpected }} next={null}
    onGoToNext={noop} onBackToTasks={noop}
  />);
  expect(screen.getByText(parcelsExpected === null ? copy.pendingTitle : copy.partialPendingTitle)).toBeInTheDocument();
  expect(screen.getByText(strings.outbox.savedLocally)).toBeInTheDocument();
  expect(screen.getByTestId("icon-clock")).toBeInTheDocument();
  expect(screen.getByTestId("icon-cloud-up")).toBeInTheDocument();
  for (const icon of ["wifi-off", "cloud-check", "check"]) expect(screen.queryByTestId(`icon-${icon}`)).toBeNull();
  for (const label of [copy.title, copy.partialTitle, copy.waitingToSend, copy.proofSaved]) expect(screen.queryByText(label)).toBeNull();
});
