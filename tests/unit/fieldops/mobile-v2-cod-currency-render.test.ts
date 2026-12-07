/** @jest-environment jsdom */
import * as React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { MOBILE_V2_PREVIEW_STOP } from "../../../apps/fieldops/src/fixtures/mobile-v2-stop-fixtures";
import { MOBILE_V2_POD_DEFAULT_POLICY } from "../../../apps/fieldops/src/mobile-v2-pod-policy";
import { MobileV2CashDropScreen } from "../../../apps/fieldops/src/mobile-v2-cash-drop-screen";
import { MobileV2CodLedgerScreen, projectMobileV2CodLedgerTotals } from "../../../apps/fieldops/src/mobile-v2-cod-ledger-screen";
import { MobileV2MapScreen } from "../../../apps/fieldops/src/mobile-v2-map-screen";
import { MobileV2RouteScreen, type MobileV2RouteStop } from "../../../apps/fieldops/src/mobile-v2-route-screen";
import { mapFieldopsCashDropEnvelope, parseMobileV2StopDetailEnvelope, projectMobileV2TodaySummary } from "../../../apps/fieldops/src/mobile-v2-rpc-hooks";
import { getStrings, resolveLocaleCode } from "../../../apps/fieldops/src/i18n";
import { MobileV2TasksScreen } from "../../../apps/fieldops/src/mobile-v2-tasks-screen";
import { parseMobileV2Task } from "../../../apps/fieldops/src/mobile-v2-tasks-types";
import { MobileV2TodayScreen } from "../../../apps/fieldops/src/mobile-v2-today-screen";
import { MobileV2PodScreen } from "../../../apps/fieldops/src/mobile-v2-pod-screen";
import { MobileV2StopScreen } from "../../../apps/fieldops/src/mobile-v2-stop-screen";
import { MOBILE_V2_THEMES } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock(require.resolve("expo-camera", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops/src")] }), () => {
  const react = jest.requireActual<typeof React>("react");
  return {
    CameraView: react.forwardRef(function TestCamera(_props, ref) {
      react.useImperativeHandle(ref, () => ({
        takePictureAsync: async () => ({ base64: "dGVzdA==" }),
      }));
      return null;
    }),
    useCameraPermissions: () => [{ granted: true }],
  };
});

const theme = MOBILE_V2_THEMES.hivis;
const noop = () => undefined;

function renderCodStep(locale: string, codCurrency: string | null) {
  return render(React.createElement(MobileV2PodScreen, {
    theme,
    locale,
    policy: { ...MOBILE_V2_POD_DEFAULT_POLICY, methods: ["cod"], codCurrency: "SAR" },
    hasCod: true,
    codAmount: 42.5,
    codCurrency,
    failSheetOpen: false,
    onCloseFailSheet: noop,
    onCommit: noop,
    onExit: noop,
    onSubmitFail: noop,
  }));
}

test.each([
  [
    "en-SA",
    /Currency not recorded/,
    "Ask dispatch to record the currency before collecting cash.",
    "Ask dispatch to resolve the missing collection currency.",
    "Tendered 42.5",
    "42.5",
  ],
  [
    "ar-SA",
    /لم تُسجَّل العملة/,
    "اطلب من فريق التوزيع تسجيل العملة قبل تحصيل المبلغ نقدًا.",
    "اطلب من فريق التوزيع معالجة غياب عملة التحصيل.",
    "المبلغ المدفوع ٤٢٫٥",
    "٤٢٫٥",
  ],
] as const)("shows dispatch recovery in the COD step and saved stop in %s", (locale, status, podRecovery, stopRecovery, tendered, amount) => {
  const pod = renderCodStep(locale, null);
  expect(screen.getByText(status)).toBeTruthy();
  expect(screen.getByText(podRecovery)).toBeTruthy();
  expect(screen.getAllByText(amount)).toHaveLength(2);
  expect(screen.getByRole("button", { name: tendered })).toBeTruthy();
  pod.unmount();

  render(React.createElement(MobileV2StopScreen, {
    theme,
    locale,
    terminalState: "done",
    stop: parseMobileV2StopDetailEnvelope({
      ...MOBILE_V2_PREVIEW_STOP,
      hazards: [{ key: "cod", label: "Collect 42.50", icon: "shield", tone: "accent" }],
      proofChecklist: [{ key: "cod", label: "Collect COD 42.50", status: "done" }],
      cod: { amount: 42.5, currency: null },
      paymentCollection: {
        outcome: "collected",
        method: "cash",
        expectedAmount: 42.5,
        collectedAmount: 42.5,
        tenderedAmount: 50,
        changeDueAmount: 7.5,
        source: "shipment_action",
      },
    }),
  }));
  expect(screen.getByText(status)).toBeTruthy();
  expect(screen.getByText(stopRecovery)).toBeTruthy();
  expect(screen.getAllByText(amount)).toHaveLength(2);
  const strings = getStrings(resolveLocaleCode(locale));
  expect(screen.getByLabelText(`${strings.stop.codCollection}, ${strings.home.counter_done}`)).toBeTruthy();
  expect(screen.queryByRole("button", { name: `${strings.stop.codCollection}, ${strings.home.counter_done}` })).toBeNull();
  expect(screen.queryByText(/^Collect (?:COD )?42/)).toBeNull();
  expect(screen.queryByText(/SAR|﷼/)).toBeNull();
});

test.each([
  ["en-SA", "Tendered 42.5 $"],
  ["ar-SA", "المبلغ المدفوع ٤٢٫٥ $"],
])("uses the recorded stop currency for tendering when it differs from policy in %s (#1726)", (locale, label) => {
  renderCodStep(locale, "USD");

  expect(screen.getByRole("button", { name: label })).toBeTruthy();
  expect(screen.queryByText(/Currency not recorded/)).toBeNull();
});

const unrecorded: MobileV2RouteStop = {
  id: "stop:1",
  seq: 1,
  customer: "Test stop A",
  address: "Test address A",
  sla: "10:00",
  status: "current",
  cod: 42.5,
  codCurrency: null,
  fragile: false,
  attempts: 1,
};
const recorded: MobileV2RouteStop = {
  ...unrecorded,
  id: "stop:2",
  seq: 2,
  customer: "Test stop B",
  status: "pending",
  cod: 70,
  codCurrency: "BHD",
};
const rows = [unrecorded, recorded];

const localeCases = [
  ["en-SA", "Currency not recorded", "Ask dispatch to record the currency before collecting cash.", "70 د.ب", "42.5"],
  ["ar-SA", "لم تُسجَّل العملة", "اطلب من فريق التوزيع تسجيل العملة قبل تحصيل المبلغ نقدًا.", "٧٠ د.ب", "٤٢٫٥"],
] as const;

test.each(localeCases)("Route shows the resolved currency and unrecorded recovery in %s", (locale, status, recovery, amount, unrecordedAmount) => {
  const view = { id: "route", name: "Test view", emoji: "", builtin: true };
  const props = {
    theme, locale, activeView: view, views: [view], rows, totalStops: rows.length,
    searchValue: "", sortLabel: "Route", groupLabel: "", filterCount: 0, dirty: false,
  };
  const route = render(React.createElement(MobileV2RouteScreen, { ...props, density: "comfy" }));

  const unrecordedLabel = `${unrecordedAmount} · ${status}`;
  expect(screen.getByText(unrecordedLabel)).toBeTruthy();
  expect(screen.getByText(recovery)).toBeTruthy();
  expect(screen.getByText(amount)).toBeTruthy();
  expect(screen.queryByText(/SAR|﷼/)).toBeNull();

  route.rerender(React.createElement(MobileV2RouteScreen, { ...props, density: "compact" }));
  expect(screen.getByText(`${unrecordedLabel} · ${recovery}`)).toBeTruthy();
});

test.each(localeCases)("Today excludes unrecorded COD from totals and shows the reason in %s", (locale, status, recovery, amount, unrecordedAmount) => {
  const summary = projectMobileV2TodaySummary(rows);
  expect(summary).toMatchObject({ codExpected: 70, codCurrency: "BHD", codUnrecordedCount: 1 });
  const today = render(React.createElement(MobileV2TodayScreen, { theme, locale, blockers: [], ...summary }));

  const unrecordedLabel = `${unrecordedAmount} · ${status}`;
  expect(screen.getByText(unrecordedLabel)).toBeTruthy();
  expect(screen.getByText(recovery)).toBeTruthy();
  expect(screen.getByText(locale.startsWith("ar")
    ? "التوقفات التي لم تُسجَّل عملتها مستبعدة من الإجماليات."
    : "Stops with unrecorded currency are excluded from totals.")).toBeTruthy();
  expect(screen.getByText(amount)).toBeTruthy();
  expect(screen.queryByText(/SAR|﷼|112\.5|١١٢٫٥/)).toBeNull();

  today.rerender(React.createElement(MobileV2TodayScreen, {
    theme, locale, blockers: [], ...projectMobileV2TodaySummary([unrecorded]),
  }));
  const codDue = getStrings(resolveLocaleCode(locale)).today.codDue;
  expect(within(screen.getByText(codDue).parentElement!).getByText("—")).toBeTruthy();
  expect(screen.getByText(unrecordedLabel)).toBeTruthy();
});

test.each(localeCases)("Map shows the active stop's resolved currency or unrecorded recovery in %s", (locale, status, recovery, amount, unrecordedAmount) => {
  const base = { theme, locale, routeId: "TEST-ROUTE", pendingCount: 2, distanceLeftKm: 0,
    alerts: [], upcoming: [], followEnabled: false, trafficEnabled: false };
  const tree = render(React.createElement(MobileV2MapScreen, {
    ...base, active: { ...unrecorded, etaMin: 0, distanceKm: 0 },
  }));
  const unrecordedLabel = `${unrecordedAmount} · ${status}`;
  expect(screen.getByText(unrecordedLabel)).toBeTruthy();
  expect(screen.getByText(recovery)).toBeTruthy();
  expect(screen.queryByText(/SAR|﷼/)).toBeNull();

  tree.rerender(React.createElement(MobileV2MapScreen, {
    ...base, active: { ...recorded, etaMin: 0, distanceKm: 0 },
  }));
  expect(screen.getByText(amount)).toBeTruthy();
  expect(screen.queryByText((value) => value.includes(status))).toBeNull();
});

test.each(localeCases)("COD ledger excludes an unrecorded collection from handover in %s", (locale, status, _recovery, amount) => {
  const stops = [
    { ...unrecorded, amount: unrecorded.cod, currency: null, state: "paid" as const },
    { ...recorded, amount: recorded.cod, currency: recorded.codCurrency, state: "pending" as const },
  ];
  expect(projectMobileV2CodLedgerTotals(stops, "SAR")).toEqual([
    { currency: "BHD", collected: 0, expected: 70, armedExpected: 0 },
  ]);
  const onHandOver = jest.fn();
  render(React.createElement(MobileV2CodLedgerScreen, {
    theme, locale, timeZone: null, stops, collected: 0, expected: 70, currency: "BHD", onHandOver,
  }));
  expect(screen.getByText(status)).toBeTruthy();
  expect(screen.getByText(amount)).toBeTruthy();
  const handOver = getStrings(resolveLocaleCode(locale)).codLedgerCard.handOverLabel;
  expect(screen.getByRole("button", { name: handOver }).getAttribute("aria-disabled")).toBe("true");
  expect(screen.queryByText(/SAR|﷼/)).toBeNull();
});

test.each([
  [
    "en-SA", "Currency not recorded", "Ask dispatch to record the currency before signing the cash handover.", "42.5",
    "Capture envelope photo", "Capture evidence", "Envelope photo registered", "0", /^Submit drop(?: ·|$)/,
  ],
  [
    "ar-SA", "لم تُسجَّل العملة", "اطلب من فريق التوزيع تسجيل العملة قبل التوقيع على تسليم النقد.", "٤٢٫٥",
    "التقاط صورة الظرف", "التقاط صورة الإثبات", "تم تسجيل صورة الظرف", "٠", /^إرسال إيداع النقد(?: ·|$)/,
  ],
] as const)("allows evidence and blocks signing when every collection is unrecorded in %s", async (
  locale, status, recovery, amount, captureEnvelope, captureEvidence, registered, zero, submitLabel,
) => {
  const cashDrop = mapFieldopsCashDropEnvelope({
    expected_sar: 0,
    expected_currency: null,
    route_cash_totals: [{ currency: null, collected_amount: 42.5 }],
    safe_location: "Test safe",
    latest_drop: null,
  });
  expect(cashDrop.expectedCurrency).toBeNull();
  expect(cashDrop.expectedSar).toBe(0);
  expect(cashDrop.routeCashTotals).toEqual([{ currency: null, collectedAmount: 42.5 }]);
  const onSubmit = jest.fn();
  const onCapturePhoto = jest.fn();
  const cashProps = {
    theme, locale,
    expectedSar: cashDrop.expectedSar,
    currency: cashDrop.expectedCurrency ?? null,
    hasUnrecordedCash: true,
    unrecordedAmount: cashDrop.routeCashTotals?.[0]?.collectedAmount,
    safeLocation: cashDrop.safeLocation,
    countedSar: null,
    supervisorName: "Test supervisor",
    requireCameraCapture: true,
    onCountedChange: noop,
    onSupervisorChange: noop,
    onSubmit,
    onCapturePhoto,
  };
  const cash = render(React.createElement(MobileV2CashDropScreen, cashProps));
  expect(screen.getByText(status)).toBeTruthy();
  expect(screen.getByText(recovery)).toBeTruthy();
  expect(screen.getByText(amount)).toBeTruthy();
  expect(screen.queryByRole("button", { name: submitLabel })).toBeNull();
  expect(screen.queryByText(/SAR|﷼|variance/i)).toBeNull();

  const photoButton = screen.getByRole("button", { name: captureEnvelope });
  expect(photoButton.getAttribute("aria-disabled")).not.toBe("true");
  fireEvent.click(photoButton);
  fireEvent.click(screen.getByRole("button", { name: captureEvidence }));
  await waitFor(() => expect(onCapturePhoto).toHaveBeenCalledWith({
    base64: "dGVzdA==",
    mimeType: "image/jpeg",
    extension: "jpg",
    capturedAt: expect.any(String),
  }));
  await waitFor(() => expect(screen.queryByRole("button", { name: captureEvidence })).toBeNull());

  cash.rerender(React.createElement(MobileV2CashDropScreen, {
    ...cashProps, countedSar: 42.5, photoCaptured: true,
  }));
  expect(screen.getByText(registered)).toBeTruthy();
  expect(screen.queryByRole("button", { name: submitLabel })).toBeNull();
  expect(onSubmit).not.toHaveBeenCalled();
  cash.unmount();

  const stops = [{ ...unrecorded, amount: unrecorded.cod, currency: null, state: "paid" as const }];
  expect(projectMobileV2CodLedgerTotals(stops, null)).toEqual([]);
  render(React.createElement(MobileV2CodLedgerScreen, {
    theme, locale, timeZone: null, stops, collected: 0, expected: 0, currency: null, hasUnrecordedCash: true, onHandOver: jest.fn(),
  }));
  expect(screen.getByText(status)).toBeTruthy();
  expect(screen.getByText((value) => value.includes(recovery))).toBeTruthy();
  expect(screen.getAllByText(zero)).toHaveLength(3);
  expect(screen.getByText(amount)).toBeTruthy();
  const handOver = getStrings(resolveLocaleCode(locale)).codLedgerCard.handOverLabel;
  expect(screen.getByRole("button", { name: handOver }).getAttribute("aria-disabled")).toBe("true");
  expect(screen.queryByText(/SAR|﷼/)).toBeNull();
});

test.each(localeCases)("Tasks use the app language for unrecorded COD and resolved amounts in %s", (locale, status, _recovery, amount, unrecordedAmount) => {
  const tasks = rows.map((row) => parseMobileV2Task({
    task_id: row.id, type: "delivery", title: row.customer, urgency: "today",
    route: "/mobile/stop/test", cta: "Open", tone: "neutral", priority: 10,
    meta: { cod_amount: row.cod, cod_currency: row.codCurrency },
  })!);
  render(React.createElement(MobileV2TasksScreen, {
    theme, locale, state: { kind: "ready", tasks }, query: "", onQueryChange: noop,
    viewMode: "list", onViewModeChange: noop, onTaskPress: noop,
  }));
  const label = locale.startsWith("ar") ? amount + " دفع عند الاستلام" : amount + " COD";
  expect(screen.getByText(`${unrecordedAmount} · ${status}`)).toBeTruthy();
  expect(screen.getByText(label)).toBeTruthy();
  expect(screen.queryByText(/SAR|﷼/)).toBeNull();
});
