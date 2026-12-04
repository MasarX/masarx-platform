/** @jest-environment jsdom */
// #1530 part 2b: the FieldOps V2 loader sheets (receive, transfer, end of day,
// saved views) show their body and status text, per-option accessible names
// and counts in Arabic (DESIGN.md section 9, WCAG 2.2 SC 3.1.2 and 4.1.2).
// Synthetic ids are digits only, so any Latin text left in Arabic is
// untranslated UI copy.
import * as React from "react";
import { cleanup, screen } from "@testing-library/react";

import { AR_STRINGS, EN_STRINGS, formatFieldOpsMessage, type FieldOpsStrings } from "../../../apps/fieldops/src/i18n";
import { MobileV2EODReconSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-eod-recon";
import { MobileV2ReceiveSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-receive";
import { MobileV2SavedViewsSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-saved-views";
import { MobileV2TransferSheet } from "../../../apps/fieldops/src/mobile-v2-sheet-transfer";
import { PLURAL_COUNTS, expectArabicRtl, noop, renderIn, theme } from "./mobile-v2-sheet-arabic-env";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});

afterEach(cleanup);

describe("FieldOps V2 loader sheets in Arabic (#1530)", () => {
  // [sheet, render, [role, accessible name][], visible texts]
  const SHEETS: ReadonlyArray<[string, () => React.ReactElement, ReadonlyArray<readonly [string, string]>, ReadonlyArray<string>]> = [
    ["receive", () => React.createElement(MobileV2ReceiveSheet, {
      theme, visible: true, onClose: noop, supplier: "4821", onSupplierChange: noop, expectedCount: 11, scannedCount: 3,
      onScanParcel: noop, onConfirm: noop, missingCount: 2, surplusCount: 11, verifiedCount: 100,
    }), [], ["نقل بين المراكز · البيان 4821", AR_STRINGS.pod.scanned, "٢ طردان مفقودان", "١١ طردًا زائدًا · تحقّق منها", "تم التحقق من ١٠٠ طرد"]],
    ["transfer", () => React.createElement(MobileV2TransferSheet, {
      theme, visible: true, onClose: noop, bayLabel: "٣",
      parcels: ["1", "2", "3"].map((n) => ({ id: `100${n}`, sku: `200${n}`, dest: `300${n}` })),
      selectedIds: ["1001", "1002", "1003"], targetBays: [{ id: "b4", label: "٤" }], targetBayId: "b4",
      onToggleParcel: noop, onSelectBay: noop, onConfirm: noop,
    }), [["checkbox", "تبديل تحديد الطرد 2001"], ["button", "اختيار الرصيف الهدف ٤"]], ["نقل ٣ طرود", "الطرود · المحدد ٣/٣", AR_STRINGS.sheets.transfer.logHint]],
    ["end of day", () => React.createElement(MobileV2EODReconSheet, {
      theme, visible: true, onClose: noop, onConfirm: noop,
      rows: [{ id: "r1", label: "الوارد المستلم", count: 11, expected: 12, tone: "warning" }],
    }), [["button", AR_STRINGS.sheets.eodRecon.submitA11y]], [AR_STRINGS.sheets.eodRecon.title, "تُحال الفروقات (١) تلقائيًا إلى المشرف للاعتماد."]],
    ["saved views", () => React.createElement(MobileV2SavedViewsSheet, {
      theme, visible: true, onClose: noop, activeId: "v1", onPick: noop, views: [{ id: "v1", name: "اليوم", emoji: "📦", builtin: true, summary: "ملخص" }],
    }), [["button", "العرض المحفوظ اليوم"]], ["مدمج"]],
  ];

  test.each(SHEETS)("the %s sheet reads Arabic, including option names", (_name, sheet, names, texts) => {
    renderIn("ar-SA", sheet());
    for (const [role, name] of names) expect(screen.getByRole(role, { name })).toBeTruthy();
    for (const text of texts) expect(screen.getAllByText(text).length).toBeGreaterThan(0);
    expectArabicRtl();
  });

  test("the end of day counts use Arabic-Indic digits", () => {
    renderIn("ar-SA", React.createElement(MobileV2EODReconSheet, {
      theme, visible: true, onClose: noop, onConfirm: noop,
      rows: [{ id: "r1", label: "الوارد المستلم", count: 11, expected: 12, tone: "warning" }],
    }));
    expect(document.body.textContent ?? "").not.toMatch(/[0-9]/);
  });

  // Hand-typed CLDR forms for counts 0, 1, 2, 3, 11 and 100.
  const PLURALS: ReadonlyArray<[string, (s: FieldOpsStrings) => string, readonly string[], readonly string[]]> = [
    ["receive.missing", (s) => s.sheets.receive.missing, ["1 missing", "2 missing"],
      ["٠ طرود مفقودة", "١ طرد مفقود", "٢ طردان مفقودان", "٣ طرود مفقودة", "١١ طردًا مفقودًا", "١٠٠ طرد مفقود"]],
    ["receive.surplus", (s) => s.sheets.receive.surplus, ["1 surplus → check", "2 surplus → check"],
      ["٠ طرود زائدة", "١ طرد زائد", "٢ طردان زائدان", "٣ طرود زائدة", "١١ طردًا زائدًا", "١٠٠ طرد زائد"].map((p) => `${p} · تحقّق منها`)],
    ["receive.verified", (s) => s.sheets.receive.verified, ["1 verified", "2 verified"],
      ["٠ طرود", "١ طرد", "٢ طردين", "٣ طرود", "١١ طردًا", "١٠٠ طرد"].map((p) => `تم التحقق من ${p}`)],
  ];

  test.each(PLURALS)("%s picks the CLDR plural form for each count", (_key, read, en, ar) => {
    expect([1, 2].map((count) => formatFieldOpsMessage("en", read(EN_STRINGS), { count }))).toEqual(en);
    const arabic = PLURAL_COUNTS.map((count) => formatFieldOpsMessage("ar", read(AR_STRINGS), { count }));
    expect(arabic).toEqual(ar);
    expect(arabic.join(" ")).not.toMatch(/[0-9]/);
  });
});
