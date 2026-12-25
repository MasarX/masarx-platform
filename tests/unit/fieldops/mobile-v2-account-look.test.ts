/** @jest-environment jsdom */
// The redesigned money and start-of-day screens: note counting, settlement filter, progress lines.
import * as React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { MobileV2CashDropScreen } from "../../../apps/fieldops/src/mobile-v2-cash-drop-screen";
import { MobileV2CleaningScreen } from "../../../apps/fieldops/src/mobile-v2-cleaning-screen";
import { MobileV2KycVehiclePhotosScreen } from "../../../apps/fieldops/src/mobile-v2-kyc-vehicle-photos-screen";
import { MobileV2PreShiftGateScreen } from "../../../apps/fieldops/src/mobile-v2-pre-shift-gate-screen";
import { MobileV2SettlementsScreen, type MobileV2SettlementLedgerRow } from "../../../apps/fieldops/src/mobile-v2-settlements-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock(require.resolve("expo-camera", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")] }), () => ({
  CameraView: () => null,
  useCameraPermissions: () => [null, jest.fn()],
}));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});

const theme = MOBILE_V2_THEMES.light;
const button = (name: string | RegExp) => screen.getByRole("button", { name });

afterEach(cleanup);

test("counting notes sets the counted total, and typing a total clears the note counts", () => {
  const onCountedChange = jest.fn();
  function Drop() {
    const [counted, setCounted] = React.useState<number | null>(null);
    return React.createElement(MobileV2CashDropScreen, {
      theme, locale: "en", currency: "SAR", expectedSar: 300, countedSar: counted, supervisorName: "", safeLocation: "",
      onCountedChange: (next: number) => { onCountedChange(next); setCounted(next); },
      onSupervisorChange: jest.fn(), onSubmit: jest.fn(),
    });
  }
  render(React.createElement(Drop));
  const add = (note: string) => button(`Add one \u2068${note} SAR\u2069 note`);
  fireEvent.click(add("100"));
  fireEvent.click(add("100"));
  fireEvent.click(add("50"));
  expect(onCountedChange).toHaveBeenLastCalledWith(250);
  expect(screen.getByText("Short \u206850 SAR\u2069")).toBeTruthy();
  fireEvent.click(button("Remove one \u206850 SAR\u2069 note"));
  expect(onCountedChange).toHaveBeenLastCalledWith(200);

  fireEvent.change(screen.getByLabelText("Counted"), { target: { value: "300" } });
  expect(onCountedChange).toHaveBeenLastCalledWith(300);
  expect(screen.getByText("Matches")).toBeTruthy();
  fireEvent.click(add("10"));
  expect(onCountedChange).toHaveBeenLastCalledWith(10);
});

test("the settlements filter counts and shows open and closed settlements", () => {
  const row = (id: string, title: string, status: string): MobileV2SettlementLedgerRow => ({
    id, title, status, kind: "cod", scopeType: "driver_shift", expectedAmount: 10, collectedAmount: 10, remittedAmount: 4,
    varianceAmount: 0, currency: "SAR", windowLabel: "Today", updatedAt: null,
  });
  render(React.createElement(MobileV2SettlementsScreen, {
    theme, locale: "en",
    data: {
      settlements: [row("s1", "First", "open"), row("s2", "Second", "posted"), row("s3", "Third", "locked")],
      summary: { count: 3, expectedAmount: 30, collectedAmount: 30, remittedAmount: 12, varianceAmount: 0, currency: "SAR" },
      readback: { source: "test", count: 3, resolvedAt: null },
    },
  }));
  expect(screen.getByText("18 SAR")).toBeTruthy();
  expect(button("All 3")).toBeTruthy();
  fireEvent.click(button("Closed 1"));
  expect([screen.queryByText("First"), screen.queryByText("Third")]).toEqual([null, null]);
  expect(screen.getByText("Second")).toBeTruthy();
  fireEvent.click(button("Open 2"));
  expect(screen.queryByText("Second")).toBeNull();
  expect(screen.getByText("First")).toBeTruthy();
});

test.each([[true, "4 of 6 done", "2 checks left"], [false, null, "2 checks left"]] as const)(
  "the start-of-day gate counts finished checks only when the total is known (%s)",
  (known, done, left) => {
    const blocker = (id: "photos" | "kyc") => ({
      id, icon: "camera" as const, title: id, sub: "Needed", cta: "Open", severity: "high" as const, route: id,
    });
    render(React.createElement(MobileV2PreShiftGateScreen, {
      theme, locale: "en", shiftId: "S", stopCount: 3, blockers: [blocker("photos"), blocker("kyc")],
      cadence: { photoCadenceDays: 1, cleaningCadenceLabel: "every shift", healthAttestation: true },
      healthOk: true, checkTotal: known ? 6 : undefined,
      onToggleHealth: jest.fn(), onOpenBlocker: jest.fn(), onStart: jest.fn(),
    } as React.ComponentProps<typeof MobileV2PreShiftGateScreen>));
    expect(screen.queryByText(/of \d+ done/)?.textContent ?? null).toBe(done);
    expect(screen.getAllByText(left).length).toBeGreaterThan(0);
  },
);

test("the photos footer takes the next missing angle, then saves", () => {
  const angles = ["front", "rear"].map((id) => ({ id, label: id, hint: "Plate visible" }));
  const onSnap = jest.fn();
  const onSubmit = jest.fn();
  const photos = (capturedAngleIds: string[]) => React.createElement(MobileV2KycVehiclePhotosScreen, {
    theme, locale: "en", angles, capturedAngleIds, onSnap, onSubmit,
  } as React.ComponentProps<typeof MobileV2KycVehiclePhotosScreen>);
  const view = render(photos(["front"]));
  fireEvent.click(button("Take photo: rear"));
  expect(onSnap).toHaveBeenCalledWith("rear");
  expect(onSubmit).not.toHaveBeenCalled();
  view.rerender(photos(["front", "rear"]));
  fireEvent.click(button("Submit photos and continue"));
  expect(onSubmit).toHaveBeenCalledTimes(1);
});

test("the cleaning footer asks for the photo last, then saves", () => {
  const onCapturePhoto = jest.fn();
  const onSubmit = jest.fn();
  const cleaning = (photoCaptured: boolean) => React.createElement(MobileV2CleaningScreen, {
    theme, locale: "en", items: [{ id: "cabin", label: "Cabin", sub: "Seats" }], checkedIds: ["cabin"], photoCaptured,
    onToggleItem: jest.fn(), onCapturePhoto, onSubmit,
  } as React.ComponentProps<typeof MobileV2CleaningScreen>);
  const view = render(cleaning(false));
  fireEvent.click(button("Add the photo to finish"));
  expect(onSubmit).not.toHaveBeenCalled();
  view.rerender(cleaning(true));
  fireEvent.click(button("Save and finish"));
  expect(onSubmit).toHaveBeenCalledTimes(1);
});
