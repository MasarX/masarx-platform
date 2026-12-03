import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import * as ts from "typescript";

import { getFieldOpsStrings, type LocaleCode } from "../../apps/fieldops/src/i18n";
import {
  extractSettlementSnapshot,
  formatSettlementAmount,
  formatSettlementLabels,
} from "../../apps/fieldops/src/mobile-shell-surface-helpers";
import { isolateFieldOpsValue } from "../../apps/fieldops/src/mobile-v2-ops-helpers";

function loadSettlementDetail() {
  const app = resolve(__dirname, "../../apps/fieldops/App.tsx");
  const source = ts.createSourceFile(app, readFileSync(app, "utf8"), ts.ScriptTarget.Latest, true);
  const component = source.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === "SettlementSurfaceDetailExtensions",
  );
  if (!component) throw new Error("Missing legacy settlement detail component");

  // Render App's actual settlement form without loading Expo or starting its shell.
  const compiled = ts.transpileModule(component.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText;
  return runInNewContext(compiled + "\nSettlementSurfaceDetailExtensions", {
    React,
    ...jest.requireActual("react-native-web"),
    extractSettlementSnapshot,
    formatSettlementAmount,
    formatSettlementLabels,
    isolateFieldOpsValue,
    useFieldOpsStyles: () => ({}),
  }) as React.ComponentType<{
    detail: unknown;
    fallbackId: string;
    locale: LocaleCode;
    strings: ReturnType<typeof getFieldOpsStrings>;
    diagnosticsEnabled: boolean;
    interactionLocked: boolean;
    uxSafetyPolicy: { requireDoubleTapFor: string[] };
    onSubmitCount: () => Promise<void>;
  }>;
}

const SettlementDetail = loadSettlementDetail();

test.each([
  ["en", "Enter counted amount", "Variance preview unavailable until amount is entered.", "Preview variance: SAR -10", "Submit count"],
  ["ar", "أدخل المبلغ المعدود", "أدخل المبلغ لعرض الفرق المبدئي", "الفرق المبدئي: \u2068SAR \u061c-١٠\u2069", "إرسال المبلغ"],
] as const)("legacy settlement renders the %s variance preview before and after counting", (
  locale, placeholder, unavailable, preview, submit,
) => {
  const onSubmitCount = jest.fn().mockResolvedValue(undefined);
  render(
    <SettlementDetail
      detail={{ id: "synthetic", title: "Synthetic", expected_amount: 100, currency: "SAR" }}
      fallbackId="synthetic"
      locale={locale}
      strings={getFieldOpsStrings(locale)}
      diagnosticsEnabled={false}
      interactionLocked={false}
      uxSafetyPolicy={{ requireDoubleTapFor: [] }}
      onSubmitCount={onSubmitCount}
    />,
  );

  expect(screen.getByText(unavailable)).toBeTruthy();
  fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value: "90" } });
  expect(screen.getByText(preview)).toBeTruthy();
  expect(screen.queryByText(unavailable)).toBeNull();
  expect(screen.getByRole("button", { name: submit })).toBeTruthy();
});

function renderSettlement(locale: LocaleCode, detail: Record<string, unknown>) {
  render(
    <SettlementDetail
      detail={detail}
      fallbackId="synthetic"
      locale={locale}
      strings={getFieldOpsStrings(locale)}
      diagnosticsEnabled={false}
      interactionLocked={false}
      uxSafetyPolicy={{ requireDoubleTapFor: [] }}
      onSubmitCount={jest.fn().mockResolvedValue(undefined)}
    />,
  );
}

test.each([
  ["en", "posted", "Settlement synthetic", "Posted"],
  ["en", "counting", "Settlement synthetic", "Other status"],
  ["ar", "posted", "التسوية \u2068synthetic\u2069", "مرحّلة"],
  ["ar", "counting", "التسوية \u2068synthetic\u2069", "حالة أخرى"],
] as const)("legacy settlement in %s shows a catalog title and the label for state %s", (locale, status, title, label) => {
  renderSettlement(locale, { id: "synthetic", status, expected_amount: 100, currency: "SAR" });

  expect(screen.getByText(title)).toBeTruthy();
  expect(screen.getByText(label)).toBeTruthy();
  expect(screen.queryByText(status)).toBeNull();
});

test("a settlement's own title wins over the catalog template and a missing state reads as open", () => {
  expect(formatSettlementLabels({ name: "Synthetic batch" }, extractSettlementSnapshot({ name: "Synthetic batch" }, "synthetic"),
    getFieldOpsStrings("ar").settlements, "ar")).toEqual({ title: "Synthetic batch", status: "مفتوحة" });
});

test.each([
  ["en", "SAR 1234"],
  ["ar", "\u2068SAR ١٢٣٤\u2069"],
] as const)("the settlement card and summary share the %s amount format", (locale, text) => {
  expect(formatSettlementAmount("SAR", 1234, locale)).toBe(text);
});
