/** @jest-environment jsdom */
// #1530 part 2a: the FieldOps V2 driver sheets show their body and status
// text, per-option accessible names, times and counts in Arabic (DESIGN.md
// section 9, WCAG 2.2 SC 3.1.2 and 4.1.2). Synthetic ids are digits only, so
// any Latin text left in Arabic is untranslated UI copy.
import * as React from "react";
import { cleanup, screen } from "@testing-library/react";

import { AR_STRINGS, EN_STRINGS, formatFieldOpsMessage, type FieldOpsStrings } from "../../../apps/fieldops/src/i18n";
import { MobileV2BreakSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-break";
import { MobileV2IncidentSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-incident";
import { MobileV2NotifPrefsSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-notif-prefs";
import { MobileV2PermissionsSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-permissions";
import { MobileV2ReassignSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-reassign";
import { MobileV2RescheduleSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-reschedule";
import { MobileV2ReturnSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-return";
import { MobileV2SupportSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-support";
import { MobileV2SwitchLangSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-switch-lang";
import { PLURAL_COUNTS, expectArabicRtl, noop, renderIn, theme } from "./mobile-v2-sheet-arabic-env";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});

afterEach(cleanup);

const START = Date.parse("2026-12-04T07:05:00Z");
const RIYADH = "Asia/Riyadh";

function expectNoLatinDigits(): void {
  expect(document.body.textContent ?? "").not.toMatch(/[0-9]/);
}

function incidentSheet(latest: { typeId: string; severity: string }): React.ReactElement {
  return React.createElement(MobileV2IncidentSheet, {
    theme, locale: "ar-SA", visible: true, onClose: noop, timeZone: RIYADH,
    types: [{ id: "t1", label: "اصطدام", icon: "alert", severity: "high", needs: ["photo", "statement", "call_112"] }],
    selectedTypeId: "t1", photoCaptured: false, statement: "",
    latestIncident: { incidentId: "1234567890", decisionLogId: "9876543210", statement: null, stopId: null, photoPath: null, submittedAt: "2026-12-04T07:05:00Z", ...latest },
    onSelectType: noop, onTogglePhoto: noop, onStatementChange: noop, onSubmit: noop,
  });
}

function rescheduleSheet(state: string, windowLabel = "١٢:٠٠"): React.ReactElement {
  return React.createElement(MobileV2RescheduleSheet, {
    theme, visible: true, onClose: noop, stopRef: "7", currentWindow: "المساء", selectedWindowId: null, noteText: "",
    suggestedWindows: [{ id: "w1", label: "الصباح", startIso: "2026-12-05T09:00:00Z", endIso: "2026-12-05T11:00:00Z", fit: "good" }],
    latestReschedule: { decisionLogId: "5550001", state, windowLabel, note: null, submittedAt: "2026-12-04T07:05:00Z" },
    onSelectWindow: noop, onNoteChange: noop, onConfirm: noop,
  });
}

describe("FieldOps V2 driver sheets in Arabic (#1530)", () => {
  test("the break sheet shows its policy, options and reminder in Arabic with Arabic-Indic digits", () => {
    renderIn("ar-SA", React.createElement(MobileV2BreakSheet, {
      theme, visible: true, onClose: noop, durationMin: 30, mandatoryAfterMin: 240, nowMs: START, onStart: noop, onEnd: noop,
    }));
    expect(screen.getAllByText("سياسة العمل في السعودية · ٣٠ دقيقة بعد ٤ ساعات من القيادة").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "بدء استراحة مدتها ٣٠ دقيقة" })).toBeTruthy();
    for (const minutes of ["١٥", "٣٠", "٤٥"]) expect(screen.getByRole("button", { name: `استراحة لمدة ${minutes} دقيقة` })).toBeTruthy();
    expect(screen.getByText(/قبل انتهاء الاستراحة بـ٥ دقائق\.$/u)).toBeTruthy();
    expectArabicRtl();
    expectNoLatinDigits();
  });

  test("the ongoing break shows its start time in the organization zone and the display locale", () => {
    renderIn("ar-SA", React.createElement(MobileV2BreakSheet, {
      theme, visible: true, onClose: noop, durationMin: 30, mandatoryAfterMin: 240,
      ongoingStartedAt: START, nowMs: START + 10 * 60000, onStart: noop, onEnd: noop, timeZone: RIYADH,
    }));
    // 07:05 UTC is 10:05 in Riyadh; the device zone or Latin digits would differ.
    expect(screen.getAllByText(/^بدأت عند ١٠:٠٥/u).length).toBeGreaterThan(0);
    expect(screen.getByText("الوقت المتبقي · استراحة نظامية لمدة ٣٠ دقيقة")).toBeTruthy();
    expectArabicRtl();
    expectNoLatinDigits();
  });

  test("the incident sheet shows its safety banner, needs, readback and saved time in Arabic, without ids", () => {
    renderIn("ar-SA", incidentSheet({ typeId: "t1", severity: "high" }));
    expect(screen.getByRole("button", { name: "اختيار نوع الحادث اصطدام" })).toBeTruthy();
    for (const text of ["هل أنت بأمان؟", "صورة", "إفادة", "اتصال ١١٢", "حُفظ آخر حادث", "اصطدام - الخطورة عالية"]) {
      expect(screen.getAllByText(text).length).toBeGreaterThan(0);
    }
    expect(screen.getByText(/^حُفظ عند ١٠:٠٥/u)).toBeTruthy();
    expect(screen.getByRole("button", { name: "التقاط الضرر / الموقع" })).toBeTruthy();
    expect(document.body.textContent ?? "").not.toMatch(/12345678|98765432/);
    expectArabicRtl();
  });

  test("an incident readback with unknown codes shows the translated fallback, not the codes", () => {
    renderIn("ar-SA", incidentSheet({ typeId: "zz_unknown_type", severity: "zz_unknown_severity" }));
    expect(screen.getAllByText("غير محدد - الخطورة غير محدد").length).toBeGreaterThan(0);
    expect(document.body.textContent ?? "").not.toMatch(/zz_unknown/);
    expectArabicRtl();
  });

  test.each([
    ["rescheduled", "أُعيدت الجدولة"],
    ["requested", "طُلبت إعادة الجدولة"],
    ["zz_unknown_state", "تم التحديث"],
  ])("the reschedule readback shows state %s as its catalog label", (state, label) => {
    renderIn("ar-SA", rescheduleSheet(state));
    expect(screen.getByText(`النافذة ١٢:٠٠ - ${label}`)).toBeTruthy();
    expect(document.body.textContent ?? "").not.toMatch(/zz_unknown|5550001/);
    expectArabicRtl();
  });

  test("the reschedule readback state reads English in English", () => {
    renderIn("en-SA", rescheduleSheet("rescheduled", "12:00"));
    expect(screen.getByText("Window 12:00 - Rescheduled")).toBeTruthy();
  });

  // [sheet, render, [role, accessible name][], visible texts]
  const SHEETS: ReadonlyArray<[string, () => React.ReactElement, ReadonlyArray<readonly [string, string]>, ReadonlyArray<string>]> = [
    ["return", () => React.createElement(MobileV2ReturnSheet, {
      theme, visible: true, onClose: noop, orderRef: "", returnTypes: [{ id: "r1", label: "مقاس خاطئ", icon: "package" }],
      selectedTypeId: null, photoCaptured: false, note: "", onSelectType: noop, onTogglePhoto: noop, onNoteChange: noop, onConfirm: noop,
    }), [["radio", "اختيار سبب الإرجاع مقاس خاطئ"], ["button", "تصوير حالة الطرد"]], [AR_STRINGS.fxControls.addPhoto, AR_STRINGS.sheets.customerReturn.sealedHint]],
    ["permissions", () => React.createElement(MobileV2PermissionsSheet, {
      theme, visible: true, onClose: noop, onRequest: noop, items: [{ id: "cam", label: "الكاميرا", status: "denied", required: true }],
    }), [["button", "إذن الكاميرا · مرفوض"]], ["مطلوب", "مرفوض", AR_STRINGS.sheets.permissions.helper]],
    ["reassign", () => React.createElement(MobileV2ReassignSheet, {
      theme, visible: true, onClose: noop, stopRef: "7", selectedDriverId: null, reasonText: "", onSelectDriver: noop, onReasonChange: noop, onConfirm: noop,
      candidates: [{ id: "5501", name: "سالم علي", etaMin: 11, capacityLeft: 2, distanceKm: 2.5 }],
    }), [["button", "اختيار السائق سالم علي"]], ["الوصول خلال ١١ دقيقة", AR_STRINGS.sheets.reassign.dispatchHint]],
    ["reschedule", () => React.createElement(MobileV2RescheduleSheet, {
      theme, visible: true, onClose: noop, stopRef: "7", currentWindow: "المساء", selectedWindowId: null, noteText: "",
      suggestedWindows: [{ id: "w1", label: "الصباح", startIso: "2026-12-05T09:00:00Z", endIso: "2026-12-05T11:00:00Z", fit: "good" }],
      onSelectWindow: noop, onNoteChange: noop, onConfirm: noop,
    }), [["button", "اختيار النافذة الصباح"]], ["موصى بها"]],
    ["notification preferences", () => React.createElement(MobileV2NotifPrefsSheet, {
      theme, visible: true, onClose: noop, onToggle: noop, channels: [{ id: "c1", label: "التنبيهات", description: "وصف", enabled: true }],
    }), [["switch", "تبديل التنبيهات"]], [AR_STRINGS.sheets.notifPrefs.syncHint]],
    ["support", () => React.createElement(MobileV2SupportSheet, {
      theme, visible: true, onClose: noop, topics: [{ id: "t1", label: "تأخير", icon: "clock", severity: "high" }], selectedTopicId: "t1",
      message: "", onSelectTopic: noop, onMessageChange: noop, onSubmit: noop, onCallSupport: noop,
    }), [["button", "اختيار موضوع الدعم تأخير"]], ["عالية", AR_STRINGS.sheets.support.replyHint]],
  ];

  test.each(SHEETS)("the %s sheet reads Arabic, including option names", (_name, sheet, names, texts) => {
    renderIn("ar-SA", sheet());
    for (const [role, name] of names) expect(screen.getByRole(role, { name })).toBeTruthy();
    for (const text of texts) expect(screen.getAllByText(text).length).toBeGreaterThan(0);
    expectArabicRtl();
  });

  test("the language sheet shows each language's own name from the catalogs, with no locale id or direction code", () => {
    renderIn("ar-SA", React.createElement(MobileV2SwitchLangSheet, {
      theme, visible: true, onClose: noop, currentLangId: "ar-SA", onSelect: noop,
      languages: [
        { id: "en-SA", label: "English (SA)", nativeLabel: "English (SA)", dir: "ltr" },
        { id: "ar-SA", label: "Arabic", nativeLabel: "العربية", dir: "rtl" },
      ],
    }));
    expect(screen.getByRole("button", { name: `اختيار اللغة ${AR_STRINGS.more.locale_en}` })).toBeTruthy();
    expect(screen.getByRole("button", { name: `اختيار اللغة ${AR_STRINGS.more.locale_ar}` })).toBeTruthy();
    expect(screen.getAllByText("English").length).toBeGreaterThan(0);
    expect(screen.getAllByText("العربية").length).toBeGreaterThan(0);
    expect(screen.getAllByText(AR_STRINGS.trips.current).length).toBeGreaterThan(0);
    expect(document.body.textContent ?? "").not.toMatch(/en-SA|ar-SA|RTL|LTR|\(SA\)/);
  });

  // Hand-typed CLDR forms for counts 0, 1, 2, 3, 11 and 100.
  const minutes = ["٠ دقائق", "١ دقيقة", "٢ دقيقتان", "٣ دقائق", "١١ دقيقة", "١٠٠ دقيقة"];
  const minutesAfter = ["٠ دقائق", "١ دقيقة", "٢ دقيقتين", "٣ دقائق", "١١ دقيقة", "١٠٠ دقيقة"];
  const hoursAfter = ["٠ ساعات", "١ ساعة", "٢ ساعتين", "٣ ساعات", "١١ ساعة", "١٠٠ ساعة"];
  const PLURALS: ReadonlyArray<[string, (s: FieldOpsStrings) => string, readonly string[], readonly string[]]> = [
    ["break.start", (s) => s.sheets.break.start, ["Start 1-min break", "Start 2-min break"], minutesAfter.map((m) => `بدء استراحة لمدة ${m}`)],
    ["break.startA11y", (s) => s.sheets.break.startA11y, ["Start 1 minute break", "Start 2 minute break"], minutes.map((m) => `بدء استراحة مدتها ${m}`)],
    ["break.remaining", (s) => s.sheets.break.remaining, ["Time remaining · 1m policy break", "Time remaining · 2m policy break"], minutesAfter.map((m) => `الوقت المتبقي · استراحة نظامية لمدة ${m}`)],
    ["break.optionA11y", (s) => s.sheets.break.optionA11y, ["1 minute break", "2 minute break"], minutesAfter.map((m) => `استراحة لمدة ${m}`)],
    ["break.minutesUnit", (s) => s.sheets.break.minutesUnit, ["min", "min"], ["دقائق", "دقيقة", "دقيقتان", "دقائق", "دقيقة", "دقيقة"]],
    ["reassign.eta", (s) => s.sheets.reassign.eta, ["ETA +1m", "ETA +2m"], minutesAfter.map((m) => `الوصول خلال ${m}`)],
  ];

  test.each(PLURALS)("%s picks the CLDR plural form for each count", (_key, read, en, ar) => {
    expect([1, 2].map((count) => formatFieldOpsMessage("en", read(EN_STRINGS), { minutes: count }))).toEqual(en);
    const arabic = PLURAL_COUNTS.map((count) => formatFieldOpsMessage("ar", read(AR_STRINGS), { minutes: count }));
    expect(arabic).toEqual(ar);
    expect(arabic.join(" ")).not.toMatch(/[0-9]/);
  });

  test("the break policy picks minute and hour forms separately", () => {
    const policy = (m: number, h: number) => formatFieldOpsMessage("ar", AR_STRINGS.sheets.break.policy, { minutes: m, hours: h });
    const n = PLURAL_COUNTS.length;
    expect(PLURAL_COUNTS.map((count, i) => policy(count, PLURAL_COUNTS[(i + 1) % n]))).toEqual(
      PLURAL_COUNTS.map((_count, i) => `سياسة العمل في السعودية · ${minutes[i]} بعد ${hoursAfter[(i + 1) % n]} من القيادة`),
    );
    expect(formatFieldOpsMessage("en", EN_STRINGS.sheets.break.policy, { minutes: 30, hours: 4 })).toBe("KSA labour policy · 30 min after 4h driving");
  });
});
