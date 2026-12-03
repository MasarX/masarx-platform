import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import * as ts from "typescript";

import { getFieldOpsStrings, type LocaleCode } from "../../apps/fieldops/src/i18n";
import { extractSettlementSnapshot } from "../../apps/fieldops/src/mobile-shell-surface-helpers";
import { formatMobileV2Amount, isolateFieldOpsValue } from "../../apps/fieldops/src/mobile-v2-ops-helpers";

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
    formatMobileV2Amount,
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
