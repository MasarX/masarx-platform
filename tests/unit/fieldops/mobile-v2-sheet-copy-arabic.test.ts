/** @jest-environment jsdom */
// #1530: FieldOps V2 sheet titles, subtitles, prompts and action labels come
// from the FieldOps catalogs (DESIGN.md section 9). In Arabic the parcel
// destroy confirmation and the filters sheet show no English and lay out
// right to left (WCAG 2.2 SC 3.1.2). Checked on the DOM that
// react-native-web renders, as in mobile-v2-sheet-map-text.test.ts.
import * as React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, screen } from "@testing-library/react";

import { AR_STRINGS, EN_STRINGS, formatFieldOpsMessage, type FieldOpsStrings } from "../../../apps/fieldops/src/i18n";
import { MobileV2NoteSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-note";
import { MobileV2TaskFiltersSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-task-filters";
import { PLURAL_COUNTS, expectArabicRtl, noop, renderIn, theme } from "./mobile-v2-sheet-arabic-env";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});

const SRC = resolve(__dirname, "../../../apps/fieldops/src");
// Synthetic hold reference: digits only, so any Latin text left is untranslated UI copy.
const HOLD_ID = "4821";

afterEach(cleanup);

// The props the preview passes to the hold destroy confirmation.
function destroySheet(strings: FieldOpsStrings): React.ReactElement {
  const copy = strings.sheets.holdDestroy;
  return React.createElement(MobileV2NoteSheet, {
    theme,
    visible: true,
    onClose: noop,
    title: copy.title,
    subtitle: copy.subtitle.replace("{hold}", () => HOLD_ID),
    prompt: copy.prompt,
    placeholder: copy.placeholder,
    value: "",
    onChangeValue: noop,
    confirmLabel: copy.confirm,
    destructive: true,
    onConfirm: noop,
  });
}

// The tasks filters sheet, with field labels resolved from the catalog as the tasks views do.
function filtersSheet(strings: FieldOpsStrings): React.ReactElement {
  const views = strings.taskViews;
  return React.createElement(MobileV2TaskFiltersSheet, {
    theme,
    visible: true,
    onClose: noop,
    fields: [
      { key: "urgency", label: views.urgency, kind: "enum", options: [{ value: "now", label: views.now }, { value: "today", label: views.today }] },
      { key: "cod", label: views.hasCod, kind: "bool" },
    ],
    filters: { urgency: ["now"] },
    activeCount: 1,
    onChange: noop,
    onApply: noop,
  });
}

describe("FieldOps V2 sheet copy (#1530)", () => {
  test("the parcel destroy confirmation reads Arabic and lays out RTL", () => {
    renderIn("ar-SA", destroySheet(AR_STRINGS));
    expect(screen.getAllByText("إتلاف الطرد؟").length).toBeGreaterThan(0);
    expect(screen.getAllByText("لماذا يُتلف هذا الطرد؟").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "إتلاف الطرد" })).toBeTruthy();
    expect(screen.getByPlaceholderText("اذكر سبب قرار الحجز هذا")).toBeTruthy();
    expectArabicRtl();
  });

  test("the parcel destroy confirmation keeps its English copy in English", () => {
    renderIn("en-SA", destroySheet(EN_STRINGS));
    expect(screen.getAllByText("Destroy parcel?").length).toBeGreaterThan(0);
    expect(screen.getAllByText(`${HOLD_ID} cannot be recovered`).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Why is this parcel being destroyed?").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Destroy parcel" })).toBeTruthy();
    expect(screen.getAllByText("A note is required before this action can be recorded.").length).toBeGreaterThan(0);
  });

  test("the filters sheet reads Arabic and lays out RTL", () => {
    renderIn("ar-SA", filtersSheet(AR_STRINGS));
    expect(screen.getAllByText(AR_STRINGS.tasksScreen.filters).length).toBeGreaterThan(0);
    expect(screen.getAllByText("١ عامل تصفية مفعّل").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: AR_STRINGS.sheets.filters.applyA11y })).toBeTruthy();
    expect(screen.getByRole("button", { name: AR_STRINGS.sheets.filters.clearA11y })).toBeTruthy();
    expectArabicRtl();
  });

  test("the filters sheet keeps its English copy in English", () => {
    renderIn("en-SA", filtersSheet(EN_STRINGS));
    expect(screen.getAllByText("Filters").length).toBeGreaterThan(0);
    expect(screen.getAllByText("1 active").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Apply filters" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Clear all filters" })).toBeTruthy();
  });

  // Every label the issue lists, by the catalog key the preview reads.
  const LISTED: ReadonlyArray<[string, (s: FieldOpsStrings) => string, string]> = [
    ["tasksScreen.filters", (s) => s.tasksScreen.filters, "Filters"],
    ["route.groupBy", (s) => s.route.groupBy, "Group by"],
    ["route.sortBy", (s) => s.route.sortBy, "Sort by"],
    ["composer.pickupFailureReason", (s) => s.composer.pickupFailureReason, "Pickup failure reason"],
    ["composer.confirmedQuantityPlaceholder", (s) => s.composer.confirmedQuantityPlaceholder, "Enter the confirmed pickup quantity"],
    ["composer.handoverContactPlaceholder", (s) => s.composer.handoverContactPlaceholder, "Who received the pickup?"],
    ["composer.handoverNotesPlaceholder", (s) => s.composer.handoverNotesPlaceholder, "Add handover notes, condition notes, or receipt details."],
    ["composer.pickupReceiptPlaceholder", (s) => s.composer.pickupReceiptPlaceholder, "Receipt number, counter, or handover context."],
    ["composer.pickupFailureNotesPlaceholder", (s) => s.composer.pickupFailureNotesPlaceholder, "Describe the failed pickup and recovery context."],
    ["composer.pickupFailure", (s) => s.composer.pickupFailure, "Pickup failure"],
    ["sheets.pickupFailureNote.prompt", (s) => s.sheets.pickupFailureNote.prompt, "What happened at pickup?"],
    ["sheets.pickupFailureNote.placeholder", (s) => s.sheets.pickupFailureNote.placeholder, "Add the pickup failure details"],
    ["sheets.pickupFailureNote.confirm", (s) => s.sheets.pickupFailureNote.confirm, "Record failure"],
    ["sheets.holdDestroy.title", (s) => s.sheets.holdDestroy.title, "Destroy parcel?"],
    ["sheets.holdDestroy.prompt", (s) => s.sheets.holdDestroy.prompt, "Why is this parcel being destroyed?"],
    ["sheets.holdDestroy.placeholder", (s) => s.sheets.holdDestroy.placeholder, "Describe the reason for this hold decision"],
    ["sheets.holdDestroy.confirm", (s) => s.sheets.holdDestroy.confirm, "Destroy parcel"],
  ];

  test.each(LISTED)("%s resolves in English and Arabic", (_key, read, english) => {
    expect(read(EN_STRINGS)).toBe(english);
    expect(read(AR_STRINGS)).toMatch(/[؀-ۿ]/);
    expect(read(AR_STRINGS)).not.toMatch(/[A-Za-z]/);
  });

  test("the preview sheets hold none of the listed English copy as literals", () => {
    const lines = readFileSync(resolve(SRC, "mobile-v2-preview-screen.tsx"), "utf8").split(/\r?\n/);
    // The issue's wording, plus the route filter labels and saved-view summary in the same sheets.
    const english = [
      ...LISTED.map(([, read]) => read(EN_STRINGS)),
      "Add handover notes",
      "Receipt number, counter, or handover context",
      "Status", "Pending", "In progress", "Delivered", "SLA risk", "Failed", "Has COD", "Fragile", "Re-attempt",
    ];
    const literal = (text: string) => lines.some((line) => line.includes(`"${text}"`) || line.trim() === text);
    expect(english.filter(literal)).toEqual([]);
    expect(lines.filter((line) => line.includes("Grouped by"))).toEqual([]);
  });

  test("the active filter count picks the CLDR plural form for each count", () => {
    const read = (strings: FieldOpsStrings, locale: string, count: number) =>
      formatFieldOpsMessage(locale, strings.sheets.filters.activeCount, { count });
    expect([1, 2].map((count) => read(EN_STRINGS, "en", count))).toEqual(["1 active", "2 active"]);
    const arabic = PLURAL_COUNTS.map((count) => read(AR_STRINGS, "ar", count));
    // Hand-typed forms; bare `ar` uses Arabic-Indic digits.
    expect(arabic).toEqual(["٠ عوامل تصفية مفعّلة", "١ عامل تصفية مفعّل", "٢ عاملا تصفية مفعّلان", "٣ عوامل تصفية مفعّلة", "١١ عامل تصفية مفعّلًا", "١٠٠ عامل تصفية مفعّل"]);
    expect(arabic.join(" ")).not.toMatch(/[0-9]/);
  });
});
