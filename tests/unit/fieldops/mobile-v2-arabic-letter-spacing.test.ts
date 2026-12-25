/** @jest-environment jsdom */
// #1200: Arabic letters join, so FieldOps renders any text run that holds
// Arabic letters with zero letter spacing. Latin text and numbers keep the
// design tracking. Checked on the shared style rule, on the COD ledger that
// react-native-web renders, and on every FieldOps file that sets tracking.
import * as fs from "node:fs";
import * as path from "node:path";
import * as React from "react";
import { render } from "@testing-library/react";

import type { MobileStorageAdapter } from "@masarx/auth/mobile";
import { AR_STRINGS } from "../../../apps/fieldops/src/i18n/strings-ar";
import { EN_STRINGS } from "../../../apps/fieldops/src/i18n/strings-en";
import { MobileV2CodLedgerScreen } from "../../../apps/fieldops/src/mobile-v2-cod-ledger-screen";
import { MOBILE_V2_DEFAULT_DISPLAY_PREFS, localeDirectionDefault } from "../../../apps/fieldops/src/mobile-v2-display-prefs";
import { resolveFxChipTypography, resolveFxSectionHeadStyle } from "../../../apps/fieldops/src/mobile-v2-primitives-styles";
import { resolveFieldOpsTextStyle } from "../../../apps/fieldops/src/mobile-v2-text";
import { MobileV2ThemeProvider } from "../../../apps/fieldops/src/mobile-v2-theme-context";
import { MOBILE_V2_THEMES, MOBILE_V2_TYPE_LETTER_SPACING } from "../../../apps/fieldops/src/mobile-v2-themes";

jest.mock("react-native", () => jest.requireActual("react-native-web"));
// The app code must share the renderer's React instance.
jest.mock(require.resolve("react", { paths: [require("node:path").resolve(__dirname, "../../../apps/fieldops")] }), () => jest.requireActual("react"));
jest.mock("react-native-svg", () => {
  const Shape = () => null;
  return { __esModule: true, default: Shape, Circle: Shape, Defs: Shape, G: Shape, Path: Shape, Pattern: Shape, Rect: Shape, Text: Shape };
});
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

const theme = MOBILE_V2_THEMES.light;
const storage: MobileStorageAdapter = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
};

function spacing(style: unknown): unknown {
  return (style as { readonly letterSpacing?: number }).letterSpacing;
}

describe("FieldOps Arabic letter spacing (#1200)", () => {
  test("the shared rule zeroes the section head and chip tracking for Arabic text only", () => {
    const head = resolveFxSectionHeadStyle(theme);
    const chip = resolveFxChipTypography({});
    expect(spacing(resolveFieldOpsTextStyle(head, AR_STRINGS.codLedger.collected))).toBe(0);
    expect(spacing(resolveFieldOpsTextStyle({ letterSpacing: chip.letterSpacing }, ["٣ ", "طرود"]))).toBe(0);
    // A style array keeps its entries and ends with the Arabic override.
    expect(resolveFieldOpsTextStyle([head, null], "الفرق")).toEqual([head, null, { letterSpacing: 0 }]);
    // Latin text, Latin digits and Arabic-Indic digits keep the design tracking.
    expect(resolveFieldOpsTextStyle(head, EN_STRINGS.codLedger.collected)).toBe(head);
    expect(spacing(resolveFieldOpsTextStyle(head, "SAR 120"))).toBe(MOBILE_V2_TYPE_LETTER_SPACING.sectionHead);
    expect(spacing(resolveFieldOpsTextStyle({ letterSpacing: chip.letterSpacing }, "١٢٣"))).toBe(MOBILE_V2_TYPE_LETTER_SPACING.chip);
  });

  function renderLedger(locale: string) {
    return render(
      React.createElement(MobileV2ThemeProvider, {
        storage,
        initialPrefs: { ...MOBILE_V2_DEFAULT_DISPLAY_PREFS, locale, direction: localeDirectionDefault(locale) },
        children: React.createElement(MobileV2CodLedgerScreen, {
          theme,
          locale,
          timeZone: null,
          collected: 0,
          expected: 0,
          stops: [],
          currency: "SAR",
        }),
      }),
    );
  }

  test("the Arabic COD ledger renders Collected, Expected and Left with zero letter spacing", () => {
    const view = renderLedger("ar-SA");
    for (const label of [AR_STRINGS.codLedger.collected, AR_STRINGS.codLedger.expected, AR_STRINGS.codLedger.left]) {
      for (const el of view.getAllByText(label)) expect(el.style.letterSpacing).toMatch(/^0(px)?$/);
    }
  });

  test("the English COD ledger keeps the 0.7 label tracking", () => {
    const view = renderLedger("en-SA");
    for (const label of [EN_STRINGS.codLedger.collected, EN_STRINGS.codLedger.expected, EN_STRINGS.codLedger.left]) {
      for (const el of view.getAllByText(label)) expect(el.style.letterSpacing).toBe("0.7px");
    }
  });

  test("every FieldOps file that sets letter spacing renders the FieldOps Text", () => {
    const root = path.resolve(__dirname, "../../../apps/fieldops/src");
    const files = (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".tsx"));
    const offenders = files.filter((file) => {
      const source = fs.readFileSync(path.join(root, file), "utf8");
      const nativeImport = /import\s*\{([^}]*)\}\s*from\s*"react-native";/.exec(source)?.[1] ?? "";
      const bareText = /(^|[\s,])Text(\s*,|\s*$)/.test(nativeImport);
      const unwrapped = /\bText as NativeText\b/.test(nativeImport) && !source.includes("const Text = createFieldOpsText(NativeText);");
      return source.includes("letterSpacing") && (bareText || unwrapped);
    });
    expect(files.length).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
  });

  test("the shared Text module loads no react-native itself, so each caller's own mock applies", () => {
    // A shared module importing react-native would resolve it once per Jest worker and miss the
    // virtual react-native mocks of other suites (app-button, form-field, status-timeline).
    const source = fs.readFileSync(path.resolve(__dirname, "../../../apps/fieldops/src/mobile-v2-text.tsx"), "utf8");
    expect(source).not.toMatch(/^import (?!type )[^;]*from "react-native";/m);
    expect(source).not.toMatch(/require\("react-native"\)/);
  });
});
